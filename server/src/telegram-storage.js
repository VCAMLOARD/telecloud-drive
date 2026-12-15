'use strict';
const bigInt = require('big-integer');
const crypto = require('crypto');
const QRCode = require('qrcode');
const { TelegramClient, Api } = require('telegram');
const { StringSession } = require('telegram/sessions');
const { computeCheck } = require('telegram/Password');
const { aplicarCTR, novoCifrador } = require('./cifra');

const CHANNEL_TITLE = 'TeleCloud Drive';
const CHANNEL_MARK = '#telecloud-v1';
const LEGACY_CHANNEL_TITLE = 'Tele2Drive';
const LEGACY_CHANNEL_MARK = '#teledisco-v1';
const INDEX_FILE_NAME = 'telecloud-indice.json';
const LEGACY_INDEX_FILE_NAME = 'teledisco-indice.json';

const CHUNK = 1024 * 1024; // 1 MiB download block (max for upload.GetFile)
const PARALLEL_DL = 8; // 8 concurrent 1 MiB streams for smooth HD/4K video playback
const CHUNK_LRU_MAX = 28; // Sliding 28 MiB read-ahead cache (fits safely inside 220M MemoryMax)
const PREFETCH_AHEAD = 10; // Prefetch next 10 MiB ahead of active video range
const UP_PARTE = 512 * 1024; // 512 KiB upload slice (Telegram max)
const UP_GRANDE = 10 * 1024 * 1024;
const UP_PARALELO = 12; // 12 concurrent 512 KiB upload slices (6 MiB in flight)

class TelegramStorage {
  constructor({ apiId, apiHash, session, log }) {
    this.apiId = Number(apiId || 0);
    this.apiHash = String(apiHash || '');
    this.log = log || (() => {});
    this.client = null;
    this.peer = null;
    this.masterKey = null; // Buffer(32) when encryption vault is unlocked
    this._msgCache = new Map(); // msgKey -> { msg, at }
    this._chunkLru = new Map(); // `${msgKey}@${offset}` -> Buffer (sliding <= 20 MiB LRU)
    this._chunkInflight = new Map(); // lruKey -> Promise<Buffer> (dedup concurrent + prefetch)
    this._login = null;
    this._qrState = { status: 'idle' };
    this._qrCancel = null;
    this.connected = false;
    this.authorized = false;
    this.meInfo = null;
    this.channelInfo = null;
    this.quotaPausedUntil = 0;
    this._sharedSource = null;
    this._senderLocks = new Map();
    if (this.apiId && this.apiHash) {
      this._initClient(session || '');
    }
  }

  _initClient(session = '') {
    this._senderLocks.clear();
    this.client = new TelegramClient(new StringSession(session), this.apiId, this.apiHash, {
      connectionRetries: 10,
      autoReconnect: true,
      receiveUpdates: false,
      deviceModel: 'TeleCloud Drive',
      appVersion: '1.1.1',
      systemVersion: 'Ubuntu Linux',
    });
    this.client.setLogLevel('error');
  }

  attachSharedSource(adminStorage) {
    this._sharedSource = adminStorage;
    this.apiId = adminStorage.apiId;
    this.apiHash = adminStorage.apiHash;
    this.client = adminStorage.client;
    this.connected = adminStorage.connected;
    this.authorized = Boolean(adminStorage.authorized);
    this.meInfo = adminStorage.meInfo;
  }

  detachSharedSource(cfg = {}) {
    this._sharedSource = null;
    this.peer = null;
    this.channelInfo = null;
    this.authorized = false;
    this.meInfo = null;
    this.apiId = Number(cfg.tgApiId || 0);
    this.apiHash = String(cfg.tgApiHash || '');
    if (this.apiId && this.apiHash) {
      this._initClient(cfg.tgSession || '');
    } else {
      this.client = null;
    }
  }

  hasCredentials() {
    if (this._sharedSource) return this._sharedSource.hasCredentials();
    return Boolean(this.apiId && this.apiHash && this.client);
  }

  async setAppCredentials(apiId, apiHash) {
    const id = Number(String(apiId || '').trim());
    const hash = String(apiHash || '').trim().toLowerCase();
    if (!Number.isInteger(id) || id <= 0) throw new Error('api_id must be a positive integer.');
    if (!/^[0-9a-f]{32}$/.test(hash)) throw new Error('api_hash must be 32 hex characters.');

    // Validate credentials immediately against Telegram
    const probe = new TelegramClient(new StringSession(''), id, hash, {
      connectionRetries: 2,
      autoReconnect: false,
      receiveUpdates: false,
      deviceModel: 'TeleCloud Drive',
      appVersion: '1.1.1',
      systemVersion: 'Ubuntu Linux',
    });
    probe.setLogLevel('error');
    try {
      await probe.connect();
      await probe.invoke(new Api.auth.ExportLoginToken({ apiId: id, apiHash: hash, exceptIds: [] }));
    } catch (e) {
      const m = String(e?.errorMessage || e?.message || e);
      if (/API_ID/i.test(m)) {
        throw new Error('Telegram rejected this api_id / api_hash (API_ID_INVALID). Check my.telegram.org.');
      }
      if (/FLOOD/i.test(m)) {
        throw new Error('Telegram rate-limited login check. Wait a couple minutes and retry.');
      }
      if (!/SESSION_PASSWORD_NEEDED/.test(m)) {
        throw new Error('Could not validate Telegram API key: ' + m);
      }
    } finally {
      try { await probe.disconnect(); } catch {}
    }

    await this.disconnect();
    this.apiId = id;
    this.apiHash = hash;
    this.peer = null;
    this.authorized = false;
    this.meInfo = null;
    this.channelInfo = null;
    this._initClient('');
    await this.connect();
  }

