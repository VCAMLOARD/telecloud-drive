'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { keyOf, norm } = require('./index-store');
const { detectImageMime } = require('./thumbs');

const DEFAULT_GEMINI_MODEL = 'gemini-4-hydrogen';
const MEDIA_EXTS = new Set([
  '.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp', '.heic', '.avif',
  '.mp4', '.m4v', '.mkv', '.webm', '.mov', '.avi', '.3gp',
]);

function isAiMediaFile(filePath) {
  return MEDIA_EXTS.has(path.extname(filePath || '').toLowerCase());
}

function maskKey(k) {
  const s = String(k || '').trim();
  if (!s) return '';
  if (s.length <= 10) return '****';
  return `${s.slice(0, 6)}...${s.slice(-4)}`;
}

class PeopleAiStore {
  constructor({ dataDir, index, storage, thumbs, onMediaAnalyzed = null, log }) {
    this.dataDir = dataDir;
    this.file = path.join(dataDir, 'people.json');
    this.avatarsDir = path.join(dataDir, 'people-avatars');
    this.index = index;
    this.storage = storage;
    this.thumbs = thumbs;
    this.onMediaAnalyzed = onMediaAnalyzed;
    this.log = log || (() => {});
    this.data = {
      geminiApiKey: '',
      model: DEFAULT_GEMINI_MODEL,
      nextPersonNum: 1,
      people: {}, // id -> { id, name, unnamed, description, samplePath, sampleBox, avatarFile, createdAt, updatedAt }
      media: {}, // keyOf(path) -> { path, scannedAt, model, detections: [{ personId, box, note }] }
    };
    this.scanState = {
      running: false,
      done: 0,
      total: 0,
      currentPath: '',
      lastError: '',
      finishedAt: 0,
    };
    this._load();
  }

