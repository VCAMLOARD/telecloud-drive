'use strict';

const BLOCK_SIZE = 2 * 1024 * 1024; // 2 MiB block size
const CONCURRENCY = 4;              // 4 parallel HTTP/1.1 range fetches
const AHEAD_BLOCKS = 12;            // 24 MiB look-ahead buffer
const MAX_CACHE_BLOCKS = 18;        // 36 MiB max in-memory SW LRU cache

const blockCache = new Map();       // `${key}#${bIdx}` -> { buf: Uint8Array, totalSize: number, type: string }
const inflight = new Map();         // `${key}#${bIdx}` -> Promise<{ buf, totalSize, type }>
const sizeMeta = new Map();         // key -> { totalSize: number, type: string }

self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

function setCachedBlock(cacheKey, value) {
  blockCache.delete(cacheKey);
  blockCache.set(cacheKey, value);
  while (blockCache.size > MAX_CACHE_BLOCKS) {
    const oldest = blockCache.keys().next().value;
    blockCache.delete(oldest);
  }
}

function evictBehind(streamKey, minKeepIdx) {
  const prefix = `${streamKey}#`;
  for (const k of blockCache.keys()) {
    if (!k.startsWith(prefix)) continue;
    const idx = Number(k.slice(prefix.length));
    if (Number.isFinite(idx) && idx < minKeepIdx) {
      blockCache.delete(k);
    }
  }
}

function parseContentRangeTotal(hdr) {
  const m = /bytes\s+\d+-\d+\/(\d+)/i.exec(String(hdr || ''));
  return m ? Number(m[1]) : 0;
}

function makeRawUrl(origUrl) {
  const u = new URL(origUrl);
  u.searchParams.delete('sw');
  u.searchParams.set('sw_raw', '1');
  return u.toString();
}

async function fetchBlock(streamKey, rawUrl, bIdx) {
  const cacheKey = `${streamKey}#${bIdx}`;
  if (blockCache.has(cacheKey)) {
    const hit = blockCache.get(cacheKey);
    blockCache.delete(cacheKey);
    blockCache.set(cacheKey, hit);
    return hit;
  }
  if (inflight.has(cacheKey)) {
    return inflight.get(cacheKey);
  }

  const p = (async () => {
    const start = bIdx * BLOCK_SIZE;
    const known = sizeMeta.get(streamKey);
    const maxEnd = known && known.totalSize > 0
      ? Math.min(start + BLOCK_SIZE - 1, known.totalSize - 1)
      : start + BLOCK_SIZE - 1;
    if (known && known.totalSize > 0 && start >= known.totalSize) {
      return { buf: new Uint8Array(0), totalSize: known.totalSize, type: known.type };
    }

    const res = await fetch(rawUrl, {
      method: 'GET',
      credentials: 'same-origin',
      headers: { Range: `bytes=${start}-${maxEnd}` },
    });
    if (!res.ok && res.status !== 206) {
      throw new Error(`Stream HTTP ${res.status}`);
    }
    const totalSize = parseContentRangeTotal(res.headers.get('Content-Range'))
      || Number(res.headers.get('Content-Length') || 0);
    const type = res.headers.get('Content-Type') || 'video/mp4';
    if (totalSize > 0) sizeMeta.set(streamKey, { totalSize, type });

    const arr = new Uint8Array(await res.arrayBuffer());
    const entry = { buf: arr, totalSize, type };
    setCachedBlock(cacheKey, entry);
    return entry;
  })();

  inflight.set(cacheKey, p);
  try {
    return await p;
  } finally {
    inflight.delete(cacheKey);
  }
}

function pumpPrefetch(streamKey, rawUrl, fromBlock, totalSize) {
  if (!totalSize) return;
  const maxBlock = Math.floor((totalSize - 1) / BLOCK_SIZE);
  const targetLast = Math.min(maxBlock, fromBlock + AHEAD_BLOCKS);
  const queue = [];
  for (let b = fromBlock; b <= targetLast; b++) {
    const ck = `${streamKey}#${b}`;
    if (!blockCache.has(ck) && !inflight.has(ck)) queue.push(b);
  }
  if (!queue.length) return;

  const activeNow = [...inflight.keys()].filter((k) => k.startsWith(`${streamKey}#`)).length;
  const workers = Math.max(0, Math.min(CONCURRENCY - activeNow, queue.length));
  for (let w = 0; w < workers; w++) {
    (async () => {
      while (queue.length) {
        const b = queue.shift();
        const ck = `${streamKey}#${b}`;
        if (blockCache.has(ck) || inflight.has(ck)) continue;
        try {
          await fetchBlock(streamKey, rawUrl, b);
        } catch {
          return;
        }
      }
    })();
  }
}