  sessionString() {
    if (this._sharedSource) return '';
    return this.client ? this.client.session.save() : '';
  }

  async connect() {
    if (this._sharedSource) {
      const ok = await this._sharedSource.connect();
      this.client = this._sharedSource.client;
      this.connected = this._sharedSource.connected;
      return ok;
    }
    if (!this.client) return false;
    if (!this.client.connected) {
      await this.client.connect();
    }
    this.connected = true;
    return true;
  }

  async _acquireSender(dcId) {
    if (this._sharedSource) return this._sharedSource._acquireSender(dcId);
    const key = dcId || 0;
    const prev = this._senderLocks.get(key) || Promise.resolve();
    let release;
    const gate = new Promise((r) => { release = r; });
    this._senderLocks.set(key, prev.then(() => gate, () => gate));
    await prev.catch(() => {});
    try {
      return await this.client.getSender(dcId);
    } finally {
      release();
    }
  }

  async checkAuthorized() {
    if (this._sharedSource) {
      const ok = await this._sharedSource.checkAuthorized();
      this.client = this._sharedSource.client;
      this.authorized = Boolean(ok);
      this.meInfo = this._sharedSource.meInfo;
      return this.authorized;
    }
    if (!this.client) return false;
    try {
      await this.connect();
      const ok = await this.client.checkAuthorization();
      this.authorized = Boolean(ok);
      if (ok) {
        this.meInfo = await this.me();
      }
      return this.authorized;
    } catch {
      this.authorized = false;
      return false;
    }
  }

  async me() {
    const u = await this.client.getMe();
    return {
      id: String(u.id),
      name: [u.firstName, u.lastName].filter(Boolean).join(' '),
      username: u.username || '',
      phone: u.phone || '',
    };
  }

  async sendPhoneCode(phone) {
    if (!this.client) throw new Error('Set Telegram api_id and api_hash first.');
    await this.connect();
    const clean = String(phone || '').trim();
    const r = await this.client.sendCode({ apiId: this.apiId, apiHash: this.apiHash }, clean);
    this._login = { phone: clean, hash: r.phoneCodeHash };
    return { viaApp: Boolean(r.isCodeViaApp) };
  }

  async signInCode(code) {
    if (!this._login) throw new Error('Request a login code first.');
    try {
      const r = await this.client.invoke(new Api.auth.SignIn({
        phoneNumber: this._login.phone,
        phoneCodeHash: this._login.hash,
        phoneCode: String(code || '').trim(),
      }));
      if (r instanceof Api.auth.AuthorizationSignUpRequired) {
        throw new Error('No Telegram account exists for this phone number.');
      }
      this.authorized = true;
      this.meInfo = await this.me();
      return { needPassword: false, me: this.meInfo };
    } catch (e) {
      if (e.errorMessage === 'SESSION_PASSWORD_NEEDED') {
        return { needPassword: true };
      }
      throw new Error(e.errorMessage || e.message || String(e));
    }
  }

  async check2faPassword(password, onAuthorized) {
    if (!this.client) throw new Error('Telegram client not initialized.');
    const pwd = await this.client.invoke(new Api.account.GetPassword());
    const srp = await computeCheck(pwd, String(password || ''));
    await this.client.invoke(new Api.auth.CheckPassword({ password: srp }));
    this.authorized = true;
    this.meInfo = await this.me();
    this._qrState = { status: 'authorized', me: this.meInfo };
    if (onAuthorized) await onAuthorized();
    return { ok: true, me: this.meInfo };
  }

  cancelQrLogin() {
    if (this._qrCancel) {
      this._qrCancel.cancelled = true;
      if (this._qrCancel.wake) this._qrCancel.wake();
    }
    this._qrState = { status: 'idle' };
  }

