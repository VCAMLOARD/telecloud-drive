'use strict';
const fs = require('fs');
const path = require('path');

function norm(p) {
  p = String(p || '/').replace(/\\/g, '/');
  const parts = [];
  for (const seg of p.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') parts.pop();
    else parts.push(seg);
  }
  return '/' + parts.join('/');
}

const keyOf = (p) => norm(p).toLowerCase();
const parentOf = (p) => {
  const n = norm(p);
  const i = n.lastIndexOf('/');
  return i <= 0 ? '/' : n.slice(0, i);
};
const baseOf = (p) => {
  const n = norm(p);
  return n.slice(n.lastIndexOf('/') + 1);
};
const tagParte = (pt) => (
  pt.chat
    ? (pt.chat.type === 'self' ? 'self' : (pt.chat.type === 'channel' ? 'c' : pt.chat.type === 'chat' ? 'g' : 'u') + pt.chat.id) + ':' + pt.msgId
    : 'tdc:' + pt.msgId
);

class IndexStore {
  constructor(file) {
    this.file = file;
    this.nodes = new Map();
    this.children = new Map();
    this.rev = 0;
    this.onChange = null;
    this._saveTimer = null;
    this._reset();
  }

  _reset() {
    this.nodes.clear();
    this.children.clear();
    this.meta = {};
    const now = Date.now();
    this.nodes.set('/', { path: '/', type: 'dir', mtime: now, ctime: now });
    this.children.set('/', new Set());
  }

