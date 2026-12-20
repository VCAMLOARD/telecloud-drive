package com.telecloud.drive

import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.media.MediaMetadataRetriever
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.OpenableColumns
import android.provider.Settings
import android.util.LruCache
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items as gridItems
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.ArrowUpward
import androidx.compose.material.icons.filled.AutoAwesome
import androidx.compose.material.icons.filled.Bolt
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.CloudUpload
import androidx.compose.material.icons.filled.ContentCopy
import androidx.compose.material.icons.filled.CreateNewFolder
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.DeleteSweep
import androidx.compose.material.icons.filled.Description
import androidx.compose.material.icons.filled.Download
import androidx.compose.material.icons.filled.DriveFileMove
import androidx.compose.material.icons.filled.Edit
import androidx.compose.material.icons.filled.Face
import androidx.compose.material.icons.filled.Folder
import androidx.compose.material.icons.filled.GridView
import androidx.compose.material.icons.filled.Image
import androidx.compose.material.icons.filled.Lock
import androidx.compose.material.icons.filled.LockOpen
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material.icons.filled.Movie
import androidx.compose.material.icons.filled.MusicNote
import androidx.compose.material.icons.filled.Pause
import androidx.compose.material.icons.filled.PersonAdd
import androidx.compose.material.icons.filled.PhotoLibrary
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.filled.Share
import androidx.compose.material.icons.filled.Sort
import androidx.compose.material.icons.filled.Stop
import androidx.compose.material.icons.filled.SwapVert
import androidx.compose.material.icons.filled.Sync
import androidx.compose.material.icons.filled.ViewAgenda
import androidx.compose.material.icons.filled.Visibility
import androidx.compose.material.icons.filled.VisibilityOff
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.Checkbox
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.documentfile.provider.DocumentFile
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

import java.io.ByteArrayOutputStream
import java.util.concurrent.ConcurrentHashMap
import java.security.SecureRandom
import java.text.SimpleDateFormat
import java.util.Calendar
import java.util.Date
import java.util.Locale
import java.util.UUID

internal val appAsyncScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

fun queryFileMeta(context: Context, uri: Uri): Triple<String, Long, String?> {
    var name = "file_${System.currentTimeMillis()}"
    var size = -1L
    context.contentResolver.query(uri, null, null, null, null)?.use { c ->
        if (c.moveToFirst()) {
            val ni = c.getColumnIndex(OpenableColumns.DISPLAY_NAME)
            val si = c.getColumnIndex(OpenableColumns.SIZE)
            if (ni >= 0 && !c.isNull(ni)) name = c.getString(ni) ?: name
            if (si >= 0 && !c.isNull(si)) size = c.getLong(si)
        }
    }
    if (size < 0L) {
        size = try {
            context.contentResolver.openFileDescriptor(uri, "r")?.use { it.statSize } ?: -1L
        } catch (_: Exception) { -1L }
    }
    if (size < 0L) {
        size = try {
            context.contentResolver.openAssetFileDescriptor(uri, "r")?.use { it.length } ?: -1L
        } catch (_: Exception) { -1L }
    }
    val mime = context.contentResolver.getType(uri)
    return Triple(name, size, mime)
}

private object ThumbMemCache {
    private val cache = LruCache<String, Bitmap>(96)
    fun get(key: String): Bitmap? = if (key.isBlank()) null else cache.get(key)
    fun put(key: String, bmp: Bitmap) {
        if (key.isNotBlank()) cache.put(key, bmp)
    }
    fun clear() = cache.evictAll()
}

private object AvatarUploadTracker {
    val uploadedIds: MutableSet<String> = ConcurrentHashMap.newKeySet()
}

private fun cropFaceBitmap(src: Bitmap, box: List<Int>?, padFraction: Float = 0.28f): Bitmap {
    if (box == null || box.size != 4 || box[2] <= box[0] || box[3] <= box[1]) return src
    val w = src.width.coerceAtLeast(1)
    val h = src.height.coerceAtLeast(1)
    val bx = (box[1] / 1000f) * w
    val by = (box[0] / 1000f) * h
    val bw = ((box[3] - box[1]) / 1000f) * w
    val bh = ((box[2] - box[0]) / 1000f) * h
    val side = minOf(maxOf(w, h).toFloat(), maxOf(bw, bh) * (1f + padFraction * 2f)).coerceAtLeast(16f)
    val cx = bx + bw / 2f
    val cy = by + bh / 2f
    val cropSide = minOf(side, w.toFloat(), h.toFloat()).toInt().coerceAtLeast(1)
    val sx = (cx - cropSide / 2f).toInt().coerceIn(0, (w - cropSide).coerceAtLeast(0))
    val sy = (cy - cropSide / 2f).toInt().coerceIn(0, (h - cropSide).coerceAtLeast(0))
    return try {
        val cut = Bitmap.createBitmap(src, sx, sy, cropSide, cropSide)
        if (cut !== src) {
            val scaled = Bitmap.createScaledBitmap(cut, 160, 160, true)
            if (scaled !== cut) cut.recycle()
            scaled
        } else cut
    } catch (_: Exception) {
        src
    }
}

@Composable
private fun RemoteThumbOrIcon(
    api: ApiClient,
    cacheKey: String,
    thumbUrl: String,
    fallbackIcon: ImageVector,
    fallbackTint: Color,
    modifier: Modifier,
    iconSize: androidx.compose.ui.unit.Dp,
    cropBox: List<Int>? = null,
    uploadAvatarPersonId: String? = null,
    hasServerAvatar: Boolean = false
) {
    var bmp by remember(cacheKey, thumbUrl) { mutableStateOf(ThumbMemCache.get(cacheKey)) }
    LaunchedEffect(cacheKey, thumbUrl) {
        if (bmp == null && thumbUrl.isNotBlank()) {
            val loaded = withContext(Dispatchers.IO) {
                try {
                    val bytes = api.fetchBinaryUrl(thumbUrl) ?: return@withContext null
                    val raw = BitmapFactory.decodeByteArray(bytes, 0, bytes.size) ?: return@withContext null
                    if (cropBox != null && !hasServerAvatar) {
                        val cropped = cropFaceBitmap(raw, cropBox)
                        if (cropped !== raw) {
                            if (uploadAvatarPersonId != null && AvatarUploadTracker.uploadedIds.add(uploadAvatarPersonId)) {
                                bitmapToThumbJpeg(cropped, 160)?.let { jpg ->
                                    try { api.uploadPersonAvatar(uploadAvatarPersonId, jpg) } catch (_: Exception) {}
                                }
                            }
                            raw.recycle()
                        }
                        cropped
                    } else {
                        raw
                    }
                } catch (_: Exception) {
                    null
                }
            }
            if (loaded != null) {
                ThumbMemCache.put(cacheKey, loaded)
                bmp = loaded
            }
        }
    }
    if (bmp != null) {
        Image(
            bitmap = bmp!!.asImageBitmap(),
            contentDescription = null,
            contentScale = ContentScale.Crop,
            modifier = modifier
        )
    } else {
        Box(modifier = modifier, contentAlignment = Alignment.Center) {
            Icon(fallbackIcon, contentDescription = null, tint = fallbackTint, modifier = Modifier.size(iconSize))
        }
    }
}

private fun bitmapToThumbJpeg(src: Bitmap?, maxDim: Int = 320): ByteArray? {
    if (src == null) return null
    return try {
        val w = src.width.coerceAtLeast(1)
        val h = src.height.coerceAtLeast(1)
        val scale = minOf(1f, maxDim.toFloat() / maxOf(w, h).toFloat())
        val tw = (w * scale).toInt().coerceAtLeast(1)
        val th = (h * scale).toInt().coerceAtLeast(1)
        val scaled = if (tw != w || th != h) Bitmap.createScaledBitmap(src, tw, th, true) else src
        val baos = ByteArrayOutputStream()
        scaled.compress(Bitmap.CompressFormat.JPEG, 78, baos)
        if (scaled !== src) scaled.recycle()
        baos.toByteArray()
    } catch (_: Exception) {
        null
    }
}

private fun generateAndUploadEntryThumb(api: ApiClient, e: DriveEntry): Boolean {
    return try {
        val signed = api.signUrls(e.path)
        val jpg = if (e.ext in SyncRule.IMAGE_EXTS) {
            val bytes = api.fetchBinaryUrl(signed.streamUrl) ?: return false
            val opts = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeByteArray(bytes, 0, bytes.size, opts)
            var sample = 1
            while (opts.outWidth / sample > 640 || opts.outHeight / sample > 640) sample *= 2
            val bmp = BitmapFactory.decodeByteArray(bytes, 0, bytes.size, BitmapFactory.Options().apply { inSampleSize = sample })
            val out = bitmapToThumbJpeg(bmp)
            bmp?.recycle()
            out
        } else {
            val mmr = MediaMetadataRetriever()
            try {
                mmr.setDataSource(signed.streamUrl, emptyMap())
                var fr = mmr.getFrameAtTime(1_000_000L, MediaMetadataRetriever.OPTION_CLOSEST_SYNC)
                    ?: mmr.getFrameAtTime(0L, MediaMetadataRetriever.OPTION_CLOSEST_SYNC)
                    ?: mmr.getFrameAtTime(-1L)
                if (fr == null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
                    fr = try {
                        mmr.getScaledFrameAtTime(-1L, MediaMetadataRetriever.OPTION_CLOSEST_SYNC, 480, 480)
                    } catch (_: Exception) { null }
                }
                val out = bitmapToThumbJpeg(fr)
                fr?.recycle()
                out
            } finally {
                try { mmr.release() } catch (_: Exception) {}
            }
        }
        if (jpg != null) {
            api.uploadThumb(e.path, jpg)
            true
        } else false
    } catch (_: Exception) {
        false
    }
}

private fun extractVideoKeyframes(streamUrl: String, count: Int = 4): List<Pair<Bitmap, ByteArray>> {
    val out = mutableListOf<Pair<Bitmap, ByteArray>>()
    val mmr = MediaMetadataRetriever()
    try {
        mmr.setDataSource(streamUrl, emptyMap())
        val durMs = mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)?.toLongOrNull() ?: 0L
        val fracs = if (durMs > 2000L) {
            if (count == 4) listOf(0.15, 0.40, 0.65, 0.85) else listOf(0.25, 0.50, 0.75)
        } else {
            listOf(0.0)
        }
        for (f in fracs) {
            val timeUs = if (durMs > 2000L) ((durMs * f).toLong().coerceIn(200L, durMs - 200L)) * 1000L else 0L
            var fr = mmr.getFrameAtTime(timeUs, MediaMetadataRetriever.OPTION_CLOSEST_SYNC)
            if (fr == null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
                fr = try {
                    mmr.getScaledFrameAtTime(timeUs, MediaMetadataRetriever.OPTION_CLOSEST_SYNC, 480, 480)
                } catch (_: Exception) { null }
            }
            if (fr != null) {
                val jpg = bitmapToThumbJpeg(fr, 480)
                if (jpg != null) out.add(fr to jpg) else fr.recycle()
            }
        }
    } catch (_: Exception) {
    } finally {
        try { mmr.release() } catch (_: Exception) {}
    }
    return out
}

private fun randomSharePassword(len: Int = 10): String {
    val chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789"
    val rnd = SecureRandom()
    return buildString(len) { repeat(len) { append(chars[rnd.nextInt(chars.length)]) } }
}

private fun sortEntriesList(entries: List<DriveEntry>, sortMode: String): List<DriveEntry> {
    return entries.sortedWith(Comparator { a, b ->
        val df = if (a.isDir == b.isDir) 0 else if (a.isDir) -1 else 1
        if (sortMode != "type_asc" && df != 0) return@Comparator df
        when (sortMode) {
            "name_desc" -> b.name.compareTo(a.name, ignoreCase = true)
            "date_desc" -> b.mtime.compareTo(a.mtime).let { if (it != 0) it else a.name.compareTo(b.name, true) }
            "date_asc" -> a.mtime.compareTo(b.mtime).let { if (it != 0) it else a.name.compareTo(b.name, true) }
            "size_desc" -> b.size.compareTo(a.size).let { if (it != 0) it else a.name.compareTo(b.name, true) }
            "type_asc" -> {
                if (df != 0) df
                else {
                    val ea = a.ext.ifBlank { "zzz" }
                    val eb = b.ext.ifBlank { "zzz" }
                    ea.compareTo(eb).let { if (it != 0) it else a.name.compareTo(b.name, true) }
                }
            }
            else -> a.name.compareTo(b.name, ignoreCase = true)
        }
    })
}

@Composable
fun TransferActivityDialog(onDismiss: () -> Unit) {
    val snap by TransferManager.state.collectAsState()
    val df = remember { SimpleDateFormat("HH:mm:ss", Locale.getDefault()) }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = {
            Text(
                when {
                    snap.active && snap.isDownload -> "↓ Active Download & Queue"
                    snap.active -> "↑ Active Upload & Queue"
                    else -> "Transfers & Upload Activity"
                }
            )
        },
        text = {
            Column(
                modifier = Modifier.fillMaxWidth().height(380.dp).verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(10.dp)
            ) {
                if (snap.active || snap.paused || snap.waitingForWifi) {
                    val pct = if (snap.totalBytes > 0L) (snap.doneBytes.toFloat() / snap.totalBytes.toFloat()).coerceIn(0f, 1f) else 0f
                    val pctTxt = if (snap.totalBytes > 0L) String.format(Locale.US, "%.1f%%", pct * 100f) else "..."
                    Card(colors = CardDefaults.cardColors(containerColor = Color(0xFF1E293B))) {
                        Column(modifier = Modifier.padding(10.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            Text(
                                (if (snap.isDownload) "↓ Saving: " else "↑ Uploading: ") + snap.activeLabel.ifBlank { "Working..." },
                                fontWeight = FontWeight.Bold,
                                color = Color.White
                            )
                            if (snap.activeTargetPath.isNotBlank()) {
                                Text("→ ${snap.activeTargetPath}", style = MaterialTheme.typography.bodySmall, color = Color(0xFF94A3B8))
                            }
                            Text(
                                "$pctTxt • ${formatBytes(snap.doneBytes)} / ${if (snap.totalBytes > 0L) formatBytes(snap.totalBytes) else "?"} • ${snap.statusNote}",
                                style = MaterialTheme.typography.bodySmall,
                                color = Color(0xFF38BDF8)
                            )
                            LinearProgressIndicator(progress = { pct }, modifier = Modifier.fillMaxWidth())
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                OutlinedButton(onClick = { if (snap.paused) TransferManager.resumeAll() else TransferManager.pauseAll() }) {
                                    Text(if (snap.paused) "Resume" else "Pause")
                                }
                                OutlinedButton(
                                    colors = ButtonDefaults.outlinedButtonColors(contentColor = Color(0xFFFCA5A5)),
                                    onClick = { TransferManager.haltAll() }
                                ) { Text("Stop All") }
                            }
                        }
                    }
                } else {
                    Text(
                        "Nothing is uploading or downloading right now.",
                        style = MaterialTheme.typography.bodyMedium,
                        color = Color(0xFF94A3B8)
                    )
                }

                if (snap.upcomingQueue.isNotEmpty() || snap.queuedCount > 0) {
                    Text(
                        "Queued Next (${maxOf(snap.queuedCount, snap.upcomingQueue.size)}):",
                        fontWeight = FontWeight.SemiBold,
                        color = Color(0xFF38BDF8)
                    )
                    snap.upcomingQueue.forEach { q ->
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(8.dp))
                                .background(Color(0xFF1E293B))
                                .padding(8.dp),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically
                        ) {
                            Column(modifier = Modifier.weight(1f)) {
                                Text((if (q.urgent) "⚡ " else if (q.isDownload) "↓ " else "↑ ") + q.label, maxLines = 1, overflow = TextOverflow.Ellipsis, fontWeight = FontWeight.Medium)
                                Text("→ ${q.targetPath}", maxLines = 1, overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.bodySmall, color = Color(0xFF94A3B8))
                            }
                            Spacer(Modifier.width(6.dp))
                            Text(if (q.size > 0L) formatBytes(q.size) else "...", style = MaterialTheme.typography.bodySmall, color = Color(0xFF94A3B8))
                        }
                    }
                }

                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Text("Recent Activity (${snap.recentHistory.size}):", fontWeight = FontWeight.SemiBold)
                    if (snap.recentHistory.isNotEmpty()) {
                        TextButton(onClick = { TransferManager.clearHistory() }) { Text("Clear") }
                    }
                }
                if (snap.recentHistory.isEmpty()) {
                    Text("No completed or failed transfers in this session yet.", style = MaterialTheme.typography.bodySmall, color = Color(0xFF64748B))
                } else {
                    snap.recentHistory.forEach { h ->
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(8.dp))
                                .background(if (h.ok) Color(0xFF0F241D) else Color(0xFF2B1418))
                                .padding(8.dp),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically
                        ) {
                            Column(modifier = Modifier.weight(1f)) {
                                Text(
                                    (if (h.ok) "✓ " else "✗ ") + h.label,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    color = if (h.ok) Color(0xFF86EFAC) else Color(0xFFFCA5A5),
                                    fontWeight = FontWeight.Medium
                                )
                                Text(
                                    "→ ${h.targetPath} • ${h.status} • ${df.format(Date(h.timestampMs))}",
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    style = MaterialTheme.typography.bodySmall,
                                    color = Color(0xFF94A3B8)
                                )
                            }
                            if (h.size > 0L) {
                                Spacer(Modifier.width(6.dp))
                                Text(formatBytes(h.size), style = MaterialTheme.typography.bodySmall, color = Color(0xFF94A3B8))
                            }
                        }
                    }
                }
            }
        },
        confirmButton = { TextButton(onClick = onDismiss) { Text("Close") } }
    )
}

