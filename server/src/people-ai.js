'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const https = require('https');
const { keyOf, norm } = require('./index-store');
const { detectImageMime } = require('./thumbs');
const { isSearchableDoc, extractTextFromBuffer } = require('./content-search');

const DEFAULT_GEMINI_MODEL = 'gemini-4-helium';
const FALLBACK_GEMINI_MODEL = 'gemini-3.5-flash-lite';

function httpsPostJsonIpv4(urlStr, headers, bodyObj, timeoutMs = 45000) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const payload = JSON.stringify(bodyObj);
    const req = https.request({
      hostname: u.hostname,
      port: u.port || 443,
      path: u.pathname + u.search,
      method: 'POST',
      family: 4,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = {};
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode || 500, ok: res.statusCode >= 200 && res.statusCode < 300, json, text });
      });
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy(Object.assign(new Error('Gemini API request timed out'), { status: 504 }));
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}
const AESTHETIC_MOODS = [
  'Warm golden-hour lo-fi acoustic chill beats with soft vinyl texture and nostalgic piano',
  'Dreamy sunlit indie folk guitar & gentle glockenspiel for warm family memories',
  'Uplifting cinematic ambient strings with soft synth warmth and hopeful crescendo',
  'Mellow Indian indie acoustic melody with soft flute & relaxed lo-fi groove',
  'Soft sunset synthwave with warm analog pads and clean chillwave rhythm',
  'Gentle acoustic fingerstyle guitar & cozy rainy evening cafe ambiance',
];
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
      enabled: true,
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
    this._autoQueue = [];
    this._autoRunning = false;
    this._load();
  }

  _load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (raw && typeof raw === 'object') {
        this.data.enabled = raw.enabled !== false;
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
      enabled: this.data.enabled !== false,
      hasKey: Boolean(this.data.geminiApiKey),
      keyMasked: maskKey(this.data.geminiApiKey),
      model: this.data.model || DEFAULT_GEMINI_MODEL,
      personCount: Object.keys(this.data.people).length,
      taggedFilesCount: Object.values(this.data.media).filter((m) => m.detections && m.detections.length > 0).length,
      scannedFilesCount: Object.keys(this.data.media).length,
      scanProgress: { ...this.scanState },
    };
  }

  setConfig({ apiKey, model, enabled }) {
    if (typeof enabled === 'boolean') {
      this.data.enabled = enabled;
    }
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

  _requireAiReady() {
    if (this.data.enabled === false) {
      throw Object.assign(new Error('Gemini AI access is turned OFF. Enable it in AI Settings to use this feature.'), { status: 403 });
    }
    if (!this.data.geminiApiKey) {
      throw Object.assign(new Error('Set your Gemini API Key in Settings / People & AI first.'), { status: 400 });
    }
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
      const hasAvatar = Boolean(p.avatarFile && fs.existsSync(path.join(this.avatarsDir, path.basename(p.avatarFile))));
      let avatarUrl = `/api/ai/people/${encodeURIComponent(p.id)}/avatar`;
      let sampleThumbUrl = '';
      if (origin && signToken) {
        const st = signToken(`ai-avatar:${p.id}`);
        avatarUrl = `${origin}/api/ai/people/${encodeURIComponent(p.id)}/avatar?st=${encodeURIComponent(st)}&u=${encodeURIComponent(username)}`;
        if (p.samplePath && this.thumbs.has(p.samplePath)) {
          const tst = signToken(p.samplePath);
          sampleThumbUrl = `${origin}/api/fs/thumb?path=${encodeURIComponent(p.samplePath)}&st=${encodeURIComponent(tst)}&u=${encodeURIComponent(username)}`;
        }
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
        hasAvatar,
        avatarUrl,
        sampleThumbUrl,
      });
    }
    list.sort((a, b) => {
      if (a.unnamed !== b.unnamed) return a.unnamed ? 1 : -1;
      if (b.count !== a.count) return b.count - a.count;
      return a.name.localeCompare(b.name);
    });
    return list;
  }

  getFilePeople(filePath, { origin = '', username = '', signToken = null } = {}) {
    const rec = this.data.media[keyOf(filePath)];
    if (!rec || !rec.detections) return [];
    const seen = new Set();
    const out = [];
    for (const det of rec.detections) {
      if (!det.personId || seen.has(det.personId)) continue;
      const p = this.data.people[det.personId];
      if (!p) continue;
      seen.add(det.personId);
      const hasAvatar = Boolean(p.avatarFile && fs.existsSync(path.join(this.avatarsDir, path.basename(p.avatarFile))));
      let avatarUrl = `/api/ai/people/${encodeURIComponent(p.id)}/avatar`;
      if (origin && signToken) {
        const st = signToken(`ai-avatar:${p.id}`);
        avatarUrl = `${origin}/api/ai/people/${encodeURIComponent(p.id)}/avatar?st=${encodeURIComponent(st)}&u=${encodeURIComponent(username)}`;
      }
      out.push({
        id: p.id,
        name: p.name,
        unnamed: Boolean(p.unnamed),
        box: det.box || null,
        frameIndex: typeof det.frameIndex === 'number' ? det.frameIndex : -1,
        sampleBox: p.sampleBox || null,
        hasAvatar,
        avatarUrl,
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
    this._cleanupOrphanUnnamed(personId);
    this._save();
    return this.getFilePeople(filePath);
  }

  _cleanupOrphanUnnamed(personId) {
    const p = this.data.people[personId];
    if (!p || !p.unnamed) return;
    const stillUsed = Object.values(this.data.media).some((m) => (m.detections || []).some((d) => d.personId === personId));
    if (!stillUsed) {
      if (p.avatarFile) {
        try { fs.unlinkSync(path.join(this.avatarsDir, path.basename(p.avatarFile))); } catch {}
      }
      delete this.data.people[personId];
    }
  }

  reassignFilePerson(filePath, { oldPersonId, newPersonId = '', newName = '', mergeAll = false }) {
    const p = norm(filePath);
    const k = keyOf(p);
    const rec = this.data.media[k];
    if (!rec) throw Object.assign(new Error('File has not been scanned yet'), { status: 404 });
    const src = this.data.people[oldPersonId];
    if (!src) throw Object.assign(new Error('Original person not found'), { status: 404 });

    const cleanName = String(newName || '').trim().slice(0, 60);
    let targetId = String(newPersonId || '').trim();

    if (mergeAll) {
      if (!targetId) {
        if (!cleanName) throw Object.assign(new Error('Provide a person or new name'), { status: 400 });
        const existing = Object.values(this.data.people).find((x) => x.id !== oldPersonId && x.name.toLowerCase() === cleanName.toLowerCase());
        if (existing) {
          this.mergePeople(oldPersonId, existing.id);
        } else {
          this.renamePerson(oldPersonId, cleanName);
        }
      } else if (targetId !== oldPersonId) {
        this.mergePeople(oldPersonId, targetId);
      }
      return this.getFilePeople(p);
    }

    const oldDet = (rec.detections || []).find((d) => d.personId === oldPersonId);
    if (!oldDet) throw Object.assign(new Error('Person is not tagged in this photo'), { status: 404 });

    if (!targetId) {
      if (!cleanName) throw Object.assign(new Error('Provide a person or new name'), { status: 400 });
      const existing = Object.values(this.data.people).find((x) => x.name.toLowerCase() === cleanName.toLowerCase());
      if (existing) {
        targetId = existing.id;
      } else {
        targetId = `p_${crypto.randomBytes(6).toString('hex')}`;
        this.data.people[targetId] = {
          id: targetId,
          name: cleanName,
          unnamed: false,
          description: oldDet.note || '',
          samplePath: p,
          sampleBox: oldDet.box || null,
          avatarFile: '',
          createdAt: Date.now(),
          updatedAt: Date.now(),
        };
      }
    }
    if (!this.data.people[targetId]) throw Object.assign(new Error('Target person not found'), { status: 404 });
    if (targetId === oldPersonId) return this.getFilePeople(p);

    const alreadyHasTarget = rec.detections.some((d) => d.personId === targetId);
    if (alreadyHasTarget) {
      rec.detections = rec.detections.filter((d) => d.personId !== oldPersonId);
    } else {
      oldDet.personId = targetId;
    }
    const dst = this.data.people[targetId];
    if (!dst.samplePath) {
      dst.samplePath = p;
      dst.sampleBox = oldDet.box || null;
    }
    dst.updatedAt = Date.now();
    this._cleanupOrphanUnnamed(oldPersonId);
    this._save();
    return this.getFilePeople(p);
  }

  deletePerson(personId) {
    const p = this.data.people[personId];
    if (!p) throw Object.assign(new Error('Person not found'), { status: 404 });
    for (const rec of Object.values(this.data.media)) {
      rec.detections = (rec.detections || []).filter((d) => d.personId !== personId);
    }
    if (p.avatarFile) {
      try { fs.unlinkSync(path.join(this.avatarsDir, path.basename(p.avatarFile))); } catch {}
    }
    delete this.data.people[personId];
    this._save();
    return { ok: true };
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

  async _geminiGenerateContent(parts, generationConfig = {}, timeoutMs = 45000) {
    const primary = this.data.model || DEFAULT_GEMINI_MODEL;
    const models = primary === FALLBACK_GEMINI_MODEL ? [primary] : [primary, FALLBACK_GEMINI_MODEL];
    let lastErr = null;
    for (const model of models) {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(this.data.geminiApiKey)}`;
      const resp = await httpsPostJsonIpv4(url, {}, {
        contents: [{ role: 'user', parts }],
        generationConfig,
      }, timeoutMs);
      if (resp.ok) return { raw: resp.json, model };
      const msg = resp.json?.error?.message || `Gemini API HTTP ${resp.status}`;
      lastErr = Object.assign(new Error(msg), { status: resp.status });
      const retryMatch = /retry in ([\d.]+)s/i.exec(msg);
      if (retryMatch) lastErr.retryAfterSec = Math.ceil(Number(retryMatch[1]));
      if (![404, 429, 503, 504].includes(resp.status)) throw lastErr;
    }
    throw lastErr || new Error('Gemini API request failed');
  }

  async _scanWithBackoff(filePath, attempts = 3) {
    for (let i = 0; ; i++) {
      try {
        return await this.scanFile(filePath);
      } catch (e) {
        const isQuota = e && (e.status === 429 || /exceeded your current quota|retry in [\d.]+s/i.test(e.message || ''));
        if (!isQuota || i >= attempts - 1) throw e;
        const waitMs = Math.min(Math.max(((e.retryAfterSec || 15) + 1) * 1000, 5000), 70000);
        this.log(`Gemini free-tier rate limit hit; pausing AI scan ${Math.round(waitMs / 1000)}s then retrying`);
        await new Promise((r) => setTimeout(r, waitMs));
      }
    }
  }

  enqueueAutoScan(filePath) {
    if (this.data.enabled === false || !this.data.geminiApiKey) return;
    const p = norm(filePath);
    if (!isAiMediaFile(p) || path.basename(p).startsWith('.trashed-')) return;
    if (this.data.media[keyOf(p)]) return;
    if (!this._autoQueue.includes(p)) this._autoQueue.push(p);
    if (this._autoRunning || this.scanState.running) return;
    this._autoRunning = true;
    (async () => {
      while (this._autoQueue.length) {
        if (this.data.enabled === false || !this.data.geminiApiKey) break;
        const target = this._autoQueue.shift();
        if (this.data.media[keyOf(target)]) continue;
        try {
          await this._scanWithBackoff(target);
        } catch {}
        await new Promise((r) => setTimeout(r, 700));
      }
    })().finally(() => {
      this._autoRunning = false;
    });
  }

  async scanFile(filePath) {
    this._requireAiReady();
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

    const countMap = new Map();
    for (const entry of Object.values(this.data.media)) {
      for (const det of entry.detections || []) {
        if (det.personId) countMap.set(det.personId, (countMap.get(det.personId) || 0) + 1);
      }
    }
    const knownPeople = Object.values(this.data.people)
      .filter((x) => (countMap.get(x.id) || 0) > 0 || !x.unnamed)
      .sort((a, b) => {
        if (a.unnamed !== b.unnamed) return a.unnamed ? 1 : -1;
        const cb = countMap.get(b.id) || 0;
        const ca = countMap.get(a.id) || 0;
        if (cb !== ca) return cb - ca;
        return (b.updatedAt || 0) - (a.updatedAt || 0);
      })
      .slice(0, 24);

    const parts = [];
    const catalogDesc = [];
    let refImgs = 0;
    for (const person of knownPeople) {
      const hasCrop = Boolean(person.avatarFile && fs.existsSync(path.join(this.avatarsDir, path.basename(person.avatarFile))));
      const boxNote = !hasCrop && Array.isArray(person.sampleBox) ? `, faceBox=[${person.sampleBox.join(',')}]` : '';
      catalogDesc.push(`- id="${person.id}", name="${person.name}", cue="${person.description || ''}"${boxNote}`);
      if (refImgs < 12) {
        const av = this.getAvatar(person.id);
        if (av && av.buf && av.buf.length <= 200 * 1024) {
          const focusNote = av.box ? ` Focus ONLY on the person whose face is at box [ymin,xmin,ymax,xmax]=[${av.box.join(',')}].` : ' This is a cropped close-up of this person.';
          parts.push({ text: `Reference image for person id="${person.id}" (${person.name}).${focusNote}` });
          parts.push({ inlineData: { mimeType: av.mime, data: av.buf.toString('base64') } });
          refImgs++;
        }
      }
    }

    const promptText = [
      'Analyze the TARGET image below and detect: (1) each clearly visible foreground human face (skip blurry tiny background crowd/posters), (2) any readable printed/handwritten text (OCR), and (3) short scene/object tags.',
      catalogDesc.length
        ? `Known people catalog:\n${catalogDesc.join('\n')}\nMatch a detected face to an existing person id whenever it is the same individual (even from a different angle, lighting, smile, or video frame). Do NOT invent a duplicate cluster when a face matches a reference.`
        : 'No known people yet; set matchedPersonId to null for each detected face.',
      'Return JSON matching: {"people":[{"matchedPersonId":string|null,"labelHint":string,"box":[ymin,xmin,ymax,xmax]}],"ocrText":string,"tags":string[]}',
      'CRITICAL: "box" MUST be tight integer coordinates 0..1000 around THAT person\'s face/head (never null). Return empty people array if no clear human face is visible.',
    ].join('\n\n');

    parts.push({ text: `${promptText}\n\nTARGET image (${path.basename(p)}):` });
    parts.push({ inlineData: { mimeType: img.mime, data: img.buf.toString('base64') } });

    const { raw, model } = await this._geminiGenerateContent(parts, {
      responseMimeType: 'application/json',
      temperature: 0.1,
    });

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

  async scanMediaFrames(filePath, frames = [], linkOpts = {}) {
    this._requireAiReady();
    const p = norm(filePath);
    const node = this.index.get(p);
    if (!node || node.type !== 'file') throw Object.assign(new Error('File not found'), { status: 404 });
    const cleanFrames = (Array.isArray(frames) ? frames : [])
      .slice(0, 4)
      .filter((f) => f && typeof f.dataBase64 === 'string' && f.dataBase64.length > 100);
    if (!cleanFrames.length) {
      return this.scanFile(p);
    }

    const countMap = new Map();
    for (const entry of Object.values(this.data.media)) {
      for (const det of entry.detections || []) {
        if (det.personId) countMap.set(det.personId, (countMap.get(det.personId) || 0) + 1);
      }
    }
    const knownPeople = Object.values(this.data.people)
      .filter((x) => (countMap.get(x.id) || 0) > 0 || !x.unnamed)
      .sort((a, b) => {
        if (a.unnamed !== b.unnamed) return a.unnamed ? 1 : -1;
        const cb = countMap.get(b.id) || 0;
        const ca = countMap.get(a.id) || 0;
        if (cb !== ca) return cb - ca;
        return (b.updatedAt || 0) - (a.updatedAt || 0);
      })
      .slice(0, 24);

    const parts = [];
    const catalogDesc = [];
    let refImgs = 0;
    for (const person of knownPeople) {
      const hasCrop = Boolean(person.avatarFile && fs.existsSync(path.join(this.avatarsDir, path.basename(person.avatarFile))));
      const boxNote = !hasCrop && Array.isArray(person.sampleBox) ? `, faceBox=[${person.sampleBox.join(',')}]` : '';
      catalogDesc.push(`- id="${person.id}", name="${person.name}", cue="${person.description || ''}"${boxNote}`);
      if (refImgs < 12) {
        const av = this.getAvatar(person.id);
        if (av && av.buf && av.buf.length <= 200 * 1024) {
          const focusNote = av.box ? ` Focus ONLY on the face at box [${av.box.join(',')}].` : ' Cropped close-up.';
          parts.push({ text: `Reference person id="${person.id}" (${person.name}).${focusNote}` });
          parts.push({ inlineData: { mimeType: av.mime, data: av.buf.toString('base64') } });
          refImgs++;
        }
      }
    }

    const promptText = [
      `Analyze ALL ${cleanFrames.length} VIDEO KEYFRAMES below (indexed 0..${cleanFrames.length - 1}) and identify EVERY unique clearly visible foreground human face appearing across ANY of the frames (skip tiny blurry bystanders/posters).`,
      'Also return short OCR text and scene/object tags across the video.',
      catalogDesc.length
        ? `Known people catalog:\n${catalogDesc.join('\n')}\nMatch a detected face to an existing person id whenever it is the same individual across angles/lighting/frames. Do NOT duplicate people.`
        : 'No known people yet; set matchedPersonId to null for each unique person.',
      'List each unique person ONCE using the clearest frame where their face is largest/sharpest.',
      'Return JSON: {"people":[{"matchedPersonId":string|null,"labelHint":string,"frameIndex":number,"box":[ymin,xmin,ymax,xmax]}],"ocrText":string,"tags":string[]}',
      'Coordinates MUST be tight integer 0..1000 face boxes (never null).',
    ].join('\n\n');

    parts.push({ text: `${promptText}\n\nVIDEO (${path.basename(p)}):` });
    cleanFrames.forEach((f, idx) => {
      parts.push({ text: `VIDEO FRAME frameIndex=${idx}:` });
      parts.push({ inlineData: { mimeType: f.mime || 'image/jpeg', data: f.dataBase64 } });
    });

    const { raw, model } = await this._geminiGenerateContent(parts, {
      responseMimeType: 'application/json',
      temperature: 0.1,
    }, 60000);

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
    const seenPid = new Set();
    const now = Date.now();

    for (const item of detectedList) {
      let pid = item.matchedPersonId && this.data.people[item.matchedPersonId] ? item.matchedPersonId : null;
      const box = Array.isArray(item.box) && item.box.length === 4 ? item.box.map((n) => Math.max(0, Math.min(1000, Math.round(Number(n) || 0)))) : null;
      const fIdx = Math.max(0, Math.min(cleanFrames.length - 1, Math.round(Number(item.frameIndex) || 0)));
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
        if (seenPid.has(pid)) continue;
        const existing = this.data.people[pid];
        if (!existing.description && hint) existing.description = hint;
        if (!existing.samplePath) {
          existing.samplePath = p;
          existing.sampleBox = box;
        }
        existing.updatedAt = now;
      }
      seenPid.add(pid);
      detections.push({ personId: pid, box, frameIndex: fIdx, note: hint });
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
    return this.getFilePeople(p, linkOpts);
  }

  startBatchScan({ paths = null, force = false } = {}) {
    this._requireAiReady();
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
        if (path.basename(node.path).startsWith('.trashed-')) continue;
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
          await this._scanWithBackoff(node.path);
        } catch (e) {
          this.scanState.lastError = `${path.basename(node.path)}: ${e.message}`;
          this.log('AI scan item skipped:', node.path, String(e.message || '').split('\n')[0].slice(0, 160));
        }
        this.scanState.done++;
        await new Promise((r) => setTimeout(r, 1200));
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

  startAutoMergeDuplicates() {
    this._requireAiReady();
    if (this.scanState.running) return this.getStatus();

    const countMap = new Map();
    for (const entry of Object.values(this.data.media)) {
      const node = this.index.get(entry.path);
      if (!node || node.type !== 'file') continue;
      for (const det of entry.detections || []) {
        if (det.personId) countMap.set(det.personId, (countMap.get(det.personId) || 0) + 1);
      }
    }
    const candidates = Object.values(this.data.people)
      .filter((p) => (countMap.get(p.id) || 0) > 0 && this.getAvatar(p.id))
      .sort((a, b) => {
        if (a.unnamed !== b.unnamed) return a.unnamed ? 1 : -1;
        return (countMap.get(b.id) || 0) - (countMap.get(a.id) || 0);
      });

    const unnamedList = candidates.filter((p) => p.unnamed);
    const batchSize = 10;
    const totalBatches = Math.ceil(unnamedList.length / batchSize);
    if (candidates.length < 2 || totalBatches === 0) {
      return this.getStatus();
    }

    this.scanState = {
      running: true,
      done: 0,
      total: totalBatches,
      currentPath: 'Smart-merging duplicate faces...',
      lastError: '',
      finishedAt: 0,
    };

    (async () => {
      let mergedTotal = 0;
      const anchorCache = () => Object.values(this.data.people)
        .filter((p) => (countMap.get(p.id) || 0) > 0 && this.getAvatar(p.id))
        .sort((a, b) => {
          if (a.unnamed !== b.unnamed) return a.unnamed ? 1 : -1;
          return (countMap.get(b.id) || 0) - (countMap.get(a.id) || 0);
        })
        .slice(0, 8);

      for (let b = 0; b < totalBatches; b++) {
        this.scanState.currentPath = `Smart Merge batch ${b + 1}/${totalBatches}...`;
        const anchors = anchorCache();
        const batch = unnamedList
          .slice(b * batchSize, (b + 1) * batchSize)
          .filter((p) => this.data.people[p.id] && !anchors.some((a) => a.id === p.id));

        if (!batch.length) {
          this.scanState.done++;
          continue;
        }

        const parts = [];
        const desc = [];
        const shownIds = new Set();
        const attach = (person, role) => {
          if (shownIds.has(person.id)) return;
          const av = this.getAvatar(person.id);
          if (!av || !av.buf || av.buf.length > 200 * 1024) return;
          shownIds.add(person.id);
          const boxTxt = av.box ? ` (face at [ymin,xmin,ymax,xmax]=[${av.box.join(',')}])` : ' (cropped face)';
          desc.push(`- ${role} id="${person.id}" name="${person.name}" cue="${person.description || ''}"${boxTxt}`);
          parts.push({ text: `${role} id="${person.id}" (${person.name})${boxTxt}:` });
          parts.push({ inlineData: { mimeType: av.mime, data: av.buf.toString('base64') } });
        };

        for (const a of anchors) attach(a, 'ANCHOR');
        for (const item of batch) attach(item, 'CANDIDATE');

        parts.push({
          text: [
            'Compare the people below and group duplicates that are CLEARLY the exact same human individual (same face structure, age, gender, skin tone, hair).',
            'NEVER merge two different people (e.g., two different women, or parent and child). NEVER merge two named ANCHOR people together.',
            'For each group of duplicates, set keepId to the ANCHOR or named id (or first candidate id) and mergeIds to the duplicate CANDIDATE ids.',
            'Return JSON: {"groups":[{"keepId":string,"mergeIds":string[]}]} (empty groups array if no confident duplicates).',
            desc.join('\n'),
          ].join('\n\n'),
        });

        try {
          const { raw } = await this._geminiGenerateContent(parts, {
            responseMimeType: 'application/json',
            temperature: 0.1,
          }, 60000);
          const textOut = raw?.candidates?.[0]?.content?.parts?.map((x) => x.text || '').join('') || '{}';
          let parsed = {};
          try { parsed = JSON.parse(textOut); } catch {
            const m = /\{[\s\S]*\}/.exec(textOut);
            if (m) parsed = JSON.parse(m[0]);
          }
          for (const g of Array.isArray(parsed.groups) ? parsed.groups : []) {
            const keepId = String(g.keepId || '');
            if (!this.data.people[keepId]) continue;
            for (const mid of Array.isArray(g.mergeIds) ? g.mergeIds : []) {
              const srcId = String(mid || '');
              const src = this.data.people[srcId];
              if (!src || srcId === keepId || !src.unnamed) continue;
              this.mergePeople(srcId, keepId);
              countMap.set(keepId, (countMap.get(keepId) || 0) + (countMap.get(srcId) || 0));
              countMap.delete(srcId);
              mergedTotal++;
            }
          }
        } catch (e) {
          this.scanState.lastError = `Batch ${b + 1}: ${e.message}`;
        }
        this.scanState.done++;
        await new Promise((r) => setTimeout(r, 900));
      }
      this.scanState.running = false;
      this.scanState.currentPath = '';
      this.scanState.lastError = mergedTotal > 0 ? `Merged ${mergedTotal} duplicate cluster(s)!` : (this.scanState.lastError || 'No confident duplicates found.');
      this.scanState.finishedAt = Date.now();
    })().catch((e) => {
      this.scanState.running = false;
      this.scanState.lastError = e.message;
    });

    return this.getStatus();
  }

  async askAboutFile(filePath, question, { contentSearch = null } = {}) {
    this._requireAiReady();
    const p = norm(filePath);
    const node = this.index.get(p);
    if (!node || node.type !== 'file') throw Object.assign(new Error('File not found'), { status: 404 });
    const isEnc = Boolean(node.encrypted || (node.parts || []).some((pt) => pt.cx));
    if (isEnc && !this.storage.masterKey) {
      throw Object.assign(new Error('Unlock Encryption Vault to ask Gemini about this encrypted file'), { status: 403 });
    }

    const q = String(question || '').trim() || 'Summarize this file clearly and extract any key dates, names, amounts, or details.';
    const parts = [];
    const ppl = this.getFilePeople(p).map((x) => x.name);
    let contextMeta = `File: ${p} (${node.size || 0} bytes)${ppl.length ? `\nTagged people: ${ppl.join(', ')}` : ''}`;

    if (isSearchableDoc(p)) {
      let text = '';
      if (contentSearch) {
        const rec = contentSearch.docs?.[keyOf(p)];
        if (rec) {
          text = rec.encrypted ? '' : (rec.text || '');
        }
        if (!text && node.size > 0 && node.size <= 12 * 1024 * 1024) {
          const buf = await this.storage.readFileBuffer(node, 12 * 1024 * 1024);
          text = await extractTextFromBuffer(p, buf);
          contentSearch.setText(p, { text, source: 'doc', encrypted: isEnc, size: node.size, mtime: node.mtime });
        }
      }
      if (!text) {
        throw Object.assign(new Error('Could not extract readable text from this file (or file exceeds 12 MB).'), { status: 400 });
      }
      parts.push({ text: `${contextMeta}\n\nDocument content:\n${text.slice(0, 24000)}\n\nUser Question: ${q}` });
    } else if (isAiMediaFile(p)) {
      const img = await this._getMediaImageForAi(p, node);
      if (!img) {
        throw Object.assign(new Error('Generate thumbnails first (or use an image <= 3 MB) so Gemini can inspect this media.'), { status: 400 });
      }
      parts.push({ text: `${contextMeta}\n\nUser Question: ${q}` });
      parts.push({ inlineData: { mimeType: img.mime, data: img.buf.toString('base64') } });
    } else {
      throw Object.assign(new Error('Ask Gemini supports documents (PDF, Word, Excel, Text) and media thumbnails.'), { status: 400 });
    }

    const { raw, model } = await this._geminiGenerateContent(parts, { temperature: 0.2 });
    const answer = raw?.candidates?.[0]?.content?.parts?.map((x) => x.text || '').join('').trim() || 'No response returned.';
    return { path: p, answer, model };
  }

  async aiSearchRank(query, candidates = []) {
    if (this.data.enabled === false || !this.data.geminiApiKey || !candidates.length) return [];
    const compact = candidates.slice(0, 80).map((c) => ({
      path: c.path,
      name: c.name,
      people: c.people || [],
      snippet: String(c.snippet || '').slice(0, 140),
    }));
    const prompt = [
      `Search Query: "${query}"`,
      'Rank and select ONLY relevant matching files from the JSON catalog below based on filename, people tags, OCR, or document snippet meaning.',
      'Return JSON: {"matches":[{"path":string,"reason":string}]} (max 15 items).',
      JSON.stringify(compact),
    ].join('\n');

    try {
      const { raw } = await this._geminiGenerateContent([{ text: prompt }], {
        responseMimeType: 'application/json',
        temperature: 0.1,
      }, 20000);
      const txt = raw?.candidates?.[0]?.content?.parts?.map((x) => x.text || '').join('') || '{}';
      const parsed = JSON.parse(txt);
      return Array.isArray(parsed.matches) ? parsed.matches : [];
    } catch {
      return [];
    }
  }

  pickMood({ mood = '', randomMood = false } = {}) {
    if (randomMood || !String(mood || '').trim()) {
      return AESTHETIC_MOODS[Math.floor(Math.random() * AESTHETIC_MOODS.length)];
    }
    return String(mood).trim();
  }

  async generateLyricsAndMood({ mood = '', randomMood = false, theme = '', title = '', durationSec = 25 } = {}) {
    const chosenMood = this.pickMood({ mood, randomMood });
    if (this.data.enabled === false || !this.data.geminiApiKey) {
      return {
        mood: chosenMood,
        lyrics: `Golden moments shining bright\nHeld inside this evening light\nEvery smile we kept along the way\nLives forever in today`,
        source: 'preset',
      };
    }
    const prompt = [
      `Write short, poetic, singable highlight-video song lyrics (~${Math.max(4, Math.min(10, Math.round(durationSec / 3)))} short lines) matching this mood/feel: "${chosenMood}".`,
      title ? `Video Title: ${title}` : '',
      theme ? `Visual Theme / People / Memory: ${theme}` : '',
      'Return JSON: {"moodPrompt":string,"lyrics":string} where moodPrompt describes instruments/tempo/feel cleanly and lyrics uses newline breaks.',
    ].filter(Boolean).join('\n');

    const { raw, model } = await this._geminiGenerateContent([{ text: prompt }], {
      responseMimeType: 'application/json',
      temperature: 0.7,
    });
    const txt = raw?.candidates?.[0]?.content?.parts?.map((x) => x.text || '').join('') || '{}';
    try {
      const parsed = JSON.parse(txt);
      return {
        mood: String(parsed.moodPrompt || chosenMood).trim(),
        lyrics: String(parsed.lyrics || '').trim(),
        source: model,
      };
    } catch {
      return { mood: chosenMood, lyrics: txt.trim(), source: model };
    }
  }

  async generateMusicTrack({ prompt = '', mood = '', randomMood = false, lyrics = '' } = {}) {
    this._requireAiReady();
    const chosenMood = this.pickMood({ mood: prompt || mood, randomMood });
    const fullPrompt = lyrics
      ? `${chosenMood}\n\nLyrics to inspire/sing gently:\n${String(lyrics).trim()}`
      : `${chosenMood}, clean instrumental aesthetic soundtrack, warm mix, no abrupt cutoffs`;

    const resp = await httpsPostJsonIpv4(
      'https://generativelanguage.googleapis.com/v1beta/interactions',
      { 'x-goog-api-key': this.data.geminiApiKey },
      { model: 'lyria-3.5', input: fullPrompt, response_modalities: ['audio'] },
      90000,
    );
    const raw = resp.json || {};
    if (!resp.ok) {
      throw Object.assign(new Error(raw?.error?.message || raw?.message || `Lyria Music HTTP ${resp.status}`), { status: resp.status });
    }

    const chunks = [];
    let mime = 'audio/mp3';
    const blocks = [];
    for (const st of raw?.steps || []) {
      if (Array.isArray(st?.content)) blocks.push(...st.content);
    }
    if (Array.isArray(raw?.outputs)) blocks.push(...raw.outputs);

    for (const item of blocks) {
      if (item && (item.type === 'audio' || String(item.mime_type || '').startsWith('audio/')) && item.data) {
        if (item.mime_type) mime = item.mime_type;
        chunks.push(Buffer.from(item.data, 'base64'));
      }
    }
    if (!chunks.length) {
      throw Object.assign(new Error('Gemini Lyria did not return inline audio bytes. Try again or use Cloud GPU ACE-Step / uploaded audio.'), { status: 502 });
    }
    const ext = mime.includes('wav') ? '.wav' : mime.includes('ogg') || mime.includes('opus') ? '.ogg' : mime.includes('m4a') || mime.includes('aac') ? '.m4a' : '.mp3';
    return {
      buf: Buffer.concat(chunks),
      mime,
      ext,
      promptUsed: chosenMood,
    };
  }
}

module.exports = { PeopleAiStore, DEFAULT_GEMINI_MODEL, isAiMediaFile };
