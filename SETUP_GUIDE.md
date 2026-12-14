# TeleCloud Drive — Step-by-Step Self-Hosting & Setup Guide

Follow these steps to run your own completely private **TeleCloud Drive** server on an Ubuntu cloud VM (such as an Oracle Cloud Always-Free Ubuntu VM) and connect your **Windows 11 Laptop**, **Android Phone**, **Android TV**, and **WebDAV File Explorers**.

> **Privacy Note:** Your server credentials, Telegram session, and file index stay 100% private inside `/home/ubuntu/telecloud-drive/data/` on your own server.

---

## Part 1: Deploy the Server on Ubuntu Linux (5 Minutes)

SSH into your Ubuntu VM (`ssh ubuntu@YOUR_SERVER_IP`) and run:

### 1. Install Node.js 22 LTS
```bash
NODE_VER="v22.14.0"
curl -fsSL "https://nodejs.org/dist/${NODE_VER}/node-${NODE_VER}-linux-x64.tar.xz" -o /tmp/node.tar.xz
sudo tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1
rm -f /tmp/node.tar.xz
node -v
```

### 2. Clone & Install Server Dependencies
```bash
git clone https://github.com/VCAMLOARD/telecloud-drive.git ~/telecloud-repo
mkdir -p ~/telecloud-drive/data
cp -r ~/telecloud-repo/server/* ~/telecloud-drive/
cd ~/telecloud-drive
npm install --omit=dev --ignore-scripts
```

### 3. Create the 24/7 `systemd` Service (Low RAM: 128 MB Cap)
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
Save the generated **Username** (`admin`) and **Password** shown by `CREDENTIALS.txt`.

### 4. Expose Over Public HTTPS (Zero Client VPN Required)
Pick **one** of these options so your phone, laptop, and TV can reach your server via `https://` without opening firewall ports or toggling VPNs on your phone:

- **Option A — Tailscale Funnel (Recommended: Permanent Static URL, No Upload Size Cap)**
  1. Install Tailscale on the Ubuntu server (`curl -fsSL https://tailscale.com/install.sh | sh && sudo tailscale up`).
  2. Enable Funnel once in your Tailscale Admin console (`tailscale funnel --bg 3090` will print the 1-click activation link if not yet enabled).
  3. Run:
     ```bash
     sudo tailscale funnel --bg 3090
     sudo tailscale funnel status
     ```
  4. Your permanent HTTPS URL is `https://<your-machine>.<your-tailnet>.ts.net`.

- **Option B — Custom Domain + Caddy HTTPS**
  Point an A/AAAA DNS record to your VPS, open TCP 443, and proxy `https://cloud.yourdomain.com -> 127.0.0.1:3090`.

- **Option C — Cloudflare Quick Tunnel (Temporary Testing)**
  Install `cloudflared` and run `cloudflared tunnel --url http://127.0.0.1:3090`. *(Note: URL changes on restart and caps single HTTP requests at 100 MB, though the built-in chunked uploader handles multi-GB files.)*

---

## Part 2: Link Your Secondary Telegram Account & Choose Channel

Using a **secondary Telegram account** keeps your primary personal Telegram account 100% isolated.

