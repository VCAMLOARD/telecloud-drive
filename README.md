# TeleCloud Drive

**TeleCloud Drive** is a self-hosted, cross-platform personal cloud storage system powered by a private Telegram channel — inspired by **Tele2Drive** and **Icedrive**.

Access your files seamlessly from **Android Phones**, **Smart Android TVs**, **Windows 11 (`T:\` Virtual Drive)**, and **any WebDAV-compatible File Explorer** with zero local server disk bloat.

---

## Features
- **Secondary Telegram Account Isolation**: Link a dedicated secondary Telegram account (`api_id` / `api_hash` from `my.telegram.org`) via **QR Code** or **Phone + 2FA**, keeping your main Telegram account isolated. Auto-creates a private `TeleCloud Drive` channel or lets you select/create any private channel inside the Web Console.
- **Zero-Download Direct Open & Streaming**:
  - **Video & Audio**: HTTP `Range` byte-seeking (`Media3 ExoPlayer` on Android/TV, HTML5 player on Web).
  - **Images**: Streaming viewer with pinch-to-zoom.
  - **PDF**: Native `PdfRenderer` temp-cache viewer (auto-deleted on close).
  - **Word (`.docx`) & Excel (`.xlsx`, `.xls`, `.csv`) & Text**: Rendered server-side in memory as clean HTML reader pages.
- **Icedrive-Style Zero-Knowledge Encryption Vault (`AES-256-CTR`)**:
  - Encrypts `/Encrypted` (Vault mode) or all new uploads (Full-Drive mode) with `scrypt` + `AES-256-GCM` key wrapping and random Telegram filenames, while still supporting instant video seeking.
- **Windows 11 Virtual Drive (`T:\`)**:
  - Mounts `/webdav/` as a native Windows File Explorer drive via `WinFsp` + `rclone` with smart LRU local caching + a built-in chunked uploader for multi-GB files.
- **Universal Android Mobile + Smart Android TV APK**:
  - Selective Folder Sync + Selective File-Type Auto-Upload (`Images`, `Videos`, `Documents`, `Audio`, `Archives`, or custom extensions) via Android `WorkManager` + SQLite deduplication ledger.
  - System Share target (`Share -> TeleCloud Drive`) + Android TV `LEANBACK_LAUNCHER` D-pad UI.
- **Size-Capped Bulk Evacuation Backup**:
  - Stream your entire drive or any folder as `STORE`-mode ZIP64 archives split by your max file size cap (`500 MB`, `1 GB`, `2 GB`, `5 GB`, `10 GB`, or `Full Data`).
- **Standard RFC 4918 WebDAV (`/webdav/`)**:
  - Works out of the box with CX File Explorer, Solid Explorer, Material Files, Kodi, VLC, macOS Finder, and Linux.
- **Automatic Quota & FloodWait Resume**:
  - Handles Telegram rate-limit cooldowns (`429 Retry-After`) gracefully so mobile sync clients resume automatically later without duplicating uploaded files.

---

## Quick Start

1. **Install Apps** from [GitHub Releases](https://github.com/VCAMLOARD/telecloud-drive/releases):
   - **Android Phone / Android TV**: Download `TeleCloud-Universal-Mobile-TV.apk`
   - **Windows 11 Laptop**: Download `TeleCloud-Windows11-VirtualDrive.zip`
2. **Deploy the Self-Hosted Server** on any Ubuntu VPS (Oracle Cloud Free Tier, etc.) following the full step-by-step instructions in [SETUP_GUIDE.md](./SETUP_GUIDE.md).
3. **Never share your server URL, admin password, or `data/config.json`** — every user runs their own private server instance backed by their own Telegram account.
