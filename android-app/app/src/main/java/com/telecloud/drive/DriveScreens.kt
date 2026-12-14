package com.telecloud.drive

import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.provider.OpenableColumns
import android.provider.Settings
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.ArrowUpward
import androidx.compose.material.icons.filled.CloudUpload
import androidx.compose.material.icons.filled.CreateNewFolder
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.Description
import androidx.compose.material.icons.filled.Download
import androidx.compose.material.icons.filled.DriveFileMove
import androidx.compose.material.icons.filled.Folder
import androidx.compose.material.icons.filled.Image
import androidx.compose.material.icons.filled.Lock
import androidx.compose.material.icons.filled.Movie
import androidx.compose.material.icons.filled.MusicNote
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Sync
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.Checkbox
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.documentfile.provider.DocumentFile
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import java.io.FileOutputStream
import java.util.UUID

fun queryFileMeta(context: Context, uri: Uri): Triple<String, Long, String?> {
    var name = "file_${System.currentTimeMillis()}"
    var size = -1L
    context.contentResolver.query(uri, null, null, null, null)?.use { c ->
        if (c.moveToFirst()) {
            val ni = c.getColumnIndex(OpenableColumns.DISPLAY_NAME)
            val si = c.getColumnIndex(OpenableColumns.SIZE)
            if (ni >= 0) name = c.getString(ni) ?: name
            if (si >= 0) size = c.getLong(si)
        }
    }
    if (size < 0) {
        size = context.contentResolver.openAssetFileDescriptor(uri, "r")?.use { it.length } ?: 0L
    }
    val mime = context.contentResolver.getType(uri)
    return Triple(name, size.coerceAtLeast(0L), mime)
}

fun downloadUrlToDownloads(
    context: Context,
    api: ApiClient,
    url: String,
    fileName: String,
    subFolder: String,
    mimeType: String,
    onProgress: (Long, Long) -> Unit
) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        val values = ContentValues().apply {
            put(MediaStore.Downloads.DISPLAY_NAME, fileName)
            put(MediaStore.Downloads.MIME_TYPE, mimeType)
            put(MediaStore.Downloads.RELATIVE_PATH, "${Environment.DIRECTORY_DOWNLOADS}/$subFolder")
        }
        val uri = context.contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
            ?: throw IllegalStateException("Could not create download file")
        context.contentResolver.openOutputStream(uri)?.use { out ->
            api.downloadUrlToStream(url, out, onProgress)
        } ?: throw IllegalStateException("Could not open output stream")
    } else {
        @Suppress("DEPRECATION")
        val dir = File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS), subFolder)
        dir.mkdirs()
        FileOutputStream(File(dir, fileName)).use { out ->
            api.downloadUrlToStream(url, out, onProgress)
        }
    }
}

