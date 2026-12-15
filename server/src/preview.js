'use strict';
const path = require('path');
const mammoth = require('mammoth');
const XLSX = require('xlsx');
const { baseOf } = require('./index-store');

const MIME_MAP = {
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.ts': 'text/plain; charset=utf-8',
  '.py': 'text/plain; charset=utf-8',
  '.sh': 'text/plain; charset=utf-8',
  '.ini': 'text/plain; charset=utf-8',
  '.yaml': 'text/plain; charset=utf-8',
  '.yml': 'text/plain; charset=utf-8',
  '.pdf': 'application/pdf',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.heic': 'image/heic',
  '.avif': 'image/avif',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mkv': 'video/x-matroska',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.avi': 'video/x-msvideo',
  '.3gp': 'video/3gpp',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/opus',
  '.wav': 'audio/wav',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.zip': 'application/zip',
  '.rar': 'application/vnd.rar',
  '.7z': 'application/x-7z-compressed',
  '.apk': 'application/vnd.android.package-archive',
};

function getMime(filePath, fallback) {
  const ext = path.extname(filePath || '').toLowerCase();
  return MIME_MAP[ext] || fallback || 'application/octet-stream';
}

function escapeHtml(s) {
  return String(s || '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[c]));
}

function contentDisposition(filename, attachment) {
  const safe = String(filename || 'file').replace(/["\\\r\n]/g, '_');
  const enc = encodeURIComponent(filename || 'file');
  return `${attachment ? 'attachment' : 'inline'}; filename="${safe}"; filename*=UTF-8''${enc}`;
}

async function serveStream(req, res, { node, storage, download = false }) {
  if (!node || node.type !== 'file') {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'File not found' }));
  }

  if ((node.parts || []).some((p) => p.cx) && !storage.masterKey) {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'Encrypted file: unlock Encryption Vault first.' }));
  }

  const size = node.size || 0;
  let start = 0;
  let end = size - 1;
  let status = 200;
  const range = req.headers.range;

  if (range && size > 0) {
    const m = /bytes=(\d*)-(\d*)/.exec(range);
    if (m) {
      if (m[1] === '') {
        start = Math.max(size - Number(m[2]), 0);
      } else {
        start = Number(m[1]);
        if (m[2] !== '') end = Math.min(Number(m[2]), size - 1);
      }
      if (!Number.isFinite(start) || !Number.isFinite(end) || start >= size || start > end) {
        res.writeHead(416, { 'Content-Range': `bytes */${size}` });
        return res.end();
      }
      status = 206;
    }
  }

  const mime = getMime(node.path, node.mime);
  const name = baseOf(node.path);
  const headers = {
    'Content-Type': mime,
    'Content-Length': size === 0 ? 0 : end - start + 1,
    'Accept-Ranges': 'bytes',
    'Content-Disposition': contentDisposition(name, download),
    'Last-Modified': new Date(node.mtime || Date.now()).toUTCString(),
    'Cache-Control': 'private, max-age=300',
  };
  if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;

  res.writeHead(status, headers);
  try { req.socket?.setNoDelay?.(true); } catch {}
  if (req.method === 'HEAD' || size === 0) return res.end();

  let aborted = false;
  res.on('close', () => { aborted = true; });
  try {
    for await (const buf of storage.readFileRange(node, start, end)) {
      if (aborted) break;
      if (!res.write(buf)) {
        await new Promise((r) => {
          const done = () => {
            res.off('drain', done);
            res.off('close', done);
            r();
          };
          res.on('drain', done);
          res.on('close', done);
        });
      }
    }
    if (!aborted) res.end();
  } catch (e) {
    if (!res.headersSent) {
      res.writeHead(e.code === 'EACCES' ? 403 : 500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(e.message || 'Stream error');
    } else {
      res.destroy(e);
    }
  }
}

