package com.telecloud.drive

import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.media.MediaMetadataRetriever
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import androidx.core.content.ContextCompat
import androidx.documentfile.provider.DocumentFile
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import okhttp3.Call
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.io.InputStream
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

data class TransferQueueItem(
    val label: String,
    val targetPath: String,
    val size: Long,
    val urgent: Boolean = false,
    val isDownload: Boolean = false
)

data class TransferHistoryItem(
    val label: String,
    val targetPath: String,
    val size: Long,
    val status: String,
    val ok: Boolean,
    val timestampMs: Long
)

data class TransferSnapshot(
    val active: Boolean = false,
    val isDownload: Boolean = false,
    val activeLabel: String = "",
    val activeTargetPath: String = "",
    val isUrgent: Boolean = false,
    val doneBytes: Long = 0L,
    val totalBytes: Long = 0L,
    val queuedCount: Int = 0,
    val paused: Boolean = false,
    val waitingForWifi: Boolean = false,
    val upSpeedBps: Long = 0L,
    val downSpeedBps: Long = 0L,
    val startedAtMs: Long = 0L,
    val etaSeconds: Long = -1L,
    val statusNote: String = "",
    val lastError: String? = null,
    val lastResultNote: String = "",
    val upcomingQueue: List<TransferQueueItem> = emptyList(),
    val recentHistory: List<TransferHistoryItem> = emptyList(),
    val completedVersion: Int = 0
)

fun formatDurationCompact(seconds: Long): String {
    val s = seconds.coerceAtLeast(0L)
    val h = s / 3600L
    val m = (s % 3600L) / 60L
    val rem = s % 60L
    return if (h > 0L) "${h}h ${String.format(java.util.Locale.US, "%02d", m)}m"
    else String.format(java.util.Locale.US, "%02d:%02d", m, rem)
}

data class UploadJob(
    val uri: Uri,
    val targetPath: String,
    val name: String,
    val size: Long,
    val mtime: Long,
    val mime: String?,
    val urgent: Boolean = false,
    val allowMobileData: Boolean = false,
    val encrypt: Boolean? = null,
    val ruleId: String? = null,
    val relPath: String? = null
)

data class DownloadJob(
    val url: String,
    val fileName: String,
    val subFolder: String,
    val mimeType: String,
    val expectedSize: Long
)

object TransferManager {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val lock = Any()
    private val urgentUploads = ArrayDeque<UploadJob>()
    private val normalUploads = ArrayDeque<UploadJob>()
    private val downloadQueue = ArrayDeque<DownloadJob>()
    private val workerRunning = AtomicBoolean(false)

    @Volatile private var pausedFlag = false
    @Volatile private var haltedFlag = false
    @Volatile private var forceMobileOverride = false
    @Volatile private var currentCall: Call? = null
    private val activeCalls = ConcurrentHashMap.newKeySet<Call>()
    @Volatile private var currentUploadId: String? = null
    @Volatile private var activeApiClient: ApiClient? = null

    private val _state = MutableStateFlow(TransferSnapshot())
    val state: StateFlow<TransferSnapshot> = _state.asStateFlow()

    fun allowMobileDataForActiveQueue() {
        forceMobileOverride = true
        _state.value = _state.value.copy(waitingForWifi = false, statusNote = "Switching to Mobile Data...")
    }

    fun dismissNotice() {
        _state.value = _state.value.copy(lastError = null, lastResultNote = "", statusNote = "")
    }

    fun clearHistory() {
        synchronized(lock) {
            historyLog.clear()
            _state.value = _state.value.copy(recentHistory = emptyList(), lastError = null, lastResultNote = "")
        }
    }

    private val historyLog = ArrayDeque<TransferHistoryItem>()

    private fun recordHistoryLocked(item: TransferHistoryItem) {
        historyLog.addFirst(item)
        while (historyLog.size > 30) historyLog.removeLast()
    }

    private fun buildUpcomingLocked(): List<TransferQueueItem> {
        val out = ArrayList<TransferQueueItem>(40)
        for (u in urgentUploads) {
            if (out.size >= 40) break
            out.add(TransferQueueItem(u.name, u.targetPath, u.size, urgent = true, isDownload = false))
        }
        for (d in downloadQueue) {
            if (out.size >= 40) break
            out.add(TransferQueueItem(d.fileName, "Downloads/${d.subFolder}", d.expectedSize, urgent = false, isDownload = true))
        }
        for (n in normalUploads) {
            if (out.size >= 40) break
            out.add(TransferQueueItem(n.name, n.targetPath, n.size, urgent = false, isDownload = false))
        }
        return out
    }

    private fun snapshotHistoryLocked(): List<TransferHistoryItem> = historyLog.toList()

    private fun startServiceIfNeeded(context: Context) {
        try {
            val intent = Intent(context.applicationContext, TransferService::class.java)
            ContextCompat.startForegroundService(context.applicationContext, intent)
        } catch (_: Exception) {}
    }

    private fun totalQueuedCountLocked(): Int =
        urgentUploads.size + normalUploads.size + downloadQueue.size