  async startQrLogin(onAuthorized) {
    if (!this.client) throw new Error('Set Telegram api_id and api_hash first.');
    await this.connect();
    this.cancelQrLogin();

    const cancel = { cancelled: false, wake: null };
    this._qrCancel = cancel;
    this._qrState = { status: 'starting' };

    const creds = { apiId: this.apiId, apiHash: this.apiHash };
    let scanned = false;
    let wake = null;
    const handler = (u) => {
      if (u instanceof Api.UpdateLoginToken) {
        scanned = true;
        if (wake) wake();
      }
    };
    this.client.addEventHandler(handler);

    const runLoop = async () => {
      const exportar = () => this.client.invoke(
        new Api.auth.ExportLoginToken({ apiId: creds.apiId, apiHash: creds.apiHash, exceptIds: [] }),
      );
      const tratar = async (r) => {
        if (r instanceof Api.auth.LoginTokenMigrateTo) {
          await this.client._switchDC(r.dcId);
          r = await this.client.invoke(new Api.auth.ImportLoginToken({ token: r.token }));
        }
        if (r instanceof Api.auth.LoginTokenSuccess) return { done: true };
        return { done: false, token: r };
      };

      try {
        while (!cancel.cancelled) {
          let r;
          try {
            r = await exportar();
          } catch (e) {
            if (e.errorMessage === 'SESSION_PASSWORD_NEEDED') {
              this._qrState = { status: 'need_password' };
              return;
            }
            throw e;
          }
          const t = await tratar(r);
          if (t.done) {
            this.authorized = true;
            this.meInfo = await this.me();
            this._qrState = { status: 'authorized', me: this.meInfo };
            if (onAuthorized) await onAuthorized();
            return;
          }
          const tok = t.token;
          const url = 'tg://login?token=' + Buffer.from(tok.token).toString('base64url');
          const qrDataUrl = await QRCode.toDataURL(url, { margin: 2, width: 260 });
          this._qrState = {
            status: 'waiting',
            qrUrl: url,
            qrDataUrl,
            expiresAt: tok.expires * 1000,
          };
          const ms = Math.max(2500, Math.min(tok.expires * 1000 - Date.now() - 2000, 4000));
          await new Promise((res) => {
            wake = res;
            cancel.wake = res;
            setTimeout(res, ms);
          });
          wake = null;
          if (scanned) {
            scanned = false;
            try {
              const t2 = await tratar(await exportar());
              if (t2.done) {
                this.authorized = true;
                this.meInfo = await this.me();
                this._qrState = { status: 'authorized', me: this.meInfo };
                if (onAuthorized) await onAuthorized();
                return;
              }
            } catch (e) {
              if (e.errorMessage === 'SESSION_PASSWORD_NEEDED') {
                this._qrState = { status: 'need_password' };
                return;
              }
              throw e;
            }
          }
        }
      } catch (e) {
        if (!cancel.cancelled) {
          this._qrState = { status: 'error', error: e.errorMessage || e.message || String(e) };
        }
      } finally {
        this.client.removeEventHandler(handler);
      }
    };

    runLoop();
    // Wait briefly for first QR frame
    for (let i = 0; i < 20; i++) {
      if (this._qrState.status !== 'starting') break;
      await new Promise((r) => setTimeout(r, 150));
    }
    return this._qrState;
  }

  getQrState() {
    return this._qrState;
  }

  async logout() {
    this.cancelQrLogin();
    try {
      if (this.client && this.authorized) {
        await this.client.invoke(new Api.auth.LogOut());
      }
    } catch {}
    this.authorized = false;
    this.meInfo = null;
    this.peer = null;
    this.channelInfo = null;
    this._msgCache.clear();
    this._chunkLru.clear();
  }

  async ensureSharedChannel(saved, familyUsername) {
    if (!this.authorized || !this.client) return null;
    if (saved && saved.id && saved.hash) {
      this.peer = new Api.InputPeerChannel({
        channelId: bigInt(saved.id),
        accessHash: bigInt(saved.hash),
      });
      try {
        await this.client.invoke(new Api.channels.GetChannels({
          id: [new Api.InputChannel({ channelId: bigInt(saved.id), accessHash: bigInt(saved.hash) })],
        }));
        this.channelInfo = { ...saved, created: false };
        return this.channelInfo;
      } catch {
        this.peer = null;
      }
    }
    const wantTitle = `${CHANNEL_TITLE} (${familyUsername})`;
    const wantMark = `${CHANNEL_MARK}:${familyUsername}`;
    for await (const d of this.client.iterDialogs({ limit: 300 })) {
      const ent = d.entity;
      if (ent instanceof Api.Channel && ent.creator && ent.title === wantTitle) {
        try {
          const full = await this.client.invoke(new Api.channels.GetFullChannel({ channel: ent }));
          if ((full.fullChat.about || '').includes(wantMark)) {
            this.peer = new Api.InputPeerChannel({ channelId: ent.id, accessHash: ent.accessHash });
            this.channelInfo = { id: ent.id.toString(), hash: ent.accessHash.toString(), title: ent.title, created: false };
            return this.channelInfo;
          }
        } catch {}
      }
    }
    try {
      const res = await this.client.invoke(new Api.channels.CreateChannel({
        title: wantTitle,
        about: `TeleCloud Drive private storage for ${familyUsername}. ${wantMark}`,
        broadcast: true,
      }));
      const ch = res.chats.find((c) => c instanceof Api.Channel);
      this.peer = new Api.InputPeerChannel({ channelId: ch.id, accessHash: ch.accessHash });
      this.channelInfo = { id: ch.id.toString(), hash: ch.accessHash.toString(), title: ch.title, created: true };
      return this.channelInfo;
    } catch (e) {
      if (this._sharedSource && this._sharedSource.peer && this._sharedSource.channelInfo) {
        this.log('Family channel create fallback to host channel:', e.message);
        this.peer = this._sharedSource.peer;
        this.channelInfo = { ...this._sharedSource.channelInfo, sharedFallback: true };
        return this.channelInfo;
      }
      throw e;
    }
  }

