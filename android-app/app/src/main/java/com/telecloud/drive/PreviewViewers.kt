package com.telecloud.drive

import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.pdf.PdfRenderer
import android.net.Uri
import android.os.ParcelFileDescriptor
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.ArrowBack
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.Download
import androidx.compose.material.icons.filled.Face
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material.icons.filled.Share
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.TextButton
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.detectTransformGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.BaseDataSource
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DataSpec
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.ProgressiveMediaSource
import androidx.media3.ui.PlayerView
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.ConnectionPool
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import java.io.IOException
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.PriorityBlockingQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.io.File
import java.io.FileOutputStream
import java.io.RandomAccessFile

fun getTempCacheBytes(context: Context): Long {
    return try {
        context.cacheDir.walkBottomUp().filter { it.isFile && it.name.startsWith("preview_") }.sumOf { it.length() }
    } catch (_: Exception) {
        0L
    }
}

fun sweepTempPreviewCache(context: Context): Long {
    var freed = 0L
    try {
        context.cacheDir.listFiles()?.forEach { f ->
            if (f.isFile && f.name.startsWith("preview_")) {
                val sz = f.length()
                if (f.delete()) freed += sz
            }
        }
    } catch (_: Exception) {}
    return freed
}

@Composable
fun ZeroDownloadViewerDialog(
    entry: DriveEntry,
    signed: SignedUrls,
    onSaveToDevice: () -> Unit,
    onManagePeople: (() -> Unit)? = null,
    onShareFile: (() -> Unit)? = null,
    onDeleteFile: (() -> Unit)? = null,
    onDismiss: () -> Unit
) {
    val ext = entry.ext
    var showConfirmDelete by remember { mutableStateOf(false) }
    var showMoreMenu by remember { mutableStateOf(false) }
    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false)
    ) {
        Surface(
            modifier = Modifier.fillMaxSize(),
            color = Color.Black
        ) {
            Box(modifier = Modifier.fillMaxSize()) {
                when {
                    ext in SyncRule.VIDEO_EXTS || ext in SyncRule.AUDIO_EXTS ->
                        ExoStreamPlayer(signed.streamUrl)
                    ext in SyncRule.IMAGE_EXTS ->
                        StreamingImageView(signed.streamUrl)
                    ext == "pdf" ->
                        TempPdfViewer(signed.streamUrl)
                    else ->
                        DocumentWebPreview(signed.previewUrl)
                }

                // Minimal floating top bar so nearly 100% of screen is usable while watching
                Row(
                    modifier = Modifier
                        .align(Alignment.TopCenter)
                        .fillMaxWidth()
                        .padding(horizontal = 10.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        modifier = Modifier
                            .weight(1f, fill = false)
                            .padding(end = 8.dp)
                            .clip(RoundedCornerShape(20.dp))
                            .background(Color(0x990B1120))
                            .padding(end = 10.dp)
                    ) {
                        IconButton(onClick = onDismiss) {
                            Icon(Icons.Default.ArrowBack, contentDescription = "Close", tint = Color.White)
                        }
                        Text(
                            text = entry.name,
                            style = MaterialTheme.typography.bodyMedium,
                            color = Color.White,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis
                        )
                    }
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        if (onManagePeople != null) {
                            IconButton(
                                onClick = onManagePeople,
                                modifier = Modifier
                                    .clip(CircleShape)
                                    .background(Color(0x990B1120))
                            ) {
                                Icon(Icons.Default.Face, contentDescription = "People in Photo", tint = Color(0xFF38BDF8))
                            }
                        }
                        Box {
                            IconButton(
                                onClick = { showMoreMenu = true },
                                modifier = Modifier
                                    .clip(CircleShape)
                                    .background(Color(0x990B1120))
                            ) {
                                Icon(Icons.Default.MoreVert, contentDescription = "Options", tint = Color.White)
                            }
                            DropdownMenu(
                                expanded = showMoreMenu,
                                onDismissRequest = { showMoreMenu = false }
                            ) {
                                if (onManagePeople != null) {
                                    DropdownMenuItem(
                                        leadingIcon = { Icon(Icons.Default.Face, contentDescription = null) },
                                        text = { Text("People in Photo / Fix Names") },
                                        onClick = {
                                            showMoreMenu = false
                                            onManagePeople()
                                        }
                                    )
                                }
                                DropdownMenuItem(
                                leadingIcon = { Icon(Icons.Default.Download, contentDescription = null) },
                                text = { Text("Save to Device") },
                                onClick = {
                                    showMoreMenu = false
                                    onSaveToDevice()
                                }
                            )
                            if (onShareFile != null) {
                                DropdownMenuItem(
                                    leadingIcon = { Icon(Icons.Default.Share, contentDescription = null) },
                                    text = { Text("Share Public Link") },
                                    onClick = {
                                        showMoreMenu = false
                                        onShareFile()
                                    }
                                )
                            }
                            if (onDeleteFile != null) {
                                DropdownMenuItem(
                                    leadingIcon = { Icon(Icons.Default.Delete, contentDescription = null, tint = Color(0xFFFCA5A5)) },
                                    text = { Text("Delete Permanently", color = Color(0xFFFCA5A5)) },
                                    onClick = {
                                        showMoreMenu = false
                                        showConfirmDelete = true
                                    }
                                )
                            }
                                DropdownMenuItem(
                                    leadingIcon = { Icon(Icons.Default.Close, contentDescription = null) },
                                    text = { Text("Close Viewer") },
                                    onClick = {
                                        showMoreMenu = false
                                        onDismiss()
                                    }
                                )
                            }
                        }
                    }
                }
            }
        }
        if (showConfirmDelete && onDeleteFile != null) {
            AlertDialog(
                onDismissRequest = { showConfirmDelete = false },
                title = { Text("Delete File?") },
                text = { Text("Permanently delete \"${entry.name}\" from TeleCloud Drive and Telegram?") },
                confirmButton = {
                    Button(
                        colors = ButtonDefaults.buttonColors(containerColor = Color(0xFFDC2626)),
                        onClick = {
                            showConfirmDelete = false
                            onDeleteFile()
                        }
                    ) { Text("Delete") }
                },
                dismissButton = {
                    TextButton(onClick = { showConfirmDelete = false }) { Text("Cancel") }
                }
            )
        }
    }
}

