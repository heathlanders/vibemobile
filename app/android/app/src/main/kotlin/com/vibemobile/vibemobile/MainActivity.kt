package com.vibemobile.vibemobile

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodChannel

class MainActivity : FlutterActivity() {
    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, "vibemobile/live_updates")
            .setMethodCallHandler { call, result ->
                val id = call.argument<String>("id") ?: return@setMethodCallHandler result.error("args", "id missing", null)
                when (call.method) {
                    "show" -> {
                        LiveUpdates.show(
                            this,
                            id,
                            call.argument<String>("title") ?: "Run",
                            call.argument<String>("text") ?: "",
                            call.argument<Int>("done") ?: 0,
                            call.argument<Int>("total") ?: 0,
                            call.argument<Number>("color")?.toInt() ?: 0,
                        )
                        result.success(null)
                    }
                    "clear" -> {
                        LiveUpdates.clear(this, id)
                        result.success(null)
                    }
                    else -> result.notImplemented()
                }
            }
    }
}

/// Proposal 84 L5b: one ongoing notification per running run, steps as segments.
/// Android 16+: Notification.ProgressStyle (a Live Update, promoted to a status-bar chip
/// when the system allows). Older: a plain ongoing progress bar.
object LiveUpdates {
    private const val CHANNEL = "runs_live"
    private const val TAG = "run"

    // A notification the app stopped updating (killed, frozen, offline) drops itself.
    private const val STALE_MS = 5 * 60 * 1000L

    fun show(context: Context, id: String, title: String, text: String, done: Int, total: Int, color: Int) {
        val manager = context.getSystemService(NotificationManager::class.java) ?: return
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            manager.createNotificationChannel(
                NotificationChannel(CHANNEL, "Run progress", NotificationManager.IMPORTANCE_LOW).apply {
                    description = "Steps of runs in progress, while the app is connected"
                },
            )
        }
        val launch = context.packageManager.getLaunchIntentForPackage(context.packageName)
            ?.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP)
        val open = launch?.let {
            PendingIntent.getActivity(context, id.hashCode(), it, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        }
        @Suppress("DEPRECATION")
        val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) Notification.Builder(context, CHANNEL) else Notification.Builder(context)
        builder
            .setSmallIcon(context.applicationInfo.icon)
            .setContentTitle(title)
            .setContentText(text)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setShowWhen(false)
            .setColor(color)
            .setCategory(Notification.CATEGORY_PROGRESS)
            .setContentIntent(open)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) builder.setTimeoutAfter(STALE_MS)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.BAKLAVA) {
            val style = Notification.ProgressStyle().setStyledByProgress(false)
            if (total > 0) {
                style.setProgressSegments((0 until total).map { Notification.ProgressStyle.Segment(1).setColor(color) })
                style.setProgress(done.coerceIn(0, total))
            } else {
                style.setProgressIndeterminate(true)
            }
            builder.setStyle(style)
            if (total > 0) builder.setShortCriticalText("$done/$total")
            // Ask for promotion to a Live Update (status-bar chip); the system decides.
            builder.extras.putBoolean("android.requestPromotedOngoing", true)
        } else {
            builder.setProgress(total, done.coerceIn(0, maxOf(total, 0)), total <= 0)
        }
        try {
            manager.notify(id, TAG.hashCode(), builder.build())
        } catch (_: SecurityException) {
            // Notifications not allowed: nothing to show.
        }
    }

    fun clear(context: Context, id: String) {
        context.getSystemService(NotificationManager::class.java)?.cancel(id, TAG.hashCode())
    }
}