  async ensureChannel(saved) {
    if (saved && saved.id && saved.hash) {
      this.peer = new Api.InputPeerChannel({
        channelId: bigInt(saved.id),
        accessHash: bigInt(saved.hash),
      });
      try {
        await this.client.invoke(new Api.channels.GetChannels({
          id: [new Api.InputChannel({ channelId: bigInt(saved.id), accessHash: bigInt(saved.hash) })],
        }));
        this.channelInfo = { ...saved, created: false };
        return this.channelInfo;
      } catch (e) {
        this.log('Saved channel invalid, searching dialogs...', e.message);
        this.peer = null;
      }
    }

    for await (const d of this.client.iterDialogs({ limit: 500 })) {
      const ent = d.entity;
      if (ent instanceof Api.Channel && ent.creator && (ent.title === CHANNEL_TITLE || ent.title === LEGACY_CHANNEL_TITLE)) {
        try {
          const full = await this.client.invoke(new Api.channels.GetFullChannel({ channel: ent }));
          const about = full.fullChat.about || '';
          if (about.includes(CHANNEL_MARK) || about.includes(LEGACY_CHANNEL_MARK)) {
            this.peer = new Api.InputPeerChannel({ channelId: ent.id, accessHash: ent.accessHash });
            this.channelInfo = {
              id: ent.id.toString(),
              hash: ent.accessHash.toString(),
              title: ent.title,
              created: false,
            };
            return this.channelInfo;
          }
        } catch {}
      }
    }

    const res = await this.client.invoke(new Api.channels.CreateChannel({
      title: CHANNEL_TITLE,
      about: `TeleCloud Drive private storage backend. Do not delete messages here. ${CHANNEL_MARK}`,
      broadcast: true,
    }));
    const ch = res.chats.find((c) => c instanceof Api.Channel);
    this.peer = new Api.InputPeerChannel({ channelId: ch.id, accessHash: ch.accessHash });
    this.channelInfo = {
      id: ch.id.toString(),
      hash: ch.accessHash.toString(),
      title: ch.title,
      created: true,
    };
    return this.channelInfo;
  }

  async listOwnedPrivateChannels() {
    if (!this.authorized || !this.client) return [];
    const currentId = this.channelInfo?.id ? String(this.channelInfo.id) : null;
    const list = [];
    for await (const d of this.client.iterDialogs({ limit: 400 })) {
      const ent = d.entity;
      if (!(ent instanceof Api.Channel) || !ent.broadcast || ent.username || ent.left) continue;
      if (!ent.creator && !ent.adminRights) continue;
      list.push({
        id: ent.id.toString(),
        hash: ent.accessHash.toString(),
        title: ent.title || 'Private Channel',
        isCurrent: ent.id.toString() === currentId,
      });
    }
    return list;
  }

  async selectOrCreateChannel({ channelId, createTitle }) {
    if (!this.authorized || !this.client) {
      throw Object.assign(new Error('Link a Telegram account first.'), { status: 400 });
    }
    const title = String(createTitle || '').trim();
    if (title) {
      const res = await this.client.invoke(new Api.channels.CreateChannel({
        title: title.slice(0, 128),
        about: `TeleCloud Drive private storage backend. Do not delete messages here. ${CHANNEL_MARK}`,
        broadcast: true,
      }));
      const ch = res.chats.find((c) => c instanceof Api.Channel);
      this.peer = new Api.InputPeerChannel({ channelId: ch.id, accessHash: ch.accessHash });
      this.channelInfo = {
        id: ch.id.toString(),
        hash: ch.accessHash.toString(),
        title: ch.title,
        created: true,
      };
      this._msgCache.clear();
      return this.channelInfo;
    }

    const wantedId = String(channelId || '').trim();
    const channels = await this.listOwnedPrivateChannels();
    const match = channels.find((c) => c.id === wantedId);
    if (!match) {
      throw Object.assign(new Error('Selected private channel was not found or is not writable.'), { status: 404 });
    }
    this.peer = new Api.InputPeerChannel({
      channelId: bigInt(match.id),
      accessHash: bigInt(match.hash),
    });
    this.channelInfo = {
      id: match.id,
      hash: match.hash,
      title: match.title,
      created: false,
    };
    this._msgCache.clear();
    return this.channelInfo;
  }