private class ParallelBlockPool(
    private val streamUrl: String,
    cacheDir: File
) {
    companion object {
        const val BLOCK_SIZE = 1024L * 1024L // 1 MB per HTTP Range request
        const val PREFETCH_BLOCKS = 64       // Bank up to 64 MB ahead on temp disk during 5G surges
        const val MAX_RAM_BLOCKS = 12        // Keep active hot RAM cache tiny (~12 MB)
    }

    private class PrioritizedTask(
        val priority: Long,
        private val action: Runnable
    ) : Runnable, Comparable<PrioritizedTask> {
        override fun run() = action.run()
        override fun compareTo(other: PrioritizedTask): Int = priority.compareTo(other.priority)
    }

    private val client = OkHttpClient.Builder()
        .protocols(listOf(Protocol.HTTP_1_1))
        .connectionPool(ConnectionPool(16, 2, TimeUnit.MINUTES))
        .connectTimeout(25, TimeUnit.SECONDS)
        .readTimeout(60, TimeUnit.SECONDS)
        .followRedirects(true)
        .build()

    // Prioritized 6-lane pool: playback blocks always preempt background prefetch and reduce DC queue stalls
    private val executor = ThreadPoolExecutor(
        6, 6, 0L, TimeUnit.MILLISECONDS, PriorityBlockingQueue<Runnable>()
    )
    private val cache = ConcurrentHashMap<Long, CompletableFuture<ByteArray>>()
    private val diskBlocks = ConcurrentHashMap<Long, Int>()
    private val diskFile = File(cacheDir, "preview_stream_${System.currentTimeMillis()}.bin")
    private val diskLock = Any()
    private var raf: RandomAccessFile? = try { RandomAccessFile(diskFile, "rw") } catch (_: Exception) { null }
    private val released = AtomicBoolean(false)
    @Volatile
    var totalSize: Long = -1L

    fun getBlock(blockIdx: Long): ByteArray {
        val fut = ensureBlock(blockIdx, urgent = true)
        return try {
            fut.get()
        } catch (e: Exception) {
            cache.remove(blockIdx, fut)
            val cause = e.cause ?: e
            if (cause is IOException) throw cause
            throw IOException(cause.message ?: "Stream chunk read failed", cause)
        }
    }

    fun prefetchAhead(fromBlock: Long) {
        if (released.get()) return
        val maxKnownBlock = if (totalSize > 0) ((totalSize - 1) / BLOCK_SIZE) else Long.MAX_VALUE
        for (i in 1..PREFETCH_BLOCKS) {
            val target = fromBlock + i
            if (target <= maxKnownBlock && !diskBlocks.containsKey(target)) {
                ensureBlock(target, urgent = (i <= 4), priority = target)
            }
        }
        if (cache.size > MAX_RAM_BLOCKS) {
            val cutoffLow = fromBlock - 1
            val cutoffHigh = fromBlock + 10
            for (k in cache.keys) {
                if ((k < cutoffLow || k > cutoffHigh) && cache[k]?.isDone == true) {
                    cache.remove(k)
                }
            }
        }
    }

    private fun readFromDisk(blockIdx: Long): ByteArray? {
        val len = diskBlocks[blockIdx] ?: return null
        if (len <= 0) return ByteArray(0)
        return synchronized(diskLock) {
            val r = raf ?: return@synchronized null
            try {
                val buf = ByteArray(len)
                r.seek(blockIdx * BLOCK_SIZE)
                r.readFully(buf)
                buf
            } catch (_: Exception) {
                diskBlocks.remove(blockIdx)
                null
            }
        }
    }

    private fun writeToDisk(blockIdx: Long, bytes: ByteArray) {
        if (released.get()) return
        synchronized(diskLock) {
            val r = raf ?: return@synchronized
            try {
                r.seek(blockIdx * BLOCK_SIZE)
                r.write(bytes)
                diskBlocks[blockIdx] = bytes.size
            } catch (_: Exception) {}
        }
    }

    private fun ensureBlock(blockIdx: Long, urgent: Boolean = false, priority: Long = blockIdx): CompletableFuture<ByteArray> {
        cache[blockIdx]?.let { return it }
        readFromDisk(blockIdx)?.let { hit ->
            return CompletableFuture.completedFuture(hit)
        }
        val fresh = CompletableFuture<ByteArray>()
        val prev = cache.putIfAbsent(blockIdx, fresh)
        if (prev != null) return prev
        if (released.get()) {
            fresh.completeExceptionally(IOException("Stream released"))
            return fresh
        }
        val rank = if (urgent) (-1_000_000L + blockIdx) else priority
        executor.execute(PrioritizedTask(rank) { fetchBlock(blockIdx, fresh) })
        return fresh
    }

    private fun fetchBlock(blockIdx: Long, fresh: CompletableFuture<ByteArray>) {
        if (released.get()) {
            fresh.completeExceptionally(IOException("Stream released"))
            return
        }
        readFromDisk(blockIdx)?.let { hit ->
            fresh.complete(hit)
            return
        }
        val start = blockIdx * BLOCK_SIZE
        val knownTotal = totalSize
        if (knownTotal >= 0 && start >= knownTotal) {
            fresh.complete(ByteArray(0))
            return
        }
        val end = if (knownTotal > 0) minOf(knownTotal - 1, start + BLOCK_SIZE - 1) else (start + BLOCK_SIZE - 1)
        var lastErr: Exception? = null
        for (attempt in 1..4) {
            try {
                val req = Request.Builder()
                    .url(streamUrl)
                    .header("Range", "bytes=$start-$end")
                    .build()
                client.newCall(req).execute().use { resp ->
                    if (resp.code == 403) {
                        throw IOException("Encrypted file: unlock Vault in Vault & 2FA tab first.")
                    }
                    if (resp.code == 416) {
                        totalSize = parseTotalFromRange(resp.header("Content-Range")) ?: totalSize
                        fresh.complete(ByteArray(0))
                        return
                    }
                    if (!resp.isSuccessful) {
                        throw IOException("HTTP ${resp.code} reading stream chunk")
                    }
                    parseTotalFromRange(resp.header("Content-Range"))?.let { totalSize = it }
                    if (totalSize < 0 && resp.code == 200) {
                        val cl = resp.header("Content-Length")?.toLongOrNull()
                        if (cl != null && cl > 0) totalSize = cl
                    }
                    val bytes = resp.body?.bytes() ?: ByteArray(0)
                    writeToDisk(blockIdx, bytes)
                    fresh.complete(bytes)
                    return
                }
            } catch (e: IOException) {
                lastErr = e
                if (e.message?.contains("Encrypted file", ignoreCase = true) == true) break
                if (attempt < 4 && !released.get()) Thread.sleep(300L * attempt)
            } catch (e: Exception) {
                lastErr = e
                break
            }
        }
        cache.remove(blockIdx, fresh)
        fresh.completeExceptionally(lastErr ?: IOException("Stream read failed"))
    }

    private fun parseTotalFromRange(header: String?): Long? {
        if (header.isNullOrBlank()) return null
        val slash = header.lastIndexOf('/')
        if (slash < 0 || slash + 1 >= header.length) return null
        return header.substring(slash + 1).trim().toLongOrNull()
    }

    fun release() {
        if (released.compareAndSet(false, true)) {
            cache.clear()
            diskBlocks.clear()
            executor.shutdownNow()
            client.connectionPool.evictAll()
            synchronized(diskLock) {
                try { raf?.close() } catch (_: Exception) {}
                raf = null
                try { diskFile.delete() } catch (_: Exception) {}
            }
        }
    }
}

