'use strict';
const { norm, baseOf } = require('./index-store');

// Precomputed CRC32 table (IEEE 802.3)
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  CRC_TABLE[i] = c >>> 0;
}

function crc32Update(crc, buf) {
  let c = (crc ^ 0xffffffff) >>> 0;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function toDosDateTime(ms) {
  const d = new Date(ms || Date.now());
  const year = Math.max(1980, d.getUTCFullYear());
  const dosTime = ((d.getUTCHours() & 0x1f) << 11) | ((d.getUTCMinutes() & 0x3f) << 5) | ((d.getUTCSeconds() >> 1) & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | (((d.getUTCMonth() + 1) & 0x0f) << 5) | (d.getUTCDate() & 0x1f);
  return { dosTime, dosDate };
}

const FILE_TYPE_CATEGORIES = {
  images: new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'svg', 'heic', 'heif', 'avif', 'raw', 'cr2', 'nef', 'arw', 'dng', 'ico', 'tiff', 'tif']),
  videos: new Set(['mp4', 'mkv', 'mov', 'avi', 'webm', 'flv', 'wmv', 'm4v', '3gp', 'ts', 'mts']),
  documents: new Set(['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'csv', 'md', 'rtf', 'odt', 'ods', 'odp', 'json', 'xml', 'html', 'epub']),
  audio: new Set(['mp3', 'flac', 'wav', 'aac', 'ogg', 'm4a', 'opus', 'wma', 'alac']),
  archives: new Set(['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz', 'iso']),
};
const ALL_KNOWN_EXTS = new Set(Object.values(FILE_TYPE_CATEGORIES).flatMap((s) => [...s]));

function buildFileFilterMatcher(filterOpts = {}) {
  const cats = Array.isArray(filterOpts?.categories)
    ? filterOpts.categories.map((c) => String(c).trim().toLowerCase()).filter(Boolean)
    : [];
  const rawExts = Array.isArray(filterOpts?.customExtensions)
    ? filterOpts.customExtensions
    : String(filterOpts?.customExtensions || '').split(',');
  const customExts = new Set(
    rawExts.map((e) => String(e).trim().toLowerCase().replace(/^\./, '')).filter(Boolean),
  );

  if ((cats.length === 0 && customExts.size === 0) || cats.includes('all')) {
    return () => true;
  }

  const allowedExts = new Set(customExts);
  let allowOther = false;
  for (const cat of cats) {
    if (cat === 'other') allowOther = true;
    else if (FILE_TYPE_CATEGORIES[cat]) {
      for (const ext of FILE_TYPE_CATEGORIES[cat]) allowedExts.add(ext);
    }
  }

  return (node) => {
    const name = baseOf(node.path);
    const dot = name.lastIndexOf('.');
    const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
    if (allowedExts.has(ext)) return true;
    if (allowOther && !ALL_KNOWN_EXTS.has(ext)) return true;
    return false;
  };
}

function buildExportPlan(index, rootPath = '/', maxPartBytes = 0, oversizedPolicy = 'split', filterOpts = {}) {
  const root = norm(rootPath);
  const matcher = buildFileFilterMatcher(filterOpts);
  const files = index.walkFiles(root).filter(matcher);
  const limit = Number(maxPartBytes || 0);
  const basePrefix = root === '/' ? '' : root + '/';

  const relNameOf = (p) => {
    if (root === '/') return p.replace(/^\/+/, '');
    if (p === root) return baseOf(p);
    if (p.startsWith(basePrefix)) return p.slice(basePrefix.length);
    return p.replace(/^\/+/, '');
  };

  const parts = [];
  let current = { partNumber: 1, entries: [], totalBytes: 0, oversized: false };
  const pushCurrent = () => {
    if (current.entries.length > 0) {
      parts.push(current);
      current = { partNumber: parts.length + 1, entries: [], totalBytes: 0, oversized: false };
    }
  };

  let totalBytes = 0;
  for (const node of files) {
    const fsize = Number(node.size || 0);
    totalBytes += fsize;
    const rel = relNameOf(node.path);

    if (limit > 0 && fsize > limit) {
      if (oversizedPolicy === 'separate') {
        pushCurrent();
        parts.push({
          partNumber: parts.length + 1,
          entries: [{
            nodePath: node.path,
            zipName: rel,
            start: 0,
            end: fsize - 1,
            size: fsize,
            mtime: node.mtime,
          }],
          totalBytes: fsize,
          oversized: true,
        });
        current.partNumber = parts.length + 1;
      } else {
        // Split single huge file across size-capped slices so every part stays <= limit
        const numSlices = Math.ceil(fsize / limit);
        for (let sIdx = 0; sIdx < numSlices; sIdx++) {
          const start = sIdx * limit;
          const end = Math.min(fsize - 1, start + limit - 1);
          const sliceSize = end - start + 1;
          if (current.totalBytes > 0 && current.totalBytes + sliceSize > limit) {
            pushCurrent();
          }
          current.entries.push({
            nodePath: node.path,
            zipName: `${rel}.part${String(sIdx + 1).padStart(3, '0')}`,
            start,
            end,
            size: sliceSize,
            mtime: node.mtime,
          });
          current.totalBytes += sliceSize;
          if (current.totalBytes >= limit) pushCurrent();
        }
      }
      continue;
    }

    if (limit > 0 && current.totalBytes > 0 && current.totalBytes + fsize > limit) {
      pushCurrent();
    }
    current.entries.push({
      nodePath: node.path,
      zipName: rel,
      start: 0,
      end: fsize > 0 ? fsize - 1 : -1,
      size: fsize,
      mtime: node.mtime,
    });
    current.totalBytes += fsize;
  }
  pushCurrent();

  return {
    rootPath: root,
    maxPartBytes: limit,
    oversizedPolicy,
    filter: filterOpts || {},
    totalFiles: files.length,
    totalBytes,
    partCount: parts.length,
    parts: parts.map((p) => ({
      partNumber: p.partNumber,
      fileCount: p.entries.length,
      totalBytes: p.totalBytes,
      oversized: p.oversized,
      entries: p.entries,
    })),
  };
}

async function writeChunk(res, buf, state) {
  state.offset += BigInt(buf.length);
  if (!res.write(buf)) {
    await new Promise((r) => {
      const done = () => {
        res.off('drain', done);
        res.off('close', done);
        r();
      };
      res.on('drain', done);
      res.on('close', done);
    });
  }
}

async function streamExportPart(res, index, storage, partSpec, downloadName) {
  for (const e of partSpec.entries) {
    const node = index.get(e.nodePath);
    if (node && (node.parts || []).some((pt) => pt.cx) && !storage.masterKey) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Encrypted files exist in this backup part. Unlock Encryption Vault first.' }));
    }
  }

  const safeName = String(downloadName || `TeleCloud_Backup_Part_${partSpec.partNumber}.zip`).replace(/["\\\r\n]/g, '_');
  res.writeHead(200, {
    'Content-Type': 'application/zip',
    'Content-Disposition': `attachment; filename="${safeName}"`,
    'Cache-Control': 'no-store',
  });

  const state = { offset: 0n, aborted: false };
  res.on('close', () => { state.aborted = true; });

  const centralRecords = [];

  for (const entry of partSpec.entries) {
    if (state.aborted) return;
    const node = index.get(entry.nodePath);
    if (!node) continue;

    const fnBuf = Buffer.from(entry.zipName, 'utf8');
    const { dosTime, dosDate } = toDosDateTime(entry.mtime);
    const localHeaderOffset = state.offset;
    const useZip64Entry = entry.size >= 0xffffffff;

    // Local File Header (30 bytes + filename + optional 20B zip64 extra)
    const extraLocal = useZip64Entry ? Buffer.alloc(20) : Buffer.alloc(0);
    if (useZip64Entry) {
      extraLocal.writeUInt16LE(0x0001, 0);
      extraLocal.writeUInt16LE(16, 2);
      extraLocal.writeBigUInt64LE(0n, 4);
      extraLocal.writeBigUInt64LE(0n, 12);
    }
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(useZip64Entry ? 45 : 20, 4); // version needed
    lfh.writeUInt16LE(0x0808, 6); // bit 3 (data descriptor) + bit 11 (UTF-8)
    lfh.writeUInt16LE(0, 8); // method = STORE
    lfh.writeUInt16LE(dosTime, 10);
    lfh.writeUInt16LE(dosDate, 12);
    lfh.writeUInt32LE(0, 14); // crc in descriptor
    lfh.writeUInt32LE(useZip64Entry ? 0xffffffff : 0, 18);
    lfh.writeUInt32LE(useZip64Entry ? 0xffffffff : 0, 22);
    lfh.writeUInt16LE(fnBuf.length, 26);
    lfh.writeUInt16LE(extraLocal.length, 28);

    await writeChunk(res, Buffer.concat([lfh, fnBuf, extraLocal]), state);

    let crc = 0;
    let written = 0n;
    if (entry.size > 0 && entry.end >= entry.start) {
      for await (const buf of storage.readFileRange(node, entry.start, entry.end)) {
        if (state.aborted) return;
        crc = crc32Update(crc, buf);
        written += BigInt(buf.length);
        await writeChunk(res, buf, state);
      }
    }

    // Data Descriptor
    if (useZip64Entry) {
      const dd = Buffer.alloc(24);
      dd.writeUInt32LE(0x08074b50, 0);
      dd.writeUInt32LE(crc >>> 0, 4);
      dd.writeBigUInt64LE(written, 8);
      dd.writeBigUInt64LE(written, 16);
      await writeChunk(res, dd, state);
    } else {
      const dd = Buffer.alloc(16);
      dd.writeUInt32LE(0x08074b50, 0);
      dd.writeUInt32LE(crc >>> 0, 4);
      dd.writeUInt32LE(Number(written), 8);
      dd.writeUInt32LE(Number(written), 12);
      await writeChunk(res, dd, state);
    }

    centralRecords.push({
      fnBuf,
      dosTime,
      dosDate,
      crc: crc >>> 0,
      size: written,
      offset: localHeaderOffset,
    });
  }

  if (state.aborted) return;

  const cdStart = state.offset;
  for (const rec of centralRecords) {
    const needSize64 = rec.size >= 0xffffffffn;
    const needOff64 = rec.offset >= 0xffffffffn;
    const z64Fields = [];
    if (needSize64) {
      z64Fields.push(rec.size, rec.size);
    }
    if (needOff64) {
      z64Fields.push(rec.offset);
    }
    let cdExtra = Buffer.alloc(0);
    if (z64Fields.length) {
      cdExtra = Buffer.alloc(4 + z64Fields.length * 8);
      cdExtra.writeUInt16LE(0x0001, 0);
      cdExtra.writeUInt16LE(z64Fields.length * 8, 2);
      z64Fields.forEach((v, i) => cdExtra.writeBigUInt64LE(v, 4 + i * 8));
    }

    const cdfh = Buffer.alloc(46);
    cdfh.writeUInt32LE(0x02014b50, 0);
    cdfh.writeUInt16LE(45, 4);
    cdfh.writeUInt16LE(z64Fields.length ? 45 : 20, 6);
    cdfh.writeUInt16LE(0x0808, 8);
    cdfh.writeUInt16LE(0, 10);
    cdfh.writeUInt16LE(rec.dosTime, 12);
    cdfh.writeUInt16LE(rec.dosDate, 14);
    cdfh.writeUInt32LE(rec.crc, 16);
    cdfh.writeUInt32LE(needSize64 ? 0xffffffff : Number(rec.size), 20);
    cdfh.writeUInt32LE(needSize64 ? 0xffffffff : Number(rec.size), 24);
    cdfh.writeUInt16LE(rec.fnBuf.length, 28);
    cdfh.writeUInt16LE(cdExtra.length, 30);
    cdfh.writeUInt16LE(0, 32);
    cdfh.writeUInt16LE(0, 34);
    cdfh.writeUInt16LE(0, 36);
    cdfh.writeUInt32LE(0, 38);
    cdfh.writeUInt32LE(needOff64 ? 0xffffffff : Number(rec.offset), 42);

    await writeChunk(res, Buffer.concat([cdfh, rec.fnBuf, cdExtra]), state);
  }

  const cdSize = state.offset - cdStart;
  const totalCount = BigInt(centralRecords.length);
  const needZip64Eocd = totalCount >= 0xffffn || cdSize >= 0xffffffffn || cdStart >= 0xffffffffn;

  if (needZip64Eocd) {
    const z64EocdOffset = state.offset;
    const z64 = Buffer.alloc(56);
    z64.writeUInt32LE(0x06064b50, 0);
    z64.writeBigUInt64LE(44n, 4);
    z64.writeUInt16LE(45, 12);
    z64.writeUInt16LE(45, 14);
    z64.writeUInt32LE(0, 16);
    z64.writeUInt32LE(0, 20);
    z64.writeBigUInt64LE(totalCount, 24);
    z64.writeBigUInt64LE(totalCount, 32);
    z64.writeBigUInt64LE(cdSize, 40);
    z64.writeBigUInt64LE(cdStart, 48);
    await writeChunk(res, z64, state);

    const loc = Buffer.alloc(20);
    loc.writeUInt32LE(0x07064b50, 0);
    loc.writeUInt32LE(0, 4);
    loc.writeBigUInt64LE(z64EocdOffset, 8);
    loc.writeUInt32LE(1, 16);
    await writeChunk(res, loc, state);
  }

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(totalCount >= 0xffffn ? 0xffff : Number(totalCount), 8);
  eocd.writeUInt16LE(totalCount >= 0xffffn ? 0xffff : Number(totalCount), 10);
  eocd.writeUInt32LE(cdSize >= 0xffffffffn ? 0xffffffff : Number(cdSize), 12);
  eocd.writeUInt32LE(cdStart >= 0xffffffffn ? 0xffffffff : Number(cdStart), 16);
  eocd.writeUInt16LE(0, 20);
  await writeChunk(res, eocd, state);

  if (!state.aborted) res.end();
}

module.exports = { buildExportPlan, streamExportPart, FILE_TYPE_CATEGORIES };
