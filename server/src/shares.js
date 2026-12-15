'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { norm, baseOf } = require('./index-store');
const { hashPassword, verifyPassword } = require('./auth');
const { serveStream, servePreview, getMime } = require('./preview');
const { buildExportPlan, streamExportPart } = require('./zip-stream');

function escapeHtml(s) {
  return String(s || '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[c]));
}

function formatSize(n) {
  const v = Number(n || 0);
  if (v < 1024) return `${v} B`;
  if (v < 1024 ** 2) return `${(v / 1024).toFixed(1)} KB`;
  if (v < 1024 ** 3) return `${(v / 1024 ** 2).toFixed(2)} MB`;
  return `${(v / 1024 ** 3).toFixed(2)} GB`;
}

function parseCookies(req) {
  const hdr = String(req.headers.cookie || '');
  const out = {};
  for (const part of hdr.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

class ShareManager {
  constructor({ dataDir, owner, auth, index, storage, log }) {
    this.dataDir = dataDir;
    this.owner = owner;
    this.auth = auth;
    this.index = index;
    this.storage = storage;
    this.log = log || (() => {});
    this.file = path.join(dataDir, 'shares.json');
    this.shares = new Map();
    this._unlockFails = new Map(); // token -> { count, until, at }
    this._load();
  }

  _unlockWaitSec(token) {
    const rec = this._unlockFails.get(token);
    return rec && rec.until > Date.now() ? Math.ceil((rec.until - Date.now()) / 1000) : 0;
  }

  _unlockFailed(token) {
    const now = Date.now();
    let rec = this._unlockFails.get(token);
    if (!rec || (rec.until && rec.until <= now) || now - rec.at > 15 * 60 * 1000) {
      rec = { count: 0, until: 0, at: now };
    }
    rec.count++;
    rec.at = now;
    if (rec.count >= 8) {
      rec.until = now + 5 * 60 * 1000;
      rec.count = 0;
      this.log(`Share unlock locked for 5 min after repeated wrong passwords [${token.slice(0, 6)}...]`);
    }
    this._unlockFails.set(token, rec);
    if (this._unlockFails.size > 500) {
      for (const [k, v] of this._unlockFails) {
        if (v.until <= now && now - v.at > 15 * 60 * 1000) this._unlockFails.delete(k);
      }
    }
  }

  _load() {
    try {
      const list = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      for (const s of list || []) {
        if (s && s.token) this.shares.set(s.token, s);
      }
    } catch {}
  }

  _save() {
    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify([...this.shares.values()], null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  _isExpired(s) {
    return Boolean(s.expiresAt && Date.now() > s.expiresAt);
  }

  list(origin = '') {
    const out = [];
    for (const s of this.shares.values()) {
      out.push(this.formatPublicMeta(s, origin));
    }
    return out.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  }

  formatPublicMeta(s, origin = '') {
    return {
      token: s.token,
      owner: this.owner,
      path: s.path,
      label: s.label || baseOf(s.path) || '/',
      isDir: Boolean(s.isDir),
      allowDownload: Boolean(s.allowDownload),
      hasPassword: Boolean(s.passwordHash),
      expiresAt: s.expiresAt || null,
      expired: this._isExpired(s),
      createdAt: s.createdAt,
      shareUrl: origin ? `${origin}/s/${s.token}` : `/s/${s.token}`,
    };
  }

  create({ targetPath, allowDownload = false, expiresInHours = 0, password = '' }, origin = '') {
    const p = norm(targetPath);
    const node = this.index.get(p);
    if (!node) throw Object.assign(new Error('Target file or folder not found'), { status: 404 });

    const token = crypto.randomBytes(18).toString('base64url');
    const hrs = Number(expiresInHours || 0);
    const rec = {
      token,
      owner: this.owner,
      path: node.path,
      label: node.path === '/' ? 'Root Drive' : baseOf(node.path),
      isDir: node.type === 'dir',
      allowDownload: Boolean(allowDownload),
      passwordHash: password && String(password).length > 0 ? hashPassword(String(password)) : null,
      expiresAt: hrs > 0 ? Date.now() + hrs * 3600 * 1000 : null,
      createdAt: Date.now(),
    };
    this.shares.set(token, rec);
    this._save();
    this.log(`Share created (${rec.allowDownload ? 'download' : 'view-only'}): ${rec.path} [${token}]`);
    return this.formatPublicMeta(rec, origin);
  }

  revoke(token) {
    const ok = this.shares.delete(token);
    if (ok) this._save();
    return ok;
  }

  getValid(token) {
    const s = this.shares.get(token);
    if (!s || this._isExpired(s)) return null;
    const rootNode = this.index.get(s.path);
    if (!rootNode) return null;
    return { share: s, rootNode };
  }

  _signUnlockCookie(token) {
    const exp = Date.now() + 12 * 3600 * 1000;
    const mac = crypto
      .createHmac('sha256', this.auth.config.hmacSecret)
      .update(`share:${token}:${exp}`)
      .digest('hex');
    return `${exp}.${mac}`;
  }

  _verifyUnlockCookie(req, token) {
    const cookies = parseCookies(req);
    const val = cookies[`tc_share_${token}`] || '';
    if (!val.includes('.')) return false;
    const [expStr, macHex] = val.split('.', 2);
    const exp = Number(expStr);
    if (!Number.isFinite(exp) || Date.now() > exp || !/^[0-9a-f]{64}$/.test(macHex || '')) return false;
    const expected = crypto
      .createHmac('sha256', this.auth.config.hmacSecret)
      .update(`share:${token}:${exp}`)
      .digest();
    const got = Buffer.from(macHex, 'hex');
    return expected.length === got.length && crypto.timingSafeEqual(expected, got);
  }

  _resolveTargetNode(share, rootNode, relFileParam) {
    if (!share.isDir) return rootNode;
    if (!relFileParam) return rootNode;
    const basePrefix = share.path === '/' ? '' : share.path;
    const joined = norm(`${basePrefix}/${relFileParam}`);
    if (joined !== share.path && !joined.startsWith((share.path === '/' ? '' : share.path) + '/')) {
      throw Object.assign(new Error('Invalid shared path traversal'), { status: 403 });
    }
    const found = this.index.get(joined);
    if (!found) throw Object.assign(new Error('Shared item not found'), { status: 404 });
    return found;
  }

  _relFromShareRoot(share, fullPath) {
    if (share.path === '/') return fullPath.replace(/^\/+/, '');
    if (fullPath === share.path) return '';
    return fullPath.slice(share.path.length + 1);
  }

  async handlePublicRequest(req, res, u, token, subRoute = '', readJsonBody) {
    const found = this.getValid(token);
    if (!found) {
      res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(this._renderSimplePage(
        'Link Unavailable',
        '<h1>Share Link Expired or Revoked</h1><p>This shared link is no longer active.</p>',
      ));
    }
    const { share, rootNode } = found;

    if (req.method === 'POST' && subRoute === '/unlock') {
      const waitSec = this._unlockWaitSec(token);
      if (waitSec > 0) {
        res.writeHead(429, { 'Content-Type': 'application/json; charset=utf-8', 'Retry-After': String(waitSec) });
        return res.end(JSON.stringify({ error: `Too many wrong passwords. Try again in ${Math.ceil(waitSec / 60)} min.` }));
      }
      const body = await readJsonBody(req);
      if (!share.passwordHash || !verifyPassword(body.password || '', share.passwordHash)) {
        this._unlockFailed(token);
        res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({ error: 'Wrong share password' }));
      }
      this._unlockFails.delete(token);
      const cookieVal = encodeURIComponent(this._signUnlockCookie(token));
      const isHttps = Boolean(req.socket && req.socket.encrypted) ||
        String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Set-Cookie': `tc_share_${token}=${cookieVal}; HttpOnly; SameSite=Lax; Path=/s/${token}; Max-Age=43200${isHttps ? '; Secure' : ''}`,
      });
      return res.end(JSON.stringify({ ok: true }));
    }

    if (share.passwordHash && !this._verifyUnlockCookie(req, token)) {
      if (subRoute && subRoute !== '/') {
        res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({ error: 'Share password required' }));
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(this._renderPasswordPage(share));
    }

    const relFile = u.searchParams.get('file') || '';

    if ((req.method === 'GET' || req.method === 'HEAD') && subRoute === '/stream') {
      const node = this._resolveTargetNode(share, rootNode, relFile);
      if (node.type !== 'file') {
        res.writeHead(400, { 'Content-Type': 'text/plain' });
        return res.end('Cannot stream a folder');
      }
      return await serveStream(req, res, { node, storage: this.storage, download: false });
    }

    if (req.method === 'GET' && subRoute === '/preview') {
      const node = this._resolveTargetNode(share, rootNode, relFile);
      if (node.type !== 'file') {
        res.writeHead(400, { 'Content-Type': 'text/plain' });
        return res.end('Cannot preview a folder');
      }
      const qp = relFile ? `?file=${encodeURIComponent(relFile)}` : '';
      return await servePreview(req, res, {
        node,
        storage: this.storage,
        streamUrl: `/s/${token}/stream${qp}`,
        allowDownload: share.allowDownload,
      });
    }

    if ((req.method === 'GET' || req.method === 'HEAD') && subRoute === '/download') {
      if (!share.allowDownload) {
        res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({ error: 'View-Only share link: downloads are disabled by owner.' }));
      }
      const node = this._resolveTargetNode(share, rootNode, relFile);
      if (node.type === 'file') {
        return await serveStream(req, res, { node, storage: this.storage, download: true });
      }
      const plan = buildExportPlan(this.index, node.path, 0, 'split');
      const part = plan.parts[0];
      if (!part) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        return res.end('Shared folder is empty');
      }
      const zipName = `${(baseOf(node.path) || 'shared-folder').replace(/[^a-zA-Z0-9._-]/g, '_')}.zip`;
      return await streamExportPart(res, this.index, this.storage, part, zipName);
    }

    // Default: GET /s/:token landing viewer
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain' });
      return res.end('Method not allowed');
    }

    if (!share.isDir) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(this._renderSingleFilePage(share, rootNode));
    }

    const currentNode = this._resolveTargetNode(share, rootNode, u.searchParams.get('sub') || '');
    if (currentNode.type !== 'dir') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(this._renderSingleFilePage(share, currentNode, this._relFromShareRoot(share, currentNode.path)));
    }

    const entries = this.index.list(currentNode.path);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(this._renderFolderPage(share, currentNode, entries));
  }

  _renderSimplePage(title, innerHtml) {
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)} — TeleCloud Drive</title>
<style>
  :root{--bg:#0b1120;--card:#131c31;--fg:#f1f5f9;--muted:#94a3b8;--accent:#38bdf8;--border:#23314d;}
  *{box-sizing:border-box} body{margin:0;background:var(--bg);color:var(--fg);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;line-height:1.5}
  .wrap{max-width:980px;margin:28px auto;padding:0 16px}
  .card{background:var(--card);border:1px solid var(--border);border-radius:16px;padding:20px}
  a.btn,button.btn{display:inline-flex;align-items:center;gap:6px;padding:9px 15px;border-radius:10px;border:none;font-weight:600;text-decoration:none;cursor:pointer;font-size:14px}
  .btn-primary{background:linear-gradient(135deg,#0ea5e9,#3b82f6);color:#fff}
  .btn-ghost{background:#1e293b;color:var(--fg);border:1px solid var(--border)}
  .badge{display:inline-block;font-size:12px;padding:3px 10px;border-radius:999px;font-weight:600}
  .badge-ro{background:rgba(245,158,11,.15);color:#fbbf24;border:1px solid rgba(245,158,11,.35)}
  .badge-dl{background:rgba(34,197,94,.15);color:#4ade80;border:1px solid rgba(34,197,94,.35)}
  input{width:100%;padding:11px 13px;border-radius:10px;border:1px solid var(--border);background:#0b1222;color:#fff;font-size:15px}
</style>
</head>
<body><div class="wrap"><div class="card">${innerHtml}</div></div>
<script>if ('serviceWorker' in navigator) { navigator.serviceWorker.register('/video-sw.js', { scope: '/' }).catch(function(){}); }</script>
</body></html>`;
  }

  _renderPasswordPage(share) {
    return this._renderSimplePage(share.label, `
      <h2>Protected Share: ${escapeHtml(share.label)}</h2>
      <p style="color:var(--muted)">Enter the share password to open this ${share.isDir ? 'folder' : 'file'}.</p>
      <form onsubmit="unlock(event)" style="display:flex;gap:10px;max-width:420px;margin-top:16px">
        <input id="pw" type="password" placeholder="Share password" required autofocus>
        <button class="btn btn-primary" type="submit">Unlock</button>
      </form>
      <div id="err" style="color:#f87171;margin-top:10px"></div>
      <script>
      async function unlock(e){
        e.preventDefault();
        const r = await fetch('/s/${encodeURIComponent(share.token)}/unlock', {
          method:'POST', headers:{'Content-Type':'application/json'},
          body: JSON.stringify({ password: document.getElementById('pw').value })
        });
        if(r.ok) location.reload();
        else { const j = await r.json().catch(()=>({})); document.getElementById('err').textContent = j.error || 'Wrong password'; }
      }
      </script>
    `);
  }

  _renderSingleFilePage(share, node, relFile = '') {
    const qp = relFile ? `?file=${encodeURIComponent(relFile)}` : '';
    const previewUrl = `/s/${encodeURIComponent(share.token)}/preview${qp}`;
    const downloadUrl = `/s/${encodeURIComponent(share.token)}/download${qp}`;
    const name = baseOf(node.path);
    const mime = getMime(node.path, node.mime);
    const dlBtn = share.allowDownload
      ? `<a class="btn btn-primary" href="${downloadUrl}">Download File</a>`
      : `<span class="badge badge-ro">View Only (Downloads Disabled)</span>`;
    return this._renderSimplePage(name, `
      <div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:12px;margin-bottom:16px">
        <div>
          <div style="font-size:18px;font-weight:700">${escapeHtml(name)}</div>
          <div style="font-size:13px;color:var(--muted)">${formatSize(node.size)} • ${escapeHtml(mime)}</div>
        </div>
        <div style="display:flex;gap:8px;align-items:center">
          <a class="btn btn-ghost" href="${previewUrl}" target="_blank" rel="noopener">Full Screen Preview</a>
          ${dlBtn}
        </div>
      </div>
      <iframe src="${previewUrl}" style="width:100%;height:74vh;border:1px solid var(--border);border-radius:12px;background:#0f172a" ${share.allowDownload ? '' : 'sandbox="allow-scripts allow-same-origin"'}></iframe>
    `);
  }

  _renderFolderPage(share, dirNode, entries) {
    const relDir = this._relFromShareRoot(share, dirNode.path);
    const tok = encodeURIComponent(share.token);
    const dlAllBtn = share.allowDownload
      ? `<a class="btn btn-primary" href="/s/${tok}/download${relDir ? `?file=${encodeURIComponent(relDir)}` : ''}">Download Folder ZIP</a>`
      : `<span class="badge badge-ro">View Only Folder (Downloads Disabled)</span>`;
    const parentSub = relDir && relDir.includes('/') ? relDir.slice(0, relDir.lastIndexOf('/')) : '';
    const upLink = relDir
      ? `<a class="btn btn-ghost" href="/s/${tok}${parentSub ? `?sub=${encodeURIComponent(parentSub)}` : ''}">Up One Level</a>`
      : '';

    const rows = entries.map((e) => {
      const rel = this._relFromShareRoot(share, e.path);
      const q = encodeURIComponent(rel);
      const name = escapeHtml(baseOf(e.path));
      if (e.type === 'dir') {
        return `<tr>
          <td>📁 <a style="color:#7dd3fc;text-decoration:none;font-weight:600" href="/s/${tok}?sub=${q}">${name}</a></td>
          <td>Folder</td><td>-</td>
          <td><a class="btn btn-ghost" style="padding:5px 10px;font-size:12px" href="/s/${tok}?sub=${q}">Open</a></td>
        </tr>`;
      }
      const dlLink = share.allowDownload
        ? `<a class="btn btn-primary" style="padding:5px 10px;font-size:12px" href="/s/${tok}/download?file=${q}">Download</a>`
        : '';
      return `<tr>
        <td>📄 ${name}</td>
        <td>File</td>
        <td>${formatSize(e.size)}</td>
        <td style="display:flex;gap:6px">
          <a class="btn btn-ghost" style="padding:5px 10px;font-size:12px" href="/s/${tok}/preview?file=${q}" target="_blank" rel="noopener">View</a>
          ${dlLink}
        </td>
      </tr>`;
    }).join('');

    return this._renderSimplePage(share.label, `
      <div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:12px;margin-bottom:16px">
        <div>
          <div style="font-size:18px;font-weight:700">📁 ${escapeHtml(share.label)}${relDir ? ' / ' + escapeHtml(relDir) : ''}</div>
          <div style="font-size:13px;color:var(--muted)">Shared via TeleCloud Drive (${entries.length} items)</div>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">${upLink}${dlAllBtn}</div>
      </div>
      <table style="width:100%;border-collapse:collapse;font-size:14px">
        <thead><tr style="text-align:left;border-bottom:1px solid var(--border);color:var(--muted)">
          <th style="padding:8px 6px">Name</th><th style="padding:8px 6px">Type</th><th style="padding:8px 6px">Size</th><th style="padding:8px 6px">Actions</th>
        </tr></thead>
        <tbody>${rows || '<tr><td colspan="4" style="padding:18px;color:var(--muted)">Folder is empty.</td></tr>'}</tbody>
      </table>
    `);
  }
}

module.exports = { ShareManager };
