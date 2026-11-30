package com.karpenator.localsender.service

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import com.karpenator.localsender.R
import com.karpenator.localsender.network.LocalSenderEngine
import com.karpenator.localsender.protocol.TransferProtocol
import com.karpenator.localsender.storage.ReceivedFileStore
import com.karpenator.localsender.ui.MainActivity

class TransferForegroundService : Service(), LocalSenderEngine.Listener {

    override fun onCreate() {
        super.onCreate()
        ensureChannels()
        LocalSenderEngine.addListener(this)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            LocalSenderEngine.stop()
            stopForeground(STOP_FOREGROUND_REMOVE)
            stopSelf()
            return START_NOT_STICKY
        }

        LocalSenderEngine.start(applicationContext)
        val notification = buildServiceNotification()
        val fgType = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
        } else {
            0
        }
        try {
            ServiceCompat.startForeground(this, NOTIFICATION_ID_SERVICE, notification, fgType)
        } catch (_: Exception) {
            // На некоторых прошивках при запуске из фона foreground может быть ограничен
        }
        return START_STICKY
    }

    override fun onDestroy() {
        LocalSenderEngine.removeListener(this)
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStateChanged() {
        if (!LocalSenderEngine.isRunning()) return
        if (!canPostNotifications()) return
        try {
            NotificationManagerCompat.from(this)
                .notify(NOTIFICATION_ID_SERVICE, buildServiceNotification())
        } catch (_: SecurityException) {
        }
    }

    override fun onChatUpdated(peerIp: String) {}

    override fun onFileReceivedEvent(record: ReceivedFileStore.SavedFileRecord) {
        if (!canPostNotifications()) return
        val openAppIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val pendingOpen = PendingIntent.getActivity(
            this,
            record.receivedAtMs.toInt(),
            openAppIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val notification = NotificationCompat.Builder(this, CHANNEL_EVENTS)
            .setSmallIcon(R.drawable.ic_upload_logo)
            .setContentTitle("Файл получен: ${record.filename}")
            .setContentText("${TransferProtocol.formatBytes(record.size)} · Сохранено в Download/LocalSender")
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setAutoCancel(true)
            .setContentIntent(pendingOpen)
            .build()

        try {
            NotificationManagerCompat.from(this)
                .notify((System.currentTimeMillis() and 0xFFFFFFF).toInt(), notification)
        } catch (_: SecurityException) {
        }
    }

    override fun onIncomingChatNotification(peerIp: String, senderName: String, text: String) {
        if (!canPostNotifications()) return
        val openIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val pending = PendingIntent.getActivity(
            this,
            peerIp.hashCode(),
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val notification = NotificationCompat.Builder(this, CHANNEL_EVENTS)
            .setSmallIcon(R.drawable.ic_upload_logo)
            .setContentTitle("Сообщение от $senderName")
            .setContentText(text)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setAutoCancel(true)
            .setContentIntent(pending)
            .build()

        try {
            NotificationManagerCompat.from(this)
                .notify(peerIp.hashCode(), notification)
        } catch (_: SecurityException) {
        }
    }

    private fun buildServiceNotification(): Notification {
        val openIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val openPending = PendingIntent.getActivity(
            this,
            1,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val stopIntent = Intent(this, TransferForegroundService::class.java).apply {
            action = ACTION_STOP
        }
        val stopPending = PendingIntent.getService(
            this,
            2,
            stopIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val transfer = LocalSenderEngine.transferState
        val statusLine = if (transfer.active) {
            "${transfer.title} · ${transfer.progressPercent}% (${TransferProtocol.formatSpeed(transfer.speedBytesPerSec)})"
        } else {
            "${LocalSenderEngine.getLocalName()} · IP: ${LocalSenderEngine.getLocalIp()} · Устройств: ${LocalSenderEngine.getPeersSnapshot().size}"
        }

        return NotificationCompat.Builder(this, CHANNEL_SERVICE)
            .setSmallIcon(R.drawable.ic_upload_logo)
            .setContentTitle("LocalSender активен в сети")
            .setContentText(statusLine)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setContentIntent(openPending)
            .addAction(0, "Выключить", stopPending)
            .build()
    }

    private fun canPostNotifications(): Boolean {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            ContextCompat.checkSelfPermission(
                this,
                Manifest.permission.POST_NOTIFICATIONS
            ) == PackageManager.PERMISSION_GRANTED
        } else {
            true
        }
    }

    private fun ensureChannels() {
        val manager = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
        val serviceChannel = NotificationChannel(
            CHANNEL_SERVICE,
            "Фоновая работа в локальной сети",
            NotificationManager.IMPORTANCE_LOW
        ).apply {
            description = "Поддерживает обнаружение и приём файлов с ПК по Wi-Fi"
        }
        val eventsChannel = NotificationChannel(
            CHANNEL_EVENTS,
            "Входящие файлы и сообщения",
            NotificationManager.IMPORTANCE_HIGH
        ).apply {
            description = "Уведомления о полученных файлах и чате"
        }
        manager.createNotificationChannel(serviceChannel)
        manager.createNotificationChannel(eventsChannel)
    }

    companion object {
        private const val CHANNEL_SERVICE = "localsender_service"
        private const val CHANNEL_EVENTS = "localsender_events"
        private const val NOTIFICATION_ID_SERVICE = 5001
        const val ACTION_STOP = "com.karpenator.localsender.STOP_SERVICE"

        fun startServiceCompat(context: Context) {
            val intent = Intent(context, TransferForegroundService::class.java)
            try {
                ContextCompat.startForegroundService(context, intent)
            } catch (_: Exception) {
                try {
                    context.startService(intent)
                } catch (_: Exception) {
                }
            }
        }
    }
}
