'use strict';

let token = localStorage.getItem('tc_token') || '';
let currentUser = localStorage.getItem('tc_user') || 'admin';
let currentRole = localStorage.getItem('tc_role') || 'user';
let currentPath = '/';
let currentEntries = [];
let sortMode = localStorage.getItem('tc_sort') || 'name_asc';
let viewMode = localStorage.getItem('tc_view') || 'list';
let qrPollTimer = null;
let activePreviewPath = '';
let shareTargetPath = '';
let lastShareCreatedPass = '';
let activePersonFilter = null;
let cachedPeople = [];
let aiPollTimer = null;
const selectedPaths = new Set();

function escHtml(v) {
  return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Resumable priority upload queue state
const uploadQueue = [];
let uploadLoopRunning = false;
let uploadPaused = false;
let uploadHalted = false;
const activeXhrs = new Set();
let activeUploadId = null;

const $ = (id) => document.getElementById(id);

function toast(msg, ms = 3400) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.add('hidden'), ms);
}

function fmtBytes(b) {
  b = Number(b || 0);
  if (b < 1024) return `${b} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let i = -1;
  do { b /= 1024; i++; } while (b >= 1024 && i < units.length - 1);
  return `${b.toFixed(b >= 100 ? 0 : 1)} ${units[i]}`;
}

function fmtSpeed(bps) {
  if (!Number.isFinite(bps) || bps <= 0) return '0 KB/s';
  if (bps < 1024 * 1024) return `${(bps / 1024).toFixed(0)} KB/s`;
  return `${(bps / (1024 * 1024)).toFixed(2)} MB/s`;
}

async function api(url, opts = {}) {
  const headers = Object.assign({}, opts.headers || {});
  if (token) headers.Authorization = `Bearer ${token}`;
  if (opts.json !== undefined) {
    headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(opts.json);
  }
  const res = await fetch(url, { ...opts, headers });
  if (res.status === 401 && url !== '/api/auth/login') {
    signOut();
    throw new Error('Session expired');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function signOut() {
  token = '';
  localStorage.removeItem('tc_token');
  localStorage.removeItem('tc_role');
  $('appView').classList.add('hidden');
  $('loginView').classList.remove('hidden');
}

function extOf(name) {
  const idx = String(name || '').lastIndexOf('.');
  return idx > 0 ? name.slice(idx + 1).toLowerCase() : '';
}

function fmtDuration(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}h ${pad(m)}m` : `${pad(m)}:${pad(r)}`;
}

function iconFor(entry) {
  if (entry.type === 'dir') return entry.path === '/Encrypted' ? '🔐' : '📁';
  const ext = extOf(entry.name);
  if (['mp4', 'mkv', 'mov', 'webm', 'avi', '3gp', 'm4v'].includes(ext)) return '🎬';
  if (['jpg', 'jpeg', 'png', 'gif', 'webp', 'svg', 'bmp', 'heic'].includes(ext)) return '🖼️';
  if (['mp3', 'm4a', 'flac', 'ogg', 'wav', 'aac', 'opus'].includes(ext)) return '🎵';
  if (ext === 'pdf') return '📕';
  if (['doc', 'docx'].includes(ext)) return '📘';
  if (['xls', 'xlsx', 'csv'].includes(ext)) return '📗';
  if (['zip', 'rar', '7z', 'apk'].includes(ext)) return '📦';
  return '📄';
}

function sortEntries(entries) {
  const arr = entries.slice();
  const dirFirst = (a, b) => (a.type === b.type ? 0 : a.type === 'dir' ? -1 : 1);
  arr.sort((a, b) => {
    const df = dirFirst(a, b);
    if (sortMode !== 'type_asc' && df !== 0) return df;
    switch (sortMode) {
      case 'name_desc':
        return b.name.localeCompare(a.name, undefined, { numeric: true, sensitivity: 'base' });
      case 'date_desc':
        return (b.mtime || 0) - (a.mtime || 0) || a.name.localeCompare(b.name);
      case 'date_asc':
        return (a.mtime || 0) - (b.mtime || 0) || a.name.localeCompare(b.name);
      case 'size_desc':
        return (b.size || 0) - (a.size || 0) || a.name.localeCompare(b.name);
      case 'type_asc': {
        if (df !== 0) return df;
        const ea = extOf(a.name) || 'zzz';
        const eb = extOf(b.name) || 'zzz';
        return ea.localeCompare(eb) || a.name.localeCompare(b.name);
      }
      case 'name_asc':
      default:
        return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
    }
  });
  return arr;
}

async function refreshStatus() {
  const st = await api('/api/status');
  currentUser = st.username || currentUser;
  currentRole = st.role || 'user';
  $('userPill').textContent = `User: ${currentUser}`;
  $('usersTabBtn').classList.toggle('hidden', currentRole !== 'admin');

  const tgPill = $('tgPill');
  if (st.tg.authorized) {
    tgPill.textContent = `Telegram: ${st.tg.me?.name || 'Connected'}`;
    tgPill.className = 'pill ok';
    $('tgConnectedBox').classList.remove('hidden');
    $('tgAccountInfo').textContent = `Connected Account: ${st.tg.me?.name || ''} (@${st.tg.me?.username || 'n/a'}, ID: ${st.tg.me?.id || ''}) • Channel: ${st.tg.channel?.title || 'TeleCloud Drive'}`;
    loadChannels().catch(() => {});
  } else {
    tgPill.textContent = 'Telegram: Not Linked';
    tgPill.className = 'pill warn';
    $('tgConnectedBox').classList.add('hidden');
  }

  const qb = $('quotaPauseBanner');
  if (st.tg.quotaPausedUntil && st.tg.quotaPausedUntil > Date.now()) {
    const mins = Math.max(1, Math.ceil((st.tg.quotaPausedUntil - Date.now()) / 60000));
    qb.textContent = `Telegram rate-limit cooldown active (~${mins} min remaining). Uploads will automatically resume afterward.`;
    qb.classList.remove('hidden');
  } else {
    qb.classList.add('hidden');
  }
  if (st.tg.apiId) $('tgApiId').value = st.tg.apiId;

  const vp = $('vaultPill');
  if (!st.vault.enabled) {
    vp.textContent = 'Vault: Not Set';
    vp.className = 'pill';
    $('vaultSetupBox').classList.remove('hidden');
    $('vaultManageBox').classList.add('hidden');
  } else {
    $('vaultSetupBox').classList.add('hidden');
    $('vaultManageBox').classList.remove('hidden');
    $('vaultModeSelect').value = st.vault.encryptionMode || 'vault';
    if (st.vault.unlocked) {
      vp.textContent = `Vault: Unlocked (${st.vault.encryptionMode})`;
      vp.className = 'pill ok';
      $('vaultStatusLine').textContent = `Vault is UNLOCKED (key ${st.vault.keyId}). Mode: ${st.vault.encryptionMode}.`;
      $('vaultUnlockBtn').classList.add('hidden');
      $('vaultLockBtn').classList.remove('hidden');
    } else {
      vp.textContent = 'Vault: Locked';
      vp.className = 'pill warn';
      $('vaultStatusLine').textContent = `Vault is LOCKED (key ${st.vault.keyId}). Enter passphrase or use recovery below.`;
      $('vaultUnlockBtn').classList.remove('hidden');
      $('vaultLockBtn').classList.add('hidden');
    }
    const rec = st.vault.recovery || {};
    const phoneStr = rec.linkedPhone || st.tg.phone || '';
    $('tgOtpPhoneHint').textContent = phoneStr
      ? `Linked Mobile Number: ${phoneStr} (leave blank for Telegram Saved Messages on ${phoneStr})`
      : 'Mobile Number / Telegram OTP target (blank = Saved Messages):';
    if (rec.telegramTarget && !$('tgOtpTarget').value) $('tgOtpTarget').value = rec.telegramTarget;
    $('require2faUnlockChk').checked = Boolean(rec.require2faOnUnlock);
    const parts = [
      rec.recoveryKeyEnabled ? 'Recovery Key: Active' : 'Recovery Key: Off',
      rec.totpEnabled ? 'Authenticator: Linked' : 'Authenticator: Off',
      rec.telegramOtpEnabled ? `Mobile/TG OTP: ${rec.telegramTarget || phoneStr || 'On'}` : 'Mobile/TG OTP: Off',
      rec.emailOtpEnabled ? `Email OTP: ${rec.emailMasked || 'On'}` : 'Email OTP: Off',
    ];
    $('vaultRecoverySummary').textContent = parts.join(' • ');
    $('disableTotpBtn').classList.toggle('hidden', !rec.totpEnabled);
    $('testTgOtpBtn').classList.toggle('hidden', !rec.telegramOtpEnabled);
    $('disableTgOtpBtn').classList.toggle('hidden', !rec.telegramOtpEnabled);
    $('testEmailOtpBtn').classList.toggle('hidden', !rec.emailOtpEnabled);
    $('disableEmailOtpBtn').classList.toggle('hidden', !rec.emailOtpEnabled);
  }

  $('statsPill').textContent = `${st.stats.files} files • ${fmtBytes(st.stats.bytes)}`;
  $('webdavUrlBox').textContent = st.webdavUrl;
  if (st.ai) renderAiStatus(st.ai);
}

function attachDropTarget(el, destFolder) {
  el.ondragover = (ev) => {
    ev.preventDefault();
    ev.dataTransfer.dropEffect = 'move';
    el.classList.add('drop-target-hover');
  };
  el.ondragleave = () => el.classList.remove('drop-target-hover');
  el.ondrop = async (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    el.classList.remove('drop-target-hover');
    const raw = ev.dataTransfer.getData('application/x-telecloud-paths');
    if (!raw) return;
    let paths = [];
    try { paths = JSON.parse(raw); } catch {}
    if (!paths.length) return;
    await movePathsToFolder(paths, destFolder);
  };
}

function renderBreadcrumbs() {
  const el = $('breadcrumbs');
  el.innerHTML = '';
  const parts = currentPath === '/' ? [] : currentPath.split('/').filter(Boolean);
  const addCrumb = (label, target) => {
    const s = document.createElement('span');
    s.className = 'crumb';
    s.textContent = label;
    s.onclick = () => loadDir(target);
    attachDropTarget(s, target);
    el.appendChild(s);
  };
  addCrumb('🏠 Root', '/');
  let acc = '';
  for (const p of parts) {
    const sep = document.createElement('span');
    sep.textContent = '/';
    sep.style.color = 'var(--muted)';
    el.appendChild(sep);
    acc += '/' + p;
    addCrumb(p, acc);
  }
}

function updateBulkBtn() {
  const delBtn = $('bulkDeleteBtn');
  const mvBtn = $('bulkMoveBtn');
  delBtn.classList.toggle('hidden', selectedPaths.size === 0);
  mvBtn.classList.toggle('hidden', selectedPaths.size === 0);
  delBtn.textContent = `🗑️ Delete Selected (${selectedPaths.size})`;
  mvBtn.textContent = `📁 Move Selected (${selectedPaths.size})`;
}

async function toggleEncryptEntry(entry) {
  const nextEnc = !entry.encrypted;
  const label = nextEnc ? 'Encrypt' : 'Decrypt';
  if (!confirm(`${label} "${entry.name}" on Telegram storage?`)) return;
  try {
    toast(`${label}ing ${entry.name}...`);
    await api('/api/fs/set-encrypted', { method: 'POST', json: { path: entry.path, encrypt: nextEnc } });
    toast(`${entry.name} is now ${nextEnc ? 'encrypted 🔒' : 'unencrypted'}`);
    await loadDir(currentPath);
  } catch (err) { toast(err.message, 5000); }
}

const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp', '.avif']);
const VIDEO_EXTS = new Set(['.mp4', '.m4v', '.mkv', '.webm', '.mov', '.avi', '.3gp']);