  createUploadStream({ nome, tamanho, ref, encrypt, onProgress }) {
    if (!this.authorized || !this.peer) {
      throw Object.assign(new Error('Telegram storage account is not connected yet.'), { code: 'EACCES' });
    }
    const cifrar = encrypt ? this.masterKey : null;
    if (encrypt && !cifrar) {
      throw Object.assign(new Error('Encryption vault is locked. Unlock it first.'), { code: 'EACCES' });
    }
    const tg = this;
    const fileId = bigInt.randBetween(bigInt(1), bigInt('9223372036854775807'));
    const cif = cifrar ? novoCifrador(cifrar) : null;
    const conhecido = Number.isFinite(tamanho) && tamanho >= 0;
    let grande = conhecido ? tamanho > UP_GRANDE : null;
    const totalConhecido = conhecido ? Math.max(1, Math.ceil(tamanho / UP_PARTE)) : -1;
    const pend = [];
    let pendTam = 0;
    let idx = 0;
    let recebido = 0;
    let enviado = 0;
    let erro = null;
    let cancelado = false;
    const voando = new Set();

    const mandar = (i, bytes, total) => {
      const p = (async () => {
        for (let t = 0; ; t++) {
          if (cancelado) throw new Error('Upload cancelled');
          try {
            const sender = await tg._acquireSender(tg.client.session.dcId);
            await sender.send(
              grande
                ? new Api.upload.SaveBigFilePart({ fileId, filePart: i, fileTotalParts: total, bytes })
                : new Api.upload.SaveFilePart({ fileId, filePart: i, bytes }),
            );
            enviado += bytes.length;
            if (onProgress) onProgress(enviado);
            return;
          } catch (e) {
            if (e.seconds) {
              if (e.seconds > 60) {
                tg.quotaPausedUntil = Date.now() + e.seconds * 1000;
                throw Object.assign(
                  new Error(`Telegram rate-limit cooldown: retry after ${e.seconds}s`),
                  { status: 429, retryAfter: e.seconds },
                );
              }
              await new Promise((r) => setTimeout(r, e.seconds * 1000));
              continue;
            }
            if (t < 8) {
              await new Promise((r) => setTimeout(r, 1000 * (t + 1)));
              continue;
            }
            throw e;
          }
        }
      })();
      voando.add(p);
      p.catch((e) => { erro = erro || e; }).finally(() => voando.delete(p));
      return p;
    };

    const juntar = (n) => {
      const out = Buffer.allocUnsafe(n);
      let o = 0;
      while (o < n) {
        const b = pend[0];
        const take = Math.min(b.length, n - o);
        b.copy(out, o, 0, take);
        o += take;
        if (take === b.length) pend.shift();
        else pend[0] = b.subarray(take);
      }
      pendTam -= n;
      return out;
    };

    const despejar = async (fim) => {
      const pronto = () => {
        if (grande === null || pendTam === 0) return false;
        if (conhecido) return pendTam >= UP_PARTE || fim;
        return pendTam > UP_PARTE;
      };
      while (pronto()) {
        while (voando.size >= UP_PARALELO) await Promise.race(voando).catch(() => {});
        if (erro) throw erro;
        mandar(idx++, juntar(Math.min(UP_PARTE, pendTam)), totalConhecido);
      }
    };

    return {
      async write(buf) {
        if (erro) throw erro;
        if (!buf || !buf.length) return;
        const data = cif ? cif.cifrar(buf) : buf;
        pend.push(Buffer.from(data));
        pendTam += data.length;
        recebido += data.length;
        if (grande === null && recebido > UP_GRANDE) grande = true;
        await despejar(false);
      },
      async finish(caption) {
        if (grande === null) grande = false;
        await despejar(true);
        if (!conhecido && pendTam > 0) {
          await Promise.all([...voando]).catch(() => {});
          if (erro) throw erro;
          const total = idx + 1;
          await mandar(idx++, juntar(pendTam), grande ? total : -1);
        }
        await Promise.all([...voando]).catch(() => {});
        if (erro) throw erro;
        if (conhecido && recebido !== tamanho) {
          throw new Error(`Incomplete upload (${recebido} of ${tamanho} bytes)`);
        }
        const partes = Math.max(idx, 1);
        if (!recebido) throw new Error('Empty files are not sent to Telegram');
        const arq = grande
          ? new Api.InputFileBig({ id: fileId, parts: partes, name: nome })
          : new Api.InputFile({ id: fileId, parts: partes, name: nome, md5Checksum: '' });
        const peer = ref ? tg._peerDe(ref) : tg.peer;
        const msg = await tg.client.sendFile(peer, {
          file: arq,
          caption: (caption || '').slice(0, 1000),
          forceDocument: true,
          attributes: [new Api.DocumentAttributeFilename({ fileName: nome })],
        });
        const cacheKey = (ref ? `${ref.type}${ref.id || ''}` : 'tdc') + ':' + msg.id;
        tg._msgCache.set(cacheKey, { msg, at: Date.now() });
        if (tg._msgCache.size > 500) tg._msgCache.clear();
        return cif ? { msgId: msg.id, size: recebido, cx: cif.iv } : { msgId: msg.id, size: recebido };
      },
      cancel() {
        cancelado = true;
      },
      get received() {
        return recebido;
      },
    };
  }

