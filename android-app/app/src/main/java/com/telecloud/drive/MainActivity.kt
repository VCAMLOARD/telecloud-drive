package com.telecloud.drive

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.widget.Toast
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Cloud
import androidx.compose.material.icons.filled.Folder
import androidx.compose.material.icons.filled.Security
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material.icons.filled.Sync
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.Checkbox
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

private val TeleCloudColors = darkColorScheme(
    primary = Color(0xFF38BDF8),
    onPrimary = Color(0xFF0B1120),
    background = Color(0xFF0B1120),
    surface = Color(0xFF111827),
    onBackground = Color(0xFFF1F5F9),
    onSurface = Color(0xFFF1F5F9)
)

class MainActivity : FragmentActivity() {

    private val sharedUrisState = mutableStateOf<List<Uri>>(emptyList())
    private val appLockedState = mutableStateOf(false)
    private var lastBackgroundedAt = 0L

    private val notifPermLauncher = registerForActivityResult(ActivityResultContracts.RequestPermission()) {}

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        extractSharedUris(intent)

        val prefs = AppPrefs(applicationContext)
        val api = ApiClient(prefs)
        appLockedState.value = prefs.hasPin()
        SyncScheduler.scheduleConfigured(applicationContext)
        kotlinx.coroutines.CoroutineScope(Dispatchers.IO).launch {
            sweepTempPreviewCache(applicationContext)
        }

