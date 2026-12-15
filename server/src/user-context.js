'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { IndexStore } = require('./index-store');
const { ConfigAuth, hashPassword } = require('./auth');
const { TelegramStorage } = require('./telegram-storage');
const { ChunkUploadManager } = require('./chunk-upload');
const { WebDavHandler } = require('./webdav-handler');
const { VaultRecoveryManager } = require('./vault-recovery');
const { ShareManager } = require('./shares');
const { ThumbStore } = require('./thumbs');
const { PeopleAiStore } = require('./people-ai');
const { ContentSearchStore } = require('./content-search');
const { RenderQueueStore } = require('./render-queue');

const USERNAME_RE = /^[a-z0-9][a-z0-9_-]{1,23}$/;

class UserWorkspace {
  constructor({ username, role = 'user', dataDir, getAdminWorkspace = null, log }) {
    this.username = username;
    this.role = role;
    this.dataDir = dataDir;
    this.getAdminWorkspace = getAdminWorkspace;
    this.log = log || (() => {});

    this.auth = new ConfigAuth(dataDir);
    this.cfg = this.auth.loadOrInit();
    if (this.cfg.username !== username) {
      this.cfg.username = username;
      this.auth.save();
    }

    this.index = new IndexStore(path.join(dataDir, 'indice.json'));
    this.index.load();
    this.index.ensureEncryptedFolder();

    this.storage = new TelegramStorage({
      apiId: this.cfg.tgApiId,
      apiHash: this.cfg.tgApiHash,
      session: this.cfg.tgSession,
      log: (...args) => this.log(`[${this.username}]`, ...args),
    });

    this.cloudBackupTimer = null;
    this.lastBackedUpRev = this.index.rev;
    this._bootPromise = null;

    this.index.onChange = () => this.scheduleIndexBackup();

    this.uploads = new ChunkUploadManager({
      index: this.index,
      storage: this.storage,
      auth: this.auth,
      log: (...args) => this.log(`[${this.username}]`, ...args),
      onIndexChanged: () => this.scheduleIndexBackup(),
    });

    this.webdav = new WebDavHandler({
      index: this.index,
      storage: this.storage,
      auth: this.auth,
      log: (...args) => this.log(`[${this.username}]`, ...args),
      onIndexChanged: () => this.scheduleIndexBackup(),
    });

    this.vaultRecovery = new VaultRecoveryManager({
      dataDir,
      auth: this.auth,
      index: this.index,
      storage: this.storage,
      log: this.log,
    });

    this.shares = new ShareManager({
      dataDir,
      owner: this.username,
      auth: this.auth,
      index: this.index,
      storage: this.storage,
      log: this.log,
    });

    this.thumbs = new ThumbStore({ dataDir });
    this.contentSearch = new ContentSearchStore({
      dataDir,
      index: this.index,
      storage: this.storage,
      log: (...args) => this.log(`[${this.username}]`, ...args),
    });
    this.peopleAi = new PeopleAiStore({
      dataDir,
      index: this.index,
      storage: this.storage,
      thumbs: this.thumbs,
      onMediaAnalyzed: (fp, node, info) => this.contentSearch.appendAiMediaText(fp, node, info),
      log: (...args) => this.log(`[${this.username}]`, ...args),
    });
    this.renderQueue = new RenderQueueStore({
      dataDir,
      log: (...args) => this.log(`[${this.username}]`, ...args),
    });
  }

  get storageMode() {
    if (this.role === 'admin') return 'own';
    return this.cfg.storageMode === 'shared' ? 'shared' : 'own';
  }

  scheduleIndexBackup() {
    clearTimeout(this.cloudBackupTimer);
    this.cloudBackupTimer = setTimeout(async () => {
      try {
        if (!this.storage.authorized || !this.storage.peer) return;
        if (this.index.rev === this.lastBackedUpRev) return;
        const msgId = await this.storage.backupIndex(this.index.toJSON());
        if (msgId) {
          this.lastBackedUpRev = this.index.rev;
          this.cfg.lastBackupMsgId = msgId;
          this.auth.save();
        }
      } catch (e) {
        this.log(`[${this.username}] Index cloud backup failed:`, e.message);
      }
    }, 10 * 1000);
    if (this.cloudBackupTimer.unref) this.cloudBackupTimer.unref();
  }