  _load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (raw && typeof raw === 'object') {
        this.data.geminiApiKey = String(raw.geminiApiKey || '');
        let loadedModel = String(raw.model || DEFAULT_GEMINI_MODEL);
        if (loadedModel === 'gemini-3.8-flash' || loadedModel === 'gemini-3-flash-preview') {
          loadedModel = DEFAULT_GEMINI_MODEL;
        }
        this.data.model = loadedModel;
        this.data.nextPersonNum = Number(raw.nextPersonNum || 1);
        this.data.people = raw.people && typeof raw.people === 'object' ? raw.people : {};
        this.data.media = raw.media && typeof raw.media === 'object' ? raw.media : {};
      }
    } catch {}
  }

  _save() {
    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  getStatus() {
    return {
      hasKey: Boolean(this.data.geminiApiKey),
      keyMasked: maskKey(this.data.geminiApiKey),
      model: this.data.model || DEFAULT_GEMINI_MODEL,
      personCount: Object.keys(this.data.people).length,
      taggedFilesCount: Object.values(this.data.media).filter((m) => m.detections && m.detections.length > 0).length,
      scannedFilesCount: Object.keys(this.data.media).length,
      scanProgress: { ...this.scanState },
    };
  }

  setConfig({ apiKey, model }) {
    if (typeof apiKey === 'string') {
      const clean = apiKey.trim();
      if (clean) this.data.geminiApiKey = clean;
      else if (apiKey === '') this.data.geminiApiKey = '';
    }
    if (typeof model === 'string' && model.trim()) {
      this.data.model = model.trim();
    }
    this._save();
    return this.getStatus();
  }

  listPeople({ origin = '', username = '', signToken = null } = {}) {
    const fileMap = new Map();
    for (const p of Object.values(this.data.people)) {
      fileMap.set(p.id, []);
    }
    for (const entry of Object.values(this.data.media)) {
      const node = this.index.get(entry.path);
      if (!node || node.type !== 'file') continue;
      const seenInFile = new Set();
      for (const det of entry.detections || []) {
        if (!det.personId || !fileMap.has(det.personId) || seenInFile.has(det.personId)) continue;
        seenInFile.add(det.personId);
        fileMap.get(det.personId).push(entry.path);
      }
    }

    const list = [];
    for (const p of Object.values(this.data.people)) {
      const files = fileMap.get(p.id) || [];
      if (!files.length && p.unnamed) continue;
      let avatarUrl = `/api/ai/people/${encodeURIComponent(p.id)}/avatar`;
      if (origin && signToken) {
        const st = signToken(`ai-avatar:${p.id}`);
        avatarUrl = `${origin}/api/ai/people/${encodeURIComponent(p.id)}/avatar?st=${encodeURIComponent(st)}&u=${encodeURIComponent(username)}`;
      }
      list.push({
        id: p.id,
        name: p.name,
        unnamed: Boolean(p.unnamed),
        description: p.description || '',
        count: files.length,
        files,
        samplePath: p.samplePath || files[0] || '',
        sampleBox: p.sampleBox || null,
        avatarUrl,
      });
    }
    list.sort((a, b) => {
      if (a.unnamed !== b.unnamed) return a.unnamed ? 1 : -1;
      if (b.count !== a.count) return b.count - a.count;
      return a.name.localeCompare(b.name);
    });
    return list;
  }

  getFilePeople(filePath) {
    const rec = this.data.media[keyOf(filePath)];
    if (!rec || !rec.detections) return [];
    const seen = new Set();
    const out = [];
    for (const det of rec.detections) {
      if (!det.personId || seen.has(det.personId)) continue;
      const p = this.data.people[det.personId];
      if (!p) continue;
      seen.add(det.personId);
      out.push({
        id: p.id,
        name: p.name,
        unnamed: Boolean(p.unnamed),
        box: det.box || null,
        note: det.note || '',
      });
    }
    return out;
  }

  setAvatar(personId, buf) {
    const p = this.data.people[personId];
    if (!p) throw Object.assign(new Error('Person not found'), { status: 404 });
    if (!Buffer.isBuffer(buf) || !buf.length || buf.length > 256 * 1024) {
      throw Object.assign(new Error('Invalid avatar image (max 256 KB)'), { status: 400 });
    }
    fs.mkdirSync(this.avatarsDir, { recursive: true, mode: 0o700 });
    const fileName = `${personId}.jpg`;
    fs.writeFileSync(path.join(this.avatarsDir, fileName), buf, { mode: 0o600 });
    p.avatarFile = fileName;
    p.updatedAt = Date.now();
    this._save();
    return { ok: true };
  }

  getAvatar(personId) {
    const p = this.data.people[personId];
    if (!p) return null;
    if (p.avatarFile) {
      const fp = path.join(this.avatarsDir, path.basename(p.avatarFile));
      if (fs.existsSync(fp)) {
        const buf = fs.readFileSync(fp);
        return { buf, mime: detectImageMime(buf), box: null };
      }
    }
    if (p.samplePath) {
      const node = this.index.get(p.samplePath);
      if (node) {
        const th = this.thumbs.get(p.samplePath, {
          encrypted: Boolean(node.encrypted),
          masterKey: this.storage.masterKey,
        });
        if (th) return { buf: th.buf, mime: th.mime, box: p.sampleBox || null };
      }
    }
    return null;
  }

  renamePerson(personId, newName) {
    const p = this.data.people[personId];
    if (!p) throw Object.assign(new Error('Person not found'), { status: 404 });
    const clean = String(newName || '').trim().slice(0, 60);
    if (!clean) throw Object.assign(new Error('Name cannot be empty'), { status: 400 });
    p.name = clean;
    p.unnamed = false;
    p.updatedAt = Date.now();
    this._save();
    return p;
  }

  mergePeople(sourceId, targetId) {
    if (!sourceId || !targetId || sourceId === targetId) {
      throw Object.assign(new Error('Select two different people to merge'), { status: 400 });
    }
    const src = this.data.people[sourceId];
    const dst = this.data.people[targetId];
    if (!src || !dst) throw Object.assign(new Error('Person not found'), { status: 404 });

    for (const rec of Object.values(this.data.media)) {
      for (const det of rec.detections || []) {
        if (det.personId === sourceId) det.personId = targetId;
      }
    }
    if (!dst.samplePath && src.samplePath) {
      dst.samplePath = src.samplePath;
      dst.sampleBox = src.sampleBox;
    }
    if (!dst.avatarFile && src.avatarFile) {
      dst.avatarFile = src.avatarFile;
    } else if (src.avatarFile) {
      try { fs.unlinkSync(path.join(this.avatarsDir, path.basename(src.avatarFile))); } catch {}
    }
    delete this.data.people[sourceId];
    dst.updatedAt = Date.now();
    this._save();
    return dst;
  }

  tagFile(filePath, { personId = '', newName = '' }) {
    const p = norm(filePath);
    const node = this.index.get(p);
    if (!node || node.type !== 'file') throw Object.assign(new Error('File not found'), { status: 404 });

    let pid = String(personId || '').trim();
    if (!pid) {
      const cleanName = String(newName || '').trim().slice(0, 60);
      if (!cleanName) throw Object.assign(new Error('Provide personId or newName'), { status: 400 });
      const existing = Object.values(this.data.people).find((x) => x.name.toLowerCase() === cleanName.toLowerCase());
      if (existing) {
        pid = existing.id;
      } else {
        pid = `p_${crypto.randomBytes(6).toString('hex')}`;
        this.data.people[pid] = {
          id: pid,
          name: cleanName,
          unnamed: false,
          description: '',
          samplePath: p,
          sampleBox: null,
          avatarFile: '',
          createdAt: Date.now(),
          updatedAt: Date.now(),
        };
      }
    }
    if (!this.data.people[pid]) throw Object.assign(new Error('Person not found'), { status: 404 });

    const k = keyOf(p);
    if (!this.data.media[k]) {
      this.data.media[k] = { path: p, scannedAt: Date.now(), model: 'manual', detections: [] };
    }
    if (!this.data.media[k].detections.some((d) => d.personId === pid)) {
      this.data.media[k].detections.push({ personId: pid, box: null, note: 'manual' });
    }
    if (!this.data.people[pid].samplePath) this.data.people[pid].samplePath = p;
    this._save();
    return this.getFilePeople(p);
  }

  untagFile(filePath, personId) {
    const k = keyOf(filePath);
    const rec = this.data.media[k];
    if (!rec) return [];
    rec.detections = (rec.detections || []).filter((d) => d.personId !== personId);
    this._save();
    return this.getFilePeople(filePath);
  }

  onFileDeleted(filePath) {
    const k = keyOf(filePath);
    if (this.data.media[k]) {
      delete this.data.media[k];
      this._save();
    }
  }

  onFileMoved(fromPath, toPath) {
    const oldK = keyOf(fromPath);
    const newP = norm(toPath);
    const newK = keyOf(newP);
    if (this.data.media[oldK]) {
      const rec = this.data.media[oldK];
      delete this.data.media[oldK];
      rec.path = newP;
      this.data.media[newK] = rec;
    }
    for (const p of Object.values(this.data.people)) {
      if (p.samplePath && keyOf(p.samplePath) === oldK) {
        p.samplePath = newP;
      }
    }
    this._save();
  }

  async _getMediaImageForAi(filePath, node) {
    const th = this.thumbs.get(filePath, {
      encrypted: Boolean(node.encrypted),
      masterKey: this.storage.masterKey,
    });
    if (th) return th;

    const ext = path.extname(filePath).toLowerCase();
    if (['.jpg', '.jpeg', '.png', '.webp'].includes(ext) && node.size > 0 && node.size <= 3 * 1024 * 1024) {
      const buf = await this.storage.readFileBuffer(node, 3 * 1024 * 1024);
      return { buf, mime: detectImageMime(buf) };
    }
    return null;
  }

  async scanFile(filePath) {
    if (!this.data.geminiApiKey) {
      throw Object.assign(new Error('Set your Gemini API Key in Settings / AI People first.'), { status: 400 });
    }
    const p = norm(filePath);
    const node = this.index.get(p);
    if (!node || node.type !== 'file') throw Object.assign(new Error('File not found'), { status: 404 });
    if (node.encrypted && !this.storage.masterKey) {
      throw Object.assign(new Error('Unlock Encryption Vault to scan encrypted media'), { status: 403 });
    }

    const img = await this._getMediaImageForAi(p, node);
    if (!img) {
      throw Object.assign(new Error('Thumbnail not cached yet for this file. Open or generate thumbnails first.'), { status: 400 });
    }

    const knownPeople = Object.values(this.data.people)
      .sort((a, b) => (a.unnamed === b.unnamed ? b.updatedAt - a.updatedAt : a.unnamed ? 1 : -1))
      .slice(0, 20);

    const parts = [];
    const catalogDesc = [];
    let refImgs = 0;
    for (const person of knownPeople) {
      catalogDesc.push(`- id="${person.id}", name="${person.name}", cue="${person.description || ''}"`);
      if (refImgs < 6) {
        const av = this.getAvatar(person.id);
        if (av && av.buf && av.buf.length <= 200 * 1024) {
          parts.push({ text: `Reference image for person id="${person.id}" (${person.name}):` });
          parts.push({ inlineData: { mimeType: av.mime, data: av.buf.toString('base64') } });
          refImgs++;
        }
      }
    }

    const promptText = [
      'Analyze the TARGET image below and detect: (1) all clearly visible human faces/people, (2) any readable printed/handwritten text (OCR), and (3) short scene/object tags.',
      catalogDesc.length
        ? `Known people catalog:\n${catalogDesc.join('\n')}\nMatch a detected person to a known person id ONLY when clearly the same person; otherwise set matchedPersonId to null.`
        : 'No known people yet; set matchedPersonId to null for each detected person.',
      'Return JSON matching: {"people":[{"matchedPersonId":string|null,"labelHint":string,"box":[ymin,xmin,ymax,xmax]}],"ocrText":string,"tags":string[]}',
      'Coordinates must be integers 0..1000 around the face/head. Return empty people array if no person is visible.',
    ].join('\n\n');

    parts.push({ text: `${promptText}\n\nTARGET image (${path.basename(p)}):` });
    parts.push({ inlineData: { mimeType: img.mime, data: img.buf.toString('base64') } });

    const model = this.data.model || DEFAULT_GEMINI_MODEL;
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(this.data.geminiApiKey)}`;

    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts }],
        generationConfig: {
          responseMimeType: 'application/json',
          temperature: 0.1,
        },
      }),
    });
    const raw = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      const msg = raw?.error?.message || `Gemini API HTTP ${resp.status}`;
      throw Object.assign(new Error(msg), { status: resp.status });
    }

    const textOut = raw?.candidates?.[0]?.content?.parts?.map((x) => x.text || '').join('') || '{}';
    let parsed;
    try {
      parsed = JSON.parse(textOut);
    } catch {
      const m = /\{[\s\S]*\}/.exec(textOut);
      parsed = m ? JSON.parse(m[0]) : { people: [] };
    }

    const detectedList = Array.isArray(parsed.people) ? parsed.people : [];
    const detections = [];
    const now = Date.now();

    for (const item of detectedList) {
      let pid = item.matchedPersonId && this.data.people[item.matchedPersonId] ? item.matchedPersonId : null;
      const box = Array.isArray(item.box) && item.box.length === 4 ? item.box.map((n) => Math.max(0, Math.min(1000, Math.round(Number(n) || 0)))) : null;
      const hint = String(item.labelHint || '').trim().slice(0, 80);

      if (!pid) {
        pid = `p_${crypto.randomBytes(6).toString('hex')}`;
        const num = this.data.nextPersonNum++;
        this.data.people[pid] = {
          id: pid,
          name: `Person ${num}`,
          unnamed: true,
          description: hint,
          samplePath: p,
          sampleBox: box,
          avatarFile: '',
          createdAt: now,
          updatedAt: now,
        };
      } else {
        const existing = this.data.people[pid];
        if (!existing.description && hint) existing.description = hint;
        if (!existing.samplePath) {
          existing.samplePath = p;
          existing.sampleBox = box;
        }
        existing.updatedAt = now;
      }
      detections.push({ personId: pid, box, note: hint });
    }

    this.data.media[keyOf(p)] = {
      path: p,
      scannedAt: now,
      model,
      detections,
    };
    this._save();
    if (this.onMediaAnalyzed) {
      const ocrText = String(parsed.ocrText || '').trim();
      const tags = Array.isArray(parsed.tags) ? parsed.tags.map((x) => String(x || '').trim()).filter(Boolean) : [];
      try { this.onMediaAnalyzed(p, node, { ocrText, tags }); } catch {}
    }
    return this.getFilePeople(p);
  }

  startBatchScan({ paths = null, force = false } = {}) {
    if (!this.data.geminiApiKey) {
      throw Object.assign(new Error('Set your Gemini API Key first.'), { status: 400 });
    }
    if (this.scanState.running) {
      return this.getStatus();
    }

    const candidates = [];
    if (Array.isArray(paths) && paths.length) {
      for (const p of paths) {
        const node = this.index.get(p);
        if (node && node.type === 'file' && isAiMediaFile(node.path)) candidates.push(node);
      }
    } else {
      for (const node of this.index.nodes.values()) {
        if (node.type !== 'file' || !isAiMediaFile(node.path)) continue;
        if (node.encrypted && !this.storage.masterKey) continue;
        if (!force && this.data.media[keyOf(node.path)]) continue;
        if (!this.thumbs.has(node.path) && !(node.size <= 3 * 1024 * 1024 && /\.(jpe?g|png|webp)$/i.test(node.path))) continue;
        candidates.push(node);
      }
    }

    this.scanState = {
      running: true,
      done: 0,
      total: candidates.length,
      currentPath: '',
      lastError: '',
      finishedAt: 0,
    };

    (async () => {
      for (const node of candidates) {
        this.scanState.currentPath = node.path;
        try {
          await this.scanFile(node.path);
        } catch (e) {
          this.scanState.lastError = `${path.basename(node.path)}: ${e.message}`;
          this.log('AI scan item skipped:', node.path, e.message);
        }
        this.scanState.done++;
        await new Promise((r) => setTimeout(r, 350));
      }
      this.scanState.running = false;
      this.scanState.currentPath = '';
      this.scanState.finishedAt = Date.now();
    })().catch((e) => {
      this.scanState.running = false;
      this.scanState.lastError = e.message;
    });

    return this.getStatus();
  }
}

module.exports = { PeopleAiStore, DEFAULT_GEMINI_MODEL, isAiMediaFile };
