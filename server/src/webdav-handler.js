'use strict';
const crypto = require('crypto');
const { norm, parentOf, baseOf } = require('./index-store');
const { getMime } = require('./preview');
const { shouldEncryptPath, makeTelegramFileName } = require('./chunk-upload');
const { PART_SIZE } = require('./telegram-storage');

const FAKE_TOTAL = 1024 ** 5; // 1 PB cosmetic quota so Windows/file explorers show plenty of space
const MOUNT_PREFIX = '/webdav';

const escXml = (s) => String(s).replace(/[<>&'"]/g, (c) => ({
  '<': '&lt;',
  '>': '&gt;',
  '&': '&amp;',
  "'": '&apos;',
  '"': '&quot;',
}[c]));

function hrefOf(p, isDir) {
  const full = p === '/' ? MOUNT_PREFIX + '/' : MOUNT_PREFIX + p;
  const enc = full.split('/').map((s) => encodeURIComponent(s)).join('/');
  return isDir && !enc.endsWith('/') ? enc + '/' : enc;
}

class WebDavHandler {
  constructor({ index, storage, auth, log, onIndexChanged }) {
    this.index = index;
    this.storage = storage;
    this.auth = auth;
    this.log = log || (() => {});
    this.onIndexChanged = onIndexChanged || (() => {});
  }

  _stripMount(rawPathname) {
    let p;
    try { p = decodeURIComponent(rawPathname); } catch { p = rawPathname; }
    if (p === MOUNT_PREFIX || p === MOUNT_PREFIX + '/') return '/';
    if (p.startsWith(MOUNT_PREFIX + '/')) return norm(p.slice(MOUNT_PREFIX.length));
    return norm(p);
  }

  _readBody(req) {
    return new Promise((resolve) => {
      const ch = [];
      req.on('data', (c) => ch.push(c));
      req.on('end', () => resolve(Buffer.concat(ch).toString('utf8')));
    });
  }

  async handle(req, res) {
    const authRes = this.auth.authenticateRequest(req);
    if (!authRes.ok) {
      res.writeHead(authRes.status || 401, {
        'WWW-Authenticate': 'Basic realm="TeleCloud Drive WebDAV"',
        'Content-Type': 'text/plain',
      });
      return res.end(authRes.error || 'Unauthorized');
    }

    const u = new URL(req.url, 'http://localhost');
    const p = this._stripMount(u.pathname);
    res.setHeader('DAV', '1,2');
    res.setHeader('MS-Author-Via', 'DAV');

    try {
      switch (req.method) {
        case 'OPTIONS':
          res.writeHead(200, {
            Allow: 'OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, PROPPATCH, MKCOL, MOVE, COPY, LOCK, UNLOCK',
          });
          return res.end();
        case 'PROPFIND':
          return await this._propfind(req, res, p);
        case 'PROPPATCH':
          return await this._proppatch(req, res, p);
        case 'GET':
        case 'HEAD':
          return await this._get(req, res, p);
        case 'PUT':
          return await this._put(req, res, p);
        case 'DELETE':
          return await this._delete(req, res, p);
        case 'MKCOL':
          return await this._mkcol(req, res, p);
        case 'MOVE':
        case 'COPY':
          return await this._moveCopy(req, res, p);
        case 'LOCK':
          return await this._lock(req, res, p);
        case 'UNLOCK':
          await this._readBody(req);
          res.writeHead(204);
          return res.end();
        default:
          res.writeHead(405);
          return res.end();
      }
    } catch (e) {
      const codeMap = { ENOENT: 404, EEXIST: 412, EISDIR: 405, ENOTDIR: 409, EPERM: 403, EACCES: 403, EINVAL: 400 };
      const code = codeMap[e.code] || 500;
      if (code === 500) this.log('WebDAV error:', e.stack || e.message);
      if (!res.headersSent) res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(String(e.message || e));
    }
  }

