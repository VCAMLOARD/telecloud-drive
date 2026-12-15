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
      pendingMap: new Map(), // offset -> { buf, resolve, reject }
      pendingBytes: 0,
      drainWakeers: [],
      lastActive: Date.now(),
      queue: Promise.resolve(),
      aborted: false,
      error: null,
    };
    this.sessions.set(id, session);
    this.log(`Upload init: ${p} (${total !== null ? total + ' B' : 'stream'}${encrypt ? ', encrypted' : ''})`);
    return {
      uploadId: id,
      path: p,
      encrypt,
      chunkSizeHint: 3 * 1024 * 1024,
      maxParallelChunks: 6,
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

  _wakeDrainWaiters(s) {
    while (s.drainWakeers.length) {
      const fn = s.drainWakeers.shift();
      fn();
    }
  }

  async _writeContiguous(s, slice) {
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
  }

  _scheduleDrain(s) {
    const task = s.queue.then(async () => {
      while (!s.aborted && !s.error) {
        let matchKey = null;
        if (s.pendingMap.has(s.received)) {
          matchKey = s.received;
        } else {
          for (const [k, item] of s.pendingMap) {
            if (k < s.received) {
              matchKey = k;
              break;
            }
          }
        }
        if (matchKey === null) break;

        const item = s.pendingMap.get(matchKey);
        s.pendingMap.delete(matchKey);
        s.pendingBytes = Math.max(0, s.pendingBytes - item.buf.length);
        this._wakeDrainWaiters(s);

        try {
          let slice = item.buf;
          let dup = false;
          if (matchKey < s.received) {
            const skip = s.received - matchKey;
            if (skip >= slice.length) {
              dup = true;
            } else {
              slice = slice.subarray(skip);
            }
          }
          if (!dup) {
            await this._writeContiguous(s, slice);
          }
          item.resolve({ received: s.received, duplicate: dup });
        } catch (err) {
          s.error = err;
          item.reject(err);
          for (const [, rem] of s.pendingMap) rem.reject(err);
          s.pendingMap.clear();
          s.pendingBytes = 0;
          this._wakeDrainWaiters(s);
          throw err;
        }
      }
    });
    s.queue = task.catch(() => {});
    return task;
  }

  async writeBuffer(uploadId, buf, expectedOffset = null) {
    const s = this.sessions.get(uploadId);
    if (!s) throw Object.assign(new Error('Upload session not found or expired'), { status: 404 });
    if (s.aborted) throw Object.assign(new Error('Upload was cancelled'), { status: 499 });
    if (s.error) throw s.error;
    s.lastActive = Date.now();

    if (expectedOffset === null || !Number.isFinite(expectedOffset)) {
      const task = s.queue.then(async () => {
        if (s.aborted) throw Object.assign(new Error('Upload was cancelled'), { status: 499 });
        await this._writeContiguous(s, buf);
        return { received: s.received, duplicate: false };
      });
      s.queue = task.catch((err) => { s.error = s.error || err; });
      return task;
    }

    if (expectedOffset + buf.length <= s.received) {
      return { received: s.received, duplicate: true };
    }

    const MAX_PENDING_BYTES = 24 * 1024 * 1024;
    while (expectedOffset > s.received && s.pendingBytes + buf.length > MAX_PENDING_BYTES) {
      if (s.aborted) throw Object.assign(new Error('Upload was cancelled'), { status: 499 });
      if (s.error) throw s.error;
      await new Promise((r) => s.drainWakeers.push(r));
    }
    if (s.aborted) throw Object.assign(new Error('Upload was cancelled'), { status: 499 });
    if (s.error) throw s.error;

    if (expectedOffset + buf.length <= s.received) {
      return { received: s.received, duplicate: true };
    }

    const existing = s.pendingMap.get(expectedOffset);
    if (existing) {
      if (existing.buf.length >= buf.length) {
        return new Promise((resolve, reject) => {
          const prevRes = existing.resolve;
          const prevRej = existing.reject;
          existing.resolve = (v) => { prevRes(v); resolve(v); };
          existing.reject = (e) => { prevRej(e); reject(e); };
        });
      }
      s.pendingBytes -= existing.buf.length;
      existing.resolve({ received: s.received, duplicate: true });
    }

    return new Promise((resolve, reject) => {
      s.pendingMap.set(expectedOffset, { buf, resolve, reject });
      s.pendingBytes += buf.length;
      this._scheduleDrain(s);
    });
  }

  async complete(uploadId) {
    const s = this.sessions.get(uploadId);
    if (!s) throw Object.assign(new Error('Upload session not found or expired'), { status: 404 });

    this._scheduleDrain(s);
    const task = s.queue.then(async () => {
      if (s.aborted) throw Object.assign(new Error('Upload was cancelled'), { status: 499 });
      if (s.error) throw s.error;
      if (s.pendingMap.size > 0) {
        throw Object.assign(new Error('Upload has missing chunk gaps before completion'), { status: 409 });
      }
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
    const abortErr = Object.assign(new Error('Upload was cancelled'), { status: 499 });
    for (const [, item] of s.pendingMap) item.reject(abortErr);
    s.pendingMap.clear();
    s.pendingBytes = 0;
    this._wakeDrainWaiters(s);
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