@UnstableApi
private class ParallelRangeDataSource(private val pool: ParallelBlockPool) : BaseDataSource(true) {
    private var currentUri: Uri? = null
    private var readPos: Long = 0L
    private var bytesRemaining: Long = C.LENGTH_UNSET.toLong()
    private var opened = false

    override fun open(dataSpec: DataSpec): Long {
        transferInitializing(dataSpec)
        currentUri = dataSpec.uri
        readPos = dataSpec.position
        val firstBlockIdx = readPos / ParallelBlockPool.BLOCK_SIZE
        val firstBlock = pool.getBlock(firstBlockIdx)
        val knownTotal = pool.totalSize
        val available = if (knownTotal >= 0) {
            maxOf(0L, knownTotal - readPos)
        } else {
            firstBlock.size.toLong()
        }
        bytesRemaining = if (dataSpec.length != C.LENGTH_UNSET.toLong()) {
            if (knownTotal >= 0) minOf(dataSpec.length, available) else dataSpec.length
        } else {
            if (knownTotal >= 0) available else C.LENGTH_UNSET.toLong()
        }
        if (bytesRemaining == C.LENGTH_UNSET.toLong() || bytesRemaining > ParallelBlockPool.BLOCK_SIZE) {
            pool.prefetchAhead(firstBlockIdx)
        }
        opened = true
        transferStarted(dataSpec)
        return bytesRemaining
    }