@Composable
fun LiveTransferBanner() {
    val snap by TransferManager.state.collectAsState()
    var showActivity by remember { mutableStateOf(false) }
    val hasActive = snap.active || snap.paused || snap.queuedCount > 0 || snap.waitingForWifi

    if (!hasActive) {
        val isErr = snap.lastError != null
        val isNotice = isErr || snap.lastResultNote.isNotBlank()
        Card(
            modifier = Modifier.fillMaxWidth().padding(vertical = 4.dp).clickable { showActivity = true },
            colors = CardDefaults.cardColors(
                containerColor = when {
                    isErr -> Color(0xFF3B1518)
                    isNotice -> Color(0xFF132A22)
                    else -> Color(0xFF111827)
                }
            )
        ) {
            Row(
                modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp).fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween
            ) {
                Text(
                    text = when {
                        isErr -> "✗ ${snap.lastError}"
                        snap.lastResultNote.isNotBlank() -> "✓ ${snap.lastResultNote}"
                        else -> "☁ Idle — Nothing uploading right now"
                    },
                    color = when {
                        isErr -> Color(0xFFFCA5A5)
                        isNotice -> Color(0xFF86EFAC)
                        else -> Color(0xFF94A3B8)
                    },
                    style = MaterialTheme.typography.bodySmall,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f)
                )
                Row(verticalAlignment = Alignment.CenterVertically) {
                    TextButton(onClick = { showActivity = true }) {
                        Text(if (snap.recentHistory.isNotEmpty()) "Activity (${snap.recentHistory.size})" else "Activity")
                    }
                    if (isNotice) {
                        TextButton(onClick = { TransferManager.dismissNotice() }) { Text("Dismiss") }
                    }
                }
            }
        }
        if (showActivity) TransferActivityDialog(onDismiss = { showActivity = false })
        return
    }

    val pct = if (snap.totalBytes > 0L) (snap.doneBytes.toFloat() / snap.totalBytes.toFloat()).coerceIn(0f, 1f) else 0f
    val pctText = if (snap.totalBytes > 0L) String.format(Locale.US, "%.1f%%", (pct * 100f).coerceIn(0f, 100f)) else "..."
    val elapsedTxt = if (snap.startedAtMs > 0L) "⏱ ${formatDurationCompact((System.currentTimeMillis() - snap.startedAtMs) / 1000L)}" else ""
    val etaTxt = if (snap.etaSeconds > 0L) "ETA ~${formatDurationCompact(snap.etaSeconds)}" else ""
    val speedTxt = when {
        snap.paused -> "PAUSED"
        snap.waitingForWifi -> snap.statusNote
        snap.isDownload && snap.downSpeedBps > 0 -> "↓ ${formatSpeed(snap.downSpeedBps)}"
        !snap.isDownload && snap.upSpeedBps > 0 -> "↑ ${formatSpeed(snap.upSpeedBps)}"
        else -> snap.statusNote
    }

    Card(
        modifier = Modifier.fillMaxWidth().padding(vertical = 6.dp).clickable { showActivity = true },
        colors = CardDefaults.cardColors(containerColor = Color(0xFF1E293B))
    ) {
        Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth()) {
                Column(modifier = Modifier.weight(1f)) {
                    val prefix = if (snap.isUrgent) "⚡ " else if (snap.isDownload) "↓ Saving: " else "↑ Uploading: "
                    Text(
                        text = prefix + snap.activeLabel.ifBlank { "Transferring..." },
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                    if (snap.activeTargetPath.isNotBlank()) {
                        Text(
                            text = "→ ${snap.activeTargetPath}",
                            style = MaterialTheme.typography.labelSmall,
                            color = Color(0xFF94A3B8),
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis
                        )
                    }
                    val metaParts = buildList {
                        add(pctText)
                        add("${formatBytes(snap.doneBytes)} / ${if (snap.totalBytes > 0L) formatBytes(snap.totalBytes) else "?"}")
                        add(speedTxt)
                        if (elapsedTxt.isNotBlank()) add(elapsedTxt)
                        if (etaTxt.isNotBlank()) add(etaTxt)
                        if (snap.queuedCount > 0) add("+${snap.queuedCount} queued")
                    }.joinToString(" • ")
                    Text(
                        text = metaParts,
                        style = MaterialTheme.typography.bodySmall,
                        color = if (snap.waitingForWifi) Color(0xFFFBBF24) else Color(0xFF38BDF8)
                    )
                }
                TextButton(onClick = { showActivity = true }) {
                    Text(if (snap.queuedCount > 0) "Queue (${snap.queuedCount + 1})" else "Details")
                }
                IconButton(onClick = { if (snap.paused) TransferManager.resumeAll() else TransferManager.pauseAll() }) {
                    Icon(
                        if (snap.paused) Icons.Default.PlayArrow else Icons.Default.Pause,
                        contentDescription = if (snap.paused) "Resume" else "Pause",
                        tint = Color(0xFFFBBF24)
                    )
                }
                IconButton(onClick = { TransferManager.haltAll() }) {
                    Icon(Icons.Default.Stop, contentDescription = "Halt", tint = Color(0xFFFCA5A5))
                }
            }
            if (snap.waitingForWifi) {
                Button(onClick = { TransferManager.allowMobileDataForActiveQueue() }) {
                    Text("Use Mobile Data Now")
                }
            } else {
                LinearProgressIndicator(progress = { pct }, modifier = Modifier.fillMaxWidth())
            }
        }
    }
    if (showActivity) TransferActivityDialog(onDismiss = { showActivity = false })
}

