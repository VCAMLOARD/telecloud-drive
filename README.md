# TeleCloud Drive (v1.1.0)

**TeleCloud Drive** is a self-hosted, cross-platform personal cloud storage system powered by a private Telegram channel — inspired by **Tele2Drive** and **Icedrive**.

Access your files seamlessly from **Android Phones**, **Smart Android TVs**, **Windows 11 (`T:\` Virtual Drive)**, and **any WebDAV-compatible File Explorer** with zero local server disk bloat.

---

## What's New in v1.1.0
- **Live Foreground Transfer Engine (`4 MB` Resumable Chunks)**: Real-time `↑ Upload` & `↓ Download` speed indicators (`KB/s`/`MB/s`), **Pause / Resume / Halt** controls, automatic byte-offset resume across Wi-Fi ↔ Mobile Data drops, and **⚡ Urgent Priority Push** (with Mobile Data override).
- **Scheduled Daily & Day-of-Week Backups**: Schedule backups periodically (`15m`/`1h`/`6h`), daily at a chosen time (e.g. `02:00` night), or on specific days of the week (e.g. Sunday `02:00`), alongside immediate foreground **`Sync All Now`**.
- **Public Share Links (`/s/:token`) — View-Only or Downloadable**: Share any file or folder via link with either **View / Stream Only** (HTTP `403` blocks downloads) or **View + Download**, optional expiry (`24h`/`7d`/`30d`/`Never`), and optional password protection.
- **Multi-User Family Workspaces**: Create isolated accounts (`sister`, etc.) on the same VM — each user gets their own login, private folders, Telegram link, Encryption Vault, WebDAV mount, and public shares.
- **App Screen Lock (Android)**: 4–6 digit PIN + Biometric (`Fingerprint/Face`) unlock + configurable auto-lock timeout + quick Lock button.
- **Encryption Vault Passphrase Recovery**: Link your AES-256-CTR Vault to an **Authenticator App (`TOTP` RFC 6238)**, **Telegram Saved Messages OTP**, optional **SMTPS Email OTP**, or a **24-character Offline Recovery Key** to reset a forgotten passphrase without losing encrypted files.
- **Selective File-Type Bulk Export & Sorting**: Export complete data or filter by **Images**, **Videos**, **Documents**, **Audio**, **Archives**, **Other**, or custom extensions; sort files by **Name**, **Date**, **Type**, or **Size** and toggle between **List** and **Icon Grid** views.

---

## Core Features
- **Secondary Telegram Account Isolation**: Link a dedicated secondary Telegram account (`api_id` / `api_hash` from `my.telegram.org`) via **QR Code** or **Phone + 2FA**, keeping your main Telegram account isolated. Auto-creates a private `TeleCloud Drive` channel or lets you select/create any private channel inside the Web Console.
- **Zero-Download Direct Open & Streaming**:
  - **Video & Audio**: HTTP `Range` byte-seeking (`Media3 ExoPlayer` on Android/TV, HTML5 player on Web).
  - **Images**: Streaming viewer with pinch-to-zoom.
  - **PDF**: Native `PdfRenderer` temp-cache viewer (auto-deleted on close).
  - **Word (`.docx`) & Excel (`.xlsx`, `.xls`, `.csv`) & Text**: Rendered server-side in memory as clean HTML reader pages.
- **Zero-Knowledge Encryption Vault (`AES-256-CTR`)**:
  - Encrypts `/Encrypted` (`vault` mode) or all new uploads (`full` mode) with `scrypt` + `AES-256-GCM` key wrapping and random Telegram filenames, while still supporting instant video seeking.
- **Windows 11 Virtual Drive (`T:\`)**:
  - Mounts `/webdav/` as a native Windows File Explorer drive via `WinFsp` + `rclone` with smart LRU local caching + built-in `4 MB` resumable chunked uploader with Pause/Resume/Halt.
- **Standard RFC 4918 WebDAV (`/webdav/`)**:
  - Works out of the box with CX File Explorer, Solid Explorer, Material Files, Kodi, VLC, macOS Finder, Windows 11, and Linux — isolating each family user's drive by their Basic Auth username.

---

## Quick Start

1. **Install Apps** from [GitHub Releases](https://github.com/VCAMLOARD/telecloud-drive/releases):
   - **Android Phone / Android TV**: Download `TeleCloud-Universal-Mobile-TV.apk`
   - **Windows 11 Laptop**: Download `TeleCloud-Windows11-VirtualDrive.zip`
2. **Deploy the Self-Hosted Server** on any Ubuntu VPS (Oracle Cloud Free Tier, etc.) following [SETUP_GUIDE.md](./SETUP_GUIDE.md).
3. **Never share your server URL, admin password, or `data/` directory** — every user runs their own private server instance.
