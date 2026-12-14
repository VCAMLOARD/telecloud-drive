'use strict';

let token = localStorage.getItem('tc_token') || '';
let currentPath = '/';
let currentEntries = [];
let qrPollTimer = null;
let activePreviewPath = '';

const $ = (id) => document.getElementById(id);

function toast(msg, ms = 3200) {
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
  $('appView').classList.add('hidden');
  $('loginView').classList.remove('hidden');
}

function iconFor(entry) {
  if (entry.type === 'dir') return entry.path === '/Encrypted' ? '🔐' : '📁';
  const ext = (entry.name.split('.').pop() || '').toLowerCase();
  if (['mp4', 'mkv', 'mov', 'webm', 'avi', '3gp', 'm4v'].includes(ext)) return '🎬';
  if (['jpg', 'jpeg', 'png', 'gif', 'webp', 'svg', 'bmp', 'heic'].includes(ext)) return '🖼️';
  if (['mp3', 'm4a', 'flac', 'ogg', 'wav', 'aac'].includes(ext)) return '🎵';
  if (ext === 'pdf') return '📕';
  if (['doc', 'docx'].includes(ext)) return '📘';
  if (['xls', 'xlsx', 'csv'].includes(ext)) return '📗';
  if (['zip', 'rar', '7z', 'apk'].includes(ext)) return '📦';
  return '📄';
}

async function refreshStatus() {
  const st = await api('/api/status');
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
      $('vaultStatusLine').textContent = `Vault is LOCKED (key ${st.vault.keyId}). Enter passphrase to access encrypted files.`;
      $('vaultUnlockBtn').classList.remove('hidden');
      $('vaultLockBtn').classList.add('hidden');
    }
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

function renderEntries(entries) {
  currentEntries = entries;
  const list = $('fileList');
  list.innerHTML = '';
  if (!entries.length) {
    list.innerHTML = '<div style="padding:28px;text-align:center;color:var(--muted)">This folder is empty.</div>';
    return;
  }
  for (const e of entries) {
    const row = document.createElement('div');
    row.className = 'file-row';

    const main = document.createElement('div');
    main.className = 'file-main';
    main.onclick = () => (e.type === 'dir' ? loadDir(e.path) : openPreview(e));
    main.innerHTML = `<span class="file-icon">${iconFor(e)}</span><span class="file-name">${e.name}${e.encrypted ? ' 🔒' : ''}</span>`;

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
    }
    const bMove = document.createElement('button');
    bMove.textContent = 'Move / Rename';
    bMove.onclick = () => movePrompt(e);
    btns.appendChild(bMove);

    if (e.path !== '/Encrypted') {
      const bDel = document.createElement('button');
      bDel.className = 'danger';
      bDel.textContent = 'Delete';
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
    const body = $('previewBody');
    body.innerHTML = `<iframe class="preview-frame" src="${signed.previewUrl}"></iframe>`;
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

async function uploadFiles(files) {
  const box = $('uploadProgressBox');
  const label = $('uploadLabel');
  const pct = $('uploadPct');
  const fill = $('uploadFill');
  box.classList.remove('hidden');

  const CHUNK_SIZE = 12 * 1024 * 1024;
  for (const file of files) {
    const targetPath = (currentPath === '/' ? '' : currentPath) + '/' + file.name;
    try {
      label.textContent = `Uploading ${file.name} (${fmtBytes(file.size)})...`;
      pct.textContent = '0%';
      fill.style.width = '0%';

      const init = await api('/api/upload/init', {
        method: 'POST',
        json: { path: targetPath, size: file.size, mtime: file.lastModified, mime: file.type },
      });

      if (file.size > 0) {
        for (let offset = 0; offset < file.size; offset += CHUNK_SIZE) {
          const end = Math.min(file.size, offset + CHUNK_SIZE);
          const slice = file.slice(offset, end);
          const res = await fetch(`/api/upload/${init.uploadId}/chunk?offset=${offset}`, {
            method: 'PUT',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream' },
            body: slice,
          });
          if (!res.ok) {
            const err = await res.json().catch(() => ({}));
            throw new Error(err.error || `Chunk upload failed (${res.status})`);
          }
          const p = Math.round((end / file.size) * 100);
          pct.textContent = `${p}%`;
          fill.style.width = `${p}%`;
        }
      }

      await api(`/api/upload/${init.uploadId}/complete`, { method: 'POST' });
      toast(`Uploaded ${file.name}`);
    } catch (err) {
      toast(`Failed ${file.name}: ${err.message}`, 5000);
    }
  }
  box.classList.add('hidden');
  await Promise.all([loadDir(currentPath), refreshStatus()]);
}

async function enterApp() {
  $('loginView').classList.add('hidden');
  $('appView').classList.remove('hidden');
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
    localStorage.setItem('tc_token', token);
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
    ['driveTab', 'telegramTab', 'vaultTab', 'backupTab', 'devicesTab'].forEach((id) => {
      $(id).classList.toggle('hidden', id !== target);
    });
    if (target === 'devicesTab') {
      const p = await api('/api/pair');
      $('pairQrImg').src = p.qrDataUrl;
    }
  };
});