        setContent {
            MaterialTheme(colorScheme = TeleCloudColors) {
                Surface(modifier = Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
                    var loggedIn by remember { mutableStateOf(prefs.authToken.isNotBlank() && prefs.serverUrl.isNotBlank()) }
                    var selectedTab by remember { mutableIntStateOf(0) }
                    var pendingUpdate by remember { mutableStateOf<AppReleaseInfo?>(null) }
                    val sharedUris by sharedUrisState
                    val locked by appLockedState
                    val scope = rememberCoroutineScope()

                    fun notify(msg: String) {
                        if (msg.contains("left the composition", ignoreCase = true)) return
                        Toast.makeText(this@MainActivity, msg, Toast.LENGTH_SHORT).show()
                    }

                    LaunchedEffect(loggedIn) {
                        if (loggedIn && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                            if (ContextCompat.checkSelfPermission(this@MainActivity, Manifest.permission.POST_NOTIFICATIONS)
                                != PackageManager.PERMISSION_GRANTED
                            ) {
                                notifPermLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
                            }
                        }
                        if (loggedIn && prefs.serverUrl.contains(".ts.net", ignoreCase = true)) {
                            val directUrl = withContext(Dispatchers.IO) { api.probeDirectHttpsUrl(prefs.serverUrl) }
                            if (!directUrl.isNullOrBlank()) {
                                prefs.serverUrl = directUrl
                                notify("Switched to fast Direct HTTPS!")
                            }
                        }
                        if (loggedIn) {
                            val upd = withContext(Dispatchers.IO) {
                                try {
                                    val rel = api.getLatestAppRelease()
                                    if (rel.versionCode > AppUpdater.installedVersionCode(this@MainActivity)) rel else null
                                } catch (_: Exception) { null }
                            }
                            if (upd != null) pendingUpdate = upd

                            val st = withContext(Dispatchers.IO) {
                                try { api.getStatus() } catch (_: Exception) { null }
                            }
                            if (st != null && !st.tgAuthorized) {
                                selectedTab = 3
                                notify("Link your personal Telegram account below to activate your private vault.")
                            }
                        }
                    }

                    if (!loggedIn) {
                        LoginScreen(
                            prefs = prefs,
                            api = api,
                            onSuccess = { openSetup ->
                                loggedIn = true
                                appLockedState.value = prefs.hasPin()
                                if (openSetup) selectedTab = 3
                            }
                        )
                    } else if (locked && prefs.hasPin()) {
                        ScreenLockGate(
                            prefs = prefs,
                            activity = this@MainActivity,
                            onUnlocked = { appLockedState.value = false }
                        )
                    } else {
                        Scaffold(
                            bottomBar = {
                                NavigationBar(containerColor = Color(0xFF111827)) {
                                    NavigationBarItem(
                                        selected = selectedTab == 0,
                                        onClick = { selectedTab = 0 },
                                        icon = { Icon(Icons.Default.Folder, contentDescription = null) },
                                        label = { Text("Drive") }
                                    )
                                    NavigationBarItem(
                                        selected = selectedTab == 1,
                                        onClick = { selectedTab = 1 },
                                        icon = { Icon(Icons.Default.Sync, contentDescription = null) },
                                        label = { Text("Auto-Sync") }
                                    )
                                    NavigationBarItem(
                                        selected = selectedTab == 2,
                                        onClick = { selectedTab = 2 },
                                        icon = { Icon(Icons.Default.Security, contentDescription = null) },
                                        label = { Text("Vault & 2FA") }
                                    )
                                    NavigationBarItem(
                                        selected = selectedTab == 3,
                                        onClick = { selectedTab = 3 },
                                        icon = { Icon(Icons.Default.Settings, contentDescription = null) },
                                        label = { Text("Settings") }
                                    )
                                }
                            }
                        ) { pad ->
                            Box(modifier = Modifier.fillMaxSize().padding(pad)) {
                                when (selectedTab) {
                                    0 -> DriveExplorerTab(
                                        api = api,
                                        prefs = prefs,
                                        onNotify = ::notify,
                                        onLockNow = { if (prefs.hasPin()) appLockedState.value = true },
                                        onUnauthorized = {
                                            prefs.clearSession()
                                            loggedIn = false
                                        }
                                    )
                                    1 -> AutoSyncTab(prefs = prefs, onNotify = ::notify)
                                    2 -> VaultAnd2faTab(api = api, onNotify = ::notify)
                                    else -> BackupAndSettingsTab(
                                        api = api,
                                        prefs = prefs,
                                        onNotify = ::notify,
                                        onLockNow = { if (prefs.hasPin()) appLockedState.value = true },
                                        onLogout = {
                                            prefs.clearSession()
                                            loggedIn = false
                                        }
                                    )
                                }
                            }
                        }

                        if (sharedUris.isNotEmpty()) {
                            var targetFolder by remember { mutableStateOf("/Shared") }
                            var isUrgent by remember { mutableStateOf(true) }
                            var allowMobile by remember { mutableStateOf(true) }
                            var encryptFiles by remember { mutableStateOf(false) }
                            var queuing by remember { mutableStateOf(false) }

                            AlertDialog(
                                onDismissRequest = { if (!queuing) sharedUrisState.value = emptyList() },
                                title = { Text("Upload ${sharedUris.size} Shared File(s)") },
                                text = {
                                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                        OutlinedTextField(
                                            value = targetFolder,
                                            onValueChange = { targetFolder = it },
                                            label = { Text("Target Cloud Folder (e.g. /Work or /Encrypted)") },
                                            singleLine = true
                                        )
                                        Row(verticalAlignment = Alignment.CenterVertically) {
                                            Checkbox(checked = encryptFiles, onCheckedChange = { encryptFiles = it })
                                            Text("Encrypt with Vault before upload")
                                        }
                                        Row(verticalAlignment = Alignment.CenterVertically) {
                                            Checkbox(checked = isUrgent, onCheckedChange = { isUrgent = it })
                                            Text("Urgent priority (jump ahead of queue)")
                                        }
                                        Row(verticalAlignment = Alignment.CenterVertically) {
                                            Checkbox(checked = allowMobile, onCheckedChange = { allowMobile = it })
                                            Text("Allow upload over Mobile Data")
                                        }
                                    }
                                },
                                confirmButton = {
                                    Button(enabled = !queuing, onClick = {
                                        queuing = true
                                        val cleanDir = "/" + targetFolder.trim().trim('/')
                                        scope.launch {
                                            val jobs = withContext(Dispatchers.IO) {
                                                sharedUris.mapNotNull { uri ->
                                                    try {
                                                        val (name, size, mime) = queryFileMeta(this@MainActivity, uri)
                                                        val dest = if (cleanDir == "/") "/$name" else "$cleanDir/$name"
                                                        UploadJob(
                                                            uri = uri,
                                                            targetPath = dest,
                                                            name = name,
                                                            size = size,
                                                            mtime = System.currentTimeMillis(),
                                                            mime = mime,
                                                            urgent = isUrgent,
                                                            allowMobileData = allowMobile,
                                                            encrypt = if (encryptFiles) true else null
                                                        )
                                                    } catch (_: Exception) { null }
                                                }
                                            }
                                            TransferManager.enqueueUploads(
                                                this@MainActivity,
                                                jobs,
                                                urgent = isUrgent,
                                                allowMobileData = allowMobile
                                            )
                                            notify("Queued ${jobs.size} file(s) to $cleanDir")
                                            queuing = false
                                            sharedUrisState.value = emptyList()
                                        }
                                    }) { Text("Queue Upload") }
                                },
                                dismissButton = {
                                    TextButton(enabled = !queuing, onClick = { sharedUrisState.value = emptyList() }) {
                                        Text("Cancel")
                                    }
                                }
                            )
                        }
                        pendingUpdate?.let { rel ->
                            UpdateAvailableDialog(
                                context = this@MainActivity,
                                release = rel,
                                onNotify = ::notify,
                                onDismiss = { pendingUpdate = null }
                            )
                        }
                    }
                }
            }
        }
    }

    override fun onStop() {
        super.onStop()
        lastBackgroundedAt = System.currentTimeMillis()
    }

    override fun onStart() {
        super.onStart()
        val prefs = AppPrefs(applicationContext)
        if (prefs.hasPin() && lastBackgroundedAt > 0L) {
            val elapsedSec = (System.currentTimeMillis() - lastBackgroundedAt) / 1000L
            if (prefs.autoLockTimeoutSec <= 0 || elapsedSec >= prefs.autoLockTimeoutSec) {
                appLockedState.value = true
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        extractSharedUris(intent)
    }

    private fun extractSharedUris(intent: Intent?) {
        if (intent == null) return
        val list = mutableListOf<Uri>()
        when (intent.action) {
            Intent.ACTION_SEND -> {
                val u: Uri? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
                } else {
                    @Suppress("DEPRECATION")
                    intent.getParcelableExtra(Intent.EXTRA_STREAM)
                }
                if (u != null) list.add(u)
            }
            Intent.ACTION_SEND_MULTIPLE -> {
                val arr: ArrayList<Uri>? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri::class.java)
                } else {
                    @Suppress("DEPRECATION")
                    intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM)
                }
                if (arr != null) list.addAll(arr)
            }
        }
        if (list.isNotEmpty()) sharedUrisState.value = list
    }
}