@Composable
fun DriveExplorerTab(
    api: ApiClient,
    onNotify: (String) -> Unit,
    onUnauthorized: () -> Unit
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()

    var currentPath by remember { mutableStateOf("/") }
    var entries by remember { mutableStateOf<List<DriveEntry>>(emptyList()) }
    var searchQuery by remember { mutableStateOf("") }
    var loading by remember { mutableStateOf(false) }
    var uploadStatus by remember { mutableStateOf<String?>(null) }
    var uploadProgress by remember { mutableStateOf(0f) }

    var showNewFolder by remember { mutableStateOf(false) }
    var newFolderName by remember { mutableStateOf("") }

    var activeActionEntry by remember { mutableStateOf<DriveEntry?>(null) }
    var moveEntry by remember { mutableStateOf<DriveEntry?>(null) }
    var moveDestPath by remember { mutableStateOf("") }

    var viewerData by remember { mutableStateOf<Pair<DriveEntry, SignedUrls>?>(null) }

    fun reload(path: String = currentPath) {
        scope.launch {
            loading = true
            try {
                val res = withContext(Dispatchers.IO) {
                    if (searchQuery.isNotBlank()) api.search(searchQuery, path)
                    else api.list(path)
                }
                entries = res
                currentPath = path
            } catch (e: Exception) {
                if (e.message?.contains("401") == true) onUnauthorized()
                onNotify(e.message ?: "Failed to load folder")
            } finally {
                loading = false
            }
        }
    }

    LaunchedEffect(Unit) { reload("/") }

    val filePicker = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris ->
        if (uris.isEmpty()) return@rememberLauncherForActivityResult
        scope.launch {
            for (uri in uris) {
                try {
                    val (name, size, mime) = withContext(Dispatchers.IO) { queryFileMeta(context, uri) }
                    val target = if (currentPath == "/") "/$name" else "$currentPath/$name"
                    uploadStatus = "Uploading $name (${formatBytes(size)})..."
                    uploadProgress = 0f
                    withContext(Dispatchers.IO) {
                        context.contentResolver.openInputStream(uri)?.use { stream ->
                            api.uploadChunked(target, size, System.currentTimeMillis(), mime, stream) { done, total ->
                                if (total > 0) uploadProgress = done.toFloat() / total.toFloat()
                            }
                        } ?: throw IllegalStateException("Cannot read selected file")
                    }
                    onNotify("Uploaded $name")
                } catch (e: Exception) {
                    onNotify("Upload failed: ${e.message}")
                }
            }
            uploadStatus = null
            reload(currentPath)
        }
    }

    Column(modifier = Modifier.fillMaxSize().padding(12.dp)) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp)
        ) {
            OutlinedTextField(
                value = searchQuery,
                onValueChange = { searchQuery = it },
                placeholder = { Text("Search...") },
                singleLine = true,
                modifier = Modifier.weight(1f)
            )
            Button(onClick = { reload(currentPath) }) { Text("Go") }
            IconButton(onClick = { showNewFolder = true }) {
                Icon(Icons.Default.CreateNewFolder, contentDescription = "New Folder")
            }
            Button(onClick = { filePicker.launch(arrayOf("*/*")) }) {
                Icon(Icons.Default.CloudUpload, contentDescription = null)
                Spacer(Modifier.width(4.dp))
                Text("Upload")
            }
        }

        Spacer(Modifier.height(8.dp))

        Row(
            modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp)
        ) {
            if (currentPath != "/") {
                IconButton(onClick = {
                    val parent = currentPath.substringBeforeLast('/').ifBlank { "/" }
                    reload(parent)
                }) {
                    Icon(Icons.Default.ArrowUpward, contentDescription = "Up")
                }
            }
            IconButton(onClick = { reload(currentPath) }) {
                Icon(Icons.Default.Refresh, contentDescription = "Refresh")
            }
            FilterChip(
                selected = currentPath == "/",
                onClick = { searchQuery = ""; reload("/") },
                label = { Text("Root") }
            )
            val segs = if (currentPath == "/") emptyList() else currentPath.trim('/').split('/')
            var acc = ""
            segs.forEach { seg ->
                acc += "/$seg"
                val dest = acc
                FilterChip(
                    selected = currentPath == dest,
                    onClick = { searchQuery = ""; reload(dest) },
                    label = { Text(seg) }
                )
            }
        }

        if (loading) {
            LinearProgressIndicator(modifier = Modifier.fillMaxWidth().padding(vertical = 4.dp))
        }
        if (uploadStatus != null) {
            Card(
                modifier = Modifier.fillMaxWidth().padding(vertical = 6.dp),
                colors = CardDefaults.cardColors(containerColor = Color(0xFF1E293B))
            ) {
                Column(modifier = Modifier.padding(10.dp)) {
                    Text(uploadStatus!!, style = MaterialTheme.typography.bodySmall)
                    Spacer(Modifier.height(4.dp))
                    LinearProgressIndicator(progress = { uploadProgress }, modifier = Modifier.fillMaxWidth())
                }
            }
        }

        LazyColumn(
            modifier = Modifier.weight(1f).fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(6.dp)
        ) {
            items(entries, key = { it.path }) { entry ->
                Card(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clickable {
                            if (entry.isDir) {
                                searchQuery = ""
                                reload(entry.path)
                            } else {
                                scope.launch {
                                    try {
                                        val signed = withContext(Dispatchers.IO) { api.signUrls(entry.path) }
                                        viewerData = entry to signed
                                    } catch (e: Exception) {
                                        onNotify(e.message ?: "Failed to open")
                                    }
                                }
                            }
                        },
                    colors = CardDefaults.cardColors(containerColor = Color(0xFF111827))
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth().padding(12.dp),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        val icon = when {
                            entry.isDir && entry.path == "/Encrypted" -> Icons.Default.Lock
                            entry.isDir -> Icons.Default.Folder
                            entry.ext in SyncRule.VIDEO_EXTS -> Icons.Default.Movie
                            entry.ext in SyncRule.IMAGE_EXTS -> Icons.Default.Image
                            entry.ext in SyncRule.AUDIO_EXTS -> Icons.Default.MusicNote
                            else -> Icons.Default.Description
                        }
                        Icon(
                            icon,
                            contentDescription = null,
                            tint = if (entry.isDir) Color(0xFF38BDF8) else Color(0xFF94A3B8)
                        )
                        Spacer(Modifier.width(12.dp))
                        Column(modifier = Modifier.weight(1f)) {
                            Text(
                                text = entry.name + if (entry.encrypted) " 🔒" else "",
                                fontWeight = FontWeight.Medium,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis
                            )
                            Text(
                                text = if (entry.isDir) "Folder" else formatBytes(entry.size),
                                style = MaterialTheme.typography.bodySmall,
                                color = Color(0xFF94A3B8)
                            )
                        }
                        if (!entry.isDir) {
                            IconButton(onClick = {
                                scope.launch {
                                    try {
                                        uploadStatus = "Saving ${entry.name}..."
                                        val signed = withContext(Dispatchers.IO) { api.signUrls(entry.path) }
                                        withContext(Dispatchers.IO) {
                                            downloadUrlToDownloads(
                                                context, api, signed.downloadUrl,
                                                entry.name, "TeleCloud", entry.mime
                                            ) { done, tot ->
                                                if (tot > 0) uploadProgress = done.toFloat() / tot.toFloat()
                                            }
                                        }
                                        onNotify("Saved to Downloads/TeleCloud/${entry.name}")
                                    } catch (e: Exception) {
                                        onNotify("Save failed: ${e.message}")
                                    } finally {
                                        uploadStatus = null
                                    }
                                }
                            }) {
                                Icon(Icons.Default.Download, contentDescription = "Save to device")
                            }
                        }
                        IconButton(onClick = { activeActionEntry = entry }) {
                            Icon(Icons.Default.DriveFileMove, contentDescription = "Actions")
                        }
                    }
                }
            }
        }
    }

    if (showNewFolder) {
        AlertDialog(
            onDismissRequest = { showNewFolder = false },
            title = { Text("Create New Folder") },
            text = {
                OutlinedTextField(
                    value = newFolderName,
                    onValueChange = { newFolderName = it },
                    label = { Text("Folder name") },
                    singleLine = true
                )
            },
            confirmButton = {
                Button(onClick = {
                    val clean = newFolderName.replace("/", "").replace("\\", "").trim()
                    if (clean.isNotBlank()) {
                        val dest = if (currentPath == "/") "/$clean" else "$currentPath/$clean"
                        scope.launch {
                            try {
                                withContext(Dispatchers.IO) { api.mkdir(dest) }
                                newFolderName = ""
                                showNewFolder = false
                                reload(currentPath)
                            } catch (e: Exception) {
                                onNotify(e.message ?: "Failed")
                            }
                        }
                    }
                }) { Text("Create") }
            },
            dismissButton = { TextButton(onClick = { showNewFolder = false }) { Text("Cancel") } }
        )
    }

    activeActionEntry?.let { entry ->
        AlertDialog(
            onDismissRequest = { activeActionEntry = null },
            title = { Text(entry.name) },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    if (!entry.isDir) {
                        Button(modifier = Modifier.fillMaxWidth(), onClick = {
                            activeActionEntry = null
                            scope.launch {
                                try {
                                    val signed = withContext(Dispatchers.IO) { api.signUrls(entry.path) }
                                    viewerData = entry to signed
                                } catch (e: Exception) { onNotify(e.message ?: "Error") }
                            }
                        }) { Text("Open Directly (No Download)") }
                    }
                    OutlinedButton(modifier = Modifier.fillMaxWidth(), onClick = {
                        activeActionEntry = null
                        moveDestPath = entry.path
                        moveEntry = entry
                    }) { Text("Move / Rename") }
                    if (entry.path != "/Encrypted") {
                        OutlinedButton(
                            modifier = Modifier.fillMaxWidth(),
                            colors = ButtonDefaults.outlinedButtonColors(contentColor = Color(0xFFFCA5A5)),
                            onClick = {
                                activeActionEntry = null
                                scope.launch {
                                    try {
                                        withContext(Dispatchers.IO) { api.delete(entry.path) }
                                        onNotify("Deleted ${entry.name}")
                                        reload(currentPath)
                                    } catch (e: Exception) { onNotify(e.message ?: "Delete failed") }
                                }
                            }
                        ) { Text("Delete") }
                    }
                }
            },
            confirmButton = { TextButton(onClick = { activeActionEntry = null }) { Text("Close") } }
        )
    }

    moveEntry?.let { entry ->
        AlertDialog(
            onDismissRequest = { moveEntry = null },
            title = { Text("Move / Rename") },
            text = {
                OutlinedTextField(
                    value = moveDestPath,
                    onValueChange = { moveDestPath = it },
                    label = { Text("Destination full path") },
                    singleLine = true
                )
            },
            confirmButton = {
                Button(onClick = {
                    scope.launch {
                        try {
                            withContext(Dispatchers.IO) { api.move(entry.path, moveDestPath) }
                            moveEntry = null
                            reload(currentPath)
                        } catch (e: Exception) {
                            onNotify(e.message ?: "Move failed")
                        }
                    }
                }) { Text("Apply") }
            },
            dismissButton = { TextButton(onClick = { moveEntry = null }) { Text("Cancel") } }
        )
    }

    viewerData?.let { (entry, signed) ->
        ZeroDownloadViewerDialog(
            entry = entry,
            signed = signed,
            onSaveToDevice = {
                scope.launch {
                    try {
                        uploadStatus = "Saving ${entry.name}..."
                        withContext(Dispatchers.IO) {
                            downloadUrlToDownloads(
                                context, api, signed.downloadUrl,
                                entry.name, "TeleCloud", entry.mime
                            ) { done, tot ->
                                if (tot > 0) uploadProgress = done.toFloat() / tot.toFloat()
                            }
                        }
                        onNotify("Saved to Downloads/TeleCloud/${entry.name}")
                    } catch (e: Exception) {
                        onNotify("Save failed: ${e.message}")
                    } finally {
                        uploadStatus = null
                    }
                }
            },
            onDismiss = { viewerData = null }
        )
    }
}