    fun enqueueUploads(
        context: Context,
        items: List<UploadJob>,
        urgent: Boolean = false,
        allowMobileData: Boolean = false
    ) {
        if (items.isEmpty()) return
        val appCtx = context.applicationContext
        synchronized(lock) {
            haltedFlag = false
            val mapped = items.map {
                it.copy(
                    urgent = urgent || it.urgent,
                    allowMobileData = allowMobileData || it.allowMobileData
                )
            }
            if (urgent) {
                urgentUploads.addAll(mapped)
            } else {
                normalUploads.addAll(mapped)
            }
            _state.value = _state.value.copy(
                queuedCount = totalQueuedCountLocked(),
                upcomingQueue = buildUpcomingLocked(),
                lastError = null,
                lastResultNote = ""
            )
        }
        startServiceIfNeeded(appCtx)
        kickWorker(appCtx)
    }

    fun enqueueDownload(
        context: Context,
        url: String,
        fileName: String,
        subFolder: String,
        mimeType: String,
        expectedSize: Long = 0L
    ) {
        val appCtx = context.applicationContext
        synchronized(lock) {
            haltedFlag = false
            downloadQueue.addLast(DownloadJob(url, fileName, subFolder, mimeType, expectedSize))
            _state.value = _state.value.copy(
                queuedCount = totalQueuedCountLocked(),
                upcomingQueue = buildUpcomingLocked(),
                lastError = null,
                lastResultNote = ""
            )
        }
        startServiceIfNeeded(appCtx)
        kickWorker(appCtx)
    }

    fun syncAllFoldersNow(context: Context, allowMobileData: Boolean = false) {
        val appCtx = context.applicationContext
        startServiceIfNeeded(appCtx)
        scope.launch {
            val prefs = AppPrefs(appCtx)
            if (prefs.serverUrl.isBlank() || prefs.authToken.isBlank()) {
                prefs.lastSyncSummary = "Sign in to server first"
                return@launch
            }
            val rules = prefs.getSyncRules().filter { it.enabled }
            if (rules.isEmpty()) {
                prefs.lastSyncSummary = "No active folder sync rules"
                _state.value = _state.value.copy(statusNote = "No active folder rules")
                return@launch
            }

            _state.value = _state.value.copy(
                active = true,
                activeLabel = "Scanning synced folders...",
                lastError = null,
                lastResultNote = "",
                statusNote = "Checking files on device..."
            )
            val api = ApiClient(prefs)
            val db = SyncLedgerDb(appCtx)
            val scanRes = collectUnsyncedJobs(appCtx, api, db, rules, allowMobileData)
            if (scanRes.jobs.isEmpty()) {
                val errMsg = if (scanRes.unreadableRules.isNotEmpty()) {
                    "Folder permission expired for ${scanRes.unreadableRules.joinToString()} — re-add folder"
                } else null
                val msg = errMsg ?: "Up to date (${scanRes.skipped} unchanged)"
                prefs.lastSyncSummary = msg
                _state.value = _state.value.copy(
                    active = totalQueuedCountLockedSynced() > 0,
                    activeLabel = if (totalQueuedCountLockedSynced() > 0) _state.value.activeLabel else "",
                    statusNote = msg,
                    lastError = errMsg,
                    lastResultNote = if (errMsg == null) msg else "",
                    completedVersion = _state.value.completedVersion + 1
                )
            } else {
                prefs.lastSyncSummary = "Queued ${scanRes.jobs.size} file(s), ${scanRes.skipped} skipped"
                enqueueUploads(appCtx, scanRes.jobs, urgent = false, allowMobileData = allowMobileData)
            }
        }
    }

    private fun totalQueuedCountLockedSynced(): Int = synchronized(lock) { totalQueuedCountLocked() }

    data class ScanResult(val jobs: List<UploadJob>, val skipped: Int, val unreadableRules: List<String> = emptyList())

