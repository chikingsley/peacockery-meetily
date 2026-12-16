package studio.peacockery.meetily.pcmrecorder

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import androidx.core.app.NotificationCompat

class PcmRecorderService : Service() {
  private var wakeLock: PowerManager.WakeLock? = null

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    when (intent?.action) {
      ACTION_STOP -> {
        releaseWakeLock()
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
        return START_NOT_STICKY
      }
      ACTION_UPDATE -> {
        val title = intent.getStringExtra(EXTRA_TITLE) ?: "Recording meeting"
        val paused = intent.getBooleanExtra(EXTRA_PAUSED, false)
        val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        manager.notify(NOTIFICATION_ID, buildNotification(title, paused))
        return START_STICKY
      }
      else -> {
        val title = intent?.getStringExtra(EXTRA_TITLE) ?: "Recording meeting"
        val paused = intent?.getBooleanExtra(EXTRA_PAUSED, false) ?: false
        ensureChannel()
        val notification = buildNotification(title, paused)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
          startForeground(
            NOTIFICATION_ID,
            notification,
            ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
          )
        } else {
          startForeground(NOTIFICATION_ID, notification)
        }
        acquireWakeLock()
        return START_STICKY
      }
    }
  }

  override fun onDestroy() {
    releaseWakeLock()
    super.onDestroy()
  }

  private fun acquireWakeLock() {
    if (wakeLock?.isHeld == true) return
    try {
      val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
      wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "PeacockeryMeetily::RecordingWakeLock").apply {
        setReferenceCounted(false)
        acquire(6 * 60 * 60 * 1000L) // 6h safety ceiling
      }
    } catch (_: Throwable) {
      // Optional wake lock failure should not block recording.
    }
  }

  private fun releaseWakeLock() {
    try {
      if (wakeLock?.isHeld == true) {
        wakeLock?.release()
      }
    } catch (_: Throwable) {
      // Ignore release errors.
    } finally {
      wakeLock = null
    }
  }

  private fun ensureChannel() {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
      val existing = manager.getNotificationChannel(CHANNEL_ID)
      if (existing == null) {
        val channel = NotificationChannel(
          CHANNEL_ID,
          "Live Meeting Recording",
          NotificationManager.IMPORTANCE_LOW
        ).apply {
          description = "Shows while Peacockery Meetily is recording and transcribing audio."
          setShowBadge(false)
        }
        manager.createNotificationChannel(channel)
      }
    }
  }

  private fun buildNotification(title: String, paused: Boolean): Notification {
    val launchIntent = packageManager.getLaunchIntentForPackage(packageName)
    val pendingIntent = if (launchIntent != null) {
      PendingIntent.getActivity(
        this,
        0,
        launchIntent,
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
      )
    } else {
      null
    }

    val statusText = if (paused) "Recording paused. Tap to return." else "Live transcription active"
    val builder = NotificationCompat.Builder(this, CHANNEL_ID)
      .setContentTitle(title)
      .setContentText(statusText)
      .setSmallIcon(android.R.drawable.ic_btn_speak_now)
      .setOngoing(true)
      .setSilent(true)
      .setPriority(NotificationCompat.PRIORITY_LOW)
      .setCategory(NotificationCompat.CATEGORY_SERVICE)

    if (pendingIntent != null) {
      builder.setContentIntent(pendingIntent)
    }
    return builder.build()
  }

  companion object {
    const val CHANNEL_ID = "peacockery_meetily_recording"
    const val NOTIFICATION_ID = 48120
    const val ACTION_START = "studio.peacockery.meetily.pcmrecorder.START"
    const val ACTION_UPDATE = "studio.peacockery.meetily.pcmrecorder.UPDATE"
    const val ACTION_STOP = "studio.peacockery.meetily.pcmrecorder.STOP"
    const val EXTRA_TITLE = "title"
    const val EXTRA_PAUSED = "paused"
  }
}
