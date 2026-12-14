'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SCRYPT_PARAMS = { N: 1 << 14, r: 8, p: 1, maxmem: 32 * 1024 * 1024 };

function hashPassword(password, saltHex) {
  const salt = saltHex ? Buffer.from(saltHex, 'hex') : crypto.randomBytes(16);
  const derived = crypto.scryptSync(String(password), salt, 32, SCRYPT_PARAMS);
  return { salt: salt.toString('hex'), hash: derived.toString('hex') };
}

function verifyPassword(password, stored) {
  if (!stored || !stored.salt || !stored.hash) return false;
  const derived = crypto.scryptSync(String(password), Buffer.from(stored.salt, 'hex'), 32, SCRYPT_PARAMS);
  const expected = Buffer.from(stored.hash, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

function generateStrongPassword(len = 18) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%^&*';
  const bytes = crypto.randomBytes(len);
  let out = '';
  for (let i = 0; i < len; i++) out += alphabet[bytes[i] % alphabet.length];
  return out;
}

class ConfigAuth {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.configFile = path.join(dataDir, 'config.json');
    this.credentialsFile = path.join(dataDir, 'CREDENTIALS.txt');
    this.config = {};
    this._basicCache = new Map(); // sha256(authHeader) -> expiresAt
    this._failures = new Map(); // ip -> { count, resetAt }
  }

  loadOrInit() {
    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    if (fs.existsSync(this.configFile)) {
      this.config = JSON.parse(fs.readFileSync(this.configFile, 'utf8'));
    }
    let changed = false;
    if (!this.config.username) {
      this.config.username = 'admin';
      changed = true;
    }
    if (!this.config.passwordAuth) {
      const initialPass = generateStrongPassword(18);
      this.config.passwordAuth = hashPassword(initialPass);
      fs.writeFileSync(
        this.credentialsFile,
        `TeleCloud Drive Initial Credentials (remove or rotate after saving):\nUsername: ${this.config.username}\nPassword: ${initialPass}\n`,
        { mode: 0o600 },
      );
      changed = true;
    }
    if (!this.config.hmacSecret) {
      this.config.hmacSecret = crypto.randomBytes(32).toString('hex');
      changed = true;
    }
    if (!this.config.apiToken) {
      this.config.apiToken = crypto.randomBytes(32).toString('hex');
      changed = true;
    }
    if (!this.config.encryptionMode) {
      this.config.encryptionMode = 'vault'; // 'vault' (/Encrypted only) or 'full' (all new uploads)
      changed = true;
    }
    if (changed) this.save();
    return this.config;
  }

  save() {
    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    const tmp = this.configFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.config, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.configFile);
  }

  getClientIp(req) {
    const fwd = req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || '';
    const first = String(fwd).split(',')[0].trim();
    return first || req.socket?.remoteAddress || 'unknown';
  }

  isRateLimited(ip) {
    const rec = this._failures.get(ip);
    if (!rec) return false;
    if (Date.now() > rec.resetAt) {
      this._failures.delete(ip);
      return false;
    }
    return rec.count >= 15;
  }

  recordFailure(ip) {
    const now = Date.now();
    const rec = this._failures.get(ip);
    if (!rec || now > rec.resetAt) {
      this._failures.set(ip, { count: 1, resetAt: now + 10 * 60 * 1000 });
    } else {
      rec.count++;
    }
  }

  clearFailure(ip) {
    this._failures.delete(ip);
  }

  login(username, password, ip) {
    if (this.isRateLimited(ip)) {
      throw Object.assign(new Error('Too many failed login attempts. Try again in 10 minutes.'), { status: 429 });
    }
    const okUser = String(username || '').trim() === this.config.username;
    const okPass = okUser && verifyPassword(password, this.config.passwordAuth);
    if (!okPass) {
      this.recordFailure(ip);
      throw Object.assign(new Error('Invalid username or password'), { status: 401 });
    }
    this.clearFailure(ip);
    return {
      token: this.config.apiToken,
      username: this.config.username,
    };
  }

  changePassword(currentPassword, newPassword) {
    if (!verifyPassword(currentPassword, this.config.passwordAuth)) {
      throw Object.assign(new Error('Current password is incorrect'), { status: 401 });
    }
    if (!newPassword || String(newPassword).length < 8) {
      throw Object.assign(new Error('New password must be at least 8 characters'), { status: 400 });
    }
    this.config.passwordAuth = hashPassword(newPassword);
    this.config.apiToken = crypto.randomBytes(32).toString('hex');
    this._basicCache.clear();
    this.save();
    return this.config.apiToken;
  }

  signStreamToken(filePath, ttlMs = 6 * 60 * 60 * 1000) {
    const expires = Date.now() + ttlMs;
    const payload = `${filePath}\n${expires}`;
    const mac = crypto
      .createHmac('sha256', this.config.hmacSecret)
      .update(payload)
      .digest('hex');
    return `${expires}.${mac}`;
  }

  verifyStreamToken(filePath, tokenStr) {
    if (!tokenStr || !tokenStr.includes('.')) return false;
    const [expStr, macHex] = tokenStr.split('.', 2);
    const expires = Number(expStr);
    if (!Number.isFinite(expires) || Date.now() > expires) return false;
    if (!/^[0-9a-f]{64}$/.test(macHex || '')) return false;
    const expected = crypto
      .createHmac('sha256', this.config.hmacSecret)
      .update(`${filePath}\n${expires}`)
      .digest();
    const got = Buffer.from(macHex, 'hex');
    return expected.length === got.length && crypto.timingSafeEqual(expected, got);
  }

  authenticateRequest(req, streamPath = null) {
    const ip = this.getClientIp(req);
    if (this.isRateLimited(ip)) return { ok: false, status: 429, error: 'Too many failed auth attempts' };

    const auth = String(req.headers.authorization || '');
    if (auth.startsWith('Bearer ')) {
      const tok = auth.slice(7).trim();
      const a = Buffer.from(tok);
      const b = Buffer.from(this.config.apiToken);
      if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
        this.clearFailure(ip);
        return { ok: true };
      }
      this.recordFailure(ip);
      return { ok: false, status: 401, error: 'Invalid Bearer token' };
    }

    if (auth.startsWith('Basic ')) {
      const cacheKey = crypto.createHash('sha256').update(auth).digest('hex');
      const cachedExp = this._basicCache.get(cacheKey);
      if (cachedExp && Date.now() < cachedExp) {
        return { ok: true };
      }
      let decoded = '';
      try {
        decoded = Buffer.from(auth.slice(6).trim(), 'base64').toString('utf8');
      } catch {
        this.recordFailure(ip);
        return { ok: false, status: 401, error: 'Malformed Basic auth' };
      }
      const sep = decoded.indexOf(':');
      if (sep < 0) {
        this.recordFailure(ip);
        return { ok: false, status: 401, error: 'Malformed Basic auth' };
      }
      const user = decoded.slice(0, sep);
      const pass = decoded.slice(sep + 1);
      if (user === this.config.username && verifyPassword(pass, this.config.passwordAuth)) {
        this.clearFailure(ip);
        this._basicCache.set(cacheKey, Date.now() + 5 * 60 * 1000);
        if (this._basicCache.size > 100) this._basicCache.clear();
        return { ok: true };
      }
      this.recordFailure(ip);
      return { ok: false, status: 401, error: 'Invalid credentials' };
    }

    if (streamPath !== null) {
      const u = new URL(req.url, 'http://localhost');
      const st = u.searchParams.get('st');
      const tok = u.searchParams.get('token');
      if (st && this.verifyStreamToken(streamPath, st)) {
        return { ok: true };
      }
      if (tok) {
        const a = Buffer.from(tok);
        const b = Buffer.from(this.config.apiToken);
        if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
          return { ok: true };
        }
      }
    }

    return { ok: false, status: 401, error: 'Authentication required' };
  }
}

module.exports = { ConfigAuth, hashPassword, verifyPassword };
