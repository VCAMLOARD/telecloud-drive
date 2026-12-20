# TeleCloud Drive v1.5.12 — Self-Hosting & User Guide

Follow these steps to deploy **TeleCloud Drive** on an Ubuntu Linux cloud VM (such as Oracle Cloud Always-Free Ubuntu) and connect your **Windows 11 Laptop**, **Android Phone**, **Smart Android TV**, **Family Members**, and **WebDAV Explorers**.

> **Privacy Note:** Your server credentials, Telegram session, file index, and user vaults live exclusively in `/home/ubuntu/telecloud-drive/data/` on your own VM.

---

## Part 1: Deploy or Upgrade the Server on Ubuntu Linux

SSH into your Ubuntu VM (`ssh ubuntu@YOUR_SERVER_IP`) and run:

### 1. Install Node.js 22 LTS (New Server Only)
```bash
NODE_VER="v22.14.0"
curl -fsSL "https://nodejs.org/dist/${NODE_VER}/node-${NODE_VER}-linux-x64.tar.xz" -o /tmp/node.tar.xz
sudo tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1
rm -f /tmp/node.tar.xz
node -v
```

### 2. Clone & Install Dependencies (New Server)
```bash
git clone https://github.com/VCAMLOARD/telecloud-drive.git ~/telecloud-repo
mkdir -p ~/telecloud-drive/data
cp -r ~/telecloud-repo/server/* ~/telecloud-drive/
cd ~/telecloud-drive
npm install --omit=dev --ignore-scripts
```
*(If upgrading an existing install from v1.1.x to v1.2.0, copy `src/`, `public/`, and `package.json`, keeping `data/` untouched, then run `sudo systemctl restart telecloud`.)*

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

## Part 3: Encryption Vault & 2-Factor Authentication (`Vault & 2FA`)
Open the **`Vault & 2FA`** tab (bottom bar on Android or top tab in Web Console):
1. Create your Vault passphrase and select:
   - **Vault Mode**: Encrypts files inside `/Encrypted` + any individual upload marked **`Encrypt: ON`** (recommended).
   - **Full Drive Mode**: Encrypts every new upload everywhere.
2. **Enable 2-Factor Recovery & Unlock Protection (while Vault is unlocked)**:
   - **Authenticator App (`TOTP`)**: Scan the on-screen QR code (or tap **`Open Authenticator App`** / copy the manual Base32 secret) in Google Authenticator, Aegis, Authy, or Bitwarden and verify the 6-digit code.
   - **Mobile Number / Telegram OTP**: Shows your linked Telegram phone number; send 6-digit OTPs to Saved Messages or optionally specify a `+phone` contact or `@username`, and verify with **`Send Test OTP`**.
   - **Email OTP (Optional)**: Configure SMTPS (`465`) or STARTTLS (`587`) host/user/app-password directly in Android or Web and test with **`Send Test Email OTP`**.
   - **24-Character Offline Recovery Key**: Generate and store offline.
   - **Optional 2-Step Unlock**: Turn on **`Require 2FA Code on Vault Unlock`** so unlocking the Vault asks for both your passphrase and a 2FA code from any configured method.
3. If you ever forget your Vault passphrase, tap **`Forgot Passphrase? Reset Vault`** and verify via any enabled 2FA method to set a new passphrase without losing encrypted files.

---

## Part 4: Install & Share Client Apps (v1.5.0)

