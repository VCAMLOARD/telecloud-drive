'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const tls = require('tls');
const https = require('https');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const LETS_ENCRYPT_DIRECTORY = 'https://acme-v02.api.letsencrypt.org/directory';
const ALPN_MARKER = Buffer.from('acme-tls/1');

function b64u(buf) {
  return Buffer.from(buf).toString('base64url');
}

function ecDerToRaw(sigDer) {
  // Parse ASN.1 SEQUENCE { INTEGER r, INTEGER s } -> 64-byte IEEE P1363 (r || s) for ES256 JWS
  let idx = 2;
  if (sigDer[1] & 0x80) idx += (sigDer[1] & 0x7f);
  if (sigDer[idx] !== 0x02) throw new Error('Invalid ECDSA DER signature');
  const rLen = sigDer[idx + 1];
  const rBuf = sigDer.subarray(idx + 2, idx + 2 + rLen);
  idx += 2 + rLen;
  if (sigDer[idx] !== 0x02) throw new Error('Invalid ECDSA DER signature (s)');
  const sLen = sigDer[idx + 1];
  const sBuf = sigDer.subarray(idx + 2, idx + 2 + sLen);

  const fit32 = (b) => {
    const clean = b.length > 32 ? b.subarray(b.length - 32) : b;
    if (clean.length === 32) return clean;
    const out = Buffer.alloc(32);
    clean.copy(out, 32 - clean.length);
    return out;
  };
  return Buffer.concat([fit32(rBuf), fit32(sBuf)]);
}

function jwkFromEcKey(privKey) {
  const pubJwk = crypto.createPublicKey(privKey).export({ format: 'jwk' });
  return { crv: 'P-256', kty: 'EC', x: pubJwk.x, y: pubJwk.y };
}

function jwkThumbprint(jwk) {
  const canonical = JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y });
  return b64u(crypto.createHash('sha256').update(canonical).digest());
}

function isCertTrustedAndValid(certPem, domain, minDaysRemaining = 15) {
  try {
    const x509 = new crypto.X509Certificate(certPem);
    const expMs = Date.parse(x509.validTo);
    if (!Number.isFinite(expMs) || expMs - Date.now() < minDaysRemaining * 86400 * 1000) return false;
    // Distinguish temporary self-signed bootstrap certs from CA-issued certs
    if (x509.issuer === x509.subject) return false;
    const san = String(x509.subjectAltName || '');
    return san.includes(`DNS:${domain}`);
  } catch {
    return false;
  }
}

