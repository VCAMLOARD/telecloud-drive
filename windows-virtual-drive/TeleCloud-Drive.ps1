Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Net.Http

[System.Windows.Forms.Application]::EnableVisualStyles()

$AppDir = Join-Path $env:LOCALAPPDATA "TeleCloudDrive"
$BinDir = Join-Path $AppDir "bin"
$CacheDir = Join-Path $AppDir "cache"
$RcloneExe = Join-Path $BinDir "rclone.exe"
$RcloneConf = Join-Path $AppDir "rclone.conf"
$SettingsPath = Join-Path $AppDir "settings.json"
$StartupLnk = Join-Path ([Environment]::GetFolderPath("Startup")) "TeleCloudDrive.lnk"

New-Item -ItemType Directory -Force -Path $AppDir, $BinDir, $CacheDir | Out-Null

$script:MountProc = $null
$script:AllowClose = $false
$script:UploadPaused = $false
$script:UploadHalted = $false

function Protect-Secret([string]$plain) {
    if ([string]::IsNullOrEmpty($plain)) { return "" }
    $sec = ConvertTo-SecureString $plain -AsPlainText -Force
    return ConvertFrom-SecureString $sec
}

function Unprotect-Secret([string]$enc) {
    if ([string]::IsNullOrEmpty($enc)) { return "" }
    try {
        $sec = ConvertTo-SecureString $enc
        $bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
        return [System.Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr)
    } catch { return "" }
}

function Load-Settings {
    if (Test-Path $SettingsPath) {
        try { return (Get-Content $SettingsPath -Raw | ConvertFrom-Json) } catch {}
    }
    return [PSCustomObject]@{
        serverUrl = ""
        username  = "admin"
        passEnc   = ""
        drive     = "T:"
        cacheSize = "5G"
        autoMount = $false
    }
}

function Save-Settings($url, $user, $pass, $drive, $cache, $autoMount) {
    $obj = [PSCustomObject]@{
        serverUrl = $url.Trim().TrimEnd('/')
        username  = $user.Trim()
        passEnc   = (Protect-Secret $pass)
        drive     = $drive
        cacheSize = $cache
        autoMount = [bool]$autoMount
    }
    $obj | ConvertTo-Json | Set-Content -Path $SettingsPath -Encoding UTF8
}

function Test-WinFspInstalled {
    return (Test-Path "C:\Program Files (x86)\WinFsp\bin\winfsp-x64.dll") -or
           (Test-Path "C:\Program Files\WinFsp\bin\winfsp-x64.dll")
}

function Update-Log([string]$msg) {
    $ts = (Get-Date).ToString("HH:mm:ss")
    $txtLog.AppendText("[$ts] $msg`r`n")
}