@Composable
private fun LoginScreen(
    prefs: AppPrefs,
    api: ApiClient,
    onSuccess: (Boolean) -> Unit
) {
    val context = androidx.compose.ui.platform.LocalContext.current
    var createMode by remember { mutableStateOf(false) }
    var serverUrl by remember { mutableStateOf(prefs.serverUrl) }
    var inviteCode by remember { mutableStateOf("") }
    var username by remember { mutableStateOf(prefs.username) }
    var password by remember { mutableStateOf("") }
    var err by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()

    Box(modifier = Modifier.fillMaxSize().padding(20.dp), contentAlignment = Alignment.Center) {
        Card(
            modifier = Modifier.fillMaxWidth(),
            colors = CardDefaults.cardColors(containerColor = Color(0xFF111827))
        ) {
            Column(modifier = Modifier.padding(20.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Icon(Icons.Default.Cloud, contentDescription = null, tint = Color(0xFF38BDF8))
                Text("TeleCloud Drive v${AppUpdater.installedVersionName(context)}", style = MaterialTheme.typography.headlineSmall, fontWeight = FontWeight.Bold)
                Text(
                    if (createMode) "Create your private account with an Invite Code, then link your own Telegram vault."
                    else "Connect to your personal cloud drive (Phone, Tablet & Android TV).",
                    color = Color(0xFF94A3B8),
                    style = MaterialTheme.typography.bodySmall
                )
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    FilterChip(selected = !createMode, onClick = { createMode = false; err = null }, label = { Text("Sign In") })
                    FilterChip(selected = createMode, onClick = { createMode = true; err = null }, label = { Text("Create Personal Account") })
                }
                OutlinedTextField(
                    value = serverUrl,
                    onValueChange = { serverUrl = it },
                    label = { Text("Server HTTPS URL") },
                    placeholder = { Text("https://...") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth()
                )
                if (createMode) {
                    OutlinedTextField(
                        value = inviteCode,
                        onValueChange = { inviteCode = it },
                        label = { Text("Family Invite Code (from host)") },
                        placeholder = { Text("TC-XXXXXXXX") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth()
                    )
                }
                OutlinedTextField(
                    value = username,
                    onValueChange = { username = it },
                    label = { Text(if (createMode) "Choose Username (lowercase)" else "Username") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth()
                )
                OutlinedTextField(
                    value = password,
                    onValueChange = { password = it },
                    label = { Text(if (createMode) "Choose Password (min 8 chars)" else "Password") },
                    visualTransformation = PasswordVisualTransformation(),
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth()
                )
                if (err != null) {
                    Text(err!!, color = Color(0xFFFCA5A5))
                }
                Button(
                    modifier = Modifier.fillMaxWidth(),
                    enabled = !busy,
                    onClick = {
                        busy = true
                        err = null
                        scope.launch {
                            try {
                                if (createMode) {
                                    val tgReady = withContext(Dispatchers.IO) {
                                        api.register(serverUrl, inviteCode, username, password)
                                    }
                                    onSuccess(!tgReady)
                                } else {
                                    withContext(Dispatchers.IO) {
                                        api.login(serverUrl, username, password)
                                    }
                                    onSuccess(false)
                                }
                            } catch (e: Exception) {
                                if (e is kotlinx.coroutines.CancellationException) throw e
                                err = e.message ?: if (createMode) "Signup failed" else "Login failed"
                            } finally {
                                busy = false
                            }
                        }
                    }
                ) {
                    Text(
                        when {
                            busy -> "Connecting..."
                            createMode -> "Create Account & Link Telegram"
                            else -> "Sign In"
                        }
                    )
                }
            }
        }
    }
}
