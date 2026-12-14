# TeleCloud Drive

Self-hosted personal cloud storage system backed by a private Telegram channel — inspired by **Tele2Drive** and **Icedrive**.

## Architecture
- **Headless Node.js Server (`server/`)**: Runs on Ubuntu Linux (`~60 MB` RAM idle, zero temporary disk usage), providing:
  - Secondary Telegram account login via QR scan or Phone + 2FA (`telegram` MTProto client).
  - Resumable chunked uploads (`12 MB` chunks) with automatic `1.9 GB` multi-part splitting.
  - Zero-download direct viewing & byte-range streaming for Video, Images, PDF, Word (`.docx`), Excel (`.xlsx`/`.xls`/`.csv`), and Text.
  - Standard RFC 4918 WebDAV endpoint (`/webdav/`) with HTTP Basic Auth.
  - Optional Zero-Knowledge `AES-256-CTR` encryption (`/Encrypted` vault or full-drive mode).
  - Size-capped streaming ZIP64 evacuation backup (`500 MB` / `1 GB` / `2 GB` / `5 GB` / `10 GB` / Full Data).
- **Windows 11 Virtual Drive (`windows-virtual-drive/`)**: Mounts `/webdav/` as a native File Explorer drive letter (`T:\`) with smart local caching (`WinFsp` + `rclone`), plus a built-in chunked uploader for multi-GB files.
- **Universal Android Mobile & Android TV APK (`android-app/`)**: Native Jetpack Compose app with folder creation, Media3 ExoPlayer streaming, zero-download PDF/Word/Excel previews, selective folder + selective file-type auto-sync, Share target, and bulk evacuation backup.