function Install-Dependencies {
    $btnDeps.Enabled = $false
    try {
        if (-not (Test-WinFspInstalled)) {
            Update-Log "Installing WinFsp (virtual drive kernel driver)..."
            $wg = Get-Command winget -ErrorAction SilentlyContinue
            if ($wg) {
                $p = Start-Process winget -ArgumentList "install --id WinFsp.WinFsp -e --accept-source-agreements --accept-package-agreements --silent" -Wait -PassThru
                if ($p.ExitCode -ne 0 -and -not (Test-WinFspInstalled)) {
                    throw "winget WinFsp install returned exit code $($p.ExitCode)."
                }
            } else {
                Update-Log "Downloading WinFsp MSI from GitHub..."
                $rel = Invoke-RestMethod "https://api.github.com/repos/winfsp/winfsp/releases/latest" -Headers @{"User-Agent"="TeleCloudDrive"}
                $msiAsset = $rel.assets | Where-Object { $_.name -like "*.msi" } | Select-Object -First 1
                $msiPath = Join-Path $env:TEMP "winfsp-setup.msi"
                Invoke-WebRequest -Uri $msiAsset.browser_download_url -OutFile $msiPath
                Start-Process msiexec.exe -ArgumentList "/i `"$msiPath`" /qn" -Wait
            }
            Update-Log "WinFsp ready!"
        } else {
            Update-Log "WinFsp is already installed."
        }

        if (-not (Test-Path $RcloneExe)) {
            Update-Log "Downloading Rclone for Windows x64..."
            $zipPath = Join-Path $env:TEMP "rclone-win64.zip"
            $extractDir = Join-Path $env:TEMP "rclone-extract"
            if (Test-Path $extractDir) { Remove-Item $extractDir -Recurse -Force }
            Invoke-WebRequest -Uri "https://downloads.rclone.org/rclone-current-windows-amd64.zip" -OutFile $zipPath
            Expand-Archive -Path $zipPath -DestinationPath $extractDir -Force
            $found = Get-ChildItem -Path $extractDir -Filter "rclone.exe" -Recurse | Select-Object -First 1
            Copy-Item $found.FullName -Destination $RcloneExe -Force
            Remove-Item $zipPath, $extractDir -Recurse -Force -ErrorAction SilentlyContinue
            Update-Log "Rclone installed to $RcloneExe"
        } else {
            Update-Log "Rclone is already installed."
        }
        [System.Windows.Forms.MessageBox]::Show("WinFsp and Rclone are installed and ready!", "TeleCloud Drive", "OK", "Information") | Out-Null
    } catch {
        Update-Log "Dependency install failed: $($_.Exception.Message)"
        [System.Windows.Forms.MessageBox]::Show("Failed: $($_.Exception.Message)", "TeleCloud Drive", "OK", "Error") | Out-Null
    } finally {
        $btnDeps.Enabled = $true
    }
}

function Write-RcloneConfig([string]$url, [string]$user, [string]$pass) {
    $cleanUrl = $url.Trim().TrimEnd('/') + "/webdav/"
    $obscured = & $RcloneExe obscure $pass
    $conf = @"
[telecloud]
type = webdav
url = $cleanUrl
vendor = other
user = $user
pass = $obscured
"@
    Set-Content -Path $RcloneConf -Value $conf -Encoding UTF8
}

function Mount-Drive {
    $url = $txtUrl.Text.Trim().TrimEnd('/')
    $user = $txtUser.Text.Trim()
    $pass = $txtPass.Text
    $drive = $cmbDrive.SelectedItem.ToString()
    $cache = $cmbCache.SelectedItem.ToString()

    if ([string]::IsNullOrWhiteSpace($url) -or [string]::IsNullOrWhiteSpace($user) -or [string]::IsNullOrWhiteSpace($pass)) {
        [System.Windows.Forms.MessageBox]::Show("Please fill in Server URL, Username, and Password.", "TeleCloud Drive", "OK", "Warning") | Out-Null
        return
    }
    if (-not (Test-WinFspInstalled) -or -not (Test-Path $RcloneExe)) {
        [System.Windows.Forms.MessageBox]::Show("Please click 'Install WinFsp + Rclone' first.", "TeleCloud Drive", "OK", "Warning") | Out-Null
        return
    }
    if ($script:MountProc -and -not $script:MountProc.HasExited) {
        Update-Log "Drive is already mounted."
        return
    }

    Save-Settings $url $user $pass $drive $cache $chkAuto.Checked
    Write-RcloneConfig $url $user $pass

    try {
        $pair = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes("${user}:${pass}"))
        $stRes = Invoke-RestMethod -Uri "$url/api/status" -Method Get -Headers @{ Authorization = "Basic $pair" } -TimeoutSec 10
        if ($stRes.vault -and $stRes.vault.enabled) {
            if ($stRes.vault.unlocked) {
                $lblVault.Text = "Vault: Unlocked"
                $lblVault.ForeColor = [System.Drawing.Color]::LightGreen
            } else {
                $lblVault.Text = "Vault: LOCKED"
                $lblVault.ForeColor = [System.Drawing.Color]::Gold
                Update-Log "WARNING: Encryption Vault is LOCKED! Click 'Unlock Encryption Vault' to view encrypted photos/files."
            }
        } else {
            $lblVault.Text = "Vault: Off"
            $lblVault.ForeColor = [System.Drawing.Color]::LightGray
        }
    } catch {
        Update-Log "Status check note: $($_.Exception.Message)"
    }

    $args = @(
        "mount", "telecloud:", $drive,
        "--config", "`"$RcloneConf`"",
        "--volname", "`"TeleCloud Drive`"",
        "--vfs-cache-mode", "full",
        "--vfs-cache-max-size", $cache,
        "--vfs-cache-max-age", "24h",
        "--vfs-read-chunk-size", "4M",
        "--vfs-read-chunk-size-limit", "32M",
        "--vfs-read-ahead", "16M",
        "--contimeout", "15s",
        "--timeout", "60s",
        "--low-level-retries", "3",
        "--dir-cache-time", "15s",
        "--cache-dir", "`"$CacheDir`"",
        "--network-mode"
    )
    Update-Log "Mounting TeleCloud Drive on $drive (Smart Cache $cache)..."
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $RcloneExe
    $psi.Arguments = ($args -join " ")
    $psi.CreateNoWindow = $true
    $psi.UseShellExecute = $false
    $script:MountProc = [System.Diagnostics.Process]::Start($psi)

    Start-Sleep -Milliseconds 1500
    if ($script:MountProc.HasExited) {
        Update-Log "Mount exited unexpectedly (code $($script:MountProc.ExitCode)). Check URL/credentials."
        $lblStatus.Text = "Status: Mount failed"
        $lblStatus.ForeColor = [System.Drawing.Color]::Salmon
    } else {
        Update-Log "Mounted successfully at $drive\"
        $lblStatus.Text = "Status: Mounted on $drive"
        $lblStatus.ForeColor = [System.Drawing.Color]::LightGreen
    }
}

function Unmount-Drive {
    if ($script:MountProc -and -not $script:MountProc.HasExited) {
        try {
            $script:MountProc.Kill()
            $script:MountProc.WaitForExit(3000) | Out-Null
            Update-Log "Drive unmounted."
        } catch {}
    }
    $script:MountProc = $null
    $lblStatus.Text = "Status: Disconnected"
    $lblStatus.ForeColor = [System.Drawing.Color]::LightGray
    if ($chkAutoPurge.Checked -and (Test-Path $CacheDir)) {
        Remove-Item "$CacheDir\*" -Recurse -Force -ErrorAction SilentlyContinue
        Update-Log "Auto-purged local temp cache on unmount."
    }
}

function Upload-LargeFiles {
    $url = $txtUrl.Text.Trim().TrimEnd('/')
    $user = $txtUser.Text.Trim()
    $pass = $txtPass.Text
    if ([string]::IsNullOrWhiteSpace($url) -or [string]::IsNullOrWhiteSpace($pass)) {
        [System.Windows.Forms.MessageBox]::Show("Enter Server URL and credentials first.", "TeleCloud Drive") | Out-Null
        return
    }
    $ofd = New-Object System.Windows.Forms.OpenFileDialog
    $ofd.Multiselect = $true
    $ofd.Title = "Select file(s) to upload to TeleCloud Drive (4MB resumable chunks)"
    if ($ofd.ShowDialog() -ne "OK") { return }

    $remoteDir = [Microsoft.VisualBasic.Interaction]::InputBox("Target folder inside TeleCloud Drive (e.g. /Movies or /Encrypted):", "Target Folder", "/")
    if ([string]::IsNullOrWhiteSpace($remoteDir)) { return }
    $remoteDir = "/" + $remoteDir.Trim().Trim('/')
    if ($remoteDir -eq "/") { $remoteDir = "" }

    $script:UploadPaused = $false
    $script:UploadHalted = $false
    $btnUpload.Enabled = $false
    $btnPauseUpload.Enabled = $true
    $btnPauseUpload.Text = "Pause Upload"
    $btnHaltUpload.Enabled = $true

    try {
        $loginBody = @{ username = $user; password = $pass } | ConvertTo-Json
        $loginRes = Invoke-RestMethod -Uri "$url/api/auth/login" -Method Post -ContentType "application/json" -Body $loginBody
        $tok = $loginRes.token

        $http = New-Object System.Net.Http.HttpClient
        $http.Timeout = [TimeSpan]::FromMinutes(10)
        $http.DefaultRequestHeaders.Authorization = New-Object System.Net.Http.Headers.AuthenticationHeaderValue("Bearer", $tok)

        $chunkSize = 4 * 1024 * 1024
        foreach ($localPath in $ofd.FileNames) {
            if ($script:UploadHalted) { break }
            $fi = Get-Item $localPath
            $targetPath = "$remoteDir/$($fi.Name)"
            Update-Log "Starting 4MB resumable upload: $targetPath ($([Math]::Round($fi.Length / 1MB, 2)) MB)"
            $initBodyObj = @{ path = $targetPath; size = $fi.Length; mtime = ([DateTimeOffset]$fi.LastWriteTimeUtc).ToUnixTimeMilliseconds() }
            if ($chkEncryptUpload.Checked) { $initBodyObj["encrypt"] = $true }
            $initBody = $initBodyObj | ConvertTo-Json
            $initRes = Invoke-RestMethod -Uri "$url/api/upload/init" -Method Post -Headers @{ Authorization = "Bearer $tok" } -ContentType "application/json" -Body $initBody
            $uploadId = $initRes.uploadId

            $fs = [System.IO.File]::OpenRead($localPath)
            $buf = New-Object byte[] $chunkSize
            $fileSw = [System.Diagnostics.Stopwatch]::StartNew()
            try {
                [long]$offset = 0
                $retries = 0
                while ($offset -lt $fi.Length -and -not $script:UploadHalted) {
                    while ($script:UploadPaused -and -not $script:UploadHalted) {
                        $lblStatus.Text = "Upload PAUSED: $($fi.Name) ($([Math]::Round($offset / 1MB, 1)) / $([Math]::Round($fi.Length / 1MB, 1)) MB)"
                        [System.Windows.Forms.Application]::DoEvents()
                        Start-Sleep -Milliseconds 150
                    }
                    if ($script:UploadHalted) { break }

                    $fs.Seek($offset, [System.IO.SeekOrigin]::Begin) | Out-Null
                    $read = $fs.Read($buf, 0, $chunkSize)
                    if ($read -le 0) { break }

                    $sw = [System.Diagnostics.Stopwatch]::StartNew()
                    try {
                        $content = New-Object System.Net.Http.ByteArrayContent($buf, 0, $read)
                        $content.Headers.ContentType = [System.Net.Http.Headers.MediaTypeHeaderValue]::Parse("application/octet-stream")
                        $task = $http.PutAsync("$url/api/upload/$uploadId/chunk?offset=$offset", $content)
                        while (-not $task.IsCompleted) {
                            [System.Windows.Forms.Application]::DoEvents()
                            Start-Sleep -Milliseconds 30
                        }
                        $resp = $task.GetAwaiter().GetResult()
                        if (-not $resp.IsSuccessStatusCode) {
                            throw "HTTP $([int]$resp.StatusCode)"
                        }
                        $sw.Stop()
                        $mbps = if ($sw.Elapsed.TotalSeconds -gt 0.05) { [Math]::Round(($read / 1MB) / $sw.Elapsed.TotalSeconds, 2) } else { 0 }
                        $offset += $read
                        $retries = 0
                        $pct = [Math]::Round(($offset * 100.0) / [Math]::Max(1, $fi.Length), 1)
                        $elSec = [int][Math]::Floor($fileSw.Elapsed.TotalSeconds)
                        $avgBps = if ($fileSw.Elapsed.TotalSeconds -gt 0.5) { $offset / $fileSw.Elapsed.TotalSeconds } else { 0 }
                        $etaSec = if ($avgBps -gt 0 -and $fi.Length -gt $offset) { [int][Math]::Ceiling(($fi.Length - $offset) / $avgBps) } else { 0 }
                        $elStr = [TimeSpan]::FromSeconds($elSec).ToString("mm\:ss")
                        $etaStr = if ($etaSec -gt 0) { " | ETA ~" + [TimeSpan]::FromSeconds($etaSec).ToString("mm\:ss") } else { "" }
                        $lblStatus.Text = "Uploading $($fi.Name): $pct% ($mbps MB/s) | $elStr$etaStr"
                        [System.Windows.Forms.Application]::DoEvents()
                    } catch {
                        if ($script:UploadHalted) { break }
                        $retries++
                        if ($retries -gt 5) { throw "Network failed after 5 retries: $($_.Exception.Message)" }
                        Update-Log "Chunk error ($($_.Exception.Message)); checking server offset (retry $retries/5)..."
                        Start-Sleep -Milliseconds (1500 * $retries)
                        try {
                            $st = Invoke-RestMethod -Uri "$url/api/upload/$uploadId/status" -Method Get -Headers @{ Authorization = "Bearer $tok" }
                            if ($null -ne $st.received) { $offset = [long]$st.received }
                        } catch {}
                    }
                }
            } finally { $fs.Dispose() }

            if ($script:UploadHalted) {
                Invoke-RestMethod -Uri "$url/api/upload/$uploadId" -Method Delete -Headers @{ Authorization = "Bearer $tok" } -ErrorAction SilentlyContinue | Out-Null
                Update-Log "Upload halted and cleaned up: $targetPath"
                break
            }

            Invoke-RestMethod -Uri "$url/api/upload/$uploadId/complete" -Method Post -Headers @{ Authorization = "Bearer $tok" } | Out-Null
            Update-Log "Completed upload: $targetPath"
        }

        $lblStatus.Text = if ($script:MountProc -and -not $script:MountProc.HasExited) { "Status: Mounted on $($cmbDrive.SelectedItem)" } else { "Status: Ready" }
        if (-not $script:UploadHalted) {
            if ($chkAutoPurge.Checked -and (Test-Path $CacheDir)) {
                Remove-Item "$CacheDir\*" -Recurse -Force -ErrorAction SilentlyContinue
                Update-Log "Auto-purged local temp cache."
            }
            [System.Windows.Forms.MessageBox]::Show("Upload completed!", "TeleCloud Drive", "OK", "Information") | Out-Null
        }
    } catch {
        Update-Log "Upload error: $($_.Exception.Message)"
        [System.Windows.Forms.MessageBox]::Show("Upload failed: $($_.Exception.Message)", "TeleCloud Drive", "OK", "Error") | Out-Null
    } finally {
        $btnUpload.Enabled = $true
        $btnPauseUpload.Enabled = $false
        $btnPauseUpload.Text = "Pause Upload"
        $btnHaltUpload.Enabled = $false
    }
}

function Unlock-ServerVault {
    $url = $txtUrl.Text.Trim().TrimEnd('/')
    $user = $txtUser.Text.Trim()
    $pass = $txtPass.Text
    if ([string]::IsNullOrWhiteSpace($url) -or [string]::IsNullOrWhiteSpace($pass)) {
        [System.Windows.Forms.MessageBox]::Show("Enter Server URL, Username, and Password first.", "TeleCloud Drive") | Out-Null
        return
    }
    $vaultPass = [Microsoft.VisualBasic.Interaction]::InputBox("Enter your Encryption Vault Passphrase (unlocks encrypted photos & files on this server):", "Unlock Encryption Vault", "")
    if ([string]::IsNullOrWhiteSpace($vaultPass)) { return }
    try {
        $pair = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes("${user}:${pass}"))
        $body = @{ passphrase = $vaultPass } | ConvertTo-Json
        $res = Invoke-RestMethod -Uri "$url/api/vault/unlock" -Method Post -Headers @{ Authorization = "Basic $pair" } -ContentType "application/json" -Body $body
        if ($res.requires2fa) {
            [System.Windows.Forms.MessageBox]::Show("2FA is enabled on your Vault. Please complete Vault unlock from the Android app or Web Console.", "TeleCloud Drive", "OK", "Information") | Out-Null
            return
        }
        $lblVault.Text = "Vault: Unlocked"
        $lblVault.ForeColor = [System.Drawing.Color]::LightGreen
        Update-Log "Encryption Vault unlocked! Encrypted files in $($cmbDrive.SelectedItem)\ are now readable."
        [System.Windows.Forms.MessageBox]::Show("Encryption Vault unlocked!", "TeleCloud Drive", "OK", "Information") | Out-Null
    } catch {
        Update-Log "Vault unlock failed: $($_.Exception.Message)"
        [System.Windows.Forms.MessageBox]::Show("Vault unlock failed: $($_.Exception.Message)", "TeleCloud Drive", "OK", "Error") | Out-Null
    }
}

function Update-StartupShortcut([bool]$enable) {
    if ($enable) {
        $ws = New-Object -ComObject WScript.Shell
        $sc = $ws.CreateShortcut($StartupLnk)
        $sc.TargetPath = "wscript.exe"
        $vbs = Join-Path $PSScriptRoot "Launch-Silent.vbs"
        $sc.Arguments = "`"$vbs`" --automount"
        $sc.WorkingDirectory = $PSScriptRoot
        $sc.Save()
    } elseif (Test-Path $StartupLnk) {
        Remove-Item $StartupLnk -Force
    }
}

Add-Type -AssemblyName Microsoft.VisualBasic
$saved = Load-Settings

$form = New-Object System.Windows.Forms.Form
$form.Text = "TeleCloud Drive - Windows 11 Virtual Drive"
$form.Size = New-Object System.Drawing.Size(540, 690)
$form.StartPosition = "CenterScreen"
$form.BackColor = [System.Drawing.Color]::FromArgb(15, 23, 42)
$form.ForeColor = [System.Drawing.Color]::FromArgb(241, 245, 249)
$form.Font = New-Object System.Drawing.Font("Segoe UI", 9.5)
$form.FormBorderStyle = "FixedDialog"
$form.MaximizeBox = $false

function Add-Label($text, $x, $y) {
    $l = New-Object System.Windows.Forms.Label
    $l.Text = $text; $l.Location = New-Object System.Drawing.Point($x, $y); $l.AutoSize = $true
    $form.Controls.Add($l); return $l
}
function Add-TextBox($val, $x, $y, $w, $pw = $false) {
    $t = New-Object System.Windows.Forms.TextBox
    $t.Text = $val; $t.Location = New-Object System.Drawing.Point($x, $y); $t.Size = New-Object System.Drawing.Size($w, 26)
    $t.BackColor = [System.Drawing.Color]::FromArgb(30, 41, 59); $t.ForeColor = [System.Drawing.Color]::White
    if ($pw) { $t.UseSystemPasswordChar = $true }
    $form.Controls.Add($t); return $t
}
function Add-Button($text, $x, $y, $w, $h, $primary = $false) {
    $b = New-Object System.Windows.Forms.Button
    $b.Text = $text; $b.Location = New-Object System.Drawing.Point($x, $y); $b.Size = New-Object System.Drawing.Size($w, $h)
    $b.FlatStyle = "Flat"
    $b.BackColor = if ($primary) { [System.Drawing.Color]::FromArgb(2, 132, 199) } else { [System.Drawing.Color]::FromArgb(30, 41, 59) }
    $b.ForeColor = [System.Drawing.Color]::White
    $form.Controls.Add($b); return $b
}

$lblTitle = Add-Label "TeleCloud Virtual Drive Manager" 20 15
$lblTitle.Font = New-Object System.Drawing.Font("Segoe UI", 13, [System.Drawing.FontStyle]::Bold)
$lblStatus = Add-Label "Status: Disconnected" 20 44
$lblStatus.ForeColor = [System.Drawing.Color]::LightGray

Add-Label "Server HTTPS URL (from your Cloud VM):" 20 75
$txtUrl = Add-TextBox $saved.serverUrl 20 96 485

Add-Label "Username:" 20 132
$txtUser = Add-TextBox $saved.username 20 153 230

Add-Label "Password:" 275 132
$txtPass = Add-TextBox (Unprotect-Secret $saved.passEnc) 275 153 230 $true

Add-Label "Drive Letter:" 20 190
$cmbDrive = New-Object System.Windows.Forms.ComboBox
$cmbDrive.Location = New-Object System.Drawing.Point(20, 211); $cmbDrive.Size = New-Object System.Drawing.Size(110, 26)
$cmbDrive.DropDownStyle = "DropDownList"
$cmbDrive.BackColor = [System.Drawing.Color]::FromArgb(30, 41, 59); $cmbDrive.ForeColor = [System.Drawing.Color]::White
foreach ($c in 68..90) { [void]$cmbDrive.Items.Add("$([char]$c):") }
$cmbDrive.SelectedItem = if ($saved.drive) { $saved.drive } else { "T:" }
$form.Controls.Add($cmbDrive)

Add-Label "Smart Local Cache Limit:" 160 190
$cmbCache = New-Object System.Windows.Forms.ComboBox
$cmbCache.Location = New-Object System.Drawing.Point(160, 211); $cmbCache.Size = New-Object System.Drawing.Size(130, 26)
$cmbCache.DropDownStyle = "DropDownList"
$cmbCache.BackColor = [System.Drawing.Color]::FromArgb(30, 41, 59); $cmbCache.ForeColor = [System.Drawing.Color]::White
@("1G", "2G", "5G", "10G", "20G") | ForEach-Object { [void]$cmbCache.Items.Add($_) }
$cmbCache.SelectedItem = if ($saved.cacheSize) { $saved.cacheSize } else { "5G" }
$form.Controls.Add($cmbCache)

$chkAuto = New-Object System.Windows.Forms.CheckBox
$chkAuto.Text = "Auto-mount on Windows login"
$chkAuto.Location = New-Object System.Drawing.Point(310, 214); $chkAuto.AutoSize = $true
$chkAuto.Checked = [bool]$saved.autoMount
$chkAuto.Add_CheckedChanged({ Update-StartupShortcut $chkAuto.Checked })
$form.Controls.Add($chkAuto)

$btnDeps    = Add-Button "1. Install WinFsp + Rclone" 20 255 235 36
$btnMount   = Add-Button "2. Mount Virtual Drive"     270 255 235 36 $true
$btnUnmount = Add-Button "Unmount Drive"              20 300 155 32
$btnOpen    = Add-Button "Open in Explorer"           185 300 155 32
$btnPurge   = Add-Button "Purge Smart Cache"          350 300 155 32
$btnUpload      = Add-Button "Upload Large Files (4MB Resumable Chunks)" 20 342 295 36
$btnPauseUpload = Add-Button "Pause Upload" 322 342 94 36
$btnPauseUpload.Enabled = $false
$btnHaltUpload  = Add-Button "Halt" 422 342 83 36
$btnHaltUpload.Enabled = $false

$chkEncryptUpload = New-Object System.Windows.Forms.CheckBox
$chkEncryptUpload.Text = "Encrypt uploaded files (AES-256-CTR)"
$chkEncryptUpload.Location = New-Object System.Drawing.Point(20, 386); $chkEncryptUpload.AutoSize = $true
$form.Controls.Add($chkEncryptUpload)

$chkAutoPurge = New-Object System.Windows.Forms.CheckBox
$chkAutoPurge.Text = "Auto-clear local temp cache"
$chkAutoPurge.Location = New-Object System.Drawing.Point(290, 386); $chkAutoPurge.AutoSize = $true
$form.Controls.Add($chkAutoPurge)

$btnUnlockVault = Add-Button "Unlock Encryption Vault (to open Encrypted Photos/Files)" 20 414 345 32
$lblVault = Add-Label "Vault: Not checked" 375 421
$lblVault.ForeColor = [System.Drawing.Color]::LightGray

Add-Label "Activity Log:" 20 456
$txtLog = New-Object System.Windows.Forms.TextBox
$txtLog.Location = New-Object System.Drawing.Point(20, 478); $txtLog.Size = New-Object System.Drawing.Size(485, 160)
$txtLog.Multiline = $true; $txtLog.ReadOnly = $true; $txtLog.ScrollBars = "Vertical"
$txtLog.BackColor = [System.Drawing.Color]::FromArgb(2, 6, 23); $txtLog.ForeColor = [System.Drawing.Color]::LightGray
$form.Controls.Add($txtLog)

$btnDeps.Add_Click({ Install-Dependencies })
$btnMount.Add_Click({ Mount-Drive })
$btnUnmount.Add_Click({ Unmount-Drive })
$btnOpen.Add_Click({ Start-Process explorer.exe "$($cmbDrive.SelectedItem)\" })
$btnPurge.Add_Click({
    if (Test-Path $CacheDir) { Remove-Item "$CacheDir\*" -Recurse -Force -ErrorAction SilentlyContinue }
    Update-Log "Smart local cache cleared."
})
$btnUpload.Add_Click({ Upload-LargeFiles })
$btnPauseUpload.Add_Click({
    $script:UploadPaused = -not $script:UploadPaused
    $btnPauseUpload.Text = if ($script:UploadPaused) { "Resume" } else { "Pause Upload" }
    Update-Log $(if ($script:UploadPaused) { "Upload paused by user." } else { "Upload resumed by user." })
})
$btnHaltUpload.Add_Click({
    $script:UploadHalted = $true
    $script:UploadPaused = $false
    Update-Log "Halt requested - stopping upload..."
})
$btnUnlockVault.Add_Click({ Unlock-ServerVault })

$trayMenu = New-Object System.Windows.Forms.ContextMenuStrip
$trayMenu.Items.Add("Show Window", $null, { $form.Show(); $form.WindowState = "Normal" }) | Out-Null
$trayMenu.Items.Add("Mount Drive", $null, { Mount-Drive }) | Out-Null
$trayMenu.Items.Add("Unmount Drive", $null, { Unmount-Drive }) | Out-Null
$trayMenu.Items.Add("Exit TeleCloud", $null, { $script:AllowClose = $true; Unmount-Drive; $tray.Visible = $false; $form.Close() }) | Out-Null

$tray = New-Object System.Windows.Forms.NotifyIcon
$tray.Icon = [System.Drawing.SystemIcons]::Application
$tray.Text = "TeleCloud Virtual Drive"
$tray.ContextMenuStrip = $trayMenu
$tray.Visible = $true
$tray.Add_DoubleClick({ $form.Show(); $form.WindowState = "Normal" })

$form.Add_FormClosing({
    param($s, $e)
    if (-not $script:AllowClose) {
        $e.Cancel = $true
        $form.Hide()
        $tray.ShowBalloonTip(2000, "TeleCloud Drive", "Running in the system tray.", [System.Windows.Forms.ToolTipIcon]::Info)
    }
})

if ($args -contains "--automount" -and $saved.serverUrl -and $saved.passEnc) {
    $form.Add_Shown({ Mount-Drive; $form.Hide() })
}

[System.Windows.Forms.Application]::Run($form)
