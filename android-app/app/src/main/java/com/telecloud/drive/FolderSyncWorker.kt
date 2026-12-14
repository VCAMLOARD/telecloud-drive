package com.telecloud.drive

import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.net.Uri
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.documentfile.provider.DocumentFile
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.util.concurrent.TimeUnit

class FolderSyncWorker(
    appContext: Context,
    params: WorkerParameters
) : CoroutineWorker(appContext, params) {

    override suspend fun doWork(): Result = withContext(Dispatchers.IO) {
        val prefs = AppPrefs(applicationContext)
        if (prefs.serverUrl.isBlank() || prefs.authToken.isBlank()) {
            return@withContext Result.success()
        }
        val rules = prefs.getSyncRules().filter { it.enabled }
        if (rules.isEmpty()) {
            prefs.lastSyncSummary = "No active folder sync rules"
            return@withContext Result.success()
        }

        val api = ApiClient(prefs)
        val db = SyncLedgerDb(applicationContext)
        val resolver = applicationContext.contentResolver

        var uploadedCount = 0
        var skippedCount = 0
        var errorCount = 0

        for (rule in rules) {
            try {
                val rootDoc = DocumentFile.fromTreeUri(applicationContext, Uri.parse(rule.treeUri))
                    ?: continue
                if (!rootDoc.exists() || !rootDoc.canRead()) continue

                val candidates = mutableListOf<Pair<String, DocumentFile>>()
                fun scanDir(dir: DocumentFile, relPrefix: String) {
                    for (child in dir.listFiles()) {
                        val childName = child.name ?: continue
                        val rel = if (relPrefix.isEmpty()) childName else "$relPrefix/$childName"
                        if (child.isDirectory) {
                            if (rule.includeSubfolders) scanDir(child, rel)
                        } else if (child.isFile && rule.matchesFileName(childName)) {
                            val sz = child.length()
                            val lm = child.lastModified()
                            if (!db.isSynced(rule.id, rel, sz, lm)) {
                                candidates.add(rel to child)
                            } else {
                                skippedCount++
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
                        if (isStopped) break
                        val name = doc.name ?: rel.substringAfterLast('/')
                        val sz = doc.length()
                        val lm = doc.lastModified()
                        if (existsMap[name] == true) {
                            db.markSynced(rule.id, rel, sz, lm)
                            skippedCount++
                            continue
                        }
                        try {
                            val targetPath = if (remoteDir == "/") "/$name" else "$remoteDir/$name"
                            val input = resolver.openInputStream(doc.uri) ?: continue
                            input.use { stream ->
                                api.uploadChunked(
                                    targetPath = targetPath,
                                    size = sz,
                                    mtime = lm,
                                    mime = doc.type,
                                    input = stream
                                )
                            }
                            db.markSynced(rule.id, rel, sz, lm)
                            uploadedCount++
                        } catch (_: Exception) {
                            errorCount++
                        }
                    }
                }
            } catch (_: Exception) {
                errorCount++
            }
        }

        val summary = "Synced: $uploadedCount uploaded, $skippedCount unchanged" +
            if (errorCount > 0) ", $errorCount failed" else ""
        prefs.lastSyncSummary = summary
        if (uploadedCount > 0) {
            postDoneNotification(summary)
        }
        Result.success()
    }

    private fun postDoneNotification(msg: String) {
        try {
            val nm = applicationContext.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            val chanId = "telecloud_sync"
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                nm.createNotificationChannel(
                    NotificationChannel(chanId, "TeleCloud Auto-Sync", NotificationManager.IMPORTANCE_LOW)
                )
            }
            val notif = NotificationCompat.Builder(applicationContext, chanId)
                .setSmallIcon(android.R.drawable.stat_sys_upload_done)
                .setContentTitle("TeleCloud Drive Sync")
                .setContentText(msg)
                .setAutoCancel(true)
                .build()
            nm.notify(1002, notif)
        } catch (_: Exception) {}
    }
}

object SyncScheduler {
    private const val UNIQUE_PERIODIC = "telecloud_folder_sync"
    private const val UNIQUE_NOW = "telecloud_folder_sync_now"

    fun schedulePeriodic(context: Context) {
        val prefs = AppPrefs(context)
        val rules = prefs.getSyncRules().filter { it.enabled }
        val wm = WorkManager.getInstance(context)
        if (rules.isEmpty()) {
            wm.cancelUniqueWork(UNIQUE_PERIODIC)
            return
        }
        val intervalMin = prefs.syncIntervalMinutes.coerceAtLeast(15).toLong()
        val constraints = Constraints.Builder()
            .setRequiredNetworkType(if (prefs.wifiOnly) NetworkType.UNMETERED else NetworkType.CONNECTED)
            .setRequiresCharging(prefs.chargingOnly)
            .build()
        val req = PeriodicWorkRequestBuilder<FolderSyncWorker>(intervalMin, TimeUnit.MINUTES)
            .setConstraints(constraints)
            .build()
        wm.enqueueUniquePeriodicWork(UNIQUE_PERIODIC, ExistingPeriodicWorkPolicy.UPDATE, req)
    }

    fun runNow(context: Context) {
        val req = OneTimeWorkRequestBuilder<FolderSyncWorker>()
            .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
            .build()
        WorkManager.getInstance(context).enqueueUniqueWork(UNIQUE_NOW, ExistingWorkPolicy.REPLACE, req)
    }
}