@Composable
fun DriveExplorerTab(
    api: ApiClient,
    prefs: AppPrefs,
    onNotify: (String) -> Unit,
    onLockNow: () -> Unit,
    onUnauthorized: () -> Unit
) {
    val context = LocalContext.current
    val clipboard = LocalClipboardManager.current
    val uiScope = rememberCoroutineScope()
    val scope = appAsyncScope
    val snap by TransferManager.state.collectAsState()

    var currentPath by remember { mutableStateOf("/") }
    var entries by remember { mutableStateOf<List<DriveEntry>>(emptyList()) }
    var serverStatus by remember { mutableStateOf<ServerStatus?>(null) }
    var searchQuery by remember { mutableStateOf("") }
    var sortMode by remember { mutableStateOf(prefs.sortMode) }
    var gridView by remember { mutableStateOf(prefs.gridView) }
    var encryptOnUpload by remember { mutableStateOf(false) }
    var selectMode by remember { mutableStateOf(false) }
    var selectedPaths by remember { mutableStateOf(setOf<String>()) }
    var showSortMenu by remember { mutableStateOf(false) }
    var loading by remember { mutableStateOf(false) }

    var showNewFolder by remember { mutableStateOf(false) }
    var newFolderName by remember { mutableStateOf("") }

    var showUrgentPrompt by remember { mutableStateOf(false) }
    var urgentAllowMobile by remember { mutableStateOf(true) }
    var urgentEncrypt by remember { mutableStateOf(false) }

    var confirmDeletePaths by remember { mutableStateOf<List<String>>(emptyList()) }
    var activeActionEntry by remember { mutableStateOf<DriveEntry?>(null) }
    var moveTargets by remember { mutableStateOf<List<DriveEntry>>(emptyList()) }
    var renameTargetEntry by remember { mutableStateOf<DriveEntry?>(null) }
    var renameEntryInput by remember { mutableStateOf("") }
    var shareEntry by remember { mutableStateOf<DriveEntry?>(null) }
    var showSharesManager by remember { mutableStateOf(false) }
    var activeShares by remember { mutableStateOf<List<ShareLink>>(emptyList()) }

    var viewerData by remember { mutableStateOf<Pair<DriveEntry, SignedUrls>?>(null) }
    var peopleList by remember { mutableStateOf<List<PersonSummary>>(emptyList()) }
    var activePersonId by remember { mutableStateOf<String?>(null) }
    var showPeopleManager by remember { mutableStateOf(false) }
    var tagPersonEntry by remember { mutableStateOf<DriveEntry?>(null) }
    var generatingThumbs by remember { mutableStateOf(false) }
    var clipTargetEntries by remember { mutableStateOf<List<DriveEntry>>(emptyList()) }
    var indexingSearch by remember { mutableStateOf(false) }
    var aiSearchEnabled by remember { mutableStateOf(false) }
    var askAiEntry by remember { mutableStateOf<DriveEntry?>(null) }
    var renderJobsList by remember { mutableStateOf<List<RenderJob>>(emptyList()) }
    var showTopTransferActivity by remember { mutableStateOf(false) }

    fun reloadPeople() {
        scope.launch {
            try {
                val (ppl, _) = withContext(Dispatchers.IO) { api.getPeople(null) }
                peopleList = ppl
            } catch (_: Exception) {}
        }
    }

    fun reload(path: String = currentPath) {
        activePersonId = null
        scope.launch {
            loading = true
            try {
                val (res, st, ppl) = withContext(Dispatchers.IO) {
                    val listRes = if (searchQuery.isNotBlank()) api.search(searchQuery, path, aiSearchEnabled) else api.list(path)
                    val stRes = try { api.getStatus() } catch (_: Exception) { null }
                    val pplRes = try { api.getPeople(null).first } catch (_: Exception) { emptyList() }
                    Triple(listRes, stRes, pplRes)
                }
                entries = res
                if (st != null) serverStatus = st
                peopleList = ppl
                currentPath = path
                selectedPaths = emptySet()
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                if (e.message?.contains("401") == true) onUnauthorized()
                onNotify(e.message ?: "Failed to load folder")
            } finally {
                loading = false
            }
        }
    }

    fun filterByPerson(personId: String?) {
        activePersonId = personId
        if (personId == null) {
            reload(currentPath)
            return
        }
        scope.launch {
            loading = true
            try {
                val (ppl, files) = withContext(Dispatchers.IO) { api.getPeople(personId) }
                peopleList = ppl
                entries = files
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                onNotify(e.message ?: "Failed to filter by person")
            } finally {
                loading = false
            }
        }
    }

    LaunchedEffect(Unit) { reload("/") }

    LaunchedEffect(currentPath, entries, viewerData == null, serverStatus?.vaultUnlocked) {
        if (viewerData != null || generatingThumbs) return@LaunchedEffect
        val unlocked = serverStatus?.vaultUnlocked == true
        val missing = entries.filter {
            !it.isDir && !it.hasThumb && (!it.encrypted || unlocked) &&
                (it.ext in SyncRule.IMAGE_EXTS || it.ext in SyncRule.VIDEO_EXTS)
        }.take(8)
        if (missing.isEmpty()) return@LaunchedEffect
        val count = withContext(Dispatchers.IO) {
            var done = 0
            for (item in missing) {
                if (generateAndUploadEntryThumb(api, item)) done++
            }
            done
        }
        if (count > 0 && viewerData == null) {
            try {
                val refreshed = withContext(Dispatchers.IO) {
                    if (searchQuery.isNotBlank()) api.search(searchQuery, currentPath, aiSearchEnabled) else api.list(currentPath)
                }
                entries = refreshed
            } catch (_: Exception) {}
        }
    }
    LaunchedEffect(snap.completedVersion) {
        if (snap.completedVersion > 0) reload(currentPath)
    }

    val normalFilePicker = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris ->
        if (uris.isEmpty()) return@rememberLauncherForActivityResult
        val encFlag = if (encryptOnUpload) true else null
        scope.launch {
            val jobs = withContext(Dispatchers.IO) {
                uris.mapNotNull { uri ->
                    try {
                        val (name, size, mime) = queryFileMeta(context, uri)
                        val target = if (currentPath == "/") "/$name" else "$currentPath/$name"
                        UploadJob(uri, target, name, size, System.currentTimeMillis(), mime, urgent = false, allowMobileData = true, encrypt = encFlag)
                    } catch (_: Exception) { null }
                }
            }
            TransferManager.enqueueUploads(context, jobs, urgent = false, allowMobileData = true)
            onNotify("Queued ${jobs.size} file(s)" + if (encFlag == true) " (Encrypted 🔒)" else "")
        }
    }

    val urgentFilePicker = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris ->
        if (uris.isEmpty()) return@rememberLauncherForActivityResult
        val allowMob = urgentAllowMobile
        val encFlag = if (urgentEncrypt) true else null
        scope.launch {
            val jobs = withContext(Dispatchers.IO) {
                uris.mapNotNull { uri ->
                    try {
                        val (name, size, mime) = queryFileMeta(context, uri)
                        val target = if (currentPath == "/") "/$name" else "$currentPath/$name"
                        UploadJob(uri, target, name, size, System.currentTimeMillis(), mime, urgent = true, allowMobileData = allowMob, encrypt = encFlag)
                    } catch (_: Exception) { null }
                }
            }
            TransferManager.enqueueUploads(context, jobs, urgent = true, allowMobileData = allowMob)
            onNotify("⚡ Queued ${jobs.size} URGENT file(s)")
        }
    }

    val displayed = remember(entries, sortMode) { sortEntriesList(entries, sortMode) }

    Column(modifier = Modifier.fillMaxSize().padding(12.dp)) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween
        ) {
            Text(
                "TeleCloud Drive",
                style = MaterialTheme.typography.titleMedium,
                fontWeight = FontWeight.Bold,
                color = Color(0xFF38BDF8),
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f)
            )
            Row(verticalAlignment = Alignment.CenterVertically) {
                Box {
                    IconButton(onClick = { showSortMenu = true }, modifier = Modifier.size(38.dp)) {
                        Icon(Icons.Default.Sort, contentDescription = "Sort")
                    }
                    DropdownMenu(expanded = showSortMenu, onDismissRequest = { showSortMenu = false }) {
                        listOf(
                            "name_asc" to "Name (A → Z)",
                            "name_desc" to "Name (Z → A)",
                            "date_desc" to "Date (Newest)",
                            "date_asc" to "Date (Oldest)",
                            "type_asc" to "File Type",
                            "size_desc" to "Size (Largest)"
                        ).forEach { (key, label) ->
                            DropdownMenuItem(
                                text = { Text((if (sortMode == key) "✓ " else "") + label) },
                                onClick = { sortMode = key; prefs.sortMode = key; showSortMenu = false }
                            )
                        }
                    }
                }
                IconButton(onClick = { showPeopleManager = true; reloadPeople() }, modifier = Modifier.size(38.dp)) {
                    Icon(
                        Icons.Default.Face,
                        contentDescription = "Sort by Face / People",
                        tint = if (activePersonId != null) Color(0xFF38BDF8) else Color(0xFFE2E8F0)
                    )
                }
                IconButton(onClick = { showTopTransferActivity = true }, modifier = Modifier.size(38.dp)) {
                    Icon(
                        Icons.Default.SwapVert,
                        contentDescription = "Uploads & Queue",
                        tint = if (snap.active || snap.queuedCount > 0) Color(0xFF38BDF8) else Color(0xFF94A3B8)
                    )
                }
                IconButton(onClick = { gridView = !gridView; prefs.gridView = gridView }, modifier = Modifier.size(38.dp)) {
                    Icon(if (gridView) Icons.Default.ViewAgenda else Icons.Default.GridView, contentDescription = "Toggle View")
                }
                if (prefs.hasPin()) {
                    IconButton(onClick = onLockNow, modifier = Modifier.size(38.dp)) {
                        Icon(Icons.Default.Lock, contentDescription = "Lock App", tint = Color(0xFFFBBF24))
                    }
                }
            }
        }

        Spacer(Modifier.height(4.dp))

        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp)
        ) {
            OutlinedTextField(
                value = searchQuery,
                onValueChange = { searchQuery = it },
                placeholder = { Text("Search files, words, or people", maxLines = 1, overflow = TextOverflow.Ellipsis) },
                trailingIcon = if (searchQuery.isNotBlank()) {
                    {
                        IconButton(onClick = { searchQuery = ""; reload(currentPath) }) {
                            Icon(Icons.Default.Close, contentDescription = "Clear search")
                        }
                    }
                } else null,
                singleLine = true,
                maxLines = 1,
                modifier = Modifier.weight(1f)
            )
            FilterChip(
                selected = aiSearchEnabled,
                onClick = { aiSearchEnabled = !aiSearchEnabled },
                label = { Text("✨ AI", maxLines = 1) }
            )
            Button(onClick = { reload(currentPath) }) { Text("Go", maxLines = 1) }
        }

        Spacer(Modifier.height(6.dp))

        Row(
            modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp)
        ) {
            Button(onClick = {
                if (encryptOnUpload && serverStatus?.vaultUnlocked != true) {
                    onNotify("Unlock your Vault in Vault & 2FA tab first to upload encrypted files")
                    return@Button
                }
                normalFilePicker.launch(arrayOf("*/*"))
            }) {
                Icon(Icons.Default.CloudUpload, contentDescription = null)
                Spacer(Modifier.width(4.dp))
                Text(if (encryptOnUpload) "Upload 🔒" else "Upload")
            }
            FilterChip(
                selected = encryptOnUpload,
                onClick = {
                    val next = !encryptOnUpload
                    if (next && serverStatus?.vaultUnlocked != true) {
                        onNotify("Unlock Vault in the Vault & 2FA tab first to enable Encryption")
                    } else {
                        encryptOnUpload = next
                    }
                },
                leadingIcon = { Icon(if (encryptOnUpload) Icons.Default.Lock else Icons.Default.LockOpen, contentDescription = null, modifier = Modifier.size(16.dp)) },
                label = { Text(if (encryptOnUpload) "Encrypt: ON" else "Encrypt: OFF") }
            )
            OutlinedButton(
                colors = ButtonDefaults.outlinedButtonColors(contentColor = Color(0xFFFBBF24)),
                onClick = { urgentEncrypt = encryptOnUpload; showUrgentPrompt = true }
            ) {
                Icon(Icons.Default.Bolt, contentDescription = null)
                Spacer(Modifier.width(2.dp))
                Text("Urgent")
            }
            OutlinedButton(onClick = { showNewFolder = true }) {
                Icon(Icons.Default.CreateNewFolder, contentDescription = null)
                Spacer(Modifier.width(4.dp))
                Text("Folder")
            }
            FilterChip(
                selected = selectMode,
                onClick = {
                    selectMode = !selectMode
                    if (!selectMode) selectedPaths = emptySet()
                },
                label = { Text(if (selectMode) "Cancel Select" else "Select") }
            )
            if (selectedPaths.isNotEmpty()) {
                val clipEligible = entries.filter {
                    it.path in selectedPaths && !it.isDir && (it.ext in SyncRule.IMAGE_EXTS || it.ext in SyncRule.VIDEO_EXTS)
                }
                if (clipEligible.isNotEmpty()) {
                    OutlinedButton(
                        colors = ButtonDefaults.outlinedButtonColors(contentColor = Color(0xFF38BDF8)),
                        onClick = { clipTargetEntries = clipEligible }
                    ) {
                        Icon(Icons.Default.Movie, contentDescription = null, modifier = Modifier.size(16.dp))
                        Spacer(Modifier.width(4.dp))
                        Text("Clip (${clipEligible.size})")
                    }
                }
                OutlinedButton(
                    onClick = {
                        moveTargets = entries.filter { it.path in selectedPaths && it.path != "/Encrypted" }
                    }
                ) {
                    Icon(Icons.Default.DriveFileMove, contentDescription = null, modifier = Modifier.size(16.dp))
                    Spacer(Modifier.width(4.dp))
                    Text("Move (${selectedPaths.size})")
                }
                Button(
                    colors = ButtonDefaults.buttonColors(containerColor = Color(0xFFDC2626)),
                    onClick = { confirmDeletePaths = selectedPaths.toList() }
                ) {
                    Icon(Icons.Default.Delete, contentDescription = null)
                    Spacer(Modifier.width(4.dp))
                    Text("Delete (${selectedPaths.size})")
                }
            }
            OutlinedButton(
                enabled = !indexingSearch,
                onClick = {
                    indexingSearch = true
                    scope.launch {
                        try {
                            val st = withContext(Dispatchers.IO) { api.startDeepSearchIndex(false) }
                            onNotify(if (st.total > 0) "Indexing words inside ${st.total} PDF/Word/Excel/Text file(s)..." else "Document search index ready (${st.indexedCount} indexed)")
                        } catch (e: Exception) {
                            onNotify(e.message ?: "Index failed")
                        } finally {
                            indexingSearch = false
                        }
                    }
                }
            ) {
                Icon(Icons.Default.Search, contentDescription = null, modifier = Modifier.size(16.dp))
                Spacer(Modifier.width(4.dp))
                Text("Index Docs")
            }
            OutlinedButton(
                enabled = !generatingThumbs,
                onClick = {
                    val targets = entries.filter { !it.isDir && !it.hasThumb && (it.ext in SyncRule.IMAGE_EXTS || it.ext in SyncRule.VIDEO_EXTS) }
                    if (targets.isEmpty()) {
                        onNotify("All photos & videos here already have thumbnails")
                        return@OutlinedButton
                    }
                    generatingThumbs = true
                    scope.launch {
                        var done = 0
                        withContext(Dispatchers.IO) {
                            for (e in targets) {
                                if (generateAndUploadEntryThumb(api, e)) done++
                            }
                        }
                        generatingThumbs = false
                        onNotify("Generated $done/${targets.size} thumbnail(s)")
                        reload(currentPath)
                    }
                }
            ) {
                Icon(Icons.Default.PhotoLibrary, contentDescription = null, modifier = Modifier.size(16.dp))
                Spacer(Modifier.width(4.dp))
                Text(if (generatingThumbs) "Caching..." else "Thumbs")
            }
            OutlinedButton(onClick = { showPeopleManager = true; reloadPeople() }) {
                Icon(Icons.Default.Face, contentDescription = null, modifier = Modifier.size(16.dp))
                Spacer(Modifier.width(4.dp))
                Text("People")
            }
            OutlinedButton(onClick = {
                showSharesManager = true
                scope.launch {
                    try { activeShares = withContext(Dispatchers.IO) { api.listShares() } } catch (_: Exception) {}
                }
            }) {
                Icon(Icons.Default.Share, contentDescription = null)
                Spacer(Modifier.width(4.dp))
                Text("Shared")
            }
        }

        Row(
            modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp)
        ) {
            if (currentPath != "/") {
                IconButton(onClick = { reload(currentPath.substringBeforeLast('/').ifBlank { "/" }) }) {
                    Icon(Icons.Default.ArrowUpward, contentDescription = "Up")
                }
            }
            IconButton(onClick = { reload(currentPath) }) {
                Icon(Icons.Default.Refresh, contentDescription = "Refresh")
            }
            FilterChip(selected = currentPath == "/", onClick = { searchQuery = ""; reload("/") }, label = { Text("Root") })
            val segs = if (currentPath == "/") emptyList() else currentPath.trim('/').split('/')
            var acc = ""
            segs.forEach { seg ->
                acc += "/$seg"
                val dest = acc
                FilterChip(selected = currentPath == dest, onClick = { searchQuery = ""; reload(dest) }, label = { Text(seg) })
            }
        }

        if (peopleList.isNotEmpty()) {
            Row(
                modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(vertical = 4.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                FilterChip(
                    selected = activePersonId == null,
                    onClick = { filterByPerson(null) },
                    label = { Text("All") }
                )
                peopleList.forEach { person ->
                    val avKey = if (person.hasAvatar) "av:${person.id}:srv" else "av:${person.id}:${person.sampleBox?.joinToString(",") ?: "full"}"
                    FilterChip(
                        selected = activePersonId == person.id,
                        onClick = { filterByPerson(person.id) },
                        leadingIcon = {
                            RemoteThumbOrIcon(
                                api = api,
                                cacheKey = avKey,
                                thumbUrl = person.avatarUrl,
                                fallbackIcon = Icons.Default.Face,
                                fallbackTint = Color(0xFF38BDF8),
                                modifier = Modifier.size(22.dp).clip(CircleShape),
                                iconSize = 18.dp,
                                cropBox = person.sampleBox,
                                uploadAvatarPersonId = person.id,
                                hasServerAvatar = person.hasAvatar
                            )
                        },
                        label = { Text("${if (person.unnamed) "? ${person.name}" else person.name} (${person.count})") }
                    )
                }
            }
            activePersonId?.let { pid ->
                peopleList.find { it.id == pid }?.let { activePerson ->
                    Card(
                        colors = CardDefaults.cardColors(containerColor = Color(0xFF0F2942)),
                        modifier = Modifier.fillMaxWidth().padding(bottom = 4.dp)
                    ) {
                        Row(
                            modifier = Modifier.fillMaxWidth().padding(horizontal = 10.dp, vertical = 6.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp)
                        ) {
                            Text(
                                "${activePerson.name} • ${activePerson.count} item(s)",
                                fontWeight = FontWeight.SemiBold,
                                color = Color(0xFF38BDF8),
                                modifier = Modifier.weight(1f),
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis
                            )
                            TextButton(onClick = { showPeopleManager = true; reloadPeople() }) { Text("Manage") }
                            TextButton(onClick = { filterByPerson(null) }) { Text("Show All") }
                        }
                    }
                }
            }
        } else {
            Row(
                modifier = Modifier.fillMaxWidth().padding(vertical = 2.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                FilterChip(
                    selected = false,
                    onClick = { showPeopleManager = true; reloadPeople() },
                    leadingIcon = { Icon(Icons.Default.Face, contentDescription = null, modifier = Modifier.size(18.dp), tint = Color(0xFF38BDF8)) },
                    label = { Text("Sort by Face (Gemini AI Scan)") }
                )
            }
        }

        if (loading) LinearProgressIndicator(modifier = Modifier.fillMaxWidth().padding(vertical = 4.dp))
        LiveTransferBanner()

        fun toggleSelect(entry: DriveEntry) {
            if (entry.path == "/Encrypted") return
            selectedPaths = if (entry.path in selectedPaths) selectedPaths - entry.path else selectedPaths + entry.path
        }

        fun onEntryClick(entry: DriveEntry) {
            if (selectMode) {
                toggleSelect(entry)
                return
            }
            if (entry.isDir) {
                searchQuery = ""
                reload(entry.path)
            } else {
                scope.launch {
                    try {
                        val signed = withContext(Dispatchers.IO) { api.signUrls(entry.path) }
                        viewerData = entry to signed
                    } catch (e: Exception) { onNotify(e.message ?: "Failed to open") }
                }
            }
        }

        fun triggerSave(entry: DriveEntry) {
            scope.launch {
                try {
                    val signed = withContext(Dispatchers.IO) { api.signUrls(entry.path) }
                    TransferManager.enqueueDownload(context, signed.downloadUrl, entry.name, "TeleCloud", entry.mime, entry.size)
                    onNotify("Downloading ${entry.name}...")
                } catch (e: Exception) { onNotify("Save failed: ${e.message}") }
            }
        }

        if (gridView) {
            LazyVerticalGrid(
                columns = GridCells.Adaptive(152.dp),
                modifier = Modifier.weight(1f).fillMaxWidth(),
                verticalArrangement = Arrangement.spacedBy(8.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                gridItems(displayed, key = { it.path }) { entry ->
                    Card(
                        modifier = Modifier.fillMaxWidth().clickable { onEntryClick(entry) },
                        colors = CardDefaults.cardColors(containerColor = Color(0xFF111827))
                    ) {
                        Column(
                            modifier = Modifier.padding(10.dp).fillMaxWidth(),
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(6.dp)
                        ) {
                            if (selectMode && entry.path != "/Encrypted") {
                                Checkbox(checked = entry.path in selectedPaths, onCheckedChange = { toggleSelect(entry) })
                            }
                            if (!entry.isDir && entry.hasThumb && entry.thumbUrl.isNotBlank()) {
                                RemoteThumbOrIcon(
                                    api = api,
                                    cacheKey = "th:${entry.path}",
                                    thumbUrl = entry.thumbUrl,
                                    fallbackIcon = iconForEntry(entry),
                                    fallbackTint = Color(0xFF94A3B8),
                                    modifier = Modifier.fillMaxWidth().height(92.dp).clip(RoundedCornerShape(8.dp)).background(Color(0xFF0B1120)),
                                    iconSize = 36.dp
                                )
                            } else {
                                Icon(
                                    iconForEntry(entry),
                                    contentDescription = null,
                                    tint = if (entry.isDir) Color(0xFF38BDF8) else Color(0xFF94A3B8),
                                    modifier = Modifier.size(36.dp)
                                )
                            }
                            Text(
                                entry.name + if (entry.encrypted) " 🔒" else "",
                                fontWeight = FontWeight.Medium,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                textAlign = TextAlign.Center
                            )
                            Text(
                                if (entry.isDir) "Folder" else formatBytes(entry.size),
                                style = MaterialTheme.typography.bodySmall,
                                color = Color(0xFF94A3B8)
                            )
                            if (entry.matchSnippet.isNotBlank()) {
                                Text(
                                    entry.matchSnippet,
                                    style = MaterialTheme.typography.labelSmall,
                                    color = Color(0xFF38BDF8),
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis,
                                    textAlign = TextAlign.Center
                                )
                            }
                            Row(horizontalArrangement = Arrangement.Center) {
                                IconButton(onClick = { shareEntry = entry }) {
                                    Icon(Icons.Default.Share, contentDescription = "Share")
                                }
                                if (entry.path != "/Encrypted") {
                                    IconButton(onClick = { confirmDeletePaths = listOf(entry.path) }) {
                                        Icon(Icons.Default.Delete, contentDescription = "Delete", tint = Color(0xFFFCA5A5))
                                    }
                                }
                                IconButton(onClick = { activeActionEntry = entry }) {
                                    Icon(Icons.Default.MoreVert, contentDescription = "More")
                                }
                            }
                        }
                    }
                }
            }
        } else {
            LazyColumn(
                modifier = Modifier.weight(1f).fillMaxWidth(),
                verticalArrangement = Arrangement.spacedBy(6.dp)
            ) {
                items(displayed, key = { it.path }) { entry ->
                    Card(
                        modifier = Modifier.fillMaxWidth().clickable { onEntryClick(entry) },
                        colors = CardDefaults.cardColors(containerColor = Color(0xFF111827))
                    ) {
                        Row(
                            modifier = Modifier.fillMaxWidth().padding(10.dp),
                            verticalAlignment = Alignment.CenterVertically
                        ) {
                            if (selectMode && entry.path != "/Encrypted") {
                                Checkbox(checked = entry.path in selectedPaths, onCheckedChange = { toggleSelect(entry) })
                            }
                            if (!entry.isDir && entry.hasThumb && entry.thumbUrl.isNotBlank()) {
                                RemoteThumbOrIcon(
                                    api = api,
                                    cacheKey = "th:${entry.path}",
                                    thumbUrl = entry.thumbUrl,
                                    fallbackIcon = iconForEntry(entry),
                                    fallbackTint = Color(0xFF94A3B8),
                                    modifier = Modifier.size(42.dp).clip(RoundedCornerShape(8.dp)).background(Color(0xFF0B1120)),
                                    iconSize = 24.dp
                                )
                            } else {
                                Icon(
                                    iconForEntry(entry),
                                    contentDescription = null,
                                    tint = if (entry.isDir) Color(0xFF38BDF8) else Color(0xFF94A3B8)
                                )
                            }
                            Spacer(Modifier.width(10.dp))
                            Column(modifier = Modifier.weight(1f)) {
                                Text(
                                    text = entry.name + if (entry.encrypted) " 🔒" else "",
                                    fontWeight = FontWeight.Medium,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis
                                )
                                val pplNote = if (entry.people.isNotEmpty()) " • 👤 ${entry.people.joinToString { it.name }}" else ""
                                Text(
                                    text = (if (entry.isDir) "Folder" else "${formatBytes(entry.size)} • ${Date(entry.mtime).let { SimpleDateFormat("MMM d", Locale.US).format(it) }}") + pplNote,
                                    style = MaterialTheme.typography.bodySmall,
                                    color = Color(0xFF94A3B8),
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis
                                )
                                if (entry.matchSnippet.isNotBlank()) {
                                    Text(
                                        text = entry.matchSnippet,
                                        style = MaterialTheme.typography.labelSmall,
                                        color = Color(0xFF38BDF8),
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis
                                    )
                                }
                            }
                            if (!entry.isDir) {
                                IconButton(onClick = { triggerSave(entry) }) {
                                    Icon(Icons.Default.Download, contentDescription = "Save")
                                }
                            }
                            IconButton(onClick = { shareEntry = entry }) {
                                Icon(Icons.Default.Share, contentDescription = "Share")
                            }
                            if (entry.path != "/Encrypted") {
                                IconButton(onClick = { confirmDeletePaths = listOf(entry.path) }) {
                                    Icon(Icons.Default.Delete, contentDescription = "Delete", tint = Color(0xFFFCA5A5))
                                }
                            }
                            IconButton(onClick = { activeActionEntry = entry }) {
                                Icon(Icons.Default.MoreVert, contentDescription = "More")
                            }
                        }
                    }
                }
            }
        }

        if (confirmDeletePaths.isNotEmpty()) {
            val count = confirmDeletePaths.size
            AlertDialog(
                onDismissRequest = { confirmDeletePaths = emptyList() },
                title = { Text(if (count == 1) "Delete Item?" else "Delete $count Items?") },
                text = {
                    Text(
                        if (count == 1) "Permanently delete \"${confirmDeletePaths.first()}\" from TeleCloud Drive and Telegram?"
                        else "Permanently delete $count selected items from TeleCloud Drive and Telegram?"
                    )
                },
                confirmButton = {
                    Button(
                        colors = ButtonDefaults.buttonColors(containerColor = Color(0xFFDC2626)),
                        onClick = {
                            val targets = confirmDeletePaths
                            confirmDeletePaths = emptyList()
                            scope.launch {
                                try {
                                    withContext(Dispatchers.IO) {
                                        if (targets.size == 1) api.delete(targets.first())
                                        else api.deleteBatch(targets)
                                    }
                                    selectMode = false
                                    selectedPaths = emptySet()
                                    onNotify("Deleted ${targets.size} item(s)")
                                    reload(currentPath)
                                } catch (e: Exception) { onNotify(e.message ?: "Delete failed") }
                            }
                        }
                    ) { Text("Delete") }
                },
                dismissButton = { TextButton(onClick = { confirmDeletePaths = emptyList() }) { Text("Cancel") } }
            )
        }

        if (showUrgentPrompt) {
            AlertDialog(
                onDismissRequest = { showUrgentPrompt = false },
                title = { Text("⚡ Urgent Priority Upload") },
                text = {
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text("Selected file(s) jump ahead of queued sync items and upload to $currentPath.")
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Switch(checked = urgentEncrypt, onCheckedChange = { urgentEncrypt = it })
                            Spacer(Modifier.width(8.dp))
                            Text("Encrypt file(s) with Vault")
                        }
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Switch(checked = urgentAllowMobile, onCheckedChange = { urgentAllowMobile = it })
                            Spacer(Modifier.width(8.dp))
                            Text("Allow Mobile Data")
                        }
                    }
                },
                confirmButton = {
                    Button(onClick = {
                        if (urgentEncrypt && serverStatus?.vaultUnlocked != true) {
                            onNotify("Unlock Vault in Vault & 2FA tab first")
                            return@Button
                        }
                        showUrgentPrompt = false
                        urgentFilePicker.launch(arrayOf("*/*"))
                    }) { Text("Pick File(s)") }
                },
                dismissButton = { TextButton(onClick = { showUrgentPrompt = false }) { Text("Cancel") } }
            )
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
                                    newFolderName = ""; showNewFolder = false; reload(currentPath)
                                } catch (e: Exception) { onNotify(e.message ?: "Failed") }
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

                            OutlinedButton(modifier = Modifier.fillMaxWidth(), onClick = {
                                activeActionEntry = null
                                val wantEnc = !entry.encrypted
                                scope.launch {
                                    try {
                                        onNotify(if (wantEnc) "Encrypting ${entry.name}..." else "Decrypting ${entry.name}...")
                                        val msg = withContext(Dispatchers.IO) { api.setFileEncrypted(entry.path, wantEnc) }
                                        onNotify(msg)
                                        reload(currentPath)
                                    } catch (e: Exception) { onNotify(e.message ?: "Operation failed") }
                                }
                            }) { Text(if (entry.encrypted) "🔓 Decrypt This File" else "🔒 Encrypt This File") }
                        }
                        OutlinedButton(modifier = Modifier.fillMaxWidth(), onClick = {
                            activeActionEntry = null
                            askAiEntry = entry
                        }) { Text("✨ Ask Gemini About This File") }
                        OutlinedButton(modifier = Modifier.fillMaxWidth(), onClick = {
                            activeActionEntry = null
                            tagPersonEntry = entry
                        }) { Text("👤 Tag / Name Person") }
                        OutlinedButton(modifier = Modifier.fillMaxWidth(), onClick = {
                            activeActionEntry = null
                            shareEntry = entry
                        }) { Text("Share Link (Password / View-Only)") }
                        if (entry.path != "/Encrypted") {
                            OutlinedButton(modifier = Modifier.fillMaxWidth(), onClick = {
                                activeActionEntry = null
                                moveTargets = listOf(entry)
                            }) {
                                Icon(Icons.Default.DriveFileMove, contentDescription = null, modifier = Modifier.size(16.dp))
                                Spacer(Modifier.width(6.dp))
                                Text("Move to Folder...")
                            }
                            OutlinedButton(modifier = Modifier.fillMaxWidth(), onClick = {
                                activeActionEntry = null
                                renameEntryInput = entry.name
                                renameTargetEntry = entry
                            }) {
                                Icon(Icons.Default.Edit, contentDescription = null, modifier = Modifier.size(16.dp))
                                Spacer(Modifier.width(6.dp))
                                Text("Rename")
                            }
                            OutlinedButton(
                                modifier = Modifier.fillMaxWidth(),
                                colors = ButtonDefaults.outlinedButtonColors(contentColor = Color(0xFFFCA5A5)),
                                onClick = {
                                    activeActionEntry = null
                                    confirmDeletePaths = listOf(entry.path)
                                }
                            ) { Text("Delete Permanently") }
                        }
                    }
                },
                confirmButton = { TextButton(onClick = { activeActionEntry = null }) { Text("Close") } }
            )
        }

        tagPersonEntry?.let { entry ->
            var fileThumbUrl by remember(entry.path) { mutableStateOf(entry.thumbUrl) }
            var filePeople by remember(entry.path) { mutableStateOf(entry.people) }
            var loadingFilePeople by remember(entry.path) { mutableStateOf(true) }
            var addNameInput by remember { mutableStateOf("") }
            var editingFace by remember { mutableStateOf<PersonTag?>(null) }
            var editNameInput by remember { mutableStateOf("") }
            var editMergeAll by remember { mutableStateOf(true) }
            var busyFace by remember { mutableStateOf(false) }

            fun refreshFilePeople() {
                scope.launch {
                    loadingFilePeople = true
                    try {
                        val (tUrl, ppl) = withContext(Dispatchers.IO) { api.getFilePeople(entry.path) }
                        if (tUrl.isNotBlank()) fileThumbUrl = tUrl
                        filePeople = ppl
                        reloadPeople()
                    } catch (e: Exception) {
                        onNotify(e.message ?: "Could not load faces")
                    } finally {
                        loadingFilePeople = false
                    }
                }
            }

            LaunchedEffect(entry.path) {
                refreshFilePeople()
            }

            AlertDialog(
                onDismissRequest = { tagPersonEntry = null },
                title = { Text("People in ${entry.name}", maxLines = 1, overflow = TextOverflow.Ellipsis) },
                text = {
                    Column(
                        modifier = Modifier.verticalScroll(rememberScrollState()),
                        verticalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            val isVideoFile = entry.ext in SyncRule.VIDEO_EXTS
                            OutlinedButton(
                                enabled = !busyFace,
                                onClick = {
                                    busyFace = true
                                    scope.launch {
                                        try {
                                            withContext(Dispatchers.IO) {
                                                if (isVideoFile) {
                                                    val signed = api.signUrls(entry.path)
                                                    val kfs = extractVideoKeyframes(signed.streamUrl, 4)
                                                    try {
                                                        if (kfs.isNotEmpty()) {
                                                            val detected = api.scanVideoFrames(
                                                                entry.path,
                                                                kfs.map { "image/jpeg" to it.second }
                                                            )
                                                            for (fp in detected) {
                                                                if (!fp.hasAvatar && fp.box != null && fp.frameIndex in kfs.indices) {
                                                                    val src = kfs[fp.frameIndex].first
                                                                    val cropped = cropFaceBitmap(src, fp.box)
                                                                    bitmapToThumbJpeg(cropped, 160)?.let { jpg ->
                                                                        try { api.uploadPersonAvatar(fp.id, jpg) } catch (_: Exception) {}
                                                                    }
                                                                    if (cropped !== src) cropped.recycle()
                                                                }
                                                            }
                                                        } else {
                                                            api.scanSingleFile(entry.path)
                                                        }
                                                    } finally {
                                                        kfs.forEach { try { it.first.recycle() } catch (_: Exception) {} }
                                                    }
                                                } else {
                                                    api.scanSingleFile(entry.path)
                                                }
                                            }
                                            onNotify(if (isVideoFile) "Scanned video keyframes!" else "Re-detected faces!")
                                            refreshFilePeople()
                                            reload(currentPath)
                                        } catch (e: Exception) {
                                            onNotify(e.message ?: "Face scan failed")
                                        } finally {
                                            busyFace = false
                                        }
                                    }
                                }
                            ) {
                                Icon(if (isVideoFile) Icons.Default.Movie else Icons.Default.Refresh, contentDescription = null, modifier = Modifier.size(16.dp))
                                Spacer(Modifier.width(4.dp))
                                Text(
                                    when {
                                        busyFace -> "Scanning..."
                                        isVideoFile -> "Scan 4 Video Frames"
                                        else -> "Re-detect Faces"
                                    }
                                )
                            }
                        }
                        if (loadingFilePeople) {
                            LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
                        }
                        if (filePeople.isEmpty() && !loadingFilePeople) {
                            Text(
                                "No faces detected in this photo yet. Tap \"Re-detect Faces\" or tag someone manually below.",
                                style = MaterialTheme.typography.bodySmall,
                                color = Color(0xFF94A3B8)
                            )
                        } else {
                            filePeople.forEach { fp ->
                                val useUrl = if (fileThumbUrl.isNotBlank() && fp.box != null) fileThumbUrl else fp.avatarUrl
                                val useBox = if (fileThumbUrl.isNotBlank() && fp.box != null) fp.box else fp.sampleBox
                                val useKey = "fp:${entry.path}:${fp.id}:${useBox?.joinToString(",") ?: "full"}"
                                Card(colors = CardDefaults.cardColors(containerColor = Color(0xFF1E293B))) {
                                    Row(
                                        modifier = Modifier.fillMaxWidth().padding(8.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(8.dp)
                                    ) {
                                        RemoteThumbOrIcon(
                                            api = api,
                                            cacheKey = useKey,
                                            thumbUrl = useUrl,
                                            fallbackIcon = Icons.Default.Face,
                                            fallbackTint = Color(0xFF38BDF8),
                                            modifier = Modifier.size(56.dp).clip(CircleShape).background(Color(0xFF0B1120)),
                                            iconSize = 28.dp,
                                            cropBox = useBox,
                                            uploadAvatarPersonId = if (fp.box != null && !fp.hasAvatar) fp.id else null,
                                            hasServerAvatar = fp.hasAvatar && fp.box == null
                                        )
                                        Column(modifier = Modifier.weight(1f)) {
                                            Text(
                                                if (fp.unnamed) "Add name (${fp.name})" else fp.name,
                                                fontWeight = FontWeight.SemiBold,
                                                color = if (fp.unnamed) Color(0xFF38BDF8) else Color.White,
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis
                                            )
                                            Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                                                TextButton(onClick = {
                                                    editingFace = fp
                                                    editNameInput = if (fp.unnamed) "" else fp.name
                                                    editMergeAll = true
                                                }) { Text("Fix Name") }
                                                TextButton(onClick = {
                                                    scope.launch {
                                                        try {
                                                            withContext(Dispatchers.IO) { api.untagFilePerson(entry.path, fp.id) }
                                                            onNotify("Removed ${fp.name}")
                                                            refreshFilePeople()
                                                            reload(currentPath)
                                                        } catch (e: Exception) { onNotify(e.message ?: "Remove failed") }
                                                    }
                                                }) { Text("Remove", color = Color(0xFFFCA5A5)) }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                        Spacer(Modifier.height(4.dp))
                        val namedOptions = peopleList.filter { !it.unnamed && filePeople.none { fp -> fp.id == it.id } }
                        if (namedOptions.isNotEmpty()) {
                            Text("Quick-tag an existing person:", style = MaterialTheme.typography.bodySmall, color = Color(0xFF94A3B8))
                            Row(modifier = Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                namedOptions.forEach { p ->
                                    FilterChip(selected = false, onClick = {
                                        scope.launch {
                                            try {
                                                withContext(Dispatchers.IO) { api.tagFilePerson(entry.path, personId = p.id) }
                                                onNotify("Tagged ${p.name}")
                                                refreshFilePeople()
                                                reload(currentPath)
                                            } catch (e: Exception) { onNotify(e.message ?: "Tag failed") }
                                        }
                                    }, label = { Text(p.name) })
                                }
                            }
                        }
                        OutlinedTextField(
                            value = addNameInput,
                            onValueChange = { addNameInput = it },
                            label = { Text("Add another person by name") },
                            singleLine = true,
                            modifier = Modifier.fillMaxWidth()
                        )
                    }
                },
                confirmButton = {
                    Button(enabled = addNameInput.isNotBlank(), onClick = {
                        val nm = addNameInput.trim()
                        scope.launch {
                            try {
                                withContext(Dispatchers.IO) { api.tagFilePerson(entry.path, newName = nm) }
                                addNameInput = ""
                                onNotify("Tagged $nm")
                                refreshFilePeople()
                                reload(currentPath)
                            } catch (e: Exception) { onNotify(e.message ?: "Tag failed") }
                        }
                    }) { Text("Add Tag") }
                },
                dismissButton = { TextButton(onClick = { tagPersonEntry = null }) { Text("Close") } }
            )

            editingFace?.let { ef ->
                val namedChoices = peopleList.filter { !it.unnamed && it.id != ef.id }
                AlertDialog(
                    onDismissRequest = { editingFace = null },
                    title = { Text("Who is ${ef.name}?") },
                    text = {
                        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            OutlinedTextField(
                                value = editNameInput,
                                onValueChange = { editNameInput = it },
                                label = { Text("Enter name (e.g. Mom, Dad, Kenil)") },
                                singleLine = true,
                                modifier = Modifier.fillMaxWidth()
                            )
                            if (namedChoices.isNotEmpty()) {
                                Text("Or switch/merge into existing person:", style = MaterialTheme.typography.bodySmall, color = Color(0xFF94A3B8))
                                Row(modifier = Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                    namedChoices.forEach { np ->
                                        FilterChip(selected = false, onClick = {
                                            scope.launch {
                                                try {
                                                    withContext(Dispatchers.IO) {
                                                        api.reassignFilePerson(entry.path, ef.id, np.id, null, editMergeAll)
                                                    }
                                                    editingFace = null
                                                    onNotify(if (editMergeAll) "Merged ${ef.name} → ${np.name}" else "Updated face to ${np.name}")
                                                    refreshFilePeople()
                                                    reload(currentPath)
                                                } catch (e: Exception) { onNotify(e.message ?: "Update failed") }
                                            }
                                        }, label = { Text(np.name) })
                                    }
                                }
                            }
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                Checkbox(checked = editMergeAll, onCheckedChange = { editMergeAll = it })
                                Text("Update across all photos (merge cluster)", style = MaterialTheme.typography.bodySmall)
                            }
                        }
                    },
                    confirmButton = {
                        Button(enabled = editNameInput.isNotBlank(), onClick = {
                            val nm = editNameInput.trim()
                            scope.launch {
                                try {
                                    withContext(Dispatchers.IO) {
                                        api.reassignFilePerson(entry.path, ef.id, null, nm, editMergeAll)
                                    }
                                    editingFace = null
                                    onNotify("Saved as $nm")
                                    refreshFilePeople()
                                    reload(currentPath)
                                } catch (e: Exception) { onNotify(e.message ?: "Save failed") }
                            }
                        }) { Text("Save") }
                    },
                    dismissButton = { TextButton(onClick = { editingFace = null }) { Text("Cancel") } }
                )
            }
        }

        if (showPeopleManager) {
            var renameTarget by remember { mutableStateOf<PersonSummary?>(null) }
            var renameInput by remember { mutableStateOf("") }
            var mergeSource by remember { mutableStateOf<PersonSummary?>(null) }
            var aiLiveStatus by remember { mutableStateOf<AiStatus?>(null) }
            var showUnnamed by remember { mutableStateOf(true) }

            LaunchedEffect(showPeopleManager) {
                while (showPeopleManager) {
                    try {
                        val st = withContext(Dispatchers.IO) { api.getAiStatus() }
                        aiLiveStatus = st
                        val (ppl, _) = withContext(Dispatchers.IO) { api.getPeople(null) }
                        peopleList = ppl
                    } catch (_: Exception) {}
                    delay(2500)
                }
            }

            val visiblePeople = if (showUnnamed) peopleList else peopleList.filter { !it.unnamed }

            Dialog(
                onDismissRequest = { showPeopleManager = false },
                properties = DialogProperties(usePlatformDefaultWidth = false)
            ) {
                Surface(
                    modifier = Modifier.fillMaxWidth(0.96f).fillMaxHeight(0.88f),
                    shape = RoundedCornerShape(16.dp),
                    color = Color(0xFF0F172A)
                ) {
                    Column(modifier = Modifier.fillMaxSize().padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween
                        ) {
                            Text("People (Google Photos View)", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.Bold)
                            IconButton(onClick = { showPeopleManager = false }) {
                                Icon(Icons.Default.Close, contentDescription = "Close")
                            }
                        }
                        Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            Button(
                                enabled = aiLiveStatus?.scanning != true,
                                modifier = Modifier.weight(1f),
                                onClick = {
                                    scope.launch {
                                        try {
                                            val st = withContext(Dispatchers.IO) { api.startAiScan(false) }
                                            aiLiveStatus = st
                                            onNotify(
                                                if (st.scanTotal > 0) "Scanning ${st.scanTotal} media item(s)..."
                                                else "All cached media scanned (${st.taggedFilesCount} tagged)"
                                            )
                                        } catch (e: Exception) { onNotify(e.message ?: "Scan failed") }
                                    }
                                }
                            ) {
                                Text(if (aiLiveStatus?.scanning == true) "${aiLiveStatus?.scanDone}/${aiLiveStatus?.scanTotal}" else "Scan New", maxLines = 1)
                            }
                            OutlinedButton(
                                enabled = aiLiveStatus?.scanning != true,
                                modifier = Modifier.weight(1f),
                                onClick = {
                                    scope.launch {
                                        try {
                                            val st = withContext(Dispatchers.IO) { api.startAutoMergePeople() }
                                            aiLiveStatus = st
                                            onNotify("Smart-merging duplicate faces...")
                                        } catch (e: Exception) { onNotify(e.message ?: "Smart merge failed") }
                                    }
                                }
                            ) {
                                Icon(Icons.Default.AutoAwesome, contentDescription = null, modifier = Modifier.size(16.dp))
                                Spacer(Modifier.width(4.dp))
                                Text("Smart Merge", maxLines = 1)
                            }
                        }
                        aiLiveStatus?.let { st ->
                            Text(
                                when {
                                    st.scanning -> "Working (${st.scanDone}/${st.scanTotal}): ${st.scanCurrent.substringAfterLast('/')}"
                                    !st.hasKey -> "Gemini API key missing (Settings → Gemini AI)."
                                    !st.enabled -> "Gemini AI access is OFF (Settings → Gemini AI)."
                                    else -> "Model: ${st.model} • ${st.taggedFilesCount} media • ${st.personCount} face group(s)"
                                },
                                style = MaterialTheme.typography.bodySmall,
                                color = if (st.scanning) Color(0xFF38BDF8) else Color(0xFF94A3B8)
                            )
                            if (st.scanLastError.isNotBlank()) {
                                Text(st.scanLastError, style = MaterialTheme.typography.labelSmall, color = Color(0xFF93C5FD))
                            }
                        }
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically, modifier = Modifier.horizontalScroll(rememberScrollState())) {
                            FilterChip(selected = !showUnnamed, onClick = { showUnnamed = false }, label = { Text("Named (${peopleList.count { !it.unnamed }})") })
                            FilterChip(selected = showUnnamed, onClick = { showUnnamed = true }, label = { Text("All Faces (${peopleList.size})") })
                            FilterChip(
                                selected = false,
                                onClick = {
                                    val vids = entries.filter { !it.isDir && it.ext in SyncRule.VIDEO_EXTS }
                                    if (vids.isEmpty()) {
                                        onNotify("No videos in current folder. Open a folder with videos first.")
                                    } else {
                                        onNotify("Scanning ${vids.size} video(s) across 4 keyframes each...")
                                        scope.launch {
                                            var okCount = 0
                                            for (v in vids) {
                                                try {
                                                    withContext(Dispatchers.IO) {
                                                        val signed = api.signUrls(v.path)
                                                        val kfs = extractVideoKeyframes(signed.streamUrl, 4)
                                                        try {
                                                            if (kfs.isNotEmpty()) {
                                                                val det = api.scanVideoFrames(v.path, kfs.map { "image/jpeg" to it.second })
                                                                for (fp in det) {
                                                                    if (!fp.hasAvatar && fp.box != null && fp.frameIndex in kfs.indices) {
                                                                        val src = kfs[fp.frameIndex].first
                                                                        val cropped = cropFaceBitmap(src, fp.box)
                                                                        bitmapToThumbJpeg(cropped, 160)?.let { jpg ->
                                                                            try { api.uploadPersonAvatar(fp.id, jpg) } catch (_: Exception) {}
                                                                        }
                                                                        if (cropped !== src) cropped.recycle()
                                                                    }
                                                                }
                                                                okCount++
                                                            }
                                                        } finally {
                                                            kfs.forEach { try { it.first.recycle() } catch (_: Exception) {} }
                                                        }
                                                    }
                                                } catch (_: Exception) {}
                                            }
                                            reloadPeople()
                                            reload(currentPath)
                                            onNotify("Scanned $okCount/${vids.size} video(s) for faces!")
                                        }
                                    }
                                },
                                leadingIcon = { Icon(Icons.Default.Movie, contentDescription = null, modifier = Modifier.size(15.dp)) },
                                label = { Text("Scan Videos") }
                            )
                            if (mergeSource != null) {
                                FilterChip(selected = true, onClick = { mergeSource = null }, label = { Text("Cancel Merge") })
                            }
                        }
                        if (visiblePeople.isEmpty()) {
                            Box(modifier = Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.Center) {
                                Text("No faces shown. Tap Scan New or switch to All Faces.", style = MaterialTheme.typography.bodySmall, color = Color(0xFF94A3B8))
                            }
                        } else {
                            LazyVerticalGrid(
                                columns = GridCells.Fixed(2),
                                modifier = Modifier.weight(1f).fillMaxWidth(),
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                                verticalArrangement = Arrangement.spacedBy(8.dp)
                            ) {
                                gridItems(visiblePeople, key = { it.id }) { p ->
                                    val avKey = if (p.hasAvatar) "av:${p.id}:srv" else "av:${p.id}:${p.sampleBox?.joinToString(",") ?: "full"}"
                                    Card(
                                        colors = CardDefaults.cardColors(containerColor = Color(0xFF1E293B)),
                                        modifier = Modifier.fillMaxWidth().clickable {
                                            if (mergeSource != null && mergeSource!!.id != p.id) {
                                                val src = mergeSource!!
                                                mergeSource = null
                                                scope.launch {
                                                    try {
                                                        withContext(Dispatchers.IO) { api.mergePeople(src.id, p.id) }
                                                        onNotify("Merged ${src.name} → ${p.name}")
                                                        reloadPeople()
                                                    } catch (e: Exception) { onNotify(e.message ?: "Merge failed") }
                                                }
                                            } else {
                                                showPeopleManager = false
                                                filterByPerson(p.id)
                                            }
                                        }
                                    ) {
                                        Column(
                                            modifier = Modifier.fillMaxWidth().padding(10.dp),
                                            horizontalAlignment = Alignment.CenterHorizontally,
                                            verticalArrangement = Arrangement.spacedBy(4.dp)
                                        ) {
                                            RemoteThumbOrIcon(
                                                api = api,
                                                cacheKey = avKey,
                                                thumbUrl = p.avatarUrl,
                                                fallbackIcon = Icons.Default.Face,
                                                fallbackTint = Color(0xFF38BDF8),
                                                modifier = Modifier.size(72.dp).clip(CircleShape).background(Color(0xFF0B1120)),
                                                iconSize = 36.dp,
                                                cropBox = p.sampleBox,
                                                uploadAvatarPersonId = p.id,
                                                hasServerAvatar = p.hasAvatar
                                            )
                                            Text(
                                                if (p.unnamed) "Add name (${p.name})" else p.name,
                                                fontWeight = FontWeight.SemiBold,
                                                color = if (p.unnamed) Color(0xFF38BDF8) else Color.White,
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis,
                                                style = MaterialTheme.typography.bodySmall
                                            )
                                            Text("${p.count} item(s)", style = MaterialTheme.typography.labelSmall, color = Color(0xFF94A3B8))
                                            Row(horizontalArrangement = Arrangement.SpaceEvenly, modifier = Modifier.fillMaxWidth()) {
                                                IconButton(
                                                    onClick = { renameTarget = p; renameInput = if (p.unnamed) "" else p.name },
                                                    modifier = Modifier.size(30.dp)
                                                ) { Icon(Icons.Default.Edit, contentDescription = "Name", modifier = Modifier.size(16.dp)) }
                                                IconButton(
                                                    onClick = {
                                                        if (mergeSource == null) {
                                                            mergeSource = p
                                                            onNotify("Now tap target face to merge ${p.name} into it")
                                                        } else if (mergeSource!!.id != p.id) {
                                                            val src = mergeSource!!
                                                            mergeSource = null
                                                            scope.launch {
                                                                try {
                                                                    withContext(Dispatchers.IO) { api.mergePeople(src.id, p.id) }
                                                                    onNotify("Merged ${src.name} → ${p.name}")
                                                                    reloadPeople()
                                                                } catch (e: Exception) { onNotify(e.message ?: "Merge failed") }
                                                            }
                                                        }
                                                    },
                                                    modifier = Modifier.size(30.dp)
                                                ) { Icon(Icons.Default.PersonAdd, contentDescription = "Merge", modifier = Modifier.size(16.dp)) }
                                                IconButton(
                                                    onClick = {
                                                        showPeopleManager = false
                                                        scope.launch {
                                                            try {
                                                                val (_, files) = withContext(Dispatchers.IO) { api.getPeople(p.id) }
                                                                if (files.isEmpty()) onNotify("No media for ${p.name}")
                                                                else clipTargetEntries = files
                                                            } catch (e: Exception) { onNotify(e.message ?: "Could not load media") }
                                                        }
                                                    },
                                                    modifier = Modifier.size(30.dp)
                                                ) { Icon(Icons.Default.Movie, contentDescription = "Clip", modifier = Modifier.size(16.dp)) }
                                                IconButton(
                                                    onClick = {
                                                        scope.launch {
                                                            try {
                                                                withContext(Dispatchers.IO) { api.deletePerson(p.id) }
                                                                onNotify("Removed face group ${p.name}")
                                                                reloadPeople()
                                                            } catch (e: Exception) { onNotify(e.message ?: "Remove failed") }
                                                        }
                                                    },
                                                    modifier = Modifier.size(30.dp)
                                                ) { Icon(Icons.Default.Delete, contentDescription = "Remove", modifier = Modifier.size(16.dp), tint = Color(0xFFFCA5A5)) }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            renameTarget?.let { rt ->
                val namedChoices = peopleList.filter { !it.unnamed && it.id != rt.id }
                AlertDialog(
                    onDismissRequest = { renameTarget = null },
                    title = { Text("Name ${rt.name}") },
                    text = {
                        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            OutlinedTextField(
                                value = renameInput,
                                onValueChange = { renameInput = it },
                                label = { Text("New name (e.g. Mom, Dad, Kenil)") },
                                singleLine = true,
                                modifier = Modifier.fillMaxWidth()
                            )
                            if (namedChoices.isNotEmpty()) {
                                Text("Or merge into existing person:", style = MaterialTheme.typography.bodySmall, color = Color(0xFF94A3B8))
                                Row(modifier = Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                    namedChoices.forEach { np ->
                                        FilterChip(selected = false, onClick = {
                                            scope.launch {
                                                try {
                                                    withContext(Dispatchers.IO) { api.mergePeople(rt.id, np.id) }
                                                    renameTarget = null
                                                    reloadPeople()
                                                    onNotify("Merged ${rt.name} → ${np.name}")
                                                } catch (e: Exception) { onNotify(e.message ?: "Merge failed") }
                                            }
                                        }, label = { Text(np.name) })
                                    }
                                }
                            }
                        }
                    },
                    confirmButton = {
                        Button(enabled = renameInput.isNotBlank(), onClick = {
                            val nm = renameInput.trim()
                            scope.launch {
                                try {
                                    withContext(Dispatchers.IO) { api.renamePerson(rt.id, nm) }
                                    renameTarget = null
                                    reloadPeople()
                                    onNotify("Named $nm")
                                } catch (e: Exception) { onNotify(e.message ?: "Rename failed") }
                            }
                        }) { Text("Save") }
                    },
                    dismissButton = { TextButton(onClick = { renameTarget = null }) { Text("Cancel") } }
                )
            }
        }

        renameTargetEntry?.let { entry ->
            AlertDialog(
                onDismissRequest = { renameTargetEntry = null },
                title = { Text("Rename ${if (entry.isDir) "Folder" else "File"}") },
                text = {
                    OutlinedTextField(
                        value = renameEntryInput,
                        onValueChange = { renameEntryInput = it },
                        label = { Text("New name") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth()
                    )
                },
                confirmButton = {
                    Button(onClick = {
                        val clean = renameEntryInput.replace("/", "").replace("\\", "").trim()
                        if (clean.isNotBlank() && clean != entry.name) {
                            val parent = entry.path.substringBeforeLast('/').ifBlank { "/" }
                            val dest = if (parent == "/") "/$clean" else "$parent/$clean"
                            scope.launch {
                                try {
                                    withContext(Dispatchers.IO) { api.move(entry.path, dest) }
                                    renameTargetEntry = null
                                    onNotify("Renamed to $clean")
                                    reload(currentPath)
                                } catch (e: Exception) { onNotify(e.message ?: "Rename failed") }
                            }
                        } else {
                            renameTargetEntry = null
                        }
                    }) { Text("Rename") }
                },
                dismissButton = { TextButton(onClick = { renameTargetEntry = null }) { Text("Cancel") } }
            )
        }

        if (moveTargets.isNotEmpty()) {
            var foldersList by remember(moveTargets) { mutableStateOf(listOf("/")) }
            var selectedDestFolder by remember(moveTargets) { mutableStateOf(currentPath) }
            var inlineNewFolder by remember(moveTargets) { mutableStateOf("") }
            var moveBusy by remember(moveTargets) { mutableStateOf(false) }

            LaunchedEffect(moveTargets) {
                try {
                    val loaded = withContext(Dispatchers.IO) { api.listFolders() }
                    foldersList = loaded
                    if (selectedDestFolder !in loaded) selectedDestFolder = "/"
                } catch (_: Exception) {}
            }

            AlertDialog(
                onDismissRequest = { if (!moveBusy) moveTargets = emptyList() },
                title = {
                    Text(
                        if (moveTargets.size == 1) "Move \"${moveTargets.first().name}\""
                        else "Move ${moveTargets.size} Selected Items"
                    )
                },
                text = {
                    Column(
                        modifier = Modifier.fillMaxWidth().height(340.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        Text("Pick destination folder:", style = MaterialTheme.typography.bodySmall, color = Color(0xFF94A3B8))
                        LazyColumn(
                            modifier = Modifier.weight(1f).fillMaxWidth(),
                            verticalArrangement = Arrangement.spacedBy(4.dp)
                        ) {
                            items(foldersList) { folderPath ->
                                val isSel = folderPath == selectedDestFolder
                                val selfMoveBlocked = moveTargets.any { it.isDir && (folderPath == it.path || folderPath.startsWith(it.path + "/")) }
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .clip(RoundedCornerShape(8.dp))
                                        .background(if (isSel) Color(0xFF1E3A5F) else Color(0xFF1E293B))
                                        .clickable(enabled = !moveBusy && !selfMoveBlocked) { selectedDestFolder = folderPath }
                                        .padding(horizontal = 10.dp, vertical = 9.dp),
                                    verticalAlignment = Alignment.CenterVertically
                                ) {
                                    Icon(
                                        if (folderPath == "/Encrypted") Icons.Default.Lock else Icons.Default.Folder,
                                        contentDescription = null,
                                        tint = if (isSel) Color(0xFF38BDF8) else Color(0xFF94A3B8),
                                        modifier = Modifier.size(18.dp)
                                    )
                                    Spacer(Modifier.width(8.dp))
                                    Text(
                                        text = if (folderPath == "/") "Root (/)" else folderPath,
                                        color = if (selfMoveBlocked) Color(0xFF64748B) else Color.White,
                                        fontWeight = if (isSel) FontWeight.Bold else FontWeight.Normal,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                        modifier = Modifier.weight(1f)
                                    )
                                }
                            }
                        }
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                            modifier = Modifier.fillMaxWidth()
                        ) {
                            OutlinedTextField(
                                value = inlineNewFolder,
                                onValueChange = { inlineNewFolder = it },
                                label = { Text("New folder in ${if (selectedDestFolder == "/") "Root" else selectedDestFolder.substringAfterLast('/')}") },
                                singleLine = true,
                                enabled = !moveBusy,
                                modifier = Modifier.weight(1f)
                            )
                            OutlinedButton(
                                enabled = !moveBusy && inlineNewFolder.isNotBlank(),
                                onClick = {
                                    val clean = inlineNewFolder.replace("/", "").replace("\\", "").trim()
                                    if (clean.isBlank()) return@OutlinedButton
                                    val newPath = if (selectedDestFolder == "/") "/$clean" else "$selectedDestFolder/$clean"
                                    moveBusy = true
                                    scope.launch {
                                        try {
                                            val updatedFolders = withContext(Dispatchers.IO) {
                                                api.mkdir(newPath)
                                                api.listFolders()
                                            }
                                            foldersList = updatedFolders
                                            selectedDestFolder = newPath
                                            inlineNewFolder = ""
                                            onNotify("Created $newPath")
                                        } catch (e: Exception) {
                                            onNotify(e.message ?: "Could not create folder")
                                        } finally {
                                            moveBusy = false
                                        }
                                    }
                                }
                            ) { Text("+ Add") }
                        }
                    }
                },
                confirmButton = {
                    Button(
                        enabled = !moveBusy,
                        onClick = {
                            moveBusy = true
                            val itemsToMove = moveTargets
                            val destFolder = selectedDestFolder
                            scope.launch {
                                try {
                                    var moved = 0
                                    withContext(Dispatchers.IO) {
                                        for (item in itemsToMove) {
                                            val dest = if (destFolder == "/") "/${item.name}" else "$destFolder/${item.name}"
                                            if (dest != item.path) {
                                                api.move(item.path, dest)
                                                moved++
                                            }
                                        }
                                    }
                                    moveTargets = emptyList()
                                    selectMode = false
                                    selectedPaths = emptySet()
                                    onNotify(if (moved > 0) "Moved $moved item(s) to $destFolder" else "Already in $destFolder")
                                    reload(currentPath)
                                } catch (e: Exception) {
                                    onNotify(e.message ?: "Move failed")
                                } finally {
                                    moveBusy = false
                                }
                            }
                        }
                    ) { Text(if (moveBusy) "Moving..." else "Move Here") }
                },
                dismissButton = {
                    TextButton(enabled = !moveBusy, onClick = { moveTargets = emptyList() }) { Text("Cancel") }
                }
            )
        }

        shareEntry?.let { entry ->
            var allowDownload by remember { mutableStateOf(false) }
            var expiryHrs by remember { mutableIntStateOf(0) }
            var protectWithPass by remember { mutableStateOf(false) }
            var sharePass by remember { mutableStateOf("") }
            var showSharePass by remember { mutableStateOf(false) }
            var createdUrl by remember { mutableStateOf<String?>(null) }

            AlertDialog(
                onDismissRequest = { shareEntry = null },
                title = { Text("Share ${entry.name}") },
                text = {
                    Column(modifier = Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text("Permission:", fontWeight = FontWeight.SemiBold)
                        Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            FilterChip(selected = !allowDownload, onClick = { allowDownload = false }, label = { Text("View Only") })
                            FilterChip(selected = allowDownload, onClick = { allowDownload = true }, label = { Text("View + Download") })
                        }
                        Text("Expires:", fontWeight = FontWeight.SemiBold)
                        Row(modifier = Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            listOf(0 to "Never", 24 to "24h", 168 to "7d", 720 to "30d").forEach { (h, lbl) ->
                                FilterChip(selected = expiryHrs == h, onClick = { expiryHrs = h }, label = { Text(lbl) })
                            }
                        }
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween
                        ) {
                            Text("🔒 Password-Protect This Link", fontWeight = FontWeight.SemiBold)
                            Switch(checked = protectWithPass, onCheckedChange = {
                                protectWithPass = it
                                if (it && sharePass.isBlank()) sharePass = randomSharePassword(10)
                            })
                        }
                        if (protectWithPass) {
                            Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                                OutlinedTextField(
                                    value = sharePass,
                                    onValueChange = { sharePass = it },
                                    label = { Text("Link password") },
                                    visualTransformation = if (showSharePass) VisualTransformation.None else PasswordVisualTransformation(),
                                    trailingIcon = {
                                        IconButton(onClick = { showSharePass = !showSharePass }) {
                                            Icon(
                                                if (showSharePass) Icons.Default.VisibilityOff else Icons.Default.Visibility,
                                                contentDescription = "Toggle visibility"
                                            )
                                        }
                                    },
                                    modifier = Modifier.weight(1f),
                                    singleLine = true
                                )
                                OutlinedButton(onClick = { sharePass = randomSharePassword(10); showSharePass = true }) {
                                    Text("Random")
                                }
                            }
                        }
                        createdUrl?.let { urlOut ->
                            Text(urlOut, color = Color(0xFF38BDF8), style = MaterialTheme.typography.bodySmall)
                            Row(modifier = Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                OutlinedButton(onClick = {
                                    clipboard.setText(AnnotatedString(urlOut))
                                    onNotify("Link copied")
                                }) {
                                    Icon(Icons.Default.ContentCopy, contentDescription = null)
                                    Spacer(Modifier.width(4.dp))
                                    Text("Copy Link")
                                }
                                if (protectWithPass && sharePass.isNotBlank()) {
                                    OutlinedButton(onClick = {
                                        clipboard.setText(AnnotatedString("Link: $urlOut\nPassword: $sharePass"))
                                        onNotify("Link & password copied!")
                                    }) { Text("Copy + Pass") }
                                }
                                OutlinedButton(onClick = {
                                    val send = Intent(Intent.ACTION_SEND).apply {
                                        type = "text/plain"
                                        putExtra(Intent.EXTRA_TEXT, if (protectWithPass && sharePass.isNotBlank()) "$urlOut\nPassword: $sharePass" else urlOut)
                                    }
                                    context.startActivity(Intent.createChooser(send, "Share Link"))
                                }) { Text("Share...") }
                            }
                        }
                    }
                },
                confirmButton = {
                    Button(onClick = {
                        val finalPass = if (protectWithPass) sharePass.trim() else ""
                        if (protectWithPass && finalPass.isEmpty()) {
                            onNotify("Enter a password or tap Random")
                            return@Button
                        }
                        scope.launch {
                            try {
                                val res = withContext(Dispatchers.IO) {
                                    api.createShare(entry.path, allowDownload, expiryHrs, finalPass)
                                }
                                createdUrl = res.shareUrl
                                clipboard.setText(AnnotatedString(res.shareUrl))
                                onNotify(if (finalPass.isNotEmpty()) "Password-protected link created!" else "Public link created & copied!")
                            } catch (e: Exception) { onNotify(e.message ?: "Share failed") }
                        }
                    }) { Text("Create Link") }
                },
                dismissButton = { TextButton(onClick = { shareEntry = null }) { Text("Done") } }
            )
        }

        if (showSharesManager) {
            AlertDialog(
                onDismissRequest = { showSharesManager = false },
                title = { Text("Active Public Share Links") },
                text = {
                    Column(
                        modifier = Modifier.verticalScroll(rememberScrollState()),
                        verticalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        if (activeShares.isEmpty()) {
                            Text("No public share links yet.", color = Color(0xFF94A3B8))
                        } else {
                            activeShares.forEach { s ->
                                Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth()) {
                                    Column(modifier = Modifier.weight(1f)) {
                                        Text(s.label, fontWeight = FontWeight.SemiBold)
                                        Text(
                                            (if (s.allowDownload) "View + Download" else "View Only") +
                                                if (s.hasPassword) " • 🔒 Password Protected" else "",
                                            style = MaterialTheme.typography.bodySmall,
                                            color = Color(0xFF94A3B8)
                                        )
                                    }
                                    IconButton(onClick = {
                                        clipboard.setText(AnnotatedString(s.shareUrl))
                                        onNotify("Link copied")
                                    }) { Icon(Icons.Default.ContentCopy, contentDescription = "Copy") }
                                    IconButton(onClick = {
                                        scope.launch {
                                            withContext(Dispatchers.IO) { api.revokeShare(s.token) }
                                            activeShares = activeShares.filterNot { it.token == s.token }
                                            onNotify("Revoked share")
                                        }
                                    }) { Icon(Icons.Default.Delete, contentDescription = "Revoke", tint = Color(0xFFFCA5A5)) }
                                }
                            }
                        }
                    }
                },
                confirmButton = { TextButton(onClick = { showSharesManager = false }) { Text("Close") } }
            )
        }

        askAiEntry?.let { entry ->
            var question by remember(entry.path) { mutableStateOf("") }
            var answer by remember(entry.path) { mutableStateOf("") }
            var askBusy by remember(entry.path) { mutableStateOf(false) }
            AlertDialog(
                onDismissRequest = { if (!askBusy) askAiEntry = null },
                title = { Text("✨ Ask Gemini: ${entry.name}") },
                text = {
                    Column(modifier = Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        OutlinedTextField(
                            value = question,
                            onValueChange = { question = it },
                            label = { Text("Ask anything (blank = summarize & key details)") },
                            modifier = Modifier.fillMaxWidth(),
                            enabled = !askBusy
                        )
                        if (answer.isNotBlank()) {
                            Text(answer, style = MaterialTheme.typography.bodySmall, color = Color(0xFFE2E8F0))
                        }
                    }
                },
                confirmButton = {
                    Button(enabled = !askBusy, onClick = {
                        askBusy = true
                        answer = "Thinking with Gemini..."
                        scope.launch {
                            try {
                                val res = withContext(Dispatchers.IO) { api.askFileAi(entry.path, question) }
                                answer = res
                            } catch (e: Exception) {
                                answer = e.message ?: "Gemini request failed"
                            } finally {
                                askBusy = false
                            }
                        }
                    }) { Text(if (askBusy) "Asking..." else "Ask Gemini") }
                },
                dismissButton = {
                    TextButton(enabled = !askBusy, onClick = { askAiEntry = null }) { Text("Close") }
                }
            )
        }

        if (clipTargetEntries.isNotEmpty()) {
            val defaultClipName = "Highlight_${SimpleDateFormat("yyyyMMdd_HHmm", Locale.US).format(Date())}"
            var clipTitle by remember(clipTargetEntries) { mutableStateOf(defaultClipName) }
            var renderTarget by remember { mutableStateOf("phone") } // phone, colab, kaggle
            var secPerPhoto by remember { mutableFloatStateOf(3f) }
            var secPerVideo by remember { mutableFloatStateOf(5f) }
            var musicMode by remember { mutableStateOf("none") } // none, local_file, drive_file, gemini_lyria, colab_acestep
            var pickedAudioUri by remember { mutableStateOf<Uri?>(null) }
            var pickedAudioLabel by remember { mutableStateOf("") }
            var driveAudioPath by remember { mutableStateOf("") }
            var musicMood by remember { mutableStateOf("") }
            var lyricsMode by remember { mutableStateOf("none") } // none, custom, gemini
            var lyricsText by remember { mutableStateOf("") }
            var burnLyrics by remember { mutableStateOf(true) }
            var uploadClipDrive by remember { mutableStateOf(true) }
            var encryptClip by remember { mutableStateOf(false) }
            var saveClipPhone by remember { mutableStateOf(true) }
            var clipBusy by remember { mutableStateOf(false) }
            var clipStatus by remember { mutableStateOf("") }

            val audioPicker = rememberLauncherForActivityResult(ActivityResultContracts.GetContent()) { uri ->
                if (uri != null) {
                    pickedAudioUri = uri
                    pickedAudioLabel = queryFileMeta(context, uri).first
                }
            }
            val randomMoods = listOf(
                "Warm golden-hour lo-fi acoustic chill beats with soft piano & vinyl glow",
                "Dreamy sunlit indie folk guitar & nostalgic memories",
                "Uplifting cinematic strings with warm analog synth breeze",
                "Mellow Indian indie acoustic guitar & gentle bansuri lo-fi chill",
                "Soft sunset synthwave roadtrip with gentle warm pads",
                "Cozy rainy evening acoustic fingerstyle & warm chords"
            )

            LaunchedEffect(clipTargetEntries) {
                try { renderJobsList = withContext(Dispatchers.IO) { api.listRenderJobs() } } catch (_: Exception) {}
            }

            AlertDialog(
                onDismissRequest = { if (!clipBusy) clipTargetEntries = emptyList() },
                title = { Text("🎬 Highlight Video Clip & AI Music") },
                text = {
                    Column(modifier = Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text("Selected ${clipTargetEntries.size.coerceAtMost(16)} photo/video(s).", style = MaterialTheme.typography.bodySmall, color = Color(0xFF94A3B8))
                        Text("Where to Render:", style = MaterialTheme.typography.bodySmall, fontWeight = FontWeight.SemiBold)
                        Row(modifier = Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            listOf("phone" to "📱 This Phone", "colab" to "☁️ Colab GPU", "kaggle" to "☁️ Kaggle GPU").forEach { (k, lbl) ->
                                FilterChip(selected = renderTarget == k, onClick = { if (!clipBusy) renderTarget = k }, label = { Text(lbl) })
                            }
                        }
                        OutlinedTextField(value = clipTitle, onValueChange = { clipTitle = it }, label = { Text("Clip Title") }, singleLine = true, enabled = !clipBusy)
                        Text("Seconds per photo: ${secPerPhoto.toInt()}s • Max per video: ${secPerVideo.toInt()}s", style = MaterialTheme.typography.bodySmall)
                        Row(modifier = Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            listOf(2f, 3f, 4f).forEach { s ->
                                FilterChip(selected = secPerPhoto == s, onClick = { if (!clipBusy) secPerPhoto = s }, label = { Text("Img ${s.toInt()}s") })
                            }
                            listOf(5f, 8f).forEach { s ->
                                FilterChip(selected = secPerVideo == s, onClick = { if (!clipBusy) secPerVideo = s }, label = { Text("Vid ${s.toInt()}s") })
                            }
                        }

                        Text("Music / Soundtrack:", style = MaterialTheme.typography.bodySmall, fontWeight = FontWeight.SemiBold)
                        Row(modifier = Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            listOf(
                                "none" to "Silent",
                                "local_file" to "🎵 Phone Audio",
                                "drive_file" to "☁️ Drive Path",
                                "gemini_lyria" to "✨ Gemini Music",
                                "colab_acestep" to "🎸 Colab ACE-Step"
                            ).forEach { (k, lbl) ->
                                FilterChip(selected = musicMode == k, onClick = { if (!clipBusy) musicMode = k }, label = { Text(lbl) })
                            }
                        }

                        if (musicMode == "local_file") {
                            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                OutlinedButton(enabled = !clipBusy, onClick = { audioPicker.launch("audio/*") }) {
                                    Text(if (pickedAudioUri != null) "Change Audio" else "Pick MP3 / Audio File")
                                }
                                if (pickedAudioLabel.isNotBlank()) {
                                    Text(pickedAudioLabel, style = MaterialTheme.typography.bodySmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                }
                            }
                        } else if (musicMode == "drive_file") {
                            OutlinedTextField(value = driveAudioPath, onValueChange = { driveAudioPath = it }, label = { Text("Audio file path on Drive (e.g. /Music/song.mp3)") }, singleLine = true, enabled = !clipBusy)
                        } else if (musicMode == "gemini_lyria" || musicMode == "colab_acestep") {
                            OutlinedTextField(value = musicMood, onValueChange = { musicMood = it }, label = { Text("Music Style / Aesthetic Feel") }, singleLine = false, enabled = !clipBusy)
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                OutlinedButton(enabled = !clipBusy, onClick = { musicMood = randomMoods.random() }) { Text("🎲 Random Feel") }
                            }
                        }

                        if (musicMode != "none") {
                            Text("Lyrics & Captions:", style = MaterialTheme.typography.bodySmall, fontWeight = FontWeight.SemiBold)
                            Row(modifier = Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                listOf("none" to "No Lyrics", "custom" to "Custom Lyrics", "gemini" to "✨ Gemini Lyrics").forEach { (k, lbl) ->
                                    FilterChip(selected = lyricsMode == k, onClick = { if (!clipBusy) lyricsMode = k }, label = { Text(lbl) })
                                }
                            }
                            if (lyricsMode == "gemini") {
                                OutlinedButton(enabled = !clipBusy, onClick = {
                                    scope.launch {
                                        try {
                                            val dur = clipTargetEntries.size * 3.5
                                            val (mOut, lOut) = withContext(Dispatchers.IO) {
                                                api.generateLyrics(musicMood, musicMood.isBlank(), clipTitle, clipTargetEntries.joinToString { it.name }.take(120), dur)
                                            }
                                            if (musicMood.isBlank()) musicMood = mOut
                                            lyricsText = lOut
                                        } catch (e: Exception) { onNotify(e.message ?: "Lyrics generation failed") }
                                    }
                                }) { Text("✨ Generate Lyrics Preview") }
                            }
                            if (lyricsMode != "none") {
                                OutlinedTextField(value = lyricsText, onValueChange = { lyricsText = it }, label = { Text("Lyrics / Captions") }, enabled = !clipBusy)
                                Row(verticalAlignment = Alignment.CenterVertically) {
                                    Checkbox(checked = burnLyrics, onCheckedChange = { if (!clipBusy) burnLyrics = it })
                                    Text("Show lyrics captions on video", style = MaterialTheme.typography.bodySmall)
                                }
                            }
                        }

                        if (renderTarget == "phone") {
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                Checkbox(checked = uploadClipDrive, onCheckedChange = { if (!clipBusy) uploadClipDrive = it })
                                Text("Upload MP4 to TeleCloud (${if (currentPath == "/") "/Highlights" else currentPath})")
                            }
                            if (uploadClipDrive) {
                                Row(verticalAlignment = Alignment.CenterVertically) {
                                    Checkbox(checked = encryptClip, onCheckedChange = { if (!clipBusy) encryptClip = it })
                                    Text("Encrypt with Vault 🔒")
                                }
                            }
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                Checkbox(checked = saveClipPhone, onCheckedChange = { if (!clipBusy) saveClipPhone = it })
                                Text("Save copy to Phone Movies/TeleCloud_Clips")
                            }
                        } else {
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                Checkbox(checked = encryptClip, onCheckedChange = { if (!clipBusy) encryptClip = it })
                                Text("Encrypt final Cloud GPU clip 🔒")
                            }
                            Text("After queuing, open TeleCloud_Cloud_GPU_Renderer.ipynb in Colab/Kaggle and click Run All.", style = MaterialTheme.typography.labelSmall, color = Color(0xFF94A3B8))
                        }

                        if (renderJobsList.isNotEmpty()) {
                            Text("Recent Cloud GPU Queue:", style = MaterialTheme.typography.bodySmall, fontWeight = FontWeight.SemiBold)
                            renderJobsList.take(3).forEach { rj ->
                                Text("• ${rj.title} [${rj.status}] — ${rj.progressNote}", style = MaterialTheme.typography.labelSmall, color = Color(0xFF94A3B8))
                            }
                        }

                        if (clipStatus.isNotBlank()) {
                            Text(clipStatus, color = Color(0xFF38BDF8), style = MaterialTheme.typography.bodySmall)
                        }
                    }
                },
                confirmButton = {
                    Button(
                        enabled = !clipBusy && (renderTarget != "phone" || uploadClipDrive || saveClipPhone),
                        onClick = {
                            if (encryptClip && serverStatus?.vaultUnlocked != true) {
                                onNotify("Unlock Vault in Vault & 2FA tab first")
                                return@Button
                            }
                            val items = clipTargetEntries
                            clipBusy = true
                            clipStatus = "Starting..."
                            scope.launch {
                                try {
                                    if (renderTarget != "phone") {
                                        var resolvedMusicMode = musicMode
                                        var musicRemotePath = driveAudioPath
                                        if (musicMode == "local_file") {
                                            val uri = pickedAudioUri ?: throw IllegalStateException("Pick a music file on your phone first")
                                            val (aName, aSize, aMime) = queryFileMeta(context, uri)
                                            musicRemotePath = "/Highlights/BGM_${System.currentTimeMillis()}_${aName.replace(Regex("[^a-zA-Z0-9._-]"), "_")}"
                                            clipStatus = "Uploading selected music $aName for Cloud GPU..."
                                            withContext(Dispatchers.IO) {
                                                context.contentResolver.openInputStream(uri)?.use { inp ->
                                                    api.uploadChunked(musicRemotePath, aSize, System.currentTimeMillis(), aMime, inp, encrypt = encryptClip)
                                                } ?: throw IllegalStateException("Cannot open audio file")
                                            }
                                            resolvedMusicMode = "drive_file"
                                        }
                                        clipStatus = "Sending job to Cloud GPU queue..."
                                        val job = withContext(Dispatchers.IO) {
                                            api.createRenderJob(
                                                title = clipTitle,
                                                items = items.map { it.path },
                                                photoSeconds = secPerPhoto,
                                                videoMaxSeconds = secPerVideo,
                                                musicMode = resolvedMusicMode,
                                                musicPath = musicRemotePath,
                                                musicMood = musicMood,
                                                randomMood = musicMood.isBlank(),
                                                lyricsMode = lyricsMode,
                                                lyricsText = lyricsText,
                                                burnLyricsOverlay = burnLyrics,
                                                outputFolder = if (currentPath == "/") "/Highlights" else currentPath,
                                                encrypt = encryptClip,
                                                targetWorker = renderTarget
                                            )
                                        }
                                        clipBusy = false
                                        clipTargetEntries = emptyList()
                                        selectMode = false
                                        selectedPaths = emptySet()
                                        onNotify("Queued Cloud GPU job ${job.id}! Run Colab/Kaggle notebook to render.")
                                        return@launch
                                    }

                                    if (musicMode == "colab_acestep") {
                                        throw IllegalStateException("ACE-Step 1.5 requires Colab GPU or Kaggle GPU — select Colab/Kaggle above!")
                                    }

                                    var finalLyrics = lyricsText
                                    if (lyricsMode == "gemini" && finalLyrics.isBlank()) {
                                        clipStatus = "Asking Gemini for aesthetic lyrics..."
                                        val dur = items.size * 3.5
                                        val (mOut, lOut) = withContext(Dispatchers.IO) {
                                            api.generateLyrics(musicMood, musicMood.isBlank(), clipTitle, items.joinToString { it.name }.take(120), dur)
                                        }
                                        if (musicMood.isBlank()) musicMood = mOut
                                        finalLyrics = lOut
                                    }

                                    var remoteAudioStream: String? = null
                                    if (musicMode == "drive_file") {
                                        if (driveAudioPath.isBlank()) throw IllegalStateException("Enter Drive audio path first")
                                        remoteAudioStream = withContext(Dispatchers.IO) { api.signUrls(driveAudioPath).streamUrl }
                                    } else if (musicMode == "gemini_lyria") {
                                        clipStatus = "Generating AI music with Gemini Lyria 3.5..."
                                        remoteAudioStream = withContext(Dispatchers.IO) {
                                            api.generateAiMusic(musicMood, musicMood.isBlank(), finalLyrics, false)
                                        }
                                    }

                                    val cleanName = clipTitle.replace(Regex("[^a-zA-Z0-9_-]"), "_").ifBlank { "Highlight" } + ".mp4"
                                    val remoteDest = if (uploadClipDrive) {
                                        if (currentPath == "/") "/Highlights/$cleanName" else "$currentPath/$cleanName"
                                    } else null
                                    val parsedLyrics = finalLyrics.lines().map { it.trim() }.filter { it.isNotBlank() && !it.startsWith("[") }

                                    val msg = withContext(Dispatchers.IO) {
                                        HighlightClipMaker.buildAndSaveHighlightClip(
                                            context = context,
                                            api = api,
                                            entries = items,
                                            clipTitle = clipTitle,
                                            photoSeconds = secPerPhoto,
                                            videoMaxSeconds = secPerVideo,
                                            audioUri = if (musicMode == "local_file") pickedAudioUri else null,
                                            audioStreamUrl = remoteAudioStream,
                                            lyricLines = parsedLyrics,
                                            burnLyricsOverlay = burnLyrics,
                                            uploadToDrivePath = remoteDest,
                                            encryptUpload = encryptClip,
                                            saveToPhoneMovies = saveClipPhone,
                                            onProgress = { txt -> clipStatus = txt }
                                        )
                                    }
                                    clipBusy = false
                                    clipTargetEntries = emptyList()
                                    selectMode = false
                                    selectedPaths = emptySet()
                                    onNotify(msg)
                                    reload(currentPath)
                                } catch (e: Exception) {
                                    clipBusy = false
                                    clipStatus = e.message ?: "Clip creation failed"
                                    onNotify(clipStatus)
                                }
                            }
                        }
                    ) { Text(if (clipBusy) "Working..." else if (renderTarget == "phone") "Create Clip" else "Queue Cloud GPU") }
                },
                dismissButton = {
                    TextButton(enabled = !clipBusy, onClick = { clipTargetEntries = emptyList() }) { Text("Cancel") }
                }
            )
        }

        if (showTopTransferActivity) {
            TransferActivityDialog(onDismiss = { showTopTransferActivity = false })
        }

        viewerData?.let { (entry, signed) ->
            ZeroDownloadViewerDialog(
                entry = entry,
                signed = signed,
                onSaveToDevice = { triggerSave(entry) },
                onManagePeople = if (entry.ext in SyncRule.IMAGE_EXTS || entry.ext in SyncRule.VIDEO_EXTS) {
                    {
                        viewerData = null
                        tagPersonEntry = entry
                    }
                } else null,
                onShareFile = {
                    viewerData = null
                    shareEntry = entry
                },
                onDeleteFile = if (entry.path != "/Encrypted") {
                    {
                        viewerData = null
                        scope.launch {
                            try {
                                withContext(Dispatchers.IO) { api.delete(entry.path) }
                                onNotify("Deleted ${entry.name}")
                                reload(currentPath)
                            } catch (e: Exception) { onNotify(e.message ?: "Delete failed") }
                        }
                    }
                } else null,
                onDismiss = { viewerData = null }
            )
        }
    }
}