1. Open your server's HTTPS URL in a browser and sign in with `admin` and the password from `CREDENTIALS.txt`.
2. Open the **Telegram Account** tab.
3. On your **secondary Telegram account**, log in at [my.telegram.org](https://my.telegram.org) → **API development tools** → create an app and copy `api_id` and `api_hash`.
4. Paste `api_id` and `api_hash` into **1. App API Keys** and click **Save & Validate API Keys**.
5. Click **Scan QR Code (Recommended)** and scan with your **secondary Telegram mobile app** (*Settings → Devices → Link Desktop Device*), **or** sign in via Phone Number + Code + 2FA.
6. **Storage Channel Selection**:
   - TeleCloud automatically creates and links a private broadcast channel named **`TeleCloud Drive`** in that secondary account.
   - To use a different private channel (or create a custom-named private channel), use **3. Storage Telegram Channel** right inside the **Telegram Account** tab.

---

## Part 3: Enable Encryption Vault (Optional)

1. Open the **Encryption Vault** tab.
2. Enter a passphrase (minimum 6 characters) and choose:
   - **Vault Mode (Recommended)**: Encrypts everything uploaded inside `/Encrypted` using `AES-256-CTR` with scrambled filenames on Telegram, while keeping normal folders unencrypted.
   - **Full Drive Mode**: Encrypts every newly uploaded file across the entire drive.
3. Keep your passphrase backed up safely — like Icedrive's zero-knowledge vault, forgotten passphrases cannot recover encrypted files.

---

## Part 4: Install Client Apps

Download pre-built binaries from [GitHub Releases](https://github.com/VCAMLOARD/telecloud-drive/releases) or directly from your server's **Connect Devices & WebDAV** tab:

### A. Android Phone & Smart Android TV (`TeleCloud-Universal-Mobile-TV.apk`)
1. Install `TeleCloud-Universal-Mobile-TV.apk` on your phone (or sideload onto your Android TV / Mi Box).
2. Enter your **Server HTTPS URL**, **Username**, and **Password**.
3. **Create Folders & Open Without Downloading**: Tap `+ New Folder` to organize folders, or tap any Video, Image, PDF, Word (`.docx`), or Excel (`.xlsx`) file to view/stream immediately without downloading.
4. **Selective Folder & File-Type Auto-Sync** (Phone):
   - Open the **Auto-Sync** tab → **+ Add Folder**.
   - Pick a local phone folder (e.g. `DCIM/Camera` or `Documents`).
   - Enter the destination cloud folder (e.g. `/PhoneBackup/Camera`).
   - Check only the file formats you want (`Images`, `Videos`, `Documents`, `Audio`, `Archives`, or custom extensions like `pdf,jpg`).
   - Choose `Wi-Fi only` and sync interval (`15m`, `1h`, `6h`). If Telegram hits a rate-limit cooldown, the SQLite sync ledger safely pauses and resumes remaining files on the next cycle with zero duplicates.

### B. Windows 11 Virtual Drive (`TeleCloud-Windows11-VirtualDrive.zip`)
1. Extract `TeleCloud-Windows11-VirtualDrive.zip` (e.g., to `C:\TeleCloudDrive`).
2. Double-click `Start-TeleCloud-Drive.bat` (or `Launch-Silent.vbs`).
3. Enter your **Server HTTPS URL**, **Username**, and **Password**, pick a drive letter (`T:` default) and smart local cache limit (`5G`), then click **1. Install WinFsp + Rclone**.
4. Click **2. Mount Virtual Drive** — `T:\` appears inside Windows 11 File Explorer with smart local caching!
5. *(Tip)* For uploading giant multi-GB files directly from Windows, click **Upload Large Files (>100 MB) Directly via Chunked API** inside the manager window.

### C. WebDAV Network File Explorers (Kodi, VLC, CX File Explorer, Solid Explorer, macOS)
Connect using:
- **URL**: `https://<your-server-url>/webdav/`
- **Username / Password**: Your TeleCloud Drive login credentials.

---

## Part 5: Bulk Evacuation Backup (Download Everything in Size-Capped Parts)
If you ever want to pull your files off Telegram:
1. Open **Bulk Backup Export** (in the Web Console or Android app).
2. Choose `/` (Entire Drive) or a specific folder and set your max download size per part (`500 MB`, `1 GB`, `2 GB`, `5 GB`, `10 GB`, or `Full Data`).
3. Click **Calculate Download Parts** and download each `STORE`-mode `.zip` part (with zero server disk used; files exceeding your cap can automatically be split into `.part001`, `.part002`, ... chunks).
