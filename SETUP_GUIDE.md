# TeleCloud Drive v1.1.0 — Self-Hosting & User Guide

Follow these steps to deploy **TeleCloud Drive** on an Ubuntu Linux cloud VM (such as Oracle Cloud Always-Free Ubuntu) and connect your **Windows 11 Laptop**, **Android Phone**, **Smart Android TV**, **Family Members**, and **WebDAV Explorers**.

> **Privacy Note:** Your server credentials, Telegram session, file index, and user vaults live exclusively in `/home/ubuntu/telecloud-drive/data/` on your own VM.

---

## Part 1: Deploy the Server on Ubuntu Linux

SSH into your Ubuntu VM (`ssh ubuntu@YOUR_SERVER_IP`) and run:

### 1. Install Node.js 22 LTS
```bash
NODE_VER="v22.14.0"
curl -fsSL "https://nodejs.org/dist/${NODE_VER}/node-${NODE_VER}-linux-x64.tar.xz" -o /tmp/node.tar.xz
sudo tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1
rm -f /tmp/node.tar.xz
node -v
```

### 2. Clone & Install Dependencies
```bash
git clone https://github.com/VCAMLOARD/telecloud-drive.git ~/telecloud-repo
mkdir -p ~/telecloud-drive/data
cp -r ~/telecloud-repo/server/* ~/telecloud-drive/
cd ~/telecloud-drive
npm install --omit=dev --ignore-scripts
```
*(If upgrading an existing install, copy `src/`, `public/`, and `package.json`, keeping `data/` untouched!)*

### 3. Configure 24/7 `systemd` Service (Low Memory: 128 MB Cap)
```bash
sudo tee /etc/systemd/system/telecloud.service >/dev/null <<'EOF'
[Unit]
Description=TeleCloud Drive Headless Server
After=network-online.target

[Service]
User=ubuntu
WorkingDirectory=/home/ubuntu/telecloud-drive
Environment=PORT=3090
Environment=HOST=127.0.0.1
Environment=TELECLOUD_DATA_DIR=/home/ubuntu/telecloud-drive/data
ExecStart=/usr/local/bin/node --max-old-space-size=128 /home/ubuntu/telecloud-drive/src/server.js
MemoryMax=220M
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now telecloud
sleep 3
cat ~/telecloud-drive/data/CREDENTIALS.txt
```

### 4. Expose Over Permanent Public HTTPS (No Client VPN Toggle Required)
- **Option A — Tailscale Funnel (Recommended: Static HTTPS URL & Zero Upload Size Cap)**:
  ```bash
  curl -fsSL https://tailscale.com/install.sh | sh
  sudo tailscale up
  sudo tailscale funnel --bg 3090
  sudo tailscale funnel status
  ```
- **Option B — Custom Domain + Reverse Proxy** (`https://cloud.yourdomain.com -> 127.0.0.1:3090`).

---