@Composable
fun AutoSyncTab(
    prefs: AppPrefs,
    onNotify: (String) -> Unit
) {
    val context = LocalContext.current
    val db = remember { SyncLedgerDb(context) }

    var rules by remember { mutableStateOf(prefs.getSyncRules()) }
    var wifiOnly by remember { mutableStateOf(prefs.wifiOnly) }
    var chargingOnly by remember { mutableStateOf(prefs.chargingOnly) }
    var intervalMin by remember { mutableStateOf(prefs.syncIntervalMinutes) }
    var syncSummary by remember { mutableStateOf(prefs.lastSyncSummary) }

    var showAddRule by remember { mutableStateOf(false) }
    var pickedTreeUri by remember { mutableStateOf("") }
    var pickedFolderName by remember { mutableStateOf("") }
    var targetRemote by remember { mutableStateOf("/PhoneBackup") }
    var incSubfolders by remember { mutableStateOf(true) }
    var fImages by remember { mutableStateOf(true) }
    var fVideos by remember { mutableStateOf(false) }
    var fDocs by remember { mutableStateOf(false) }
    var fAudio by remember { mutableStateOf(false) }
    var fArchives by remember { mutableStateOf(false) }
    var customExts by remember { mutableStateOf("") }

    val folderPicker = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocumentTree()) { uri ->
        if (uri != null) {
            try {
                context.contentResolver.takePersistableUriPermission(
                    uri,
                    Intent.FLAG_GRANT_READ_URI_PERMISSION
                )
            } catch (_: Exception) {}
            val doc = DocumentFile.fromTreeUri(context, uri)
            val label = doc?.name ?: "Folder"
            pickedTreeUri = uri.toString()
            pickedFolderName = label
            targetRemote = "/PhoneBackup/$label"
        }
    }

    fun saveRules(next: List<SyncRule>) {
        rules = next
        prefs.saveSyncRules(next)
        SyncScheduler.schedulePeriodic(context)
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(14.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)
    ) {
        Card(colors = CardDefaults.cardColors(containerColor = Color(0xFF111827))) {
            Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text("Automatic Selective Folder Sync", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.Bold)
                Text("Last run: $syncSummary", style = MaterialTheme.typography.bodySmall, color = Color(0xFF94A3B8))

                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween, modifier = Modifier.fillMaxWidth()) {
                    Text("Wi-Fi only")
                    Switch(checked = wifiOnly, onCheckedChange = {
                        wifiOnly = it; prefs.wifiOnly = it; SyncScheduler.schedulePeriodic(context)
                    })
                }
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween, modifier = Modifier.fillMaxWidth()) {
                    Text("Only while charging")
                    Switch(checked = chargingOnly, onCheckedChange = {
                        chargingOnly = it; prefs.chargingOnly = it; SyncScheduler.schedulePeriodic(context)
                    })
                }

                Text("Sync Interval", style = MaterialTheme.typography.labelMedium)
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    listOf(15 to "15m", 60 to "1h", 360 to "6h").forEach { (m, label) ->
                        FilterChip(
                            selected = intervalMin == m,
                            onClick = { intervalMin = m; prefs.syncIntervalMinutes = m; SyncScheduler.schedulePeriodic(context) },
                            label = { Text(label) }
                        )
                    }
                }

                Row(horizontalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.fillMaxWidth()) {
                    Button(modifier = Modifier.weight(1f), onClick = {
                        SyncScheduler.runNow(context)
                        onNotify("Background folder sync started!")
                        syncSummary = "Sync queued..."
                    }) {
                        Icon(Icons.Default.Sync, contentDescription = null)
                        Spacer(Modifier.width(6.dp))
                        Text("Sync All Now")
                    }
                    OutlinedButton(onClick = { showAddRule = true }) {
                        Text("+ Add Folder")
                    }
                }

                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R && !Environment.isExternalStorageManager()) {
                    TextButton(onClick = {
                        try {
                            val i = Intent(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION, Uri.parse("package:${context.packageName}"))
                            context.startActivity(i)
                        } catch (_: Exception) {}
                    }) {
                        Text("Optional: Grant All Files Access for full folder reading")
                    }
                }
            }
        }

        if (rules.isEmpty()) {
            Text(
                "No folders configured yet. Tap '+ Add Folder' to pick e.g. DCIM/Camera or Documents and choose exact file types to auto-upload.",
                color = Color(0xFF94A3B8)
            )
        } else {
            rules.forEach { rule ->
                Card(colors = CardDefaults.cardColors(containerColor = Color(0xFF111827))) {
                    Column(modifier = Modifier.padding(14.dp)) {
                        Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth()) {
                            Column(modifier = Modifier.weight(1f)) {
                                Text(rule.name, fontWeight = FontWeight.Bold)
                                Text("→ ${rule.remoteFolder}", style = MaterialTheme.typography.bodySmall, color = Color(0xFF38BDF8))
                                Text("Types: ${rule.summaryTypes()}", style = MaterialTheme.typography.bodySmall, color = Color(0xFF94A3B8))
                                Text("Synced files tracked: ${db.countForRule(rule.id)}", style = MaterialTheme.typography.bodySmall, color = Color(0xFF94A3B8))
                            }
                            Switch(checked = rule.enabled, onCheckedChange = { en ->
                                saveRules(rules.map { if (it.id == rule.id) it.copy(enabled = en) else it })
                            })
                            IconButton(onClick = {
                                db.clearRule(rule.id)
                                saveRules(rules.filterNot { it.id == rule.id })
                            }) {
                                Icon(Icons.Default.Delete, contentDescription = "Remove", tint = Color(0xFFFCA5A5))
                            }
                        }
                    }
                }
            }
        }
    }

    if (showAddRule) {
        AlertDialog(
            onDismissRequest = { showAddRule = false },
            title = { Text("Add Selective Folder Sync") },
            text = {
                Column(modifier = Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedButton(modifier = Modifier.fillMaxWidth(), onClick = { folderPicker.launch(null) }) {
                        Text(if (pickedFolderName.isBlank()) "1. Pick Local Phone Folder" else "Local: $pickedFolderName")
                    }
                    OutlinedTextField(
                        value = targetRemote,
                        onValueChange = { targetRemote = it },
                        label = { Text("2. Target Cloud Folder") },
                        singleLine = true
                    )
                    Text("3. Select File Formats to Auto-Upload:", fontWeight = FontWeight.SemiBold)
                    Row(verticalAlignment = Alignment.CenterVertically) { Checkbox(checked = fImages, onCheckedChange = { fImages = it }); Text("Images (jpg, png, heic, webp)") }
                    Row(verticalAlignment = Alignment.CenterVertically) { Checkbox(checked = fVideos, onCheckedChange = { fVideos = it }); Text("Videos (mp4, mkv, mov)") }
                    Row(verticalAlignment = Alignment.CenterVertically) { Checkbox(checked = fDocs, onCheckedChange = { fDocs = it }); Text("Documents (pdf, docx, xlsx, txt)") }
                    Row(verticalAlignment = Alignment.CenterVertically) { Checkbox(checked = fAudio, onCheckedChange = { fAudio = it }); Text("Audio (mp3, m4a, flac)") }
                    Row(verticalAlignment = Alignment.CenterVertically) { Checkbox(checked = fArchives, onCheckedChange = { fArchives = it }); Text("Archives & APKs (zip, 7z, apk)") }
                    OutlinedTextField(
                        value = customExts,
                        onValueChange = { customExts = it },
                        label = { Text("Custom extensions (e.g. pdf,jpg)") },
                        singleLine = true
                    )
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Checkbox(checked = incSubfolders, onCheckedChange = { incSubfolders = it })
                        Text("Include subfolders")
                    }
                }
            },
            confirmButton = {
                Button(onClick = {
                    if (pickedTreeUri.isBlank()) {
                        onNotify("Please pick a local folder first")
                        return@Button
                    }
                    val cleanRemote = "/" + targetRemote.trim().trim('/')
                    val rule = SyncRule(
                        id = UUID.randomUUID().toString(),
                        name = pickedFolderName.ifBlank { "Folder" },
                        treeUri = pickedTreeUri,
                        remoteFolder = cleanRemote,
                        enabled = true,
                        includeSubfolders = incSubfolders,
                        syncImages = fImages,
                        syncVideos = fVideos,
                        syncDocs = fDocs,
                        syncAudio = fAudio,
                        syncArchives = fArchives,
                        customExtensions = customExts
                    )
                    saveRules(rules + rule)
                    showAddRule = false
                    pickedTreeUri = ""
                    pickedFolderName = ""
                    onNotify("Sync rule saved!")
                }) { Text("Save Rule") }
            },
            dismissButton = { TextButton(onClick = { showAddRule = false }) { Text("Cancel") } }
        )
    }
}

