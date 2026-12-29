package com.mentra.crust

import android.app.ActivityManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Log

/**
 * Brings the Mentra App's own task to the front when something running inside it (a system miniapp's
 * `miniapps.open` or `openHostScreen`) asks to show one of its screens while another app or the launcher is in front.
 *
 * It asks Android the way a launcher tap does: the task moves to the front and the launch intent is started with
 * NEW_TASK | REORDER_TO_FRONT, which resumes the running activity rather than creating one. Android 10+ may refuse a
 * start from the background (the Mentra App holds no overlay or companion-device exemption). When the app is still not
 * in front shortly after, it posts a high-priority notification whose tap opens it: the one way left that Android
 * allows without the person's touch being needed elsewhere.
 */
object HostForeground {
  private const val TAG = "HostForeground"
  private const val CHANNEL_ID = "mentra_host_open"
  private const val NOTIFICATION_ID = 0x4d4f // "MO"
  private const val CHECK_DELAY_MS = 800L
  private const val NOTIFICATION_TIMEOUT_MS = 60_000L

  /** True when this process has a visible activity in front. */
  fun isInFront(): Boolean {
    val info = ActivityManager.RunningAppProcessInfo()
    ActivityManager.getMyMemoryState(info)
    return info.importance <= ActivityManager.RunningAppProcessInfo.IMPORTANCE_FOREGROUND
  }

  /**
   * Returns what it did: "already" (in front), "started" (asked Android; the check that follows posts the notification
   * if Android refused), or "failed" (no launch intent).
   */
  fun bring(context: Context, message: String?): String {
    if (isInFront()) return "already"
    val app = context.applicationContext
    val launch = launchIntent(app) ?: return "failed"
    try {
      val am = app.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
      am.appTasks.firstOrNull()?.moveToFront()
    } catch (e: Exception) {
      Log.w(TAG, "moveToFront failed: ${e.message}")
    }
    try {
      app.startActivity(launch)
    } catch (e: Exception) {
      Log.w(TAG, "startActivity failed: ${e.message}")
    }
    Handler(Looper.getMainLooper()).postDelayed({
      if (isInFront()) {
        Log.i(TAG, "in front")
        cancelNotification(app)
      } else {
        Log.i(TAG, "Android kept it in the background; posting the open notification")
        postNotification(app, message)
      }
    }, CHECK_DELAY_MS)
    return "started"
  }

  /** Removes the open notification once the app is in front by any means. */
  fun cancelNotification(context: Context) {
    val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
    nm.cancel(NOTIFICATION_ID)
  }

  private fun launchIntent(context: Context): Intent? =
    context.packageManager.getLaunchIntentForPackage(context.packageName)?.apply {
      addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_REORDER_TO_FRONT)
    }

  private fun postNotification(context: Context, message: String?) {
    val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
    val launch = launchIntent(context) ?: return
    val pending =
      PendingIntent.getActivity(
        context,
        NOTIFICATION_ID,
        launch,
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
      )
    val label = context.applicationInfo.loadLabel(context.packageManager).toString()
    val builder =
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        nm.createNotificationChannel(
          NotificationChannel(CHANNEL_ID, "Open $label", NotificationManager.IMPORTANCE_HIGH).apply {
            description = "When the assistant opens one of $label's screens while another app is in front"
          },
        )
        Notification.Builder(context, CHANNEL_ID).setTimeoutAfter(NOTIFICATION_TIMEOUT_MS)
      } else {
        @Suppress("DEPRECATION")
        Notification.Builder(context).setPriority(Notification.PRIORITY_HIGH)
      }
    val notification =
      builder
        .setSmallIcon(context.applicationInfo.icon.takeIf { it != 0 } ?: android.R.drawable.ic_dialog_info)
        .setContentTitle(label)
        .setContentText(message?.takeIf { it.isNotBlank() } ?: "Tap to open $label")
        .setContentIntent(pending)
        .setAutoCancel(true)
        .setCategory(Notification.CATEGORY_NAVIGATION)
        .build()
    try {
      nm.notify(NOTIFICATION_ID, notification)
    } catch (e: SecurityException) {
      Log.w(TAG, "notification not allowed: ${e.message}")
    }
  }
}