## Part 2: Link Secondary Telegram Account & Channel
1. Open your server HTTPS URL in a browser and sign in with `admin` and the generated password.
2. Open the **Telegram Account** tab.
3. On your **secondary Telegram account**, create API keys at [my.telegram.org](https://my.telegram.org) → **API development tools**, then save `api_id` & `api_hash`.
4. Link via **Scan QR Code** (or Phone + Code + 2FA).
5. Use **3. Storage Telegram Channel** to pick an existing private channel or create a custom private storage channel.

---

## Part 3: Encryption Vault & Recovery Setup
1. Open **Encryption Vault** in Web or Android **Backup & Settings**.
2. Create your Vault passphrase and select:
   - **Vault Mode**: Encrypts files inside `/Encrypted` only (recommended).
   - **Full Drive Mode**: Encrypts every new upload everywhere.
3. **Link Recovery Methods (while Vault is unlocked)**:
   - **24-Character Offline Recovery Key**: Generate and save safely offline.
   - **Authenticator App (`TOTP`)**: Scan the QR code (or copy the manual Base32 secret) in Google Authenticator / Aegis / Authy / Bitwarden and confirm the 6-digit code.
   - **Telegram Saved Messages OTP**: 1-click toggle sending 6-digit reset OTPs to your linked Telegram Saved Messages.
   - **Email OTP (Optional)**: Configure SMTPS (`465`) or STARTTLS (`587`) credentials in the Web Console.
   If you ever forget your Vault passphrase, use **Forgot Passphrase? Reset Vault** with any enabled method to set a new passphrase without losing your encrypted files!

---

## Part 4: Install & Share Client Apps (v1.1.0)

Share these links with your own devices or family members:
- `https://<your-server-url>/downloads/TeleCloud.apk` (Android Phone & Smart Android TV)
- `https://<your-server-url>/downloads/TeleCloud-Windows11-VirtualDrive.zip` (Windows 11 PC)
- Or from [GitHub Releases](https://github.com/VCAMLOARD/telecloud-drive/releases).

### A. Android Mobile + Smart Android TV (`TeleCloud.apk`)
- **Sort & Grid View**: Sort by Name, Date, File Type, or Size and toggle between List and Icon Grid views.
- **Urgent Priority Upload + Mobile Data**: Tap **⚡ Urgent Push** (or **Share → TeleCloud** from any app) to jump files to the front of the queue and optionally allow Mobile Data upload.
- **Live Transfer Monitor & Pause/Halt**: Watch real-time `↑/↓` transfer speeds, pause during sensitive transactions or shutdowns, or halt transfers anytime. `4 MB` chunk resume automatically recovers across Wi-Fi ↔ Mobile Data switches.
- **Scheduled Backup (`Auto-Sync` tab)**: Pick Periodic (`15m`/`1h`/`6h`), Daily Time (e.g., `02:00` night), or Specific Days (e.g., Sunday `02:00`), plus immediate foreground **Sync All Now**.
- **App Screen Lock**: Enable a 4–6 digit PIN + Fingerprint/Biometric unlock + auto-lock timeout in **Backup & Settings**.

### B. Family Multi-User Accounts (Isolated Workspaces)
1. Admin opens **Family Users** (Web) or **Backup & Settings → Family Multi-User Accounts** (Android).
2. Create an account (e.g., `sister` + password).
3. Send her the APK / Windows ZIP download link, your server HTTPS URL, and her username/password. Her files, Telegram link, channel, Encryption Vault, WebDAV mount, and shares are completely isolated from `admin`.

### C. Public Share Links (`/s/:token`)
Tap **Share** on any file or folder and pick:
- **View / Stream Only**: Recipients can view/stream in their browser while downloads (`HTTP 403`) are blocked.
- **View + Download**: Recipients can preview and download files or folder ZIPs.
- Optional expiry (`24h`/`7d`/`30d`/`Never`) and share password.

### D. Windows 11 Virtual Drive (`TeleCloud-Windows11-VirtualDrive.zip`)
1. Extract the ZIP to `C:\TeleCloudDrive` and run `Start-TeleCloud-Drive.bat`.
2. Enter your Server URL, username, password, drive letter (`T:`), and click **1. Install WinFsp + Rclone** → **2. Mount Virtual Drive**.
3. Use **Upload Large Files (4MB Resumable Chunks)** with live `MB/s` status, **Pause**, and **Halt** for multi-GB uploads.

---

## Part 5: Bulk & Selective File-Type Evacuation Download
Open **Bulk Backup Export** (Web or Android):
1. Choose `/` or a folder, set max size per ZIP part (`500 MB`, `1 GB`, `2 GB`, `5 GB`, `10 GB`, or `Single Archive`).
2. Select **Complete Data (All)** or filter to **Images**, **Videos**, **Documents**, **Audio**, **Archives**, **Other**, or custom extensions (`psd,raw,...`).
3. Download each streaming `STORE` ZIP part with zero server disk overhead.