async function handleVideoStream(request) {
  const url = new URL(request.url);
  const streamKey = `${url.origin}${url.pathname}?${url.searchParams.get('path') || url.searchParams.get('file') || ''}`;
  const rawUrl = makeRawUrl(request.url);

  const rangeHdr = request.headers.get('range') || '';
  const m = /^bytes=(\d*)-(\d*)$/i.exec(rangeHdr.trim());
  const hadRange = Boolean(m);
  if (hadRange && m[1] === '') {
    // Suffix range (e.g. bytes=-500) — pass straight through
    return fetch(rawUrl, { method: 'GET', credentials: 'same-origin', headers: { Range: rangeHdr } });
  }

  const reqStart = hadRange ? Number(m[1] || 0) : 0;
  const reqEnd = (hadRange && m[2] !== '') ? Number(m[2]) : null;

  // Small bounded metadata probe (<= 512 KiB): keep fast single fetch if not cached
  if (reqEnd !== null && (reqEnd - reqStart + 1) <= 512 * 1024) {
    const bIdx = Math.floor(reqStart / BLOCK_SIZE);
    const ck = `${streamKey}#${bIdx}`;
    const hit = blockCache.get(ck);
    if (hit && Math.floor(reqEnd / BLOCK_SIZE) === bIdx) {
      const s = reqStart - bIdx * BLOCK_SIZE;
      const e = Math.min(hit.buf.length, reqEnd - bIdx * BLOCK_SIZE + 1);
      if (s >= 0 && s < e) {
        const slice = hit.buf.subarray(s, e);
        return new Response(slice, {
          status: 206,
          headers: {
            'Content-Type': hit.type,
            'Content-Range': `bytes ${reqStart}-${reqStart + slice.length - 1}/${hit.totalSize}`,
            'Content-Length': String(slice.length),
            'Accept-Ranges': 'bytes',
            'Cache-Control': 'no-store',
          },
        });
      }
    }
    return fetch(rawUrl, { method: 'GET', credentials: 'same-origin', headers: { Range: rangeHdr } });
  }

  const firstBlockIdx = Math.floor(reqStart / BLOCK_SIZE);
  const firstEntry = await fetchBlock(streamKey, rawUrl, firstBlockIdx);
  const totalSize = firstEntry.totalSize;
  const mime = firstEntry.type;
  if (!totalSize || reqStart >= totalSize) {
    return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${totalSize}` } });
  }

  const finalEnd = reqEnd !== null ? Math.min(reqEnd, totalSize - 1) : (totalSize - 1);
  pumpPrefetch(streamKey, rawUrl, firstBlockIdx + 1, totalSize);

  let cursor = reqStart;
  let cancelled = false;
  const stream = new ReadableStream({
    async pull(controller) {
      try {
        while (!cancelled && cursor <= finalEnd) {
          const bIdx = Math.floor(cursor / BLOCK_SIZE);
          pumpPrefetch(streamKey, rawUrl, bIdx + 1, totalSize);
          const entry = bIdx === firstBlockIdx && cursor === reqStart
            ? firstEntry
            : await fetchBlock(streamKey, rawUrl, bIdx);
          if (cancelled) return;
          if (!entry.buf.length) {
            controller.close();
            return;
          }
          const off = cursor - bIdx * BLOCK_SIZE;
          const endInBlk = Math.min(entry.buf.length, finalEnd - bIdx * BLOCK_SIZE + 1);
          if (endInBlk > off) {
            controller.enqueue(entry.buf.slice(off, endInBlk));
            cursor += (endInBlk - off);
            evictBehind(streamKey, bIdx - 1);
            return;
          }
          controller.close();
          return;
        }
        controller.close();
      } catch (err) {
        if (!cancelled) controller.error(err);
      }
    },
    cancel() {
      cancelled = true;
    },
  });

  const headers = {
    'Content-Type': mime,
    'Content-Length': String(finalEnd - reqStart + 1),
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
  };
  if (hadRange) {
    headers['Content-Range'] = `bytes ${reqStart}-${finalEnd}/${totalSize}`;
  }
  return new Response(stream, { status: hadRange ? 206 : 200, headers });
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (!url.pathname.endsWith('/stream')) return;
  if (url.searchParams.has('sw_raw')) return;
  if (req.destination !== 'video' && url.searchParams.get('sw') !== '1') return;
  event.respondWith(handleVideoStream(req).catch(() => fetch(makeRawUrl(req.url), {
    method: 'GET',
    credentials: 'same-origin',
    headers: req.headers.get('range') ? { Range: req.headers.get('range') } : undefined,
  })));
});
