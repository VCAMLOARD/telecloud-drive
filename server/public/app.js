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
const selectedPaths = new Set();

// Resumable priority upload queue state
const uploadQueue = [];
let uploadLoopRunning = false;
let uploadPaused = false;
let uploadHalted = false;
let activeXhr = null;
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
  const b = $('bulkDeleteBtn');
  b.classList.toggle('hidden', selectedPaths.size === 0);
  b.textContent = `🗑️ Delete Selected (${selectedPaths.size})`;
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
    if (viewMode === 'grid') {
      const tile = document.createElement('div');
      tile.className = 'file-tile';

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
      const nameEl = document.createElement('div');
      nameEl.className = 'tile-name';
      nameEl.title = e.name;
      nameEl.textContent = `${e.name}${e.encrypted ? ' 🔒' : ''}`;
      const metaEl = document.createElement('div');
      metaEl.className = 'tile-meta';
      metaEl.textContent = e.type === 'dir' ? 'Folder' : `${fmtBytes(e.size)} • ${new Date(e.mtime).toLocaleDateString()}`;
      top.append(iconEl, nameEl, metaEl);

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

      const bMove = document.createElement('button');
      bMove.textContent = 'Move';
      bMove.onclick = () => movePrompt(e);
      btns.appendChild(bMove);

      if (canDel) {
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
    const nameSpan = document.createElement('span');
    nameSpan.className = 'file-name';
    nameSpan.textContent = `${e.name}${e.encrypted ? ' 🔒' : ''}`;
    main.append(iconSpan, nameSpan);

    const meta = document.createElement('div');
    meta.className = 'file-meta';
    meta.textContent = e.type === 'dir' ? 'Folder' : `${fmtBytes(e.size)} • ${new Date(e.mtime).toLocaleDateString()}`;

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

    const bMove = document.createElement('button');
    bMove.textContent = 'Move / Rename';
    bMove.onclick = () => movePrompt(e);
    btns.appendChild(bMove);

    if (canDel) {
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

async function loadDir(dirPath = currentPath) {
  const data = await api(`/api/fs/list?path=${encodeURIComponent(dirPath)}`);
  currentPath = data.path;
  renderBreadcrumbs();
  renderEntries(data.entries);
}

async function openPreview(entry) {
  try {
    const signed = await api('/api/fs/sign', { method: 'POST', json: { path: entry.path } });
    activePreviewPath = entry.path;
    $('previewTitle').textContent = entry.name;
    $('previewBody').innerHTML = `<iframe class="preview-frame" src="${signed.previewUrl}"></iframe>`;
    $('previewModal').classList.remove('hidden');
  } catch (err) {
    toast(err.message);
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

async function movePrompt(entry) {
  const dest = prompt(`Move or rename "${entry.path}" to path:`, entry.path);
  if (!dest || dest === entry.path) return;
  try {
    await api('/api/fs/move', { method: 'POST', json: { from: entry.path, to: dest } });
    toast('Moved successfully');
    await loadDir(currentPath);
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
    activeXhr = xhr;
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
      activeXhr = null;
      if (xhr.status >= 200 && xhr.status < 300) {
        try { resolve(JSON.parse(xhr.responseText || '{}')); } catch { resolve({}); }
      } else {
        let msg = `HTTP ${xhr.status}`;
        try { msg = JSON.parse(xhr.responseText).error || msg; } catch {}
        reject(Object.assign(new Error(msg), { httpStatus: xhr.status }));
      }
    };
    xhr.onerror = () => {
      activeXhr = null;
      reject(new Error('Network interrupted'));
    };
    xhr.onabort = () => {
      activeXhr = null;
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

  const CHUNK_SIZE = 4 * 1024 * 1024;
  while (uploadQueue.length && !uploadHalted) {
    const job = uploadQueue.shift();
    const { file, targetPath, urgent, encrypt } = job;
    activeUploadId = null;
    try {
      label.textContent = `${urgent ? '⚡ URGENT: ' : ''}${encrypt ? '🔒 ' : ''}${file.name} (${fmtBytes(file.size)})`;
      queueMeta.textContent = `Remaining in queue: ${uploadQueue.length}`;
      pct.textContent = '0%';
      fill.style.width = '0%';
      speedEl.textContent = '↑ starting...';

      const init = await api('/api/upload/init', {
        method: 'POST',
        json: { path: targetPath, size: file.size, mtime: file.lastModified, mime: file.type, encrypt },
      });
      activeUploadId = init.uploadId;

      let offset = 0;
      let retries = 0;
      while (offset < file.size && !uploadHalted) {
        await waitWhilePaused();
        if (uploadHalted) break;

        const end = Math.min(file.size, offset + CHUNK_SIZE);
        const slice = file.slice(offset, end);
        try {
          await putChunkWithProgress(
            `/api/upload/${init.uploadId}/chunk?offset=${offset}`,
            slice,
            (loaded, bps) => {
              const cur = offset + loaded;
              const p = Math.min(100, Math.round((cur / file.size) * 100));
              pct.textContent = `${p}% (${fmtBytes(cur)})`;
              fill.style.width = `${p}%`;
              if (bps > 0) speedEl.textContent = `↑ ${fmtSpeed(bps)}`;
            },
          );
          offset = end;
          retries = 0;
          const p = Math.round((offset / file.size) * 100);
          pct.textContent = `${p}%`;
          fill.style.width = `${p}%`;
        } catch (err) {
          if (uploadHalted) break;
          if (err.aborted && uploadPaused) {
            // Re-query byte offset after user resumes
            await waitWhilePaused();
          }
          if (retries >= 5) throw err;
          retries++;
          speedEl.textContent = `Reconnecting (${retries}/5)...`;
          await new Promise((r) => setTimeout(r, 1200 * retries));
          try {
            const st = await api(`/api/upload/${init.uploadId}/status`);
            if (typeof st.received === 'number') offset = st.received;
          } catch {}
        }
      }

      if (uploadHalted) {
        await api(`/api/upload/${init.uploadId}`, { method: 'DELETE' }).catch(() => {});
        break;
      }

      await api(`/api/upload/${init.uploadId}/complete`, { method: 'POST' });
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
    if (activeXhr) activeXhr.abort();
  } else {
    $('pauseUploadBtn').textContent = '⏸️ Pause';
    $('uploadSpeed').textContent = 'Resuming...';
  }
};

$('haltUploadBtn').onclick = async () => {
  uploadHalted = true;
  uploadPaused = false;
  uploadQueue.length = 0;
  if (activeXhr) activeXhr.abort();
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
    main.innerHTML = `<strong>${s.isDir ? '📁' : '📄'} ${s.label}</strong> <span class="file-meta">(${s.path})</span>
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

async function loadUsers() {
  if (currentRole !== 'admin') return;
  const data = await api('/api/admin/users');
  const box = $('usersList');
  box.innerHTML = '';
  for (const u of data.users || []) {
    const row = document.createElement('div');
    row.className = 'file-row';
    const left = document.createElement('div');
    left.innerHTML = `<strong>👤 ${u.username}</strong> <span class="pill">${u.role}</span>`;
    const meta = document.createElement('div');
    meta.className = 'file-meta';
    meta.textContent = `Telegram: ${u.tgAuthorized ? 'Linked' : 'Not linked'}${u.stats ? ` • ${u.stats.files} files (${fmtBytes(u.stats.bytes)})` : ''}`;
    const btns = document.createElement('div');
    btns.className = 'row-btns';
    if (u.username !== 'admin') {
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
  await Promise.all([refreshStatus(), loadDir('/')]);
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
    ['driveTab', 'sharesTab', 'telegramTab', 'vaultTab', 'backupTab', 'devicesTab', 'usersTab'].forEach((id) => {
      $(id).classList.toggle('hidden', id !== target);
    });
    if (target === 'devicesTab') {
      const p = await api('/api/pair');
      $('pairQrImg').src = p.qrDataUrl;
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
$('searchInput').oninput = () => {
  clearTimeout(searchT);
  searchT = setTimeout(async () => {
    const q = $('searchInput').value.trim();
    if (!q) return loadDir(currentPath);
    const data = await api(`/api/fs/search?q=${encodeURIComponent(q)}&path=/`);
    renderEntries(data.entries);
  }, 250);
};

$('previewCloseBtn').onclick = () => {
  $('previewModal').classList.add('hidden');
  $('previewBody').innerHTML = '';
};
$('previewSaveBtn').onclick = () => { if (activePreviewPath) saveFile(activePreviewPath); };
$('previewDelBtn').onclick = async () => {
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
        o.textContent = m === 'totp' ? 'Authenticator App' : m === 'telegram' ? 'Mobile / Telegram OTP' : 'Email OTP';
        sel.appendChild(o);
      }
      const toggleSend = () => {
        const m = sel.value;
        $('sendUnlockOtpBtn').classList.toggle('hidden', m !== 'telegram' && m !== 'email');
      };
      sel.onchange = toggleSend;
      toggleSend();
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
        to: $('smtpTo').value.trim(),
      },
    });
    toast('Email OTP recovery configured!');
    await refreshStatus();
  } catch (err) { toast(err.message, 5000); }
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

$('createUserBtn').onclick = async () => {
  try {
    await api('/api/admin/users', {
      method: 'POST',
      json: { username: $('newUserName').value.trim(), password: $('newUserPass').value },
    });
    $('newUserName').value = '';
    $('newUserPass').value = '';
    toast('Family account created!');
    await loadUsers();
  } catch (err) { toast(err.message, 5000); }
};

if (token) {
  enterApp().catch(() => signOut());
}
