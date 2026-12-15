'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const mammoth = require('mammoth');
const XLSX = require('xlsx');
const { keyOf, norm } = require('./index-store');

const MAX_EXTRACT_BYTES = 12 * 1024 * 1024;
const MAX_STORED_CHARS = 64 * 1000;

const TEXT_EXTS = new Set([
  '.txt', '.md', '.csv', '.log', '.json', '.xml', '.html', '.htm',
  '.js', '.ts', '.jsx', '.tsx', '.py', '.sh', '.ini', '.yaml', '.yml',
  '.sql', '.java', '.kt', '.c', '.cpp', '.h', '.css',
]);

function isSearchableDoc(filePath) {
  const ext = path.extname(filePath || '').toLowerCase();
  return TEXT_EXTS.has(ext) || ext === '.pdf' || ext === '.docx' || ext === '.xlsx' || ext === '.xls';
}

function normalizeText(s) {
  return String(s || '')
    .replace(/\u0000/g, ' ')
    .replace(/\r/g, '\n')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, MAX_STORED_CHARS);
}

function decodePdfLiteral(raw) {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '\\' && i + 1 < raw.length) {
      const n = raw[++i];
      if (n === 'n') out += '\n';
      else if (n === 'r') out += '\r';
      else if (n === 't') out += '\t';
      else if (n === 'b' || n === 'f') out += ' ';
      else if (n >= '0' && n <= '7') {
        const oct = raw.slice(i, i + 3).match(/^[0-7]{1,3}/)[0];
        i += oct.length - 1;
        out += String.fromCharCode(parseInt(oct, 8));
      } else {
        out += n;
      }
    } else {
      out += ch;
    }
  }
  return out;
}

function extractTextFromPdfStream(streamStr) {
  const chunks = [];
  // Match Tj / TJ / ' text operators with literal PDF strings (...) or UTF-16BE <FEFF...>
  let i = 0;
  const len = streamStr.length;
  while (i < len) {
    const c = streamStr[i];
    if (c === '(') {
      let depth = 1;
      let j = i + 1;
      while (j < len && depth > 0) {
        if (streamStr[j] === '\\') { j += 2; continue; }
        if (streamStr[j] === '(') depth++;
        else if (streamStr[j] === ')') depth--;
        j++;
      }
      const lit = decodePdfLiteral(streamStr.slice(i + 1, Math.max(i + 1, j - 1)));
      if (/[a-zA-Z0-9\u0900-\u097F]/.test(lit)) chunks.push(lit);
      i = j;
      continue;
    }
    if (c === '<' && streamStr.slice(i, i + 5).toUpperCase() === '<FEFF') {
      const endHex = streamStr.indexOf('>', i + 5);
      if (endHex > i + 5 && endHex - i < 8192) {
        const hex = streamStr.slice(i + 5, endHex).replace(/\s+/g, '');
        let txt = '';
        for (let k = 0; k + 3 < hex.length; k += 4) {
          txt += String.fromCharCode(parseInt(hex.slice(k, k + 4), 16));
        }
        if (txt.trim()) chunks.push(txt);
        i = endHex + 1;
        continue;
      }
    }
    i++;
  }
  return chunks.join(' ');
}

function extractPdfText(buf) {
  const rawLatin = buf.toString('latin1');
  const collected = [];
  let pos = 0;

  while (pos < rawLatin.length) {
    const sIdx = rawLatin.indexOf('stream', pos);
    if (sIdx < 0) break;
    let dataStart = sIdx + 6;
    if (rawLatin[dataStart] === '\r' && rawLatin[dataStart + 1] === '\n') dataStart += 2;
    else if (rawLatin[dataStart] === '\n' || rawLatin[dataStart] === '\r') dataStart += 1;

    const eIdx = rawLatin.indexOf('endstream', dataStart);
    if (eIdx < 0) break;

    const slice = buf.subarray(dataStart, eIdx);
    const dictWindow = rawLatin.slice(Math.max(0, sIdx - 320), sIdx);
    let content = '';
    if (/\/FlateDecode/i.test(dictWindow)) {
      try {
        content = zlib.inflateSync(slice).toString('latin1');
      } catch {
        try { content = zlib.inflateRawSync(slice).toString('latin1'); } catch {}
      }
    } else if (!/\/DCTDecode|\/JPXDecode|\/CCITTFaxDecode/i.test(dictWindow)) {
      content = slice.toString('latin1');
    }

    if (content && (content.includes('Tj') || content.includes('TJ') || content.includes('BT'))) {
      const text = extractTextFromPdfStream(content);
      if (text.trim()) collected.push(text);
    }
    pos = eIdx + 9;
    if (collected.join('\n').length >= MAX_STORED_CHARS) break;
  }

  let out = normalizeText(collected.join('\n'));
  if (!out) {
    // Fallback for uncompressed simple PDF text segments
    const direct = extractTextFromPdfStream(rawLatin);
    out = normalizeText(direct);
  }
  return out;
}