  load() {
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.fromJSON(data);
      return true;
    } catch {
      return false;
    }
  }

  fromJSON(data) {
    this._reset();
    this.rev = data.rev || 0;
    this.meta = data.meta && typeof data.meta === 'object' ? data.meta : {};
    const list = (data.nodes || []).slice().sort((a, b) => a.path.length - b.path.length);
    for (const n of list) {
      if (n.path === '/') continue;
      this._insert(n);
    }
  }

  toJSON() {
    return {
      app: 'xerife-teledisco',
      version: 1,
      rev: this.rev,
      savedAt: Date.now(),
      nodes: [...this.nodes.values()],
      meta: this.meta,
    };
  }

  _tomb(k, at) {
    if (!this.meta.tombstones) this.meta.tombstones = {};
    this.meta.tombstones[k] = at;
  }

  _clearTomb(k) {
    if (!this.meta.tombstones) return;
    delete this.meta.tombstones[k];
    if (!Object.keys(this.meta.tombstones).length) delete this.meta.tombstones;
  }

  _insert(node) {
    const k = keyOf(node.path);
    const pk = keyOf(parentOf(node.path));
    if (!this.nodes.has(pk)) this.mkdirp(parentOf(node.path), true);
    this.nodes.set(k, node);
    this.children.get(pk).add(k);
    if (node.type === 'dir' && !this.children.has(k)) this.children.set(k, new Set());
  }

  changed() {
    this.rev++;
    clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => this.saveNow(), 500);
    if (this.onChange) this.onChange();
  }

  saveNow() {
    clearTimeout(this._saveTimer);
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.toJSON()), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  get(p) {
    return this.nodes.get(keyOf(p)) || null;
  }

  list(p) {
    const set = this.children.get(keyOf(p));
    if (!set) return [];
    return [...set]
      .map((k) => this.nodes.get(k))
      .filter(Boolean)
      .sort((a, b) => {
        if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
        return baseOf(a.path).localeCompare(baseOf(b.path));
      });
  }

  ensureEncryptedFolder() {
    if (!this.get('/Encrypted')) {
      this.mkdirp('/Encrypted', false);
    }
  }

  mkdirp(p, silent) {
    const n = norm(p);
    if (n === '/') return this.nodes.get('/');
    const existing = this.get(n);
    if (existing) {
      if (existing.type !== 'dir') {
        throw Object.assign(new Error('A file with that name already exists'), { code: 'ENOTDIR' });
      }
      return existing;
    }
    this.mkdirp(parentOf(n), true);
    const now = Date.now();
    const node = { path: n, type: 'dir', mtime: now, ctime: now };
    this._insert(node);
    this._clearTomb(keyOf(n));
    if (!silent) this.changed();
    else this.rev++;
    return node;
  }

  mkdir(p) {
    const n = norm(p);
    if (this.get(n)) throw Object.assign(new Error('Already exists'), { code: 'EEXIST' });
    const parent = this.get(parentOf(n));
    if (!parent || parent.type !== 'dir') {
      throw Object.assign(new Error('Parent folder does not exist'), { code: 'ENOENT' });
    }
    const node = this.mkdirp(n, true);
    this.changed();
    return node;
  }

  putFile(p, { size, parts, mtime, mime, encrypted }) {
    const n = norm(p);
    const parent = this.get(parentOf(n));
    if (!parent || parent.type !== 'dir') {
      throw Object.assign(new Error('Parent folder does not exist'), { code: 'ENOENT' });
    }
    const old = this.get(n);
    if (old && old.type === 'dir') {
      throw Object.assign(new Error('Target path is a folder'), { code: 'EISDIR' });
    }
    const now = Date.now();
    const node = {
      path: old ? old.path : n,
      type: 'file',
      size: Number(size || 0),
      parts: parts || [],
      mime: mime || undefined,
      encrypted: Boolean(encrypted || (parts || []).some((pt) => pt.cx)),
      mtime: mtime || now,
      ctime: old ? old.ctime : now,
    };
    if (old) this.nodes.set(keyOf(n), node);
    else this._insert(node);
    this._clearTomb(keyOf(n));
    this.changed();
    return old ? old.parts || [] : [];
  }

  remove(p) {
    const k = keyOf(p);
    if (k === '/') throw Object.assign(new Error('Cannot delete the root'), { code: 'EPERM' });
    const node = this.nodes.get(k);
    if (!node) throw Object.assign(new Error('Not found'), { code: 'ENOENT' });
    const removed = [];
    const now = Date.now();
    const walk = (key) => {
      const nd = this.nodes.get(key);
      if (!nd) return;
      if (nd.type === 'dir') {
        for (const c of [...(this.children.get(key) || [])]) walk(c);
      } else {
        removed.push(...(nd.parts || []));
      }
      this.nodes.delete(key);
      this.children.delete(key);
      this._tomb(key, now);
    };
    walk(k);
    this.children.get(keyOf(parentOf(node.path)))?.delete(k);
    this.changed();
    return removed;
  }

  move(from, to, overwrite = true) {
    const src = this.get(from);
    if (!src) throw Object.assign(new Error('Source does not exist'), { code: 'ENOENT' });
    const dst = norm(to);
    if (keyOf(dst) === keyOf(from) && src.path === dst) return [];
    if ((keyOf(dst) + '/').startsWith(keyOf(from) + '/') && keyOf(dst) !== keyOf(from)) {
      throw Object.assign(new Error('Cannot move a folder into itself'), { code: 'EINVAL' });
    }
    const parent = this.get(parentOf(dst));
    if (!parent || parent.type !== 'dir') {
      throw Object.assign(new Error('Destination folder does not exist'), { code: 'ENOENT' });
    }
    let removed = [];
    const existing = this.get(dst);
    if (existing && keyOf(dst) !== keyOf(from)) {
      if (!overwrite) throw Object.assign(new Error('Destination already exists'), { code: 'EEXIST' });
      removed = this.remove(dst);
    }
    const items = [];
    const walk = (key) => {
      const nd = this.nodes.get(key);
      if (!nd) return;
      items.push(nd);
      if (nd.type === 'dir') {
        for (const c of this.children.get(key) || []) walk(c);
      }
    };
    const srcKey = keyOf(from);
    walk(srcKey);
    const srcPath = src.path;
    const now = Date.now();
    for (const nd of items) {
      const k = keyOf(nd.path);
      this.nodes.delete(k);
      this.children.delete(k);
      this._tomb(k, now);
    }
    this.children.get(keyOf(parentOf(srcPath)))?.delete(srcKey);
    for (const nd of items) {
      nd.path = dst + nd.path.slice(srcPath.length);
      this._insert(nd);
      this._clearTomb(keyOf(nd.path));
    }
    this.changed();
    return removed;
  }

  copy(from, to, overwrite = true) {
    const src = this.get(from);
    if (!src) throw Object.assign(new Error('Source does not exist'), { code: 'ENOENT' });
    const dst = norm(to);
    let removed = [];
    if (this.get(dst)) {
      if (!overwrite) throw Object.assign(new Error('Destination already exists'), { code: 'EEXIST' });
      removed = this.remove(dst);
    }
    const srcPath = src.path;
    const items = [];
    const walk = (key) => {
      const nd = this.nodes.get(key);
      if (!nd) return;
      items.push(nd);
      if (nd.type === 'dir') {
        for (const c of this.children.get(key) || []) walk(c);
      }
    };
    walk(keyOf(from));
    for (const nd of items) {
      const copy = JSON.parse(JSON.stringify(nd));
      copy.path = dst + nd.path.slice(srcPath.length);
      this._insert(copy);
      this._clearTomb(keyOf(copy.path));
    }
    this.changed();
    return removed;
  }

  walkFiles(rootPath = '/') {
    const start = this.get(rootPath);
    if (!start) return [];
    if (start.type === 'file') return [start];
    const out = [];
    const visit = (dirPath) => {
      for (const child of this.list(dirPath)) {
        if (child.type === 'dir') visit(child.path);
        else out.push(child);
      }
    };
    visit(start.path);
    return out;
  }

  search(query, rootPath = '/') {
    const q = String(query || '').trim().toLowerCase();
    if (!q) return [];
    const prefix = keyOf(rootPath) === '/' ? '/' : keyOf(rootPath) + '/';
    const matches = [];
    for (const node of this.nodes.values()) {
      if (node.path === '/') continue;
      const k = keyOf(node.path);
      if (prefix !== '/' && k !== keyOf(rootPath) && !k.startsWith(prefix)) continue;
      if (baseOf(node.path).toLowerCase().includes(q)) matches.push(node);
      if (matches.length >= 200) break;
    }
    return matches;
  }

  usedTags() {
    const s = new Set();
    for (const n of this.nodes.values()) {
      if (n.type === 'file') {
        for (const pt of n.parts || []) s.add(tagParte(pt));
      }
    }
    return s;
  }

  stats() {
    let files = 0;
    let dirs = 0;
    let bytes = 0;
    for (const n of this.nodes.values()) {
      if (n.type === 'file') {
        files++;
        bytes += n.size || 0;
      } else {
        dirs++;
      }
    }
    return { files, dirs: Math.max(0, dirs - 1), bytes };
  }
}

module.exports = { IndexStore, norm, keyOf, parentOf, baseOf, tagParte };