  async finalizeTelegramLogin() {
    if (this.storageMode === 'shared') {
      this.cfg.tgSession = '';
      const ch = await this.storage.ensureSharedChannel(this.cfg.tgChannel, this.username);
      if (ch) this.cfg.tgChannel = ch;
      this.auth.save();
    } else {
      this.cfg.tgSession = this.storage.sessionString();
      const ch = await this.storage.ensureChannel(this.cfg.tgChannel);
      this.cfg.tgChannel = ch;
      this.auth.save();
    }

    if (this.index.stats().files === 0 && this.storageMode !== 'shared') {
      try {
        const remote = await this.storage.findLatestIndex(0);
        if (remote && remote.data) {
          this.index.fromJSON(remote.data);
          this.index.ensureEncryptedFolder();
          this.index.saveNow();
          this.lastBackedUpRev = this.index.rev;
          this.cfg.lastBackupMsgId = remote.msgId;
          this.auth.save();
          this.log(`[${this.username}] Restored cloud index rev ${this.index.rev} (${this.index.stats().files} files)`);
        }
      } catch (e) {
        this.log(`[${this.username}] Could not check cloud index:`, e.message);
      }
    }
  }

  async ensureBooted() {
    if (this._bootPromise) return this._bootPromise;
    this._bootPromise = (async () => {
      if (this.storageMode === 'shared' && this.getAdminWorkspace) {
        const adminWs = this.getAdminWorkspace();
        if (adminWs && adminWs !== this) {
          await adminWs.ensureBooted();
          this.storage.attachSharedSource(adminWs.storage);
          if (adminWs.storage.authorized) {
            await this.finalizeTelegramLogin().catch((e) =>
              this.log(`[${this.username}] Shared family channel init warning:`, e.message),
            );
            this.log(`[${this.username}] Shared host Telegram attached (${this.storage.channelInfo?.title || 'channel'})`);
          }
          return;
        }
      }
      if (this.storage.hasCredentials()) {
        const ok = await this.storage.checkAuthorized();
        if (ok) {
          await this.finalizeTelegramLogin().catch((e) =>
            this.log(`[${this.username}] Channel init warning:`, e.message),
          );
          this.log(`[${this.username}] Telegram storage connected as ${this.storage.meInfo?.name || 'account'}`);
        }
      }
    })();
    return this._bootPromise;
  }

  async shutdown() {
    clearTimeout(this.cloudBackupTimer);
    this.index.saveNow();
    this.contentSearch.saveNow();
    await this.storage.disconnect().catch(() => {});
  }
}

class WorkspaceManager {
  constructor({ dataDir, log }) {
    this.dataDir = dataDir;
    this.log = log || (() => {});
    this.usersManifestFile = path.join(dataDir, 'users.json');
    this.workspaces = new Map();
    this.userRecords = new Map(); // username -> { username, role, createdAt }

    // Admin always lives directly in DATA_DIR for zero-migration backwards compatibility
    const adminWs = new UserWorkspace({
      username: 'admin',
      role: 'admin',
      dataDir: this.dataDir,
      log: this.log,
    });
    this.workspaces.set('admin', adminWs);
    this.userRecords.set('admin', { username: 'admin', role: 'admin', createdAt: 0 });
    this._loadManifest();
  }

  _loadManifest() {
    try {
      const list = JSON.parse(fs.readFileSync(this.usersManifestFile, 'utf8'));
      for (const rec of list || []) {
        if (!rec || !rec.username || rec.username === 'admin') continue;
        this.userRecords.set(rec.username, {
          username: rec.username,
          role: 'user',
          createdAt: rec.createdAt || Date.now(),
        });
      }
    } catch {}
  }

  _saveManifest() {
    const list = [...this.userRecords.values()].filter((u) => u.username !== 'admin');
    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    const tmp = this.usersManifestFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(list, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.usersManifestFile);
  }

  _userDir(username) {
    if (username === 'admin') return this.dataDir;
    return path.join(this.dataDir, 'users', username);
  }

