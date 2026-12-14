'use strict';
const fs = require('fs');
const net = require('net');
const tls = require('tls');
const path = require('path');
const crypto = require('crypto');
const QRCode = require('qrcode');
const { criarCofre, abrirCofre, embrulhar, idChave } = require('./cifra');

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Encode(buf) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (let i = 0; i < buf.length; i++) {
    value = (value << 8) | buf[i];
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return out;
}

function base32Decode(str) {
  const clean = String(str || '').toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const out = [];
  for (let i = 0; i < clean.length; i++) {
    const idx = BASE32_ALPHABET.indexOf(clean[i]);
    if (idx < 0) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function generateBase32Secret(byteLen = 20) {
  return base32Encode(crypto.randomBytes(byteLen));
}

function totpCode(secretBase32, stepOffset = 0, period = 30, digits = 6) {
  const key = base32Decode(secretBase32);
  if (!key.length) throw new Error('Invalid TOTP secret');
  const counter = Math.floor(Date.now() / 1000 / period) + stepOffset;
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const hmac = crypto.createHmac('sha1', key).update(msg).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const bin = ((hmac[offset] & 0x7f) << 24)
    | ((hmac[offset + 1] & 0xff) << 16)
    | ((hmac[offset + 2] & 0xff) << 8)
    | (hmac[offset + 3] & 0xff);
  return String(bin % (10 ** digits)).padStart(digits, '0');
}

function verifyTotp(secretBase32, code, windowSteps = 1) {
  const clean = String(code || '').replace(/\s+/g, '');
  if (!/^\d{6}$/.test(clean)) return false;
  const got = Buffer.from(clean);
  for (let step = -windowSteps; step <= windowSteps; step++) {
    const expected = Buffer.from(totpCode(secretBase32, step));
    if (got.length === expected.length && crypto.timingSafeEqual(got, expected)) {
      return true;
    }
  }
  return false;
}

function buildOtpAuthUrl({ secret, accountName = 'admin', issuer = 'TeleCloud Vault' }) {
  const label = `${issuer}:${accountName}`;
  return `otpauth://totp/${encodeURIComponent(label)}?secret=${encodeURIComponent(secret)}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
}

function generateRecoveryKey() {
  const raw = base32Encode(crypto.randomBytes(15)).slice(0, 24);
  return raw.match(/.{1,4}/g).join('-');
}

function normalizeRecoveryKey(k) {
  return String(k || '').toUpperCase().replace(/[^A-Z2-7]/g, '');
}

function sealWithSecret(hmacSecret, plainText) {
  const key = crypto.createHash('sha256').update(`vault-rec:${hmacSecret}`).digest();
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([c.update(Buffer.from(String(plainText), 'utf8')), c.final()]);
  return {
    iv: iv.toString('base64'),
    data: enc.toString('base64'),
    tag: c.getAuthTag().toString('base64'),
  };
}

function unsealWithSecret(hmacSecret, sealed) {
  if (!sealed || !sealed.iv || !sealed.data || !sealed.tag) return null;
  const key = crypto.createHash('sha256').update(`vault-rec:${hmacSecret}`).digest();
  const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(sealed.iv, 'base64'));
  d.setAuthTag(Buffer.from(sealed.tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(sealed.data, 'base64')), d.final()]).toString('utf8');
}

async function sendSmtpMail({ host, port = 465, user, pass, from, to, subject, text }) {
  const cleanHeader = (v) => String(v || '').replace(/[\r\n]/g, ' ').trim();
  const cleanHost = cleanHeader(host);
  const p = Number(port || 465);
  const useDirectTls = p === 465;

  const connectPlain = () => new Promise((resolve, reject) => {
    const s = net.connect({ host: cleanHost, port: p, timeout: 15000 }, () => resolve(s));
    s.on('error', reject);
    s.on('timeout', () => { s.destroy(); reject(new Error('SMTP connection timed out')); });
  });

  const connectTls = (sock) => new Promise((resolve, reject) => {
    const opts = sock
      ? { socket: sock, servername: cleanHost }
      : { host: cleanHost, port: p, servername: cleanHost, timeout: 15000 };
    const ts = tls.connect(opts, () => resolve(ts));
    ts.on('error', reject);
    ts.on('timeout', () => { ts.destroy(); reject(new Error('SMTPS handshake timed out')); });
  });

  const makeReader = (sock) => {
    let buf = '';
    const lines = [];
    let waiter = null;
    sock.setEncoding('utf8');
    sock.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).replace(/\r$/, '');
        buf = buf.slice(idx + 1);
        lines.push(line);
      }
      if (waiter && lines.length) {
        const w = waiter;
        waiter = null;
        w();
      }
    });
    const nextLine = async () => {
      while (!lines.length) {
        await new Promise((res, rej) => {
          waiter = res;
          sock.once('error', rej);
          sock.once('close', () => rej(new Error('SMTP connection closed unexpectedly')));
        });
      }
      return lines.shift();
    };
    return async function readResp() {
      const collected = [];
      while (true) {
        const l = await nextLine();
        collected.push(l);
        if (/^\d{3} /.test(l) || !/^\d{3}-/.test(l)) break;
      }
      const code = Number((collected[collected.length - 1] || '').slice(0, 3));
      const full = collected.join('\n');
      return { code, text: full };
    };
  };

  let sock = useDirectTls ? await connectTls(null) : await connectPlain();
  let readResp = makeReader(sock);
  const cmd = async (line, expectCodes = [250, 235, 334, 354, 220, 221]) => {
    sock.write(line + '\r\n');
    const r = await readResp();
    if (!expectCodes.includes(r.code)) {
      throw new Error(`SMTP error (${r.code}): ${r.text}`);
    }
    return r;
  };

  try {
    const greet = await readResp();
    if (greet.code !== 220) throw new Error(`SMTP greeting failed (${greet.code}): ${greet.text}`);
    await cmd('EHLO telecloud.local', [250]);

    if (!useDirectTls) {
      await cmd('STARTTLS', [220]);
      sock = await connectTls(sock);
      readResp = makeReader(sock);
      await cmd('EHLO telecloud.local', [250]);
    }

    await cmd('AUTH LOGIN', [334]);
    await cmd(Buffer.from(String(user), 'utf8').toString('base64'), [334]);
    await cmd(Buffer.from(String(pass), 'utf8').toString('base64'), [235]);

    const mailFrom = cleanHeader(from || user);
    const rcptTo = cleanHeader(to);
    await cmd(`MAIL FROM:<${mailFrom}>`, [250]);
    await cmd(`RCPT TO:<${rcptTo}>`, [250, 251]);
    await cmd('DATA', [354]);
    const body = [
      `From: TeleCloud Vault <${mailFrom}>`,
      `To: <${rcptTo}>`,
      `Subject: ${cleanHeader(subject)}`,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      '',
      String(text).replace(/^\./gm, '..'),
      '.',
    ].join('\r\n');
    await cmd(body, [250]);
    await cmd('QUIT', [221, 250]).catch(() => {});
  } finally {
    try { sock.end(); } catch {}
  }
}

class VaultRecoveryManager {
  constructor({ dataDir, auth, index, storage, log }) {
    this.dataDir = dataDir;
    this.file = path.join(dataDir, 'vault-recovery.json');
    this.auth = auth;
    this.index = index;
    this.storage = storage;
    this.log = log || (() => {});
    this.state = this._load();
    this._activeChallenge = null; // { method, hash, expiresAt, attempts }
    this._failures = { count: 0, lockedUntil: 0 };
    this._pendingTotpSecret = null;
  }

  _load() {
    try {
      return JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch {
      return {
        recoveryKeyEnabled: false,
        totp: null,
        telegramOtp: false,
        telegramTarget: '',
        emailOtp: null,
        otpVaultWrap: null,
        require2faOnUnlock: false,
      };
    }
  }

  _save() {
    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  enabled2faMethods() {
    const out = [];
    if (this.state.totp?.enabled && this.state.otpVaultWrap) out.push('totp');
    if (this.state.telegramOtp && this.state.otpVaultWrap) out.push('telegram');
    if (this.state.emailOtp?.enabled && this.state.otpVaultWrap) out.push('email');
    return out;
  }

  getPublicStatus() {
    const linkedPhone = this.storage.meInfo?.phone
      ? '+' + String(this.storage.meInfo.phone).replace(/^\+/, '')
      : null;
    return {
      vaultConfigured: Boolean(this.index.meta.vault),
      recoveryKeyEnabled: Boolean(this.index.meta.vaultRecovery?.recoveryWrap),
      totpEnabled: Boolean(this.state.totp?.enabled && this.state.otpVaultWrap),
      telegramOtpEnabled: Boolean(this.state.telegramOtp && this.state.otpVaultWrap),
      linkedPhone,
      telegramTarget: this.state.telegramTarget || null,
      emailOtpEnabled: Boolean(this.state.emailOtp?.enabled && this.state.otpVaultWrap),
      emailMasked: this.state.emailOtp?.to
        ? this.state.emailOtp.to.replace(/^([^@]{1,2})[^@]*(@.*)$/, '$1***$2')
        : null,
      require2faOnUnlock: Boolean(this.state.require2faOnUnlock),
      enabled2faMethods: this.enabled2faMethods(),
    };
  }

  _requireUnlockedOrPass(currentPassword) {
    if (this.storage.masterKey) return this.storage.masterKey;
    if (!this.index.meta.vault) throw Object.assign(new Error('Vault has not been created yet.'), { status: 404 });
    if (!currentPassword) {
      throw Object.assign(new Error('Unlock vault first or provide current vault password.'), { status: 403 });
    }
    return abrirCofre(this.index.meta.vault, currentPassword);
  }

  _ensureOtpWrap(masterKey) {
    // Store an extra server-held wrap encrypted by HMAC secret so verified TOTP/OTP resets can re-wrap without plaintext storage in indice.json
    const wrapToken = crypto.randomBytes(24).toString('hex');
    const cofre = embrulhar(masterKey, wrapToken);
    this.state.otpVaultWrap = {
      cofre,
      tokenEnc: sealWithSecret(this.auth.config.hmacSecret, wrapToken),
    };
  }

  _unwrapWithOtpEnvelope() {
    if (!this.state.otpVaultWrap) {
      throw Object.assign(new Error('OTP vault recovery is not enabled for this vault.'), { status: 400 });
    }
    const token = unsealWithSecret(this.auth.config.hmacSecret, this.state.otpVaultWrap.tokenEnc);
    if (!token) throw Object.assign(new Error('Could not unseal OTP recovery envelope.'), { status: 500 });
    return abrirCofre(this.state.otpVaultWrap.cofre, token);
  }

  generateRecoveryKeyBackup(currentPassword) {
    const key = this._requireUnlockedOrPass(currentPassword);
    const recoveryKey = generateRecoveryKey();
    const normKey = normalizeRecoveryKey(recoveryKey);
    const wrap = embrulhar(key, normKey);
    this.index.meta.vaultRecovery = {
      ...(this.index.meta.vaultRecovery || {}),
      recoveryWrap: wrap,
      updatedAt: Date.now(),
    };
    this.index.changed();
    this.index.saveNow();
    this.state.recoveryKeyEnabled = true;
    this._save();
    return { ok: true, recoveryKey };
  }

  async initTotpSetup(currentPassword) {
    this._requireUnlockedOrPass(currentPassword);
    const secret = generateBase32Secret(20);
    this._pendingTotpSecret = { secret, createdAt: Date.now() };
    const otpauthUrl = buildOtpAuthUrl({
      secret,
      accountName: this.auth.config.username || 'admin',
      issuer: 'TeleCloud Drive Vault',
    });
    const qrDataUrl = await QRCode.toDataURL(otpauthUrl, { margin: 2, width: 240 });
    return { secret, otpauthUrl, qrDataUrl };
  }

  confirmTotpSetup({ code, secret, currentPassword }) {
    const masterKey = this._requireUnlockedOrPass(currentPassword);
    const chosen = secret || this._pendingTotpSecret?.secret;
    if (!chosen) throw Object.assign(new Error('Start Authenticator setup first.'), { status: 400 });
    if (!verifyTotp(chosen, code)) {
      throw Object.assign(new Error('Invalid 6-digit Authenticator code. Check device clock & retry.'), { status: 400 });
    }
    this._ensureOtpWrap(masterKey);
    this.state.totp = {
      enabled: true,
      secretEnc: sealWithSecret(this.auth.config.hmacSecret, chosen),
      enabledAt: Date.now(),
    };
    this._pendingTotpSecret = null;
    this._save();
    return { ok: true, status: this.getPublicStatus() };
  }

  setTelegramOtp({ enabled, target = '', currentPassword }) {
    if (enabled) {
      if (!this.storage.authorized) {
        throw Object.assign(new Error('Link Telegram storage first so TeleCloud can send OTP messages.'), { status: 400 });
      }
      const masterKey = this._requireUnlockedOrPass(currentPassword);
      this._ensureOtpWrap(masterKey);
      this.state.telegramOtp = true;
      this.state.telegramTarget = String(target || '').trim();
    } else {
      this.state.telegramOtp = false;
      this.state.telegramTarget = '';
    }
    this._save();
    return { ok: true, status: this.getPublicStatus() };
  }

  setRequire2faOnUnlock({ enabled, currentPassword }) {
    this._requireUnlockedOrPass(currentPassword);
    if (enabled && this.enabled2faMethods().length === 0) {
      throw Object.assign(
        new Error('Enable at least one 2FA method (Authenticator, Mobile/Telegram OTP, or Email OTP) first.'),
        { status: 400 },
      );
    }
    this.state.require2faOnUnlock = Boolean(enabled);
    this._save();
    return { ok: true, status: this.getPublicStatus() };
  }

  setEmailOtp({ enabled, smtpHost, smtpPort, smtpUser, smtpPass, to, from, currentPassword }) {
    if (!enabled) {
      this.state.emailOtp = null;
      this._save();
      return { ok: true, status: this.getPublicStatus() };
    }
    if (!smtpHost || !smtpUser || !smtpPass || !to) {
      throw Object.assign(new Error('SMTP host, username, password/app-password, and recipient email are required.'), { status: 400 });
    }
    const masterKey = this._requireUnlockedOrPass(currentPassword);
    this._ensureOtpWrap(masterKey);
    this.state.emailOtp = {
      enabled: true,
      smtpHost: String(smtpHost).trim(),
      smtpPort: Number(smtpPort || 465),
      smtpUser: String(smtpUser).trim(),
      smtpPassEnc: sealWithSecret(this.auth.config.hmacSecret, smtpPass),
      from: String(from || smtpUser).trim(),
      to: String(to).trim(),
    };
    this._save();
    return { ok: true, status: this.getPublicStatus() };
  }

  disableMethod(method) {
    if (method === 'totp') this.state.totp = null;
    else if (method === 'telegram') this.state.telegramOtp = false;
    else if (method === 'email') this.state.emailOtp = null;
    else if (method === 'recovery_key') {
      if (this.index.meta.vaultRecovery) {
        delete this.index.meta.vaultRecovery.recoveryWrap;
        this.index.changed();
        this.index.saveNow();
      }
      this.state.recoveryKeyEnabled = false;
    }
    if (!this.state.totp?.enabled && !this.state.telegramOtp && !this.state.emailOtp?.enabled) {
      this.state.otpVaultWrap = null;
      this.state.require2faOnUnlock = false;
    }
    this._save();
    return { ok: true, status: this.getPublicStatus() };
  }

  verifySecondFactor({ method, code }) {
    if (Date.now() < this._failures.lockedUntil) {
      throw Object.assign(new Error('Too many failed 2FA attempts. Wait 15 minutes.'), { status: 429 });
    }
    try {
      if (method === 'totp') {
        if (!this.state.totp?.enabled || !this.state.otpVaultWrap) {
          throw Object.assign(new Error('Authenticator TOTP is not enabled.'), { status: 400 });
        }
        const secret = unsealWithSecret(this.auth.config.hmacSecret, this.state.totp.secretEnc);
        if (!verifyTotp(secret, code)) {
          throw Object.assign(new Error('Invalid Authenticator 6-digit code.'), { status: 403 });
        }
      } else if (method === 'telegram' || method === 'email') {
        const ch = this._activeChallenge;
        if (!ch || ch.method !== method || Date.now() > ch.expiresAt) {
          throw Object.assign(new Error('No active OTP code or OTP expired. Send a new code first.'), { status: 400 });
        }
        if (ch.attempts >= 5) {
          this._activeChallenge = null;
          throw Object.assign(new Error('OTP attempt limit exceeded. Request a new code.'), { status: 429 });
        }
        ch.attempts++;
        const hash = crypto.createHash('sha256').update(`${method}:${String(code || '').trim()}`).digest('hex');
        const ok = crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(ch.hash, 'hex'));
        if (!ok) {
          throw Object.assign(new Error('Incorrect OTP verification code.'), { status: 403 });
        }
        this._activeChallenge = null;
      } else {
        throw Object.assign(new Error('Unsupported 2FA verification method'), { status: 400 });
      }
    } catch (e) {
      this._failures.count++;
      if (this._failures.count >= 5) {
        this._failures.lockedUntil = Date.now() + 15 * 60 * 1000;
        this._failures.count = 0;
      }
      throw e;
    }
    this._failures = { count: 0, lockedUntil: 0 };
    return true;
  }

  async sendOtpChallenge(method, purpose = 'recovery') {
    if (Date.now() < this._failures.lockedUntil) {
      throw Object.assign(new Error('Too many failed recovery attempts. Wait 15 minutes.'), { status: 429 });
    }
    const code = String(crypto.randomInt(100000, 1000000));
    const hash = crypto.createHash('sha256').update(`${method}:${code}`).digest('hex');
    const actionLabel = purpose === 'unlock' ? 'Vault Unlock 2FA' : 'Vault Recovery';

    if (method === 'telegram') {
      if (!this.state.telegramOtp || !this.state.otpVaultWrap) {
        throw Object.assign(new Error('Mobile / Telegram OTP is not enabled.'), { status: 400 });
      }
      const res = await this.storage.sendOtpMessage(
        this.state.telegramTarget || 'me',
        `TeleCloud ${actionLabel} Code: ${code}\nValid for 10 minutes. Ignore if you did not request this.`,
      );
      this._activeChallenge = { method: 'telegram', hash, expiresAt: Date.now() + 10 * 60 * 1000, attempts: 0 };
      return { ok: true, sentTo: res.deliveredTo || 'Telegram Saved Messages' };
    }

    if (method === 'email') {
      const em = this.state.emailOtp;
      if (!em?.enabled || !this.state.otpVaultWrap) {
        throw Object.assign(new Error('Email OTP recovery is not enabled.'), { status: 400 });
      }
      const pass = unsealWithSecret(this.auth.config.hmacSecret, em.smtpPassEnc);
      await sendSmtpMail({
        host: em.smtpHost,
        port: em.smtpPort,
        user: em.smtpUser,
        pass,
        from: em.from,
        to: em.to,
        subject: `TeleCloud Drive ${actionLabel} Code`,
        text: `Your TeleCloud Encryption Vault code is: ${code}\n\nThis code expires in 10 minutes.`,
      });
      this._activeChallenge = { method: 'email', hash, expiresAt: Date.now() + 10 * 60 * 1000, attempts: 0 };
      return { ok: true, sentTo: em.to };
    }

    throw Object.assign(new Error('Unsupported OTP delivery method'), { status: 400 });
  }

  resetPassphrase({ method, code, recoveryKey, newPassword }) {
    if (Date.now() < this._failures.lockedUntil) {
      throw Object.assign(new Error('Recovery is temporarily locked after repeated failures. Try again later.'), { status: 429 });
    }
    if (!newPassword || String(newPassword).length < 6) {
      throw Object.assign(new Error('New vault password must be at least 6 characters.'), { status: 400 });
    }
    if (!this.index.meta.vault) {
      throw Object.assign(new Error('Encryption vault does not exist.'), { status: 404 });
    }

    let masterKey = null;
    try {
      if (method === 'recovery_key') {
        const wrap = this.index.meta.vaultRecovery?.recoveryWrap;
        if (!wrap) throw Object.assign(new Error('Recovery key is not configured for this vault.'), { status: 400 });
        masterKey = abrirCofre(wrap, normalizeRecoveryKey(recoveryKey || code));
      } else if (method === 'totp') {
        if (!this.state.totp?.enabled || !this.state.otpVaultWrap) {
          throw Object.assign(new Error('Authenticator TOTP recovery is not enabled.'), { status: 400 });
        }
        const secret = unsealWithSecret(this.auth.config.hmacSecret, this.state.totp.secretEnc);
        if (!verifyTotp(secret, code)) {
          throw Object.assign(new Error('Invalid Authenticator code.'), { status: 403 });
        }
        masterKey = this._unwrapWithOtpEnvelope();
      } else if (method === 'telegram' || method === 'email') {
        const ch = this._activeChallenge;
        if (!ch || ch.method !== method || Date.now() > ch.expiresAt) {
          throw Object.assign(new Error('No active OTP code or OTP expired. Send a new code first.'), { status: 400 });
        }
        if (ch.attempts >= 5) {
          this._activeChallenge = null;
          throw Object.assign(new Error('OTP attempt limit exceeded. Request a new code.'), { status: 429 });
        }
        ch.attempts++;
        const hash = crypto.createHash('sha256').update(`${method}:${String(code || '').trim()}`).digest('hex');
        const ok = crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(ch.hash, 'hex'));
        if (!ok) {
          throw Object.assign(new Error('Incorrect OTP verification code.'), { status: 403 });
        }
        this._activeChallenge = null;
        masterKey = this._unwrapWithOtpEnvelope();
      } else {
        throw Object.assign(new Error('Unknown recovery method'), { status: 400 });
      }
    } catch (e) {
      this._failures.count++;
      if (this._failures.count >= 5) {
        this._failures.lockedUntil = Date.now() + 15 * 60 * 1000;
        this._failures.count = 0;
      }
      throw e;
    }

    this._failures = { count: 0, lockedUntil: 0 };
    const newCofre = embrulhar(masterKey, newPassword);
    this.index.meta.vault = newCofre;
    this.index.changed();
    this.index.saveNow();
    this.storage.masterKey = masterKey;
    this.log(`Vault passphrase reset via ${method} for user ${this.auth.config.username}`);
    return { ok: true, keyId: idChave(masterKey), unlocked: true };
  }
}

module.exports = {
  VaultRecoveryManager,
  generateBase32Secret,
  totpCode,
  verifyTotp,
  buildOtpAuthUrl,
};
