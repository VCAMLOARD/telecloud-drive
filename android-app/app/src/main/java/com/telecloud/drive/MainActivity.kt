package com.telecloud.drive

import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Cloud
import androidx.compose.material.icons.filled.Folder
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material.icons.filled.Sync
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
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

class MainActivity : ComponentActivity() {

    private val sharedUrisState = mutableStateOf<List<Uri>>(emptyList())

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        extractSharedUris(intent)

        val prefs = AppPrefs(applicationContext)
        val api = ApiClient(prefs)
        SyncScheduler.schedulePeriodic(applicationContext)

        setContent {
            MaterialTheme(colorScheme = TeleCloudColors) {
                Surface(modifier = Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
                    var loggedIn by remember { mutableStateOf(prefs.authToken.isNotBlank() && prefs.serverUrl.isNotBlank()) }
                    var selectedTab by remember { mutableIntStateOf(0) }
                    val sharedUris by sharedUrisState
                    val scope = rememberCoroutineScope()

                    fun notify(msg: String) {
                        Toast.makeText(this@MainActivity, msg, Toast.LENGTH_SHORT).show()
                    }

                    if (!loggedIn) {
                        LoginScreen(
                            prefs = prefs,
                            api = api,
                            onSuccess = { loggedIn = true }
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
                                        icon = { Icon(Icons.Default.Settings, contentDescription = null) },
                                        label = { Text("Backup & Vault") }
                                    )
                                }
                            }
                        ) { pad ->
                            Box(modifier = Modifier.fillMaxSize().padding(pad)) {
                                when (selectedTab) {
                                    0 -> DriveExplorerTab(
                                        api = api,
                                        onNotify = ::notify,
                                        onUnauthorized = {
                                            prefs.clearSession()
                                            loggedIn = false
                                        }
                                    )
                                    1 -> AutoSyncTab(prefs = prefs, onNotify = ::notify)
                                    else -> BackupAndSettingsTab(
                                        api = api,
                                        prefs = prefs,
                                        onNotify = ::notify,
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
                            var uploading by remember { mutableStateOf(false) }
                            AlertDialog(
                                onDismissRequest = { if (!uploading) sharedUrisState.value = emptyList() },
                                title = { Text("Upload ${sharedUris.size} Shared File(s)") },
                                text = {
                                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                        OutlinedTextField(
                                            value = targetFolder,
                                            onValueChange = { targetFolder = it },
                                            label = { Text("Target Cloud Folder (e.g. /Work or /Encrypted)") },
                                            singleLine = true
                                        )
                                        if (uploading) Text("Uploading in chunks...")
                                    }
                                },
                                confirmButton = {
                                    Button(enabled = !uploading, onClick = {
                                        uploading = true
                                        val cleanDir = "/" + targetFolder.trim().trim('/')
                                        scope.launch {
                                            var ok = 0
                                            for (uri in sharedUris) {
                                                try {
                                                    val (name, size, mime) = withContext(Dispatchers.IO) {
                                                        queryFileMeta(this@MainActivity, uri)
                                                    }
                                                    val dest = if (cleanDir == "/") "/$name" else "$cleanDir/$name"
                                                    withContext(Dispatchers.IO) {
                                                        contentResolver.openInputStream(uri)?.use { stream ->
                                                            api.uploadChunked(dest, size, System.currentTimeMillis(), mime, stream)
                                                        }
                                                    }
                                                    ok++
                                                } catch (_: Exception) {}
                                            }
                                            notify("Uploaded $ok file(s) to $cleanDir")
                                            uploading = false
                                            sharedUrisState.value = emptyList()
                                        }
                                    }) { Text("Upload") }
                                },
                                dismissButton = {
                                    TextButton(enabled = !uploading, onClick = { sharedUrisState.value = emptyList() }) {
                                        Text("Cancel")
                                    }
                                }
                            )
                        }
                    }
                }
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
    onSuccess: () -> Unit
) {
    var serverUrl by remember { mutableStateOf(prefs.serverUrl) }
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
            Column(modifier = Modifier.padding(20.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Icon(Icons.Default.Cloud, contentDescription = null, tint = Color(0xFF38BDF8))
                Text("TeleCloud Drive", style = MaterialTheme.typography.headlineSmall, fontWeight = FontWeight.Bold)
                Text("Connect to your personal cloud drive (works on Phone & Android TV).", color = Color(0xFF94A3B8))
                OutlinedTextField(
                    value = serverUrl,
                    onValueChange = { serverUrl = it },
                    label = { Text("Server HTTPS URL") },
                    placeholder = { Text("https://...") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth()
                )
                OutlinedTextField(
                    value = username,
                    onValueChange = { username = it },
                    label = { Text("Username") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth()
                )
                OutlinedTextField(
                    value = password,
                    onValueChange = { password = it },
                    label = { Text("Password") },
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
                                withContext(Dispatchers.IO) {
                                    api.login(serverUrl, username, password)
                                }
                                onSuccess()
                            } catch (e: Exception) {
                                err = e.message ?: "Login failed"
                            } finally {
                                busy = false
                            }
                        }
                    }
                ) {
                    Text(if (busy) "Connecting..." else "Sign In")
                }
            }
        }
    }
}