    fun collectUnsyncedJobs(
        context: Context,
        api: ApiClient,
        db: SyncLedgerDb,
        rules: List<SyncRule>,
        allowMobileData: Boolean
    ): ScanResult {
        val jobs = mutableListOf<UploadJob>()
        val unreadable = mutableListOf<String>()
        var skipped = 0
        for (rule in rules) {
            try {
                if (_state.value.active && _state.value.activeLabel.startsWith("Scanning")) {
                    _state.value = _state.value.copy(statusNote = "Scanning ${rule.name}...")
                }
                val rootDoc = DocumentFile.fromTreeUri(context, Uri.parse(rule.treeUri))
                if (rootDoc == null || !rootDoc.exists() || !rootDoc.canRead()) {
                    unreadable.add(rule.name)
                    continue
                }
                val candidates = mutableListOf<Pair<String, DocumentFile>>()
                fun scanDir(dir: DocumentFile, relPrefix: String) {
                    for (child in dir.listFiles()) {
                        val childName = child.name ?: continue
                        if (childName.startsWith(".trashed-") || childName.startsWith(".pending-")) continue
                        val rel = if (relPrefix.isEmpty()) childName else "$relPrefix/$childName"
                        if (child.isDirectory) {
                            if (rule.includeSubfolders) scanDir(child, rel)
                        } else if (child.isFile && rule.matchesFileName(childName)) {
                            val sz = child.length()
                            val lm = child.lastModified()
                            if (!db.isSynced(rule.id, rel, sz, lm)) {
                                candidates.add(rel to child)
                            } else {
                                skipped++
                            }
                        }
                    }
                }
                scanDir(rootDoc, "")
                if (candidates.isEmpty()) continue

                val baseRemote = "/" + rule.remoteFolder.trim().trim('/')
                val byFolder = candidates.groupBy { (rel, _) ->
                    val subDir = rel.substringBeforeLast('/', "")
                    if (subDir.isEmpty()) baseRemote else "$baseRemote/$subDir"
                }

                for ((remoteDir, items) in byFolder) {
                    val existsMap = try {
                        api.checkExists(
                            remoteDir,
                            items.map { (rel, doc) -> (doc.name ?: rel.substringAfterLast('/')) to doc.length() }
                        )
                    } catch (_: Exception) {
                        emptyMap()
                    }
                    for ((rel, doc) in items) {
                        val name = doc.name ?: rel.substringAfterLast('/')
                        val sz = doc.length()
                        val lm = doc.lastModified()
                        if (existsMap[name] == true) {
                            db.markSynced(rule.id, rel, sz, lm)
                            skipped++
                        } else {
                            val targetPath = if (remoteDir == "/") "/$name" else "$remoteDir/$name"
                            jobs.add(
                                UploadJob(
                                    uri = doc.uri,
                                    targetPath = targetPath,
                                    name = name,
                                    size = sz,
                                    mtime = lm,
                                    mime = doc.type,
                                    urgent = false,
                                    allowMobileData = allowMobileData,
                                    encrypt = if (rule.encryptUploads) true else null,
                                    ruleId = rule.id,
                                    relPath = rel
                                )
                            )
                        }
                    }
                }
            } catch (_: Exception) {
                unreadable.add(rule.name)
            }
        }
        return ScanResult(jobs, skipped, unreadable)
    }

    suspend fun runFolderSyncPass(context: Context): String {
        val appCtx = context.applicationContext
        val prefs = AppPrefs(appCtx)
        if (prefs.serverUrl.isBlank() || prefs.authToken.isBlank()) return "Not signed in"
        val rules = prefs.getSyncRules().filter { it.enabled }
        if (rules.isEmpty()) return "No active folder sync rules"

        val api = ApiClient(prefs)
        val db = SyncLedgerDb(appCtx)
        _state.value = _state.value.copy(
            active = true,
            activeLabel = "Scheduled folder scan...",
            activeTargetPath = "",
            statusNote = "Checking auto-sync folders...",
            lastError = null
        )
        val scanRes = collectUnsyncedJobs(appCtx, api, db, rules, allowMobileData = !prefs.wifiOnly)
        var uploaded = 0
        var failed = 0
        if (scanRes.jobs.isNotEmpty()) startServiceIfNeeded(appCtx)
        try {
            for ((idx, job) in scanRes.jobs.withIndex()) {
                if (haltedFlag) break
                val remainingList = scanRes.jobs.drop(idx + 1).take(40).map {
                    TransferQueueItem(it.name, it.targetPath, it.size, urgent = it.urgent, isDownload = false)
                }
                val remainingCnt = (scanRes.jobs.size - idx - 1).coerceAtLeast(0)
                _state.value = _state.value.copy(
                    active = true,
                    isDownload = false,
                    activeLabel = job.name,
                    activeTargetPath = job.targetPath,
                    isUrgent = job.urgent,
                    doneBytes = 0L,
                    totalBytes = job.size.coerceAtLeast(0L),
                    queuedCount = remainingCnt,
                    upcomingQueue = remainingList,
                    startedAtMs = System.currentTimeMillis(),
                    etaSeconds = -1L,
                    statusNote = "Auto-sync uploading..."
                )
                try {
                    executeResumableUpload(appCtx, prefs, api, db, job)
                    uploaded++
                    synchronized(lock) {
                        recordHistoryLocked(TransferHistoryItem(job.name, job.targetPath, job.size, "Auto-synced", true, System.currentTimeMillis()))
                    }
                    _state.value = _state.value.copy(
                        recentHistory = synchronized(lock) { snapshotHistoryLocked() },
                        completedVersion = _state.value.completedVersion + 1
                    )
                } catch (e: Exception) {
                    failed++
                    synchronized(lock) {
                        recordHistoryLocked(TransferHistoryItem(job.name, job.targetPath, job.size, e.message ?: "Failed", false, System.currentTimeMillis()))
                    }
                    _state.value = _state.value.copy(
                        recentHistory = synchronized(lock) { snapshotHistoryLocked() }
                    )
                }
            }
        } finally {
            val summary = "Synced: $uploaded uploaded, ${scanRes.skipped} unchanged" +
                if (failed > 0) ", $failed failed" else ""
            prefs.lastSyncSummary = summary
            val keepBusy = synchronized(lock) { workerRunning.get() || totalQueuedCountLocked() > 0 }
            if (!keepBusy) {
                _state.value = TransferSnapshot(
                    active = false,
                    statusNote = summary,
                    lastResultNote = if (uploaded > 0 || failed > 0) summary else "",
                    recentHistory = synchronized(lock) { snapshotHistoryLocked() },
                    completedVersion = _state.value.completedVersion
                )
            }
        }
        return prefs.lastSyncSummary
    }