async function extractTextFromBuffer(filePath, buf) {
  const ext = path.extname(filePath || '').toLowerCase();
  if (!buf || !buf.length) return '';

  if (TEXT_EXTS.has(ext)) {
    let s = buf.toString('utf8');
    if (ext === '.html' || ext === '.htm') {
      s = s.replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<[^>]+>/g, ' ');
    }
    return normalizeText(s);
  }
  if (ext === '.docx') {
    const res = await mammoth.extractRawText({ buffer: buf });
    return normalizeText(res.value || '');
  }
  if (ext === '.xlsx' || ext === '.xls') {
    const wb = XLSX.read(buf, { type: 'buffer' });
    const parts = [];
    for (const name of wb.SheetNames || []) {
      const csv = XLSX.utils.sheet_to_csv(wb.Sheets[name] || {});
      if (csv && csv.trim()) parts.push(`[${name}]\n${csv}`);
      if (parts.join('\n').length >= MAX_STORED_CHARS) break;
    }
    return normalizeText(parts.join('\n'));
  }
  if (ext === '.pdf') {
    return extractPdfText(buf);
  }
  return '';
}

function sealSecretText(plain, masterKey) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', masterKey, iv);
  const enc = Buffer.concat([cipher.update(Buffer.from(plain, 'utf8')), cipher.final()]);
  return {
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    cipher: enc.toString('base64'),
  };
}

function openSecretText(rec, masterKey) {
  if (!masterKey || !rec?.iv || !rec?.tag || !rec?.cipher) return '';
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', masterKey, Buffer.from(rec.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(rec.tag, 'base64'));
    const dec = Buffer.concat([decipher.update(Buffer.from(rec.cipher, 'base64')), decipher.final()]);
    return dec.toString('utf8');
  } catch {
    return '';
  }
}

class ContentSearchStore {
  constructor({ dataDir, index, storage, peopleAi, log }) {
    this.dataDir = dataDir;
    this.file = path.join(dataDir, 'search-index.json');
    this.index = index;
    this.storage = storage;
    this.peopleAi = peopleAi || null;
    this.log = log || (() => {});
    this.docs = {}; // keyOf(path) -> { path, mtime, size, source, encrypted, text?, iv?, tag?, cipher?, indexedAt }
    this.indexState = {
      running: false,
      done: 0,
      total: 0,
      currentPath: '',
      lastError: '',
      finishedAt: 0,
    };
    this._saveTimer = null;
    this._load();
  }

