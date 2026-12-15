Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Net.Http

try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType](3072 -bor 12288)
} catch {
    try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch {}
}

[System.Windows.Forms.Application]::EnableVisualStyles()

$AppDir = Join-Path $env:LOCALAPPDATA "TeleCloudDrive"
$BinDir = Join-Path $AppDir "bin"
$CacheDir = Join-Path $AppDir "cache"
$RcloneExe = Join-Path $BinDir "rclone.exe"
$RcloneConf = Join-Path $AppDir "rclone.conf"
$RcloneLog = Join-Path $AppDir "rclone.log"
$SettingsPath = Join-Path $AppDir "settings.json"
$StartupLnk = Join-Path ([Environment]::GetFolderPath("Startup")) "TeleCloudDrive.lnk"
$RcloneRcUrl = "http://127.0.0.1:5572"
# rclone remote-control port is bound to localhost only and protected by a random per-session login,
# so a web page open in your browser cannot drive rclone (CSRF) or read your server settings.
$script:RcUser = "tcrc"
$script:RcPass = & {
    $rb = New-Object byte[] 24
    $rng = New-Object System.Security.Cryptography.RNGCryptoServiceProvider
    $rng.GetBytes($rb)
    $rng.Dispose()
    return ([Convert]::ToBase64String($rb) -replace '[^A-Za-z0-9]', '')
}
$script:RcHeaders = @{ Authorization = "Basic " + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes("$($script:RcUser):$($script:RcPass)")) }
$SrcIco = Join-Path $PSScriptRoot "telecloud.ico"
$AppIco = Join-Path $AppDir "telecloud.ico"
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

function Normalize-ServerUrl([string]$raw) {
    $u = [string]$raw
    $u = $u.Trim().TrimEnd('/')
    if ($u -match '/webdav$') { $u = $u -replace '/webdav$', '' }
    return $u.TrimEnd('/')
}

New-Item -ItemType Directory -Force -Path $AppDir, $BinDir, $CacheDir | Out-Null
if (Test-Path $SrcIco) {
    Copy-Item -Path $SrcIco -Destination $AppIco -Force -ErrorAction SilentlyContinue
}

if (-not ("TeleCloudShell" -as [type])) {
    try {
        Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class TeleCloudShell {
    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    public static extern void SHChangeNotify(int wEventId, int uFlags, IntPtr dwItem1, IntPtr dwItem2);
    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    public static extern void SHChangeNotify(int wEventId, int uFlags, string dwItem1, IntPtr dwItem2);
    [DllImport("mpr.dll", CharSet = CharSet.Unicode)]
    public static extern int WNetCancelConnection2(string lpName, int dwFlags, bool fForce);
}
"@ -ErrorAction SilentlyContinue
    } catch {}
}