    fun pauseAll() {
        pausedFlag = true
        _state.value = _state.value.copy(paused = true, statusNote = "Paused by user", upSpeedBps = 0L, downSpeedBps = 0L)
        try { currentCall?.cancel() } catch (_: Exception) {}
        activeCalls.forEach { try { it.cancel() } catch (_: Exception) {} }
    }

    fun resumeAll() {
        pausedFlag = false
        _state.value = _state.value.copy(paused = false, statusNote = "Resuming...")
    }

    fun haltAll() {
        haltedFlag = true
        pausedFlag = false
        synchronized(lock) {
            urgentUploads.clear()
            normalUploads.clear()
            downloadQueue.clear()
        }
        try { currentCall?.cancel() } catch (_: Exception) {}
        activeCalls.forEach { try { it.cancel() } catch (_: Exception) {} }
        val upId = currentUploadId
        val api = activeApiClient
        if (upId != null && api != null) {
            scope.launch { api.abortUpload(upId) }
        }
        currentUploadId = null
        _state.value = TransferSnapshot(
            active = false,
            statusNote = "Transfers halted",
            recentHistory = synchronized(lock) { snapshotHistoryLocked() },
            completedVersion = _state.value.completedVersion
        )
    }

    private fun kickWorker(appCtx: Context) {
        if (!workerRunning.compareAndSet(false, true)) return
        scope.launch {
            val prefs = AppPrefs(appCtx)
            val api = ApiClient(prefs)
            val db = SyncLedgerDb(appCtx)
            activeApiClient = api
            var uploadedInRun = 0
            var lastBatchErr: String? = null
            try {
                while (!haltedFlag) {
                    var nextUpload: UploadJob? = null
                    var nextDownload: DownloadJob? = null
                    var remaining = 0
                    var upcomingSnap: List<TransferQueueItem> = emptyList()
                    var historySnap: List<TransferHistoryItem> = emptyList()
                    synchronized(lock) {
                        when {
                            urgentUploads.isNotEmpty() -> nextUpload = urgentUploads.removeFirst()
                            downloadQueue.isNotEmpty() -> nextDownload = downloadQueue.removeFirst()
                            normalUploads.isNotEmpty() -> nextUpload = normalUploads.removeFirst()
                        }
                        remaining = totalQueuedCountLocked()
                        upcomingSnap = buildUpcomingLocked()
                        historySnap = snapshotHistoryLocked()
                    }
                    if (nextUpload == null && nextDownload == null) break

                    if (nextUpload != null) {
                        val job = nextUpload!!
                        _state.value = _state.value.copy(
                            active = true,
                            isDownload = false,
                            activeLabel = job.name,
                            activeTargetPath = job.targetPath,
                            isUrgent = job.urgent,
                            doneBytes = 0L,
                            totalBytes = job.size.coerceAtLeast(0L),
                            queuedCount = remaining,
                            upcomingQueue = upcomingSnap,
                            recentHistory = historySnap,
                            paused = pausedFlag,
                            waitingForWifi = false,
                            upSpeedBps = 0L,
                            downSpeedBps = 0L,
                            startedAtMs = System.currentTimeMillis(),
                            etaSeconds = -1L,
                            statusNote = if (job.urgent) "Urgent priority upload" else "Starting upload..."
                        )
                        try {
                            executeResumableUpload(appCtx, prefs, api, db, job)
                            uploadedInRun++
                            val updatedHist = synchronized(lock) {
                                recordHistoryLocked(TransferHistoryItem(job.name, job.targetPath, job.size, "Uploaded", true, System.currentTimeMillis()))
                                snapshotHistoryLocked()
                            }
                            _state.value = _state.value.copy(
                                recentHistory = updatedHist,
                                completedVersion = _state.value.completedVersion + 1
                            )
                            if (job.ruleId != null) {
                                prefs.lastSyncSummary = "Synced $uploadedInRun file(s)"
                            }
                        } catch (e: Exception) {
                            if (!haltedFlag) {
                                val msg = "Failed ${job.name}: ${e.message ?: "Error"}"
                                lastBatchErr = msg
                                val updatedHist = synchronized(lock) {
                                    recordHistoryLocked(TransferHistoryItem(job.name, job.targetPath, job.size, e.message ?: "Failed", false, System.currentTimeMillis()))
                                    snapshotHistoryLocked()
                                }
                                _state.value = _state.value.copy(
                                    statusNote = msg,
                                    lastError = msg,
                                    recentHistory = updatedHist
                                )
                            }
                        }
                    } else if (nextDownload != null) {
                        val dl = nextDownload!!
                        _state.value = _state.value.copy(
                            active = true,
                            isDownload = true,
                            activeLabel = dl.fileName,
                            activeTargetPath = "Downloads/${dl.subFolder}",
                            isUrgent = false,
                            doneBytes = 0L,
                            totalBytes = dl.expectedSize,
                            queuedCount = remaining,
                            upcomingQueue = upcomingSnap,
                            recentHistory = historySnap,
                            paused = pausedFlag,
                            waitingForWifi = false,
                            upSpeedBps = 0L,
                            downSpeedBps = 0L,
                            startedAtMs = System.currentTimeMillis(),
                            etaSeconds = -1L,
                            statusNote = "Saving to Downloads/${dl.subFolder}..."
                        )
                        try {
                            executeDownload(appCtx, api, dl)
                            val updatedHist = synchronized(lock) {
                                recordHistoryLocked(TransferHistoryItem(dl.fileName, "Downloads/${dl.subFolder}", dl.expectedSize, "Saved", true, System.currentTimeMillis()))
                                snapshotHistoryLocked()
                            }
                            _state.value = _state.value.copy(
                                statusNote = "Saved ${dl.fileName}",
                                lastResultNote = "Saved ${dl.fileName}",
                                recentHistory = updatedHist,
                                completedVersion = _state.value.completedVersion + 1
                            )
                        } catch (e: Exception) {
                            if (!haltedFlag) {
                                val msg = "Download failed: ${e.message ?: "Error"}"
                                lastBatchErr = msg
                                val updatedHist = synchronized(lock) {
                                    recordHistoryLocked(TransferHistoryItem(dl.fileName, "Downloads/${dl.subFolder}", dl.expectedSize, e.message ?: "Failed", false, System.currentTimeMillis()))
                                    snapshotHistoryLocked()
                                }
                                _state.value = _state.value.copy(
                                    statusNote = msg,
                                    lastError = msg,
                                    recentHistory = updatedHist
                                )
                            }
                        }
                    }
                }
            } finally {
                currentUploadId = null
                currentCall = null
                forceMobileOverride = false
                workerRunning.set(false)
                val finalVer = _state.value.completedVersion
                val finalErr = if (haltedFlag) null else (lastBatchErr ?: _state.value.lastError)
                val finalNote = when {
                    haltedFlag -> "Transfers halted"
                    finalErr != null -> ""
                    uploadedInRun > 0 -> "Uploaded $uploadedInRun file(s)"
                    else -> _state.value.lastResultNote
                }
                _state.value = TransferSnapshot(
                    active = false,
                    waitingForWifi = false,
                    statusNote = if (haltedFlag) "Halted" else (finalErr ?: finalNote),
                    lastError = finalErr,
                    lastResultNote = finalNote,
                    recentHistory = synchronized(lock) { snapshotHistoryLocked() },
                    completedVersion = finalVer
                )
                // Re-check queue in case item arrived during finally
                val hasMore = synchronized(lock) { totalQueuedCountLocked() > 0 && !haltedFlag }
                if (hasMore) kickWorker(appCtx)
            }
        }
    }

