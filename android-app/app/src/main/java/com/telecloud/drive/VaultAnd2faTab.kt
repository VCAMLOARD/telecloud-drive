package com.telecloud.drive

import android.content.Intent
import android.graphics.BitmapFactory
import android.net.Uri
import android.util.Base64
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.ContentCopy
import androidx.compose.material.icons.filled.Email
import androidx.compose.material.icons.filled.Lock
import androidx.compose.material.icons.filled.PhoneAndroid
import androidx.compose.material.icons.filled.Security
import androidx.compose.material.icons.filled.VpnKey
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

private fun decodeDataUrlBitmap(dataUrl: String): ImageBitmap? {
    if (dataUrl.isBlank() || !dataUrl.contains("base64,")) return null
    return try {
        val b64 = dataUrl.substringAfter("base64,")
        val bytes = Base64.decode(b64, Base64.DEFAULT)
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size)?.asImageBitmap()
    } catch (_: Exception) {
        null
    }
}

@Composable
fun VaultAnd2faTab(
    api: ApiClient,
    onNotify: (String) -> Unit
) {
    val context = LocalContext.current
    val clipboard = LocalClipboardManager.current
    val uiScope = rememberCoroutineScope()
    val scope = appAsyncScope

    var status by remember { mutableStateOf<ServerStatus?>(null) }
    var vaultPass by remember { mutableStateOf("") }

    var pending2faMethods by remember { mutableStateOf<List<String>>(emptyList()) }
    var selected2faMethod by remember { mutableStateOf("") }
    var twoFactorCode by remember { mutableStateOf("") }
    var otpDeliveryHint by remember { mutableStateOf("") }

    var generatedRecoveryKey by remember { mutableStateOf<String?>(null) }

    var totpSecret by remember { mutableStateOf<String?>(null) }
    var totpUri by remember { mutableStateOf<String?>(null) }
    var totpQrBitmap by remember { mutableStateOf<ImageBitmap?>(null) }
    var totpCodeInput by remember { mutableStateOf("") }

    var tgTargetInput by remember { mutableStateOf("") }

    var smtpHost by remember { mutableStateOf("smtp.gmail.com") }
    var smtpPort by remember { mutableStateOf("465") }
    var smtpUser by remember { mutableStateOf("") }
    var smtpPass by remember { mutableStateOf("") }
    var smtpTo by remember { mutableStateOf("") }
    var showAdvancedSmtp by remember { mutableStateOf(false) }

    var showResetVaultDialog by remember { mutableStateOf(false) }

    fun loadStatus() {
        uiScope.launch {
            try {
                val st = withContext(Dispatchers.IO) { api.getStatus() }
                status = st
                if (st.telegramTarget.isNotBlank() && tgTargetInput.isBlank()) {
                    tgTargetInput = st.telegramTarget
                }
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                onNotify(e.message ?: "Failed to load Vault status")
            }
        }
    }

    LaunchedEffect(Unit) { loadStatus() }

    Column(
        modifier = Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(14.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)
    ) {
        LiveTransferBanner()
        // Card 1: Vault Status & Unlock/2FA Gate
        Card(colors = CardDefaults.cardColors(containerColor = Color(0xFF111827))) {
            Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Icon(Icons.Default.Lock, contentDescription = null, tint = Color(0xFF38BDF8))
                    Spacer(Modifier.width(8.dp))
                    Text("Encryption Vault (AES-256-CTR)", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.Bold)
                }

                val st = status
                if (st == null) {
                    Text("Loading Vault status...", color = Color(0xFF94A3B8))
                } else {
                    Text(
                        when {
                            !st.vaultEnabled -> "Status: Not Set Up Yet"
                            st.vaultUnlocked -> "Status: UNLOCKED (${st.encryptionMode} mode)"
                            else -> "Status: LOCKED (${st.encryptionMode} mode)"
                        },
                        color = if (st.vaultUnlocked) Color(0xFF4ADE80) else Color(0xFFFBBF24),
                        fontWeight = FontWeight.Medium
                    )

                    if (!st.vaultUnlocked || !st.vaultEnabled) {
                        OutlinedTextField(
                            value = vaultPass,
                            onValueChange = { vaultPass = it },
                            label = { Text("Vault passphrase (min 6 chars)") },
                            visualTransformation = PasswordVisualTransformation(),
                            singleLine = true,
                            modifier = Modifier.fillMaxWidth()
                        )
                    }

                    if (pending2faMethods.isNotEmpty()) {
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .background(Color(0xFF1E293B), RoundedCornerShape(10.dp))
                                .padding(10.dp),
                            verticalArrangement = Arrangement.spacedBy(8.dp)
                        ) {
                            Text("Step 2: Enter 2FA Verification Code", fontWeight = FontWeight.SemiBold, color = Color(0xFF38BDF8))
                            Row(modifier = Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                pending2faMethods.forEach { m ->
                                    val lbl = when (m) {
                                        "totp" -> "Authenticator"
                                        "telegram" -> "Telegram OTP"
                                        else -> "Email OTP"
                                    }
                                    FilterChip(
                                        selected = selected2faMethod == m,
                                        onClick = {
                                            selected2faMethod = m
                                            otpDeliveryHint = ""
                                            if (m == "telegram" || m == "email") {
                                                scope.launch {
                                                    try {
                                                        val dest = withContext(Dispatchers.IO) { api.sendVaultRecoveryOtp(m, "unlock") }
                                                        val hint = "OTP sent to $dest (inside Telegram Saved Messages/DM, not carrier SMS)"
                                                        otpDeliveryHint = hint
                                                        onNotify(hint)
                                                    } catch (e: Exception) {
                                                        otpDeliveryHint = e.message ?: "Failed to send OTP"
                                                        onNotify(otpDeliveryHint)
                                                    }
                                                }
                                            }
                                        },
                                        label = { Text(lbl) }
                                    )
                                }
                            }
                            if (selected2faMethod == "telegram" || selected2faMethod == "email") {
                                Text(
                                    "TeleCloud sends Telegram OTPs inside the Telegram app (Saved Messages / DM), not carrier SMS.",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = Color(0xFF94A3B8)
                                )
                                if (otpDeliveryHint.isNotBlank()) {
                                    Text(otpDeliveryHint, style = MaterialTheme.typography.bodySmall, color = Color(0xFF86EFAC))
                                }
                                OutlinedButton(onClick = {
                                    scope.launch {
                                        try {
                                            val dest = withContext(Dispatchers.IO) { api.sendVaultRecoveryOtp(selected2faMethod, "unlock") }
                                            val hint = "2FA code sent to $dest (check Telegram Saved Messages/DM)"
                                            otpDeliveryHint = hint
                                            onNotify(hint)
                                        } catch (e: Exception) { onNotify(e.message ?: "Failed") }
                                    }
                                }) { Text("Resend 6-Digit 2FA OTP") }
                            }
                            OutlinedTextField(
                                value = twoFactorCode,
                                onValueChange = { twoFactorCode = it },
                                label = { Text("6-digit 2FA Code") },
                                singleLine = true,
                                modifier = Modifier.fillMaxWidth()
                            )
                        }
                    }

                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.horizontalScroll(rememberScrollState())) {
                        if (!st.vaultEnabled) {
                            Button(onClick = {
                                scope.launch {
                                    try {
                                        withContext(Dispatchers.IO) { api.setupVault(vaultPass, "vault") }
                                        vaultPass = ""
                                        onNotify("Vault created & unlocked!")
                                        loadStatus()
                                    } catch (e: Exception) { onNotify(e.message ?: "Error") }
                                }
                            }) { Text("Create Vault") }
                        } else if (!st.vaultUnlocked) {
                            Button(onClick = {
                                scope.launch {
                                    try {
                                        val res = withContext(Dispatchers.IO) {
                                            api.unlockVault(
                                                vaultPass,
                                                selected2faMethod.ifBlank { null },
                                                twoFactorCode.ifBlank { null }
                                            )
                                        }
                                        if (res.need2fa) {
                                            pending2faMethods = res.methods
                                            if (selected2faMethod !in res.methods) {
                                                selected2faMethod = res.methods.firstOrNull() ?: "totp"
                                            }
                                            if (selected2faMethod == "telegram" || selected2faMethod == "email") {
                                                try {
                                                    val dest = withContext(Dispatchers.IO) { api.sendVaultRecoveryOtp(selected2faMethod, "unlock") }
                                                    val hint = "2FA OTP sent to $dest (check Telegram Saved Messages/DM)"
                                                    otpDeliveryHint = hint
                                                    onNotify(hint)
                                                } catch (e: Exception) {
                                                    onNotify(e.message ?: "Enter your 2FA code to finish unlocking")
                                                }
                                            } else {
                                                onNotify("Enter your 2FA code to finish unlocking (or tap Telegram OTP / Email OTP)")
                                            }
                                        } else {
                                            vaultPass = ""
                                            twoFactorCode = ""
                                            otpDeliveryHint = ""
                                            pending2faMethods = emptyList()
                                            onNotify("Vault unlocked!")
                                            loadStatus()
                                        }
                                    } catch (e: Exception) { onNotify(e.message ?: "Unlock failed") }
                                }
                            }) { Text(if (pending2faMethods.isNotEmpty()) "Verify & Unlock" else "Unlock Vault") }
                        } else {
                            OutlinedButton(onClick = {
                                scope.launch {
                                    withContext(Dispatchers.IO) { api.lockVault() }
                                    onNotify("Vault locked")
                                    loadStatus()
                                }
                            }) { Text("Lock Vault") }
                        }

                        if (st.vaultEnabled) {
                            val nextMode = if (st.encryptionMode == "full") "vault" else "full"
                            OutlinedButton(onClick = {
                                scope.launch {
                                    try {
                                        withContext(Dispatchers.IO) { api.setVaultMode(nextMode) }
                                        onNotify("Switched scope to $nextMode mode")
                                        loadStatus()
                                    } catch (e: Exception) { onNotify(e.message ?: "Error") }
                                }
                            }) { Text("Mode: ${st.encryptionMode} → $nextMode") }
                            TextButton(onClick = { showResetVaultDialog = true }) { Text("Forgot Passphrase?") }
                        }
                    }

                    if (st.vaultEnabled && st.vaultUnlocked) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween
                        ) {
                            Column(modifier = Modifier.weight(1f)) {
                                Text("Require 2FA Code on Vault Unlock", fontWeight = FontWeight.Medium)
                                Text(
                                    if (st.enabled2faMethods.isEmpty()) "Enable Authenticator, Mobile OTP, or Email OTP below first"
                                    else "Active 2FA: ${st.enabled2faMethods.joinToString(", ")}",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = Color(0xFF94A3B8)
                                )
                            }
                            Switch(
                                checked = st.require2faOnUnlock,
                                enabled = st.enabled2faMethods.isNotEmpty(),
                                onCheckedChange = { want ->
                                    scope.launch {
                                        try {
                                            withContext(Dispatchers.IO) { api.setVaultRequire2fa(want) }
                                            onNotify(if (want) "2FA required on every Vault unlock" else "2FA unlock check turned off")
                                            loadStatus()
                                        } catch (e: Exception) { onNotify(e.message ?: "Failed") }
                                    }
                                }
                            )
                        }
                    }
                }
            }
        }

        // Card 2: Authenticator App (TOTP)
        Card(colors = CardDefaults.cardColors(containerColor = Color(0xFF111827))) {
            Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Icon(Icons.Default.Security, contentDescription = null, tint = Color(0xFF38BDF8))
                    Spacer(Modifier.width(8.dp))
                    Text("Authenticator App (TOTP 2FA)", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.Bold)
                }
                val st = status
                val unlocked = st?.vaultUnlocked == true
                Text(
                    if (st?.totpEnabled == true) "Status: LINKED (Google Authenticator / Aegis / Authy)"
                    else "Status: Not Linked. Works offline for Vault Unlock & Passphrase Recovery.",
                    color = if (st?.totpEnabled == true) Color(0xFF4ADE80) else Color(0xFF94A3B8),
                    style = MaterialTheme.typography.bodySmall
                )
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Button(enabled = unlocked, onClick = {
                        scope.launch {
                            try {
                                val (sec, uri, qrUrl) = withContext(Dispatchers.IO) { api.initVaultTotp() }
                                totpSecret = sec
                                totpUri = uri
                                totpQrBitmap = decodeDataUrlBitmap(qrUrl)
                            } catch (e: Exception) { onNotify(e.message ?: "Failed") }
                        }
                    }) { Text(if (st?.totpEnabled == true) "Re-link Authenticator" else "Setup Authenticator") }
                    if (st?.totpEnabled == true) {
                        OutlinedButton(colors = ButtonDefaults.outlinedButtonColors(contentColor = Color(0xFFFCA5A5)), onClick = {
                            scope.launch {
                                try {
                                    withContext(Dispatchers.IO) { api.disableVaultRecoveryMethod("totp") }
                                    onNotify("Authenticator unlinked")
                                    loadStatus()
                                } catch (e: Exception) { onNotify(e.message ?: "Error") }
                            }
                        }) { Text("Unlink") }
                    }
                }
                if (!unlocked && st?.vaultEnabled == true) {
                    Text("Unlock your Vault above to set up or change Authenticator.", style = MaterialTheme.typography.bodySmall, color = Color(0xFFFBBF24))
                }
                totpSecret?.let { sec ->
                    totpQrBitmap?.let { bmp ->
                        Image(
                            bitmap = bmp,
                            contentDescription = "Authenticator QR",
                            modifier = Modifier
                                .size(190.dp)
                                .background(Color.White, RoundedCornerShape(10.dp))
                                .padding(8.dp)
                                .align(Alignment.CenterHorizontally)
                        )
                    }
                    Text("Manual Secret: $sec", style = MaterialTheme.typography.bodySmall, color = Color(0xFF38BDF8))
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        OutlinedButton(onClick = { clipboard.setText(AnnotatedString(sec)); onNotify("Secret copied") }) {
                            Icon(Icons.Default.ContentCopy, contentDescription = null)
                            Spacer(Modifier.width(4.dp))
                            Text("Copy Secret")
                        }
                        totpUri?.let { uriStr ->
                            OutlinedButton(onClick = {
                                try {
                                    context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(uriStr)))
                                } catch (_: Exception) {
                                    onNotify("No Authenticator app handled otpauth:// — paste the secret manually")
                                }
                            }) { Text("Open Authenticator App") }
                        }
                    }
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                        OutlinedTextField(
                            value = totpCodeInput,
                            onValueChange = { totpCodeInput = it },
                            label = { Text("Enter 6-digit code") },
                            modifier = Modifier.weight(1f),
                            singleLine = true
                        )
                        Button(onClick = {
                            scope.launch {
                                try {
                                    withContext(Dispatchers.IO) { api.confirmVaultTotp(totpCodeInput) }
                                    totpSecret = null; totpUri = null; totpQrBitmap = null; totpCodeInput = ""
                                    onNotify("Authenticator linked successfully!")
                                    loadStatus()
                                } catch (e: Exception) { onNotify(e.message ?: "Invalid code") }
                            }
                        }) { Text("Confirm") }
                    }
                }
            }
        }

        // Card 3: Mobile Number / Telegram OTP
        Card(colors = CardDefaults.cardColors(containerColor = Color(0xFF111827))) {
            Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Icon(Icons.Default.PhoneAndroid, contentDescription = null, tint = Color(0xFF38BDF8))
                    Spacer(Modifier.width(8.dp))
                    Text("Telegram OTP (No Carrier SMS)", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.Bold)
                }
                val st = status
                val unlocked = st?.vaultUnlocked == true
                val linkedPhone = st?.tgPhone?.ifBlank { "not linked yet" } ?: "..."
                Text("Linked Telegram Mobile: $linkedPhone", style = MaterialTheme.typography.bodySmall, color = Color(0xFF94A3B8))
                Text(
                    "OTPs arrive inside Telegram DM / Saved Messages (no cellular SMS gateway). Self Saved Messages have no alert popup; enter a secondary @username for instant DM alerts.",
                    style = MaterialTheme.typography.bodySmall,
                    color = Color(0xFF94A3B8)
                )
                OutlinedTextField(
                    value = tgTargetInput,
                    onValueChange = { tgTargetInput = it },
                    label = { Text("@username, Telegram phone, or blank = Saved Messages") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth()
                )
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.horizontalScroll(rememberScrollState())) {
                    Button(enabled = unlocked && st?.tgAuthorized == true, onClick = {
                        scope.launch {
                            try {
                                withContext(Dispatchers.IO) { api.setVaultTelegramOtp(true, tgTargetInput) }
                                onNotify("Telegram OTP enabled!")
                                loadStatus()
                            } catch (e: Exception) { onNotify(e.message ?: "Failed") }
                        }
                    }) { Text(if (st?.telegramOtpEnabled == true) "Update & Save" else "Enable Telegram OTP") }
                    if (st?.telegramOtpEnabled == true) {
                        OutlinedButton(onClick = {
                            scope.launch {
                                try {
                                    val dest = withContext(Dispatchers.IO) { api.sendVaultRecoveryOtp("telegram", "recovery") }
                                    onNotify("Test OTP sent to $dest")
                                } catch (e: Exception) { onNotify(e.message ?: "Failed") }
                            }
                        }) { Text("Send Test OTP") }
                        OutlinedButton(colors = ButtonDefaults.outlinedButtonColors(contentColor = Color(0xFFFCA5A5)), onClick = {
                            scope.launch {
                                withContext(Dispatchers.IO) { api.disableVaultRecoveryMethod("telegram") }
                                onNotify("Telegram OTP disabled")
                                loadStatus()
                            }
                        }) { Text("Disable") }
                    }
                }
            }
        }

        // Card 4: Simple Email Recovery (OTP)
        Card(colors = CardDefaults.cardColors(containerColor = Color(0xFF111827))) {
            Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Icon(Icons.Default.Email, contentDescription = null, tint = Color(0xFF38BDF8))
                    Spacer(Modifier.width(8.dp))
                    Text("Simple Email Recovery (OTP)", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.Bold)
                }
                val st = status
                val unlocked = st?.vaultUnlocked == true
                val isPresetProvider = smtpHost in listOf("smtp.gmail.com", "smtp-mail.outlook.com", "smtp.mail.yahoo.com")
                Text(
                    if (st?.emailOtpEnabled == true) "Status: ACTIVE (${st.emailMasked})"
                    else "Pick your provider, enter your Email and App Password (for Gmail: Google Account → Security → App passwords).",
                    style = MaterialTheme.typography.bodySmall,
                    color = if (st?.emailOtpEnabled == true) Color(0xFF4ADE80) else Color(0xFF94A3B8)
                )
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp), modifier = Modifier.horizontalScroll(rememberScrollState())) {
                    FilterChip(selected = smtpHost == "smtp.gmail.com" && !showAdvancedSmtp, onClick = {
                        smtpHost = "smtp.gmail.com"; smtpPort = "465"; showAdvancedSmtp = false
                        if (smtpTo.isBlank() && smtpUser.isNotBlank()) smtpTo = smtpUser.trim()
                    }, label = { Text("Gmail") })
                    FilterChip(selected = smtpHost == "smtp-mail.outlook.com" && !showAdvancedSmtp, onClick = {
                        smtpHost = "smtp-mail.outlook.com"; smtpPort = "587"; showAdvancedSmtp = false
                        if (smtpTo.isBlank() && smtpUser.isNotBlank()) smtpTo = smtpUser.trim()
                    }, label = { Text("Outlook") })
                    FilterChip(selected = smtpHost == "smtp.mail.yahoo.com" && !showAdvancedSmtp, onClick = {
                        smtpHost = "smtp.mail.yahoo.com"; smtpPort = "465"; showAdvancedSmtp = false
                        if (smtpTo.isBlank() && smtpUser.isNotBlank()) smtpTo = smtpUser.trim()
                    }, label = { Text("Yahoo") })
                    FilterChip(selected = showAdvancedSmtp || !isPresetProvider, onClick = {
                        showAdvancedSmtp = !showAdvancedSmtp
                    }, label = { Text("Custom") })
                }
                OutlinedTextField(value = smtpUser, onValueChange = {
                    val prev = smtpUser
                    smtpUser = it
                    if (smtpTo.isBlank() || smtpTo == prev) smtpTo = it
                }, label = { Text("Your Email Address (e.g. you@gmail.com)") }, singleLine = true, modifier = Modifier.fillMaxWidth())
                OutlinedTextField(value = smtpPass, onValueChange = { smtpPass = it }, label = { Text("App Password") }, visualTransformation = PasswordVisualTransformation(), singleLine = true, modifier = Modifier.fillMaxWidth())
                TextButton(onClick = { showAdvancedSmtp = !showAdvancedSmtp }) {
                    Text(if (showAdvancedSmtp) "Hide Advanced SMTP Options ▲" else "Advanced SMTP Options (Host / Port / Different Email) ▼")
                }
                if (showAdvancedSmtp || !isPresetProvider) {
                    OutlinedTextField(value = smtpHost, onValueChange = { smtpHost = it }, label = { Text("SMTP Host (e.g. smtp.gmail.com)") }, singleLine = true, modifier = Modifier.fillMaxWidth())
                    OutlinedTextField(value = smtpPort, onValueChange = { smtpPort = it }, label = { Text("SMTP Port (465 SSL or 587 STARTTLS)") }, singleLine = true, modifier = Modifier.fillMaxWidth())
                    OutlinedTextField(value = smtpTo, onValueChange = { smtpTo = it }, label = { Text("Different Recovery Email (optional)") }, singleLine = true, modifier = Modifier.fillMaxWidth())
                }
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.horizontalScroll(rememberScrollState())) {
                    Button(enabled = unlocked, onClick = {
                        val user = smtpUser.trim()
                        val resolvedTo = smtpTo.trim().ifBlank { user }
                        if (user.isBlank() || smtpPass.isBlank()) {
                            onNotify("Enter your Email Address and App Password")
                            return@Button
                        }
                        scope.launch {
                            try {
                                withContext(Dispatchers.IO) {
                                    api.setVaultEmailOtp(true, smtpHost.trim(), smtpPort.toIntOrNull() ?: 465, user, smtpPass, resolvedTo)
                                }
                                onNotify("Email recovery configured ($resolvedTo)!")
                                loadStatus()
                            } catch (e: Exception) { onNotify(e.message ?: "Failed") }
                        }
                    }) { Text("Save Email Recovery") }
                    if (st?.emailOtpEnabled == true) {
                        OutlinedButton(onClick = {
                            scope.launch {
                                try {
                                    val dest = withContext(Dispatchers.IO) { api.sendVaultRecoveryOtp("email", "recovery") }
                                    onNotify("Test OTP emailed to $dest")
                                } catch (e: Exception) { onNotify(e.message ?: "Email send failed") }
                            }
                        }) { Text("Send Test OTP") }
                        OutlinedButton(colors = ButtonDefaults.outlinedButtonColors(contentColor = Color(0xFFFCA5A5)), onClick = {
                            scope.launch {
                                try {
                                    withContext(Dispatchers.IO) { api.disableVaultRecoveryMethod("email") }
                                    onNotify("Email OTP disabled")
                                    loadStatus()
                                } catch (e: Exception) { onNotify(e.message ?: "Disable failed") }
                            }
                        }) { Text("Disable") }
                    }
                }
            }
        }

        // Card 5: 24-Char Offline Recovery Key
        Card(colors = CardDefaults.cardColors(containerColor = Color(0xFF111827))) {
            Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Icon(Icons.Default.VpnKey, contentDescription = null, tint = Color(0xFF38BDF8))
                    Spacer(Modifier.width(8.dp))
                    Text("24-Char Offline Recovery Key", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.Bold)
                }
                val st = status
                Text(
                    if (st?.recoveryKeyEnabled == true) "Recovery Key is configured." else "Generate an emergency 24-character key you can write down offline.",
                    style = MaterialTheme.typography.bodySmall,
                    color = Color(0xFF94A3B8)
                )
                Button(enabled = st?.vaultUnlocked == true, onClick = {
                    scope.launch {
                        try {
                            generatedRecoveryKey = withContext(Dispatchers.IO) { api.generateVaultRecoveryKey() }
                            loadStatus()
                        } catch (e: Exception) { onNotify(e.message ?: "Failed") }
                    }
                }) { Text("Generate 24-Char Recovery Key") }
                generatedRecoveryKey?.let { keyStr ->
                    Text("SAVE OFFLINE: $keyStr", color = Color(0xFFFBBF24), fontWeight = FontWeight.SemiBold)
                    OutlinedButton(onClick = { clipboard.setText(AnnotatedString(keyStr)); onNotify("Recovery key copied") }) {
                        Text("Copy Recovery Key")
                    }
                }
            }
        }
    }

    if (showResetVaultDialog) {
        var method by remember { mutableStateOf("recovery_key") }
        var codeOrKey by remember { mutableStateOf("") }
        var newVaultPass by remember { mutableStateOf("") }

        AlertDialog(
            onDismissRequest = { showResetVaultDialog = false },
            title = { Text("Reset Forgotten Vault Passphrase") },
            text = {
                Column(modifier = Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Row(modifier = Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        listOf("recovery_key" to "Key", "totp" to "Authenticator", "telegram" to "Mobile/TG", "email" to "Email").forEach { (m, lbl) ->
                            FilterChip(selected = method == m, onClick = { method = m }, label = { Text(lbl) })
                        }
                    }
                    if (method == "telegram" || method == "email") {
                        OutlinedButton(onClick = {
                            scope.launch {
                                try {
                                    val dest = withContext(Dispatchers.IO) { api.sendVaultRecoveryOtp(method, "recovery") }
                                    onNotify("OTP sent to $dest")
                                } catch (e: Exception) { onNotify(e.message ?: "Failed") }
                            }
                        }) { Text("Send 6-Digit OTP") }
                    }
                    OutlinedTextField(value = codeOrKey, onValueChange = { codeOrKey = it }, label = { Text("Recovery Key or 6-digit Code") }, singleLine = true)
                    OutlinedTextField(value = newVaultPass, onValueChange = { newVaultPass = it }, label = { Text("New Vault Passphrase") }, visualTransformation = PasswordVisualTransformation(), singleLine = true)
                }
            },
            confirmButton = {
                Button(onClick = {
                    scope.launch {
                        try {
                            withContext(Dispatchers.IO) { api.resetVaultPassphrase(method, codeOrKey, newVaultPass) }
                            showResetVaultDialog = false
                            onNotify("Vault passphrase reset & unlocked!")
                            loadStatus()
                        } catch (e: Exception) { onNotify(e.message ?: "Reset failed") }
                    }
                }) { Text("Reset & Unlock") }
            },
            dismissButton = { TextButton(onClick = { showResetVaultDialog = false }) { Text("Cancel") } }
        )
    }
}
