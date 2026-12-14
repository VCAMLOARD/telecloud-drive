'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const QRCode = require('qrcode');

const { IndexStore, norm, keyOf, baseOf } = require('./index-store');
const { criarCofre, abrirCofre, idChave } = require('./cifra');
const { ConfigAuth } = require('./auth');
const { TelegramStorage } = require('./telegram-storage');
const { ChunkUploadManager } = require('./chunk-upload');
const { getMime, serveStream, servePreview } = require('./preview');
const { buildExportPlan, streamExportPart } = require('./zip-stream');
const { WebDavHandler, MOUNT_PREFIX } = require('./webdav-handler');

const DATA_DIR = path.resolve(process.env.TELECLOUD_DATA_DIR || path.join(__dirname, '..', 'data'));
const PUBLIC_DIR = path.resolve(path.join(__dirname, '..', 'public'));
const PORT = Number(process.env.PORT || 3090);
const HOST = process.env.HOST || '127.0.0.1';

const log = (...args) => {
  const ts = new Date().toISOString();
  console.log(`[${ts}]`, ...args);
};

const auth = new ConfigAuth(DATA_DIR);
const cfg = auth.loadOrInit();

const index = new IndexStore(path.join(DATA_DIR, 'indice.json'));
index.load();
index.ensureEncryptedFolder();

const storage = new TelegramStorage({
  apiId: cfg.tgApiId,
  apiHash: cfg.tgApiHash,
  session: cfg.tgSession,
  log,
});

let cloudBackupTimer = null;
let lastBackedUpRev = index.rev;

function scheduleIndexBackup() {
  clearTimeout(cloudBackupTimer);
  cloudBackupTimer = setTimeout(async () => {
    try {
      if (!storage.authorized || !storage.peer) return;
      if (index.rev === lastBackedUpRev) return;
      const msgId = await storage.backupIndex(index.toJSON());
      if (msgId) {
        lastBackedUpRev = index.rev;
        cfg.lastBackupMsgId = msgId;
        auth.save();
      }
    } catch (e) {
      log('Index cloud backup failed:', e.message);
    }
  }, 10 * 1000);
  if (cloudBackupTimer.unref) cloudBackupTimer.unref();
}

index.onChange = () => scheduleIndexBackup();

async function finalizeTelegramLogin() {
  cfg.tgSession = storage.sessionString();
  const ch = await storage.ensureChannel(cfg.tgChannel);
  cfg.tgChannel = ch;
  auth.save();

  // Pull cloud index if local index is brand new
  if (index.stats().files === 0) {
    try {
      const remote = await storage.findLatestIndex(0);
      if (remote && remote.data) {
        index.fromJSON(remote.data);
        index.ensureEncryptedFolder();
        index.saveNow();
        lastBackedUpRev = index.rev;
        cfg.lastBackupMsgId = remote.msgId;
        auth.save();
        log(`Restored cloud index rev ${index.rev} (${index.stats().files} files)`);
      }
    } catch (e) {
      log('Could not check cloud index:', e.message);
    }
  }
}

const uploads = new ChunkUploadManager({
  index,
  storage,
  auth,
  log,
  onIndexChanged: () => scheduleIndexBackup(),
});

const webdav = new WebDavHandler({
  index,
  storage,
  auth,
  log,
  onIndexChanged: () => scheduleIndexBackup(),
});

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

function formatEntry(node) {
  return {
    path: node.path,
    name: node.path === '/' ? '/' : baseOf(node.path),
    type: node.type,
    size: node.size || 0,
    mime: node.type === 'file' ? getMime(node.path, node.mime) : 'inode/directory',
    encrypted: Boolean(node.encrypted || (node.parts || []).some((pt) => pt.cx)),
    mtime: node.mtime || 0,
    ctime: node.ctime || 0,
  };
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
    'Content-Length': st.size,
    'Cache-Control': ext === '.apk' || ext === '.zip' ? 'no-cache' : 'public, max-age=300',
  };
  if (ext === '.apk' || ext === '.zip') {
    headers['Content-Disposition'] = `attachment; filename="${path.basename(safePath)}"`;
  }
  res.writeHead(200, headers);
  if (req.method === 'HEAD') return res.end() || true;
  fs.createReadStream(safePath).pipe(res);
  return true;
}

