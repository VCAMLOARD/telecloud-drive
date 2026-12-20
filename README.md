# TeleCloud Drive (v1.5.12)

**TeleCloud Drive** is a self-hosted, cross-platform personal cloud storage system powered by a private Telegram channel — inspired by **Tele2Drive** and **Icedrive**.

Access your files seamlessly from **Android Phones**, **Smart Android TVs**, **Windows 11 (`T:\` Virtual Drive)**, and **any WebDAV-compatible File Explorer** with zero local server or client disk bloat.

---

## What's New in v1.5.12 (Auto-Updater, Family Self-Signup & 4-Frame Video Face Segregation)
- **Resumable APK / ZIP Downloads (`server.js`)**: Adds `Accept-Ranges: bytes` and HTTP `206 Partial Content` Range support (plus `no-store`) to static file downloads so Android Chrome and DownloadManager download/resume installers reliably without stalling.
- **Built-In In-App Auto-Updater (`AppUpdater.kt`, `GET /api/app/latest`)**: Automatically checks for newer releases on launch (plus a manual **Check for Update** button in Settings), downloads the APK with live `%` progress (preferring fast GitHub Release CDN with direct server fallback), and launches Android's native installer in place via `FileProvider`.
- **Family Self-Signup with Personal Telegram Vault (`POST /api/auth/register`, `GET/POST /api/admin/invite`)**: Adds a **Create Personal Account** tab on the Android login screen using an admin-controlled **Family Invite Code** (rate-limited, timing-safe check). Family members immediately enter their own isolated workspace and are guided straight to linking their own personal Telegram account & encrypted vault.
- **Multi-Frame Video Face Segregation (`POST /api/ai/scan-frames`)**: Extracts up to 4 keyframes across each video (`15%`, `40%`, `65%`, `85%`) on Android (`MediaMetadataRetriever`) and Web (`<video>` canvas) so Gemini detects everyone appearing anywhere in a video in one call and crops crisp face avatars from the clearest frame.

## Highlights from v1.5.11 (Google Photos–Style People Segregation & Gemini 4 Helium)
- **Cropped Face Avatars (Android & Web)**: People chips, the People grid, and photo face lists now crop individual faces directly from `[ymin, xmin, ymax, xmax]` boxes instead of repeating the full uncropped group photo, and automatically cache compact 160x160 JPEG crops on the server (`/api/ai/people/:id/avatar`) so Gemini receives real single-face references on future scans.
- **Fix Names Inside Any Photo (`POST /api/ai/file/reassign`, `DELETE /api/ai/people/:id`)**: Adds a floating **👤 People in Photo** button inside the Android photo/video viewer and upgrades Web preview's **People in Photo** modal so each detected face can be named, switched to an existing person (single-photo fix or cluster merge across all photos), removed, or re-detected right from the photo.
- **Google Photos People Grid & Smart Duplicate Merge (`POST /api/ai/people/automerge`)**: Replaces the cramped Android people list with a full-width 2-column cropped-face grid (`Named` / `All Faces` filter, quick-merge chips when renaming, active segregation banner showing `"<Name> • X item(s)"`) and adds **Smart Merge** to consolidate duplicate unnamed clusters while protecting named people.
- **Gemini 4 Helium Primary Model**: Sets `gemini-4-helium` as the primary Gemini model across server, web, and Android (with `gemini-3.5-flash-lite` fallback); improves `scanFile` to prioritize named & high-count faces (up to 12 reference images instead of 6) and require tight face boxes.

## Highlights from v1.5.10 (Windows This PC Icon + Zero-Buffer Video Playback)
- **Windows 11 `This PC` Drive Icon & Capacity Bar (`TeleCloud-Drive.ps1`)**: Writes drive icon registry entries across all three Explorer paths (`Explorer.exe\Drives`, `HKCU DriveIcons`, and `HKLM DriveIcons` via safe UAC `-EncodedCommand`), adds `--vfs-disk-space-total-size 1T` so Windows 11 renders the `1.00 TB` blue storage bar right under `Devices and drives`, and adds a dedicated **Apply Drive Icon** button that clears stale network mappings and restarts Explorer cleanly.
- **Playhead-Prioritized Android Buffering & Server Prefetch Tuning (`PreviewViewers.kt`, `telegram-storage.js`)**: Replaces the FIFO block pool with a `PriorityBlockingQueue` 6-lane downloader (`64 MB` temp-disk cache) so active ExoPlayer playback reads always preempt background prefetch, raises `DefaultLoadControl` pre-buffer to `7.5s` (`60s–150s` total buffer), defers speculative server chunk prefetches behind short Range reads, and auto-upgrades saved `.ts.net` URLs in `MainActivity.kt` / `ApiClient.kt` to Direct HTTPS when reachable.

## Highlights from v1.5.9 (Code Review & Hardening)
- **Brute-force protection**: password-protected share links lock for 5 min after 8 wrong passwords, and the Encryption Vault passphrase locks for 10 min after 6 wrong attempts (`shares.js`, `server.js`). Share unlock cookies are now `Secure` over HTTPS.
- **Web console XSS fix** (`app.js`): file names, share labels, usernames and render-job text are HTML-escaped before being shown, so a maliciously named file can no longer run script in the admin console.
- **Android app lock** (`PrefsAndDb.kt`, `ScreenLockGate.kt`): PIN is now stored with a slow salted hash (PBKDF2, 100k rounds; old PINs upgrade automatically on next unlock), with a growing lockout after repeated wrong PINs (30 s up to 15 min). `http://` server addresses are only accepted on home / Tailscale networks (`ApiClient.kt`).
- **Windows client** (`TeleCloud-Drive.ps1`): rclone's local control port now requires a random per-session login (no more `--rc-no-auth`), so web pages in your browser cannot talk to it.
- **Gemini people scan** (`people-ai.js`): on a free-tier rate limit the scan now waits the time Gemini asks for and retries instead of skipping photos; scan pacing is gentler.
- **Cleaner logs** (`server.js`): phones dropping off Wi-Fi mid-upload no longer print scary stack traces.

## Highlights from v1.5.8
- **Clean Split Drive Search & Header Bar (`DriveScreens.kt`)**: Moves Drive action icons (`Sort`, `Faces`, `Transfers`, `Grid/List`, `Lock`) into a dedicated header row above the search bar with single-line ellipsized placeholder text and a quick-clear `✕` button, preventing the search field from squeezing and expanding vertically over the screen.
- **Tab-Safe Background Coroutines (`DriveScreens.kt`, `VaultAnd2faTab.kt`, `MainActivity.kt`)**: User actions across Drive, Auto-Sync (e.g. `Free Up Phone Space`), Vault & 2FA, and Settings run on an app-lifetime coroutine scope and ignore Compose `CancellationException` on tab switches — eliminating `"The coroutine scope left the composition"` popups.
- **Simple Email Recovery Form (`VaultAnd2faTab.kt`, `index.html`)**: Replaces the 5 exposed SMTP fields with a streamlined **Provider (`Gmail / Outlook / Yahoo / Custom`) + Email + App Password** form, tucking Host/Port/Different Recipient under collapsible Advanced SMTP Options.

## Highlights from v1.5.7
- **Reliable IPv4 Gemini AI & Automatic Face Scan on New Uploads (`people-ai.js`, `server.js`)**: Uses IPv4 (`family: 4`) HTTPS with `45s` timeout + automatic `gemini-3.5-flash-lite` fallback on `503` spikes so face scanning never stalls on unrouted VM IPv6; automatically queues newly uploaded thumbnails for face detection in the background.
- **Visible `👤 Faces` Top-Bar & Drive Filter + Live Scan Progress (`DriveScreens.kt`)**: Adds a permanent face-filter icon in the Drive top bar, an explicit `"Sort by Face (Gemini AI Scan)"` chip even before the first scan, live scan counters inside the People dialog, and ignores Android `.trashed-*` gallery trash during sync & scan.

## Highlights from v1.5.6
- **Always-Visible Upload Status & Full Transfer Queue / Activity Viewer (`LiveTransferBanner`, `TransferActivityDialog`)**:
  - `LiveTransferBanner()` now always displays clear status across all tabs (even when idle: `"Idle — Nothing uploading right now"`), shows the **exact filename + destination path (`→ /folder`)** when active, and opens a full **Transfers & Queue Dialog** showing active transfer, every upcoming queued file, and timestamped recent uploads/errors.
  - Background/scheduled folder auto-sync (`runFolderSyncPass`) now reports live file/folder progress into `TransferManager.state` too, plus a permanent **`↕` Transfers** icon button sits in the Drive top bar.

## Highlights from v1.5.5
- **Fixed False "Waiting for Wi-Fi" at 100% / Metered Wi-Fi / VPN (`TransferManager.kt`)**: Detects `TRANSPORT_WIFI` / `TRANSPORT_ETHERNET` directly (including underlying Wi-Fi networks when VPN/Tailscale or hotspot metered flags are active), and checks `hasMoreToRead()` before the Wi-Fi gate so completed `100%` uploads always call `completeUpload` immediately instead of hanging at `100%`.

## Highlights from v1.5.4
- **Fast-Start + `48 MB` Disk-Backed Sliding Stream Cache (`PreviewViewers.kt`)**: Keeps fast `~3.5s` playback start while continuously banking up to `48 MB` ahead onto temporary app cache (`preview_stream_*.bin`, auto-deleted on player close) with only `~12 MB` hot RAM — surviving fluctuating mobile signal drops and high-bitrate scene bursts smoothly.

## Highlights from v1.5.3
- **Deeper Full-Play Buffering (`16 MB` Look-Ahead / `8` HTTP/1.1 Lanes)**: Expands `ParallelBlockPool` to `8` concurrent `HTTP/1.1` connections, `16 MB` look-ahead prefetch (`28 MB` pool), and `30s–120s` `DefaultLoadControl` (`4.5s` initial pre-buffer) so HD videos play smoothly to the end with zero mid-video stalls.
- **Full-Screen Distraction-Free Player with `⋮` Three-Dots Menu**: Replaces the bulky top action ribbon inside the video/image viewer with a sleek floating top bar (`←` back + **`⋮`** menu containing **Save to Device**, **Share Public Link**, **Delete Permanently** with confirmation, and **Close**) — giving full-screen viewing with zero accidental Delete taps.
- **Real File-Manager Folder Organization (Separate `Move` & `Rename` + Drag-and-Drop)**:
  - **`Move to Folder`** (`GET /api/fs/folders`): Visual destination folder picker (works for both single items and multi-select bulk moves) with inline **`+ New Folder`** creation inside any destination folder — no manual path typing needed.
  - **`Rename`**: Simple name-only edit keeping the current folder unchanged.
  - **Web Drag-and-Drop**: Drag single or selected files directly onto any folder row, grid tile, or breadcrumb to move them instantly.

## Highlights from v1.5.2
- **True HTTP/1.1 Multi-Socket Streaming & Uploads (`OkHttp` Fix)**: Forces separate `HTTP/1.1` TCP connections on `ParallelBlockPool` and chunk uploaders so Tailscale Funnel never coalesces 6 parallel streams onto a single throttled HTTP/2 socket (`~4.8x` faster than HTTP/2 multiplexing), plus `8`-block prefetch (`18 MB` pool) and `20s–90s` `DefaultLoadControl`.
- **Optional Direct HTTPS (`DIRECT_HTTPS_DOMAIN`, Built-In Let's Encrypt `tls-alpn-01`)**: Self-hosted Ubuntu/Linux servers with port `443` open can serve trusted HTTPS directly with zero relay bottleneck (`~25 MB/s` VM → Telegram), alongside an in-app **Server URL** switcher in Android Settings.
- **Automatic Missing Thumbnails & Video Extraction Fallback**: Android `generateLocalThumbJpeg` adds `ParcelFileDescriptor` + `getScaledFrameAtTime` fallbacks, Web `makeThumbFromUrl` switches to `preload='auto'`, and Drive folders automatically fill missing photo/video thumbnails quietly on load.

## Highlights from v1.5.1
- **6-Lane Parallel ExoPlayer Streaming (`ParallelRangeDataSource`) & Faster Multi-Lane Uploads**: Overcomes single-TCP relay bottlenecks with 6 parallel `1 MB` Range prefetch workers + `12 MB` LRU block pool on Android video playback (`15s–60s` fast-start `DefaultLoadControl`), `4–6` parallel `3 MB` client upload lanes, `12x` Telegram upload concurrency (`6 MiB` in flight), and `8x` parallel Telegram download slices (`32 MiB` server LRU cache).
- **Reliable Background Android Uploads & Graceful Crash Guard**: Acquires `PARTIAL_WAKE_LOCK` + `WifiLock` during active transfers (`START_STICKY`), auto-recovers expired/restarted chunk sessions (`404`) mid-transfer, and prevents unawaited parallel Telegram stream rejections from terminating the Node server.
- **Non-Blocking Async Encrypt / Decrypt (`> 15 MB`) & Clear Vault Unlock 2FA Feedback**: Converts large files (`> 15 MB`) asynchronously on `/api/fs/set-encrypted` so reverse-proxy timeouts never occur, surfaces locked-Vault `403` messages in the player, and auto-sends + clearly labels **Telegram OTP (No Carrier SMS — delivered in Telegram Saved Messages / DM)**.

## Highlights from v1.5.0
- **Gemini AI Master On/Off Switch + Per-File "Ask Gemini" + Smart AI Search**: Toggle Gemini AI access ON or OFF anytime while keeping your saved API key. When ON, ask `gemini-4-hydrogen` about any specific document/image/media file (`POST /api/ai/file/ask`) or enable `✨ AI Search` (`?ai=1`).
- **Laptop & Desktop Highlight Video Clip Creator (Web Console)**: Render `1280x720` highlight clips directly in your laptop's Chrome/Edge browser (`<canvas>` + `AudioContext` + `MediaRecorder`) with zero Oracle VM load, upload straight to TeleCloud, and optionally download locally.
- **Music & Lyrics Studio for Highlight Clips (Phone, Laptop & Cloud GPU)**:
  - **Custom Audio Track**: Upload music from Phone or Laptop or pick an audio file already stored on TeleCloud.
  - **Gemini `lyria-3.5` AI Music + Aesthetic Moods**: Enter a style/feel prompt or click **🎲 Random Feel**, optionally write custom lyrics or generate aesthetic lyrics with Gemini (`POST /api/ai/lyrics`), and show timed lyric captions at the bottom of the clip.
- **Free Google Colab / Kaggle Cloud GPU Render Queue (`TeleCloud_Cloud_GPU_Renderer.ipynb`)**: Send heavy HD render jobs (including **ACE-Step 1.5** sung vocal/instrumental songs & `h264_nvenc` rendering) from Android or Web to your Cloud GPU Queue and run our 1-click notebook on Colab free T4 / Kaggle GPU — saving the finished MP4 straight back into TeleCloud with zero VM RAM spike.

## Highlights from v1.4.0
- **Gemini 4 Hydrogen AI People, OCR & Search (`gemini-4-hydrogen`)**: Upgraded default AI Vision model to **`gemini-4-hydrogen`** (plus **`gemini-3.5-flash-lite`** and **`gemini-4-neon`** options) for face/person clustering, naming & filtering, plus extracting searchable OCR text & scene tags in the same pass.
- **Deep Word Search Inside Files**: Search words and phrases inside **PDF**, **Word (`.docx`)**, **Excel (`.xlsx`/`.xls`/`.csv`)**, **Text/Code**, and **scanned image OCR** (encrypted Vault files stay AES-256-GCM sealed when locked), with inline context snippets in Drive search results.
- **Live `%`, Elapsed Time & Approximate `ETA`**: Real-time transfer percentage, elapsed timer (`MM:SS`), and smoothed `ETA` on Android Live Transfer Banner + foreground notification, Web Console upload bar, and Windows 11 `T:\` uploader.
- **Shared-Telegram Option for Family Accounts**: When creating a family account (`sister`, etc.), choose **Use Host's Linked Telegram** (creates a separate private Telegram channel on the host account with zero Telegram API/login setup required for family) OR **Own Telegram** (isolated login), while keeping every user's index, Vault, WebDAV mount, and shares 100% isolated.
- **On-Device Highlight Video Clip Creator (Android)**: Select photos/videos (or tap **Clip** on any recognized Person) to render a smooth hardware-encoded `1280x720` H.264 MP4 highlight reel directly on your phone and optionally upload it to TeleCloud (with Encryption Vault support) and/or save to `Movies/TeleCloud_Clips`.

## Highlights from v1.3.0
- **Smooth Zero-Buffer Video Streaming**: `5`-connection parallel Telegram block download + `20 MB` sliding read-ahead chunk cache + `ExoPlayer` `60s–120s` playback buffer.
- **`2–3x` Parallel `6 MB` Chunked Uploads + Encrypted Thumbnails (`/api/fs/thumb`)**: Concurrent client upload lanes + `8x` parallel Telegram upload slices + cached photo/video thumbnails + 1-tap `Gmail`/`Outlook`/`Yahoo` SMTP presets.

## Highlights from v1.2.0
- **Prominent Delete & Multi-Select Bulk Delete**: Direct red Delete buttons on every file/folder row, Icon Grid card, and inside preview viewers, plus **Select All / Multi-Select Bulk Delete** (`POST /api/fs/delete-batch`) that immediately purges orphaned Telegram parts too.
- **Encrypt Before Upload & In-Place Encrypt/Decrypt**: Toggle **`Encrypt: ON/OFF`** directly before picking/uploading files (Android toolbar, Urgent Push, Android Share sheet, Auto-Sync rules, Web toolbar, Windows `T:\` uploader), and encrypt or decrypt existing files in place via the item menu.
- **Dedicated `Vault & 2FA` Tab + All 2FA Options**: Manage your Zero-Knowledge Vault and 2-Factor Authentication in one place:
  - **Authenticator App (`TOTP` RFC 6238)** with rendered QR code + 1-tap `Open Authenticator App` + manual Base32 secret.
  - **Mobile Number / Telegram OTP** (shows your linked `+phone` and lets you send 6-digit OTPs to Saved Messages, another `+phone` contact, or `@username`).
  - **Email OTP (SMTPS / STARTTLS)** directly configurable from both Web & Android.
  - **24-Character Offline Recovery Key**.
  - Optional **`Require 2FA Code on Vault Unlock`** switch for 2-step Vault protection.
- **Password-Protected Public Link Sharing**: Explicit **`Password-Protect This Link`** switch in the Share dialog with **Random** password generator, **Show/Hide**, **Copy Link**, and **Copy Link + Password**.
- **Temp-Memory Cleanup & `Free Up Phone Space`**:
  - Streaming `4 MB` chunked uploads never copy full files into temporary storage.
  - Android sweeps stray PDF viewer caches on launch + adds **Clear App Temp Cache** in Settings and Google-Photos-style verified **Free Up Phone Space** in Auto-Sync.
  - Windows `T:\` app adds **`Auto-clear local temp cache`** on upload completion & unmount.

## Previous Highlights (v1.1.0 – v1.1.1)
- **Live Foreground Transfer Engine (`4 MB` Resumable Chunks)**: Real-time `↑ Upload` & `↓ Download` speed indicators (`KB/s`/`MB/s`), **Pause / Resume / Halt**, automatic byte-offset resume across Wi-Fi ↔ Mobile Data drops, per-DC GramJS mutex, and **⚡ Urgent Priority Push** (with Mobile Data override).
- **Scheduled Daily & Day-of-Week Backups**: Schedule backups periodically (`15m`/`1h`/`6h`), daily at a chosen time, or on specific days of the week (e.g. Sunday `02:00`), alongside immediate foreground **`Sync All Now`**.
- **Public Share Links (`/s/:token`) — View-Only or Downloadable**: View/Stream Only (`HTTP 403` blocks downloads) or View + Download, optional expiry (`24h`/`7d`/`30d`/`Never`), and optional password protection.
- **Multi-User Family Workspaces**: Create isolated accounts on the same VM with private folders, Telegram link, Encryption Vault, WebDAV mount, and public shares.
- **App Screen Lock (Android)**: 4–6 digit PIN + Biometric (`Fingerprint/Face`) unlock + configurable auto-lock timeout.
- **Selective File-Type Bulk Export & Sorting**: Export complete data or filter by **Images**, **Videos**, **Documents**, **Audio**, **Archives**, **Other**, or custom extensions; sort files by **Name**, **Date**, **Type**, or **Size** and toggle **List / Icon Grid** views.

---

## Core Features
- **Secondary Telegram Account Isolation**: Link a dedicated secondary Telegram account (`api_id` / `api_hash` from `my.telegram.org`) via **QR Code** or **Phone + 2FA**, keeping your main Telegram account isolated. Auto-creates a private `TeleCloud Drive` channel or lets you select/create any private channel inside the Web Console.
- **Zero-Download Direct Open & Streaming**:
  - **Video & Audio**: HTTP `Range` byte-seeking (`Media3 ExoPlayer` on Android/TV, HTML5 player on Web).
  - **Images**: Streaming viewer with pinch-to-zoom.
  - **PDF**: Native `PdfRenderer` temp-cache viewer (auto-deleted on close & swept on startup).
  - **Word (`.docx`) & Excel (`.xlsx`, `.xls`, `.csv`) & Text**: Rendered server-side in memory as clean HTML reader pages.
- **Zero-Knowledge Encryption Vault (`AES-256-CTR`)**:
  - Encrypts `/Encrypted` (`vault` mode), every upload (`full` mode), or individual files tagged `Encrypt: ON` with `scrypt` + `AES-256-GCM` key wrapping and random Telegram filenames, while still supporting instant video seeking.
- **Windows 11 Virtual Drive (`T:\`)**:
  - Mounts `/webdav/` as a native Windows File Explorer drive via `WinFsp` + `rclone` with smart LRU local caching + built-in `4 MB` resumable chunked uploader with Pause/Resume/Halt, pre-upload encryption toggle, and auto-purge temp cache.
- **Standard RFC 4918 WebDAV (`/webdav/`)**:
  - Works out of the box with CX File Explorer, Solid Explorer, Material Files, Kodi, VLC, macOS Finder, Windows 11, and Linux — isolating each family user's drive by their Basic Auth username.

---

## Quick Start

1. **Install Apps** from [GitHub Releases](https://github.com/VCAMLOARD/telecloud-drive/releases):
   - **Android Phone / Android TV**: Download `TeleCloud-Universal-Mobile-TV.apk`
   - **Windows 11 Laptop**: Download `TeleCloud-Windows11-VirtualDrive.zip`
2. **Deploy the Self-Hosted Server** on any Ubuntu VPS (Oracle Cloud Free Tier, etc.) following [SETUP_GUIDE.md](./SETUP_GUIDE.md).
3. **Never share your server URL, admin password, or `data/` directory** — every user runs their own private server instance.
