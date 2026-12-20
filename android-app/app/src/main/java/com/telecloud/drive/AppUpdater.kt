package com.telecloud.drive

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp
import androidx.core.content.FileProvider
import androidx.core.content.pm.PackageInfoCompat
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.File
import java.io.FileOutputStream
import java.util.concurrent.TimeUnit

object AppUpdater {
    fun installedVersionCode(context: Context): Long {
        return try {
            val pi = context.packageManager.getPackageInfo(context.packageName, 0)
            PackageInfoCompat.getLongVersionCode(pi)
        } catch (_: Exception) {
            0L
        }
    }

    fun installedVersionName(context: Context): String {
        return try {
            context.packageManager.getPackageInfo(context.packageName, 0).versionName ?: "1.0.0"
        } catch (_: Exception) {
            "1.0.0"
        }
    }

    fun downloadApk(
        context: Context,
        release: AppReleaseInfo,
        onProgress: (Float, String) -> Unit
    ): File {
        val dir = File(context.cacheDir, "updates").apply { mkdirs() }
        val outFile = File(dir, "TeleCloud_v${release.version}.apk")
        val client = OkHttpClient.Builder()
            .connectTimeout(20, TimeUnit.SECONDS)
            .readTimeout(45, TimeUnit.SECONDS)
            .followRedirects(true)
            .followSslRedirects(true)
            .build()

        // Prefer fast GitHub Release CDN first, fall back to direct server URL automatically
        val candidates = listOf(release.githubApkUrl, release.apkUrl)
            .map { it.trim() }
            .filter { it.startsWith("https://") || it.startsWith("http://") }
            .distinct()

        var lastErr: Exception? = null
        for ((idx, url) in candidates.withIndex()) {
            try {
                onProgress(0f, if (idx == 0) "Downloading from GitHub CDN..." else "Trying direct server...")
                val req = Request.Builder().url(url).get().build()
                client.newCall(req).execute().use { resp ->
                    if (!resp.isSuccessful) throw IllegalStateException("HTTP ${resp.code}")
                    val body = resp.body ?: throw IllegalStateException("Empty APK response")
                    val total = body.contentLength()
                    var written = 0L
                    FileOutputStream(outFile).use { fos ->
                        body.byteStream().use { input ->
                            val buf = ByteArray(32 * 1024)
                            while (true) {
                                val r = input.read(buf)
                                if (r <= 0) break
                                fos.write(buf, 0, r)
                                written += r
                                val pct = if (total > 0) (written.toFloat() / total.toFloat()).coerceIn(0f, 1f) else 0f
                                val mb = written / (1024.0 * 1024.0)
                                val totTxt = if (total > 0) String.format("/%.1f MB", total / (1024.0 * 1024.0)) else " MB"
                                onProgress(pct, String.format("Downloaded %.1f%s", mb, totTxt))
                            }
                        }
                    }
                    if (outFile.length() < 1024 * 1024) {
                        outFile.delete()
                        throw IllegalStateException("Downloaded APK is incomplete")
                    }
                    return outFile
                }
            } catch (e: Exception) {
                lastErr = e
                outFile.delete()
            }
        }
        throw lastErr ?: IllegalStateException("Could not download update APK")
    }

    fun launchInstaller(context: Context, apkFile: File): String? {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !context.packageManager.canRequestPackageInstalls()) {
            val permIntent = Intent(
                Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                Uri.parse("package:${context.packageName}")
            ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            context.startActivity(permIntent)
            return "Enable 'Allow from this source' once, then tap Install again."
        }
        val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", apkFile)
        val intent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, "application/vnd.android.package-archive")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        context.startActivity(intent)
        return null
    }
}

@Composable
fun UpdateAvailableDialog(
    context: Context,
    release: AppReleaseInfo,
    onNotify: (String) -> Unit,
    onDismiss: () -> Unit
) {
    val scope = rememberCoroutineScope()
    var downloading by remember { mutableStateOf(false) }
    var progress by remember { mutableFloatStateOf(0f) }
    var statusText by remember { mutableStateOf("") }
    var downloadedApk by remember { mutableStateOf<File?>(null) }

    AlertDialog(
        onDismissRequest = { if (!downloading) onDismiss() },
        title = { Text("Update Available: v${release.version}") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(
                    "Installed: v${AppUpdater.installedVersionName(context)} → New: v${release.version}",
                    color = Color(0xFF38BDF8),
                    style = MaterialTheme.typography.bodySmall
                )
                if (release.releaseNotes.isNotBlank()) {
                    Text(release.releaseNotes, style = MaterialTheme.typography.bodySmall)
                }
                if (downloading || progress > 0f) {
                    LinearProgressIndicator(progress = { progress }, modifier = Modifier.fillMaxWidth())
                    Text(statusText, style = MaterialTheme.typography.labelSmall, color = Color(0xFF94A3B8))
                }
            }
        },
        confirmButton = {
            Button(enabled = !downloading, onClick = {
                val ready = downloadedApk
                if (ready != null && ready.exists()) {
                    val hint = AppUpdater.launchInstaller(context, ready)
                    if (hint != null) onNotify(hint)
                    return@Button
                }
                downloading = true
                scope.launch {
                    try {
                        val file = withContext(Dispatchers.IO) {
                            AppUpdater.downloadApk(context, release) { pct, msg ->
                                progress = pct
                                statusText = msg
                            }
                        }
                        downloadedApk = file
                        statusText = "Ready to install!"
                        val hint = AppUpdater.launchInstaller(context, file)
                        if (hint != null) onNotify(hint)
                    } catch (e: Exception) {
                        statusText = "Failed: ${e.message}"
                        onNotify("Update download failed: ${e.message}")
                    } finally {
                        downloading = false
                    }
                }
            }) {
                Text(
                    when {
                        downloading -> "Downloading..."
                        downloadedApk != null -> "Install Now"
                        else -> "Download & Install"
                    }
                )
            }
        },
        dismissButton = {
            TextButton(enabled = !downloading, onClick = onDismiss) { Text("Later") }
        }
    )
}