  getWorkspace(username) {
    const uname = String(username || '').trim().toLowerCase();
    if (!this.userRecords.has(uname)) return null;
    if (this.workspaces.has(uname)) return this.workspaces.get(uname);

    const rec = this.userRecords.get(uname);
    const ws = new UserWorkspace({
      username: uname,
      role: rec.role || 'user',
      dataDir: this._userDir(uname),
      getAdminWorkspace: () => this.getWorkspace('admin'),
      log: this.log,
    });
    this.workspaces.set(uname, ws);
    return ws;
  }

  getAllLoaded() {
    return [...this.workspaces.values()];
  }

  listUsers() {
    const adminWs = this.getWorkspace('admin');
    const out = [];
    for (const rec of this.userRecords.values()) {
      const loaded = this.workspaces.get(rec.username);
      let stats = null;
      let tgAuthorized = false;
      let storageMode = rec.role === 'admin' ? 'own' : 'own';
      if (loaded) {
        stats = loaded.index.stats();
        storageMode = loaded.storageMode;
        tgAuthorized = storageMode === 'shared' ? Boolean(adminWs.storage.authorized) : loaded.storage.authorized;
      } else {
        try {
          const cfg = JSON.parse(fs.readFileSync(path.join(this._userDir(rec.username), 'config.json'), 'utf8'));
          storageMode = cfg.storageMode === 'shared' ? 'shared' : 'own';
          tgAuthorized = storageMode === 'shared' ? Boolean(adminWs.storage.authorized) : Boolean(cfg.tgSession);
        } catch {}
      }
      out.push({
        username: rec.username,
        role: rec.role,
        storageMode,
        createdAt: rec.createdAt,
        loaded: Boolean(loaded),
        tgAuthorized,
        stats,
      });
    }
    return out;
  }

  createUser({ username, password, storageMode = 'own' }) {
    const uname = String(username || '').trim().toLowerCase();
    if (!USERNAME_RE.test(uname)) {
      throw Object.assign(
        new Error('Username must be 2-24 chars (lowercase letters, digits, _ or -).'),
        { status: 400 },
      );
    }
    if (['admin', 'shared', 'public', 'root', 'system'].includes(uname) || this.userRecords.has(uname)) {
      throw Object.assign(new Error(`Username "${uname}" already exists or is reserved.`), { status: 409 });
    }
    if (!password || String(password).length < 8) {
      throw Object.assign(new Error('Password must be at least 8 characters.'), { status: 400 });
    }
    const mode = storageMode === 'shared' ? 'shared' : 'own';

    const dir = this._userDir(uname);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const cfgFile = path.join(dir, 'config.json');
    if (!fs.existsSync(cfgFile)) {
      const initialCfg = {
        username: uname,
        passwordAuth: hashPassword(String(password)),
        hmacSecret: crypto.randomBytes(32).toString('hex'),
        apiToken: crypto.randomBytes(32).toString('hex'),
        encryptionMode: 'vault',
        storageMode: mode,
      };
      fs.writeFileSync(cfgFile, JSON.stringify(initialCfg, null, 2), { mode: 0o600 });
    }

    const rec = { username: uname, role: 'user', createdAt: Date.now() };
    this.userRecords.set(uname, rec);
    this._saveManifest();
    const ws = this.getWorkspace(uname);
    this.log(`Created family user workspace: ${uname} (${mode})`);
    return { username: uname, role: 'user', storageMode: mode, createdAt: rec.createdAt, ws };
  }

  async setUserStorageMode(username, storageMode) {
    const uname = String(username || '').trim().toLowerCase();
    if (uname === 'admin') throw Object.assign(new Error('Admin always uses own Telegram account.'), { status: 400 });
    const ws = this.getWorkspace(uname);
    if (!ws) throw Object.assign(new Error('User not found.'), { status: 404 });
    const nextMode = storageMode === 'shared' ? 'shared' : 'own';
    ws.cfg.storageMode = nextMode;
    ws.cfg.tgChannel = null;
    ws.auth.save();
    ws._bootPromise = null;
    if (nextMode === 'own') {
      ws.storage.detachSharedSource(ws.cfg);
    }
    await ws.ensureBooted();
    return { username: uname, storageMode: ws.storageMode, tgAuthorized: ws.storage.authorized };
  }