  _peerDe(ref) {
    if (!ref) return this.peer;
    if (ref.type === 'self') return new Api.InputPeerSelf();
    if (ref.type === 'channel') return new Api.InputPeerChannel({ channelId: bigInt(ref.id), accessHash: bigInt(ref.hash || 0) });
    if (ref.type === 'chat') return new Api.InputPeerChat({ chatId: bigInt(ref.id) });
    if (ref.type === 'user') return new Api.InputPeerUser({ userId: bigInt(ref.id), accessHash: bigInt(ref.hash || 0) });
    throw new Error('Unknown chat reference');
  }

  async _message(part, fresh) {
    const ref = typeof part === 'object' ? part.chat : null;
    const msgId = typeof part === 'object' ? part.msgId : part;
    const ck = (ref ? `${ref.type}${ref.id || ''}` : 'tdc') + ':' + msgId;
    const c = this._msgCache.get(ck);
    if (!fresh && c && Date.now() - c.at < 30 * 60 * 1000) return c.msg;
    const [msg] = await this.client.getMessages(this._peerDe(ref), { ids: [msgId] });
    if (!msg || !msg.media || !(msg.media.document || msg.media.photo)) {
      throw Object.assign(new Error(`Message ${msgId} not found on Telegram`), { code: 'ENOENT' });
    }
    this._msgCache.set(ck, { msg, at: Date.now() });
    return msg;
  }

  _location(msg, part) {
    if (msg.media.document) {
      const doc = msg.media.document;
      return {
        dcId: doc.dcId,
        loc: new Api.InputDocumentFileLocation({
          id: doc.id,
          accessHash: doc.accessHash,
          fileReference: doc.fileReference,
          thumbSize: '',
        }),
      };
    }
    const ph = msg.media.photo;
    let thumb = (typeof part === 'object' && part.thumb) || 'x';
    if (!part?.thumb) {
      let best = { type: 'x', size: 0 };
      for (const sz of ph.sizes || []) {
        if (sz instanceof Api.PhotoStrippedSize || sz instanceof Api.PhotoPathSize || sz instanceof Api.PhotoCachedSize) continue;
        const tam = sz.sizes ? Math.max(...sz.sizes) : sz.size || 0;
        if (sz.type && tam >= best.size) best = { type: sz.type, size: tam };
      }
      thumb = best.type;
    }
    return {
      dcId: ph.dcId,
      loc: new Api.InputPhotoFileLocation({
        id: ph.id,
        accessHash: ph.accessHash,
        fileReference: ph.fileReference,
        thumbSize: thumb,
      }),
    };
  }

  async _getChunk(part, offset, state) {
    const ref = typeof part === 'object' ? part.chat : null;
    const msgId = typeof part === 'object' ? part.msgId : part;
    const partSize = typeof part === 'object' && Number.isFinite(part.size) ? part.size : null;
    if (partSize !== null && offset >= partSize) return Buffer.alloc(0);

    const lruKey = `${ref ? `${ref.type}${ref.id || ''}` : 'tdc'}:${msgId}@${offset}`;
    if (this._chunkLru.has(lruKey)) {
      const hit = this._chunkLru.get(lruKey);
      this._chunkLru.delete(lruKey);
      this._chunkLru.set(lruKey, hit);
      return hit;
    }

    if (this._chunkInflight.has(lruKey)) {
      return this._chunkInflight.get(lruKey);
    }

    const fetchPromise = (async () => {
      for (let attempt = 0; attempt < 5; attempt++) {
        try {
          const msg = await this._message(part, attempt > 0 && state.refRefresh);
          const { dcId: dcDoc, loc } = this._location(msg, part);
          const dcId = state.dcId || dcDoc;
          const sender = await this._acquireSender(dcId);
          const r = await this.client.invokeWithSender(new Api.upload.GetFile({
            location: loc,
            offset: bigInt(offset),
            limit: CHUNK,
            precise: false,
            cdnSupported: false,
          }), sender);
          const buf = Buffer.from(r.bytes);
          this._chunkLru.delete(lruKey);
          this._chunkLru.set(lruKey, buf);
          while (this._chunkLru.size > CHUNK_LRU_MAX) {
            const oldest = this._chunkLru.keys().next().value;
            this._chunkLru.delete(oldest);
          }
          return buf;
        } catch (e) {
          const m = e.errorMessage || '';
          if (e.code === 'ENOENT') throw e;
          if (m.startsWith('FILE_REFERENCE')) { state.refRefresh = true; continue; }
          if (e.newDc || m.startsWith('FILE_MIGRATE')) { state.dcId = e.newDc; continue; }
          if (e.seconds) {
            if (e.seconds > 60) {
              this.quotaPausedUntil = Date.now() + e.seconds * 1000;
              throw Object.assign(
                new Error(`Telegram rate-limit cooldown: retry after ${e.seconds}s`),
                { status: 429, retryAfter: e.seconds },
              );
            }
            await new Promise((r) => setTimeout(r, e.seconds * 1000));
            continue;
          }
          if (attempt < 4) { await new Promise((r) => setTimeout(r, 500 * (attempt + 1))); continue; }
          throw e;
        }
      }
      throw new Error('Failed to download chunk from Telegram');
    })();

    this._chunkInflight.set(lruKey, fetchPromise);
    try {
      return await fetchPromise;
    } finally {
      this._chunkInflight.delete(lruKey);
    }
  }

