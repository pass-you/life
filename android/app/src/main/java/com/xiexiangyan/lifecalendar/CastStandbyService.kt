package com.xiexiangyan.lifecalendar

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.wifi.WifiManager
import android.os.Build
import android.os.IBinder
import android.os.PowerManager

/**
 * 互联待机前台服务：互联面板打开期间，手机随时可被电脑凭配对码拨号。
 * 没有前台服务时，息屏 / 切后台会让系统冻结 App 进程，8766 配对接收随之停摆——
 * 电脑填对地址与配对码也连不上（实测息屏后 TCP 直接超时、已连会话同时掉线）。
 * 职责：前台通知保进程不被冻结 + WifiLock 防 WLAN 息屏休眠 + 部分 WakeLock 保 CPU 响应 socket。
 * 不采集屏幕或声音；用户点通知「停止待机」或退出应用即停止。
 */
class CastStandbyService : Service() {

    companion object {
        const val CHANNEL_ID = "cast-standby"
        const val NOTIFICATION_ID = 44
        const val ACTION_STOP = "com.xiexiangyan.lifecalendar.STANDBY_STOP"
    }

    private var wifiLock: WifiManager.WifiLock? = null
    private var wakeLock: PowerManager.WakeLock? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            stopSelf()
            return START_NOT_STICKY
        }
        val mgr = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (Build.VERSION.SDK_INT >= 26) {
            mgr.createNotificationChannel(NotificationChannel(
                CHANNEL_ID, "互联待机", NotificationManager.IMPORTANCE_LOW))
        }
        val stopIntent = PendingIntent.getService(this, 0,
            Intent(this, CastStandbyService::class.java).setAction(ACTION_STOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val openIntent = PendingIntent.getActivity(this, 0,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val builder = if (Build.VERSION.SDK_INT >= 26) Notification.Builder(this, CHANNEL_ID)
            else @Suppress("DEPRECATION") Notification.Builder(this)
        val notification = builder
            .setContentTitle("互联待机中")
            .setContentText("电脑可随时连接本机；点按打开人生日历")
            .setSmallIcon(android.R.drawable.stat_notify_sync)
            .setContentIntent(openIntent)
            .addAction(Notification.Action.Builder(null, "停止待机", stopIntent).build())
            .setOngoing(true)
            .build()
        if (Build.VERSION.SDK_INT >= 34) {
            startForeground(NOTIFICATION_ID, notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
        if (wifiLock == null) {
            val wifi = applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
            // FULL_HIGH_PERF：息屏后仍保持 WLAN 活跃（LOW_LATENCY 仅亮屏前台生效，不适用于待机）。
            @Suppress("DEPRECATION")
            wifiLock = wifi.createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "life:cast-standby")
                .apply { setReferenceCounted(false); acquire() }
        }
        if (wakeLock == null) {
            val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "life:cast-standby")
                .apply { setReferenceCounted(false); acquire() }
        }
        return START_NOT_STICKY
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        // 用户划掉应用 = 明确退出：待机随之结束，不留一个连不上的假待机通知。
        stopSelf()
        super.onTaskRemoved(rootIntent)
    }

    override fun onDestroy() {
        try { wifiLock?.release() } catch (_: Exception) {}
        wifiLock = null
        try { wakeLock?.release() } catch (_: Exception) {}
        wakeLock = null
        super.onDestroy()
    }
}