private fun iconForEntry(entry: DriveEntry) = when {
    entry.isDir && entry.path == "/Encrypted" -> Icons.Default.Lock
    entry.isDir -> Icons.Default.Folder
    entry.ext in SyncRule.VIDEO_EXTS -> Icons.Default.Movie
    entry.ext in SyncRule.IMAGE_EXTS -> Icons.Default.Image
    entry.ext in SyncRule.AUDIO_EXTS -> Icons.Default.MusicNote
    else -> Icons.Default.Description
}

@Composable
fun AutoSyncTab(
    prefs: AppPrefs,
    onNotify: (String) -> Unit
) {
    val context = LocalContext.current
    val scope = appAsyncScope
    val db = remember { SyncLedgerDb(context) }

    var rules by remember { mutableStateOf(prefs.getSyncRules()) }
    var wifiOnly by remember { mutableStateOf(prefs.wifiOnly) }
    var chargingOnly by remember { mutableStateOf(prefs.chargingOnly) }
    var allowMobileNow by remember { mutableStateOf(true) }

    var scheduleMode by remember { mutableStateOf(prefs.scheduleMode) }
    var intervalMin by remember { mutableIntStateOf(prefs.syncIntervalMinutes) }
    var schedHour by remember { mutableIntStateOf(prefs.scheduleHour) }
    var schedMin by remember { mutableIntStateOf(prefs.scheduleMinute) }
    var schedDays by remember {
        mutableStateOf(
            prefs.scheduleDaysCsv.split(',').mapNotNull { it.trim().toIntOrNull() }.toSet().ifEmpty { setOf(Calendar.SUNDAY) }
        )
    }
    var syncSummary by remember { mutableStateOf(prefs.lastSyncSummary) }

    var freeSpacePreview by remember { mutableStateOf<Pair<Int, Long>?>(null) }

    var showAddRule by remember { mutableStateOf(false) }
    var pickedTreeUri by remember { mutableStateOf("") }
    var pickedFolderName by remember { mutableStateOf("") }
    var targetRemote by remember { mutableStateOf("/PhoneBackup") }
    var incSubfolders by remember { mutableStateOf(true) }
    var encryptRule by remember { mutableStateOf(false) }
    var fAllTypes by remember { mutableStateOf(false) }
    var fImages by remember { mutableStateOf(true) }
    var fVideos by remember { mutableStateOf(true) }
    var fDocs by remember { mutableStateOf(true) }
    var fAudio by remember { mutableStateOf(false) }
    var fArchives by remember { mutableStateOf(false) }
    var customExts by remember { mutableStateOf("") }

    val folderPicker = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocumentTree()) { uri ->
        if (uri != null) {
            try {
                context.contentResolver.takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
            } catch (_: Exception) {
                try { context.contentResolver.takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION) } catch (_: Exception) {}
            }
            val doc = DocumentFile.fromTreeUri(context, uri)
            val label = doc?.name ?: "Folder"
            pickedTreeUri = uri.toString()
            pickedFolderName = label
            targetRemote = "/PhoneBackup/$label"
        }
    }

    fun applySchedule() {
        prefs.scheduleMode = scheduleMode
        prefs.syncIntervalMinutes = intervalMin
        prefs.scheduleHour = schedHour
        prefs.scheduleMinute = schedMin
        prefs.scheduleDaysCsv = schedDays.sorted().joinToString(",")
        SyncScheduler.scheduleConfigured(context)
    }

    fun saveRules(next: List<SyncRule>) {
        rules = next
        prefs.saveSyncRules(next)
        SyncScheduler.scheduleConfigured(context)
    }

    Column(
        modifier = Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(14.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)
    ) {
        LiveTransferBanner()

        Card(colors = CardDefaults.cardColors(containerColor = Color(0xFF111827))) {
            Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text("Automatic & Scheduled Backup", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.Bold)
                Text("Last run: $syncSummary", style = MaterialTheme.typography.bodySmall, color = Color(0xFF94A3B8))

                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween, modifier = Modifier.fillMaxWidth()) {
                    Text("Wi-Fi only")
                    Switch(checked = wifiOnly, onCheckedChange = { wifiOnly = it; prefs.wifiOnly = it; applySchedule() })
                }
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween, modifier = Modifier.fillMaxWidth()) {
                    Text("Only while charging")
                    Switch(checked = chargingOnly, onCheckedChange = { chargingOnly = it; prefs.chargingOnly = it; applySchedule() })
                }

                Text("Backup Schedule Mode", style = MaterialTheme.typography.labelMedium, color = Color(0xFF38BDF8))
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    listOf("interval" to "Periodic", "daily" to "Daily Time", "weekly" to "Specific Days").forEach { (m, lbl) ->
                        FilterChip(selected = scheduleMode == m, onClick = { scheduleMode = m; applySchedule() }, label = { Text(lbl) })
                    }
                }

                if (scheduleMode == "interval") {
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        listOf(15 to "15m", 60 to "1h", 360 to "6h").forEach { (m, label) ->
                            FilterChip(selected = intervalMin == m, onClick = { intervalMin = m; applySchedule() }, label = { Text(label) })
                        }
                    }
                } else {
                    Text("Scheduled Time (24h — e.g. 02:00 night):", style = MaterialTheme.typography.bodySmall, color = Color(0xFF94A3B8))
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp), modifier = Modifier.horizontalScroll(rememberScrollState())) {
                        listOf(0 to "00:00", 2 to "02:00", 4 to "04:00", 12 to "12:00", 22 to "22:00", 23 to "23:00").forEach { (h, lbl) ->
                            FilterChip(selected = schedHour == h && schedMin == 0, onClick = { schedHour = h; schedMin = 0; applySchedule() }, label = { Text(lbl) })
                        }
                    }
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                        OutlinedButton(onClick = { schedHour = (schedHour + 23) % 24; applySchedule() }) { Text("-1h") }
                        Text(String.format(Locale.US, "%02d:%02d", schedHour, schedMin), fontWeight = FontWeight.Bold)
                        OutlinedButton(onClick = { schedHour = (schedHour + 1) % 24; applySchedule() }) { Text("+1h") }
                        OutlinedButton(onClick = { schedMin = (schedMin + 15) % 60; applySchedule() }) { Text("+15m") }
                    }
                    if (scheduleMode == "weekly") {
                        val dayList = listOf(Calendar.SUNDAY to "Sun", Calendar.MONDAY to "Mon", Calendar.TUESDAY to "Tue", Calendar.WEDNESDAY to "Wed", Calendar.THURSDAY to "Thu", Calendar.FRIDAY to "Fri", Calendar.SATURDAY to "Sat")
                        Row(modifier = Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            dayList.forEach { (calDay, lbl) ->
                                FilterChip(
                                    selected = calDay in schedDays,
                                    onClick = {
                                        schedDays = if (calDay in schedDays && schedDays.size > 1) schedDays - calDay else schedDays + calDay
                                        applySchedule()
                                    },
                                    label = { Text(lbl) }
                                )
                            }
                        }
                    }
                    val nextDelayMs = SyncScheduler.computeNextDelayMs(scheduleMode, schedHour, schedMin, schedDays.joinToString(","))
                    val nextDate = SimpleDateFormat("EEE MMM d HH:mm", Locale.US).format(Date(System.currentTimeMillis() + nextDelayMs))
                    Text("Next run: $nextDate", style = MaterialTheme.typography.bodySmall, color = Color(0xFF4ADE80))
                }

                Row(verticalAlignment = Alignment.CenterVertically) {
                    Checkbox(checked = allowMobileNow, onCheckedChange = { allowMobileNow = it })
                    Text("Allow Mobile Data for Sync All Now", style = MaterialTheme.typography.bodySmall)
                }

                Row(horizontalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.fillMaxWidth()) {
                    Button(modifier = Modifier.weight(1f), onClick = {
                        SyncScheduler.runNow(context, allowMobileData = allowMobileNow)
                        onNotify("Sync started immediately!")
                        syncSummary = "Syncing in foreground..."
                    }) {
                        Icon(Icons.Default.Sync, contentDescription = null)
                        Spacer(Modifier.width(6.dp))
                        Text("Sync All Now")
                    }
                    OutlinedButton(onClick = { showAddRule = true }) { Text("+ Add Folder") }
                }

                if (rules.isNotEmpty()) {
                    OutlinedButton(modifier = Modifier.fillMaxWidth(), onClick = {
                        scope.launch {
                            try {
                                onNotify("Checking backed-up files...")
                                val (cnt, bytes) = withContext(Dispatchers.IO) { TransferManager.freeUpSyncedPhoneSpace(context, dryRun = true) }
                                if (cnt == 0) onNotify("No verified backed-up files eligible to free up")
                                else freeSpacePreview = cnt to bytes
                            } catch (e: Exception) {
                                if (e !is CancellationException) onNotify(e.message ?: "Check failed")
                            }
                        }
                    }) {
                        Icon(Icons.Default.DeleteSweep, contentDescription = null)
                        Spacer(Modifier.width(6.dp))
                        Text("Free Up Phone Space (Remove Backed-Up Local Copies)")
                    }
                }

                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R && !Environment.isExternalStorageManager()) {
                    TextButton(onClick = {
                        try {
                            context.startActivity(Intent(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION, Uri.parse("package:${context.packageName}")))
                        } catch (_: Exception) {}
                    }) { Text("Optional: Grant All Files Access for full folder reading") }
                }
            }
        }

        if (rules.isEmpty()) {
            Text("No folders configured yet. Tap '+ Add Folder' to pick DCIM/Camera or Documents.", color = Color(0xFF94A3B8))
        } else {
            rules.forEach { rule ->
                Card(colors = CardDefaults.cardColors(containerColor = Color(0xFF111827))) {
                    Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth().padding(14.dp)) {
                        Column(modifier = Modifier.weight(1f)) {
                            Text(rule.name + if (rule.encryptUploads) " 🔒" else "", fontWeight = FontWeight.Bold)
                            Text("→ ${rule.remoteFolder}", style = MaterialTheme.typography.bodySmall, color = Color(0xFF38BDF8))
                            Text("Types: ${rule.summaryTypes()}", style = MaterialTheme.typography.bodySmall, color = Color(0xFF94A3B8))
                            Text("Tracked: ${db.countForRule(rule.id)}", style = MaterialTheme.typography.bodySmall, color = Color(0xFF94A3B8))
                        }
                        Switch(checked = rule.enabled, onCheckedChange = { en ->
                            saveRules(rules.map { if (it.id == rule.id) it.copy(enabled = en) else it })
                        })
                        IconButton(onClick = {
                            db.clearRule(rule.id)
                            saveRules(rules.filterNot { it.id == rule.id })
                        }) { Icon(Icons.Default.Delete, contentDescription = "Remove", tint = Color(0xFFFCA5A5)) }
                    }
                }
            }
        }
    }

    freeSpacePreview?.let { (cnt, bytes) ->
        AlertDialog(
            onDismissRequest = { freeSpacePreview = null },
            title = { Text("Free Up Phone Space?") },
            text = { Text("Verified $cnt local files (${formatBytes(bytes)}) exist safely on TeleCloud Drive. Delete local phone copies now to free up storage?") },
            confirmButton = {
                Button(colors = ButtonDefaults.buttonColors(containerColor = Color(0xFFDC2626)), onClick = {
                    freeSpacePreview = null
                    scope.launch {
                        try {
                            val (deleted, freed) = withContext(Dispatchers.IO) { TransferManager.freeUpSyncedPhoneSpace(context, dryRun = false) }
                            onNotify("Freed ${formatBytes(freed)} ($deleted local files removed)")
                        } catch (e: Exception) {
                            if (e !is CancellationException) onNotify(e.message ?: "Free up space failed")
                        }
                    }
                }) { Text("Free Up Space") }
            },
            dismissButton = { TextButton(onClick = { freeSpacePreview = null }) { Text("Cancel") } }
        )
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
                    OutlinedTextField(value = targetRemote, onValueChange = { targetRemote = it }, label = { Text("2. Target Cloud Folder") }, singleLine = true)
                    Row(verticalAlignment = Alignment.CenterVertically) { Switch(checked = encryptRule, onCheckedChange = { encryptRule = it }); Spacer(Modifier.width(8.dp)); Text("🔒 Encrypt synced files with Vault") }
                    Text("3. Select File Formats:", fontWeight = FontWeight.SemiBold)
                    Row(verticalAlignment = Alignment.CenterVertically) { Switch(checked = fAllTypes, onCheckedChange = { fAllTypes = it }); Spacer(Modifier.width(8.dp)); Text("Sync All File Types") }
                    if (!fAllTypes) {
                        Row(verticalAlignment = Alignment.CenterVertically) { Checkbox(checked = fImages, onCheckedChange = { fImages = it }); Text("Images (jpg, png, heic)") }
                        Row(verticalAlignment = Alignment.CenterVertically) { Checkbox(checked = fVideos, onCheckedChange = { fVideos = it }); Text("Videos (mp4, mkv, mov)") }
                        Row(verticalAlignment = Alignment.CenterVertically) { Checkbox(checked = fDocs, onCheckedChange = { fDocs = it }); Text("Documents (pdf, docx, xlsx)") }
                        Row(verticalAlignment = Alignment.CenterVertically) { Checkbox(checked = fAudio, onCheckedChange = { fAudio = it }); Text("Audio (mp3, flac)") }
                        Row(verticalAlignment = Alignment.CenterVertically) { Checkbox(checked = fArchives, onCheckedChange = { fArchives = it }); Text("Archives (zip, 7z, apk)") }
                        OutlinedTextField(value = customExts, onValueChange = { customExts = it }, label = { Text("Custom exts (e.g. raw,psd)") }, singleLine = true)
                    }
                    Row(verticalAlignment = Alignment.CenterVertically) { Checkbox(checked = incSubfolders, onCheckedChange = { incSubfolders = it }); Text("Include subfolders") }
                }
            },
            confirmButton = {
                Button(onClick = {
                    if (pickedTreeUri.isBlank()) { onNotify("Pick a local folder first"); return@Button }
                    val cleanRemote = "/" + targetRemote.trim().trim('/')
                    saveRules(rules + SyncRule(
                        id = UUID.randomUUID().toString(),
                        name = pickedFolderName.ifBlank { "Folder" },
                        treeUri = pickedTreeUri,
                        remoteFolder = cleanRemote,
                        enabled = true,
                        includeSubfolders = incSubfolders,
                        syncAllTypes = fAllTypes,
                        syncImages = fImages,
                        syncVideos = fVideos,
                        syncDocs = fDocs,
                        syncAudio = fAudio,
                        syncArchives = fArchives,
                        customExtensions = customExts,
                        encryptUploads = encryptRule
                    ))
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
    onLockNow: () -> Unit,
    onLogout: () -> Unit
) {
    val context = LocalContext.current
    val clipboard = LocalClipboardManager.current
    val uiScope = rememberCoroutineScope()
    val scope = appAsyncScope

    var status by remember { mutableStateOf<ServerStatus?>(null) }
    var exportRoot by remember { mutableStateOf("/") }
    var maxPartBytes by remember { mutableLongStateOf(2147483648L) }
    var splitOversized by remember { mutableStateOf(true) }
    var expCategories by remember { mutableStateOf(setOf("all")) }
    var expCustomExts by remember { mutableStateOf("") }
    var plan by remember { mutableStateOf<ExportPlan?>(null) }

    var hasPin by remember { mutableStateOf(prefs.hasPin()) }
    var bioEnabled by remember { mutableStateOf(prefs.biometricEnabled) }
    var lockSec by remember { mutableIntStateOf(prefs.autoLockTimeoutSec) }
    var showPinDialog by remember { mutableStateOf(false) }
    var pinEntry by remember { mutableStateOf("") }

    var tempCacheBytes by remember { mutableLongStateOf(getTempCacheBytes(context)) }

    var familyUsers by remember { mutableStateOf<List<FamilyUser>>(emptyList()) }
    var inviteInfo by remember { mutableStateOf<InviteInfo?>(null) }
    var updateDialogRelease by remember { mutableStateOf<AppReleaseInfo?>(null) }
    var checkingUpdate by remember { mutableStateOf(false) }
    var newFamUser by remember { mutableStateOf("") }
    var newFamPass by remember { mutableStateOf("") }
    var newFamSharedTg by remember { mutableStateOf(true) }

    var tgApiId by remember { mutableStateOf("") }
    var tgApiHash by remember { mutableStateOf("") }
    var tgPhone by remember { mutableStateOf("") }
    var tgCode by remember { mutableStateOf("") }
    var tg2fa by remember { mutableStateOf("") }
    var showTgCode by remember { mutableStateOf(false) }
    var showTg2fa by remember { mutableStateOf(false) }

    var aiStatus by remember { mutableStateOf<AiStatus?>(null) }
    var aiEnabledInput by remember { mutableStateOf(true) }
    var aiKeyInput by remember { mutableStateOf("") }
    var aiModelInput by remember { mutableStateOf("gemini-4-helium") }
    var serverUrlInput by remember { mutableStateOf(prefs.serverUrl) }

    fun loadStatus() {
        uiScope.launch {
            try {
                val st = withContext(Dispatchers.IO) { api.getStatus() }
                status = st
                val ai = withContext(Dispatchers.IO) { try { api.getAiStatus() } catch (_: Exception) { null } }
                if (ai != null) {
                    aiStatus = ai
                    aiEnabledInput = ai.enabled
                    aiModelInput = ai.model
                }
                if (st.role == "admin") {
                    familyUsers = withContext(Dispatchers.IO) { api.listUsers() }
                    inviteInfo = withContext(Dispatchers.IO) { try { api.getInviteInfo() } catch (_: Exception) { null } }
                }
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                onNotify(e.message ?: "Could not load status")
            }
        }
    }

    LaunchedEffect(Unit) { loadStatus() }

    Column(
        modifier = Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(14.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)
    ) {
        LiveTransferBanner()

        // 0. App Auto-Updater Card
        Card(colors = CardDefaults.cardColors(containerColor = Color(0xFF111827))) {
            Row(
                modifier = Modifier.fillMaxWidth().padding(14.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween
            ) {
                Column(modifier = Modifier.weight(1f)) {
                    Text("App Updates", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.Bold)
                    Text("Installed: v${AppUpdater.installedVersionName(context)}", style = MaterialTheme.typography.bodySmall, color = Color(0xFF94A3B8))
                }
                Button(enabled = !checkingUpdate, onClick = {
                    checkingUpdate = true
                    scope.launch {
                        try {
                            val rel = withContext(Dispatchers.IO) { api.getLatestAppRelease() }
                            val curCode = AppUpdater.installedVersionCode(context)
                            if (rel.versionCode > curCode) {
                                updateDialogRelease = rel
                            } else {
                                onNotify("You're already on the latest version (v${AppUpdater.installedVersionName(context)})")
                            }
                        } catch (e: Exception) {
                            onNotify("Update check failed: ${e.message}")
                        } finally {
                            checkingUpdate = false
                        }
                    }
                }) {
                    Text(if (checkingUpdate) "Checking..." else "Check for Update")
                }
            }
        }

        // 1. Storage & Temp Cache Cleanup Card
        Card(colors = CardDefaults.cardColors(containerColor = Color(0xFF111827))) {
            Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Icon(Icons.Default.DeleteSweep, contentDescription = null, tint = Color(0xFF38BDF8))
                    Spacer(Modifier.width(8.dp))
                    Text("Device Temp Cache", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.Bold)
                }
                Text("Uploads stream directly without temp copies. Temporary PDF preview cache used: ${formatBytes(tempCacheBytes)}", style = MaterialTheme.typography.bodySmall, color = Color(0xFF94A3B8))
                Button(onClick = {
                    val freed = sweepTempPreviewCache(context)
                    tempCacheBytes = getTempCacheBytes(context)
                    onNotify("Cleared ${formatBytes(freed)} temp cache")
                }) { Text("Clear App Temp Cache") }
            }
        }

        // 1.5 Gemini AI People & Face Recognition Card
        Card(colors = CardDefaults.cardColors(containerColor = Color(0xFF111827))) {
            Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween, modifier = Modifier.fillMaxWidth()) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Icon(Icons.Default.AutoAwesome, contentDescription = null, tint = Color(0xFF38BDF8))
                        Spacer(Modifier.width(8.dp))
                        Text("Gemini AI Access & People", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.Bold)
                    }
                    Switch(checked = aiEnabledInput, onCheckedChange = { nextOn ->
                        aiEnabledInput = nextOn
                        scope.launch {
                            try {
                                val next = withContext(Dispatchers.IO) { api.setAiConfig(null, aiModelInput, nextOn) }
                                aiStatus = next
                                onNotify(if (nextOn) "Gemini AI enabled" else "Gemini AI turned OFF (key kept)")
                            } catch (e: Exception) { onNotify(e.message ?: "Failed") }
                        }
                    })
                }
                Text(
                    (if (aiEnabledInput) "🟢 ON" else "🔴 OFF") + " • " +
                        (if (aiStatus?.hasKey == true) "Key saved (${aiStatus?.keyMasked}) • ${aiStatus?.model} • ${aiStatus?.personCount} people"
                        else "Paste your Gemini API key for People grouping, Ask Gemini, AI Search, and AI Music/Lyrics."),
                    style = MaterialTheme.typography.bodySmall,
                    color = if (aiEnabledInput && aiStatus?.hasKey == true) Color(0xFF4ADE80) else Color(0xFF94A3B8)
                )
                OutlinedTextField(
                    value = aiKeyInput,
                    onValueChange = { aiKeyInput = it },
                    label = { Text("Gemini API Key (leave blank to keep saved)") },
                    visualTransformation = PasswordVisualTransformation(),
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth()
                )
                Row(modifier = Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    listOf("gemini-4-helium", "gemini-3.5-flash-lite", "gemini-4-hydrogen", "gemini-4-neon").forEach { m ->
                        FilterChip(selected = aiModelInput == m, onClick = { aiModelInput = m }, label = { Text(m) })
                    }
                }
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Button(onClick = {
                        scope.launch {
                            try {
                                val next = withContext(Dispatchers.IO) { api.setAiConfig(aiKeyInput.ifBlank { null }, aiModelInput, aiEnabledInput) }
                                aiStatus = next
                                aiKeyInput = ""
                                onNotify("Gemini AI config saved!")
                            } catch (e: Exception) { onNotify(e.message ?: "Failed") }
                        }
                    }) { Text("Save AI Config") }
                    OutlinedButton(onClick = {
                        scope.launch {
                            try {
                                val next = withContext(Dispatchers.IO) { api.startAiScan(false) }
                                aiStatus = next
                                onNotify("Started scanning ${next.scanTotal} media item(s)")
                            } catch (e: Exception) { onNotify(e.message ?: "Scan failed") }
                        }
                    }) { Text("Scan Now") }
                }
            }
        }

        // 2. Selective Bulk Evacuation Card
        Card(colors = CardDefaults.cardColors(containerColor = Color(0xFF111827))) {
            Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text("Bulk & Selective File-Type Evacuation", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.Bold)
                OutlinedTextField(value = exportRoot, onValueChange = { exportRoot = it }, label = { Text("Folder scope (/ for all)") }, singleLine = true)
                Text("File Types to Include:", style = MaterialTheme.typography.bodySmall, color = Color(0xFF94A3B8))
                Row(modifier = Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    listOf("all" to "All Data", "images" to "Images", "videos" to "Videos", "documents" to "Docs", "audio" to "Audio", "archives" to "Archives", "other" to "Other")
                        .forEach { (key, lbl) ->
                            FilterChip(
                                selected = key in expCategories,
                                onClick = {
                                    expCategories = if (key == "all") setOf("all")
                                    else {
                                        val next = (expCategories - "all")
                                        val toggled = if (key in next) next - key else next + key
                                        toggled.ifEmpty { setOf("all") }
                                    }
                                },
                                label = { Text(lbl) }
                            )
                        }
                }
                OutlinedTextField(value = expCustomExts, onValueChange = { expCustomExts = it }, label = { Text("Custom extensions (optional, e.g. psd,raw)") }, singleLine = true)
                Row(modifier = Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    listOf(524288000L to "500 MB", 1073741824L to "1 GB", 2147483648L to "2 GB", 5368709120L to "5 GB", 0L to "Single ZIP").forEach { (bytes, lbl) ->
                        FilterChip(selected = maxPartBytes == bytes, onClick = { maxPartBytes = bytes }, label = { Text(lbl) })
                    }
                }
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Checkbox(checked = splitOversized, onCheckedChange = { splitOversized = it })
                    Text("Split oversized files (.part001)")
                }
                Button(onClick = {
                    scope.launch {
                        try {
                            val policy = if (splitOversized) "split" else "separate"
                            plan = withContext(Dispatchers.IO) {
                                api.exportPlan(exportRoot, maxPartBytes, policy, expCategories.toList(), expCustomExts)
                            }
                        } catch (e: Exception) { onNotify(e.message ?: "Plan failed") }
                    }
                }) { Text("Calculate Download Parts") }

                plan?.let { p ->
                    Text("${p.totalFiles} files (${formatBytes(p.totalBytes)}) → ${p.partCount} part(s)", fontWeight = FontWeight.SemiBold)
                    p.parts.forEach { part ->
                        Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween) {
                            Text("Part ${part.partNumber}: ${part.fileCount} items (${formatBytes(part.totalBytes)})")
                            OutlinedButton(onClick = {
                                val fn = if (p.partCount <= 1) "TeleCloud_Backup.zip" else "TeleCloud_Part_${part.partNumber}_of_${p.partCount}.zip"
                                val url = api.exportDownloadUrl(p.rootPath, p.maxPartBytes, part.partNumber, p.oversizedPolicy, expCategories.toList(), expCustomExts)
                                TransferManager.enqueueDownload(context, url, fn, "TeleCloud_Backups", "application/zip", part.totalBytes)
                                onNotify("Downloading $fn to Downloads/TeleCloud_Backups")
                            }) { Text("Download") }
                        }
                    }
                }
            }
        }

        // 3. App Screen Lock Card
        Card(colors = CardDefaults.cardColors(containerColor = Color(0xFF111827))) {
            Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text("App Screen Lock (PIN & Biometrics)", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.Bold)
                Text(if (hasPin) "PIN Lock is ACTIVE" else "PIN Lock is Off", color = Color(0xFF94A3B8))
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Button(onClick = { pinEntry = ""; showPinDialog = true }) {
                        Text(if (hasPin) "Change PIN" else "Set 4-6 Digit PIN")
                    }
                    if (hasPin) {
                        OutlinedButton(onClick = onLockNow) { Text("Lock Now") }
                        OutlinedButton(onClick = {
                            prefs.clearPin(); hasPin = false; bioEnabled = false
                            onNotify("App Screen Lock disabled")
                        }) { Text("Disable") }
                    }
                }
                if (hasPin) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween, modifier = Modifier.fillMaxWidth()) {
                        Text("Unlock with Fingerprint / Biometric")
                        Switch(checked = bioEnabled, onCheckedChange = { bioEnabled = it; prefs.biometricEnabled = it })
                    }
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        listOf(0 to "Immediate", 30 to "30s", 60 to "1m", 300 to "5m").forEach { (sec, lbl) ->
                            FilterChip(selected = lockSec == sec, onClick = { lockSec = sec; prefs.autoLockTimeoutSec = sec }, label = { Text(lbl) })
                        }
                    }
                }
            }
        }

        // 4. Family Multi-User Management (Admin Only)
        if (status?.role == "admin") {
            Card(colors = CardDefaults.cardColors(containerColor = Color(0xFF111827))) {
                Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Icon(Icons.Default.PersonAdd, contentDescription = null, tint = Color(0xFF38BDF8))
                        Spacer(Modifier.width(8.dp))
                        Text("Family Multi-User Accounts", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.Bold)
                    }
                    Text("Create private accounts for family members. Or share the Invite Code below so they can tap 'Create Personal Account' and link their own Telegram vault.", style = MaterialTheme.typography.bodySmall, color = Color(0xFF94A3B8))
                    inviteInfo?.let { inv ->
                        Card(colors = CardDefaults.cardColors(containerColor = Color(0xFF0F2942))) {
                            Column(modifier = Modifier.fillMaxWidth().padding(10.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                                    Text("Family Invite Code: ${inv.code}", fontWeight = FontWeight.Bold, color = Color(0xFF38BDF8))
                                    Switch(checked = inv.enabled, onCheckedChange = { en ->
                                        scope.launch {
                                            try {
                                                inviteInfo = withContext(Dispatchers.IO) { api.updateInviteInfo(enabled = en) }
                                                onNotify(if (en) "Family signup enabled" else "Family signup paused")
                                            } catch (e: Exception) { onNotify(e.message ?: "Failed") }
                                        }
                                    })
                                }
                                Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                    OutlinedButton(onClick = {
                                        clipboard.setText(AnnotatedString(inv.code))
                                        onNotify("Invite code copied!")
                                    }) { Text("Copy Code") }
                                    OutlinedButton(onClick = {
                                        val txt = "Join my TeleCloud Drive!\nServer URL: ${prefs.serverUrl}\nInvite Code: ${inv.code}\nAPK Download: https://github.com/VCAMLOARD/telecloud-drive/releases/latest\n\nOpen app -> Create Personal Account -> link your own Telegram account for your private vault."
                                        context.startActivity(Intent.createChooser(Intent(Intent.ACTION_SEND).apply {
                                            type = "text/plain"
                                            putExtra(Intent.EXTRA_TEXT, txt)
                                        }, "Share Family Invite"))
                                    }) { Text("Share Invite") }
                                    TextButton(onClick = {
                                        scope.launch {
                                            try {
                                                inviteInfo = withContext(Dispatchers.IO) { api.updateInviteInfo(regenerate = true) }
                                                onNotify("Generated new invite code")
                                            } catch (e: Exception) { onNotify(e.message ?: "Failed") }
                                        }
                                    }) { Text("New Code") }
                                }
                            }
                        }
                    }
                    OutlinedTextField(value = newFamUser, onValueChange = { newFamUser = it }, label = { Text("Username (e.g. sister)") }, singleLine = true)
                    OutlinedTextField(value = newFamPass, onValueChange = { newFamPass = it }, label = { Text("Password (min 8 chars)") }, visualTransformation = PasswordVisualTransformation(), singleLine = true)
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween, modifier = Modifier.fillMaxWidth()) {
                        Text("Use Host's Linked Telegram", style = MaterialTheme.typography.bodySmall)
                        Switch(checked = newFamSharedTg, onCheckedChange = { newFamSharedTg = it })
                    }
                    Button(onClick = {
                        scope.launch {
                            try {
                                val mode = if (newFamSharedTg) "shared" else "own"
                                withContext(Dispatchers.IO) { api.createUser(newFamUser, newFamPass, mode) }
                                newFamUser = ""; newFamPass = ""
                                familyUsers = withContext(Dispatchers.IO) { api.listUsers() }
                                onNotify("Created family account ($mode Telegram)!")
                            } catch (e: Exception) { onNotify(e.message ?: "Failed") }
                        }
                    }) { Text("Create Family Account") }

                    familyUsers.forEach { u ->
                        Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween) {
                            Column(modifier = Modifier.weight(1f)) {
                                Text("${u.username} (${u.role})", fontWeight = FontWeight.SemiBold)
                                val modeTxt = if (u.username == "admin") "Host" else if (u.storageMode == "shared") "Shared TG" else "Own TG"
                                Text(
                                    "$modeTxt • " + (if (u.tgAuthorized) "Ready" else "Not Linked") + " • ${u.fileCount} files (${formatBytes(u.totalBytes)})",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = Color(0xFF94A3B8)
                                )
                            }
                            if (u.username != "admin") {
                                TextButton(onClick = {
                                    val nextMode = if (u.storageMode == "shared") "own" else "shared"
                                    scope.launch {
                                        try {
                                            withContext(Dispatchers.IO) { api.setUserStorageMode(u.username, nextMode) }
                                            familyUsers = withContext(Dispatchers.IO) { api.listUsers() }
                                            onNotify("${u.username} switched to $nextMode Telegram")
                                        } catch (e: Exception) { onNotify(e.message ?: "Failed") }
                                    }
                                }) { Text(if (u.storageMode == "shared") "Own TG" else "Shared TG") }
                                IconButton(onClick = {
                                    scope.launch {
                                        try {
                                            withContext(Dispatchers.IO) { api.deleteUser(u.username) }
                                            familyUsers = familyUsers.filterNot { it.username == u.username }
                                            onNotify("Deleted ${u.username}")
                                        } catch (e: Exception) { onNotify(e.message ?: "Delete failed") }
                                    }
                                }) { Icon(Icons.Default.Delete, contentDescription = "Delete", tint = Color(0xFFFCA5A5)) }
                            }
                        }
                    }
                }
            }
        }

        // 5. Personal Telegram Storage Account Card
        Card(colors = CardDefaults.cardColors(containerColor = Color(0xFF111827))) {
            Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text("Your Personal Telegram Storage", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.Bold)
                Text(
                    if (status?.tgAuthorized == true) "Connected: ${status?.tgName} (${status?.tgPhone}) • ${status?.channelTitle}"
                    else "Not linked yet. Get API ID & Hash from my.telegram.org (API development tools) to store files privately in your own Telegram.",
                    color = if (status?.tgAuthorized == true) Color(0xFF4ADE80) else Color(0xFFFBBF24)
                )
                if (status?.tgAuthorized == true && status?.role != "admin") {
                    OutlinedButton(onClick = {
                        scope.launch {
                            try {
                                withContext(Dispatchers.IO) { api.logoutTelegram() }
                                onNotify("Disconnected Telegram. You can link another number below.")
                                loadStatus()
                            } catch (e: Exception) { onNotify(e.message ?: "Logout failed") }
                        }
                    }) { Text("Disconnect / Change Telegram Number") }
                }
                if (status?.tgAuthorized != true) {
                    OutlinedTextField(value = tgApiId, onValueChange = { tgApiId = it }, label = { Text("API ID") }, singleLine = true)
                    OutlinedTextField(value = tgApiHash, onValueChange = { tgApiHash = it }, label = { Text("API Hash") }, singleLine = true)
                    Button(onClick = {
                        scope.launch {
                            try {
                                withContext(Dispatchers.IO) { api.saveTgKeys(tgApiId, tgApiHash) }
                                onNotify("API keys verified!"); loadStatus()
                            } catch (e: Exception) { onNotify(e.message ?: "Invalid keys") }
                        }
                    }) { Text("Save API Keys") }
                    OutlinedTextField(value = tgPhone, onValueChange = { tgPhone = it }, label = { Text("Phone (+country code)") }, singleLine = true)
                    Button(onClick = {
                        scope.launch {
                            try {
                                withContext(Dispatchers.IO) { api.sendTgCode(tgPhone) }
                                showTgCode = true; onNotify("Code sent!")
                            } catch (e: Exception) { onNotify(e.message ?: "Error") }
                        }
                    }) { Text("Send Phone Login Code") }
                    if (showTgCode) {
                        OutlinedTextField(value = tgCode, onValueChange = { tgCode = it }, label = { Text("Code") }, singleLine = true)
                        Button(onClick = {
                            scope.launch {
                                try {
                                    val need2fa = withContext(Dispatchers.IO) { api.verifyTgCode(tgCode) }
                                    if (need2fa) showTg2fa = true else { showTgCode = false; onNotify("Connected!"); loadStatus() }
                                } catch (e: Exception) { onNotify(e.message ?: "Error") }
                            }
                        }) { Text("Verify Code") }
                    }
                    if (showTg2fa) {
                        OutlinedTextField(value = tg2fa, onValueChange = { tg2fa = it }, label = { Text("2FA Password") }, visualTransformation = PasswordVisualTransformation(), singleLine = true)
                        Button(onClick = {
                            scope.launch {
                                try {
                                    withContext(Dispatchers.IO) { api.verifyTg2fa(tg2fa) }
                                    showTg2fa = false; onNotify("Connected!"); loadStatus()
                                } catch (e: Exception) { onNotify(e.message ?: "Error") }
                            }
                        }) { Text("Unlock 2FA") }
                    }
                }
            }
        }

        // 6. Server URL, Share Installer Links, WebDAV & Sign Out
        Card(colors = CardDefaults.cardColors(containerColor = Color(0xFF111827))) {
            Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text("Server URL, WebDAV & Account (${status?.username ?: prefs.username})", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.Bold)
                OutlinedTextField(
                    value = serverUrlInput,
                    onValueChange = { serverUrlInput = it },
                    label = { Text("Server HTTPS URL (switch without signing out)") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth()
                )
                Button(onClick = {
                    val clean = serverUrlInput.trim().trimEnd('/')
                    if (!clean.startsWith("http")) {
                        onNotify("Enter a valid https:// URL")
                        return@Button
                    }
                    scope.launch {
                        try {
                            val ver = withContext(Dispatchers.IO) { api.testHealthUrl(clean) }
                            prefs.serverUrl = clean
                            serverUrlInput = clean
                            onNotify("Switched server URL (v$ver)!")
                            loadStatus()
                        } catch (e: Exception) {
                            onNotify("Could not reach server: ${e.message}")
                        }
                    }
                }) { Text("Test & Save Server URL") }
                val dav = status?.webdavUrl ?: "${prefs.serverUrl}/webdav/"
                val apkLink = "${prefs.serverUrl}/downloads/TeleCloud.apk"
                val winLink = "${prefs.serverUrl}/downloads/TeleCloud-Windows11-VirtualDrive.zip"
                Text(dav, style = MaterialTheme.typography.bodySmall, color = Color(0xFF38BDF8))
                Row(modifier = Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedButton(onClick = { clipboard.setText(AnnotatedString(dav)); onNotify("WebDAV copied") }) { Text("Copy WebDAV") }
                    OutlinedButton(onClick = {
                        val send = Intent(Intent.ACTION_SEND).apply {
                            type = "text/plain"
                            putExtra(Intent.EXTRA_TEXT, "TeleCloud Drive\nServer: ${prefs.serverUrl}\nAndroid/TV APK: $apkLink\nWindows 11 Virtual Drive: $winLink")
                        }
                        context.startActivity(Intent.createChooser(send, "Share TeleCloud Apps & Server Link"))
                    }) { Text("Share App Links") }
                    OutlinedButton(onClick = { clipboard.setText(AnnotatedString(winLink)); onNotify("Windows 11 ZIP link copied") }) { Text("Copy PC ZIP Link") }
                    OutlinedButton(colors = ButtonDefaults.outlinedButtonColors(contentColor = Color(0xFFFCA5A5)), onClick = onLogout) { Text("Sign Out") }
                }
            }
        }
    }

    updateDialogRelease?.let { rel ->
        UpdateAvailableDialog(
            context = context,
            release = rel,
            onNotify = onNotify,
            onDismiss = { updateDialogRelease = null }
        )
    }

    if (showPinDialog) {
        AlertDialog(
            onDismissRequest = { showPinDialog = false },
            title = { Text("Set 4-6 Digit Screen Lock PIN") },
            text = {
                OutlinedTextField(
                    value = pinEntry,
                    onValueChange = { if (it.length <= 6 && it.all { c -> c.isDigit() }) pinEntry = it },
                    label = { Text("PIN (4-6 digits)") },
                    visualTransformation = PasswordVisualTransformation(),
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.NumberPassword),
                    singleLine = true
                )
            },
            confirmButton = {
                Button(enabled = pinEntry.length >= 4, onClick = {
                    prefs.setPin(pinEntry)
                    hasPin = true
                    showPinDialog = false
                    pinEntry = ""
                    onNotify("App Screen Lock PIN saved!")
                }) { Text("Save PIN") }
            },
            dismissButton = { TextButton(onClick = { showPinDialog = false }) { Text("Cancel") } }
        )
    }
}