$('newFolderBtn').onclick = async () => {
  const name = prompt('New folder name:');
  if (!name) return;
  const clean = name.replace(/[\\/]/g, '').trim();
  if (!clean) return;
  const target = (currentPath === '/' ? '' : currentPath) + '/' + clean;
  try {
    await api('/api/fs/mkdir', { method: 'POST', json: { path: target } });
    await Promise.all([loadDir(currentPath), refreshStatus()]);
  } catch (err) {
    toast(err.message);
  }
};

$('fileInput').onchange = async (ev) => {
  const files = [...(ev.target.files || [])];
  ev.target.value = '';
  if (files.length) await uploadFiles(files);
};

let searchTimer = null;
$('searchInput').oninput = () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(async () => {
    const q = $('searchInput').value.trim();
    if (!q) return loadDir(currentPath);
    const res = await api(`/api/fs/search?q=${encodeURIComponent(q)}&path=${encodeURIComponent(currentPath)}`);
    renderEntries(res.entries);
  }, 250);
};

$('previewCloseBtn').onclick = () => {
  $('previewModal').classList.add('hidden');
  $('previewBody').innerHTML = '';
};
$('previewSaveBtn').onclick = () => activePreviewPath && saveFile(activePreviewPath);

// Telegram Setup handlers
$('saveTgKeysBtn').onclick = async () => {
  try {
    await api('/api/tg/credentials', {
      method: 'POST',
      json: { apiId: $('tgApiId').value, apiHash: $('tgApiHash').value },
    });
    toast('Telegram API keys saved and verified!');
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
        } else if (p.authorized || p.status === 'authorized') {
          clearInterval(qrPollTimer);
          $('qrWrap').classList.add('hidden');
          toast('Secondary Telegram account connected!');
          await Promise.all([refreshStatus(), loadDir('/')]);
        } else if (p.status === 'error') {
          clearInterval(qrPollTimer);
          toast(p.error || 'QR error', 5000);
        }
      } catch {}
    }, 2000);
  } catch (err) { toast(err.message, 5000); }
};

$('sendCodeBtn').onclick = async () => {
  try {
    await api('/api/tg/phone-start', { method: 'POST', json: { phone: $('tgPhone').value } });
    $('codeBox').classList.remove('hidden');
    toast('Login code sent to your Telegram app / SMS');
  } catch (err) { toast(err.message, 5000); }
};

$('verifyCodeBtn').onclick = async () => {
  try {
    const r = await api('/api/tg/phone-verify', { method: 'POST', json: { code: $('tgCode').value } });
    if (r.needPassword) {
      $('twoFaBox').classList.remove('hidden');
      toast('Enter your 2FA password');
    } else {
      $('codeBox').classList.add('hidden');
      toast('Secondary Telegram account connected!');
      await Promise.all([refreshStatus(), loadDir('/')]);
    }
  } catch (err) { toast(err.message, 5000); }
};

$('verify2faBtn').onclick = async () => {
  try {
    await api('/api/tg/2fa', { method: 'POST', json: { password: $('tg2faPass').value } });
    $('twoFaBox').classList.add('hidden');
    toast('Secondary Telegram account connected!');
    await Promise.all([refreshStatus(), loadDir('/')]);
  } catch (err) { toast(err.message, 5000); }
};

$('tgLogoutBtn').onclick = async () => {
  if (!confirm('Unlink this Telegram account from TeleCloud? (Files stay safe in Telegram)')) return;
  await api('/api/tg/logout', { method: 'POST' });
  await refreshStatus();
  toast('Telegram account unlinked');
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
  try {
    await loadChannels();
    toast('Channels refreshed');
  } catch (err) { toast(err.message); }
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

// Vault handlers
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
    await api('/api/vault/unlock', { method: 'POST', json: { password: $('vaultUnlockPass').value } });
    $('vaultUnlockPass').value = '';
    toast('Vault unlocked');
    await refreshStatus();
  } catch (err) { toast(err.message, 4500); }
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

// Bulk Evacuation Export
$('calcExportBtn').onclick = async () => {
  try {
    const rootPath = $('exportRoot').value || '/';
    const maxPartBytes = Number($('exportLimit').value || 0);
    const oversizedPolicy = $('exportPolicy').value;
    const plan = await api('/api/export/plan', {
      method: 'POST',
      json: { rootPath, maxPartBytes, oversizedPolicy },
    });
    const out = $('exportPlanOut');
    if (!plan.partCount) {
      out.innerHTML = '<p style="color:var(--muted)">No files found under this folder.</p>';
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
    toast('Admin password updated!');
  } catch (err) { toast(err.message); }
};

if (token) {
  enterApp().catch(() => signOut());
}