  _prefetchAhead(part, fromOffset, count, state) {
    if (this.quotaPausedUntil > Date.now()) return;
    const partSize = typeof part === 'object' && Number.isFinite(part.size) ? part.size : null;
    for (let i = 0; i < count; i++) {
      if (this._chunkInflight.size >= 10) break;
      const o = fromOffset + i * CHUNK;
      if (partSize !== null && o >= partSize) break;
      const ref = typeof part === 'object' ? part.chat : null;
      const msgId = typeof part === 'object' ? part.msgId : part;
      const lruKey = `${ref ? `${ref.type}${ref.id || ''}` : 'tdc'}:${msgId}@${o}`;
      if (this._chunkLru.has(lruKey) || this._chunkInflight.has(lruKey)) continue;
      this._getChunk(part, o, state).catch(() => {});
    }
  }

  _decryptSlice(part, offset, buf) {
    if (!part || typeof part !== 'object' || !part.cx) return buf;
    if (!this.masterKey) {
      throw Object.assign(new Error('Encrypted file: unlock the Encryption Vault first.'), { code: 'EACCES' });
    }
    return aplicarCTR(this.masterKey, part.cx, offset, buf);
  }

  async *readPartRange(part, start, end) {
    if (end < start) return;
    if (part && part.cx && !this.masterKey) {
      throw Object.assign(new Error('Encrypted file: unlock the Encryption Vault first.'), { code: 'EACCES' });
    }
    const first = Math.floor(start / CHUNK) * CHUNK;
    const offsets = [];
    for (let o = first; o <= end; o += CHUNK) offsets.push(o);
    const state = {};
    const pending = [];
    let next = 0;
    const isSmallBlockReq = offsets.length <= 2;
    const launch = (allowPrefetch) => {
      while (pending.length < PARALLEL_DL && next < offsets.length) {
        const o = offsets[next++];
        const p = this._getChunk(part, o, state);
        p.catch(() => {}); // Prevent UnhandledPromiseRejection if stream aborts early
        pending.push({ o, p });
      }
      if (!allowPrefetch) return;
      const horizonOffset = pending.length
        ? pending[pending.length - 1].o + CHUNK
        : (offsets.length > 0 ? offsets[offsets.length - 1] + CHUNK : null);
      if (horizonOffset !== null) {
        const pfCount = isSmallBlockReq ? 2 : 6;
        this._prefetchAhead(part, horizonOffset, pfCount, state);
      }
    };
    launch(false);
    try {
      while (pending.length) {
        const { o, p } = pending.shift();
        const raw = await p;
        const buf = this._decryptSlice(part, o, raw);
        launch(true);
        const s = Math.max(start - o, 0);
        const e = Math.min(end - o + 1, buf.length);
        if (s < e) yield buf.subarray(s, e);
        if (buf.length < CHUNK) break;
      }
    } finally {
      for (const item of pending) {
        item.p.catch(() => {});
      }
    }
  }

  async *readFileRange(node, startByte, endByte) {
    if (!node || !node.parts || !node.parts.length || endByte < startByte) return;
    let partStart = 0;
    for (const part of node.parts) {
      const partEnd = partStart + part.size - 1;
      if (partEnd >= startByte && partStart <= endByte) {
        const s = Math.max(startByte, partStart) - partStart;
        const e = Math.min(endByte, partEnd) - partStart;
        for await (const buf of this.readPartRange(part, s, e)) {
          yield buf;
        }
      }
      partStart += part.size;
      if (partStart > endByte) break;
    }
  }

  async readFileBuffer(node, maxBytes = 35 * 1024 * 1024) {
    if (!node || node.size > maxBytes) {
      throw Object.assign(new Error(`File exceeds ${Math.round(maxBytes / 1048576)} MB preview limit`), { code: 'EINVAL' });
    }
    if (!node.size) return Buffer.alloc(0);
    const chunks = [];
    for await (const buf of this.readFileRange(node, 0, node.size - 1)) {
      chunks.push(buf);
    }
    return Buffer.concat(chunks);
  }