function generateSelfSignedCert(domain) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-tls-'));
  try {
    const keyPath = path.join(tmpDir, 'key.pem');
    const certPath = path.join(tmpDir, 'cert.pem');
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
      '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '7',
      '-subj', `/CN=${domain}`,
      '-addext', `subjectAltName=DNS:${domain}`,
    ], { stdio: 'pipe' });
    return {
      key: fs.readFileSync(keyPath, 'utf8'),
      cert: fs.readFileSync(certPath, 'utf8'),
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function generateAlpnValidationCert(domain, digestHex) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-alpn-'));
  try {
    const cnfPath = path.join(tmpDir, 'alpn.cnf');
    const keyPath = path.join(tmpDir, 'alpn.key');
    const certPath = path.join(tmpDir, 'alpn.crt');
    fs.writeFileSync(cnfPath, [
      '[req]',
      'distinguished_name = dn',
      'x509_extensions = v3_ext',
      'prompt = no',
      '[dn]',
      `CN = ${domain}`,
      '[v3_ext]',
      `subjectAltName = DNS:${domain}`,
      `1.3.6.1.5.5.7.1.31 = critical, DER:0420${digestHex}`,
      '',
    ].join('\n'));
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
      '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '1', '-config', cnfPath,
    ], { stdio: 'pipe' });
    return {
      key: fs.readFileSync(keyPath, 'utf8'),
      cert: fs.readFileSync(certPath, 'utf8'),
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function generateLeafCsr(domain) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-csr-'));
  try {
    const keyPath = path.join(tmpDir, 'leaf.key');
    const csrPath = path.join(tmpDir, 'leaf.csr');
    execFileSync('openssl', [
      'req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
      '-nodes', '-keyout', keyPath, '-out', csrPath, '-outform', 'DER',
      '-subj', `/CN=${domain}`,
      '-addext', `subjectAltName=DNS:${domain}`,
    ], { stdio: 'pipe' });
    return {
      key: fs.readFileSync(keyPath, 'utf8'),
      csrDer: fs.readFileSync(csrPath),
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

class DirectHttpsManager {
  constructor({ dataDir, domain, host = '0.0.0.0', port = 3443, requestHandler, log }) {
    this.tlsDir = path.join(dataDir, 'tls');
    this.domain = String(domain || '').trim();
    this.host = String(host || '0.0.0.0').trim();
    this.port = Number(port || 3443);
    this.requestHandler = requestHandler;
    this.log = log || (() => {});

    this.certFile = path.join(this.tlsDir, 'cert.pem');
    this.keyFile = path.join(this.tlsDir, 'key.pem');
    this.acctKeyFile = path.join(this.tlsDir, 'account-key.pem');
    this.acctUrlFile = path.join(this.tlsDir, 'account-url.txt');

    this.httpsCtx = null;
    this.alpnCtx = null;
    this.trusted = false;
    this.validTo = null;
    this.lastError = null;
    this._mux = null;
    this._httpsSrv = null;
    this._alpnSrv = null;
    this._timer = null;
    this._stopped = false;
    this._ensuring = false;
  }

  _loadOrBootstrapCtx() {
    fs.mkdirSync(this.tlsDir, { recursive: true, mode: 0o700 });
    if (fs.existsSync(this.certFile) && fs.existsSync(this.keyFile)) {
      const cert = fs.readFileSync(this.certFile, 'utf8');
      const key = fs.readFileSync(this.keyFile, 'utf8');
      this.httpsCtx = tls.createSecureContext({ key, cert });
      this.trusted = isCertTrustedAndValid(cert, this.domain, 1);
      try { this.validTo = new crypto.X509Certificate(cert).validTo; } catch {}
      return;
    }
    const self = generateSelfSignedCert(this.domain);
    this.httpsCtx = tls.createSecureContext({ key: self.key, cert: self.cert });
    this.trusted = false;
    this.validTo = null;
  }

  start() {
    if (!this.domain) return false;
    this._loadOrBootstrapCtx();

    this._alpnSrv = tls.createServer({
      SNICallback: (_name, cb) => cb(null, this.alpnCtx || this.httpsCtx),
      ALPNProtocols: ['acme-tls/1'],
    }, (sock) => {
      sock.end();
    });
    this._alpnSrv.on('tlsClientError', () => {});

    this._httpsSrv = https.createServer({
      SNICallback: (_name, cb) => cb(null, this.httpsCtx),
      ALPNProtocols: ['http/1.1'],
    }, this.requestHandler);
    this._httpsSrv.requestTimeout = 0;
    this._httpsSrv.headersTimeout = 60000;
    this._httpsSrv.keepAliveTimeout = 30000;
    this._httpsSrv.on('tlsClientError', () => {});

    this._mux = net.createServer((sock) => {
      let handled = false;
      const timer = setTimeout(() => {
        if (!handled) sock.destroy();
      }, 10000);
      if (timer.unref) timer.unref();
      sock.once('data', (chunk) => {
        clearTimeout(timer);
        handled = true;
        sock.pause();
        sock.unshift(chunk);
        const target = this.alpnCtx && chunk.includes(ALPN_MARKER) ? this._alpnSrv : this._httpsSrv;
        target.emit('connection', sock);
      });
      sock.on('error', () => { clearTimeout(timer); });
    });

    this._mux.listen(this.port, this.host, () => {
      this.log(`Direct HTTPS server listening on https://${this.domain} (bind ${this.host}:${this.port}, trusted=${this.trusted})`);
    });

    this._scheduleCheck(3000);
    return true;
  }

  _scheduleCheck(ms) {
    if (this._stopped) return;
    if (this._timer) clearTimeout(this._timer);
    this._timer = setTimeout(() => this._checkAndRenew(), ms);
    if (this._timer.unref) this._timer.unref();
  }

  async _checkAndRenew() {
    if (this._stopped || this._ensuring) return;
    this._ensuring = true;
    try {
      const currentCert = fs.existsSync(this.certFile) ? fs.readFileSync(this.certFile, 'utf8') : '';
      if (currentCert && isCertTrustedAndValid(currentCert, this.domain, 20)) {
        this.trusted = true;
        this.lastError = null;
        this._scheduleCheck(6 * 3600 * 1000);
        return;
      }
      await this._issueLetsEncryptCert();
      this.lastError = null;
      this._scheduleCheck(6 * 3600 * 1000);
    } catch (e) {
      this.lastError = e?.message || String(e);
      this.log(`Direct HTTPS ACME pending (${this.domain}): ${this.lastError}`);
      this._scheduleCheck(5 * 60 * 1000);
    } finally {
      this._ensuring = false;
    }
  }

  async _issueLetsEncryptCert() {
    let acctKeyPem;
    if (fs.existsSync(this.acctKeyFile)) {
      acctKeyPem = fs.readFileSync(this.acctKeyFile, 'utf8');
    } else {
      const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
      acctKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' });
      fs.writeFileSync(this.acctKeyFile, acctKeyPem, { mode: 0o600 });
    }
    const privKey = crypto.createPrivateKey(acctKeyPem);
    const jwk = jwkFromEcKey(privKey);
    const thumb = jwkThumbprint(jwk);

    const dirRes = await fetch(LETS_ENCRYPT_DIRECTORY);
    if (!dirRes.ok) throw new Error(`ACME directory HTTP ${dirRes.status}`);
    const dir = await dirRes.json();

    let nonce = '';
    const fetchNonce = async () => {
      const r = await fetch(dir.newNonce, { method: 'HEAD' });
      nonce = r.headers.get('replay-nonce') || '';
    };
    await fetchNonce();

    let kid = fs.existsSync(this.acctUrlFile) ? fs.readFileSync(this.acctUrlFile, 'utf8').trim() : '';

    const acmePost = async (url, payloadObj, useJwk = false) => {
      if (!nonce) await fetchNonce();
      const protObj = { alg: 'ES256', nonce, url };
      if (useJwk) protObj.jwk = jwk;
      else protObj.kid = kid;
      const protectedB64 = b64u(JSON.stringify(protObj));
      const payloadB64 = payloadObj === null ? '' : b64u(JSON.stringify(payloadObj));
      const signingInput = Buffer.from(`${protectedB64}.${payloadB64}`, 'utf8');
      const sigDer = crypto.sign('sha256', signingInput, privKey);
      const signature = b64u(ecDerToRaw(sigDer));
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/jose+json' },
        body: JSON.stringify({ protected: protectedB64, payload: payloadB64, signature }),
      });
      nonce = res.headers.get('replay-nonce') || nonce;
      const text = await res.text();
      if (res.status === 400 && text.includes('badNonce')) {
        await fetchNonce();
        return acmePost(url, payloadObj, useJwk);
      }
      let data = null;
      try { data = JSON.parse(text); } catch { data = text; }
      if (!res.ok) {
        const msg = typeof data === 'object' && data ? (data.detail || JSON.stringify(data)) : text;
        throw new Error(`ACME ${res.status}: ${msg}`);
      }
      return { res, data };
    };

    if (!kid) {
      const acctRes = await acmePost(dir.newAccount, { termsOfServiceAgreed: true }, true);
      kid = acctRes.res.headers.get('location') || '';
      if (!kid) throw new Error('ACME did not return account location');
      fs.writeFileSync(this.acctUrlFile, kid, { mode: 0o600 });
    }

    const orderRes = await acmePost(dir.newOrder, { identifiers: [{ type: 'dns', value: this.domain }] });
    const orderUrl = orderRes.res.headers.get('location');
    let order = orderRes.data;
    if (!order.authorizations?.length) throw new Error('No ACME authorizations');

    const authzRes = await acmePost(order.authorizations[0], null);
    const authz = authzRes.data;
    if (authz.status !== 'valid') {
      const ch = (authz.challenges || []).find((c) => c.type === 'tls-alpn-01');
      if (!ch) throw new Error('No tls-alpn-01 challenge offered by Let\'s Encrypt');
      const digestHex = crypto.createHash('sha256').update(`${ch.token}.${thumb}`).digest('hex');
      const alpnPair = generateAlpnValidationCert(this.domain, digestHex);
      this.alpnCtx = tls.createSecureContext({ key: alpnPair.key, cert: alpnPair.cert });
      try {
        await acmePost(ch.url, {});
        for (let i = 0; i < 20; i++) {
          await new Promise((r) => setTimeout(r, 1500));
          const poll = await acmePost(order.authorizations[0], null);
          if (poll.data.status === 'valid') break;
          if (poll.data.status === 'invalid') {
            const cErr = (poll.data.challenges || []).find((x) => x.type === 'tls-alpn-01')?.error;
            throw new Error(cErr?.detail || 'Port 443 tls-alpn-01 validation failed');
          }
        }
      } finally {
        this.alpnCtx = null;
      }
    }

    const { key: leafKey, csrDer } = generateLeafCsr(this.domain);
    await acmePost(order.finalize, { csr: b64u(csrDer) });
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 1500));
      const ordPoll = await acmePost(orderUrl, null);
      order = ordPoll.data;
      if (order.status === 'valid' && order.certificate) break;
      if (order.status === 'invalid') throw new Error('ACME order became invalid');
    }
    if (!order.certificate) throw new Error('ACME order did not yield certificate URL');

    const certDl = await acmePost(order.certificate, null);
    const fullchainPem = typeof certDl.data === 'string' ? certDl.data : '';
    if (!fullchainPem.includes('BEGIN CERTIFICATE')) throw new Error('Invalid certificate downloaded from ACME');

    fs.writeFileSync(this.keyFile, leafKey, { mode: 0o600 });
    fs.writeFileSync(this.certFile, fullchainPem, { mode: 0o644 });
    this.httpsCtx = tls.createSecureContext({ key: leafKey, cert: fullchainPem });
    this.trusted = true;
    try { this.validTo = new crypto.X509Certificate(fullchainPem).validTo; } catch {}
    this.log(`Direct HTTPS trusted Let's Encrypt certificate issued for ${this.domain} (validTo=${this.validTo})`);
  }

  status() {
    if (!this.domain) return { enabled: false };
    return {
      enabled: true,
      domain: this.domain,
      url: `https://${this.domain}`,
      port: this.port,
      trusted: this.trusted,
      validTo: this.validTo,
      lastError: this.lastError,
    };
  }

  close() {
    this._stopped = true;
    if (this._timer) clearTimeout(this._timer);
    try { this._mux?.close(); } catch {}
    try { this._httpsSrv?.close(); } catch {}
    try { this._alpnSrv?.close(); } catch {}
  }
}

module.exports = { DirectHttpsManager, isCertTrustedAndValid, ecDerToRaw, jwkThumbprint };
