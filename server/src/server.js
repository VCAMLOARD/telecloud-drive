'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const QRCode = require('qrcode');

const { norm, keyOf, baseOf } = require('./index-store');
const { criarCofre, abrirCofre, idChave } = require('./cifra');
const { getMime, serveStream, servePreview } = require('./preview');
const { buildExportPlan, streamExportPart } = require('./zip-stream');
const { MOUNT_PREFIX } = require('./webdav-handler');
const { WorkspaceManager } = require('./user-context');
const { DirectHttpsManager } = require('./direct-https');

const DATA_DIR = path.resolve(process.env.TELECLOUD_DATA_DIR || path.join(__dirname, '..', 'data'));
const PUBLIC_DIR = path.resolve(path.join(__dirname, '..', 'public'));
const PORT = Number(process.env.PORT || 3090);
const HOST = process.env.HOST || '127.0.0.1';
const DIRECT_HTTPS_DOMAIN = String(process.env.DIRECT_HTTPS_DOMAIN || '').trim();
const DIRECT_HTTPS_HOST = String(process.env.DIRECT_HTTPS_HOST || '0.0.0.0').trim();
const DIRECT_HTTPS_PORT = Number(process.env.DIRECT_HTTPS_PORT || 3443);

const log = (...args) => {
  const ts = new Date().toISOString();
  console.log(`[${ts}]`, ...args);
};