  async deleteMessages(ids, ref) {
    if (!this.authorized || !this.peer) return;
    const list = [...new Set(ids)].filter((x) => Number.isInteger(x));
    if (!list.length) return;
    if (ref && ref.type !== 'channel') return;
    const canal = ref
      ? new Api.InputChannel({ channelId: bigInt(ref.id), accessHash: bigInt(ref.hash || 0) })
      : this.peer;
    const pre = ref ? `channel${ref.id}` : 'tdc';
    for (let i = 0; i < list.length; i += 100) {
      const slice = list.slice(i, i + 100);
      await this.client.invoke(new Api.channels.DeleteMessages({ channel: canal, id: slice }));
      slice.forEach((id) => this._msgCache.delete(`${pre}:${id}`));
    }
  }

  async backupIndex(json) {
    if (!this.authorized || !this.peer) return null;
    const buf = Buffer.from(JSON.stringify(json));
    const upload = this.createUploadStream({ nome: INDEX_FILE_NAME, tamanho: buf.length });
    for (let o = 0; o < buf.length; o += UP_PARTE) {
      await upload.write(buf.subarray(o, o + UP_PARTE));
    }
    const { msgId } = await upload.finish(`${CHANNEL_MARK} index rev ${json.rev}`);
    try {
      await this.client.invoke(new Api.messages.UpdatePinnedMessage({ peer: this.peer, id: msgId, silent: true }));
    } catch {}
    return msgId;
  }

  async findLatestIndex(knownMsgId = 0) {
    if (!this.authorized || !this.peer) return null;
    const pick = (msgs) => {
      let best = null;
      for (const m of msgs || []) {
        const name = m.media?.document?.attributes?.find((a) => a.fileName)?.fileName;
        if (name !== INDEX_FILE_NAME && name !== LEGACY_INDEX_FILE_NAME) continue;
        if (!best || m.id > best.id) best = m;
      }
      return best;
    };
    let best = pick(await this.client.getMessages(this.peer, { limit: 30 }));
    if (!best) best = pick(await this.client.getMessages(this.peer, { limit: 30, search: INDEX_FILE_NAME }));
    if (!best) return null;
    if (knownMsgId && best.id <= knownMsgId) return { msgId: best.id, same: true };
    const buf = await this.client.downloadMedia(best, {});
    const data = JSON.parse(Buffer.from(buf).toString('utf8'));
    return { msgId: best.id, data };
  }

  async sendSelfMessage(text) {
    if (!this.client) throw new Error('Telegram client is not initialized.');
    await this.connect();
    if (!this.authorized) throw new Error('Telegram account is not authorized yet.');
    return this.client.sendMessage('me', { message: String(text) });
  }

  async sendOtpMessage(target, text) {
    if (!this.client) throw new Error('Telegram client is not initialized.');
    await this.connect();
    if (!this.authorized) throw new Error('Telegram account is not authorized yet.');
    const t = String(target || '').trim();
    const myDigits = String(this.meInfo?.phone || '').replace(/\D/g, '');
    const tDigits = t.replace(/\D/g, '');
    if (!t || t.toLowerCase() === 'me' || (myDigits && tDigits === myDigits)) {
      await this.sendSelfMessage(text);
      return { deliveredTo: myDigits ? `Saved Messages (+${myDigits})` : 'Telegram Saved Messages' };
    }
    if (t.startsWith('@')) {
      await this.client.sendMessage(t, { message: String(text) });
      return { deliveredTo: t };
    }
    if (/^\+?\d{7,15}$/.test(t)) {
      const normalized = t.startsWith('+') ? t : `+${t}`;
      try {
        const imported = await this.client.invoke(new Api.contacts.ImportContacts({
          contacts: [new Api.InputPhoneContact({
            clientId: bigInt(Date.now()),
            phone: normalized,
            firstName: 'TeleCloud',
            lastName: 'OTP',
          })],
        }));
        if (imported.users && imported.users.length) {
          await this.client.sendMessage(imported.users[0], { message: String(text) });
          return { deliveredTo: normalized };
        }
      } catch (e) {
        this.log('Contact OTP send fallback to Saved Messages:', e.message);
      }
      await this.sendSelfMessage(`[OTP for ${normalized}]\n${text}`);
      return { deliveredTo: 'Saved Messages (fallback)' };
    }
    await this.sendSelfMessage(text);
    return { deliveredTo: 'Telegram Saved Messages' };
  }

  async disconnect() {
    if (this._sharedSource) return;
    this.cancelQrLogin();
    try {
      if (this.client) await this.client.disconnect();
    } catch {}
    this.connected = false;
  }
}

module.exports = {
  TelegramStorage,
  CHANNEL_TITLE,
  INDEX_FILE_NAME,
  PART_SIZE: 1900 * 1024 * 1024,
};