Share these links with your own devices or family members:
- `https://<your-server-url>/downloads/TeleCloud.apk` (Android Phone & Smart Android TV)
- `https://<your-server-url>/downloads/TeleCloud-Windows11-VirtualDrive.zip` (Windows 11 PC)
- `https://<your-server-url>/downloads/TeleCloud_Cloud_GPU_Renderer.ipynb` (Google Colab / Kaggle Cloud GPU Worker)
- Or from [GitHub Releases](https://github.com/VCAMLOARD/telecloud-drive/releases).

### A. Android Mobile + Smart Android TV (`TeleCloud.apk`)
- **Pre-Upload Encryption (`Encrypt: ON/OFF`) & In-Place Encrypt/Decrypt**: Tap the **`Encrypt: OFF/ON`** chip in the Drive toolbar before uploading, inside **⚡ Urgent Push**, inside Android **Share → TeleCloud**, or per Auto-Sync folder rule. Use the item menu (`⋮`) to **Encrypt / Decrypt** existing files later.
- **Quick Delete & Multi-Select Bulk Delete**: Every list row, grid card, and preview viewer has a red **Delete** button. Tap **`Select`** to check multiple items and bulk-delete them (immediately purging Telegram message chunks too).
- **Temp Cache & Free Up Phone Space**: Android uploads stream directly in `4 MB` chunks without making whole-file temporary copies. Use **`Settings → Device Temp Cache → Clear Now`** to purge viewer temp files, or **`Auto-Sync → Free Up Phone Space`** (dry-run verified against server SHA-256 hashes & Vault state before removing synced local phone files).
- **Live Transfer Monitor (`%`, Speed, Elapsed, ETA) & Scheduled Sync**: Watch real-time `%`, `↑/↓` speed, elapsed timer, and smoothed `ETA`, pause/resume/halt anytime, push urgent files over Mobile Data, and schedule daily/weekly backups in `Auto-Sync`.
- **Highlight Video Clips, Music & Colab/Kaggle Cloud GPU**: In **Web Console (`🎬 Create Clip`)** or **Android (`Select -> Clip` / `People -> Clip`)**, pick **This Device** (Phone/Laptop render) or **Cloud GPU (Colab / Kaggle)**, choose silent, Phone/Laptop uploaded music, Drive audio, **Gemini Lyria 3.5 AI Music** (`🎲 Random Feel`), or **Colab ACE-Step 1.5**, and optionally add custom or **Gemini-written lyric captions**.
- **Gemini On/Off Toggle & Ask Gemini About Any File**: Toggle **Enable Gemini AI Access** ON/OFF without erasing your key; open any file's menu or preview and tap **✨ Ask Gemini** to summarize or ask specific questions about that file.
- **App Screen Lock**: Enable a 4–6 digit PIN + Fingerprint/Biometric unlock + auto-lock timeout in **`Settings`**.

### B. Family Multi-User Accounts (Isolated Workspaces)
1. Admin opens **Family Users** (Web) or **`Settings → Family Multi-User Accounts`** (Android).
2. Create an account (e.g., `sister` + password) and choose:
   - **Use Host's Linked Telegram (Zero Setup)**: Family member can upload immediately using their own private channel on the host's linked Telegram while keeping their files, Vault, shares, and WebDAV mount isolated.
   - **Own Telegram Account**: Family member links their own secondary Telegram API & account.
3. Send her the APK / Windows ZIP download link, your server HTTPS URL, and her username/password.

### C. Password-Protected Public Share Links (`/s/:token`)
Tap **Share** (`🔗`) on any file or folder:
- Choose **View / Stream Only** (`HTTP 403` blocks downloads) or **View + Download**.
- Toggle **`Password-Protect This Link`** to generate a strong random password (or enter your own), reveal/hide it, copy the link alone, or **`Copy + Pass`**.
- Set optional expiry (`24h`/`7d`/`30d`/`Never`).

### D. Windows 11 Virtual Drive (`TeleCloud-Windows11-VirtualDrive.zip`)
1. Extract the ZIP to `C:\TeleCloudDrive` and run `Start-TeleCloud-Drive.bat`.
2. Enter your Server URL, username, password, drive letter (`T:`), and click **1. Install WinFsp + Rclone** → **2. Mount Virtual Drive**.
3. Use **Upload Large Files (4MB Resumable Chunks)** with live `MB/s` status, **Pause**, **Halt**, optional **Encrypt uploaded files with Vault**, and **`Auto-clear local temp cache`** on upload completion & unmount.

---

## Part 5: Bulk & Selective File-Type Evacuation Download
Open **Bulk Backup Export** (Web or Android):
1. Choose `/` or a folder, set max size per ZIP part (`500 MB`, `1 GB`, `2 GB`, `5 GB`, `10 GB`, or `Single Archive`).
2. Select **Complete Data (All)** or filter to **Images**, **Videos**, **Documents**, **Audio**, **Archives**, **Other**, or custom extensions (`psd,raw,...`).
3. Download each streaming `STORE` ZIP part with zero server disk overhead.