const manager = new WorkspaceManager({ dataDir: DATA_DIR, log });

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > maxBytes) {
        req.destroy();
        reject(Object.assign(new Error('Request body too large'), { status: 413 }));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('Invalid JSON payload'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function readBinaryBody(req, maxBytes = 64 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > maxBytes) {
        req.destroy();
        reject(Object.assign(new Error('Chunk exceeds 64 MB limit'), { status: 413 }));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function formatEntry(node, ws = null, origin = '') {
  const isFile = node.type === 'file';
  const encrypted = Boolean(node.encrypted || (node.parts || []).some((pt) => pt.cx));
  const hasThumb = Boolean(isFile && ws && ws.thumbs && ws.thumbs.has(node.path));
  const base = {
    path: node.path,
    name: node.path === '/' ? '/' : baseOf(node.path),
    type: node.type,
    size: node.size || 0,
    mime: isFile ? getMime(node.path, node.mime) : 'inode/directory',
    encrypted,
    mtime: node.mtime || 0,
    ctime: node.ctime || 0,
    hasThumb,
  };
  if (isFile && ws && hasThumb && origin) {
    const st = ws.auth.signStreamToken(node.path);
    base.thumbUrl = `${origin}/api/fs/thumb?path=${encodeURIComponent(node.path)}&st=${encodeURIComponent(st)}&u=${encodeURIComponent(ws.username)}`;
  }
  if (isFile && ws && ws.peopleAi) {
    const ppl = ws.peopleAi.getFilePeople(node.path);
    if (ppl.length) base.people = ppl;
  }
  return base;
}

function serveStaticFile(req, res, pathname) {
  let rel = pathname === '/' ? '/index.html' : pathname;
  try { rel = decodeURIComponent(rel); } catch { return false; }
  const safePath = path.resolve(PUBLIC_DIR, '.' + path.posix.normalize('/' + rel));
  if (!safePath.startsWith(PUBLIC_DIR + path.sep) && safePath !== path.join(PUBLIC_DIR, 'index.html')) {
    return false;
  }
  if (!fs.existsSync(safePath) || !fs.statSync(safePath).isFile()) {
    return false;
  }
  const st = fs.statSync(safePath);
  const ext = path.extname(safePath).toLowerCase();
  const mime = getMime(safePath, 'application/octet-stream');
  const headers = {
    'Content-Type': ext === '.css' ? 'text/css; charset=utf-8' : mime,
    'Accept-Ranges': 'bytes',
    'Cache-Control': ['.html', '.js', '.css', '.apk', '.zip', '.ipynb', '.json'].includes(ext) ? 'no-store' : 'public, max-age=300',
  };
  if (path.basename(safePath) === 'video-sw.js') {
    headers['Service-Worker-Allowed'] = '/';
  }
  if (ext === '.apk' || ext === '.zip' || ext === '.ipynb') {
    headers['Content-Disposition'] = `attachment; filename="${path.basename(safePath)}"`;
  }
  const rangeHdr = req.headers.range;
  if (rangeHdr && req.method === 'GET') {
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(rangeHdr).trim());
    if (m) {
      let start = m[1] ? Number(m[1]) : 0;
      let end = m[2] ? Number(m[2]) : st.size - 1;
      if (!m[1] && m[2]) {
        start = Math.max(0, st.size - Number(m[2]));
        end = st.size - 1;
      }
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= st.size || end < start) {
        res.writeHead(416, { 'Content-Range': `bytes */${st.size}` });
        res.end();
        return true;
      }
      end = Math.min(end, st.size - 1);
      headers['Content-Range'] = `bytes ${start}-${end}/${st.size}`;
      headers['Content-Length'] = end - start + 1;
      res.writeHead(206, headers);
      fs.createReadStream(safePath, { start, end }).pipe(res);
      return true;
    }
  }
  headers['Content-Length'] = st.size;
  res.writeHead(200, headers);
  if (req.method === 'HEAD') return res.end() || true;
  fs.createReadStream(safePath).pipe(res);
  return true;
}

function originOf(req) {
  const fwd = req.headers['x-forwarded-proto'];
  const proto = fwd ? String(fwd).split(',')[0].trim() : (req.socket && req.socket.encrypted ? 'https' : 'http');
  const host = req.headers['x-forwarded-host'] || req.headers.host || `127.0.0.1:${PORT}`;
  return `${proto}://${host}`;
}

function shareOriginOf(req) {
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(':')[0];
  const dh = directHttps ? directHttps.status() : null;
  if (dh && dh.enabled && dh.trusted && dh.url && /\.ts\.net$/i.test(host)) {
    return dh.url;
  }
  return originOf(req);
}

function parseListParam(val) {
  if (Array.isArray(val)) return val.map((v) => String(v).trim()).filter(Boolean);
  if (!val) return [];
  return String(val).split(',').map((v) => v.trim()).filter(Boolean);
}

async function handleApi(req, res, u) {
  const pathname = u.pathname;
  const adminWs = manager.getWorkspace('admin');

  if (req.method === 'GET' && pathname === '/api/health') {
    return sendJson(res, 200, {
      ok: true,
      service: 'telecloud-drive',
      version: '1.5.12',
      uptimeSec: Math.round(process.uptime()),
      tgAuthorized: adminWs.storage.authorized,
      usersCount: manager.userRecords.size,
      directHttps: directHttps ? directHttps.status() : { enabled: false },
    });
  }

  if (req.method === 'GET' && pathname === '/api/app/latest') {
    const orig = originOf(req);
    let meta = {
      version: '1.5.12',
      versionCode: 19,
      githubApkUrl: 'https://github.com/VCAMLOARD/telecloud-drive/releases/download/v1.5.12/TeleCloud-Universal-Mobile-TV.apk',
      releaseNotes: 'Auto-updater, family self-signup with personal Telegram vault, resumable APK downloads, and 4-frame video face segregation.',
    };
    try {
      const custom = JSON.parse(fs.readFileSync(path.join(PUBLIC_DIR, 'latest.json'), 'utf8'));
      if (custom && typeof custom === 'object') meta = { ...meta, ...custom };
    } catch {}
    return sendJson(res, 200, {
      ...meta,
      apkUrl: `${orig}/downloads/TeleCloud.apk`,
      winZipUrl: `${orig}/downloads/TeleCloud-Windows11-VirtualDrive.zip`,
    });
  }

  function ensureInviteConfig() {
    if (!adminWs.cfg.familyInviteCode) {
      const rnd = crypto.randomBytes(4).toString('hex').toUpperCase();
      adminWs.cfg.familyInviteCode = `TC-${rnd}`;
      if (typeof adminWs.cfg.familyInviteEnabled !== 'boolean') {
        adminWs.cfg.familyInviteEnabled = true;
      }
      adminWs.auth.save();
    }
    return {
      enabled: adminWs.cfg.familyInviteEnabled !== false,
      code: adminWs.cfg.familyInviteCode,
    };
  }

  if (req.method === 'POST' && pathname === '/api/auth/register') {
    const body = await readJsonBody(req);
    const ip = adminWs.auth.getClientIp(req);
    if (adminWs.auth.isRateLimited(ip)) {
      throw Object.assign(new Error('Too many failed attempts. Try again in 10 minutes.'), { status: 429 });
    }
    const inv = ensureInviteConfig();
    if (!inv.enabled) {
      throw Object.assign(new Error('Family self-signup is currently disabled by the server admin.'), { status: 403 });
    }
    const provided = Buffer.from(String(body.inviteCode || '').trim().toUpperCase(), 'utf8');
    const expected = Buffer.from(String(inv.code || '').trim().toUpperCase(), 'utf8');
    if (provided.length !== expected.length || !crypto.timingSafeEqual(provided, expected)) {
      adminWs.auth.recordFailure(ip);
      throw Object.assign(new Error('Invalid family invite code.'), { status: 403 });
    }
    adminWs.auth.clearFailure(ip);
    const created = manager.createUser({
      username: body.username,
      password: body.password,
      storageMode: 'own',
    });
    const loginRes = created.ws.auth.login(created.username, body.password, ip);
    await created.ws.ensureBooted().catch(() => {});
    return sendJson(res, 201, {
      ...loginRes,
      role: created.role,
      storageMode: created.ws.storageMode,
      encryptionMode: created.ws.cfg.encryptionMode || 'vault',
      vaultEnabled: Boolean(created.ws.index.meta.vault),
      vaultUnlocked: Boolean(created.ws.storage.masterKey),
      tgAuthorized: created.ws.storage.authorized,
      me: created.ws.storage.meInfo,
      channel: created.ws.storage.channelInfo,
    });
  }

  if (req.method === 'POST' && pathname === '/api/auth/login') {
    const body = await readJsonBody(req);
    const ip = adminWs.auth.getClientIp(req);
    if (adminWs.auth.isRateLimited(ip)) {
      throw Object.assign(new Error('Too many failed login attempts. Try again in 10 minutes.'), { status: 429 });
    }
    const targetWs = manager.getWorkspace(body.username);
    if (!targetWs) {
      adminWs.auth.recordFailure(ip);
      throw Object.assign(new Error('Invalid username or password'), { status: 401 });
    }
    let loginRes;
    try {
      loginRes = targetWs.auth.login(body.username, body.password, ip);
    } catch (e) {
      if (targetWs !== adminWs && e.status === 401) adminWs.auth.recordFailure(ip);
      throw e;
    }
    adminWs.auth.clearFailure(ip);
    await targetWs.ensureBooted();
    return sendJson(res, 200, {
      ...loginRes,
      role: targetWs.role,
      encryptionMode: targetWs.cfg.encryptionMode || 'vault',
      vaultEnabled: Boolean(targetWs.index.meta.vault),
      vaultUnlocked: Boolean(targetWs.storage.masterKey),
      tgAuthorized: targetWs.storage.authorized,
      me: targetWs.storage.meInfo,
      channel: targetWs.storage.channelInfo,
    });
  }

  // Authenticated routes (Bearer token, Basic auth, or signed ?st=/?token= with optional ?u=<user>)
  const avatarMatch = /^\/api\/ai\/people\/([^/]+)\/avatar$/.exec(pathname);
  const streamTarget = avatarMatch
    ? `ai-avatar:${decodeURIComponent(avatarMatch[1])}`
    : (u.searchParams.get('path') ? norm(u.searchParams.get('path')) : null);
  const allowSigned = (
    ['/api/stream', '/api/download', '/api/preview', '/api/export/download'].includes(pathname) ||
    (req.method === 'GET' && (pathname === '/api/fs/thumb' || Boolean(avatarMatch)))
  );
  const authRes = manager.authenticateApiRequest(
    req,
    u,
    allowSigned ? (streamTarget || pathname) : null,
    allowSigned,
  );
  if (!authRes.ok) {
    return sendJson(res, authRes.status || 401, { error: authRes.error || 'Unauthorized' });
  }

  const ws = authRes.ws;
  await ws.ensureBooted();
  const { auth, cfg, index, storage, uploads, vaultRecovery, shares, thumbs, peopleAi, contentSearch, renderQueue } = ws;

  if (req.method === 'GET' && pathname === '/api/status') {
    return sendJson(res, 200, {
      username: cfg.username,
      role: ws.role,
      storageMode: ws.storageMode,
      tg: {
        hasCredentials: storage.hasCredentials(),
        apiId: cfg.tgApiId || null,
        authorized: storage.authorized,
        phone: storage.meInfo?.phone ? '+' + String(storage.meInfo.phone).replace(/^\+/, '') : null,
        me: storage.meInfo,
        channel: storage.channelInfo,
        quotaPausedUntil: storage.quotaPausedUntil || 0,
      },
      vault: {
        enabled: Boolean(index.meta.vault),
        unlocked: Boolean(storage.masterKey),
        encryptionMode: cfg.encryptionMode || 'vault',
        keyId: index.meta.vault?.id || null,
        recovery: vaultRecovery.getPublicStatus(),
      },
      stats: index.stats(),
      activeUploads: uploads.sessions.size,
      webdavUrl: `${originOf(req)}${MOUNT_PREFIX}/`,
      ai: peopleAi.getStatus(),
      search: contentSearch.getStatus(),
    });
  }

  if (req.method === 'POST' && pathname === '/api/auth/password') {
    const body = await readJsonBody(req);
    const newToken = auth.changePassword(body.currentPassword, body.newPassword);
    return sendJson(res, 200, { ok: true, token: newToken });
  }

  if (req.method === 'GET' && pathname === '/api/pair') {
    const base = originOf(req);
    const payload = JSON.stringify({
      app: 'telecloud-drive',
      url: base,
      username: cfg.username,
      webdavUrl: `${base}${MOUNT_PREFIX}/`,
    });
    const qrDataUrl = await QRCode.toDataURL(payload, { margin: 2, width: 240 });
    return sendJson(res, 200, {
      url: base,
      webdavUrl: `${base}${MOUNT_PREFIX}/`,
      username: cfg.username,
      qrDataUrl,
    });
  }

  // ---------- Admin Multi-User Management ----------
  if (pathname.startsWith('/api/admin/')) {
    if (ws.role !== 'admin') {
      return sendJson(res, 403, { error: 'Admin role required' });
    }
    if (req.method === 'GET' && pathname === '/api/admin/invite') {
      return sendJson(res, 200, ensureInviteConfig());
    }
    if (req.method === 'POST' && pathname === '/api/admin/invite') {
      const body = await readJsonBody(req);
      ensureInviteConfig();
      if (typeof body.enabled === 'boolean') adminWs.cfg.familyInviteEnabled = body.enabled;
      if (body.regenerate) {
        adminWs.cfg.familyInviteCode = `TC-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
      }
      adminWs.auth.save();
      return sendJson(res, 200, ensureInviteConfig());
    }
    if (req.method === 'GET' && pathname === '/api/admin/users') {
      return sendJson(res, 200, { users: manager.listUsers() });
    }
    if (req.method === 'POST' && pathname === '/api/admin/users') {
      const body = await readJsonBody(req);
      const created = manager.createUser({
        username: body.username,
        password: body.password,
        storageMode: body.storageMode === 'shared' ? 'shared' : 'own',
      });
      if (created.storageMode === 'shared') {
        await created.ws.ensureBooted().catch(() => {});
      }
      return sendJson(res, 201, {
        ok: true,
        user: {
          username: created.username,
          role: created.role,
          storageMode: created.storageMode,
          createdAt: created.createdAt,
        },
      });
    }
    const modeUserMatch = /^\/api\/admin\/users\/([a-zA-Z0-9_-]+)\/storage-mode$/.exec(pathname);
    if (req.method === 'POST' && modeUserMatch) {
      const body = await readJsonBody(req);
      const resMode = await manager.setUserStorageMode(modeUserMatch[1], body.storageMode);
      return sendJson(res, 200, { ok: true, ...resMode });
    }
    const delUserMatch = /^\/api\/admin\/users\/([a-zA-Z0-9_-]+)$/.exec(pathname);
    if (req.method === 'DELETE' && delUserMatch) {
      await manager.deleteUser(delUserMatch[1], true);
      return sendJson(res, 200, { ok: true });
    }
    return sendJson(res, 404, { error: 'Admin endpoint not found' });
  }

  // ---------- Telegram Secondary Account Auth ----------
  if (req.method === 'POST' && pathname === '/api/tg/credentials') {
    const body = await readJsonBody(req);
    await storage.setAppCredentials(body.apiId, body.apiHash);
    cfg.tgApiId = storage.apiId;
    cfg.tgApiHash = storage.apiHash;
    cfg.tgSession = '';
    cfg.tgChannel = null;
    auth.save();
    return sendJson(res, 200, { ok: true, apiId: cfg.tgApiId });
  }

  if (req.method === 'POST' && pathname === '/api/tg/qr-start') {
    const state = await storage.startQrLogin(async () => {
      await ws.finalizeTelegramLogin();
    });
    return sendJson(res, 200, state);
  }

  if (req.method === 'GET' && pathname === '/api/tg/qr-poll') {
    return sendJson(res, 200, {
      ...storage.getQrState(),
      authorized: storage.authorized,
      me: storage.meInfo,
      channel: storage.channelInfo,
    });
  }

  if (req.method === 'POST' && pathname === '/api/tg/phone-start') {
    const body = await readJsonBody(req);
    const r = await storage.sendPhoneCode(body.phone);
    return sendJson(res, 200, r);
  }

  if (req.method === 'POST' && pathname === '/api/tg/phone-verify') {
    const body = await readJsonBody(req);
    const r = await storage.signInCode(body.code);
    if (!r.needPassword) await ws.finalizeTelegramLogin();
    return sendJson(res, 200, { ...r, channel: storage.channelInfo });
  }

  if (req.method === 'POST' && pathname === '/api/tg/2fa') {
    const body = await readJsonBody(req);
    const r = await storage.check2faPassword(body.password, async () => {
      await ws.finalizeTelegramLogin();
    });
    return sendJson(res, 200, { ...r, channel: storage.channelInfo });
  }

  if (req.method === 'POST' && pathname === '/api/tg/logout') {
    await storage.logout();
    cfg.tgSession = '';
    cfg.tgChannel = null;
    auth.save();
    return sendJson(res, 200, { ok: true });
  }

  if (req.method === 'GET' && pathname === '/api/tg/channels') {
    const channels = await storage.listOwnedPrivateChannels();
    return sendJson(res, 200, { current: storage.channelInfo, channels });
  }

  if (req.method === 'POST' && pathname === '/api/tg/channel') {
    const body = await readJsonBody(req);
    const ch = await storage.selectOrCreateChannel({
      channelId: body.channelId,
      createTitle: body.createTitle,
    });
    cfg.tgChannel = ch;
    auth.save();
    try {
      const remote = await storage.findLatestIndex(0);
      if (remote && remote.data && index.stats().files === 0) {
        index.fromJSON(remote.data);
        index.ensureEncryptedFolder();
        index.saveNow();
      }
    } catch {}
    return sendJson(res, 200, { ok: true, channel: ch });
  }

  // ---------- Encryption Vault & Recovery ----------
  if (req.method === 'POST' && pathname === '/api/vault/setup') {
    const body = await readJsonBody(req);
    const mode = body.mode === 'full' ? 'full' : 'vault';
    if (index.meta.vault) {
      return sendJson(res, 409, { error: 'Encryption vault already exists. Unlock it instead.' });
    }
    const { chave, cofre } = criarCofre(body.password);
    index.meta.vault = cofre;
    index.ensureEncryptedFolder();
    index.changed();
    index.saveNow();
    storage.masterKey = chave;
    cfg.encryptionMode = mode;
    auth.save();
    return sendJson(res, 200, { ok: true, keyId: cofre.id, encryptionMode: mode, unlocked: true });
  }

  if (req.method === 'POST' && pathname === '/api/vault/unlock') {
    const body = await readJsonBody(req);
    if (!index.meta.vault) {
      return sendJson(res, 404, { error: 'Encryption vault has not been set up yet.' });
    }
    const vf = ws._vaultUnlockFail || (ws._vaultUnlockFail = { count: 0, until: 0 });
    if (Date.now() < vf.until) {
      const waitSec = Math.ceil((vf.until - Date.now()) / 1000);
      res.setHeader('Retry-After', String(waitSec));
      return sendJson(res, 429, { error: `Too many wrong vault passphrase attempts. Try again in ${waitSec}s.` });
    }
    let key;
    try {
      key = abrirCofre(index.meta.vault, body.password);
    } catch (e) {
      vf.count++;
      if (vf.count >= 6) {
        vf.until = Date.now() + 10 * 60 * 1000;
        vf.count = 0;
        log(`[${ws.username}] Vault unlock locked for 10 min after repeated wrong passphrases`);
      }
      throw e;
    }
    vf.count = 0;
    const active2fa = vaultRecovery.enabled2faMethods();
    if (vaultRecovery.state.require2faOnUnlock && active2fa.length > 0) {
      if (!body.twoFactorCode) {
        return sendJson(res, 200, { ok: false, need2fa: true, unlocked: false, methods: active2fa });
      }
      vaultRecovery.verifySecondFactor({
        method: body.twoFactorMethod || active2fa[0],
        code: body.twoFactorCode,
      });
    }
    storage.masterKey = key;
    return sendJson(res, 200, { ok: true, keyId: idChave(key), unlocked: true });
  }

  if (req.method === 'POST' && pathname === '/api/vault/lock') {
    storage.masterKey = null;
    return sendJson(res, 200, { ok: true, unlocked: false });
  }

  if (req.method === 'POST' && pathname === '/api/vault/mode') {
    const body = await readJsonBody(req);
    const mode = body.mode === 'full' ? 'full' : 'vault';
    if (mode === 'full' && !index.meta.vault) {
      return sendJson(res, 400, { error: 'Set up an encryption password first.' });
    }
    cfg.encryptionMode = mode;
    auth.save();
    return sendJson(res, 200, { ok: true, encryptionMode: mode });
  }

  if (req.method === 'GET' && pathname === '/api/vault/recovery/status') {
    return sendJson(res, 200, vaultRecovery.getPublicStatus());
  }
  if (req.method === 'POST' && pathname === '/api/vault/recovery/key') {
    const body = await readJsonBody(req);
    return sendJson(res, 200, vaultRecovery.generateRecoveryKeyBackup(body.currentPassword));
  }
  if (req.method === 'POST' && pathname === '/api/vault/recovery/totp/init') {
    const body = await readJsonBody(req);
    return sendJson(res, 200, await vaultRecovery.initTotpSetup(body.currentPassword));
  }
  if (req.method === 'POST' && pathname === '/api/vault/recovery/totp/confirm') {
    const body = await readJsonBody(req);
    return sendJson(res, 200, vaultRecovery.confirmTotpSetup(body));
  }
  if (req.method === 'POST' && pathname === '/api/vault/recovery/telegram') {
    const body = await readJsonBody(req);
    return sendJson(res, 200, vaultRecovery.setTelegramOtp(body));
  }
  if (req.method === 'POST' && pathname === '/api/vault/recovery/email') {
    const body = await readJsonBody(req);
    return sendJson(res, 200, vaultRecovery.setEmailOtp(body));
  }
  if (req.method === 'POST' && pathname === '/api/vault/recovery/disable') {
    const body = await readJsonBody(req);
    return sendJson(res, 200, vaultRecovery.disableMethod(body.method));
  }
  if (req.method === 'POST' && pathname === '/api/vault/recovery/require-2fa') {
    const body = await readJsonBody(req);
    return sendJson(res, 200, vaultRecovery.setRequire2faOnUnlock(body));
  }
  if (req.method === 'POST' && pathname === '/api/vault/recovery/send-otp') {
    const body = await readJsonBody(req);
    return sendJson(res, 200, await vaultRecovery.sendOtpChallenge(body.method, body.purpose || 'recovery'));
  }
  if (req.method === 'POST' && pathname === '/api/vault/recovery/reset') {
    const body = await readJsonBody(req);
    return sendJson(res, 200, vaultRecovery.resetPassphrase(body));
  }

  // ---------- Public Share Links (/api/shares) ----------
  if (req.method === 'GET' && pathname === '/api/shares') {
    return sendJson(res, 200, { shares: shares.list(shareOriginOf(req)) });
  }
  if (req.method === 'POST' && pathname === '/api/shares') {
    const body = await readJsonBody(req);
    const created = shares.create({
      targetPath: body.path,
      allowDownload: Boolean(body.allowDownload),
      expiresInHours: Number(body.expiresInHours || 0),
      password: body.password || '',
    }, shareOriginOf(req));
    return sendJson(res, 201, { ok: true, share: created });
  }
  const shareDelMatch = /^\/api\/shares\/([A-Za-z0-9_-]+)$/.exec(pathname);
  if (req.method === 'DELETE' && shareDelMatch) {
    return sendJson(res, 200, { ok: shares.revoke(shareDelMatch[1]) });
  }

  // ---------- File & Folder Management ----------
  if (req.method === 'GET' && pathname === '/api/fs/folders') {
    const folders = [];
    for (const n of index.nodes.values()) {
      if (n.type === 'dir') folders.push(n.path);
    }
    folders.sort((a, b) => (a === '/' ? -1 : b === '/' ? 1 : a.localeCompare(b)));
    return sendJson(res, 200, { folders });
  }

  if (req.method === 'GET' && pathname === '/api/fs/list') {
    const dirPath = norm(u.searchParams.get('path') || '/');
    const node = index.get(dirPath);
    if (!node || node.type !== 'dir') {
      return sendJson(res, 404, { error: 'Folder not found' });
    }
    const orig = originOf(req);
    const entries = index.list(dirPath).map((n) => formatEntry(n, ws, orig));
    return sendJson(res, 200, {
      path: node.path,
      entries,
      stats: index.stats(),
    });
  }

  if (req.method === 'GET' && pathname === '/api/fs/search') {
    const q = u.searchParams.get('q') || '';
    const root = norm(u.searchParams.get('path') || '/');
    const deep = u.searchParams.get('deep') !== '0';
    const orig = originOf(req);
    const byKey = new Map();
    for (const n of index.search(q, root)) {
      const entry = formatEntry(n, ws, orig);
      entry.matchType = 'name';
      byKey.set(keyOf(n.path), entry);
    }
    if (deep && q.trim()) {
      for (const hit of contentSearch.searchContent(q, root)) {
        const k = keyOf(hit.node.path);
        const existing = byKey.get(k);
        if (existing) {
          existing.matchSnippet = hit.matchSnippet;
          if (!existing.matchType) existing.matchType = hit.matchType;
        } else {
          const entry = formatEntry(hit.node, ws, orig);
          entry.matchType = hit.matchType;
          entry.matchSnippet = hit.matchSnippet;
          byKey.set(k, entry);
        }
      }
      const ql = q.trim().toLowerCase();
      for (const n of index.nodes.values()) {
        if (n.type !== 'file') continue;
        if (root !== '/' && !keyOf(n.path).startsWith(keyOf(root) + '/')) continue;
        const ppl = peopleAi.getFilePeople(n.path);
        if (ppl.some((p) => p.name.toLowerCase().includes(ql))) {
          const k = keyOf(n.path);
          if (!byKey.has(k)) {
            const entry = formatEntry(n, ws, orig);
            entry.matchType = 'person';
            entry.matchSnippet = `Person: ${ppl.map((p) => p.name).join(', ')}`;
            byKey.set(k, entry);
          }
        }
      }
    }
    if (u.searchParams.get('ai') === '1' && q.trim() && peopleAi.data.enabled !== false && peopleAi.data.geminiApiKey) {
      const candidates = [];
      for (const n of index.nodes.values()) {
        if (n.type !== 'file') continue;
        if (root !== '/' && !keyOf(n.path).startsWith(keyOf(root) + '/')) continue;
        const rec = contentSearch.docs[keyOf(n.path)];
        const snippet = rec && !rec.encrypted ? rec.text : '';
        candidates.push({
          path: n.path,
          name: baseOf(n.path),
          people: peopleAi.getFilePeople(n.path).map((x) => x.name),
          snippet,
        });
      }
      const aiHits = await peopleAi.aiSearchRank(q, candidates).catch(() => []);
      for (const hit of aiHits) {
        const node = index.get(hit.path);
        if (!node || node.type !== 'file') continue;
        const k = keyOf(node.path);
        const existing = byKey.get(k);
        if (existing) {
          if (!existing.matchSnippet && hit.reason) existing.matchSnippet = `AI: ${hit.reason}`;
        } else {
          const entry = formatEntry(node, ws, orig);
          entry.matchType = 'ai';
          entry.matchSnippet = hit.reason ? `AI: ${hit.reason}` : 'Matched by Gemini AI';
          byKey.set(k, entry);
        }
      }
    }
    return sendJson(res, 200, { query: q, deep, entries: [...byKey.values()] });
  }

  if (req.method === 'GET' && pathname === '/api/search/status') {
    return sendJson(res, 200, contentSearch.getStatus());
  }

  if (req.method === 'POST' && pathname === '/api/search/index') {
    const body = await readJsonBody(req);
    return sendJson(res, 202, contentSearch.startBatchIndex({ force: Boolean(body.force) }));
  }

  if (req.method === 'GET' && pathname === '/api/fs/thumb') {
    const p = norm(u.searchParams.get('path') || '/');
    const node = index.get(p);
    if (!node || node.type !== 'file') return sendJson(res, 404, { error: 'File not found' });
    const resThumb = thumbs.get(p, {
      encrypted: Boolean(node.encrypted || (node.parts || []).some((pt) => pt.cx)),
      masterKey: storage.masterKey,
    });
    if (!resThumb) return sendJson(res, 404, { error: 'No thumbnail cached' });
    res.writeHead(200, {
      'Content-Type': resThumb.mime,
      'Content-Length': resThumb.buf.length,
      'Cache-Control': 'private, max-age=86400',
    });
    return res.end(resThumb.buf);
  }

  if (req.method === 'POST' && pathname === '/api/fs/thumb') {
    const p = norm(u.searchParams.get('path') || '/');
    const node = index.get(p);
    if (!node || node.type !== 'file') return sendJson(res, 404, { error: 'File not found' });
    const buf = await readBinaryBody(req, 512 * 1024);
    const encrypted = Boolean(node.encrypted || (node.parts || []).some((pt) => pt.cx));
    const saved = thumbs.put(p, buf, { encrypted, masterKey: storage.masterKey });
    peopleAi.enqueueAutoScan(p);
    return sendJson(res, 200, saved);
  }

  // ---------- Gemini AI People / Face Tagging ----------
  if (req.method === 'GET' && pathname === '/api/ai/status') {
    return sendJson(res, 200, peopleAi.getStatus());
  }

  if (req.method === 'POST' && pathname === '/api/ai/config') {
    const body = await readJsonBody(req);
    return sendJson(res, 200, peopleAi.setConfig({
      apiKey: body.apiKey,
      model: body.model,
      enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined,
    }));
  }

  if (req.method === 'POST' && pathname === '/api/ai/file/ask') {
    const body = await readJsonBody(req);
    const ans = await peopleAi.askAboutFile(body.path, body.question || body.prompt, { contentSearch });
    return sendJson(res, 200, ans);
  }

  if (req.method === 'POST' && pathname === '/api/ai/lyrics') {
    const body = await readJsonBody(req);
    const out = await peopleAi.generateLyricsAndMood({
      mood: body.mood,
      randomMood: Boolean(body.randomMood),
      theme: body.theme,
      title: body.title,
      durationSec: Number(body.durationSec || 25),
    });
    return sendJson(res, 200, out);
  }

  if (req.method === 'POST' && pathname === '/api/ai/music') {
    const body = await readJsonBody(req);
    const gen = await peopleAi.generateMusicTrack({
      prompt: body.prompt,
      mood: body.mood,
      randomMood: Boolean(body.randomMood),
      lyrics: body.lyrics,
    });
    const savePath = norm(body.savePath || `/Highlights/AI_Music_${Date.now()}${gen.ext}`);
    const initRes = uploads.init({
      targetPath: savePath,
      size: gen.buf.length,
      mtime: Date.now(),
      mime: gen.mime,
      encrypt: Boolean(body.encrypt),
    });
    try {
      await uploads.writeBuffer(initRes.uploadId, gen.buf, 0);
      const node = await uploads.complete(initRes.uploadId);
      const orig = originOf(req);
      const entry = formatEntry(node, ws, orig);
      const st = auth.signStreamToken(node.path);
      return sendJson(res, 200, {
        ok: true,
        promptUsed: gen.promptUsed,
        entry,
        streamUrl: `${orig}/api/stream?path=${encodeURIComponent(node.path)}&st=${encodeURIComponent(st)}&u=${encodeURIComponent(ws.username)}`,
      });
    } catch (e) {
      await uploads.abort(initRes.uploadId).catch(() => {});
      throw e;
    }
  }

  // ---------- Cloud GPU Render Queue (Colab / Kaggle Workers) ----------
  if (req.method === 'GET' && pathname === '/api/render/jobs') {
    return sendJson(res, 200, { jobs: renderQueue.listJobs() });
  }
  if (req.method === 'POST' && pathname === '/api/render/jobs') {
    const body = await readJsonBody(req);
    const job = renderQueue.createJob(body);
    return sendJson(res, 201, { ok: true, job });
  }
  if (req.method === 'GET' && pathname === '/api/render/jobs/next') {
    const job = renderQueue.claimNextJob(u.searchParams.get('worker') || 'colab');
    if (!job) return sendJson(res, 200, { job: null });
    const orig = originOf(req);
    const itemUrls = job.items.map((ip) => {
      const n = index.get(ip);
      const st = auth.signStreamToken(ip);
      return {
        path: ip,
        name: n ? baseOf(n.path) : ip.split('/').pop(),
        streamUrl: `${orig}/api/stream?path=${encodeURIComponent(ip)}&st=${encodeURIComponent(st)}&u=${encodeURIComponent(ws.username)}`,
      };
    });
    let musicUrl = '';
    if (job.musicPath) {
      const stM = auth.signStreamToken(job.musicPath);
      musicUrl = `${orig}/api/stream?path=${encodeURIComponent(job.musicPath)}&st=${encodeURIComponent(stM)}&u=${encodeURIComponent(ws.username)}`;
    }
    return sendJson(res, 200, { job: { ...job, itemUrls, musicUrl } });
  }
  const renderUpdateMatch = /^\/api\/render\/jobs\/([a-zA-Z0-9_-]+)\/update$/.exec(pathname);
  if (req.method === 'POST' && renderUpdateMatch) {
    const body = await readJsonBody(req);
    const job = renderQueue.updateJob(renderUpdateMatch[1], body);
    return sendJson(res, 200, { ok: true, job });
  }
  const renderDelMatch = /^\/api\/render\/jobs\/([a-zA-Z0-9_-]+)$/.exec(pathname);
  if (req.method === 'DELETE' && renderDelMatch) {
    return sendJson(res, 200, { ok: renderQueue.deleteJob(renderDelMatch[1]) });
  }

  if (req.method === 'GET' && pathname === '/api/ai/people') {
    const orig = originOf(req);
    const people = peopleAi.listPeople({
      origin: orig,
      username: ws.username,
      signToken: (target) => auth.signStreamToken(target),
    });
    const personId = u.searchParams.get('personId');
    let files = null;
    if (personId) {
      const match = people.find((x) => x.id === personId);
      files = (match?.files || [])
        .map((fp) => index.get(fp))
        .filter(Boolean)
        .map((n) => formatEntry(n, ws, orig));
    }
    return sendJson(res, 200, { people, files });
  }

  if (req.method === 'GET' && avatarMatch) {
    const pid = decodeURIComponent(avatarMatch[1]);
    const av = peopleAi.getAvatar(pid);
    if (!av) return sendJson(res, 404, { error: 'Avatar not found' });
    res.writeHead(200, {
      'Content-Type': av.mime,
      'Content-Length': av.buf.length,
      'Cache-Control': 'private, max-age=3600',
    });
    return res.end(av.buf);
  }

  if (req.method === 'POST' && avatarMatch) {
    const pid = decodeURIComponent(avatarMatch[1]);
    const buf = await readBinaryBody(req, 300 * 1024);
    return sendJson(res, 200, peopleAi.setAvatar(pid, buf));
  }

  const renameMatch = /^\/api\/ai\/people\/([^/]+)\/rename$/.exec(pathname);
  if (req.method === 'POST' && renameMatch) {
    const body = await readJsonBody(req);
    const updated = peopleAi.renamePerson(decodeURIComponent(renameMatch[1]), body.name);
    return sendJson(res, 200, { ok: true, person: updated });
  }

  if (req.method === 'POST' && pathname === '/api/ai/people/merge') {
    const body = await readJsonBody(req);
    const merged = peopleAi.mergePeople(body.sourceId, body.targetId);
    return sendJson(res, 200, { ok: true, person: merged });
  }

  if (req.method === 'POST' && pathname === '/api/ai/people/automerge') {
    return sendJson(res, 202, peopleAi.startAutoMergeDuplicates());
  }

  const delPersonMatch = /^\/api\/ai\/people\/([^/]+)$/.exec(pathname);
  if (req.method === 'DELETE' && delPersonMatch) {
    return sendJson(res, 200, peopleAi.deletePerson(decodeURIComponent(delPersonMatch[1])));
  }

  if (req.method === 'GET' && pathname === '/api/ai/file/people') {
    const p = norm(u.searchParams.get('path') || '/');
    const orig = originOf(req);
    const node = index.get(p);
    let thumbUrl = '';
    if (node && thumbs.has(p)) {
      const st = auth.signStreamToken(p);
      thumbUrl = `${orig}/api/fs/thumb?path=${encodeURIComponent(p)}&st=${encodeURIComponent(st)}&u=${encodeURIComponent(ws.username)}`;
    }
    const people = peopleAi.getFilePeople(p, {
      origin: orig,
      username: ws.username,
      signToken: (target) => auth.signStreamToken(target),
    });
    return sendJson(res, 200, { path: p, thumbUrl, people });
  }

  if (req.method === 'POST' && pathname === '/api/ai/file/tag') {
    const body = await readJsonBody(req);
    const ppl = peopleAi.tagFile(body.path, { personId: body.personId, newName: body.newName });
    return sendJson(res, 200, { ok: true, people: ppl });
  }

  if (req.method === 'POST' && pathname === '/api/ai/file/reassign') {
    const body = await readJsonBody(req);
    const ppl = peopleAi.reassignFilePerson(body.path, {
      oldPersonId: body.oldPersonId,
      newPersonId: body.newPersonId,
      newName: body.newName,
      mergeAll: Boolean(body.mergeAll),
    });
    return sendJson(res, 200, { ok: true, people: ppl });
  }

  if (req.method === 'POST' && pathname === '/api/ai/file/untag') {
    const body = await readJsonBody(req);
    const ppl = peopleAi.untagFile(body.path, body.personId);
    return sendJson(res, 200, { ok: true, people: ppl });
  }

  if (req.method === 'POST' && pathname === '/api/ai/scan') {
    const body = await readJsonBody(req);
    if (body.path) {
      const ppl = await peopleAi.scanFile(body.path);
      return sendJson(res, 200, { ok: true, people: ppl, status: peopleAi.getStatus() });
    }
    return sendJson(res, 202, peopleAi.startBatchScan({ paths: body.paths, force: Boolean(body.force) }));
  }

  if (req.method === 'POST' && pathname === '/api/ai/scan-frames') {
    const body = await readJsonBody(req, 2 * 1024 * 1024);
    const orig = originOf(req);
    const ppl = await peopleAi.scanMediaFrames(body.path, body.frames, {
      origin: orig,
      username: ws.username,
      signToken: (target) => auth.signStreamToken(target),
    });
    return sendJson(res, 200, { ok: true, people: ppl, status: peopleAi.getStatus() });
  }

  if (req.method === 'POST' && pathname === '/api/fs/mkdir') {
    const body = await readJsonBody(req);
    const target = norm(body.path);
    if (target === '/') return sendJson(res, 400, { error: 'Invalid folder path' });
    const node = index.mkdirp(target);
    return sendJson(res, 201, { ok: true, entry: formatEntry(node) });
  }

  if (req.method === 'POST' && pathname === '/api/fs/move') {
    const body = await readJsonBody(req);
    const removed = index.move(body.from, body.to, body.overwrite !== false);
    if (removed.length) uploads._cleanupOrphans(removed);
    thumbs.move(body.from, body.to);
    peopleAi.onFileMoved(body.from, body.to);
    contentSearch.onFileMoved(body.from, body.to);
    return sendJson(res, 200, { ok: true, entry: formatEntry(index.get(norm(body.to)), ws, originOf(req)) });
  }

  if (req.method === 'POST' && pathname === '/api/fs/copy') {
    const body = await readJsonBody(req);
    const removed = index.copy(body.from, body.to, body.overwrite !== false);
    if (removed.length) uploads._cleanupOrphans(removed);
    return sendJson(res, 200, { ok: true, entry: formatEntry(index.get(norm(body.to)), ws, originOf(req)) });
  }

  const deleteOrphanPartsImmediate = async (removedParts) => {
    if (!removedParts || !removedParts.length) return;
    const used = index.usedTags();
    const toDel = [];
    for (const pt of removedParts) {
      if (pt.chat && !pt.dono) continue;
      if (!used.has(`tdc:${pt.msgId}`)) toDel.push(pt.msgId);
    }
    if (toDel.length) await storage.deleteMessages(toDel).catch(() => {});
  };

  if ((req.method === 'DELETE' && pathname === '/api/fs/item') || (req.method === 'POST' && pathname === '/api/fs/delete')) {
    let targetPath = u.searchParams.get('path');
    if (!targetPath && req.method === 'POST') {
      const body = await readJsonBody(req);
      targetPath = body.path;
    }
    const p = norm(targetPath);
    if (p === '/' || keyOf(p) === '/encrypted') {
      return sendJson(res, 403, { error: 'Root / or /Encrypted vault folder cannot be deleted directly.' });
    }
    const removed = index.remove(p);
    thumbs.remove(p);
    peopleAi.onFileDeleted(p);
    contentSearch.onFileDeleted(p);
    await deleteOrphanPartsImmediate(removed);
    return sendJson(res, 200, { ok: true, deletedParts: removed.length });
  }

  if (req.method === 'POST' && pathname === '/api/fs/delete-batch') {
    const body = await readJsonBody(req);
    const list = Array.isArray(body.paths) ? body.paths : [];
    const allRemoved = [];
    for (const raw of list) {
      const p = norm(raw);
      if (p === '/' || keyOf(p) === '/encrypted') continue;
      try {
        allRemoved.push(...index.remove(p));
        thumbs.remove(p);
        peopleAi.onFileDeleted(p);
        contentSearch.onFileDeleted(p);
      } catch {}
    }
    await deleteOrphanPartsImmediate(allRemoved);
    return sendJson(res, 200, { ok: true, deletedParts: allRemoved.length });
  }

  if (req.method === 'POST' && pathname === '/api/fs/set-encrypted') {
    const body = await readJsonBody(req);
    const p = norm(body.path);
    const wantEncrypt = Boolean(body.encrypt);
    const node = index.get(p);
    if (!node || node.type !== 'file') {
      return sendJson(res, 404, { error: 'File not found' });
    }
    if (wantEncrypt && !index.meta.vault) {
      return sendJson(res, 400, { error: 'Create an Encryption Vault passphrase first in Vault & 2FA.' });
    }
    if ((wantEncrypt || (node.parts || []).some((pt) => pt.cx)) && !storage.masterKey) {
      return sendJson(res, 403, { error: 'Encryption vault is locked. Unlock vault first.' });
    }
    const isAlready = Boolean(node.encrypted || (node.parts || []).some((pt) => pt.cx));
    if (isAlready === wantEncrypt) {
      return sendJson(res, 200, { ok: true, entry: formatEntry(node) });
    }
    if ((node.size || 0) === 0) {
      index.putFile(node.path, {
        size: 0,
        parts: [],
        mtime: node.mtime || Date.now(),
        mime: node.mime,
        encrypted: wantEncrypt,
      });
      return sendJson(res, 200, { ok: true, entry: formatEntry(index.get(node.path)) });
    }
    const initRes = uploads.init({
      targetPath: node.path,
      size: node.size || 0,
      mtime: node.mtime || Date.now(),
      mime: node.mime,
      encrypt: wantEncrypt,
    });
    const runReencode = async () => {
      try {
        if ((node.size || 0) > 0) {
          for await (const buf of storage.readFileRange(node, 0, node.size - 1)) {
            if (buf && buf.length) await uploads.writeBuffer(initRes.uploadId, buf, null);
          }
        }
        return await uploads.complete(initRes.uploadId);
      } catch (e) {
        await uploads.abort(initRes.uploadId).catch(() => {});
        throw e;
      }
    };
    if ((node.size || 0) > 15 * 1024 * 1024) {
      runReencode().catch((e) => log(`Background set-encrypted failed for ${node.path}:`, e.message));
      return sendJson(res, 200, {
        ok: true,
        async: true,
        message: `${wantEncrypt ? 'Encrypting' : 'Decrypting'} ${baseOf(node.path)} in background — refresh Drive in a minute.`,
      });
    }
    const updated = await runReencode();
    return sendJson(res, 200, { ok: true, entry: formatEntry(updated, ws, originOf(req)) });
  }

  if (req.method === 'POST' && pathname === '/api/fs/exists') {
    const body = await readJsonBody(req);
    const dir = norm(body.dir || '/');
    const items = Array.isArray(body.files) ? body.files : [];
    const results = items.map((it) => {
      const full = norm(`${dir}/${it.name || ''}`);
      const nd = index.get(full);
      const exists = Boolean(nd && nd.type === 'file' && (it.size === undefined || Number(nd.size) === Number(it.size)));
      return { name: it.name, path: full, exists };
    });
    return sendJson(res, 200, { results });
  }

  if (req.method === 'POST' && pathname === '/api/fs/sign') {
    const body = await readJsonBody(req);
    const p = norm(body.path);
    const node = index.get(p);
    if (!node || node.type !== 'file') {
      return sendJson(res, 404, { error: 'File not found' });
    }
    const st = auth.signStreamToken(p);
    const qp = `path=${encodeURIComponent(p)}&st=${encodeURIComponent(st)}&u=${encodeURIComponent(ws.username)}`;
    return sendJson(res, 200, {
      path: p,
      streamToken: st,
      streamUrl: `${originOf(req)}/api/stream?${qp}`,
      previewUrl: `${originOf(req)}/api/preview?${qp}`,
      downloadUrl: `${originOf(req)}/api/download?${qp}`,
    });
  }

  // ---------- Resumable Chunked & Direct Uploads ----------
  if (req.method === 'POST' && pathname === '/api/upload/init') {
    const body = await readJsonBody(req);
    const resInit = uploads.init({
      targetPath: body.path,
      size: body.size,
      mtime: body.mtime,
      mime: body.mime,
      encrypt: typeof body.encrypt === 'boolean' ? body.encrypt : null,
    });
    return sendJson(res, 201, resInit);
  }

  const statusMatch = /^\/api\/upload\/([a-f0-9]+)\/status$/.exec(pathname);
  if (req.method === 'GET' && statusMatch) {
    return sendJson(res, 200, uploads.getStatus(statusMatch[1]));
  }

  const chunkMatch = /^\/api\/upload\/([a-f0-9]+)\/chunk$/.exec(pathname);
  if (req.method === 'PUT' && chunkMatch) {
    const offsetStr = u.searchParams.get('offset');
    const offset = offsetStr !== null ? Number(offsetStr) : null;
    const buf = await readBinaryBody(req, 64 * 1024 * 1024);
    const out = await uploads.writeBuffer(chunkMatch[1], buf, offset);
    return sendJson(res, 200, out);
  }

  const completeMatch = /^\/api\/upload\/([a-f0-9]+)\/complete$/.exec(pathname);
  if (req.method === 'POST' && completeMatch) {
    const node = await uploads.complete(completeMatch[1]);
    contentSearch.enqueueFile(node.path);
    return sendJson(res, 200, { ok: true, entry: formatEntry(node, ws, originOf(req)) });
  }

  const abortMatch = /^\/api\/upload\/([a-f0-9]+)$/.exec(pathname);
  if (req.method === 'DELETE' && abortMatch) {
    await uploads.abort(abortMatch[1]);
    return sendJson(res, 200, { ok: true });
  }

  if (req.method === 'POST' && pathname === '/api/upload/direct') {
    const targetPath = u.searchParams.get('path');
    if (!targetPath) return sendJson(res, 400, { error: 'Missing ?path=' });
    const sizeHeader = req.headers['content-length'];
    const total = sizeHeader && /^\d+$/.test(sizeHeader) ? Number(sizeHeader) : null;
    const mtime = u.searchParams.get('mtime') ? Number(u.searchParams.get('mtime')) : Date.now();
    const initRes = uploads.init({ targetPath, size: total, mtime });
    try {
      for await (const chunk of req) {
        if (chunk.length) await uploads.writeBuffer(initRes.uploadId, chunk, null);
      }
      const node = await uploads.complete(initRes.uploadId);
      return sendJson(res, 201, { ok: true, entry: formatEntry(node) });
    } catch (e) {
      await uploads.abort(initRes.uploadId).catch(() => {});
      throw e;
    }
  }

  // ---------- Zero-Download Stream / Download / Rich Preview ----------
  if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/api/stream') {
    const p = norm(u.searchParams.get('path') || '/');
    return await serveStream(req, res, { node: index.get(p), storage, download: false });
  }

  if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/api/download') {
    const p = norm(u.searchParams.get('path') || '/');
    return await serveStream(req, res, { node: index.get(p), storage, download: true });
  }

  if (req.method === 'GET' && pathname === '/api/preview') {
    const p = norm(u.searchParams.get('path') || '/');
    const st = u.searchParams.get('st') || auth.signStreamToken(p);
    const streamUrl = `/api/stream?path=${encodeURIComponent(p)}&st=${encodeURIComponent(st)}&u=${encodeURIComponent(ws.username)}`;
    return await servePreview(req, res, { node: index.get(p), storage, streamUrl, allowDownload: true });
  }

  // ---------- Size-Capped & Selective File-Type Bulk Evacuation ----------
  if (req.method === 'POST' && pathname === '/api/export/plan') {
    const body = await readJsonBody(req);
    const categories = parseListParam(body.categories);
    const customExtensions = parseListParam(body.customExtensions);
    const plan = buildExportPlan(
      index,
      body.rootPath || '/',
      Number(body.maxPartBytes || 0),
      body.oversizedPolicy === 'separate' ? 'separate' : 'split',
      { categories, customExtensions },
    );
    return sendJson(res, 200, {
      ...plan,
      parts: plan.parts.map((p) => ({
        partNumber: p.partNumber,
        fileCount: p.fileCount,
        totalBytes: p.totalBytes,
        oversized: p.oversized,
      })),
    });
  }

  if (req.method === 'GET' && pathname === '/api/export/download') {
    const rootPath = u.searchParams.get('rootPath') || '/';
    const maxPartBytes = Number(u.searchParams.get('maxPartBytes') || 0);
    const partNumber = Number(u.searchParams.get('partNumber') || 1);
    const oversizedPolicy = u.searchParams.get('oversizedPolicy') === 'separate' ? 'separate' : 'split';
    const categories = parseListParam(u.searchParams.get('types'));
    const customExtensions = parseListParam(u.searchParams.get('exts'));
    const plan = buildExportPlan(
      index,
      rootPath,
      maxPartBytes,
      oversizedPolicy,
      { categories, customExtensions },
    );
    const part = plan.parts.find((p) => p.partNumber === partNumber);
    if (!part) return sendJson(res, 404, { error: 'Backup part not found' });
    const tag = categories.length && !categories.includes('all') ? `_${categories.join('-')}` : '';
    const fileName = plan.partCount <= 1
      ? `TeleCloud_Backup${tag}.zip`
      : `TeleCloud_Backup${tag}_Part_${String(partNumber).padStart(2, '0')}_of_${String(plan.partCount).padStart(2, '0')}.zip`;
    return await streamExportPart(res, index, storage, part, fileName);
  }

  return sendJson(res, 404, { error: 'API endpoint not found' });
}

async function handleRequest(req, res) {
  try {
    const u = new URL(req.url, 'http://localhost');

    if (u.pathname === MOUNT_PREFIX || u.pathname.startsWith(MOUNT_PREFIX + '/')) {
      let ws = manager.getWorkspace('admin');
      const authHdr = String(req.headers.authorization || '');
      if (authHdr.startsWith('Basic ')) {
        try {
          const dec = Buffer.from(authHdr.slice(6).trim(), 'base64').toString('utf8');
          const sep = dec.indexOf(':');
          if (sep >= 0) {
            const target = manager.getWorkspace(dec.slice(0, sep));
            if (target) ws = target;
          }
        } catch {}
      }
      await ws.ensureBooted();
      return await ws.webdav.handle(req, res);
    }

    const shareMatch = /^\/s\/([A-Za-z0-9_-]+)(\/[a-z]+)?$/.exec(u.pathname);
    if (shareMatch) {
      const token = shareMatch[1];
      const subRoute = shareMatch[2] || '';
      const reqHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(':')[0];
      const dh = directHttps ? directHttps.status() : null;
      if (
        (req.method === 'GET' || req.method === 'HEAD') &&
        (subRoute === '' || subRoute === '/preview') &&
        /\.ts\.net$/i.test(reqHost) &&
        dh && dh.enabled && dh.trusted && dh.url
      ) {
        res.writeHead(302, { Location: `${dh.url}${req.url}`, 'Cache-Control': 'no-store' });
        return res.end();
      }
      const ws = await manager.resolveShare(token);
      if (!ws) {
        res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end('<!doctype html><html><body style="background:#0b1120;color:#e2e8f0;font-family:sans-serif;padding:40px"><h2>Share Link Expired or Revoked</h2></body></html>');
      }
      return await ws.shares.handlePublicRequest(req, res, u, token, subRoute, readJsonBody);
    }

    if (u.pathname.startsWith('/api/')) {
      return await handleApi(req, res, u);
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && serveStaticFile(req, res, u.pathname)) {
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  } catch (e) {
    if (e && (e.message === 'aborted' || e.code === 'ECONNRESET' || e.code === 'ERR_STREAM_PREMATURE_CLOSE')) {
      // Client disconnected mid-request (normal for phones switching networks) - not a server fault.
      try { if (!res.writableEnded) res.destroy(); } catch {}
      return;
    }
    const codeMap = { ENOENT: 404, EEXIST: 409, EISDIR: 405, ENOTDIR: 409, EPERM: 403, EACCES: 403, EINVAL: 400 };
    const status = e.status || codeMap[e.code] || 500;
    if (status >= 500) log('Server error:', e.stack || e.message);
    else if (req.url && req.url.startsWith('/api/upload')) log(`API error (${status} ${req.method} ${req.url}): ${e.message}`);
    if (!res.headersSent) {
      sendJson(res, status, { error: e.message || String(e) });
    } else {
      res.destroy(e);
    }
  }
}

const server = http.createServer(handleRequest);
let directHttps = null;

server.requestTimeout = 0;
server.headersTimeout = 60000;
server.keepAliveTimeout = 30000;

async function boot() {
  const adminWs = manager.getWorkspace('admin');
  await adminWs.ensureBooted();
  if (!adminWs.storage.authorized) {
    log(adminWs.storage.hasCredentials()
      ? 'Admin Telegram API credentials found, waiting for account login in Web Console.'
      : 'No Telegram credentials yet — finish setup in the Web Console.');
  }

  server.listen(PORT, HOST, () => {
    log(`TeleCloud Drive v1.5.12 listening at http://${HOST}:${PORT} (WebDAV at ${MOUNT_PREFIX}/, users: ${manager.userRecords.size})`);
  });

  if (DIRECT_HTTPS_DOMAIN) {
    directHttps = new DirectHttpsManager({
      dataDir: DATA_DIR,
      domain: DIRECT_HTTPS_DOMAIN,
      host: DIRECT_HTTPS_HOST,
      port: DIRECT_HTTPS_PORT,
      requestHandler: handleRequest,
      log,
    });
    directHttps.start();
  }
}

process.on('unhandledRejection', (err) => {
  log('Unhandled async warning:', err?.message || err);
});

process.on('uncaughtException', (err) => {
  log('Uncaught exception warning:', err?.message || err);
});

boot().catch((e) => {
  console.error('Fatal boot error:', e);
  process.exit(1);
});

process.on('SIGTERM', async () => {
  if (directHttps) directHttps.close();
  await manager.shutdownAll();
  server.close(() => process.exit(0));
});
