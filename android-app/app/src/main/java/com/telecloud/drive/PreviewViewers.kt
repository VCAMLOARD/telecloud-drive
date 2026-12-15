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
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.TextButton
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
import androidx.media3.common.MediaItem
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DefaultHttpDataSource
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.ProgressiveMediaSource
import androidx.media3.ui.PlayerView
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.File
import java.io.FileOutputStream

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
    onDeleteFile: (() -> Unit)? = null,
    onDismiss: () -> Unit
) {
    val ext = entry.ext
    var showConfirmDelete by remember { mutableStateOf(false) }
    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false)
    ) {
        Surface(
            modifier = Modifier.fillMaxSize(),
            color = Color(0xFF0B1120)
        ) {
            Column(modifier = Modifier.fillMaxSize()) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(Color(0xFF111827))
                        .padding(horizontal = 12.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween
                ) {
                    Text(
                        text = entry.name,
                        style = MaterialTheme.typography.titleMedium,
                        color = Color.White,
                        maxLines = 1,
                        modifier = Modifier.weight(1f).padding(end = 8.dp)
                    )
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        OutlinedButton(onClick = onSaveToDevice) { Text("Save") }
                        if (onDeleteFile != null) {
                            OutlinedButton(
                                colors = ButtonDefaults.outlinedButtonColors(contentColor = Color(0xFFFCA5A5)),
                                onClick = { showConfirmDelete = true }
                            ) { Text("Delete") }
                        }
                        Button(onClick = onDismiss) { Text("Close") }
                    }
                }

                Box(modifier = Modifier.weight(1f).fillMaxWidth()) {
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

@OptIn(UnstableApi::class)
@Composable
private fun ExoStreamPlayer(streamUrl: String) {
    val context = LocalContext.current
    val exoPlayer = remember(streamUrl) {
        val loadControl = DefaultLoadControl.Builder()
            .setBufferDurationsMs(60_000, 120_000, 2_500, 5_000)
            .setPrioritizeTimeOverSizeThresholds(true)
            .build()
        val httpFactory = DefaultHttpDataSource.Factory()
            .setConnectTimeoutMs(20_000)
            .setReadTimeoutMs(30_000)
            .setAllowCrossProtocolRedirects(true)
        val mediaSourceFactory = ProgressiveMediaSource.Factory(httpFactory)
        ExoPlayer.Builder(context)
            .setLoadControl(loadControl)
            .setMediaSourceFactory(mediaSourceFactory)
            .build()
            .apply {
                setMediaItem(MediaItem.fromUri(streamUrl))
                prepare()
                playWhenReady = true
            }
    }
    DisposableEffect(exoPlayer) {
        onDispose { exoPlayer.release() }
    }
    Column(modifier = Modifier.fillMaxSize()) {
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
