package com.telecloud.drive

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

class TransferService : Service() {
    private val serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private var monitorJob: Job? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        ensureChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        postForeground(TransferManager.state.value)
        if (monitorJob == null) {
            monitorJob = serviceScope.launch {
                var idleTicks = 0
                while (true) {
                    val snap = TransferManager.state.value
                    if (snap.active || snap.paused || snap.queuedCount > 0) {
                        idleTicks = 0
                        updateNotification(snap)
                    } else {
                        idleTicks++
                        if (idleTicks >= 2) break
                    }
                    delay(700)
                }
                stopForeground(STOP_FOREGROUND_REMOVE)
                stopSelf()
            }
        }
        return START_NOT_STICKY
    }

    private fun ensureChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            val ch = NotificationChannel(
                CHANNEL_ID,
                "TeleCloud Live Transfers",
                NotificationManager.IMPORTANCE_LOW
            )
            nm.createNotificationChannel(ch)
        }
    }

    private fun buildNotification(snap: TransferSnapshot): android.app.Notification {
        val pct = if (snap.totalBytes > 0L) ((snap.doneBytes * 100L) / snap.totalBytes).toInt().coerceIn(0, 100) else 0
        val spd = when {
            snap.paused -> "Paused"
            snap.isDownload && snap.downSpeedBps > 0 -> "↓ ${formatSpeed(snap.downSpeedBps)}"
            !snap.isDownload && snap.upSpeedBps > 0 -> "↑ ${formatSpeed(snap.upSpeedBps)}"
            else -> snap.statusNote.ifBlank { "Starting..." }
        }
        val title = if (snap.activeLabel.isNotBlank()) {
            (if (snap.isUrgent) "⚡ " else "") + snap.activeLabel
        } else {
            "TeleCloud Drive Transfer"
        }
        val elapsedStr = if (snap.startedAtMs > 0L) {
            " • ${formatDurationCompact((System.currentTimeMillis() - snap.startedAtMs) / 1000L)}"
        } else ""
        val etaStr = if (snap.etaSeconds > 0L) " • ETA ~${formatDurationCompact(snap.etaSeconds)}" else ""
        val content = "$pct% • $spd$elapsedStr$etaStr" + if (snap.queuedCount > 0) " • +${snap.queuedCount}" else ""
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(
                if (snap.isDownload) android.R.drawable.stat_sys_download
                else android.R.drawable.stat_sys_upload
            )
            .setContentTitle(title)
            .setContentText(content)
            .setOnlyAlertOnce(true)
            .setOngoing(snap.active || snap.paused)
            .setProgress(100, pct, snap.totalBytes <= 0L)
            .build()
    }

    private fun postForeground(snap: TransferSnapshot) {
        val notif = buildNotification(snap)
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(NOTIF_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
            } else {
                startForeground(NOTIF_ID, notif)
            }
        } catch (_: Exception) {}
    }

    private fun updateNotification(snap: TransferSnapshot) {
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        nm.notify(NOTIF_ID, buildNotification(snap))
    }

    override fun onDestroy() {
        monitorJob?.cancel()
        monitorJob = null
        super.onDestroy()
    }

    companion object {
        private const val CHANNEL_ID = "telecloud_live_transfer"
        private const val NOTIF_ID = 1001
    }
}