    override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
        if (length == 0) return 0
        if (bytesRemaining == 0L) return C.RESULT_END_OF_INPUT
        val knownTotal = pool.totalSize
        if (knownTotal >= 0 && readPos >= knownTotal) return C.RESULT_END_OF_INPUT

        val blockIdx = readPos / ParallelBlockPool.BLOCK_SIZE
        val blockOffset = (readPos % ParallelBlockPool.BLOCK_SIZE).toInt()
        val block = pool.getBlock(blockIdx)
        if (blockOffset >= block.size) return C.RESULT_END_OF_INPUT

        val maxByRemaining = if (bytesRemaining == C.LENGTH_UNSET.toLong()) length else minOf(length.toLong(), bytesRemaining).toInt()
        val toCopy = minOf(maxByRemaining, block.size - blockOffset)
        if (toCopy <= 0) return C.RESULT_END_OF_INPUT

        System.arraycopy(block, blockOffset, buffer, offset, toCopy)
        readPos += toCopy
        if (bytesRemaining != C.LENGTH_UNSET.toLong()) {
            bytesRemaining -= toCopy
        }
        if (bytesRemaining == C.LENGTH_UNSET.toLong() || bytesRemaining > ParallelBlockPool.BLOCK_SIZE) {
            pool.prefetchAhead(readPos / ParallelBlockPool.BLOCK_SIZE)
        }
        bytesTransferred(toCopy)
        return toCopy
    }

    override fun getUri(): Uri? = currentUri

    override fun close() {
        currentUri = null
        if (opened) {
            opened = false
            transferEnded()
        }
    }
}