async function uploadThumbBlob(targetPath, blob) {
  if (!blob || !blob.size) return false;
  const r = await fetch(`/api/fs/thumb?path=${encodeURIComponent(targetPath)}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'image/jpeg' },
    body: blob,
  });
  return r.ok;
}

function canvasToJpegBlob(srcW, srcH, drawFn) {
  return new Promise((resolve) => {
    const maxDim = 320;
    const scale = Math.min(1, maxDim / Math.max(srcW || 1, srcH || 1));
    const w = Math.max(1, Math.round(srcW * scale));
    const h = Math.max(1, Math.round(srcH * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return resolve(null);
    drawFn(ctx, w, h);
    canvas.toBlob((b) => resolve(b), 'image/jpeg', 0.78);
  });
}

async function makeThumbFromUrl(url, isVideo) {
  if (!isVideo) {
    return new Promise((resolve) => {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = async () => resolve(await canvasToJpegBlob(img.naturalWidth, img.naturalHeight, (ctx, w, h) => ctx.drawImage(img, 0, 0, w, h)));
      img.onerror = () => resolve(null);
      img.src = url;
    });
  }
  return new Promise((resolve) => {
    const vid = document.createElement('video');
    vid.crossOrigin = 'anonymous';
    vid.muted = true;
    vid.playsInline = true;
    vid.preload = 'auto';
    const cleanup = () => { try { vid.src = ''; vid.load(); } catch {} };
    const timer = setTimeout(() => { cleanup(); resolve(null); }, 20000);
    let captured = false;
    const captureNow = async () => {
      if (captured) return;
      if (!vid.videoWidth || !vid.videoHeight) return;
      captured = true;
      clearTimeout(timer);
      const blob = await canvasToJpegBlob(vid.videoWidth, vid.videoHeight, (ctx, w, h) => ctx.drawImage(vid, 0, 0, w, h));
      cleanup();
      resolve(blob);
    };
    vid.onloadeddata = () => {
      try {
        const target = Number.isFinite(vid.duration) && vid.duration > 1.5 ? Math.min(1.5, vid.duration * 0.25) : 0.05;
        if (target <= 0.06) captureNow();
        else vid.currentTime = target;
      } catch {
        captureNow().catch(() => { clearTimeout(timer); cleanup(); resolve(null); });
      }
    };
    vid.onseeked = () => { captureNow().catch(() => { clearTimeout(timer); cleanup(); resolve(null); }); };
    vid.onerror = () => { clearTimeout(timer); cleanup(); resolve(null); };
    vid.src = url;
  });
}

async function generateThumbnailBlobFromFile(file) {
  const ext = extOf(file.name);
  const isImg = IMAGE_EXTS.has(ext);
  const isVid = VIDEO_EXTS.has(ext);
  if (!isImg && !isVid) return null;
  const objUrl = URL.createObjectURL(file);
  try {
    return await makeThumbFromUrl(objUrl, isVid);
  } finally {
    URL.revokeObjectURL(objUrl);
  }
}

function renderEntries(entries) {
  currentEntries = entries;
  selectedPaths.clear();
  updateBulkBtn();
  const sorted = sortEntries(entries);
  const list = $('fileList');
  list.innerHTML = '';
  list.className = viewMode === 'grid' ? 'file-table grid-view' : 'file-table';
  $('viewModeBtn').textContent = viewMode === 'grid' ? '☰ List' : '⊞ Grid';

  if (!sorted.length) {
    list.innerHTML = '<div style="padding:28px;text-align:center;color:var(--muted)">This folder is empty.</div>';
    return;
  }

  for (const e of sorted) {
    const canDel = e.path !== '/Encrypted';
    const peopleHint = e.people?.length ? ` • 👤 ${e.people.map((p) => p.name).join(', ')}` : '';
    const attachItemDrag = (el) => {
      if (!canDel) return;
      el.draggable = true;
      el.ondragstart = (ev) => {
        const dragList = selectedPaths.has(e.path) ? [...selectedPaths] : [e.path];
        ev.dataTransfer.setData('application/x-telecloud-paths', JSON.stringify(dragList));
        ev.dataTransfer.effectAllowed = 'move';
      };
    };

    if (viewMode === 'grid') {
      const tile = document.createElement('div');
      tile.className = 'file-tile';
      attachItemDrag(tile);
      if (e.type === 'dir') attachDropTarget(tile, e.path);

      if (canDel) {
        const cbRow = document.createElement('div');
        cbRow.style.display = 'flex';
        cbRow.style.justifyContent = 'flex-start';
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.onchange = () => {
          if (cb.checked) selectedPaths.add(e.path);
          else selectedPaths.delete(e.path);
          updateBulkBtn();
        };
        cbRow.appendChild(cb);
        tile.appendChild(cbRow);
      }

      const top = document.createElement('div');
      top.className = 'tile-top';
      top.onclick = () => (e.type === 'dir' ? loadDir(e.path) : openPreview(e));
      const iconEl = document.createElement('div');
      iconEl.className = 'tile-icon';
      iconEl.textContent = iconFor(e);
      if (e.hasThumb && e.thumbUrl) {
        const img = document.createElement('img');
        img.className = 'tile-thumb';
        img.loading = 'lazy';
        img.alt = e.name;
        img.src = e.thumbUrl;
        img.onerror = () => img.replaceWith(iconEl);
        top.appendChild(img);
      } else {
        top.appendChild(iconEl);
      }
      const nameEl = document.createElement('div');
      nameEl.className = 'tile-name';
      nameEl.title = e.name;
      nameEl.textContent = `${e.name}${e.encrypted ? ' 🔒' : ''}`;
      const metaEl = document.createElement('div');
      metaEl.className = 'tile-meta';
      metaEl.textContent = (e.type === 'dir' ? 'Folder' : `${fmtBytes(e.size)} • ${new Date(e.mtime).toLocaleDateString()}`) + peopleHint;
      top.append(nameEl, metaEl);
      if (e.matchSnippet) {
        const snip = document.createElement('div');
        snip.className = 'tile-meta';
        snip.style.color = 'var(--accent)';
        snip.textContent = e.matchSnippet;
        top.appendChild(snip);
      }

      const btns = document.createElement('div');
      btns.className = 'tile-btns';
      if (e.type === 'file') {
        const bSave = document.createElement('button');
        bSave.textContent = '⬇️';
        bSave.title = 'Save to Device';
        bSave.onclick = () => saveFile(e.path);
        btns.appendChild(bSave);

        const bEnc = document.createElement('button');
        bEnc.textContent = e.encrypted ? '🔓' : '🔒';
        bEnc.title = e.encrypted ? 'Decrypt file' : 'Encrypt file';
        bEnc.onclick = () => toggleEncryptEntry(e);
        btns.appendChild(bEnc);
      }
      const bShare = document.createElement('button');
      bShare.textContent = '🔗';
      bShare.title = 'Share Link';
      bShare.onclick = () => openShareModal(e.path);
      btns.appendChild(bShare);

      if (canDel) {
        const bRen = document.createElement('button');
        bRen.textContent = '✏️';
        bRen.title = 'Rename';
        bRen.onclick = () => renamePrompt(e);
        btns.appendChild(bRen);

        const bMove = document.createElement('button');
        bMove.textContent = '📁';
        bMove.title = 'Move to Folder';
        bMove.onclick = () => openMoveModal([e.path]);
        btns.appendChild(bMove);

        const bDel = document.createElement('button');
        bDel.className = 'danger';
        bDel.textContent = '🗑️';
        bDel.title = 'Delete';
        bDel.onclick = () => deleteItem(e);
        btns.appendChild(bDel);
      }
      tile.append(top, btns);
      list.appendChild(tile);
      continue;
    }

    const row = document.createElement('div');
    row.className = 'file-row';
    attachItemDrag(row);
    if (e.type === 'dir') attachDropTarget(row, e.path);

    const main = document.createElement('div');
    main.className = 'file-main';
    if (canDel) {
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.onclick = (ev) => ev.stopPropagation();
      cb.onchange = () => {
        if (cb.checked) selectedPaths.add(e.path);
        else selectedPaths.delete(e.path);
        updateBulkBtn();
      };
      main.appendChild(cb);
    }
    main.onclick = () => (e.type === 'dir' ? loadDir(e.path) : openPreview(e));
    const iconSpan = document.createElement('span');
    iconSpan.className = 'file-icon';
    iconSpan.textContent = iconFor(e);
    if (e.hasThumb && e.thumbUrl) {
      const img = document.createElement('img');
      img.className = 'row-thumb';
      img.loading = 'lazy';
      img.alt = e.name;
      img.src = e.thumbUrl;
      img.onerror = () => img.replaceWith(iconSpan);
      main.appendChild(img);
    } else {
      main.appendChild(iconSpan);
    }
    const nameSpan = document.createElement('span');
    nameSpan.className = 'file-name';
    nameSpan.textContent = `${e.name}${e.encrypted ? ' 🔒' : ''}`;
    main.append(nameSpan);

    const meta = document.createElement('div');
    meta.className = 'file-meta';
    meta.textContent = (e.type === 'dir' ? 'Folder' : `${fmtBytes(e.size)} • ${new Date(e.mtime).toLocaleDateString()}`) + peopleHint + (e.matchSnippet ? ` • Match: ${e.matchSnippet}` : '');

    const btns = document.createElement('div');
    btns.className = 'row-btns';
    if (e.type === 'file') {
      const bOpen = document.createElement('button');
      bOpen.textContent = '👁️ Open';
      bOpen.onclick = () => openPreview(e);
      btns.appendChild(bOpen);

      const bSave = document.createElement('button');
      bSave.textContent = '⬇️ Save';
      bSave.onclick = () => saveFile(e.path);
      btns.appendChild(bSave);

      const bEnc = document.createElement('button');
      bEnc.textContent = e.encrypted ? '🔓 Decrypt' : '🔒 Encrypt';
      bEnc.onclick = () => toggleEncryptEntry(e);
      btns.appendChild(bEnc);
    }

    const bShare = document.createElement('button');
    bShare.textContent = '🔗 Share';
    bShare.onclick = () => openShareModal(e.path);
    btns.appendChild(bShare);

    if (e.type === 'file') {
      const bAsk = document.createElement('button');
      bAsk.textContent = '✨ Ask';
      bAsk.title = 'Ask Gemini AI about this file';
      bAsk.onclick = () => askGeminiAboutFile(e.path, true);
      btns.appendChild(bAsk);
    }

    if (canDel) {
      const bRen = document.createElement('button');
      bRen.textContent = '✏️ Rename';
      bRen.onclick = () => renamePrompt(e);
      btns.appendChild(bRen);

      const bMove = document.createElement('button');
      bMove.textContent = '📁 Move';
      bMove.onclick = () => openMoveModal([e.path]);
      btns.appendChild(bMove);

      const bDel = document.createElement('button');
      bDel.className = 'danger';
      bDel.textContent = '🗑️ Delete';
      bDel.onclick = () => deleteItem(e);
      btns.appendChild(bDel);
    }

    row.append(main, meta, btns);
    list.appendChild(row);
  }
}

let autoThumbBusy = false;
async function autoFillMissingThumbs(dirPath, entries) {
  if (autoThumbBusy) return;
  const targets = entries.filter((e) => e.type === 'file' && !e.hasThumb && !e.encrypted && (IMAGE_EXTS.has(extOf(e.name)) || VIDEO_EXTS.has(extOf(e.name)))).slice(0, 6);
  if (!targets.length) return;
  autoThumbBusy = true;
  let updated = 0;
  try {
    for (const e of targets) {
      if (currentPath !== dirPath) break;
      try {
        const signed = await api('/api/fs/sign', { method: 'POST', json: { path: e.path } });
        const blob = await makeThumbFromUrl(signed.streamUrl, VIDEO_EXTS.has(extOf(e.name)));
        if (blob && await uploadThumbBlob(e.path, blob)) updated++;
      } catch {}
    }
    if (updated > 0 && currentPath === dirPath) {
      const refreshed = await api(`/api/fs/list?path=${encodeURIComponent(dirPath)}`);
      if (currentPath === dirPath) renderEntries(refreshed.entries);
    }
  } finally {
    autoThumbBusy = false;
  }
}

async function loadDir(dirPath = currentPath) {
  activePersonFilter = null;
  const data = await api(`/api/fs/list?path=${encodeURIComponent(dirPath)}`);
  currentPath = data.path;
  renderBreadcrumbs();
  renderPeopleStrip();
  renderEntries(data.entries);
  autoFillMissingThumbs(data.path, data.entries).catch(() => {});
}

async function openPreview(entry) {
  try {
    const signed = await api('/api/fs/sign', { method: 'POST', json: { path: entry.path } });
    activePreviewPath = entry.path;
    $('previewTitle').textContent = entry.name;
    $('previewAiBox').classList.add('hidden');
    $('previewAiBox').textContent = '';
    $('previewBody').innerHTML = `<iframe class="preview-frame" src="${signed.previewUrl}"></iframe>`;
    $('previewModal').classList.remove('hidden');
  } catch (err) {
    toast(err.message);
  }
}

async function askGeminiAboutFile(filePath, showAlert = false) {
  const q = prompt(`Ask Gemini AI about "${filePath}":\n(Leave empty to summarize or extract key details)`);
  if (q === null) return;
  try {
    toast('Asking Gemini AI...');
    const res = await api('/api/ai/file/ask', {
      method: 'POST',
      json: { path: filePath, question: q },
    });
    if (!showAlert && activePreviewPath === filePath && !$('previewModal').classList.contains('hidden')) {
      $('previewAiBox').textContent = `✨ Gemini (${res.model}):\n${res.answer}`;
      $('previewAiBox').classList.remove('hidden');
    } else {
      alert(`✨ Gemini (${res.model}) on ${filePath}:\n\n${res.answer}`);
    }
  } catch (err) {
    toast(err.message, 5000);
  }
}

async function saveFile(filePath) {
  try {
    const signed = await api('/api/fs/sign', { method: 'POST', json: { path: filePath } });
    window.open(signed.downloadUrl, '_blank');
  } catch (err) {
    toast(err.message);
  }
}

async function renamePrompt(entry) {
  const nextName = prompt(`Rename "${entry.name}" to:`, entry.name);
  if (!nextName) return;
  const clean = nextName.replace(/[\\/]/g, '').trim();
  if (!clean || clean === entry.name) return;
  const parent = entry.path.lastIndexOf('/') <= 0 ? '/' : entry.path.slice(0, entry.path.lastIndexOf('/'));
  const dest = parent === '/' ? `/${clean}` : `${parent}/${clean}`;
  try {
    await api('/api/fs/move', { method: 'POST', json: { from: entry.path, to: dest } });
    toast(`Renamed to ${clean}`);
    await loadDir(currentPath);
  } catch (err) {
    toast(err.message);
  }
}

async function movePathsToFolder(paths, destFolder) {
  const folder = destFolder || '/';
  let moved = 0;
  try {
    for (const src of paths) {
      if (src === '/Encrypted' || src === folder || folder.startsWith(`${src}/`)) continue;
      const name = src.split('/').pop();
      const dest = folder === '/' ? `/${name}` : `${folder}/${name}`;
      if (dest !== src) {
        await api('/api/fs/move', { method: 'POST', json: { from: src, to: dest } });
        moved++;
      }
    }
    toast(moved ? `Moved ${moved} item(s) to ${folder}` : 'Already in destination folder');
    await loadDir(currentPath);
  } catch (err) {
    toast(err.message, 4500);
  }
}

let pendingMovePaths = [];
async function refreshMoveFolderSelect(preferred) {
  const { folders } = await api('/api/fs/folders');
  const sel = $('moveFolderSelect');
  sel.innerHTML = '';
  for (const f of folders) {
    const opt = document.createElement('option');
    opt.value = f;
    opt.textContent = f === '/' ? '🏠 Root (/)' : `📁 ${f}`;
    sel.appendChild(opt);
  }
  if (preferred && folders.includes(preferred)) sel.value = preferred;
  else if (folders.includes(currentPath)) sel.value = currentPath;
}

async function openMoveModal(paths) {
  pendingMovePaths = paths.filter((p) => p !== '/Encrypted');
  if (!pendingMovePaths.length) return toast('No movable items selected');
  $('moveModalTitle').textContent = pendingMovePaths.length === 1
    ? `Move "${pendingMovePaths[0].split('/').pop()}"`
    : `Move ${pendingMovePaths.length} Selected Items`;
  $('moveNewFolderInput').value = '';
  try {
    await refreshMoveFolderSelect(currentPath);
    $('moveModal').classList.remove('hidden');
  } catch (err) {
    toast(err.message);
  }
}

async function deleteItem(entry) {
  if (!confirm(`Delete "${entry.name}" from TeleCloud Drive?`)) return;
  try {
    await api(`/api/fs/item?path=${encodeURIComponent(entry.path)}`, { method: 'DELETE' });
    toast('Deleted');
    await Promise.all([loadDir(currentPath), refreshStatus()]);
  } catch (err) {
    toast(err.message);
  }
}

function putChunkWithProgress(url, blob, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    activeXhrs.add(xhr);
    let lastTime = performance.now();
    let lastLoaded = 0;

    xhr.open('PUT', url, true);
    xhr.setRequestHeader('Authorization', `Bearer ${token}`);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.upload.onprogress = (ev) => {
      if (!ev.lengthComputable) return;
      const now = performance.now();
      const dt = (now - lastTime) / 1000;
      const dBytes = ev.loaded - lastLoaded;
      const bps = dt >= 0.25 ? dBytes / dt : 0;
      if (dt >= 0.25) {
        lastTime = now;
        lastLoaded = ev.loaded;
      }
      onProgress(ev.loaded, bps);
    };
    xhr.onload = () => {
      activeXhrs.delete(xhr);
      if (xhr.status >= 200 && xhr.status < 300) {
        try { resolve(JSON.parse(xhr.responseText || '{}')); } catch { resolve({}); }
      } else {
        let msg = `HTTP ${xhr.status}`;
        try { msg = JSON.parse(xhr.responseText).error || msg; } catch {}
        reject(Object.assign(new Error(msg), { httpStatus: xhr.status }));
      }
    };
    xhr.onerror = () => {
      activeXhrs.delete(xhr);
      reject(new Error('Network interrupted'));
    };
    xhr.onabort = () => {
      activeXhrs.delete(xhr);
      reject(Object.assign(new Error('Upload aborted'), { aborted: true }));
    };
    xhr.send(blob);
  });
}

async function waitWhilePaused() {
  while (uploadPaused && !uploadHalted) {
    await new Promise((r) => setTimeout(r, 250));
  }
}

function enqueueFiles(files, urgent = false) {
  const baseDir = currentPath === '/' ? '' : currentPath;
  const encrypt = Boolean($('encryptUploadToggle')?.checked);
  const jobs = [...files].map((file) => ({
    file,
    targetPath: `${baseDir}/${file.name}`,
    urgent,
    encrypt,
  }));
  if (urgent) {
    uploadQueue.unshift(...jobs);
    toast(`Queued ${jobs.length} urgent file(s) at front!`);
  } else {
    uploadQueue.push(...jobs);
  }
  if (!uploadLoopRunning) processUploadQueue();
}

async function processUploadQueue() {
  uploadLoopRunning = true;
  uploadHalted = false;
  uploadPaused = false;
  const box = $('uploadProgressBox');
  const label = $('uploadLabel');
  const pct = $('uploadPct');
  const speedEl = $('uploadSpeed');
  const queueMeta = $('uploadQueueMeta');
  const fill = $('uploadFill');
  $('pauseUploadBtn').textContent = '⏸️ Pause';
  box.classList.remove('hidden');

  const CHUNK_SIZE = 3 * 1024 * 1024;
  const PARALLEL_LANES = 4;
  while (uploadQueue.length && !uploadHalted) {
    const job = uploadQueue.shift();
    const { file, targetPath, urgent, encrypt } = job;
    activeUploadId = null;
    try {
      label.textContent = `${urgent ? '⚡ URGENT: ' : ''}${encrypt ? '🔒 ' : ''}${file.name} (${fmtBytes(file.size)})`;
      queueMeta.textContent = `Remaining in queue: ${uploadQueue.length}`;
      pct.textContent = '0%';
      fill.style.width = '0%';
      speedEl.textContent = '↑ starting (4x parallel)...';

      const thumbPromise = generateThumbnailBlobFromFile(file).catch(() => null);
      const init = await api('/api/upload/init', {
        method: 'POST',
        json: { path: targetPath, size: file.size, mtime: file.lastModified, mime: file.type, encrypt },
      });
      activeUploadId = init.uploadId;

      const chunkSize = init.chunkSizeHint || CHUNK_SIZE;
      const offsets = [];
      for (let off = 0; off < file.size; off += chunkSize) offsets.push(off);
      if (file.size === 0) offsets.push(0);

      const uploadStartedAt = performance.now();
      let nextIdx = 0;
      let completedBytes = 0;
      let smoothBps = 0;
      const laneLoaded = new Map();
      const laneBps = new Map();

      const updateUiProgress = () => {
        let inFlight = 0;
        let totalBps = 0;
        for (const v of laneLoaded.values()) inFlight += v;
        for (const b of laneBps.values()) totalBps += b;
        if (totalBps > 0) smoothBps = smoothBps > 0 ? smoothBps * 0.65 + totalBps * 0.35 : totalBps;
        const cur = Math.min(file.size, completedBytes + inFlight);
        const pNum = file.size > 0 ? Math.min(100, (cur / file.size) * 100) : 100;
        const elapsedSec = (performance.now() - uploadStartedAt) / 1000;
        const avgBps = elapsedSec > 1 && cur > 0 ? cur / elapsedSec : smoothBps;
        const effBps = smoothBps > 0 ? smoothBps : avgBps;
        const etaSec = effBps > 0 && file.size > cur ? (file.size - cur) / effBps : 0;
        const etaTxt = file.size > cur && effBps > 0 ? ` • ETA ~${fmtDuration(etaSec)}` : '';
        pct.textContent = `${pNum.toFixed(1)}% (${fmtBytes(cur)}/${fmtBytes(file.size)})`;
        queueMeta.textContent = `Elapsed ${fmtDuration(elapsedSec)}${etaTxt}` + (uploadQueue.length ? ` • Remaining in queue: ${uploadQueue.length}` : '');
        fill.style.width = `${Math.round(pNum)}%`;
        if (effBps > 0) speedEl.textContent = `↑ ${fmtSpeed(effBps)}`;
      };

      const runLane = async (laneId) => {
        while (!uploadHalted) {
          await waitWhilePaused();
          if (uploadHalted) return;
          if (nextIdx >= offsets.length) return;
          const off = offsets[nextIdx++];
          const end = Math.min(file.size, off + chunkSize);
          const slice = file.slice(off, end);
          let retries = 0;
          while (!uploadHalted) {
            await waitWhilePaused();
            if (uploadHalted) return;
            try {
              laneLoaded.set(laneId, 0);
              await putChunkWithProgress(
                `/api/upload/${init.uploadId}/chunk?offset=${off}`,
                slice,
                (loaded, bps) => {
                  laneLoaded.set(laneId, loaded);
                  if (bps > 0) laneBps.set(laneId, bps);
                  updateUiProgress();
                },
              );
              laneLoaded.delete(laneId);
              laneBps.delete(laneId);
              completedBytes += (end - off);
              updateUiProgress();
              break;
            } catch (err) {
              laneLoaded.delete(laneId);
              laneBps.delete(laneId);
              if (uploadHalted) return;
              if (err.aborted && uploadPaused) {
                await waitWhilePaused();
                continue;
              }
              if (retries >= 5) throw err;
              retries++;
              speedEl.textContent = `Retrying chunk (${retries}/5)...`;
              await new Promise((r) => setTimeout(r, 1000 * retries));
            }
          }
        }
      };

      const usedLanes = Math.min(init.maxParallelChunks || PARALLEL_LANES, Math.max(1, offsets.length));
      await Promise.all(
        Array.from({ length: usedLanes }, (_, i) => runLane(i)),
      );

      if (uploadHalted) {
        await api(`/api/upload/${init.uploadId}`, { method: 'DELETE' }).catch(() => {});
        break;
      }

      await api(`/api/upload/${init.uploadId}/complete`, { method: 'POST' });
      const thumbBlob = await thumbPromise;
      if (thumbBlob) await uploadThumbBlob(targetPath, thumbBlob).catch(() => {});
      activeUploadId = null;
      toast(`Uploaded ${file.name}`);
      await loadDir(currentPath).catch(() => {});
    } catch (err) {
      if (activeUploadId) await api(`/api/upload/${activeUploadId}`, { method: 'DELETE' }).catch(() => {});
      activeUploadId = null;
      if (!uploadHalted) toast(`Failed ${file.name}: ${err.message}`, 5000);
    }
  }

  uploadQueue.length = 0;
  uploadLoopRunning = false;
  activeUploadId = null;
  box.classList.add('hidden');
  await Promise.all([loadDir(currentPath), refreshStatus()]).catch(() => {});
}

$('pauseUploadBtn').onclick = () => {
  if (!uploadLoopRunning) return;
  uploadPaused = !uploadPaused;
  if (uploadPaused) {
    $('pauseUploadBtn').textContent = '▶️ Resume';
    $('uploadSpeed').textContent = 'Paused';
    for (const x of [...activeXhrs]) x.abort();
  } else {
    $('pauseUploadBtn').textContent = '⏸️ Pause';
    $('uploadSpeed').textContent = 'Resuming...';
  }
};

$('haltUploadBtn').onclick = async () => {
  uploadHalted = true;
  uploadPaused = false;
  uploadQueue.length = 0;
  for (const x of [...activeXhrs]) x.abort();
  if (activeUploadId) {
    await api(`/api/upload/${activeUploadId}`, { method: 'DELETE' }).catch(() => {});
    activeUploadId = null;
  }
  toast('Upload halted');
};

async function openShareModal(path) {
  shareTargetPath = path;
  lastShareCreatedPass = '';
  $('shareModalTitle').textContent = `Share: ${path}`;
  $('shareResultBox').classList.add('hidden');
  $('shareProtectChk').checked = false;
  $('sharePassWrap').classList.add('hidden');
  $('sharePassword').value = '';
  $('copyShareWithPassBtn').classList.add('hidden');
  $('shareModal').classList.remove('hidden');
}

async function loadShares() {
  const data = await api('/api/shares');
  const box = $('sharesList');
  box.innerHTML = '';
  if (!data.shares?.length) {
    box.innerHTML = '<p style="color:var(--muted)">No shared links created yet.</p>';
    return;
  }
  for (const s of data.shares) {
    const row = document.createElement('div');
    row.className = 'file-row';
    const main = document.createElement('div');
    main.innerHTML = `<strong>${s.isDir ? '📁' : '📄'} ${escHtml(s.label)}</strong> <span class="file-meta">(${escHtml(s.path)})</span>
      <div class="file-meta">${s.allowDownload ? '✅ View + Download' : '👁️ View Only (Download Blocked)'}
      ${s.hasPassword ? ' • 🔒 Password' : ''}
      ${s.expiresAt ? ' • Expires ' + new Date(s.expiresAt).toLocaleString() : ' • Never expires'}
      ${s.expired ? ' • EXPIRED' : ''}</div>`;
    const meta = document.createElement('div');
    meta.className = 'code-pill';
    meta.style.maxWidth = '340px';
    meta.textContent = s.shareUrl;
    const btns = document.createElement('div');
    btns.className = 'row-btns';
    const bCopy = document.createElement('button');
    bCopy.textContent = 'Copy';
    bCopy.onclick = async () => { await navigator.clipboard.writeText(s.shareUrl); toast('Share link copied!'); };
    const bOpen = document.createElement('button');
    bOpen.textContent = 'Open';
    bOpen.onclick = () => window.open(s.shareUrl, '_blank');
    const bRev = document.createElement('button');
    bRev.className = 'danger';
    bRev.textContent = 'Revoke';
    bRev.onclick = async () => {
      await api(`/api/shares/${encodeURIComponent(s.token)}`, { method: 'DELETE' });
      toast('Share revoked');
      await loadShares();
    };
    btns.append(bCopy, bOpen, bRev);
    row.append(main, meta, btns);
    box.appendChild(row);
  }
}

async function loadInviteInfo() {
  if (currentRole !== 'admin' || !$('familyInviteCode')) return;
  try {
    const inv = await api('/api/admin/invite');
    $('familyInviteCode').textContent = inv.code || '—';
    if ($('inviteEnabledChk')) $('inviteEnabledChk').checked = Boolean(inv.enabled);
  } catch {}
}

async function loadUsers() {
  if (currentRole !== 'admin') return;
  loadInviteInfo();
  const data = await api('/api/admin/users');
  const box = $('usersList');
  box.innerHTML = '';
  for (const u of data.users || []) {
    const row = document.createElement('div');
    row.className = 'file-row';
    const left = document.createElement('div');
    const modeLabel = u.username === 'admin' ? 'Host Admin' : (u.storageMode === 'shared' ? 'Shared Host Telegram' : 'Own Telegram');
    left.innerHTML = `<strong>👤 ${escHtml(u.username)}</strong> <span class="pill">${escHtml(u.role)}</span> <span class="pill">${escHtml(modeLabel)}</span>`;
    const meta = document.createElement('div');
    meta.className = 'file-meta';
    meta.textContent = `Telegram: ${u.tgAuthorized ? 'Ready' : 'Not linked'}${u.stats ? ` • ${u.stats.files} files (${fmtBytes(u.stats.bytes)})` : ''}`;
    const btns = document.createElement('div');
    btns.className = 'row-btns';
    if (u.username !== 'admin') {
      const bMode = document.createElement('button');
      bMode.textContent = u.storageMode === 'shared' ? 'Switch to Own TG' : 'Use Shared Host TG';
      bMode.onclick = async () => {
        const nextMode = u.storageMode === 'shared' ? 'own' : 'shared';
        await api(`/api/admin/users/${encodeURIComponent(u.username)}/storage-mode`, {
          method: 'POST',
          json: { storageMode: nextMode },
        });
        toast(`${u.username} switched to ${nextMode} Telegram storage`);
        await loadUsers();
      };
      btns.appendChild(bMode);

      const bDel = document.createElement('button');
      bDel.className = 'danger';
      bDel.textContent = 'Delete Account';
      bDel.onclick = async () => {
        if (!confirm(`Delete account "${u.username}" and its cloud index?`)) return;
        await api(`/api/admin/users/${encodeURIComponent(u.username)}`, { method: 'DELETE' });
        toast(`Deleted user ${u.username}`);
        await loadUsers();
      };
      btns.appendChild(bDel);
    }
    row.append(left, meta, btns);
    box.appendChild(row);
  }
}

async function enterApp() {
  $('loginView').classList.add('hidden');
  $('appView').classList.remove('hidden');
  $('sortSelect').value = sortMode;
  await Promise.all([refreshStatus(), loadPeople().catch(() => {}), loadDir('/')]);
}

$('loginForm').onsubmit = async (ev) => {
  ev.preventDefault();
  $('loginErr').classList.add('hidden');
  try {
    const res = await api('/api/auth/login', {
      method: 'POST',
      json: { username: $('loginUser').value, password: $('loginPass').value },
    });
    token = res.token;
    currentUser = res.username || 'admin';
    currentRole = res.role || 'user';
    localStorage.setItem('tc_token', token);
    localStorage.setItem('tc_user', currentUser);
    localStorage.setItem('tc_role', currentRole);
    await enterApp();
  } catch (err) {
    $('loginErr').textContent = err.message;
    $('loginErr').classList.remove('hidden');
  }
};

$('logoutBtn').onclick = signOut;

document.querySelectorAll('.tab-btn').forEach((btn) => {
  btn.onclick = async () => {
    document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    const target = btn.dataset.tab;
    ['driveTab', 'peopleTab', 'sharesTab', 'telegramTab', 'vaultTab', 'backupTab', 'devicesTab', 'usersTab'].forEach((id) => {
      $(id).classList.toggle('hidden', id !== target);
    });
    if (target === 'devicesTab') {
      const p = await api('/api/pair');
      $('pairQrImg').src = p.qrDataUrl;
    } else if (target === 'peopleTab') {
      await loadPeople().catch(() => {});
    } else if (target === 'sharesTab') {
      await loadShares().catch(() => {});
    } else if (target === 'usersTab') {
      await loadUsers().catch(() => {});
    }
  };
});

$('sortSelect').onchange = () => {
  sortMode = $('sortSelect').value;
  localStorage.setItem('tc_sort', sortMode);
  renderEntries(currentEntries);
};

$('viewModeBtn').onclick = () => {
  viewMode = viewMode === 'grid' ? 'list' : 'grid';
  localStorage.setItem('tc_view', viewMode);
  renderEntries(currentEntries);
};

$('newFolderBtn').onclick = async () => {
  const name = prompt('New folder name:');
  if (!name) return;
  try {
    const target = (currentPath === '/' ? '' : currentPath) + '/' + name.trim();
    await api('/api/fs/mkdir', { method: 'POST', json: { path: target } });
    await loadDir(currentPath);
  } catch (err) { toast(err.message); }
};

$('fileInput').onchange = (ev) => {
  if (ev.target.files?.length) enqueueFiles(ev.target.files, false);
  ev.target.value = '';
};

$('urgentFileInput').onchange = (ev) => {
  if (ev.target.files?.length) enqueueFiles(ev.target.files, true);
  ev.target.value = '';
};

let searchT = null;
async function runDriveSearch() {
  const q = $('searchInput').value.trim();
  if (!q) return loadDir(currentPath);
  const ai = $('aiSearchChk')?.checked ? '1' : '0';
  const data = await api(`/api/fs/search?q=${encodeURIComponent(q)}&path=/&deep=1&ai=${ai}`);
  renderEntries(data.entries);
}
$('searchInput').oninput = () => {
  clearTimeout(searchT);
  searchT = setTimeout(() => runDriveSearch().catch((e) => toast(e.message)), 250);
};
$('aiSearchChk').onchange = () => { if ($('searchInput').value.trim()) runDriveSearch().catch((e) => toast(e.message)); };

$('previewCloseBtn').onclick = () => {
  $('previewMenuPop').classList.add('hidden');
  $('previewModal').classList.add('hidden');
  $('previewBody').innerHTML = '';
};
$('previewMenuBtn').onclick = (ev) => {
  ev.stopPropagation();
  $('previewMenuPop').classList.toggle('hidden');
};
document.addEventListener('click', () => {
  const pop = $('previewMenuPop');
  if (pop && !pop.classList.contains('hidden')) pop.classList.add('hidden');
});
$('previewAskAiBtn').onclick = () => { $('previewMenuPop').classList.add('hidden'); if (activePreviewPath) askGeminiAboutFile(activePreviewPath, false); };
$('previewSaveBtn').onclick = () => { $('previewMenuPop').classList.add('hidden'); if (activePreviewPath) saveFile(activePreviewPath); };
$('previewShareBtn').onclick = () => { $('previewMenuPop').classList.add('hidden'); if (activePreviewPath) openShareModal(activePreviewPath); };
$('previewDelBtn').onclick = async () => {
  $('previewMenuPop').classList.add('hidden');
  if (!activePreviewPath) return;
  if (!confirm(`Delete "${activePreviewPath}" permanently?`)) return;
  try {
    await api(`/api/fs/item?path=${encodeURIComponent(activePreviewPath)}`, { method: 'DELETE' });
    $('previewModal').classList.add('hidden');
    $('previewBody').innerHTML = '';
    toast('Deleted');
    await Promise.all([loadDir(currentPath), refreshStatus()]);
  } catch (err) { toast(err.message); }
};

$('moveCloseBtn').onclick = () => $('moveModal').classList.add('hidden');
$('moveCreateFolderBtn').onclick = async () => {
  const clean = $('moveNewFolderInput').value.replace(/[\\/]/g, '').trim();
  if (!clean) return;
  const base = $('moveFolderSelect').value || '/';
  const next = base === '/' ? `/${clean}` : `${base}/${clean}`;
  try {
    await api('/api/fs/mkdir', { method: 'POST', json: { path: next } });
    $('moveNewFolderInput').value = '';
    await refreshMoveFolderSelect(next);
    toast(`Created ${next}`);
  } catch (err) { toast(err.message); }
};
$('confirmMoveBtn').onclick = async () => {
  const dest = $('moveFolderSelect').value || '/';
  $('moveModal').classList.add('hidden');
  await movePathsToFolder(pendingMovePaths, dest);
};
$('bulkMoveBtn').onclick = () => openMoveModal([...selectedPaths]);

$('selectAllBtn').onclick = () => {
  const cbs = [...document.querySelectorAll('#fileList input[type="checkbox"]')];
  const anyUnchecked = cbs.some((c) => !c.checked);
  selectedPaths.clear();
  cbs.forEach((c) => { c.checked = anyUnchecked; });
  if (anyUnchecked) {
    currentEntries.forEach((e) => { if (e.path !== '/Encrypted') selectedPaths.add(e.path); });
  }
  updateBulkBtn();
};

$('bulkDeleteBtn').onclick = async () => {
  const list = [...selectedPaths];
  if (!list.length) return;
  if (!confirm(`Delete ${list.length} selected item(s) permanently?`)) return;
  try {
    await api('/api/fs/delete-batch', { method: 'POST', json: { paths: list } });
    toast(`Deleted ${list.length} item(s)`);
    await Promise.all([loadDir(currentPath), refreshStatus()]);
  } catch (err) { toast(err.message, 5000); }
};

// Public share modal handlers
$('shareCloseBtn').onclick = () => $('shareModal').classList.add('hidden');
$('refreshSharesBtn').onclick = () => loadShares().catch((e) => toast(e.message));
$('shareProtectChk').onchange = () => {
  $('sharePassWrap').classList.toggle('hidden', !$('shareProtectChk').checked);
};
$('genSharePassBtn').onclick = () => {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
  let pw = '';
  for (let i = 0; i < 10; i++) pw += chars[Math.floor(Math.random() * chars.length)];
  $('sharePassword').value = pw;
};
$('createShareBtn').onclick = async () => {
  try {
    const pw = $('shareProtectChk').checked ? $('sharePassword').value : '';
    if ($('shareProtectChk').checked && !pw.trim()) {
      return toast('Enter a share password or click Random');
    }
    const res = await api('/api/shares', {
      method: 'POST',
      json: {
        path: shareTargetPath,
        allowDownload: $('shareMode').value === 'dl',
        expiresInHours: Number($('shareExpiry').value || 0),
        password: pw,
      },
    });
    lastShareCreatedPass = pw;
    $('shareUrlOut').textContent = res.share.shareUrl;
    $('shareResultBox').classList.remove('hidden');
    $('copyShareWithPassBtn').classList.toggle('hidden', !pw);
    toast('Public share link created!');
  } catch (err) { toast(err.message, 4500); }
};
$('copyShareUrlBtn').onclick = async () => {
  await navigator.clipboard.writeText($('shareUrlOut').textContent);
  toast('Share URL copied!');
};
$('copyShareWithPassBtn').onclick = async () => {
  const txt = `Link: ${$('shareUrlOut').textContent}\nPassword: ${lastShareCreatedPass}`;
  await navigator.clipboard.writeText(txt);
  toast('Share URL & password copied!');
};

// Telegram handlers
$('saveTgKeysBtn').onclick = async () => {
  try {
    await api('/api/tg/credentials', {
      method: 'POST',
      json: { apiId: $('tgApiId').value.trim(), apiHash: $('tgApiHash').value.trim() },
    });
    toast('Telegram API keys saved & validated!');
    await refreshStatus();
  } catch (err) { toast(err.message, 5000); }
};

$('qrStartBtn').onclick = async () => {
  try {
    clearInterval(qrPollTimer);
    const st = await api('/api/tg/qr-start', { method: 'POST' });
    $('qrWrap').classList.remove('hidden');
    if (st.qrDataUrl) $('qrImg').src = st.qrDataUrl;
    qrPollTimer = setInterval(async () => {
      try {
        const p = await api('/api/tg/qr-poll');
        if (p.qrDataUrl) $('qrImg').src = p.qrDataUrl;
        if (p.status === 'need_password') {
          clearInterval(qrPollTimer);
          $('twoFaBox').classList.remove('hidden');
          $('qrStatusText').textContent = 'QR scanned! Enter your Telegram 2FA password below.';
        } else if (p.status === 'authorized' || p.authorized) {
          clearInterval(qrPollTimer);
          $('qrWrap').classList.add('hidden');
          toast('Secondary Telegram account connected!');
          await Promise.all([refreshStatus(), loadDir('/')]);
        } else if (p.status === 'error') {
          clearInterval(qrPollTimer);
          $('qrStatusText').textContent = `Error: ${p.error}`;
        }
      } catch {}
    }, 2500);
  } catch (err) { toast(err.message, 5000); }
};

$('sendCodeBtn').onclick = async () => {
  try {
    await api('/api/tg/phone-start', { method: 'POST', json: { phone: $('tgPhone').value.trim() } });
    $('codeBox').classList.remove('hidden');
    toast('Verification code sent in Telegram');
  } catch (err) { toast(err.message, 5000); }
};

$('verifyCodeBtn').onclick = async () => {
  try {
    const r = await api('/api/tg/phone-verify', { method: 'POST', json: { code: $('tgCode').value.trim() } });
    if (r.needPassword) {
      $('twoFaBox').classList.remove('hidden');
      toast('Enter Telegram 2FA password');
    } else {
      toast('Telegram account linked!');
      await Promise.all([refreshStatus(), loadDir('/')]);
    }
  } catch (err) { toast(err.message, 5000); }
};

$('verify2faBtn').onclick = async () => {
  try {
    await api('/api/tg/2fa', { method: 'POST', json: { password: $('tg2faPass').value } });
    $('twoFaBox').classList.add('hidden');
    toast('Telegram 2FA verified & linked!');
    await Promise.all([refreshStatus(), loadDir('/')]);
  } catch (err) { toast(err.message, 5000); }
};

$('tgLogoutBtn').onclick = async () => {
  if (!confirm('Unlink this Telegram storage session?')) return;
  await api('/api/tg/logout', { method: 'POST' });
  toast('Telegram session unlinked');
  await refreshStatus();
};

async function loadChannels() {
  const res = await api('/api/tg/channels');
  const sel = $('tgChannelSelect');
  sel.innerHTML = '';
  for (const ch of res.channels || []) {
    const opt = document.createElement('option');
    opt.value = ch.id;
    opt.textContent = `${ch.title}${ch.isCurrent ? ' (Active)' : ''}`;
    if (ch.isCurrent) opt.selected = true;
    sel.appendChild(opt);
  }
}

$('refreshChannelsBtn').onclick = async () => {
  try { await loadChannels(); toast('Channels refreshed'); } catch (err) { toast(err.message); }
};

$('useChannelBtn').onclick = async () => {
  const channelId = $('tgChannelSelect').value;
  if (!channelId) return;
  try {
    await api('/api/tg/channel', { method: 'POST', json: { channelId } });
    toast('Switched Telegram storage channel!');
    await Promise.all([refreshStatus(), loadDir('/')]);
  } catch (err) { toast(err.message, 5000); }
};

$('createChannelBtn').onclick = async () => {
  const title = $('newChannelTitle').value.trim();
  if (!title) return toast('Enter a channel name');
  try {
    await api('/api/tg/channel', { method: 'POST', json: { createTitle: title } });
    $('newChannelTitle').value = '';
    toast(`Created and linked private channel "${title}"!`);
    await Promise.all([refreshStatus(), loadDir('/')]);
  } catch (err) { toast(err.message, 5000); }
};

// Vault & Recovery handlers
$('vaultSetupBtn').onclick = async () => {
  try {
    await api('/api/vault/setup', {
      method: 'POST',
      json: { password: $('vaultNewPass').value, mode: $('vaultSetupMode').value },
    });
    $('vaultNewPass').value = '';
    toast('Encryption vault enabled and unlocked!');
    await refreshStatus();
  } catch (err) { toast(err.message, 4500); }
};

$('vaultUnlockBtn').onclick = async () => {
  try {
    const methodSel = $('vaultUnlock2faMethod').value;
    const codeVal = $('vaultUnlock2faCode').value.trim();
    const res = await api('/api/vault/unlock', {
      method: 'POST',
      json: {
        password: $('vaultUnlockPass').value,
        twoFactorMethod: codeVal ? methodSel : undefined,
        twoFactorCode: codeVal || undefined,
      },
    });
    if (res.need2fa) {
      const sel = $('vaultUnlock2faMethod');
      sel.innerHTML = '';
      for (const m of res.methods || []) {
        const o = document.createElement('option');
        o.value = m;
        o.textContent = m === 'totp' ? 'Authenticator App' : m === 'telegram' ? 'Telegram OTP (No Carrier SMS)' : 'Email OTP';
        sel.appendChild(o);
      }
      const toggleSend = async (autoSend = false) => {
        const m = sel.value;
        $('sendUnlockOtpBtn').classList.toggle('hidden', m !== 'telegram' && m !== 'email');
        if (autoSend && (m === 'telegram' || m === 'email')) {
          try {
            const r = await api('/api/vault/recovery/send-otp', {
              method: 'POST',
              json: { method: m, purpose: 'unlock' },
            });
            toast(`2FA OTP sent to ${r.sentTo} (check Telegram Saved Messages/DM)`);
          } catch (e) { toast(e.message, 4500); }
        }
      };
      sel.onchange = () => toggleSend(true);
      await toggleSend(true);
      $('vaultUnlock2faBox').classList.remove('hidden');
      toast('Enter your 2FA verification code to finish unlocking Vault');
      return;
    }
    $('vaultUnlockPass').value = '';
    $('vaultUnlock2faCode').value = '';
    $('vaultUnlock2faBox').classList.add('hidden');
    toast('Vault unlocked');
    await refreshStatus();
  } catch (err) { toast(err.message, 4500); }
};

$('sendUnlockOtpBtn').onclick = async () => {
  try {
    const r = await api('/api/vault/recovery/send-otp', {
      method: 'POST',
      json: { method: $('vaultUnlock2faMethod').value, purpose: 'unlock' },
    });
    toast(`2FA OTP sent to ${r.sentTo}!`);
  } catch (err) { toast(err.message, 5000); }
};

$('require2faUnlockChk').onchange = async () => {
  try {
    await api('/api/vault/recovery/require-2fa', {
      method: 'POST',
      json: { enabled: $('require2faUnlockChk').checked },
    });
    toast($('require2faUnlockChk').checked ? '2FA required on Vault unlock!' : '2FA unlock requirement turned off');
    await refreshStatus();
  } catch (err) {
    $('require2faUnlockChk').checked = !$('require2faUnlockChk').checked;
    toast(err.message, 5000);
  }
};

$('vaultLockBtn').onclick = async () => {
  await api('/api/vault/lock', { method: 'POST' });
  toast('Vault locked');
  await refreshStatus();
};

$('vaultSaveModeBtn').onclick = async () => {
  try {
    await api('/api/vault/mode', { method: 'POST', json: { mode: $('vaultModeSelect').value } });
    toast('Encryption scope updated');
    await refreshStatus();
  } catch (err) { toast(err.message); }
};

$('genRecoveryKeyBtn').onclick = async () => {
  try {
    const r = await api('/api/vault/recovery/key', { method: 'POST', json: {} });
    $('recoveryKeyOut').textContent = `SAVE THIS OFFLINE: ${r.recoveryKey}`;
    $('recoveryKeyOut').classList.remove('hidden');
    toast('Recovery Key generated! Save it safely offline.');
    await refreshStatus();
  } catch (err) { toast(err.message, 5000); }
};

$('initTotpBtn').onclick = async () => {
  try {
    const r = await api('/api/vault/recovery/totp/init', { method: 'POST', json: {} });
    $('totpQrImg').src = r.qrDataUrl;
    $('totpSecretText').textContent = `Manual Secret: ${r.secret}`;
    $('totpSetupBox').classList.remove('hidden');
  } catch (err) { toast(err.message, 5000); }
};

$('confirmTotpBtn').onclick = async () => {
  try {
    await api('/api/vault/recovery/totp/confirm', {
      method: 'POST',
      json: { code: $('totpConfirmCode').value.trim() },
    });
    $('totpConfirmCode').value = '';
    $('totpSetupBox').classList.add('hidden');
    toast('Authenticator App linked for Vault recovery!');
    await refreshStatus();
  } catch (err) { toast(err.message, 5000); }
};

$('enableTgOtpBtn').onclick = async () => {
  try {
    await api('/api/vault/recovery/telegram', {
      method: 'POST',
      json: { enabled: true, target: $('tgOtpTarget').value.trim() },
    });
    toast('Mobile / Telegram OTP enabled!');
    await refreshStatus();
  } catch (err) { toast(err.message, 5000); }
};
$('testTgOtpBtn').onclick = async () => {
  try {
    const r = await api('/api/vault/recovery/send-otp', { method: 'POST', json: { method: 'telegram', purpose: 'recovery' } });
    toast(`Test OTP sent to ${r.sentTo}!`);
  } catch (err) { toast(err.message, 5000); }
};
$('testEmailOtpBtn').onclick = async () => {
  try {
    const r = await api('/api/vault/recovery/send-otp', { method: 'POST', json: { method: 'email', purpose: 'recovery' } });
    toast(`Test OTP emailed to ${r.sentTo}!`);
  } catch (err) { toast(err.message, 5000); }
};
$('disableTgOtpBtn').onclick = async () => {
  await api('/api/vault/recovery/disable', { method: 'POST', json: { method: 'telegram' } });
  toast('Telegram OTP disabled');
  await refreshStatus();
};
$('disableTotpBtn').onclick = async () => {
  await api('/api/vault/recovery/disable', { method: 'POST', json: { method: 'totp' } });
  toast('Authenticator unlinked');
  await refreshStatus();
};

$('saveEmailOtpBtn').onclick = async () => {
  try {
    await api('/api/vault/recovery/email', {
      method: 'POST',
      json: {
        enabled: true,
        smtpHost: $('smtpHost').value.trim(),
        smtpPort: Number($('smtpPort').value || 465),
        smtpUser: $('smtpUser').value.trim(),
        smtpPass: $('smtpPass').value,
        to: $('smtpTo').value.trim() || $('smtpUser').value.trim(),
      },
    });
    toast('Email OTP recovery configured!');
    await refreshStatus();
  } catch (err) { toast(err.message, 5000); }
};
$('presetGmailBtn').onclick = () => {
  $('smtpHost').value = 'smtp.gmail.com';
  $('smtpPort').value = '465';
  if ($('smtpUser').value.trim() && !$('smtpTo').value.trim()) $('smtpTo').value = $('smtpUser').value.trim();
  toast('Applied Gmail SSL preset (use 16-char Google App Password)');
};
$('presetOutlookBtn').onclick = () => {
  $('smtpHost').value = 'smtp-mail.outlook.com';
  $('smtpPort').value = '587';
  if ($('smtpUser').value.trim() && !$('smtpTo').value.trim()) $('smtpTo').value = $('smtpUser').value.trim();
  toast('Applied Outlook STARTTLS preset');
};
$('presetYahooBtn').onclick = () => {
  $('smtpHost').value = 'smtp.mail.yahoo.com';
  $('smtpPort').value = '465';
  if ($('smtpUser').value.trim() && !$('smtpTo').value.trim()) $('smtpTo').value = $('smtpUser').value.trim();
  toast('Applied Yahoo SSL preset');
};
$('smtpUser').addEventListener('blur', () => {
  if ($('smtpUser').value.trim() && !$('smtpTo').value.trim()) {
    $('smtpTo').value = $('smtpUser').value.trim();
  }
});

// Thumbnails, Deep Doc Search & Gemini People AI
$('deepSearchIndexBtn').onclick = async () => {
  try {
    const st = await api('/api/search/index', { method: 'POST', json: { force: false } });
    const tot = st.state?.total || 0;
    toast(tot ? `Indexing words inside ${tot} document(s) in background...` : `Search index up to date (${st.indexedCount} indexed).`);
  } catch (err) { toast(err.message, 4500); }
};

$('genThumbsBtn').onclick = async () => {
  const candidates = currentEntries.filter((e) => e.type === 'file' && !e.hasThumb && (IMAGE_EXTS.has(extOf(e.name)) || VIDEO_EXTS.has(extOf(e.name))));
  if (!candidates.length) return toast('All photos & videos in this folder already have thumbnails!');
  let done = 0;
  toast(`Generating ${candidates.length} thumbnail(s)...`);
  for (const e of candidates) {
    try {
      const signed = await api('/api/fs/sign', { method: 'POST', json: { path: e.path } });
      const blob = await makeThumbFromUrl(signed.streamUrl, VIDEO_EXTS.has(extOf(e.name)));
      if (blob && await uploadThumbBlob(e.path, blob)) done++;
    } catch {}
  }
  toast(`Generated ${done}/${candidates.length} thumbnail(s)`);
  await loadDir(currentPath);
};

function renderAiStatus(ai) {
  const on = ai.enabled !== false;
  if ($('aiEnabledChk')) $('aiEnabledChk').checked = on;
  $('aiKeyStatusBadge').textContent = `${on ? '🟢 ON' : '🔴 OFF'} • ` + (ai.hasKey ? `Saved: ${ai.keyMasked}` : 'No Key');
  if (ai.model) $('aiGeminiModel').value = ai.model;
  const sp = ai.scanProgress || {};
  const box = $('aiScanStatusBox');
  if (sp.running) {
    box.classList.remove('hidden');
    box.textContent = `Scanning ${sp.done}/${sp.total}: ${sp.currentPath || '...'}${sp.lastError ? ` (Last note: ${sp.lastError})` : ''}`;
    if (!aiPollTimer) {
      aiPollTimer = setInterval(async () => {
        try {
          const st = await api('/api/ai/status');
          renderAiStatus(st);
          if (!st.scanProgress?.running) {
            clearInterval(aiPollTimer);
            aiPollTimer = null;
            await loadPeople();
            toast('AI person scan complete!');
          }
        } catch {}
      }, 2000);
    }
  } else if (sp.total > 0) {
    box.classList.remove('hidden');
    box.textContent = `Last scan: ${sp.done}/${sp.total} media scanned • ${ai.personCount} person(s) found.${sp.lastError ? ` Note: ${sp.lastError}` : ''}`;
  }
}

const faceCropCache = new Map();
const avatarUploadDone = new Set();

function cropFaceToDataUrl(imgUrl, box, { uploadPersonId = '', hasAvatar = false, pad = 0.28 } = {}) {
  const validBox = Array.isArray(box) && box.length === 4 && (box[2] > box[0]) && (box[3] > box[1]);
  if (!validBox || hasAvatar || !imgUrl) return Promise.resolve(imgUrl);
  const key = `${uploadPersonId || imgUrl}|${box.join(',')}`;
  if (faceCropCache.has(key)) return Promise.resolve(faceCropCache.get(key));

  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      try {
        const w = img.naturalWidth || img.width;
        const h = img.naturalHeight || img.height;
        const [ymin, xmin, ymax, xmax] = box;
        const bx = (xmin / 1000) * w;
        const by = (ymin / 1000) * h;
        const bw = ((xmax - xmin) / 1000) * w;
        const bh = ((ymax - ymin) / 1000) * h;
        const side = Math.min(Math.max(w, h), Math.max(bw, bh) * (1 + pad * 2));
        const cx = bx + bw / 2;
        const cy = by + bh / 2;
        const sx = Math.max(0, Math.min(w - Math.min(side, w), cx - side / 2));
        const sy = Math.max(0, Math.min(h - Math.min(side, h), cy - side / 2));
        const sw = Math.min(side, w - sx);
        const sh = Math.min(side, h - sy);
        const c = document.createElement('canvas');
        c.width = 160;
        c.height = 160;
        const ctx = c.getContext('2d');
        ctx.drawImage(img, sx, sy, sw, sh, 0, 0, 160, 160);
        const dataUrl = c.toDataURL('image/jpeg', 0.86);
        faceCropCache.set(key, dataUrl);
        resolve(dataUrl);
        if (uploadPersonId && !hasAvatar && !avatarUploadDone.has(uploadPersonId)) {
          avatarUploadDone.add(uploadPersonId);
          c.toBlob((blob) => {
            if (!blob || blob.size > 200 * 1024) return;
            fetch(`/api/ai/people/${encodeURIComponent(uploadPersonId)}/avatar`, {
              method: 'POST',
              headers: { 'Content-Type': 'image/jpeg', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
              body: blob,
            }).catch(() => {});
          }, 'image/jpeg', 0.86);
        }
      } catch {
        resolve(imgUrl);
      }
    };
    img.onerror = () => resolve(imgUrl);
    img.src = imgUrl;
  });
}

function renderPeopleStrip() {
  const strip = $('peopleStrip');
  if (!cachedPeople.length) {
    strip.classList.add('hidden');
    strip.innerHTML = '';
    return;
  }
  strip.classList.remove('hidden');
  strip.innerHTML = '';
  const allBtn = document.createElement('button');
  allBtn.className = `person-chip${!activePersonFilter ? ' active' : ''}`;
  allBtn.textContent = 'All Files';
  allBtn.onclick = () => { activePersonFilter = null; loadDir(currentPath); };
  strip.appendChild(allBtn);

  if (activePersonFilter) {
    const active = cachedPeople.find((x) => x.id === activePersonFilter);
    if (active) {
      const ban = document.createElement('span');
      ban.className = 'person-filter-banner';
      const txt = document.createElement('span');
      txt.textContent = `Showing: ${active.name} (${active.count})`;
      const ren = document.createElement('button');
      ren.textContent = 'Rename';
      ren.style.cssText = 'padding:2px 7px;font-size:11px';
      ren.onclick = async () => {
        const next = prompt(`Name for "${active.name}":`, active.unnamed ? '' : active.name);
        if (!next || !next.trim()) return;
        await api(`/api/ai/people/${encodeURIComponent(active.id)}/rename`, { method: 'POST', json: { name: next.trim() } });
        toast(`Renamed to ${next.trim()}`);
        await loadPeople();
      };
      const clp = document.createElement('button');
      clp.textContent = '🎬 Clip';
      clp.style.cssText = 'padding:2px 7px;font-size:11px';
      clp.onclick = async () => {
        const res = await api(`/api/ai/people?personId=${encodeURIComponent(active.id)}`);
        openClipModal(res.files || [], `${active.name}_Reel`);
      };
      ban.append(txt, ren, clp);
      strip.appendChild(ban);
    }
  }

  for (const p of cachedPeople.slice(0, 40)) {
    const chip = document.createElement('button');
    chip.className = `person-chip${activePersonFilter === p.id ? ' active' : ''}`;
    chip.onclick = () => filterByPerson(p.id);
    const img = document.createElement('img');
    img.className = 'person-avatar';
    img.src = p.avatarUrl;
    img.alt = p.name;
    img.onerror = () => { img.style.display = 'none'; };
    cropFaceToDataUrl(p.avatarUrl, p.sampleBox, { uploadPersonId: p.id, hasAvatar: Boolean(p.hasAvatar) }).then((u) => { img.src = u; });
    const lbl = document.createElement('span');
    lbl.textContent = `${p.unnamed ? `? ${p.name}` : p.name} (${p.count})`;
    chip.append(img, lbl);
    strip.appendChild(chip);
  }
}

function renderPeopleGrid() {
  const grid = $('peopleGrid');
  const srcSel = $('mergeSourceSelect');
  const dstSel = $('mergeTargetSelect');
  const showUnnamed = $('showUnnamedPeopleChk') ? $('showUnnamedPeopleChk').checked : true;
  grid.innerHTML = '';
  srcSel.innerHTML = '';
  dstSel.innerHTML = '';
  if (!cachedPeople.length) {
    grid.innerHTML = '<p style="color:var(--muted)">No people detected yet. Generate thumbnails and click "Scan Media for People".</p>';
    return;
  }
  for (const p of cachedPeople) {
    for (const sel of [srcSel, dstSel]) {
      const o = document.createElement('option');
      o.value = p.id;
      o.textContent = `${p.name} (${p.count})`;
      sel.appendChild(o);
    }
  }
  const visible = showUnnamed ? cachedPeople : cachedPeople.filter((p) => !p.unnamed);
  if (!visible.length) {
    grid.innerHTML = '<p style="color:var(--muted)">No named people yet. Check "Show unnamed faces" to add names.</p>';
    return;
  }
  for (const p of visible) {
    const card = document.createElement('div');
    card.className = `person-card${p.unnamed ? ' unnamed' : ''}`;
    const img = document.createElement('img');
    img.src = p.avatarUrl;
    img.alt = p.name;
    img.style.cursor = 'pointer';
    img.title = `Click to view all media of ${p.name}`;
    img.onclick = () => filterByPerson(p.id);
    cropFaceToDataUrl(p.avatarUrl, p.sampleBox, { uploadPersonId: p.id, hasAvatar: Boolean(p.hasAvatar) }).then((u) => { img.src = u; });
    const title = document.createElement('strong');
    title.textContent = p.unnamed ? `Add name (${p.name})` : p.name;
    if (p.unnamed) title.style.color = 'var(--accent)';
    const meta = document.createElement('span');
    meta.style.fontSize = '12px';
    meta.style.color = 'var(--muted)';
    meta.textContent = `${p.count} photo/video(s)`;
    const btnRow = document.createElement('div');
    btnRow.style.cssText = 'display:flex;gap:5px;flex-wrap:wrap;justify-content:center';
    const bView = document.createElement('button');
    bView.textContent = 'View';
    bView.style.cssText = 'padding:4px 8px;font-size:12px';
    bView.onclick = () => filterByPerson(p.id);
    const bClip = document.createElement('button');
    bClip.textContent = '🎬';
    bClip.title = 'Create Highlight Clip';
    bClip.style.cssText = 'padding:4px 8px;font-size:12px';
    bClip.onclick = async () => {
      const res = await api(`/api/ai/people?personId=${encodeURIComponent(p.id)}`);
      openClipModal(res.files || [], `${p.name}_Reel`);
    };
    const bRename = document.createElement('button');
    bRename.textContent = p.unnamed ? 'Name' : 'Rename';
    bRename.style.cssText = 'padding:4px 8px;font-size:12px';
    bRename.onclick = async () => {
      const next = prompt(`Name for "${p.name}":`, p.unnamed ? '' : p.name);
      if (!next || !next.trim()) return;
      await api(`/api/ai/people/${encodeURIComponent(p.id)}/rename`, { method: 'POST', json: { name: next.trim() } });
      toast(`Renamed to ${next.trim()}`);
      await loadPeople();
    };
    const bDel = document.createElement('button');
    bDel.textContent = '✕';
    bDel.title = 'Remove person cluster';
    bDel.style.cssText = 'padding:4px 7px;font-size:11px;color:#fca5a5';
    bDel.onclick = async () => {
      if (!confirm(`Remove "${p.name}" face group? (Does NOT delete any photo/video.)`)) return;
      await api(`/api/ai/people/${encodeURIComponent(p.id)}`, { method: 'DELETE' });
      toast(`Removed ${p.name}`);
      await loadPeople();
    };
    btnRow.append(bView, bClip, bRename, bDel);
    card.append(img, title, meta, btnRow);
    grid.appendChild(card);
  }
}

async function loadPeople() {
  const res = await api('/api/ai/people');
  cachedPeople = res.people || [];
  renderPeopleStrip();
  renderPeopleGrid();
}

async function filterByPerson(personId) {
  const res = await api(`/api/ai/people?personId=${encodeURIComponent(personId)}`);
  activePersonFilter = personId;
  // Switch back to Drive tab to show filtered results
  document.querySelectorAll('.tab-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === 'driveTab'));
  ['driveTab', 'peopleTab', 'sharesTab', 'telegramTab', 'vaultTab', 'backupTab', 'devicesTab', 'usersTab'].forEach((id) => {
    $(id).classList.toggle('hidden', id !== 'driveTab');
  });
  renderPeopleStrip();
  renderEntries(res.files || []);
}

$('saveAiConfigBtn').onclick = async () => {
  try {
    const keyVal = $('aiGeminiKey').value.trim();
    const body = { model: $('aiGeminiModel').value, enabled: Boolean($('aiEnabledChk')?.checked) };
    if (keyVal) body.apiKey = keyVal;
    const st = await api('/api/ai/config', { method: 'POST', json: body });
    $('aiGeminiKey').value = '';
    renderAiStatus(st);
    toast(`Gemini AI saved (${st.enabled ? 'ENABLED' : 'DISABLED'})!`);
  } catch (err) { toast(err.message, 4500); }
};
$('aiEnabledChk').onchange = async () => {
  try {
    const st = await api('/api/ai/config', { method: 'POST', json: { enabled: $('aiEnabledChk').checked } });
    renderAiStatus(st);
    toast(st.enabled ? 'Gemini AI Access enabled' : 'Gemini AI Access paused (API key preserved)');
  } catch (err) { toast(err.message, 4500); }
};
$('scanPeopleBtn').onclick = async () => {
  try {
    const st = await api('/api/ai/scan', { method: 'POST', json: { force: false } });
    renderAiStatus(st);
    toast('Started Gemini AI scan in background!');
  } catch (err) { toast(err.message, 5000); }
};
if ($('autoMergePeopleBtn')) {
  $('autoMergePeopleBtn').onclick = async () => {
    try {
      const st = await api('/api/ai/people/automerge', { method: 'POST', json: {} });
      renderAiStatus(st);
      toast('Started Smart Duplicate Face Merge in background!');
    } catch (err) { toast(err.message, 5000); }
  };
}
if ($('showUnnamedPeopleChk')) {
  $('showUnnamedPeopleChk').onchange = () => renderPeopleGrid();
}
$('refreshPeopleBtn').onclick = () => loadPeople().catch((e) => toast(e.message));
$('mergePeopleBtn').onclick = async () => {
  try {
    await api('/api/ai/people/merge', {
      method: 'POST',
      json: { sourceId: $('mergeSourceSelect').value, targetId: $('mergeTargetSelect').value },
    });
    toast('People merged!');
    await loadPeople();
  } catch (err) { toast(err.message, 4500); }
};

let photoPeopleTargetPath = '';
async function openPhotoPeopleModal(filePath) {
  photoPeopleTargetPath = filePath;
  $('photoPeopleTitle').textContent = `People in ${filePath.split('/').pop()}`;
  $('photoPeopleList').innerHTML = '<p style="color:var(--muted)">Loading detected faces...</p>';
  $('photoPeopleModal').classList.remove('hidden');
  try {
    if (!cachedPeople.length) await loadPeople();
    const cur = await api(`/api/ai/file/people?path=${encodeURIComponent(filePath)}`);
    renderPhotoPeopleList(cur.people || [], cur.thumbUrl || '');
  } catch (err) {
    $('photoPeopleList').textContent = err.message;
  }
}

function renderPhotoPeopleList(ppl, thumbUrl) {
  const wrap = $('photoPeopleList');
  wrap.innerHTML = '';
  if (!ppl.length) {
    wrap.innerHTML = '<p style="color:var(--muted);font-size:13px">No faces tagged yet. Click "Re-detect Faces" or add a name below.</p>';
    return;
  }
  for (const p of ppl) {
    const row = document.createElement('div');
    row.className = 'face-edit-row';
    const img = document.createElement('img');
    img.className = 'face-crop-thumb';
    img.src = thumbUrl || p.avatarUrl;
    if (thumbUrl && p.box) {
      cropFaceToDataUrl(thumbUrl, p.box, { pad: 0.3 }).then((u) => { img.src = u; });
    } else if (p.avatarUrl) {
      cropFaceToDataUrl(p.avatarUrl, p.sampleBox, { uploadPersonId: p.id, hasAvatar: Boolean(p.hasAvatar) }).then((u) => { img.src = u; });
    }
    const info = document.createElement('div');
    info.style.cssText = 'flex:1;min-width:0;display:flex;flex-direction:column;gap:6px';
    const nameLbl = document.createElement('strong');
    nameLbl.textContent = p.unnamed ? `${p.name} (unnamed)` : p.name;
    const controls = document.createElement('div');
    controls.style.cssText = 'display:flex;gap:6px;flex-wrap:wrap;align-items:center';
    const nameInp = document.createElement('input');
    nameInp.type = 'text';
    nameInp.placeholder = 'Fix name...';
    nameInp.value = p.unnamed ? '' : p.name;
    nameInp.style.cssText = 'flex:1;min-width:110px;padding:4px 8px;font-size:12px';
    const pickSel = document.createElement('select');
    pickSel.style.cssText = 'max-width:150px;padding:4px;font-size:12px';
    const emptyOpt = document.createElement('option');
    emptyOpt.value = '';
    emptyOpt.textContent = 'Or switch to...';
    pickSel.appendChild(emptyOpt);
    for (const kp of cachedPeople.filter((x) => x.id !== p.id && !x.unnamed)) {
      const o = document.createElement('option');
      o.value = kp.id;
      o.textContent = kp.name;
      pickSel.appendChild(o);
    }
    const mergeChkLbl = document.createElement('label');
    mergeChkLbl.style.cssText = 'font-size:11px;display:inline-flex;align-items:center;gap:4px';
    const mergeChk = document.createElement('input');
    mergeChk.type = 'checkbox';
    mergeChk.checked = true;
    mergeChkLbl.append(mergeChk, document.createTextNode('All photos'));
    const bSave = document.createElement('button');
    bSave.textContent = 'Save';
    bSave.className = 'primary';
    bSave.style.cssText = 'padding:4px 10px;font-size:12px';
    bSave.onclick = async () => {
      try {
        const picked = pickSel.value;
        const typed = nameInp.value.trim();
        if (!picked && !typed) return toast('Enter a name or pick an existing person');
        await api('/api/ai/file/reassign', {
          method: 'POST',
          json: {
            path: photoPeopleTargetPath,
            oldPersonId: p.id,
            newPersonId: picked || '',
            newName: picked ? '' : typed,
            mergeAll: mergeChk.checked,
          },
        });
        toast('Updated person tag!');
        await Promise.all([loadPeople(), loadDir(currentPath)]);
        const cur = await api(`/api/ai/file/people?path=${encodeURIComponent(photoPeopleTargetPath)}`);
        renderPhotoPeopleList(cur.people || [], cur.thumbUrl || '');
      } catch (err) { toast(err.message, 4500); }
    };
    const bRem = document.createElement('button');
    bRem.textContent = 'Remove';
    bRem.style.cssText = 'padding:4px 8px;font-size:12px;color:#fca5a5';
    bRem.onclick = async () => {
      try {
        await api('/api/ai/file/untag', {
          method: 'POST',
          json: { path: photoPeopleTargetPath, personId: p.id },
        });
        toast(`Removed ${p.name} from photo`);
        await Promise.all([loadPeople(), loadDir(currentPath)]);
        const cur = await api(`/api/ai/file/people?path=${encodeURIComponent(photoPeopleTargetPath)}`);
        renderPhotoPeopleList(cur.people || [], cur.thumbUrl || '');
      } catch (err) { toast(err.message, 4500); }
    };
    controls.append(nameInp, pickSel, mergeChkLbl, bSave, bRem);
    info.append(nameLbl, controls);
    row.append(img, info);
    wrap.appendChild(row);
  }
}

if ($('photoPeopleCloseBtn')) {
  $('photoPeopleCloseBtn').onclick = () => $('photoPeopleModal').classList.add('hidden');
}
async function captureVideoKeyframesWeb(videoPath, count = 4) {
  const signed = await api('/api/fs/sign', { method: 'POST', json: { path: videoPath } });
  return new Promise((resolve) => {
    const v = document.createElement('video');
    v.crossOrigin = 'anonymous';
    v.muted = true;
    v.playsInline = true;
    v.preload = 'auto';
    const frames = [];
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      try { v.src = ''; v.load(); } catch {}
      resolve(frames);
    };
    const timer = setTimeout(finish, 25000);
    v.onerror = () => { clearTimeout(timer); finish(); };
    v.onloadedmetadata = async () => {
      const dur = Number(v.duration || 0);
      if (!dur || !Number.isFinite(dur)) { clearTimeout(timer); finish(); return; }
      const fracs = count === 4 ? [0.15, 0.4, 0.65, 0.85] : [0.25, 0.5, 0.75];
      for (const f of fracs) {
        const target = Math.max(0.2, Math.min(dur - 0.2, dur * f));
        await new Promise((r) => {
          v.onseeked = () => r();
          v.currentTime = target;
          setTimeout(r, 4000);
        });
        try {
          const vw = v.videoWidth || 480;
          const vh = v.videoHeight || 270;
          const scale = Math.min(1, 480 / Math.max(vw, vh));
          const c = document.createElement('canvas');
          c.width = Math.max(1, Math.round(vw * scale));
          c.height = Math.max(1, Math.round(vh * scale));
          c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
          const dUrl = c.toDataURL('image/jpeg', 0.8);
          const b64 = dUrl.split(',')[1] || '';
          if (b64) frames.push({ dataBase64: b64, mime: 'image/jpeg', dataUrl: dUrl });
        } catch {}
      }
      clearTimeout(timer);
      finish();
    };
    v.src = signed.streamUrl;
  });
}

if ($('photoRedetectBtn')) {
  $('photoRedetectBtn').onclick = async () => {
    if (!photoPeopleTargetPath) return;
    try {
      const isVid = /\.(mp4|m4v|mkv|webm|mov|avi|3gp)$/i.test(photoPeopleTargetPath);
      let frames = [];
      if (isVid) {
        toast('Extracting 4 keyframes from video for face detection...');
        frames = await captureVideoKeyframesWeb(photoPeopleTargetPath, 4);
      }
      if (frames.length) {
        const resp = await api('/api/ai/scan-frames', {
          method: 'POST',
          json: { path: photoPeopleTargetPath, frames: frames.map((x) => ({ dataBase64: x.dataBase64, mime: x.mime })) },
        });
        for (const fp of resp.people || []) {
          if (!fp.hasAvatar && fp.box && fp.frameIndex >= 0 && frames[fp.frameIndex]) {
            await cropFaceToDataUrl(frames[fp.frameIndex].dataUrl, fp.box, { uploadPersonId: fp.id, hasAvatar: false });
          }
        }
      } else {
        toast('Re-detecting faces with Gemini...');
        await api('/api/ai/scan', { method: 'POST', json: { path: photoPeopleTargetPath } });
      }
      await Promise.all([loadPeople(), loadDir(currentPath)]);
      const cur = await api(`/api/ai/file/people?path=${encodeURIComponent(photoPeopleTargetPath)}`);
      renderPhotoPeopleList(cur.people || [], cur.thumbUrl || '');
      toast('Face detection updated!');
    } catch (err) { toast(err.message, 4500); }
  };
}
if ($('photoAddPersonBtn')) {
  $('photoAddPersonBtn').onclick = async () => {
    const nm = $('photoAddPersonInput').value.trim();
    if (!nm || !photoPeopleTargetPath) return;
    try {
      await api('/api/ai/file/tag', { method: 'POST', json: { path: photoPeopleTargetPath, newName: nm } });
      $('photoAddPersonInput').value = '';
      await Promise.all([loadPeople(), loadDir(currentPath)]);
      const cur = await api(`/api/ai/file/people?path=${encodeURIComponent(photoPeopleTargetPath)}`);
      renderPhotoPeopleList(cur.people || [], cur.thumbUrl || '');
      toast(`Tagged "${nm}"`);
    } catch (err) { toast(err.message, 4500); }
  };
}

$('previewPeopleBtn').onclick = () => {
  if (!activePreviewPath) return;
  openPhotoPeopleModal(activePreviewPath);
};
$('disableEmailOtpBtn').onclick = async () => {
  await api('/api/vault/recovery/disable', { method: 'POST', json: { method: 'email' } });
  toast('Email OTP disabled');
  await refreshStatus();
};

$('recoverMethod').onchange = () => {
  const m = $('recoverMethod').value;
  $('sendOtpRow').classList.toggle('hidden', m !== 'telegram' && m !== 'email');
};

$('sendRecoveryOtpBtn').onclick = async () => {
  try {
    const r = await api('/api/vault/recovery/send-otp', {
      method: 'POST',
      json: { method: $('recoverMethod').value },
    });
    toast(`6-digit OTP sent to ${r.sentTo}!`);
  } catch (err) { toast(err.message, 5000); }
};

$('resetVaultPassBtn').onclick = async () => {
  try {
    const method = $('recoverMethod').value;
    await api('/api/vault/recovery/reset', {
      method: 'POST',
      json: {
        method,
        code: $('recoverCode').value.trim(),
        recoveryKey: $('recoverCode').value.trim(),
        newPassword: $('recoverNewPass').value,
      },
    });
    $('recoverCode').value = '';
    $('recoverNewPass').value = '';
    toast('Vault passphrase reset & Vault unlocked!');
    await refreshStatus();
  } catch (err) { toast(err.message, 5000); }
};

// Export checkboxes sync
$('expAll').onchange = () => {
  if ($('expAll').checked) {
    document.querySelectorAll('.exp-cat').forEach((cb) => { cb.checked = false; });
  }
};
document.querySelectorAll('.exp-cat').forEach((cb) => {
  cb.onchange = () => {
    if (cb.checked) $('expAll').checked = false;
  };
});

// Bulk Evacuation Export
$('calcExportBtn').onclick = async () => {
  try {
    const rootPath = $('exportRoot').value || '/';
    const maxPartBytes = Number($('exportLimit').value || 0);
    const oversizedPolicy = $('exportPolicy').value;
    const cats = [...document.querySelectorAll('.exp-cat:checked')].map((c) => c.value);
    const categories = $('expAll').checked && cats.length === 0 ? ['all'] : cats;
    const customExtensions = $('exportCustomExts').value.trim();

    const plan = await api('/api/export/plan', {
      method: 'POST',
      json: { rootPath, maxPartBytes, oversizedPolicy, categories, customExtensions },
    });
    const out = $('exportPlanOut');
    if (!plan.partCount) {
      out.innerHTML = '<p style="color:var(--muted)">No matching files found under this folder.</p>';
      return;
    }
    out.innerHTML = `<p><strong>${plan.totalFiles} files</strong> (${fmtBytes(plan.totalBytes)}) split into <strong>${plan.partCount} downloadable ZIP part(s)</strong>:</p>`;
    for (const p of plan.parts) {
      const row = document.createElement('div');
      row.className = 'file-row';
      row.style.background = 'var(--card)';
      row.style.borderRadius = '10px';
      row.style.marginBottom = '8px';
      row.innerHTML = `
        <div><strong>Part ${p.partNumber} of ${plan.partCount}</strong>${p.oversized ? ' (Oversized file)' : ''}</div>
        <div class="file-meta">${p.fileCount} entries • ${fmtBytes(p.totalBytes)}</div>
      `;
      const btn = document.createElement('button');
      btn.className = 'primary';
      btn.textContent = `⬇️ Download Part ${p.partNumber}`;
      btn.onclick = () => {
        const qp = new URLSearchParams({
          rootPath,
          maxPartBytes: String(maxPartBytes),
          partNumber: String(p.partNumber),
          oversizedPolicy,
          types: categories.join(','),
          exts: customExtensions,
          u: currentUser,
          token,
        });
        window.open(`/api/export/download?${qp.toString()}`, '_blank');
      };
      row.appendChild(btn);
      out.appendChild(row);
    }
  } catch (err) { toast(err.message); }
};

$('copyWebdavBtn').onclick = async () => {
  await navigator.clipboard.writeText($('webdavUrlBox').textContent);
  toast('WebDAV URL copied!');
};
$('copyApkLinkBtn').onclick = async () => {
  await navigator.clipboard.writeText(`${location.origin}/downloads/TeleCloud.apk`);
  toast('Android/TV APK link copied!');
};
$('copyWinLinkBtn').onclick = async () => {
  await navigator.clipboard.writeText(`${location.origin}/downloads/TeleCloud-Windows11-VirtualDrive.zip`);
  toast('Windows 11 Virtual Drive link copied!');
};

$('changePassBtn').onclick = async () => {
  try {
    const r = await api('/api/auth/password', {
      method: 'POST',
      json: { currentPassword: $('curPass').value, newPassword: $('newPass').value },
    });
    token = r.token;
    localStorage.setItem('tc_token', token);
    $('curPass').value = '';
    $('newPass').value = '';
    toast('Password updated!');
  } catch (err) { toast(err.message); }
};

if ($('copyInviteBtn')) {
  $('copyInviteBtn').onclick = () => {
    navigator.clipboard?.writeText($('familyInviteCode').textContent || '');
    toast('Invite code copied!');
  };
}
if ($('regenInviteBtn')) {
  $('regenInviteBtn').onclick = async () => {
    const inv = await api('/api/admin/invite', { method: 'POST', json: { regenerate: true } });
    $('familyInviteCode').textContent = inv.code;
    toast('Generated new invite code!');
  };
}
if ($('inviteEnabledChk')) {
  $('inviteEnabledChk').onchange = async () => {
    await api('/api/admin/invite', { method: 'POST', json: { enabled: $('inviteEnabledChk').checked } });
    toast($('inviteEnabledChk').checked ? 'Family signup enabled' : 'Family signup paused');
  };
}

$('createUserBtn').onclick = async () => {
  try {
    const storageMode = $('newUserSharedTg')?.checked ? 'shared' : 'own';
    await api('/api/admin/users', {
      method: 'POST',
      json: { username: $('newUserName').value.trim(), password: $('newUserPass').value, storageMode },
    });
    $('newUserName').value = '';
    $('newUserPass').value = '';
    toast(`Family account created (${storageMode === 'shared' ? 'Shared Host Telegram' : 'Own Telegram'})!`);
    await loadUsers();
  } catch (err) { toast(err.message, 5000); }
};

const RANDOM_AESTHETIC_MOODS = [
  'Warm golden-hour lo-fi acoustic chill beats with soft piano & vinyl glow',
  'Dreamy sunlit indie folk guitar & nostalgic memories',
  'Uplifting cinematic strings with warm analog synth breeze',
  'Mellow Indian indie acoustic guitar & gentle bansuri lo-fi chill',
  'Soft sunset synthwave roadtrip with gentle warm pads',
  'Cozy rainy cafe acoustic fingerstyle & light Rhodes chords',
];

let clipSelectedItems = [];
let clipBusy = false;

function updateClipUiVisibility() {
  const mode = $('clipMusicMode').value;
  $('clipLocalAudioWrap').classList.toggle('hidden', mode !== 'local_file');
  $('clipDriveAudioWrap').classList.toggle('hidden', mode !== 'drive_file');
  const isAi = mode === 'gemini_lyria' || mode === 'colab_acestep';
  $('clipMoodWrap').classList.toggle('hidden', !isAi);
  $('clipLyricsSection').classList.toggle('hidden', mode === 'none');
}

async function loadRenderJobs() {
  try {
    const res = await api('/api/render/jobs');
    const box = $('renderJobsList');
    box.innerHTML = '';
    const jobs = res.jobs || [];
    if (!jobs.length) {
      box.innerHTML = '<p style="font-size:12px;color:var(--muted)">No Cloud GPU render jobs queued yet.</p>';
      return;
    }
    for (const j of jobs.slice(0, 12)) {
      const row = document.createElement('div');
      row.className = 'file-row';
      row.style.background = 'var(--card)';
      row.style.borderRadius = '8px';
      row.style.marginBottom = '6px';
      const badgeColor = j.status === 'done' ? '#4ade80' : j.status === 'failed' ? '#fca5a5' : '#38bdf8';
      row.innerHTML = `
        <div><strong>🎬 ${escHtml(j.title)}</strong> <span class="pill" style="color:${badgeColor}">${escHtml(String(j.status || '').toUpperCase())}</span> <span class="file-meta">(${escHtml(j.targetWorker)} • ${escHtml(j.musicMode)})</span>
          <div class="file-meta">${escHtml(j.progressNote || j.error || '')}</div>
        </div>
      `;
      const btn = document.createElement('button');
      btn.textContent = 'Delete';
      btn.onclick = async () => {
        await api(`/api/render/jobs/${encodeURIComponent(j.id)}`, { method: 'DELETE' });
        await loadRenderJobs();
      };
      row.appendChild(btn);
      box.appendChild(row);
    }
  } catch {}
}

function openClipModal(items = null, suggestedTitle = '') {
  let pool = items && items.length ? items : currentEntries.filter((e) => selectedPaths.has(e.path));
  if (!pool.length) pool = currentEntries;
  pool = pool.filter((e) => e.type === 'file' && (IMAGE_EXTS.has(extOf(e.name)) || VIDEO_EXTS.has(extOf(e.name)))).slice(0, 16);
  if (!pool.length) {
    return toast('Open a folder or select at least 1 photo or video first!');
  }
  clipSelectedItems = pool;
  const d = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');
  $('clipTitleInput').value = suggestedTitle || `Highlight_${d}`;
  $('clipItemsSummary').textContent = `Selected ${pool.length} photo/video(s): ${pool.slice(0, 4).map((x) => x.name).join(', ')}${pool.length > 4 ? '...' : ''}`;
  $('clipProgressBox').classList.add('hidden');
  updateClipUiVisibility();
  loadRenderJobs();
  $('clipModal').classList.remove('hidden');
}

$('webClipBtn').onclick = () => openClipModal();
$('clipCloseBtn').onclick = () => { if (!clipBusy) $('clipModal').classList.add('hidden'); };
$('clipMusicMode').onchange = updateClipUiVisibility;
$('refreshRenderJobsBtn').onclick = loadRenderJobs;
$('clipRandomMoodBtn').onclick = () => {
  $('clipMoodInput').value = RANDOM_AESTHETIC_MOODS[Math.floor(Math.random() * RANDOM_AESTHETIC_MOODS.length)];
};

$('clipGenLyricsBtn').onclick = async () => {
  try {
    const mood = $('clipMoodInput').value.trim();
    const res = await api('/api/ai/lyrics', {
      method: 'POST',
      json: {
        mood,
        randomMood: !mood,
        title: $('clipTitleInput').value.trim(),
        theme: clipSelectedItems.map((x) => x.name).join(', ').slice(0, 160),
      },
    });
    if (res.mood && !$('clipMoodInput').value.trim()) $('clipMoodInput').value = res.mood;
    if (res.lyrics) $('clipLyricsText').value = res.lyrics;
    $('clipLyricsMode').value = 'gemini';
    toast('Generated aesthetic lyrics!');
  } catch (err) { toast(err.message, 4500); }
};

async function uploadSingleBlobToPath(remotePath, blobOrFile, mime, encrypt) {
  const init = await api('/api/upload/init', {
    method: 'POST',
    json: { path: remotePath, size: blobOrFile.size, mtime: Date.now(), mime: mime || blobOrFile.type, encrypt },
  });
  const chunkSize = init.chunkSizeHint || 6 * 1024 * 1024;
  for (let off = 0; off < blobOrFile.size; off += chunkSize) {
    const slice = blobOrFile.slice(off, Math.min(blobOrFile.size, off + chunkSize));
    await putChunkWithProgress(`/api/upload/${init.uploadId}/chunk?offset=${off}`, slice, () => {});
  }
  await api(`/api/upload/${init.uploadId}/complete`, { method: 'POST', json: {} });
}

function drawCanvasCaption(ctx, W, H, titleText, lyricLine) {
  const txt = lyricLine || titleText;
  if (!txt) return;
  ctx.save();
  ctx.font = '600 22px system-ui, sans-serif';
  const metrics = ctx.measureText(txt);
  const bw = Math.min(W - 80, metrics.width + 44);
  const bx = (W - bw) / 2;
  const by = H - 72;
  ctx.fillStyle = 'rgba(11, 17, 32, 0.72)';
  ctx.beginPath();
  ctx.roundRect(bx, by, bw, 42, 16);
  ctx.fill();
  ctx.fillStyle = '#f8fafc';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(txt.slice(0, 64), W / 2, by + 21);
  ctx.restore();
}

async function renderHighlightInBrowser({ items, title, photoSec, videoSec, audioBlob, lyricLines, burnLyrics, setProg }) {
  const W = 1280;
  const H = 720;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');
  const stream = canvas.captureStream(24);

  let audioCtx = null;
  let audioSrc = null;
  if (audioBlob) {
    try {
      audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      const arr = await audioBlob.arrayBuffer();
      const decoded = await audioCtx.decodeAudioData(arr);
      audioSrc = audioCtx.createBufferSource();
      audioSrc.buffer = decoded;
      audioSrc.loop = true;
      const dest = audioCtx.createMediaStreamDestination();
      audioSrc.connect(dest);
      const track = dest.stream.getAudioTracks()[0];
      if (track) stream.addTrack(track);
      audioSrc.start(0);
    } catch (e) {
      setProg(`Audio mix warning (${e.message}), rendering video track...`);
    }
  }

  const mimePref = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm', 'video/mp4']
    .find((m) => window.MediaRecorder && MediaRecorder.isTypeSupported(m)) || '';
  const chunks = [];
  const recorder = mimePref ? new MediaRecorder(stream, { mimeType: mimePref, videoBitsPerSecond: 2_600_000 }) : new MediaRecorder(stream);
  recorder.ondataavailable = (ev) => { if (ev.data && ev.data.size > 0) chunks.push(ev.data); };
  const stopDone = new Promise((res) => { recorder.onstop = res; });
  recorder.start(250);

  const totalEstimatedSec = items.reduce((acc, it) => acc + (IMAGE_EXTS.has(extOf(it.name)) ? photoSec : videoSec), 0);
  const startAll = performance.now();

  const pickLyric = () => {
    if (!burnLyrics || !lyricLines.length) return '';
    const el = (performance.now() - startAll) / 1000;
    const idx = Math.min(lyricLines.length - 1, Math.floor((el / Math.max(1, totalEstimatedSec)) * lyricLines.length));
    return lyricLines[idx] || '';
  };

  try {
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      setProg(`Downloading & rendering ${i + 1}/${items.length}: ${it.name}`);
      const signed = await api('/api/fs/sign', { method: 'POST', json: { path: it.path } });
      if (IMAGE_EXTS.has(extOf(it.name))) {
        const resp = await fetch(signed.streamUrl);
        const blob = await resp.blob();
        const url = URL.createObjectURL(blob);
        try {
          const img = await new Promise((res, rej) => {
            const im = new Image();
            im.onload = () => res(im);
            im.onerror = rej;
            im.src = url;
          });
          const endAt = performance.now() + photoSec * 1000;
          const slideStart = performance.now();
          while (performance.now() < endAt) {
            const t = Math.min(1, (performance.now() - slideStart) / (photoSec * 1000));
            const zoom = 1 + 0.1 * t;
            const scale = Math.min(W / img.width, H / img.height) * zoom;
            const dw = img.width * scale;
            const dh = img.height * scale;
            ctx.fillStyle = '#000';
            ctx.fillRect(0, 0, W, H);
            ctx.drawImage(img, (W - dw) / 2, (H - dh) / 2, dw, dh);
            drawCanvasCaption(ctx, W, H, i === 0 && t < 0.7 ? title : '', pickLyric());
            await new Promise((r) => setTimeout(r, 40));
          }
        } finally {
          URL.revokeObjectURL(url);
        }
      } else {
        const vid = document.createElement('video');
        vid.muted = true;
        vid.playsInline = true;
        vid.crossOrigin = 'anonymous';
        vid.src = signed.streamUrl;
        await new Promise((res, rej) => {
          vid.onloadedmetadata = res;
          vid.onerror = rej;
        });
        await vid.play().catch(() => {});
        const capMs = Math.min((vid.duration || videoSec) * 1000, videoSec * 1000);
        const endAt = performance.now() + capMs;
        while (performance.now() < endAt && !vid.ended) {
          const scale = Math.min(W / Math.max(1, vid.videoWidth), H / Math.max(1, vid.videoHeight));
          const dw = vid.videoWidth * scale;
          const dh = vid.videoHeight * scale;
          ctx.fillStyle = '#000';
          ctx.fillRect(0, 0, W, H);
          ctx.drawImage(vid, (W - dw) / 2, (H - dh) / 2, dw, dh);
          drawCanvasCaption(ctx, W, H, i === 0 ? title : '', pickLyric());
          await new Promise((r) => setTimeout(r, 40));
        }
        vid.pause();
        vid.src = '';
      }
    }
  } finally {
    if (audioSrc) try { audioSrc.stop(); } catch {}
    if (audioCtx) try { await audioCtx.close(); } catch {}
    recorder.stop();
    await stopDone;
  }
  const outMime = recorder.mimeType || 'video/webm';
  const ext = outMime.includes('mp4') ? 'mp4' : 'webm';
  return { blob: new Blob(chunks, { type: outMime }), mime: outMime, ext };
}

$('clipStartBtn').onclick = async () => {
  if (clipBusy || !clipSelectedItems.length) return;
  const target = $('clipRenderTarget').value;
  const title = $('clipTitleInput').value.trim() || 'Highlight_Reel';
  const photoSeconds = Number($('clipPhotoSec').value || 3);
  const videoMaxSeconds = Number($('clipVideoSec').value || 5);
  const musicMode = $('clipMusicMode').value;
  const mood = $('clipMoodInput').value.trim();
  const lyricsMode = $('clipLyricsMode').value;
  let lyricsText = $('clipLyricsText').value.trim();
  const burnLyricsOverlay = Boolean($('clipBurnLyricsChk').checked);
  const encrypt = Boolean($('clipEncryptChk').checked);
  const saveLocal = Boolean($('clipDownloadLocalChk').checked);

  const box = $('clipProgressBox');
  const setProg = (txt) => {
    box.textContent = txt;
    box.classList.remove('hidden');
  };

  clipBusy = true;
  $('clipStartBtn').disabled = true;
  try {
    if (target === 'colab' || target === 'kaggle') {
      let resolvedMusicMode = musicMode;
      let musicPath = $('clipDriveAudioPath').value.trim();
      if (musicMode === 'local_file') {
        const f = $('clipLocalAudioFile').files?.[0];
        if (!f) throw new Error('Pick a music file from your laptop first.');
        musicPath = `/Highlights/BGM_${Date.now()}_${f.name.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
        setProg(`Uploading music file ${f.name} for Cloud GPU...`);
        await uploadSingleBlobToPath(musicPath, f, f.type || 'audio/mpeg', encrypt);
        resolvedMusicMode = 'drive_file';
      }
      setProg('Submitting job to Cloud GPU Render Queue...');
      const res = await api('/api/render/jobs', {
        method: 'POST',
        json: {
          title,
          items: clipSelectedItems.map((x) => x.path),
          photoSeconds,
          videoMaxSeconds,
          musicMode: resolvedMusicMode,
          musicPath,
          musicMood: mood,
          randomMood: !mood,
          lyricsMode,
          lyricsText,
          burnLyricsOverlay,
          outputFolder: currentPath === '/' ? '/Highlights' : currentPath,
          encrypt,
          targetWorker: target,
        },
      });
      setProg(`Queued job ${res.job.id}! Open our Colab/Kaggle Worker Notebook (.ipynb) and click Run All to render on free Cloud GPU.`);
      await loadRenderJobs();
      toast('Highlight job sent to Cloud GPU Queue!');
      return;
    }

    if (musicMode === 'colab_acestep') {
      throw new Error('ACE-Step 1.5 AI song synthesis runs on Colab/Kaggle GPU — switch "Where to Render" to Colab or Kaggle above, or pick Gemini Lyria / local audio.');
    }

    const totalSecEst = clipSelectedItems.reduce((a, x) => a + (IMAGE_EXTS.has(extOf(x.name)) ? photoSeconds : videoMaxSeconds), 0);
    if (lyricsMode === 'gemini' && !lyricsText) {
      setProg('Asking Gemini to write aesthetic lyrics...');
      const lr = await api('/api/ai/lyrics', {
        method: 'POST',
        json: { mood, randomMood: !mood, title, durationSec: totalSecEst },
      });
      lyricsText = lr.lyrics || '';
      if (lyricsText) $('clipLyricsText').value = lyricsText;
    }

    let audioBlob = null;
    if (musicMode === 'local_file') {
      const f = $('clipLocalAudioFile').files?.[0];
      if (!f) throw new Error('Pick a music file from your laptop first.');
      audioBlob = f;
    } else if (musicMode === 'drive_file') {
      const mp = $('clipDriveAudioPath').value.trim();
      if (!mp) throw new Error('Enter the TeleCloud audio path (e.g. /Music/song.mp3).');
      setProg(`Loading audio ${mp}...`);
      const signed = await api('/api/fs/sign', { method: 'POST', json: { path: mp } });
      audioBlob = await (await fetch(signed.streamUrl)).blob();
    } else if (musicMode === 'gemini_lyria') {
      setProg('Generating AI music track with Gemini Lyria 3.5...');
      const am = await api('/api/ai/music', {
        method: 'POST',
        json: { mood, randomMood: !mood, lyrics: lyricsText, encrypt: false },
      });
      audioBlob = await (await fetch(am.streamUrl)).blob();
    }

    const lyricLines = lyricsText.split(/\r?\n/).map((s) => s.trim()).filter((s) => s && !s.startsWith('['));
    const rendered = await renderHighlightInBrowser({
      items: clipSelectedItems,
      title,
      photoSec: photoSeconds,
      videoSec: videoMaxSeconds,
      audioBlob,
      lyricLines,
      burnLyrics: burnLyricsOverlay,
      setProg,
    });

    const safeTitle = title.replace(/[^a-zA-Z0-9_-]/g, '_') || 'Highlight';
    const baseDir = currentPath === '/' ? '/Highlights' : currentPath;
    const remoteDest = `${baseDir}/${safeTitle}_${Date.now()}.${rendered.ext}`;
    setProg(`Uploading rendered clip to ${remoteDest}...`);
    await uploadSingleBlobToPath(remoteDest, rendered.blob, rendered.mime, encrypt);

    if (saveLocal) {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(rendered.blob);
      a.download = `${safeTitle}.${rendered.ext}`;
      a.click();
    }
    setProg(`Done! Uploaded to ${remoteDest}`);
    toast(`Highlight clip uploaded to ${remoteDest}!`);
    await loadDir(currentPath);
  } catch (err) {
    setProg(`Error: ${err.message}`);
    toast(err.message, 5500);
  } finally {
    clipBusy = false;
    $('clipStartBtn').disabled = false;
  }
};

if (token) {
  enterApp().catch(() => signOut());
}