  _load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (raw && raw.docs && typeof raw.docs === 'object') {
        this.docs = raw.docs;
      }
    } catch {}
  }

  _scheduleSave() {
    clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => this.saveNow(), 1200);
    if (this._saveTimer.unref) this._saveTimer.unref();
  }

  saveNow() {
    clearTimeout(this._saveTimer);
    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ docs: this.docs }), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  setText(filePath, { text = '', source = 'doc', encrypted = false, size = 0, mtime = 0 } = {}) {
    const p = norm(filePath);
    const k = keyOf(p);
    const clean = normalizeText(text);
    if (!clean) {
      delete this.docs[k];
      this._scheduleSave();
      return;
    }
    const baseRec = {
      path: p,
      size: Number(size || 0),
      mtime: Number(mtime || 0),
      source,
      encrypted: Boolean(encrypted),
      indexedAt: Date.now(),
    };
    if (encrypted) {
      if (!this.storage.masterKey) return; // never store plaintext of encrypted file if Vault locked
      Object.assign(baseRec, sealSecretText(clean, this.storage.masterKey));
    } else {
      baseRec.text = clean;
    }
    this.docs[k] = baseRec;
    this._scheduleSave();
  }

  appendAiMediaText(filePath, node, { ocrText = '', tags = [] } = {}) {
    const combined = [ocrText, Array.isArray(tags) ? tags.join(' ') : ''].filter(Boolean).join('\n').trim();
    if (!combined || !node) return;
    this.setText(filePath, {
      text: combined,
      source: ocrText ? 'ocr' : 'ai',
      encrypted: Boolean(node.encrypted || (node.parts || []).some((pt) => pt.cx)),
      size: node.size || 0,
      mtime: node.mtime || 0,
    });
  }

  onFileDeleted(filePath) {
    const k = keyOf(filePath);
    let changed = false;
    const prefix = k === '/' ? '/' : `${k}/`;
    for (const existingKey of Object.keys(this.docs)) {
      if (existingKey === k || existingKey.startsWith(prefix)) {
        delete this.docs[existingKey];
        changed = true;
      }
    }
    if (changed) this._scheduleSave();
  }

  onFileMoved(fromPath, toPath) {
    const oldK = keyOf(fromPath);
    const newP = norm(toPath);
    const newK = keyOf(newP);
    if (this.docs[oldK]) {
      const rec = this.docs[oldK];
      delete this.docs[oldK];
      rec.path = newP;
      this.docs[newK] = rec;
      this._scheduleSave();
    }
  }

  async indexFile(filePath, { force = false } = {}) {
    const p = norm(filePath);
    const node = this.index.get(p);
    if (!node || node.type !== 'file' || !isSearchableDoc(p)) return false;
    if ((node.size || 0) <= 0 || node.size > MAX_EXTRACT_BYTES) return false;
    const isEnc = Boolean(node.encrypted || (node.parts || []).some((pt) => pt.cx));
    if (isEnc && !this.storage.masterKey) return false;

    const k = keyOf(p);
    const prev = this.docs[k];
    if (!force && prev && prev.size === node.size && prev.mtime === node.mtime) return true;

    const buf = await this.storage.readFileBuffer(node, MAX_EXTRACT_BYTES);
    const txt = await extractTextFromBuffer(p, buf);
    this.setText(p, {
      text: txt,
      source: 'doc',
      encrypted: isEnc,
      size: node.size,
      mtime: node.mtime,
    });
    return true;
  }

  enqueueFile(filePath) {
    if (!isSearchableDoc(filePath)) return;
    setTimeout(() => {
      this.indexFile(filePath).catch(() => {});
    }, 600).unref?.();
  }

  getStatus() {
    return {
      indexedCount: Object.keys(this.docs).length,
      state: { ...this.indexState },
    };
  }

  startBatchIndex({ force = false } = {}) {
    if (this.indexState.running) return this.getStatus();
    const targets = [];
    for (const node of this.index.nodes.values()) {
      if (node.type !== 'file' || !isSearchableDoc(node.path)) continue;
      if ((node.size || 0) <= 0 || node.size > MAX_EXTRACT_BYTES) continue;
      const isEnc = Boolean(node.encrypted || (node.parts || []).some((pt) => pt.cx));
      if (isEnc && !this.storage.masterKey) continue;
      const prev = this.docs[keyOf(node.path)];
      if (!force && prev && prev.size === node.size && prev.mtime === node.mtime) continue;
      targets.push(node);
    }

    this.indexState = {
      running: true,
      done: 0,
      total: targets.length,
      currentPath: '',
      lastError: '',
      finishedAt: 0,
    };

    (async () => {
      for (const node of targets) {
        this.indexState.currentPath = node.path;
        try {
          await this.indexFile(node.path, { force });
        } catch (e) {
          this.indexState.lastError = `${path.basename(node.path)}: ${e.message}`;
          this.log('Search index skip:', node.path, e.message);
        }
        this.indexState.done++;
        await new Promise((r) => setTimeout(r, 120));
      }
      this.indexState.running = false;
      this.indexState.currentPath = '';
      this.indexState.finishedAt = Date.now();
      this.saveNow();
    })().catch((e) => {
      this.indexState.running = false;
      this.indexState.lastError = e.message;
    });

    return this.getStatus();
  }

  searchContent(query, rootPath = '/') {
    const q = String(query || '').trim().toLowerCase();
    if (!q) return [];
    const terms = q.split(/\s+/).filter(Boolean);
    const rootK = keyOf(rootPath);
    const prefix = rootK === '/' ? '/' : `${rootK}/`;
    const matches = [];

    for (const [k, rec] of Object.entries(this.docs)) {
      if (rootK !== '/' && k !== rootK && !k.startsWith(prefix)) continue;
      const node = this.index.get(rec.path);
      if (!node || node.type !== 'file') continue;

      let plain = '';
      if (rec.encrypted) {
        if (!this.storage.masterKey) continue;
        plain = openSecretText(rec, this.storage.masterKey);
      } else {
        plain = rec.text || '';
      }
      if (!plain) continue;

      const lower = plain.toLowerCase();
      let ok = true;
      let firstPos = -1;
      for (const t of terms) {
        const idx = lower.indexOf(t);
        if (idx < 0) { ok = false; break; }
        if (firstPos < 0 || idx < firstPos) firstPos = idx;
      }
      if (!ok) continue;

      const start = Math.max(0, firstPos - 45);
      const end = Math.min(plain.length, firstPos + 115);
      const snippet = (start > 0 ? '...' : '') + plain.slice(start, end).replace(/\s+/g, ' ').trim() + (end < plain.length ? '...' : '');
      matches.push({
        node,
        matchType: rec.source || 'doc',
        matchSnippet: snippet,
      });
    }
    return matches;
  }
}

module.exports = { ContentSearchStore, isSearchableDoc, extractTextFromBuffer };