function originOf(req) {
  const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
  const host = req.headers['x-forwarded-host'] || req.headers.host || `127.0.0.1:${PORT}`;
  return `${proto}://${host}`;
}

async function handleApi(req, res, u) {
  const pathname = u.pathname;

  if (req.method === 'GET' && pathname === '/api/health') {
    return sendJson(res, 200, {
      ok: true,
      service: 'telecloud-drive',
      version: '1.0.0',
      uptimeSec: Math.round(process.uptime()),
      tgAuthorized: storage.authorized,
    });
  }

  if (req.method === 'POST' && pathname === '/api/auth/login') {
    const body = await readJsonBody(req);
    const loginRes = auth.login(body.username, body.password, auth.getClientIp(req));
    return sendJson(res, 200, {
      ...loginRes,
      encryptionMode: cfg.encryptionMode || 'vault',
      vaultEnabled: Boolean(index.meta.vault),
      vaultUnlocked: Boolean(storage.masterKey),
      tgAuthorized: storage.authorized,
      me: storage.meInfo,
      channel: storage.channelInfo,
    });
  }

  // Stream / Download / Preview accept signed ?st= or ?token=
  const streamTarget = u.searchParams.get('path') ? norm(u.searchParams.get('path')) : null;
  const allowSigned = ['/api/stream', '/api/download', '/api/preview', '/api/export/download'].includes(pathname);
  const authRes = auth.authenticateRequest(req, allowSigned ? (streamTarget || pathname) : null);
  if (!authRes.ok) {
    return sendJson(res, authRes.status || 401, { error: authRes.error || 'Unauthorized' });
  }

  if (req.method === 'GET' && pathname === '/api/status') {
    return sendJson(res, 200, {
      username: cfg.username,
      tg: {
        hasCredentials: storage.hasCredentials(),
        apiId: cfg.tgApiId || null,
        authorized: storage.authorized,
        me: storage.meInfo,
        channel: storage.channelInfo,
        quotaPausedUntil: storage.quotaPausedUntil || 0,
      },
      vault: {
        enabled: Boolean(index.meta.vault),
        unlocked: Boolean(storage.masterKey),
        encryptionMode: cfg.encryptionMode || 'vault',
        keyId: index.meta.vault?.id || null,
      },
      stats: index.stats(),
      activeUploads: uploads.sessions.size,
      webdavUrl: `${originOf(req)}${MOUNT_PREFIX}/`,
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
      await finalizeTelegramLogin();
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
    if (!r.needPassword) await finalizeTelegramLogin();
    return sendJson(res, 200, { ...r, channel: storage.channelInfo });
  }

  if (req.method === 'POST' && pathname === '/api/tg/2fa') {
    const body = await readJsonBody(req);
    const r = await storage.check2faPassword(body.password, async () => {
      await finalizeTelegramLogin();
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

  // ---------- Encryption Vault ----------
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
    const key = abrirCofre(index.meta.vault, body.password);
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

  // ---------- File & Folder Management ----------
  if (req.method === 'GET' && pathname === '/api/fs/list') {
    const dirPath = norm(u.searchParams.get('path') || '/');
    const node = index.get(dirPath);
    if (!node || node.type !== 'dir') {
      return sendJson(res, 404, { error: 'Folder not found' });
    }
    const entries = index.list(dirPath).map(formatEntry);
    return sendJson(res, 200, {
      path: node.path,
      entries,
      stats: index.stats(),
    });
  }

  if (req.method === 'GET' && pathname === '/api/fs/search') {
    const q = u.searchParams.get('q') || '';
    const root = norm(u.searchParams.get('path') || '/');
    const entries = index.search(q, root).map(formatEntry);
    return sendJson(res, 200, { query: q, entries });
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
    return sendJson(res, 200, { ok: true, entry: formatEntry(index.get(norm(body.to))) });
  }

  if (req.method === 'POST' && pathname === '/api/fs/copy') {
    const body = await readJsonBody(req);
    const removed = index.copy(body.from, body.to, body.overwrite !== false);
    if (removed.length) uploads._cleanupOrphans(removed);
    return sendJson(res, 200, { ok: true, entry: formatEntry(index.get(norm(body.to))) });
  }

  if ((req.method === 'DELETE' && pathname === '/api/fs/item') || (req.method === 'POST' && pathname === '/api/fs/delete')) {
    let targetPath = u.searchParams.get('path');
    if (!targetPath && req.method === 'POST') {
      const body = await readJsonBody(req);
      targetPath = body.path;
    }
    const p = norm(targetPath);
    if (keyOf(p) === '/encrypted') {
      return sendJson(res, 403, { error: 'Root /Encrypted vault folder cannot be deleted directly.' });
    }
    const removed = index.remove(p);
    if (removed.length) uploads._cleanupOrphans(removed);
    return sendJson(res, 200, { ok: true, deletedParts: removed.length });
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
    const qp = `path=${encodeURIComponent(p)}&st=${encodeURIComponent(st)}`;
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
    });
    return sendJson(res, 201, resInit);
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
    return sendJson(res, 200, { ok: true, entry: formatEntry(node) });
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
    const streamUrl = `/api/stream?path=${encodeURIComponent(p)}&st=${encodeURIComponent(st)}`;
    return await servePreview(req, res, { node: index.get(p), storage, streamUrl });
  }

  // ---------- Size-Capped Part Evacuation Backup ----------
  if (req.method === 'POST' && pathname === '/api/export/plan') {
    const body = await readJsonBody(req);
    const plan = buildExportPlan(
      index,
      body.rootPath || '/',
      Number(body.maxPartBytes || 0),
      body.oversizedPolicy === 'separate' ? 'separate' : 'split',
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
    const plan = buildExportPlan(index, rootPath, maxPartBytes, oversizedPolicy);
    const part = plan.parts.find((p) => p.partNumber === partNumber);
    if (!part) return sendJson(res, 404, { error: 'Backup part not found' });
    const fileName = plan.partCount <= 1
      ? 'TeleCloud_Full_Backup.zip'
      : `TeleCloud_Backup_Part_${String(partNumber).padStart(2, '0')}_of_${String(plan.partCount).padStart(2, '0')}.zip`;
    return await streamExportPart(res, index, storage, part, fileName);
  }

  return sendJson(res, 404, { error: 'API endpoint not found' });
}

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, 'http://localhost');
    if (u.pathname === MOUNT_PREFIX || u.pathname.startsWith(MOUNT_PREFIX + '/')) {
      return await webdav.handle(req, res);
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
    const codeMap = { ENOENT: 404, EEXIST: 409, EISDIR: 405, ENOTDIR: 409, EPERM: 403, EACCES: 403, EINVAL: 400 };
    const status = e.status || codeMap[e.code] || 500;
    if (status >= 500) log('Server error:', e.stack || e.message);
    if (!res.headersSent) {
      sendJson(res, status, { error: e.message || String(e) });
    } else {
      res.destroy(e);
    }
  }
});

server.requestTimeout = 0;
server.headersTimeout = 60000;
server.keepAliveTimeout = 30000;

async function boot() {
  if (storage.hasCredentials()) {
    const ok = await storage.checkAuthorized();
    if (ok) {
      await finalizeTelegramLogin().catch((e) => log('Channel init warning:', e.message));
      log(`Telegram storage connected as ${storage.meInfo?.name || 'account'}`);
    } else {
      log('Telegram API credentials found, waiting for account login in Web Console.');
    }
  } else {
    log('No Telegram credentials yet — finish setup in the Web Console.');
  }

  server.listen(PORT, HOST, () => {
    log(`TeleCloud Drive server listening at http://${HOST}:${PORT} (WebDAV at ${MOUNT_PREFIX}/)`);
  });
}

boot().catch((e) => {
  console.error('Fatal boot error:', e);
  process.exit(1);
});

process.on('SIGTERM', async () => {
  index.saveNow();
  await storage.disconnect();
  server.close(() => process.exit(0));
});