  async deleteUser(username, deleteData = true) {
    const uname = String(username || '').trim().toLowerCase();
    if (uname === 'admin') throw Object.assign(new Error('Cannot delete admin account.'), { status: 400 });
    if (!this.userRecords.has(uname)) throw Object.assign(new Error('User not found.'), { status: 404 });

    const loaded = this.workspaces.get(uname);
    if (loaded) {
      await loaded.shutdown();
      this.workspaces.delete(uname);
    }
    this.userRecords.delete(uname);
    this._saveManifest();
    if (deleteData) {
      fs.rmSync(this._userDir(uname), { recursive: true, force: true });
    }
    this.log(`Deleted family user workspace: ${uname}`);
    return true;
  }

  authenticateApiRequest(req, u, streamTarget, allowSigned) {
    const adminWs = this.getWorkspace('admin');
    const ip = adminWs.auth.getClientIp(req);
    if (adminWs.auth.isRateLimited(ip)) {
      return { ok: false, status: 429, error: 'Too many failed auth attempts' };
    }

    const authHdr = String(req.headers.authorization || '');
    if (authHdr.startsWith('Bearer ')) {
      const tok = authHdr.slice(7).trim();
      for (const uname of this.userRecords.keys()) {
        const ws = this.getWorkspace(uname);
        const expected = ws.cfg.apiToken;
        if (!expected) continue;
        const a = Buffer.from(tok);
        const b = Buffer.from(expected);
        if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
          adminWs.auth.clearFailure(ip);
          return { ok: true, ws };
        }
      }
      adminWs.auth.recordFailure(ip);
      return { ok: false, status: 401, error: 'Invalid Bearer token' };
    }

    if (authHdr.startsWith('Basic ')) {
      let decoded = '';
      try {
        decoded = Buffer.from(authHdr.slice(6).trim(), 'base64').toString('utf8');
      } catch {
        adminWs.auth.recordFailure(ip);
        return { ok: false, status: 401, error: 'Malformed Basic auth' };
      }
      const sep = decoded.indexOf(':');
      const uname = sep >= 0 ? decoded.slice(0, sep).trim().toLowerCase() : '';
      const ws = this.getWorkspace(uname);
      if (!ws) {
        adminWs.auth.recordFailure(ip);
        return { ok: false, status: 401, error: 'Invalid credentials' };
      }
      const resAuth = ws.auth.authenticateRequest(req, null);
      if (!resAuth.ok) {
        if (ws !== adminWs) adminWs.auth.recordFailure(ip);
        return { ok: false, status: resAuth.status || 401, error: resAuth.error || 'Unauthorized' };
      }
      adminWs.auth.clearFailure(ip);
      return { ok: true, ws };
    }

    if (allowSigned && streamTarget !== null) {
      const hintUser = u.searchParams.get('u');
      const candidates = hintUser ? [hintUser] : [...this.userRecords.keys()];
      for (const uname of candidates) {
        const ws = this.getWorkspace(uname);
        if (!ws) continue;
        const resAuth = ws.auth.authenticateRequest(req, streamTarget);
        if (resAuth.ok) return { ok: true, ws };
      }
    }

    return { ok: false, status: 401, error: 'Authentication required' };
  }

  async resolveShare(token) {
    // Check already-loaded workspaces first
    for (const ws of this.workspaces.values()) {
      if (ws.shares.shares.has(token)) {
        await ws.ensureBooted();
        return ws;
      }
    }
    // Check unloaded user shares manifests without inflating full workspaces needlessly
    for (const uname of this.userRecords.keys()) {
      if (this.workspaces.has(uname)) continue;
      const sharesFile = path.join(this._userDir(uname), 'shares.json');
      try {
        const raw = fs.readFileSync(sharesFile, 'utf8');
        if (raw.includes(token)) {
          const ws = this.getWorkspace(uname);
          if (ws && ws.shares.shares.has(token)) {
            await ws.ensureBooted();
            return ws;
          }
        }
      } catch {}
    }
    return null;
  }

  async shutdownAll() {
    for (const ws of this.workspaces.values()) {
      await ws.shutdown();
    }
  }
}

module.exports = { UserWorkspace, WorkspaceManager, USERNAME_RE };