    private fun isWifiOrUnmeteredNetwork(context: Context): Boolean {
        return try {
            val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
            val net = cm.activeNetwork ?: return false
            val caps = cm.getNetworkCapabilities(net) ?: return false
            if (!caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)) return false
            if (
                caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) ||
                caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) ||
                caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)
            ) return true
            // When VPN (e.g. Tailscale) is active over Wi-Fi, activeNetwork is VPN and often omits Wi-Fi/NOT_METERED flags.
            if (caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) {
                @Suppress("DEPRECATION")
                val hasWifiUnderlying = cm.allNetworks.any { n ->
                    val c = cm.getNetworkCapabilities(n)
                    c != null &&
                        c.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) &&
                        (c.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) ||
                            c.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) ||
                            c.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED))
                }
                if (hasWifiUnderlying) return true
            }
            false
        } catch (_: Exception) {
            true
        }
    }

    private fun openStreamAtOffset(context: Context, uri: Uri, offset: Long): InputStream {
        val stream = context.contentResolver.openInputStream(uri)
            ?: throw IllegalStateException("Cannot open source file")
        if (offset > 0L) {
            var remaining = offset
            val skipBuf = ByteArray(64 * 1024)
            while (remaining > 0L) {
                val skipped = stream.skip(remaining)
                if (skipped > 0L) {
                    remaining -= skipped
                } else {
                    val toRead = minOf(skipBuf.size.toLong(), remaining).toInt()
                    val r = stream.read(skipBuf, 0, toRead)
                    if (r <= 0) break
                    remaining -= r
                }
            }
        }
        return stream
    }

    private fun scaleBitmapToJpeg(src: Bitmap?, maxDim: Int = 320): ByteArray? {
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

    private fun generateLocalThumbJpeg(context: Context, uri: Uri, fileName: String): ByteArray? {
        val ext = fileName.substringAfterLast('.', "").lowercase(Locale.US)
        if (ext in SyncRule.IMAGE_EXTS) {
            return try {
                val opts = BitmapFactory.Options().apply { inJustDecodeBounds = true }
                context.contentResolver.openInputStream(uri)?.use { BitmapFactory.decodeStream(it, null, opts) }
                var sample = 1
                while (opts.outWidth / sample > 640 || opts.outHeight / sample > 640) sample *= 2
                val decOpts = BitmapFactory.Options().apply { inSampleSize = sample }
                val bmp = context.contentResolver.openInputStream(uri)?.use { BitmapFactory.decodeStream(it, null, decOpts) }
                val out = scaleBitmapToJpeg(bmp)
                bmp?.recycle()
                out
            } catch (_: Exception) {
                null
            }
        }
        if (ext in SyncRule.VIDEO_EXTS) {
            val retriever = MediaMetadataRetriever()
            return try {
                var sourceReady = false
                try {
                    retriever.setDataSource(context, uri)
                    sourceReady = true
                } catch (_: Exception) {
                    try {
                        context.contentResolver.openFileDescriptor(uri, "r")?.use { pfd ->
                            retriever.setDataSource(pfd.fileDescriptor)
                            sourceReady = true
                        }
                    } catch (_: Exception) {}
                }
                if (!sourceReady) return null
                var frame = retriever.getFrameAtTime(1_000_000L, MediaMetadataRetriever.OPTION_CLOSEST_SYNC)
                    ?: retriever.getFrameAtTime(0L, MediaMetadataRetriever.OPTION_CLOSEST_SYNC)
                    ?: retriever.getFrameAtTime(-1L)
                if (frame == null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
                    frame = try {
                        retriever.getScaledFrameAtTime(-1L, MediaMetadataRetriever.OPTION_CLOSEST_SYNC, 480, 480)
                    } catch (_: Exception) { null }
                }
                val out = scaleBitmapToJpeg(frame)
                frame?.recycle()
                out
            } catch (_: Exception) {
                null
            } finally {
                try { retriever.release() } catch (_: Exception) {}
            }
        }
        return null
    }

    private suspend fun executeResumableUpload(
        context: Context,
        prefs: AppPrefs,
        api: ApiClient,
        db: SyncLedgerDb,
        job: UploadJob,
        sessionRestartAttempt: Int = 0
    ) {
        while (!haltedFlag && !job.allowMobileData && !forceMobileOverride && prefs.wifiOnly && !isWifiOrUnmeteredNetwork(context)) {
            _state.value = _state.value.copy(
                waitingForWifi = true,
                statusNote = "Waiting for Wi-Fi — tap 'Use Mobile Data' to upload now",
                upSpeedBps = 0L
            )
            delay(1500)
        }
        _state.value = _state.value.copy(waitingForWifi = false)
        if (haltedFlag) return

        val knownSize = if (job.size >= 0L) job.size else null
        val initInfo = api.initUploadDetails(job.targetPath, knownSize, job.mtime, job.mime, job.encrypt)
        val uploadId = initInfo.uploadId
        currentUploadId = uploadId
        val chunkSize = initInfo.chunkSizeHint
        val parallelLanes = if (isWifiOrUnmeteredNetwork(context)) initInfo.maxParallelChunks.coerceIn(4, 6) else 4
        val sessionLostFlag = AtomicBoolean(false)

        var stream: InputStream? = null
        val streamMutex = Any()
        var nextReadOffset = 0L
        var streamEof = false
        val completedBytes = AtomicLong(0L)
        val laneInFlight = ConcurrentHashMap<Int, Int>()
        val transferStartMs = System.currentTimeMillis()
        val lastSpeedMs = AtomicLong(transferStartMs)
        val lastSpeedBytes = AtomicLong(0L)
        val currentSpeedBps = AtomicLong(0L)

        fun refreshProgress() {
            var inflightSum = 0L
            for (v in laneInFlight.values) inflightSum += v
            val curDone = (completedBytes.get() + inflightSum).let {
                if (knownSize != null) it.coerceAtMost(knownSize) else it
            }
            val now = System.currentTimeMillis()
            val prevMs = lastSpeedMs.get()
            val dt = now - prevMs
            if (dt >= 400L && lastSpeedMs.compareAndSet(prevMs, now)) {
                val prevB = lastSpeedBytes.getAndSet(curDone)
                val dBytes = (curDone - prevB).coerceAtLeast(0L)
                val inst = (dBytes * 1000L) / dt
                val oldSpd = currentSpeedBps.get()
                val smooth = if (oldSpd <= 0L) inst else ((oldSpd * 6L + inst * 4L) / 10L)
                currentSpeedBps.set(smooth)
            }
            val elapsedMs = (now - transferStartMs).coerceAtLeast(1L)
            val spd = currentSpeedBps.get().let {
                if (it > 0L) it else if (elapsedMs > 1200L && curDone > 0L) (curDone * 1000L) / elapsedMs else 0L
            }
            val etaSec = if (knownSize != null && knownSize > curDone && spd > 0L) {
                (knownSize - curDone) / spd
            } else -1L
            _state.value = _state.value.copy(
                doneBytes = curDone,
                totalBytes = knownSize ?: curDone,
                upSpeedBps = spd,
                etaSeconds = etaSec,
                statusNote = if (job.urgent) "⚡ Urgent (${parallelLanes}x parallel)" else "Uploading (${parallelLanes}x parallel)..."
            )
        }

        fun hasMoreToRead(): Boolean {
            synchronized(streamMutex) {
                if (streamEof || haltedFlag) return false
                return knownSize == null || nextReadOffset < knownSize
            }
        }

        fun readNextChunk(): Pair<Long, ByteArray>? {
            synchronized(streamMutex) {
                if (streamEof || haltedFlag) return null
                if (stream == null) {
                    stream = openStreamAtOffset(context, job.uri, nextReadOffset)
                }
                val tmp = ByteArray(chunkSize)
                var filled = 0
                while (filled < chunkSize) {
                    val r = stream!!.read(tmp, filled, chunkSize - filled)
                    if (r <= 0) {
                        streamEof = true
                        break
                    }
                    filled += r
                }
                if (filled <= 0) return null
                val off = nextReadOffset
                nextReadOffset += filled
                val data = if (filled == tmp.size) tmp else tmp.copyOf(filled)
                return off to data
            }
        }

        try {
            val laneCount = if (knownSize != null && knownSize <= chunkSize) 1 else parallelLanes
            coroutineScope {
                    val workers = (0 until laneCount).map { laneId ->
                    async(Dispatchers.IO) {
                        while (!haltedFlag && !sessionLostFlag.get()) {
                            while (pausedFlag && !haltedFlag && !sessionLostFlag.get()) {
                                _state.value = _state.value.copy(paused = true, statusNote = "Paused", upSpeedBps = 0L)
                                delay(250)
                            }
                            if (haltedFlag || sessionLostFlag.get() || !hasMoreToRead()) break

                            while (!haltedFlag && !pausedFlag && !sessionLostFlag.get() && hasMoreToRead() && !job.allowMobileData && !forceMobileOverride && prefs.wifiOnly && !isWifiOrUnmeteredNetwork(context)) {
                                _state.value = _state.value.copy(
                                    waitingForWifi = true,
                                    statusNote = "Waiting for Wi-Fi — tap 'Use Mobile Data' to upload now",
                                    upSpeedBps = 0L
                                )
                                delay(1500)
                            }
                            _state.value = _state.value.copy(waitingForWifi = false)
                            if (haltedFlag || pausedFlag || sessionLostFlag.get()) continue
                            if (!hasMoreToRead()) break

                            val nextChunk = readNextChunk() ?: break
                            val (chunkOffset, data) = nextChunk
                            var retries = 0
                            while (!haltedFlag && !sessionLostFlag.get()) {
                                while (pausedFlag && !haltedFlag && !sessionLostFlag.get()) delay(250)
                                if (haltedFlag || sessionLostFlag.get()) break
                                var myCall: Call? = null
                                try {
                                    laneInFlight[laneId] = 0
                                    api.putUploadChunk(
                                        uploadId = uploadId,
                                        offset = chunkOffset,
                                        data = data,
                                        length = data.size,
                                        onCallCreated = {
                                            myCall = it
                                            activeCalls.add(it)
                                        },
                                        onSliceProgress = { written ->
                                            laneInFlight[laneId] = written
                                            refreshProgress()
                                        }
                                    )
                                    myCall?.let { activeCalls.remove(it) }
                                    laneInFlight.remove(laneId)
                                    completedBytes.addAndGet(data.size.toLong())
                                    refreshProgress()
                                    break
                                } catch (e: Exception) {
                                    myCall?.let { activeCalls.remove(it) }
                                    laneInFlight.remove(laneId)
                                    if (haltedFlag) break
                                    if (e.message?.contains("not found", ignoreCase = true) == true || e.message?.contains("expired", ignoreCase = true) == true) {
                                        sessionLostFlag.set(true)
                                        break
                                    }
                                    if (pausedFlag) {
                                        while (pausedFlag && !haltedFlag) delay(250)
                                        continue
                                    }
                                    retries++
                                    if (retries > 12) throw e
                                    _state.value = _state.value.copy(
                                        statusNote = "Retrying chunk ($retries/12)...",
                                        upSpeedBps = 0L
                                    )
                                    delay(minOf(6000L, 900L * retries))
                                }
                            }
                        }
                    }
                }
                workers.awaitAll()
            }

            if (sessionLostFlag.get() && !haltedFlag) {
                try { stream?.close() } catch (_: Exception) {}
                stream = null
                if (sessionRestartAttempt < 2) {
                    _state.value = _state.value.copy(statusNote = "Reconnecting upload session...", doneBytes = 0L, upSpeedBps = 0L)
                    delay(1500)
                    executeResumableUpload(context, prefs, api, db, job, sessionRestartAttempt + 1)
                    return
                }
                throw IllegalStateException("Upload session interrupted; please retry.")
            }

            if (haltedFlag) {
                api.abortUpload(uploadId)
                return
            }

            api.completeUpload(uploadId)
            val thumbBytes = generateLocalThumbJpeg(context, job.uri, job.name)
            if (thumbBytes != null) {
                try { api.uploadThumb(job.targetPath, thumbBytes) } catch (_: Exception) {}
            }
            if (job.ruleId != null && job.relPath != null) {
                db.markSynced(job.ruleId, job.relPath, knownSize ?: completedBytes.get(), job.mtime)
            }
        } catch (e: Exception) {
            api.abortUpload(uploadId)
            throw e
        } finally {
            currentUploadId = null
            currentCall = null
            activeCalls.clear()
            try { stream?.close() } catch (_: Exception) {}
        }
    }

    private fun executeDownload(context: Context, api: ApiClient, job: DownloadJob) {
        val dlStartMs = System.currentTimeMillis()
        var lastMs = dlStartMs
        var lastBytes = 0L
        var speed = 0L
        val onProg: (Long, Long) -> Unit = { done, total ->
            val now = System.currentTimeMillis()
            val dt = now - lastMs
            if (dt >= 350L) {
                val inst = ((done - lastBytes).coerceAtLeast(0L) * 1000L) / dt
                speed = if (speed <= 0L) inst else ((speed * 6L + inst * 4L) / 10L)
                lastMs = now
                lastBytes = done
            }
            val effTotal = if (total > 0L) total else job.expectedSize
            val etaSec = if (effTotal > done && speed > 0L) (effTotal - done) / speed else -1L
            _state.value = _state.value.copy(
                doneBytes = done,
                totalBytes = effTotal,
                downSpeedBps = speed,
                etaSeconds = etaSec,
                statusNote = "Downloading..."
            )
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val values = ContentValues().apply {
                put(MediaStore.Downloads.DISPLAY_NAME, job.fileName)
                put(MediaStore.Downloads.MIME_TYPE, job.mimeType)
                put(MediaStore.Downloads.RELATIVE_PATH, "${Environment.DIRECTORY_DOWNLOADS}/${job.subFolder}")
            }
            val uri = context.contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                ?: throw IllegalStateException("Could not create download file")
            context.contentResolver.openOutputStream(uri)?.use { out ->
                api.downloadUrlToStream(job.url, out, { currentCall = it }, onProg)
            } ?: throw IllegalStateException("Could not open output stream")
        } else {
            @Suppress("DEPRECATION")
            val dir = File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS), job.subFolder)
            dir.mkdirs()
            FileOutputStream(File(dir, job.fileName)).use { out ->
                api.downloadUrlToStream(job.url, out, { currentCall = it }, onProg)
            }
        }
        currentCall = null
    }

    suspend fun freeUpSyncedPhoneSpace(context: Context, dryRun: Boolean = true): Pair<Int, Long> {
        val appCtx = context.applicationContext
        val prefs = AppPrefs(appCtx)
        if (prefs.serverUrl.isBlank() || prefs.authToken.isBlank()) return 0 to 0L
        val rules = prefs.getSyncRules().filter { it.enabled }
        if (rules.isEmpty()) return 0 to 0L

        val api = ApiClient(prefs)
        var count = 0
        var freedBytes = 0L

        for (rule in rules) {
            try {
                val rootDoc = DocumentFile.fromTreeUri(appCtx, Uri.parse(rule.treeUri)) ?: continue
                if (!rootDoc.exists() || !rootDoc.canRead()) continue
                val baseRemote = "/" + rule.remoteFolder.trim().trim('/')
                val foundDocs = mutableListOf<Pair<String, DocumentFile>>()

                fun scanDir(dir: DocumentFile, relPrefix: String) {
                    for (child in dir.listFiles()) {
                        val childName = child.name ?: continue
                        if (childName.startsWith(".trashed-") || childName.startsWith(".pending-")) continue
                        val rel = if (relPrefix.isEmpty()) childName else "$relPrefix/$childName"
                        if (child.isDirectory) {
                            if (rule.includeSubfolders) scanDir(child, rel)
                        } else if (child.isFile && rule.matchesFileName(childName) && child.length() > 0L) {
                            foundDocs.add(rel to child)
                        }
                    }
                }
                scanDir(rootDoc, "")
                if (foundDocs.isEmpty()) continue

                val byDir = foundDocs.groupBy { (rel, _) ->
                    val sub = rel.substringBeforeLast('/', "")
                    if (sub.isEmpty()) baseRemote else "$baseRemote/$sub"
                }
                for ((remoteDir, list) in byDir) {
                    val existsMap = try {
                        api.checkExists(
                            remoteDir,
                            list.map { (rel, doc) -> (doc.name ?: rel.substringAfterLast('/')) to doc.length() }
                        )
                    } catch (_: Exception) {
                        emptyMap()
                    }
                    for ((rel, doc) in list) {
                        val name = doc.name ?: rel.substringAfterLast('/')
                        if (existsMap[name] == true) {
                            val sz = doc.length()
                            if (dryRun) {
                                count++
                                freedBytes += sz
                            } else if (doc.delete()) {
                                count++
                                freedBytes += sz
                            }
                        }
                    }
                }
            } catch (_: Exception) {}
        }
        return count to freedBytes
    }
}