  _propXml(node) {
    const isDir = node.type === 'dir';
    const mtime = new Date(node.mtime || Date.now()).toUTCString();
    const ctime = new Date(node.ctime || node.mtime || Date.now()).toISOString();
    const name = node.path === '/' ? 'TeleCloud Drive' : baseOf(node.path);
    let props = `<D:displayname>${escXml(name)}</D:displayname><D:getlastmodified>${mtime}</D:getlastmodified><D:creationdate>${ctime}</D:creationdate>`;
    if (isDir) {
      props += '<D:resourcetype><D:collection/></D:resourcetype>';
      if (node.path === '/') {
        const used = this.index.stats().bytes;
        props += `<D:quota-used-bytes>${used}</D:quota-used-bytes><D:quota-available-bytes>${Math.max(0, FAKE_TOTAL - used)}</D:quota-available-bytes>`;
      }
    } else {
      const etag = (node.parts || []).map((x) => x.msgId).join('-') || 'empty';
      props += `<D:resourcetype/><D:getcontentlength>${node.size || 0}</D:getcontentlength><D:getcontenttype>${escXml(getMime(node.path, node.mime))}</D:getcontenttype><D:getetag>"${etag}-${node.size}"</D:getetag>`;
    }
    props += '<D:supportedlock><D:lockentry><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockentry></D:supportedlock>';
    return `<D:response><D:href>${escXml(hrefOf(node.path, isDir))}</D:href><D:propstat><D:prop>${props}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
  }

  async _propfind(req, res, p) {
    await this._readBody(req);
    const node = this.index.get(p);
    if (!node) { res.writeHead(404); return res.end(); }
    const depth = req.headers.depth === '0' ? 0 : 1;
    let xml = '<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">';
    xml += this._propXml(node);
    if (depth > 0 && node.type === 'dir') {
      for (const child of this.index.list(p)) {
        xml += this._propXml(child);
      }
    }
    xml += '</D:multistatus>';
    res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
    res.end(xml);
  }

  async _proppatch(req, res, p) {
    const body = await this._readBody(req);
    const node = this.index.get(p);
    if (!node) { res.writeHead(404); return res.end(); }
    const names = [...body.matchAll(/<(?:[\w-]+:)?(Win32\w+|getlastmodified|[\w-]+)\s*(?:xmlns[^>]*)?>/g)]
      .map((m) => m[1])
      .filter((n) => !['propertyupdate', 'set', 'prop', 'remove'].includes(n));
    const props = [...new Set(names)].map((n) => `<Z:${n} xmlns:Z="urn:schemas-microsoft-com:"/>`).join('');
    res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
    res.end(`<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:"><D:response><D:href>${escXml(hrefOf(node.path, node.type === 'dir'))}</D:href><D:propstat><D:prop>${props}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>`);
  }

  async _get(req, res, p) {
    const node = this.index.get(p);
    if (!node) { res.writeHead(404); return res.end(); }
    if (node.type === 'dir') {
      const items = this.index.list(p)
        .map((c) => `<li><a href="${escXml(hrefOf(c.path, c.type === 'dir'))}">${escXml(baseOf(c.path))}${c.type === 'dir' ? '/' : ''}</a></li>`)
        .join('');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(req.method === 'HEAD' ? '' : `<!doctype html><meta charset="utf-8"><h3>${escXml(node.path)}</h3><ul>${items}</ul>`);
    }
    if ((node.parts || []).some((x) => x.cx) && !this.storage.masterKey) {
      this.log(`WebDAV GET blocked (Vault locked): ${p}`);
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Encrypted file: unlock the Encryption Vault first.');
    }
    const size = node.size || 0;
    let start = 0;
    let end = size - 1;
    let status = 200;
    const range = req.headers.range;
    if (range && size > 0) {
      const m = /bytes=(\d*)-(\d*)/.exec(range);
      if (m) {
        if (m[1] === '') start = Math.max(size - Number(m[2]), 0);
        else { start = Number(m[1]); if (m[2] !== '') end = Math.min(Number(m[2]), size - 1); }
        if (start >= size || start > end) { res.writeHead(416, { 'Content-Range': `bytes */${size}` }); return res.end(); }
        status = 206;
      }
    }
    const etag = (node.parts || []).map((x) => x.msgId).join('-') || 'empty';
    const headers = {
      'Content-Type': getMime(node.path, node.mime),
      'Content-Length': size === 0 ? 0 : end - start + 1,
      'Accept-Ranges': 'bytes',
      'Last-Modified': new Date(node.mtime || Date.now()).toUTCString(),
      ETag: `"${etag}-${size}"`,
    };
    if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    res.writeHead(status, headers);
    try { req.socket?.setNoDelay?.(true); } catch {}
    if (req.method === 'HEAD' || size === 0) return res.end();

    let aborted = false;
    res.on('close', () => { aborted = true; });
    for await (const buf of this.storage.readFileRange(node, start, end)) {
      if (aborted) break;
      if (!res.write(buf)) {
        await new Promise((r) => {
          const ok = () => { res.off('drain', ok); res.off('close', ok); r(); };
          res.on('drain', ok);
          res.on('close', ok);
        });
      }
    }
    if (!aborted) res.end();
  }