@OptIn(UnstableApi::class)
@Composable
private fun ExoStreamPlayer(streamUrl: String) {
    val context = LocalContext.current
    var playerError by remember(streamUrl) { mutableStateOf<String?>(null) }
    val blockPool = remember(streamUrl) { ParallelBlockPool(streamUrl, context.cacheDir) }
    val exoPlayer = remember(streamUrl) {
        val loadControl = DefaultLoadControl.Builder()
            .setBufferDurationsMs(60_000, 150_000, 7_500, 7_500)
            .setPrioritizeTimeOverSizeThresholds(true)
            .build()
        val parallelFactory = DataSource.Factory { ParallelRangeDataSource(blockPool) }
        val mediaSourceFactory = ProgressiveMediaSource.Factory(parallelFactory)
        ExoPlayer.Builder(context)
            .setLoadControl(loadControl)
            .setMediaSourceFactory(mediaSourceFactory)
            .build()
            .apply {
                addListener(object : Player.Listener {
                    override fun onPlayerError(error: PlaybackException) {
                        val rootMsg = generateSequence<Throwable>(error) { it.cause }
                            .mapNotNull { it.message }
                            .firstOrNull { it.contains("Encrypted file", ignoreCase = true) || it.contains("HTTP 403") }
                        playerError = rootMsg ?: (error.message ?: "Playback error")
                    }
                })
                setMediaItem(MediaItem.fromUri(streamUrl))
                prepare()
                playWhenReady = true
            }
    }
    DisposableEffect(exoPlayer, blockPool) {
        onDispose {
            exoPlayer.release()
            blockPool.release()
        }
    }
    Column(modifier = Modifier.fillMaxSize()) {
        playerError?.let { err ->
            Text(
                text = err,
                color = MaterialTheme.colorScheme.error,
                style = MaterialTheme.typography.bodySmall,
                modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp)
            )
        }
        AndroidView(
            modifier = Modifier.weight(1f).fillMaxWidth(),
            factory = { ctx ->
                PlayerView(ctx).apply {
                    player = exoPlayer
                    useController = true
                }
            }
        )
        Row(
            modifier = Modifier.fillMaxWidth().padding(8.dp),
            horizontalArrangement = Arrangement.End
        ) {
            OutlinedButton(onClick = {
                try {
                    val intent = Intent(Intent.ACTION_VIEW).apply {
                        setDataAndType(Uri.parse(streamUrl), "video/*")
                    }
                    context.startActivity(intent)
                } catch (_: Exception) {}
            }) {
                Text("Open in VLC / External Player")
            }
        }
    }
}

@Composable
private fun StreamingImageView(streamUrl: String) {
    var bitmap by remember { mutableStateOf<Bitmap?>(null) }
    var err by remember { mutableStateOf<String?>(null) }
    var scale by remember { mutableFloatStateOf(1f) }

    LaunchedEffect(streamUrl) {
        withContext(Dispatchers.IO) {
            try {
                val client = OkHttpClient()
                client.newCall(Request.Builder().url(streamUrl).get().build()).execute().use { resp ->
                    if (!resp.isSuccessful) throw IllegalStateException("HTTP ${resp.code}")
                    val bytes = resp.body?.bytes() ?: throw IllegalStateException("Empty image")
                    val opts = BitmapFactory.Options().apply { inJustDecodeBounds = true }
                    BitmapFactory.decodeByteArray(bytes, 0, bytes.size, opts)
                    var sample = 1
                    while (opts.outWidth / sample > 2048 || opts.outHeight / sample > 2048) {
                        sample *= 2
                    }
                    val decOpts = BitmapFactory.Options().apply { inSampleSize = sample }
                    bitmap = BitmapFactory.decodeByteArray(bytes, 0, bytes.size, decOpts)
                }
            } catch (e: Exception) {
                err = e.message ?: "Failed to load image"
            }
        }
    }

    Box(modifier = Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
        when {
            err != null -> Text(err!!, color = Color(0xFFFCA5A5))
            bitmap == null -> CircularProgressIndicator()
            else -> Image(
                bitmap = bitmap!!.asImageBitmap(),
                contentDescription = null,
                contentScale = ContentScale.Fit,
                modifier = Modifier
                    .fillMaxSize()
                    .pointerInput(Unit) {
                        detectTransformGestures { _, _, zoom, _ ->
                            scale = (scale * zoom).coerceIn(1f, 5f)
                        }
                    }
                    .graphicsLayer(scaleX = scale, scaleY = scale)
            )
        }
    }
}

