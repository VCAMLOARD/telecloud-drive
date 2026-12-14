'use strict';
const crypto = require('crypto');
const { norm, keyOf, parentOf, baseOf } = require('./index-store');
const { PART_SIZE } = require('./telegram-storage');

function shouldEncryptPath(filePath, config) {
  if (config && config.encryptionMode === 'full') return true;
  const k = keyOf(filePath);
  return k === '/encrypted' || k.startsWith('/encrypted/');
}

function makeTelegramFileName(displayName, encrypted, partIdx, multiPart) {
  if (encrypted) {
    return `enc_${crypto.randomBytes(8).toString('hex')}.bin`;
  }
  if (multiPart || partIdx > 0) {
    return `${displayName}.part${String(partIdx + 1).padStart(3, '0')}`;
  }
  return displayName;
}

class ChunkUploadManager {
  constructor({ index, storage, auth, log, onIndexChanged }) {
    this.index = index;
    this.storage = storage;
    this.auth = auth;
    this.log = log || (() => {});
    this.onIndexChanged = onIndexChanged || (() => {});
    this.sessions = new Map();
    this._timer = setInterval(() => this._sweep(), 60 * 1000);
    if (this._timer.unref) this._timer.unref();
  }

  _sweep() {
    const now = Date.now();
    for (const [id, s] of this.sessions) {
      if (now - s.lastActive > 4 * 60 * 60 * 1000) {
        this.abort(id).catch(() => {});
      }
    }
  }

  getStatus(uploadId) {
    const s = this.sessions.get(uploadId);
    if (!s) throw Object.assign(new Error('Upload session not found or expired'), { status: 404 });
    return {
      uploadId: s.id,
      path: s.path,
      received: s.received,
      total: s.total,
      encrypt: s.encrypt,
      aborted: s.aborted,
      lastActive: s.lastActive,
      partCount: s.parts.length,
    };
  }

  init({ targetPath, size = null, mtime = null, mime = null, encrypt: requestedEncrypt = null }) {
    const p = norm(targetPath);
    if (p === '/') throw Object.assign(new Error('Cannot overwrite root directory'), { status: 400 });
    this.index.mkdirp(parentOf(p));
    const existing = this.index.get(p);
    if (existing && existing.type === 'dir') {
      throw Object.assign(new Error('A folder with that name already exists'), { status: 409 });
    }

    const encrypt = typeof requestedEncrypt === 'boolean' ? requestedEncrypt : shouldEncryptPath(p, this.auth.config);
    if (encrypt && !this.index.meta.vault) {
      throw Object.assign(new Error('Create an Encryption Vault passphrase first in Vault & 2FA.'), { status: 400 });
    }
    if (encrypt && !this.storage.masterKey) {
      throw Object.assign(new Error('Encryption vault is locked. Unlock vault before uploading encrypted files.'), { status: 403 });
    }
    if (!this.storage.authorized || !this.storage.peer) {
      throw Object.assign(new Error('Telegram storage account is not linked yet.'), { status: 503 });
    }

    const total = size !== null && size !== undefined && Number.isFinite(Number(size)) ? Number(size) : null;
    const nParts = total !== null ? Math.max(1, Math.ceil(total / PART_SIZE)) : null;
    const id = crypto.randomBytes(12).toString('hex');

    const session = {
      id,
      path: p,
      name: baseOf(p),
      total,
      nParts,
      mtime: mtime ? Number(mtime) : Date.now(),
      mime: mime || undefined,
      encrypt,
      parts: [],
      envio: null,
      inCurrentPart: 0,
      received: 0,
      lastActive: Date.now(),
      queue: Promise.resolve(),
      aborted: false,
    };
    this.sessions.set(id, session);
    this.log(`Upload init: ${p} (${total !== null ? total + ' B' : 'stream'}${encrypt ? ', encrypted' : ''})`);
    return {
      uploadId: id,
      path: p,
      encrypt,
      chunkSizeHint: 4 * 1024 * 1024,
    };
  }

  _openPart(s) {
    const idx = s.parts.length;
    const partTarget = s.total !== null ? Math.min(PART_SIZE, s.total - idx * PART_SIZE) : null;
    const multi = s.nParts !== null ? s.nParts > 1 : idx > 0;
    const nomeTg = makeTelegramFileName(s.name, s.encrypt, idx, multi);
    s.envio = this.storage.createUploadStream({
      nome: nomeTg,
      tamanho: partTarget,
      encrypt: s.encrypt,
    });
    s.inCurrentPart = 0;
  }