  async _put(req, res, p) {
    if (p === '/') { res.writeHead(405); return res.end(); }
    this.index.mkdirp(parentOf(p));
    const existing = this.index.get(p);
    if (existing && existing.type === 'dir') { await this._readBody(req); res.writeHead(405); return res.end(); }

    const encrypt = shouldEncryptPath(p, this.auth.config);
    if (encrypt && !this.storage.masterKey) {
      await this._readBody(req);
      res.writeHead(403);
      return res.end('Encryption vault is locked.');
    }
    const cl = req.headers['content-length'];
    const total = cl !== undefined && /^\d+$/.test(cl) ? Number(cl) : null;
    if (total === 0) {
      await this._readBody(req);
      const old = this.index.putFile(p, { size: 0, parts: [], encrypted: encrypt });
      this._deleteOrphansSoon(old);
      this.onIndexChanged();
      res.writeHead(existing ? 204 : 201);
      return res.end();
    }
    if (!this.storage.authorized || !this.storage.peer) {
      await this._readBody(req);
      res.writeHead(503);
      return res.end('Telegram account is not linked yet.');
    }

    const name = baseOf(p);
    const nParts = total !== null ? Math.max(1, Math.ceil(total / PART_SIZE)) : null;

    const parts = [];
    let envio = null;
    let inPart = 0;
    let aborted = false;
    req.on('aborted', () => { aborted = true; });

    const openPart = () => {
      const idx = parts.length;
      const tam = total !== null ? Math.min(PART_SIZE, total - idx * PART_SIZE) : null;
      const multi = nParts !== null ? nParts > 1 : idx > 0;
      const nomeTg = makeTelegramFileName(name, encrypt, idx, multi);
      envio = this.storage.createUploadStream({ nome: nomeTg, tamanho: tam, encrypt });
      inPart = 0;
    };

    const closePart = async () => {
      if (!envio) return;
      const idx = parts.length;
      const cap = encrypt ? '🔒 TeleCloud (encrypted)' : `📁 ${p}`;
      const r = await envio.finish(cap);
      const pt = { msgId: r.msgId, size: r.size };
      if (r.cx) pt.cx = r.cx;
      parts.push(pt);
      envio = null;
      inPart = 0;
    };

    try {
      for await (let chunk of req) {
        while (chunk.length) {
          if (!envio) openPart();
          const take = Math.min(chunk.length, PART_SIZE - inPart);
          await envio.write(chunk.subarray(0, take));
          inPart += take;
          chunk = chunk.subarray(take);
          if (inPart >= PART_SIZE) await closePart();
        }
      }
      if (aborted || req.aborted) throw new Error('Upload cancelled');
      if (envio && inPart > 0) await closePart();
      const received = parts.reduce((a, x) => a + x.size, 0);
      if (total !== null && received !== total) throw new Error(`Incomplete upload (${received}/${total})`);

      const old = this.index.putFile(p, { size: received, parts, encrypted: encrypt });
      this._deleteOrphansSoon(old);
      this.onIndexChanged();
      res.writeHead(existing ? 204 : 201);
      res.end();
    } catch (e) {
      if (envio) envio.cancel();
      if (parts.length) this.storage.deleteMessages(parts.map((x) => x.msgId)).catch(() => {});
      throw e;
    }
  }

  _deleteOrphansSoon(parts) {
    if (!parts || !parts.length) return;
    const t = setTimeout(async () => {
      try {
        const used = this.index.usedTags();
        const ids = parts.filter((x) => !used.has(`tdc:${x.msgId}`)).map((x) => x.msgId);
        if (ids.length) await this.storage.deleteMessages(ids);
      } catch {}
    }, 60 * 1000);
    if (t.unref) t.unref();
  }

  async _delete(req, res, p) {
    await this._readBody(req);
    const removed = this.index.remove(p);
    this._deleteOrphansSoon(removed);
    this.onIndexChanged();
    res.writeHead(204);
    res.end();
  }

  async _mkcol(req, res, p) {
    await this._readBody(req);
    if (this.index.get(p)) { res.writeHead(405); return res.end(); }
    const parent = this.index.get(parentOf(p));
    if (!parent) { res.writeHead(409); return res.end(); }
    this.index.mkdir(p);
    this.onIndexChanged();
    res.writeHead(201);
    res.end();
  }

  async _moveCopy(req, res, p) {
    await this._readBody(req);
    const destHeader = req.headers.destination;
    if (!destHeader) { res.writeHead(400); return res.end('Missing Destination'); }
    let dest;
    try {
      dest = this._stripMount(new URL(destHeader, 'http://localhost').pathname);
    } catch {
      res.writeHead(400);
      return res.end();
    }
    const overwrite = (req.headers.overwrite || 'T').toUpperCase() !== 'F';
    const existed = Boolean(this.index.get(dest));
    const removed = req.method === 'MOVE'
      ? this.index.move(p, dest, overwrite)
      : this.index.copy(p, dest, overwrite);
    this._deleteOrphansSoon(removed);
    this.onIndexChanged();
    res.writeHead(existed ? 204 : 201);
    res.end();
  }

  async _lock(req, res, p) {
    await this._readBody(req);
    const token = 'opaquelocktoken:' + crypto.randomUUID();
    if (!this.index.get(p)) {
      const parent = this.index.get(parentOf(p));
      if (parent && parent.type === 'dir') {
        this.index.putFile(p, { size: 0, parts: [] });
        this.onIndexChanged();
      }
    }
    res.writeHead(200, {
      'Content-Type': 'application/xml; charset=utf-8',
      'Lock-Token': `<${token}>`,
    });
    res.end(`<?xml version="1.0" encoding="utf-8"?><D:prop xmlns:D="DAV:"><D:lockdiscovery><D:activelock><D:locktype><D:write/></D:locktype><D:lockscope><D:exclusive/></D:lockscope><D:depth>0</D:depth><D:timeout>Second-3600</D:timeout><D:locktoken><D:href>${token}</D:href></D:locktoken></D:activelock></D:lockdiscovery></D:prop>`);
  }
}

module.exports = { WebDavHandler, MOUNT_PREFIX };