@Composable
fun BackupAndSettingsTab(
    api: ApiClient,
    prefs: AppPrefs,
    onNotify: (String) -> Unit,
    onLogout: () -> Unit
) {
    val context = LocalContext.current
    val clipboard = LocalClipboardManager.current
    val scope = rememberCoroutineScope()

    var status by remember { mutableStateOf<ServerStatus?>(null) }
    var exportRoot by remember { mutableStateOf("/") }
    var maxPartBytes by remember { mutableLongStateOf(2147483648L) }
    var splitOversized by remember { mutableStateOf(true) }
    var plan by remember { mutableStateOf<ExportPlan?>(null) }
    var dlStatus by remember { mutableStateOf<String?>(null) }

    var vaultPass by remember { mutableStateOf("") }
    var tgApiId by remember { mutableStateOf("") }
    var tgApiHash by remember { mutableStateOf("") }
    var tgPhone by remember { mutableStateOf("") }
    var tgCode by remember { mutableStateOf("") }
    var tg2fa by remember { mutableStateOf("") }
    var showTgCode by remember { mutableStateOf(false) }
    var showTg2fa by remember { mutableStateOf(false) }

    fun loadStatus() {
        scope.launch {
            try {
                status = withContext(Dispatchers.IO) { api.getStatus() }
            } catch (e: Exception) {
                onNotify(e.message ?: "Could not load status")
            }
        }
    }

    LaunchedEffect(Unit) { loadStatus() }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(14.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)
    ) {
        // Bulk Evacuation Card
        Card(colors = CardDefaults.cardColors(containerColor = Color(0xFF111827))) {
            Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text("Bulk Evacuation Backup (Size-Capped Parts)", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.Bold)
                Text("Download your full data or a single folder as ZIP parts capped to your chosen file size.", style = MaterialTheme.typography.bodySmall, color = Color(0xFF94A3B8))
                OutlinedTextField(
                    value = exportRoot,
                    onValueChange = { exportRoot = it },
                    label = { Text("Folder scope (/ for entire drive)") },
                    singleLine = true
                )
                Row(modifier = Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    listOf(
                        524288000L to "500 MB",
                        1073741824L to "1 GB",
                        2147483648L to "2 GB",
                        5368709120L to "5 GB",
                        0L to "Full Data"
                    ).forEach { (bytes, lbl) ->
                        FilterChip(selected = maxPartBytes == bytes, onClick = { maxPartBytes = bytes }, label = { Text(lbl) })
                    }
                }
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Checkbox(checked = splitOversized, onCheckedChange = { splitOversized = it })
                    Text("Split oversized files into .part001 chunks")
                }
                Button(onClick = {
                    scope.launch {
                        try {
                            val policy = if (splitOversized) "split" else "separate"
                            plan = withContext(Dispatchers.IO) { api.exportPlan(exportRoot, maxPartBytes, policy) }
                        } catch (e: Exception) {
                            onNotify(e.message ?: "Failed to compute backup plan")
                        }
                    }
                }) { Text("Calculate Download Parts") }

                if (dlStatus != null) {
                    Text(dlStatus!!, color = Color(0xFF38BDF8))
                }

                plan?.let { p ->
                    Text("${p.totalFiles} files (${formatBytes(p.totalBytes)}) → ${p.partCount} part(s)", fontWeight = FontWeight.SemiBold)
                    p.parts.forEach { part ->
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween
                        ) {
                            Text("Part ${part.partNumber}: ${part.fileCount} items (${formatBytes(part.totalBytes)})")
                            OutlinedButton(onClick = {
                                scope.launch {
                                    val fn = if (p.partCount <= 1) "TeleCloud_Full_Backup.zip" else "TeleCloud_Backup_Part_${part.partNumber}_of_${p.partCount}.zip"
                                    try {
                                        dlStatus = "Downloading $fn..."
                                        val url = api.exportDownloadUrl(p.rootPath, p.maxPartBytes, part.partNumber, p.oversizedPolicy)
                                        withContext(Dispatchers.IO) {
                                            downloadUrlToDownloads(context, api, url, fn, "TeleCloud_Backups", "application/zip") { done, _ ->
                                                dlStatus = "Downloading $fn (${formatBytes(done)})..."
                                            }
                                        }
                                        onNotify("Saved Downloads/TeleCloud_Backups/$fn")
                                    } catch (e: Exception) {
                                        onNotify("Backup download failed: ${e.message}")
                                    } finally {
                                        dlStatus = null
                                    }
                                }
                            }) { Text("Download") }
                        }
                    }
                }
            }
        }

        // Encryption Vault Card
        Card(colors = CardDefaults.cardColors(containerColor = Color(0xFF111827))) {
            Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text("Zero-Knowledge AES-256-CTR Vault", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.Bold)
                val st = status
                if (st != null) {
                    Text(
                        if (!st.vaultEnabled) "Status: Not Configured"
                        else if (st.vaultUnlocked) "Status: Unlocked (${st.encryptionMode} mode)"
                        else "Status: Locked (${st.encryptionMode} mode)",
                        color = Color(0xFF94A3B8)
                    )
                    OutlinedTextField(
                        value = vaultPass,
                        onValueChange = { vaultPass = it },
                        label = { Text("Vault passphrase (min 6 chars)") },
                        visualTransformation = PasswordVisualTransformation(),
                        singleLine = true
                    )
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        if (!st.vaultEnabled) {
                            Button(onClick = {
                                scope.launch {
                                    try {
                                        withContext(Dispatchers.IO) { api.setupVault(vaultPass, "vault") }
                                        vaultPass = ""
                                        onNotify("Vault enabled & unlocked")
                                        loadStatus()
                                    } catch (e: Exception) { onNotify(e.message ?: "Error") }
                                }
                            }) { Text("Enable Vault") }
                        } else if (!st.vaultUnlocked) {
                            Button(onClick = {
                                scope.launch {
                                    try {
                                        withContext(Dispatchers.IO) { api.unlockVault(vaultPass) }
                                        vaultPass = ""
                                        onNotify("Vault unlocked")
                                        loadStatus()
                                    } catch (e: Exception) { onNotify(e.message ?: "Wrong passphrase") }
                                }
                            }) { Text("Unlock") }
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
                                        onNotify("Switched encryption scope to $nextMode")
                                        loadStatus()
                                    } catch (e: Exception) { onNotify(e.message ?: "Error") }
                                }
                            }) { Text("Switch to $nextMode") }
                        }
                    }
                }
            }
        }

        // Secondary Telegram Account Card
        Card(colors = CardDefaults.cardColors(containerColor = Color(0xFF111827))) {
            Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text("Secondary Telegram Storage Account", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.Bold)
                Text(
                    if (status?.tgAuthorized == true) "Connected: ${status?.tgName} (${status?.channelTitle})"
                    else "Not linked yet. Enter API keys from my.telegram.org or complete setup in the Web Console.",
                    color = Color(0xFF94A3B8)
                )
                if (status?.tgAuthorized != true) {
                    OutlinedTextField(value = tgApiId, onValueChange = { tgApiId = it }, label = { Text("API ID") }, singleLine = true)
                    OutlinedTextField(value = tgApiHash, onValueChange = { tgApiHash = it }, label = { Text("API Hash") }, singleLine = true)
                    Button(onClick = {
                        scope.launch {
                            try {
                                withContext(Dispatchers.IO) { api.saveTgKeys(tgApiId, tgApiHash) }
                                onNotify("API keys verified!")
                                loadStatus()
                            } catch (e: Exception) { onNotify(e.message ?: "Invalid keys") }
                        }
                    }) { Text("Save API Keys") }

                    OutlinedTextField(value = tgPhone, onValueChange = { tgPhone = it }, label = { Text("Phone (+country code)") }, singleLine = true)
                    Button(onClick = {
                        scope.launch {
                            try {
                                withContext(Dispatchers.IO) { api.sendTgCode(tgPhone) }
                                showTgCode = true
                                onNotify("Code sent!")
                            } catch (e: Exception) { onNotify(e.message ?: "Error") }
                        }
                    }) { Text("Send Phone Login Code") }

                    if (showTgCode) {
                        OutlinedTextField(value = tgCode, onValueChange = { tgCode = it }, label = { Text("Code") }, singleLine = true)
                        Button(onClick = {
                            scope.launch {
                                try {
                                    val need2fa = withContext(Dispatchers.IO) { api.verifyTgCode(tgCode) }
                                    if (need2fa) showTg2fa = true
                                    else { showTgCode = false; onNotify("Telegram connected!"); loadStatus() }
                                } catch (e: Exception) { onNotify(e.message ?: "Error") }
                            }
                        }) { Text("Verify Code") }
                    }
                    if (showTg2fa) {
                        OutlinedTextField(
                            value = tg2fa,
                            onValueChange = { tg2fa = it },
                            label = { Text("2FA Password") },
                            visualTransformation = PasswordVisualTransformation(),
                            singleLine = true
                        )
                        Button(onClick = {
                            scope.launch {
                                try {
                                    withContext(Dispatchers.IO) { api.verifyTg2fa(tg2fa) }
                                    showTg2fa = false
                                    onNotify("Telegram connected!")
                                    loadStatus()
                                } catch (e: Exception) { onNotify(e.message ?: "Error") }
                            }
                        }) { Text("Unlock 2FA") }
                    }
                }
            }
        }

        // WebDAV & Account Card
        Card(colors = CardDefaults.cardColors(containerColor = Color(0xFF111827))) {
            Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text("WebDAV & Server Info", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.Bold)
                val dav = status?.webdavUrl ?: "${prefs.serverUrl}/webdav/"
                Text(dav, style = MaterialTheme.typography.bodySmall, color = Color(0xFF38BDF8))
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedButton(onClick = {
                        clipboard.setText(AnnotatedString(dav))
                        onNotify("WebDAV URL copied")
                    }) { Text("Copy WebDAV URL") }
                    OutlinedButton(
                        colors = ButtonDefaults.outlinedButtonColors(contentColor = Color(0xFFFCA5A5)),
                        onClick = onLogout
                    ) { Text("Sign Out") }
                }
            }
        }
    }
}