function Refresh-ShellDrive([string]$drive, [bool]$added) {
    try {
        $root = ($drive.TrimEnd('\') + "\")
        if ($added) {
            [TeleCloudShell]::SHChangeNotify(0x00000100, 0x0005, $root, [IntPtr]::Zero) # SHCNE_DRIVEADD
        } else {
            [TeleCloudShell]::SHChangeNotify(0x00000080, 0x0005, $root, [IntPtr]::Zero) # SHCNE_DRIVEREMOVED
        }
        [TeleCloudShell]::SHChangeNotify(0x08000000, 0x0000, [IntPtr]::Zero, [IntPtr]::Zero) # SHCNE_ASSOCCHANGED
    } catch {}
}

function Clear-GhostNetworkDrive([string]$drive) {
    $foundGhost = $false
    $drv = $drive.TrimEnd('\')
    $letter = $drv.TrimEnd(':').ToUpper()
    try {
        if ([TeleCloudShell]::WNetCancelConnection2($drv, 1, $true) -eq 0) { $foundGhost = $true }
    } catch {}
    try { cmd /c "net use $drv /delete /y >nul 2>&1" } catch {}
    $netReg = "HKCU:\Network\$letter"
    if (Test-Path $netReg) {
        $foundGhost = $true
        Remove-Item -Path $netReg -Recurse -Force -ErrorAction SilentlyContinue
    }
    $mpRoot = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\MountPoints2"
    if (Test-Path $mpRoot) {
        Get-ChildItem -Path $mpRoot -ErrorAction SilentlyContinue | ForEach-Object {
            if ($_.PSChildName -eq $letter -or $_.PSChildName -like "##server#*" -or $_.PSChildName -like "*TeleCloud*") {
                if ($_.PSChildName -like "##server#*") { $foundGhost = $true }
                Remove-Item -Path $_.PSPath -Recurse -Force -ErrorAction SilentlyContinue
            }
        }
    }
    return $foundGhost
}

function Restart-WindowsExplorerShell {
    try {
        Stop-Process -Name "explorer" -Force -ErrorAction SilentlyContinue
        Start-Sleep -Milliseconds 700
        Start-Process "explorer.exe"
    } catch {}
}

function Set-DriveIcon([string]$drive, [string]$label, [bool]$tryAdminHklm = $false) {
    $letter = $drive.TrimEnd(':', '\').ToUpper()
    $iconVal = "`"$AppIco`",0"
    $paths = @(
        "HKCU:\Software\Classes\Applications\Explorer.exe\Drives\$letter",
        "HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\DriveIcons\$letter",
        "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Explorer\DriveIcons\$letter"
    )
    $hklmOk = $false
    foreach ($baseKey in $paths) {
        try {
            New-Item -Path "$baseKey\DefaultLabel" -Force -ErrorAction Stop | Out-Null
            Set-ItemProperty -Path "$baseKey\DefaultLabel" -Name "(Default)" -Value $label -ErrorAction Stop
            if (Test-Path $AppIco) {
                New-Item -Path "$baseKey\DefaultIcon" -Force -ErrorAction Stop | Out-Null
                Set-ItemProperty -Path "$baseKey\DefaultIcon" -Name "(Default)" -Value $iconVal -ErrorAction Stop
            }
            if ($baseKey -like "HKLM:*") { $hklmOk = $true }
        } catch {}
    }
    if ($tryAdminHklm -and -not $hklmOk -and (Test-Path $AppIco)) {
        try {
            $safeIcon = $iconVal.Replace("'", "''")
            $safeLabel = $label.Replace("'", "''")
            $psCmd = "New-Item -Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Explorer\DriveIcons\$letter\DefaultIcon','HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Explorer\DriveIcons\$letter\DefaultLabel' -Force | Out-Null; Set-ItemProperty -Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Explorer\DriveIcons\$letter\DefaultIcon' -Name '(Default)' -Value '$safeIcon'; Set-ItemProperty -Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Explorer\DriveIcons\$letter\DefaultLabel' -Name '(Default)' -Value '$safeLabel'"
            $b64Cmd = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($psCmd))
            $p = Start-Process -FilePath "powershell.exe" -ArgumentList "-NoProfile -ExecutionPolicy Bypass -EncodedCommand $b64Cmd" -Verb RunAs -WindowStyle Hidden -Wait -PassThru
            if ($p.ExitCode -eq 0) { Update-Log "Applied machine-wide DriveIcons icon for ${letter}:\ in This PC." }
        } catch {}
    }
    Refresh-ShellDrive $drive $true
}

function Remove-DriveIcon([string]$drive) {
    $letter = $drive.TrimEnd(':', '\').ToUpper()
    foreach ($baseKey in @(
        "HKCU:\Software\Classes\Applications\Explorer.exe\Drives\$letter",
        "HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\DriveIcons\$letter",
        "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Explorer\DriveIcons\$letter"
    )) {
        try {
            if (Test-Path $baseKey) { Remove-Item -Path $baseKey -Recurse -Force -ErrorAction SilentlyContinue }
        } catch {}
    }
    Refresh-ShellDrive $drive $false
}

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
        serverUrl = (Normalize-ServerUrl $url)
        username  = $user.Trim()
        passEnc   = (Protect-Secret $pass)
        drive     = $drive
        cacheSize = $cache
        autoMount = [bool]$autoMount
    }
    [System.IO.File]::WriteAllText($SettingsPath, ($obj | ConvertTo-Json), $Utf8NoBom)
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
    $cleanUrl = (Normalize-ServerUrl $url) + "/webdav/"
    $obscured = & $RcloneExe obscure $pass
    $conf = "[telecloud]`r`ntype = webdav`r`nurl = $cleanUrl`r`nvendor = other`r`nuser = $user`r`npass = $obscured`r`n"
    [System.IO.File]::WriteAllText($RcloneConf, $conf, $Utf8NoBom)
}

function Mount-Drive {
    $url = Normalize-ServerUrl $txtUrl.Text
    $txtUrl.Text = $url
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

    # Ensure no leftover rclone instance holds the drive letter or RC port
    try { Invoke-RestMethod -Uri "$RcloneRcUrl/core/quit" -Method Post -Headers $script:RcHeaders -TimeoutSec 2 | Out-Null; Start-Sleep -Milliseconds 600 } catch {}
    Get-Process -Name "rclone" -ErrorAction SilentlyContinue | ForEach-Object {
        try {
            if ($_.Path -and $_.Path -eq $RcloneExe) { $_.Kill(); $_.WaitForExit(1500) | Out-Null }
        } catch {}
    }

    try {
        $health = Invoke-RestMethod -Uri "$url/api/health" -Method Get -TimeoutSec 8
        if ($url -match '\.ts\.net$' -and $health.directHttps -and $health.directHttps.trusted -and $health.directHttps.url) {
            $dhUrl = Normalize-ServerUrl $health.directHttps.url
            $ans = [System.Windows.Forms.MessageBox]::Show(
                "A much faster Direct HTTPS address is active on your server:`r`n$dhUrl`r`n`r`nSwitch from slow .ts.net to Direct HTTPS automatically?",
                "TeleCloud Drive", "YesNo", "Question"
            )
            if ($ans -eq "Yes") {
                $url = $dhUrl
                $txtUrl.Text = $url
                Update-Log "Switched Server URL to fast Direct HTTPS: $url"
            }
        }
    } catch {
        Update-Log "Health check note ($url): $($_.Exception.Message)"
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

    # Purge any old disconnected Network Drive / \\server mapping from earlier versions
    $hadGhost = Clear-GhostNetworkDrive $drive
    if ($hadGhost) { Update-Log "Cleared stale Network Drive registry mapping on $drive." }

    if (Test-Path $RcloneLog) { Remove-Item $RcloneLog -Force -ErrorAction SilentlyContinue }
    $args = @(
        "mount", "telecloud:", $drive,
        "--config", "`"$RcloneConf`"",
        "--volname", "`"TeleCloud Drive`"",
        "--rc",
        "--rc-addr", "127.0.0.1:5572",
        "--rc-user", $script:RcUser,
        "--rc-pass", $script:RcPass,
        "--vfs-cache-mode", "full",
        "--vfs-cache-max-size", $cache,
        "--vfs-cache-max-age", "24h",
        "--vfs-disk-space-total-size", "1T",
        "--vfs-read-chunk-size", "4M",
        "--vfs-read-chunk-size-limit", "32M",
        "--vfs-read-ahead", "16M",
        "--contimeout", "15s",
        "--timeout", "60s",
        "--low-level-retries", "3",
        "--dir-cache-time", "15s",
        "--cache-dir", "`"$CacheDir`"",
        "--log-file", "`"$RcloneLog`"",
        "--log-level", "ERROR"
    )
    Update-Log "Mounting TeleCloud Drive on $drive (Local Drive Mode, Cache $cache)..."
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $RcloneExe
    $psi.Arguments = ($args -join " ")
    $psi.CreateNoWindow = $true
    $psi.UseShellExecute = $false
    $script:MountProc = [System.Diagnostics.Process]::Start($psi)

    Start-Sleep -Milliseconds 1800
    if ($script:MountProc.HasExited) {
        $errTail = ""
        if (Test-Path $RcloneLog) {
            $errTail = (Get-Content $RcloneLog -Tail 4 -ErrorAction SilentlyContinue) -join " | "
        }
        Update-Log "Mount exited (code $($script:MountProc.ExitCode)): $errTail"
        $lblStatus.Text = "Status: Mount failed"
        $lblStatus.ForeColor = [System.Drawing.Color]::Salmon
        if ($errTail) {
            [System.Windows.Forms.MessageBox]::Show("Mount failed:`r`n$errTail", "TeleCloud Drive", "OK", "Error") | Out-Null
        }
    } else {
        $script:MountedDrive = $drive
        Set-DriveIcon $drive "TeleCloud Drive"
        Update-Log "Mounted cleanly at $drive\ (Fixed Local Drive with custom icon)"
        $lblStatus.Text = "Status: Mounted on $drive"
        $lblStatus.ForeColor = [System.Drawing.Color]::LightGreen
        if ($hadGhost) {
            $refAns = [System.Windows.Forms.MessageBox]::Show(
                "Removed an old disconnected Network Drive entry on $drive from an earlier version.`r`nRefresh Windows Explorer now so the red X disappears and the new drive icon appears under 'Devices and drives'?",
                "TeleCloud Drive", "YesNo", "Information"
            )
            if ($refAns -eq "Yes") {
                Restart-WindowsExplorerShell
                Start-Sleep -Milliseconds 400
                Set-DriveIcon $drive "TeleCloud Drive"
            }
        }
    }
}

function Unmount-Drive {
    $drv = if ($script:MountedDrive) { $script:MountedDrive } else { $cmbDrive.SelectedItem.ToString() }
    $gracefulOk = $false
    try {
        Invoke-RestMethod -Uri "$RcloneRcUrl/core/quit" -Method Post -Headers $script:RcHeaders -TimeoutSec 3 | Out-Null
        $gracefulOk = $true
    } catch {}
    if ($script:MountProc -and -not $script:MountProc.HasExited) {
        if (-not $script:MountProc.WaitForExit(3500)) {
            try { $script:MountProc.Kill(); $script:MountProc.WaitForExit(2000) | Out-Null } catch {}
        }
    }
    Clear-GhostNetworkDrive $drv | Out-Null
    Remove-DriveIcon $drv
    $script:MountProc = $null
    $script:MountedDrive = $null
    Update-Log $(if ($gracefulOk) { "Drive $drv unmounted cleanly." } else { "Drive $drv disconnected." })
    $lblStatus.Text = "Status: Disconnected"
    $lblStatus.ForeColor = [System.Drawing.Color]::LightGray
    if ($chkAutoPurge.Checked -and (Test-Path $CacheDir)) {
        Remove-Item "$CacheDir\*" -Recurse -Force -ErrorAction SilentlyContinue
        Update-Log "Auto-purged local temp cache on unmount."
    }
}

function Upload-LargeFiles {
    $url = Normalize-ServerUrl $txtUrl.Text
    $txtUrl.Text = $url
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
    $url = Normalize-ServerUrl $txtUrl.Text
    $txtUrl.Text = $url
    $user = $txtUser.Text.Trim()
    $pass = $txtPass.Text
    if ([string]::IsNullOrWhiteSpace($url) -or [string]::IsNullOrWhiteSpace($pass)) {
        [System.Windows.Forms.MessageBox]::Show("Enter Server URL, Username, and Password first.", "TeleCloud Drive") | Out-Null
        return
    }
    $pair = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes("${user}:${pass}"))
    $hdrs = @{ Authorization = "Basic $pair" }

    $dlg = New-Object System.Windows.Forms.Form
    $dlg.Text = "Unlock Encryption Vault (Supports 2FA)"
    $dlg.Size = New-Object System.Drawing.Size(430, 310)
    $dlg.StartPosition = "CenterParent"
    $dlg.BackColor = [System.Drawing.Color]::FromArgb(15, 23, 42)
    $dlg.ForeColor = [System.Drawing.Color]::FromArgb(241, 245, 249)
    $dlg.Font = New-Object System.Drawing.Font("Segoe UI", 9.5)
    $dlg.FormBorderStyle = "FixedDialog"
    $dlg.MaximizeBox = $false
    $dlg.MinimizeBox = $false

    $lPw = New-Object System.Windows.Forms.Label
    $lPw.Text = "Vault Passphrase:"; $lPw.Location = New-Object System.Drawing.Point(18, 16); $lPw.AutoSize = $true
    $dlg.Controls.Add($lPw)

    $tPw = New-Object System.Windows.Forms.TextBox
    $tPw.Location = New-Object System.Drawing.Point(18, 38); $tPw.Size = New-Object System.Drawing.Size(375, 26)
    $tPw.UseSystemPasswordChar = $true
    $tPw.BackColor = [System.Drawing.Color]::FromArgb(30, 41, 59); $tPw.ForeColor = [System.Drawing.Color]::White
    $dlg.Controls.Add($tPw)

    $lM = New-Object System.Windows.Forms.Label
    $lM.Text = "2FA Method (shown automatically if 2FA is active):"; $lM.Location = New-Object System.Drawing.Point(18, 76); $lM.AutoSize = $true; $lM.Visible = $false
    $dlg.Controls.Add($lM)

    $cmbM = New-Object System.Windows.Forms.ComboBox
    $cmbM.Location = New-Object System.Drawing.Point(18, 98); $cmbM.Size = New-Object System.Drawing.Size(245, 26)
    $cmbM.DropDownStyle = "DropDownList"; $cmbM.Visible = $false
    $cmbM.BackColor = [System.Drawing.Color]::FromArgb(30, 41, 59); $cmbM.ForeColor = [System.Drawing.Color]::White
    $dlg.Controls.Add($cmbM)

    $bSend = New-Object System.Windows.Forms.Button
    $bSend.Text = "Send 6-Digit OTP"; $bSend.Location = New-Object System.Drawing.Point(272, 97); $bSend.Size = New-Object System.Drawing.Size(121, 28)
    $bSend.FlatStyle = "Flat"; $bSend.BackColor = [System.Drawing.Color]::FromArgb(30, 41, 59); $bSend.ForeColor = [System.Drawing.Color]::White
    $bSend.Visible = $false
    $dlg.Controls.Add($bSend)

    $lCode = New-Object System.Windows.Forms.Label
    $lCode.Text = "6-Digit Code (Telegram / Authenticator / Email):"; $lCode.Location = New-Object System.Drawing.Point(18, 136); $lCode.AutoSize = $true; $lCode.Visible = $false
    $dlg.Controls.Add($lCode)

    $tCode = New-Object System.Windows.Forms.TextBox
    $tCode.Location = New-Object System.Drawing.Point(18, 158); $tCode.Size = New-Object System.Drawing.Size(375, 26)
    $tCode.BackColor = [System.Drawing.Color]::FromArgb(30, 41, 59); $tCode.ForeColor = [System.Drawing.Color]::White; $tCode.Visible = $false
    $dlg.Controls.Add($tCode)

    $lInfo = New-Object System.Windows.Forms.Label
    $lInfo.Text = "Encrypted files stay readable in Explorer while unlocked."; $lInfo.Location = New-Object System.Drawing.Point(18, 194); $lInfo.Size = New-Object System.Drawing.Size(375, 32)
    $lInfo.ForeColor = [System.Drawing.Color]::LightSkyBlue
    $dlg.Controls.Add($lInfo)

    $bGo = New-Object System.Windows.Forms.Button
    $bGo.Text = "Unlock Vault"; $bGo.Location = New-Object System.Drawing.Point(18, 232); $bGo.Size = New-Object System.Drawing.Size(185, 32)
    $bGo.FlatStyle = "Flat"; $bGo.BackColor = [System.Drawing.Color]::FromArgb(2, 132, 199); $bGo.ForeColor = [System.Drawing.Color]::White
    $dlg.Controls.Add($bGo)

    $bCancel = New-Object System.Windows.Forms.Button
    $bCancel.Text = "Cancel"; $bCancel.Location = New-Object System.Drawing.Point(215, 232); $bCancel.Size = New-Object System.Drawing.Size(178, 32)
    $bCancel.FlatStyle = "Flat"; $bCancel.BackColor = [System.Drawing.Color]::FromArgb(30, 41, 59); $bCancel.ForeColor = [System.Drawing.Color]::White
    $bCancel.Add_Click({ $dlg.Close() })
    $dlg.Controls.Add($bCancel)

    $sendOtp = {
        $sel = if ($cmbM.SelectedItem) { $cmbM.SelectedItem.ToString() } else { "telegram" }
        if ($sel -eq "totp") {
            $lInfo.Text = "Enter the 6-digit code from your Authenticator app."
            return
        }
        try {
            $lInfo.Text = "Sending 6-digit OTP via $sel..."
            $oRes = Invoke-RestMethod -Uri "$url/api/vault/recovery/send-otp" -Method Post -Headers $hdrs -ContentType "application/json" -Body (@{ method = $sel; purpose = "unlock" } | ConvertTo-Json)
            $lInfo.Text = "6-digit OTP sent to $($oRes.sentTo). Enter it above and click Unlock Vault."
            Update-Log "Vault 2FA OTP sent via $sel to $($oRes.sentTo)"
        } catch {
            $lInfo.Text = "OTP send failed: $($_.Exception.Message)"
        }
    }
    $bSend.Add_Click($sendOtp)

    $bGo.Add_Click({
        $vp = $tPw.Text
        if ([string]::IsNullOrWhiteSpace($vp)) { $lInfo.Text = "Enter Vault Passphrase first."; return }
        $payload = @{ password = $vp }
        if ($tCode.Visible) {
            $cVal = $tCode.Text.Trim()
            if ([string]::IsNullOrWhiteSpace($cVal)) { $lInfo.Text = "Enter the 6-digit 2FA code."; return }
            $payload["twoFactorMethod"] = $cmbM.SelectedItem.ToString()
            $payload["twoFactorCode"] = $cVal
        }
        try {
            $res = Invoke-RestMethod -Uri "$url/api/vault/unlock" -Method Post -Headers $hdrs -ContentType "application/json" -Body ($payload | ConvertTo-Json)
            if ($res.need2fa) {
                $cmbM.Items.Clear()
                foreach ($m in $res.methods) { [void]$cmbM.Items.Add($m) }
                if ($cmbM.Items.Count -gt 0) { $cmbM.SelectedIndex = 0 }
                $lM.Visible = $true; $cmbM.Visible = $true; $bSend.Visible = $true; $lCode.Visible = $true; $tCode.Visible = $true
                $bGo.Text = "Verify 2FA & Unlock"
                if ($cmbM.SelectedItem -and $cmbM.SelectedItem.ToString() -ne "totp") {
                    & $sendOtp
                } else {
                    $lInfo.Text = "Enter 6-digit Authenticator code and click Verify 2FA & Unlock."
                }
                $tCode.Focus() | Out-Null
                return
            }
            if ($res.unlocked) {
                $lblVault.Text = "Vault: Unlocked"
                $lblVault.ForeColor = [System.Drawing.Color]::LightGreen
                try { Invoke-RestMethod -Uri "$RcloneRcUrl/vfs/forget" -Method Post -Headers $script:RcHeaders -TimeoutSec 2 | Out-Null } catch {}
                Update-Log "Encryption Vault unlocked! Encrypted files in $($cmbDrive.SelectedItem)\ are now readable."
                $dlg.Close()
                [System.Windows.Forms.MessageBox]::Show("Encryption Vault unlocked!", "TeleCloud Drive", "OK", "Information") | Out-Null
            } else {
                $lInfo.Text = "Could not unlock Vault."
            }
        } catch {
            $lInfo.Text = "Unlock error: $($_.Exception.Message)"
            Update-Log "Vault unlock failed: $($_.Exception.Message)"
        }
    })

    $dlg.AcceptButton = $bGo
    $dlg.ShowDialog($form) | Out-Null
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
if (Test-Path $AppIco) {
    try { $form.Icon = New-Object System.Drawing.Icon($AppIco) } catch {}
}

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
$btnUnmount = Add-Button "Unmount Drive"              20 300 116 32
$btnOpen    = Add-Button "Open Explorer"              143 300 116 32
$btnApplyIcon = Add-Button "Apply Drive Icon"         266 300 116 32
$btnPurge   = Add-Button "Purge Cache"                389 300 116 32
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
$btnApplyIcon.Add_Click({
    $drv = $cmbDrive.SelectedItem.ToString()
    if (Clear-GhostNetworkDrive $drv) { Update-Log "Cleared stale network mapping on $drv." }
    Set-DriveIcon $drv "TeleCloud Drive" $true
    $ans = [System.Windows.Forms.MessageBox]::Show("Drive icon updated for $drv`r`nRestart Windows Explorer now to display the mascot icon and storage bar in This PC?", "TeleCloud Drive", "YesNo", "Question")
    if ($ans -eq "Yes") {
        Restart-WindowsExplorerShell
        Start-Sleep -Milliseconds 400
        Set-DriveIcon $drv "TeleCloud Drive"
    }
})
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
$trayMenu.Items.Add("Refresh Explorer Drive Icon", $null, {
    $drv = $cmbDrive.SelectedItem.ToString()
    if (Clear-GhostNetworkDrive $drv) { Update-Log "Cleared stale network mapping on $drv." }
    Set-DriveIcon $drv "TeleCloud Drive"
    Restart-WindowsExplorerShell
}) | Out-Null
$trayMenu.Items.Add("Exit TeleCloud", $null, { $script:AllowClose = $true; Unmount-Drive; $tray.Visible = $false; $form.Close() }) | Out-Null

$tray = New-Object System.Windows.Forms.NotifyIcon
$tray.Icon = if (Test-Path $AppIco) { try { New-Object System.Drawing.Icon($AppIco) } catch { [System.Drawing.SystemIcons]::Application } } else { [System.Drawing.SystemIcons]::Application }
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

if ($saved.autoMount) {
    try { Update-StartupShortcut $true } catch {}
}
if ($args -contains "--automount" -and $saved.serverUrl -and $saved.passEnc) {
    $form.Add_Shown({ Mount-Drive; $form.Hide() })
}

[System.Windows.Forms.Application]::Run($form)