  async _closePart(s) {
    if (!s.envio) return;
    const idx = s.parts.length;
    const caption = s.encrypt
      ? '🔒 TeleCloud (encrypted)'
      : `📁 ${s.path}${s.nParts > 1 || idx > 0 ? ` (part ${idx + 1}${s.nParts ? '/' + s.nParts : ''})` : ''}`;
    const res = await s.envio.finish(caption);
    const pt = { msgId: res.msgId, size: res.size };
    if (res.cx) pt.cx = res.cx;
    s.parts.push(pt);
    s.envio = null;
    s.inCurrentPart = 0;
  }

  async writeBuffer(uploadId, buf, expectedOffset = null) {
    const s = this.sessions.get(uploadId);
    if (!s) throw Object.assign(new Error('Upload session not found or expired'), { status: 404 });

    const task = s.queue.then(async () => {
      if (s.aborted) throw Object.assign(new Error('Upload was cancelled'), { status: 499 });
      s.lastActive = Date.now();
      let slice = buf;
      if (expectedOffset !== null && Number.isFinite(expectedOffset) && expectedOffset !== s.received) {
        if (expectedOffset < s.received) {
          const skip = s.received - expectedOffset;
          if (skip >= buf.length) {
            // Idempotent retry of already-received chunk range
            return { received: s.received, duplicate: true };
          }
          slice = buf.subarray(skip);
        } else {
          throw Object.assign(
            new Error(`Chunk offset mismatch: expected ${s.received}, got ${expectedOffset}`),
            { status: 409 },
          );
        }
      }

      while (slice.length > 0) {
        if (!s.envio) this._openPart(s);
        const take = Math.min(slice.length, PART_SIZE - s.inCurrentPart);
        await s.envio.write(slice.subarray(0, take));
        s.inCurrentPart += take;
        s.received += take;
        slice = slice.subarray(take);
        if (s.inCurrentPart >= PART_SIZE) {
          await this._closePart(s);
        }
      }
      return { received: s.received, duplicate: false };
    });

    s.queue = task.catch(() => {});
    return task;
  }

  async complete(uploadId) {
    const s = this.sessions.get(uploadId);
    if (!s) throw Object.assign(new Error('Upload session not found or expired'), { status: 404 });

    const task = s.queue.then(async () => {
      if (s.aborted) throw Object.assign(new Error('Upload was cancelled'), { status: 499 });
      if (s.envio && s.inCurrentPart > 0) {
        await this._closePart(s);
      }
      if (s.total !== null && s.received !== s.total) {
        throw Object.assign(
          new Error(`Incomplete upload: received ${s.received} of ${s.total} bytes`),
          { status: 400 },
        );
      }
      const oldParts = this.index.putFile(s.path, {
        size: s.received,
        parts: s.parts,
        mtime: s.mtime,
        mime: s.mime,
        encrypted: s.encrypt,
      });
      this.sessions.delete(uploadId);
      if (oldParts.length) {
        this._cleanupOrphans(oldParts);
      }
      this.onIndexChanged();
      this.log(`Uploaded: ${s.path} (${(s.received / 1048576).toFixed(2)} MB${s.encrypt ? ', encrypted' : ''})`);
      return this.index.get(s.path);
    });

    s.queue = task.catch(async (err) => {
      await this.abort(uploadId).catch(() => {});
      throw err;
    });
    return task;
  }

  async abort(uploadId) {
    const s = this.sessions.get(uploadId);
    if (!s) return;
    s.aborted = true;
    this.sessions.delete(uploadId);
    this.log(`Upload aborted: ${s.path} (${s.received} B received)`);
    if (s.envio) s.envio.cancel();
    if (s.parts.length) {
      await this.storage.deleteMessages(s.parts.map((p) => p.msgId)).catch(() => {});
    }
  }

  _cleanupOrphans(oldParts) {
    const t = setTimeout(async () => {
      try {
        const used = this.index.usedTags();
        const toDel = [];
        for (const pt of oldParts) {
          if (pt.chat && !pt.dono) continue;
          const tag = `tdc:${pt.msgId}`;
          if (!used.has(tag)) toDel.push(pt.msgId);
        }
        if (toDel.length) await this.storage.deleteMessages(toDel);
      } catch {}
    }, 60 * 1000);
    if (t.unref) t.unref();
  }
}

module.exports = { ChunkUploadManager, shouldEncryptPath, makeTelegramFileName };