@Composable
private fun TempPdfViewer(streamUrl: String) {
    val context = LocalContext.current
    var tempFile by remember { mutableStateOf<File?>(null) }
    var pageCount by remember { mutableIntStateOf(0) }
    var renderer by remember { mutableStateOf<PdfRenderer?>(null) }
    var pfd by remember { mutableStateOf<ParcelFileDescriptor?>(null) }
    var err by remember { mutableStateOf<String?>(null) }

    LaunchedEffect(streamUrl) {
        withContext(Dispatchers.IO) {
            try {
                val f = File(context.cacheDir, "preview_${System.currentTimeMillis()}.pdf")
                val client = OkHttpClient()
                client.newCall(Request.Builder().url(streamUrl).get().build()).execute().use { resp ->
                    if (!resp.isSuccessful) throw IllegalStateException("HTTP ${resp.code}")
                    FileOutputStream(f).use { out ->
                        resp.body?.byteStream()?.copyTo(out)
                    }
                }
                val fd = ParcelFileDescriptor.open(f, ParcelFileDescriptor.MODE_READ_ONLY)
                val pr = PdfRenderer(fd)
                tempFile = f
                pfd = fd
                renderer = pr
                pageCount = pr.pageCount
            } catch (e: Exception) {
                err = e.message ?: "Could not render PDF"
            }
        }
    }

    DisposableEffect(Unit) {
        onDispose {
            try { renderer?.close() } catch (_: Exception) {}
            try { pfd?.close() } catch (_: Exception) {}
            try { tempFile?.delete() } catch (_: Exception) {}
        }
    }

    Box(modifier = Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
        when {
            err != null -> Text(err!!, color = Color(0xFFFCA5A5))
            renderer == null -> CircularProgressIndicator()
            else -> LazyColumn(
                modifier = Modifier.fillMaxSize().padding(8.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp)
            ) {
                items(pageCount) { pageIdx ->
                    val pageBmp = remember(pageIdx) {
                        val pr = renderer!!
                        synchronized(pr) {
                            pr.openPage(pageIdx).use { pg ->
                                val w = (pg.width * 2).coerceAtMost(1800)
                                val h = (pg.height * w) / pg.width.coerceAtLeast(1)
                                val bmp = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888)
                                bmp.eraseColor(android.graphics.Color.WHITE)
                                pg.render(bmp, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY)
                                bmp
                            }
                        }
                    }
                    Image(
                        bitmap = pageBmp.asImageBitmap(),
                        contentDescription = "Page ${pageIdx + 1}",
                        modifier = Modifier.fillMaxWidth().background(Color.White),
                        contentScale = ContentScale.FillWidth
                    )
                }
                item { Spacer(modifier = Modifier.height(16.dp)) }
            }
        }
    }
}

@SuppressLint("SetJavaScriptEnabled")
@Composable
private fun DocumentWebPreview(previewUrl: String) {
    AndroidView(
        modifier = Modifier.fillMaxSize(),
        factory = { ctx ->
            WebView(ctx).apply {
                settings.javaScriptEnabled = true
                settings.builtInZoomControls = true
                settings.displayZoomControls = false
                webViewClient = WebViewClient()
                loadUrl(previewUrl)
            }
        }
    )
}
