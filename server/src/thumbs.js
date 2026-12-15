'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { keyOf } = require('./index-store');

const MAX_THUMB_BYTES = 384 * 1024;
const ENC_MAGIC = Buffer.from('TCTH1'); // 5 bytes

function detectImageMime(buf) {
  if (!buf || buf.length < 4) return 'image/jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 && buf.length >= 12 && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp';
  }
  return 'image/jpeg';
}

function deriveThumbKey(masterKey) {
  return crypto.createHash('sha256').update('telecloud-thumb-v1:').update(masterKey).digest();
}

class ThumbStore {
  constructor({ dataDir }) {
    this.dir = path.join(dataDir, 'thumbs');
  }

  _hash(filePath) {
    return crypto.createHash('sha256').update(keyOf(filePath)).digest('hex');
  }

  _plainPath(filePath) {
    return path.join(this.dir, `${this._hash(filePath)}.bin`);
  }

  _encPath(filePath) {
    return path.join(this.dir, `${this._hash(filePath)}.enc`);
  }

  has(filePath) {
    return fs.existsSync(this._plainPath(filePath)) || fs.existsSync(this._encPath(filePath));
  }

  put(filePath, buf, { encrypted = false, masterKey = null } = {}) {
    if (!Buffer.isBuffer(buf) || buf.length === 0) {
      throw Object.assign(new Error('Empty thumbnail payload'), { status: 400 });
    }
    if (buf.length > MAX_THUMB_BYTES) {
      throw Object.assign(new Error('Thumbnail exceeds 384 KB limit'), { status: 413 });
    }
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const plainFile = this._plainPath(filePath);
    const encFile = this._encPath(filePath);

    if (encrypted) {
      if (!masterKey) {
        throw Object.assign(new Error('Unlock Encryption Vault to store encrypted thumbnail'), { status: 403 });
      }
      const k = deriveThumbKey(masterKey);
      const iv = crypto.randomBytes(12);
      const c = crypto.createCipheriv('aes-256-gcm', k, iv);
      const ct = Buffer.concat([c.update(buf), c.final()]);
      const tag = c.getAuthTag();
      const packed = Buffer.concat([ENC_MAGIC, iv, tag, ct]);
      const tmp = `${encFile}.tmp`;
      fs.writeFileSync(tmp, packed, { mode: 0o600 });
      fs.renameSync(tmp, encFile);
      try { if (fs.existsSync(plainFile)) fs.unlinkSync(plainFile); } catch {}
    } else {
      const tmp = `${plainFile}.tmp`;
      fs.writeFileSync(tmp, buf, { mode: 0o600 });
      fs.renameSync(tmp, plainFile);
      try { if (fs.existsSync(encFile)) fs.unlinkSync(encFile); } catch {}
    }
    return { ok: true, bytes: buf.length, encrypted: Boolean(encrypted) };
  }

  get(filePath, { encrypted = false, masterKey = null } = {}) {
    const encFile = this._encPath(filePath);
    const plainFile = this._plainPath(filePath);

    if (fs.existsSync(encFile)) {
      if (!masterKey) {
        throw Object.assign(new Error('Encrypted thumbnail: unlock Vault first'), { status: 403 });
      }
      const packed = fs.readFileSync(encFile);
      if (packed.length <= 33 || !packed.subarray(0, 5).equals(ENC_MAGIC)) return null;
      const iv = packed.subarray(5, 17);
      const tag = packed.subarray(17, 33);
      const ct = packed.subarray(33);
      const d = crypto.createDecipheriv('aes-256-gcm', deriveThumbKey(masterKey), iv);
      d.setAuthTag(tag);
      const buf = Buffer.concat([d.update(ct), d.final()]);
      return { buf, mime: detectImageMime(buf) };
    }

    if (encrypted) {
      if (!masterKey) {
        throw Object.assign(new Error('Encrypted thumbnail: unlock Vault first'), { status: 403 });
      }
    }

    if (fs.existsSync(plainFile)) {
      const buf = fs.readFileSync(plainFile);
      return { buf, mime: detectImageMime(buf) };
    }

    return null;
  }

  remove(filePath) {
    for (const p of [this._plainPath(filePath), this._encPath(filePath)]) {
      try { if (fs.existsSync(p)) fs.unlinkSync(p); } catch {}
    }
  }

  move(fromPath, toPath) {
    const moves = [
      [this._plainPath(fromPath), this._plainPath(toPath)],
      [this._encPath(fromPath), this._encPath(toPath)],
    ];
    for (const [src, dst] of moves) {
      if (fs.existsSync(src)) {
        fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
        fs.renameSync(src, dst);
      }
    }
  }
}

module.exports = { ThumbStore, detectImageMime, MAX_THUMB_BYTES };
