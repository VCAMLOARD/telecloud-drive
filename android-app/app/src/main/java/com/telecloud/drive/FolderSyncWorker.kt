package com.telecloud.drive

import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.os.Build
import androidx.core.app.NotificationCompat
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
import java.util.Calendar
import java.util.concurrent.TimeUnit

class FolderSyncWorker(
    appContext: Context,
    params: WorkerParameters
) : CoroutineWorker(appContext, params) {

    override suspend fun doWork(): Result = withContext(Dispatchers.IO) {
        val prefs = AppPrefs(applicationContext)
        try {
            val summary = TransferManager.runFolderSyncPass(applicationContext)
            if (summary.contains("uploaded") && !summary.startsWith("Synced: 0 uploaded")) {
                postDoneNotification(summary)
            }
        } finally {
            if (prefs.scheduleMode != "interval") {
                SyncScheduler.scheduleConfigured(applicationContext)
            }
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
                .setContentTitle("TeleCloud Drive Scheduled Backup")
                .setContentText(msg)
                .setAutoCancel(true)
                .build()
            nm.notify(1002, notif)
        } catch (_: Exception) {}
    }
}

object SyncScheduler {
    private const val UNIQUE_PERIODIC = "telecloud_folder_sync"
    private const val UNIQUE_SCHEDULED = "telecloud_folder_sync_scheduled"

    fun schedulePeriodic(context: Context) {
        scheduleConfigured(context)
    }

    fun computeNextDelayMs(
        mode: String,
        hour: Int,
        minute: Int,
        daysCsv: String,
        nowMs: Long = System.currentTimeMillis()
    ): Long {
        val cal = Calendar.getInstance().apply {
            timeInMillis = nowMs
            set(Calendar.HOUR_OF_DAY, hour.coerceIn(0, 23))
            set(Calendar.MINUTE, minute.coerceIn(0, 59))
            set(Calendar.SECOND, 0)
            set(Calendar.MILLISECOND, 0)
        }
        if (mode == "weekly") {
            val days = daysCsv.split(',')
                .mapNotNull { it.trim().toIntOrNull() }
                .filter { it in Calendar.SUNDAY..Calendar.SATURDAY }
                .ifEmpty { listOf(Calendar.SUNDAY) }
                .toSet()
            for (dOffset in 0..7) {
                val probe = (cal.clone() as Calendar).apply { add(Calendar.DAY_OF_YEAR, dOffset) }
                if (probe.get(Calendar.DAY_OF_WEEK) in days && probe.timeInMillis > nowMs + 60_000L) {
                    return probe.timeInMillis - nowMs
                }
            }
        }
        if (cal.timeInMillis <= nowMs + 60_000L) {
            cal.add(Calendar.DAY_OF_YEAR, 1)
        }
        return (cal.timeInMillis - nowMs).coerceAtLeast(60_000L)
    }

    fun scheduleConfigured(context: Context) {
        val prefs = AppPrefs(context)
        val rules = prefs.getSyncRules().filter { it.enabled }
        val wm = WorkManager.getInstance(context)
        if (rules.isEmpty()) {
            wm.cancelUniqueWork(UNIQUE_PERIODIC)
            wm.cancelUniqueWork(UNIQUE_SCHEDULED)
            return
        }
        val constraints = Constraints.Builder()
            .setRequiredNetworkType(if (prefs.wifiOnly) NetworkType.UNMETERED else NetworkType.CONNECTED)
            .setRequiresCharging(prefs.chargingOnly)
            .build()

        if (prefs.scheduleMode == "daily" || prefs.scheduleMode == "weekly") {
            wm.cancelUniqueWork(UNIQUE_PERIODIC)
            val delayMs = computeNextDelayMs(
                mode = prefs.scheduleMode,
                hour = prefs.scheduleHour,
                minute = prefs.scheduleMinute,
                daysCsv = prefs.scheduleDaysCsv
            )
            val req = OneTimeWorkRequestBuilder<FolderSyncWorker>()
                .setConstraints(constraints)
                .setInitialDelay(delayMs, TimeUnit.MILLISECONDS)
                .build()
            wm.enqueueUniqueWork(UNIQUE_SCHEDULED, ExistingWorkPolicy.REPLACE, req)
        } else {
            wm.cancelUniqueWork(UNIQUE_SCHEDULED)
            val intervalMin = prefs.syncIntervalMinutes.coerceAtLeast(15).toLong()
            val req = PeriodicWorkRequestBuilder<FolderSyncWorker>(intervalMin, TimeUnit.MINUTES)
                .setConstraints(constraints)
                .build()
            wm.enqueueUniquePeriodicWork(UNIQUE_PERIODIC, ExistingPeriodicWorkPolicy.UPDATE, req)
        }
    }

    fun runNow(context: Context, allowMobileData: Boolean = false) {
        TransferManager.syncAllFoldersNow(context, allowMobileData)
    }
}