function wrapReaderHtml(title, bodyHtml, extraCss = '', extraJs = '') {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: dark; --bg: #0f172a; --card: #1e293b; --fg: #e2e8f0; --muted: #94a3b8; --accent: #38bdf8; --border: #334155; }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: var(--bg); color: var(--fg); line-height: 1.55; }
  header { position: sticky; top: 0; z-index: 10; background: rgba(15,23,42,.95); backdrop-filter: blur(8px); border-bottom: 1px solid var(--border); padding: 12px 16px; display: flex; align-items: center; justify-content: space-between; gap: 12px; }
  .title { font-weight: 600; font-size: 15px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .badge { font-size: 11px; color: var(--accent); background: rgba(56,189,248,.12); padding: 3px 8px; border-radius: 999px; white-space: nowrap; }
  main { max-width: 960px; margin: 16px auto; padding: 0 14px 40px; }
  .paper { background: #ffffff; color: #111827; border-radius: 12px; padding: 22px 26px; box-shadow: 0 10px 30px rgba(0,0,0,.35); overflow-x: auto; }
  .paper img { max-width: 100%; height: auto; }
  .paper table { border-collapse: collapse; margin: 12px 0; width: 100%; }
  .paper td, .paper th { border: 1px solid #cbd5e1; padding: 6px 10px; font-size: 13px; text-align: left; }
  ${extraCss}
</style>
</head>
<body>
<header>
  <div class="title">${escapeHtml(title)}</div>
  <div class="badge">Zero-Download Preview</div>
</header>
<main>${bodyHtml}</main>
${extraJs ? `<script>${extraJs}</script>` : ''}
</body>
</html>`;
}

async function servePreview(req, res, { node, storage, streamUrl, allowDownload = true }) {
  if (!node || node.type !== 'file') {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    return res.end('File not found');
  }

  if ((node.parts || []).some((p) => p.cx) && !storage.masterKey) {
    res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(wrapReaderHtml(baseOf(node.path), '<p>This file is inside your Encrypted Vault. Unlock the vault first to view it.</p>'));
  }

  const name = baseOf(node.path);
  const ext = path.extname(name).toLowerCase();

  const roAttr = allowDownload ? '' : ' controlsList="nodownload" disablePictureInPicture oncontextmenu="return false;"';
  if (['.mp4', '.m4v', '.mkv', '.webm', '.mov', '.avi', '.3gp'].includes(ext)) {
    const swUrl = streamUrl + (streamUrl.includes('?') ? '&' : '?') + 'sw=1';
    const videoJs = `
      (async function(){
        const v = document.getElementById('tcVideo');
        const st = document.getElementById('bufStatus');
        const rawSrc = ${JSON.stringify(streamUrl)};
        const swSrc = ${JSON.stringify(swUrl)};
        let usedSw = false;
        if ('serviceWorker' in navigator) {
          try {
            await navigator.serviceWorker.register('/video-sw.js', { scope: '/' });
            if (!navigator.serviceWorker.controller) {
              await new Promise((resolve) => {
                const t = setTimeout(resolve, 900);
                navigator.serviceWorker.addEventListener('controllerchange', () => { clearTimeout(t); resolve(); }, { once: true });
              });
            }
            usedSw = Boolean(navigator.serviceWorker.controller);
          } catch {}
        }
        v.src = usedSw ? swSrc : rawSrc;
        function updateBuf() {
          if (!v.duration && !v.buffered.length) return;
          let ahead = 0;
          const ct = v.currentTime || 0;
          for (let i = 0; i < v.buffered.length; i++) {
            if (v.buffered.start(i) <= ct + 0.5 && v.buffered.end(i) >= ct) {
              ahead = Math.max(ahead, v.buffered.end(i) - ct);
            }
          }
          const mode = usedSw ? '⚡ 4-Lane Stream' : 'Direct Stream';
          st.textContent = mode + ' • Buffered ' + ahead.toFixed(1) + 's ahead';
        }
        v.addEventListener('progress', updateBuf);
        v.addEventListener('timeupdate', updateBuf);
        v.addEventListener('waiting', () => { st.textContent = (usedSw ? '⚡ 4-Lane Stream' : 'Direct Stream') + ' • Buffering...'; });
        v.addEventListener('playing', updateBuf);
      })();
    `;
    const html = wrapReaderHtml(
      name,
      `<video id="tcVideo" controls autoplay playsinline preload="auto"${roAttr} style="width:100%;max-height:78vh;border-radius:12px;background:#000"></video>
       <div id="bufStatus" style="margin-top:8px;font-size:12px;color:#94a3b8">Starting multi-lane stream...</div>`,
      '',
      videoJs,
    );
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(html);
  }

  if (['.mp3', '.m4a', '.aac', '.flac', '.ogg', '.opus', '.wav'].includes(ext)) {
    const html = wrapReaderHtml(
      name,
      `<div style="padding:30px;text-align:center;background:var(--card);border-radius:12px"><audio controls autoplay${roAttr} style="width:100%" src="${escapeHtml(streamUrl)}"></audio></div>`,
    );
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(html);
  }

  if (['.jpg', '.jpeg', '.png', '.gif', '.webp', '.svg', '.bmp', '.avif'].includes(ext)) {
    const imgAttr = allowDownload ? '' : ' oncontextmenu="return false;" style="-webkit-user-drag:none;max-width:100%;max-height:84vh;border-radius:10px"';
    const html = wrapReaderHtml(
      name,
      `<div style="text-align:center"><img${imgAttr || ' style="max-width:100%;max-height:84vh;border-radius:10px"'} src="${escapeHtml(streamUrl)}" alt="${escapeHtml(name)}"></div>`,
    );
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(html);
  }

  if (ext === '.pdf') {
    const pdfSrc = allowDownload ? streamUrl : `${streamUrl}#toolbar=0&navpanes=0`;
    const html = wrapReaderHtml(
      name,
      `<iframe src="${escapeHtml(pdfSrc)}" style="width:100%;height:84vh;border:none;border-radius:10px;background:#fff"></iframe>`,
    );
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(html);
  }

  if (ext === '.docx') {
    const buf = await storage.readFileBuffer(node, 30 * 1024 * 1024);
    const result = await mammoth.convertToHtml({ buffer: buf });
    const html = wrapReaderHtml(name, `<div class="paper">${result.value || '<p><em>Empty document</em></p>'}</div>`);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(html);
  }

  if (['.xlsx', '.xls', '.csv'].includes(ext)) {
    const buf = await storage.readFileBuffer(node, 25 * 1024 * 1024);
    const wb = XLSX.read(buf, { type: 'buffer' });
    const sheets = wb.SheetNames || [];
    const tabsHtml = sheets.map((s, idx) => (
      `<button class="tab${idx === 0 ? ' active' : ''}" onclick="showSheet(${idx}, this)">${escapeHtml(s)}</button>`
    )).join('');
    const tablesHtml = sheets.map((s, idx) => {
      const sheet = wb.Sheets[s];
      const rawTable = XLSX.utils.sheet_to_html(sheet, { id: `tbl_${idx}`, editable: false });
      return `<div class="sheet-pane" id="pane_${idx}" style="display:${idx === 0 ? 'block' : 'none'}">${rawTable}</div>`;
    }).join('');
    const css = `
      .tabs { display:flex; gap:8px; flex-wrap:wrap; margin-bottom:12px; }
      .tab { background:var(--card); color:var(--fg); border:1px solid var(--border); padding:7px 13px; border-radius:8px; cursor:pointer; font-size:13px; }
      .tab.active { background:var(--accent); color:#0f172a; border-color:var(--accent); font-weight:600; }
      .sheet-wrap { background:#fff; color:#111827; border-radius:12px; padding:12px; overflow:auto; max-height:76vh; }
      .sheet-wrap table { border-collapse:collapse; font-size:13px; width:max-content; min-width:100%; }
      .sheet-wrap td, .sheet-wrap th { border:1px solid #cbd5e1; padding:6px 10px; white-space:nowrap; }
      .sheet-wrap tr:first-child td { background:#f1f5f9; font-weight:600; position:sticky; top:0; }
      .filter-box { width:100%; max-width:340px; padding:8px 12px; margin-bottom:12px; border-radius:8px; border:1px solid var(--border); background:var(--card); color:var(--fg); }
    `;
    const js = `
      function showSheet(i, btn) {
        document.querySelectorAll('.sheet-pane').forEach((p, idx) => p.style.display = idx === i ? 'block' : 'none');
        document.querySelectorAll('.tab').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        filterRows();
      }
      function filterRows() {
        const q = (document.getElementById('q').value || '').toLowerCase();
        document.querySelectorAll('.sheet-pane').forEach(p => {
          if (p.style.display === 'none') return;
          p.querySelectorAll('tr').forEach((tr, rIdx) => {
            if (rIdx === 0) { tr.style.display = ''; return; }
            tr.style.display = !q || tr.textContent.toLowerCase().includes(q) ? '' : 'none';
          });
        });
      }
    `;
    const body = `<input id="q" class="filter-box" placeholder="Filter rows..." oninput="filterRows()"><div class="tabs">${tabsHtml}</div><div class="sheet-wrap">${tablesHtml || '<p>Empty spreadsheet</p>'}</div>`;
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(wrapReaderHtml(name, body, css, js));
  }

  if (['.txt', '.md', '.log', '.json', '.xml', '.js', '.ts', '.py', '.sh', '.ini', '.yaml', '.yml', '.html', '.htm'].includes(ext)) {
    const buf = await storage.readFileBuffer(node, 5 * 1024 * 1024);
    const html = wrapReaderHtml(
      name,
      `<pre style="background:var(--card);border:1px solid var(--border);padding:16px;border-radius:10px;overflow:auto;font-size:13px;white-space:pre-wrap;word-break:break-word">${escapeHtml(buf.toString('utf8'))}</pre>`,
    );
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(html);
  }

  const html = wrapReaderHtml(
    name,
    `<div style="background:var(--card);border:1px solid var(--border);padding:24px;border-radius:12px;text-align:center">
      <p>No inline preview available for <strong>${escapeHtml(ext || 'this file type')}</strong>.</p>
      <p style="color:var(--muted);font-size:14px">Use "Save to Device" or open via WebDAV in an external app.</p>
    </div>`,
  );
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(html);
}

module.exports = { getMime, contentDisposition, serveStream, servePreview };
