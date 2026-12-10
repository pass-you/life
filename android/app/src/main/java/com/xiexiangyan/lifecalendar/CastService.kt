package com.xiexiangyan.lifecalendar

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.graphics.PixelFormat
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.ImageReader
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.IBinder
import android.util.DisplayMetrics
import android.view.WindowManager
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer

/**
 * 投屏前台服务：持有枢纽连接（控制 + 帧上传两条 WS）与 MediaProjection。
 * 手机投屏到电脑：ImageReader 采帧 → JPEG → 帧通道；
 * 电脑操作手机：控制通道收到 input 消息 → CastControlService 无障碍手势。
 */
class CastService : Service() {

    companion object {
        const val CHANNEL_ID = "cast"
        const val NOTIFICATION_ID = 42
        const val EXTRA_ADDRESS = "address"
        const val EXTRA_CODE = "code"
        const val EXTRA_PROJECTION_CODE = "projectionCode"
        const val EXTRA_PROJECTION_DATA = "projectionData"
        const val EXTRA_AUTOSTART = "autostart"
        const val ACTION_STOP = "com.xiexiangyan.lifecalendar.CAST_STOP"

        /** 无障碍服务是否已启用（控制手机的前提）。 */
        fun controlReady(): Boolean = CastControlService.instance != null

        @Volatile var running: CastService? = null
    }

    private var controlWs: CastWs? = null
    private var streamWs: CastWs? = null
    private var clientId = ""
    private var streamToken = ""
    private var address = ""
    private var code = ""

    private var projection: MediaProjection? = null
    private var virtualDisplay: VirtualDisplay? = null
    private var imageReader: ImageReader? = null
    private var captureThread: HandlerThread? = null
    private var captureHandler: Handler? = null
    @Volatile private var streaming = false
    private var captureW = 0
    private var captureH = 0
    private var lastFrameAt = 0L
    private val jpegBuf = ByteArrayOutputStream(256 * 1024)
    private var lastSentFrame: ByteArray? = null
    // 采帧热路径复用缓冲：每帧不再新分配 MB 级像素数组（20fps 下 GC 抖动是卡顿主因）。
    private var rowBuf: ByteArray? = null
    private var pixelsBuf: IntArray? = null
    private var bmpBuf: android.graphics.Bitmap? = null

    /** 静止画面 MediaProjection 不产新帧：每秒补发最后一帧，后加入的观看者立即有画面。 */
    private fun scheduleResend() {
        val handler = captureHandler ?: return
        handler.postDelayed(object : Runnable {
            override fun run() {
                if (!streaming) return
                val frame = lastSentFrame
                val ws = streamWs
                if (frame != null && ws != null && ws.isOpen &&
                    System.currentTimeMillis() - lastFrameAt >= 900) {
                    ws.sendBinary(frame)
                }
                captureHandler?.postDelayed(this, 1000)
            }
        }, 1000)
    }
    private val frameLock = Any()

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            stopSelf()
            return START_NOT_STICKY
        }
        address = intent?.getStringExtra(EXTRA_ADDRESS) ?: address
        code = intent?.getStringExtra(EXTRA_CODE) ?: code
        startForegroundNotification()
        val projCode = intent?.getIntExtra(EXTRA_PROJECTION_CODE, 0) ?: 0
        val projData = if (Build.VERSION.SDK_INT >= 33)
            intent?.getParcelableExtra(EXTRA_PROJECTION_DATA, Intent::class.java)
        else @Suppress("DEPRECATION") intent?.getParcelableExtra(EXTRA_PROJECTION_DATA)
        if (projCode != 0 && projData != null && projection == null) {
            try {
                val mgr = getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
                projection = mgr.getMediaProjection(projCode, projData)
                projection?.registerCallback(object : MediaProjection.Callback() {
                    override fun onStop() { stopCapture() }
                }, null)
            } catch (e: Exception) {
                android.util.Log.w("LifeCalendar", "MediaProjection 创建失败: ${e.message}")
            }
        }
        if (controlWs == null && address.isNotEmpty()) connectControl()
        if (intent?.getBooleanExtra(EXTRA_AUTOSTART, false) == true) {
            wantCast = true
            if (clientId.isNotEmpty()) openStream()
        }
        running = this
        return START_NOT_STICKY
    }

    private fun startForegroundNotification() {
        val mgr = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (Build.VERSION.SDK_INT >= 26) {
            mgr.createNotificationChannel(NotificationChannel(
                CHANNEL_ID, "投屏", NotificationManager.IMPORTANCE_LOW))
        }
        val stopIntent = PendingIntent.getService(
            this, 0, Intent(this, CastService::class.java).setAction(ACTION_STOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val notification = Notification.Builder(this, CHANNEL_ID)
            .setContentTitle("人生日历 · 投屏中")
            .setContentText("与电脑保持连接，点按可停止")
            .setSmallIcon(android.R.drawable.stat_notify_sync)
            .setContentIntent(stopIntent)
            .setOngoing(true)
            .build()
        if (Build.VERSION.SDK_INT >= 29) {
            startForeground(NOTIFICATION_ID, notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION)
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
    }

    // ---------------- 控制通道 ----------------

    private fun connectControl() {
        val ws = CastWs("ws://$address/api/cast/hub", object : CastWs.Listener {
            override fun onOpen() {
                controlWs?.sendJson(JSONObject()
                    .put("t", "join").put("code", code)
                    .put("name", "${Build.MANUFACTURER} ${Build.MODEL}"))
            }
            override fun onText(message: String) { handleControl(message) }
            override fun onBinary(data: ByteArray) {}
            override fun onClose(error: String?) {
                controlWs = null
                stopCapture()
                CastOverlay.hide()
                // 掉线后 3 秒重连一次；服务被用户停止时 closed 标志已置位不再重连。
                if (!stopping) Handler(mainLooper).postDelayed({
                    if (!stopping && controlWs == null && address.isNotEmpty()) connectControl()
                }, 3000)
                notifyStatus(error ?: "连接已断开")
            }
        })
        controlWs = ws
        ws.start()
    }

    @Volatile private var stopping = false

    private fun handleControl(message: String) {
        val msg = try { JSONObject(message) } catch (e: Exception) { return }
        when (msg.optString("t")) {
            "joined" -> {
                clientId = msg.optString("id")
                streamToken = msg.optString("token")
                notifyStatus("已连接电脑")
                if (wantCast) openStream()
            }
            "error" -> notifyStatus(msg.optString("error", "连接失败"))
            "allow-control" -> CastOverlay.setControlAllowed(msg.optBoolean("on"))
            "input" -> {
                if (!msg.optBoolean("allow", true)) return
                CastControlService.instance?.handleInput(msg)
            }
            "watching-pc" -> {}
        }
    }

    private fun notifyStatus(text: String) {
        CastBridge.emit("status", JSONObject().put("text", text))
    }

    // ---------------- 帧上传通道 + 采集 ----------------

    /** 开始投屏：未连接时先建控制通道，joined 后自动开帧通道。 */
    fun requestCast() {
        if (projection == null) { notifyStatus("缺少屏幕采集授权，请重新连接"); return }
        wantCast = true
        if (streaming) return
        if (controlWs == null || clientId.isEmpty()) {
            if (controlWs == null && address.isNotEmpty()) connectControl()
            return
        }
        openStream()
    }

    @Volatile private var wantCast = false

    fun isStreaming(): Boolean = streaming

    private fun openStream() {
        if (projection == null || streaming || streamWs != null) return
        val ws = CastWs("ws://$address/api/cast/hub", object : CastWs.Listener {
            override fun onOpen() {
                streamWs?.sendJson(JSONObject().put("t", "join").put("channel", "stream")
                    .put("id", clientId).put("token", streamToken))
            }
            override fun onText(message: String) {
                val msg = try { JSONObject(message) } catch (e: Exception) { return }
                if (msg.optString("t") == "stream-ready") beginCapture()
                else if (msg.optString("t") == "error") notifyStatus("帧通道失败")
            }
            override fun onBinary(data: ByteArray) {}
            override fun onClose(error: String?) {
                streamWs = null
                stopCapture()
            }
        })
        streamWs = ws
        ws.start()
    }

    private fun beginCapture() {
        val proj = projection ?: return
        val wm = getSystemService(Context.WINDOW_SERVICE) as WindowManager
        val metrics = DisplayMetrics()
        @Suppress("DEPRECATION")
        wm.defaultDisplay.getRealMetrics(metrics)
        // 长边压到 1280：手机竖屏 1080x2400 → 576x1280，带宽与编码耗时都减半以上。
        val scale = 1280.0 / maxOf(metrics.widthPixels, metrics.heightPixels)
        captureW = (metrics.widthPixels * minOf(1.0, scale)).toInt() and 1.inv()
        captureH = (metrics.heightPixels * minOf(1.0, scale)).toInt() and 1.inv()
        val reader = ImageReader.newInstance(captureW, captureH, PixelFormat.RGBA_8888, 2)
        imageReader = reader
        val thread = HandlerThread("cast-capture").apply { start() }
        captureThread = thread
        captureHandler = Handler(thread.looper)
        reader.setOnImageAvailableListener({ onFrame() }, captureHandler)
        virtualDisplay = proj.createVirtualDisplay(
            "life-cast", captureW, captureH, metrics.densityDpi,
            DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
            reader.surface, null, captureHandler)
        streaming = true
        controlWs?.sendJson(JSONObject().put("t", "cast-start")
            .put("w", captureW).put("h", captureH))
        notifyStatus("正在投屏到电脑")
        scheduleResend()
    }

    private fun onFrame() {
        val reader = imageReader ?: return
        val image = try { reader.acquireLatestImage() } catch (e: Exception) { null } ?: return
        try {
            val now = System.currentTimeMillis()
            // 目标 ~20fps；上一帧还在发就丢帧，保证不积压不卡顿。
            if (now - lastFrameAt < 45) return
            val ws = streamWs ?: return
            if (!ws.isOpen) return
            val plane = image.planes[0]
            val buffer: ByteBuffer = plane.buffer
            val rowStride = plane.rowStride
            val pixelStride = plane.pixelStride
            val width = image.width
            val height = image.height
            var row = rowBuf
            if (row == null || row.size < rowStride) { row = ByteArray(rowStride); rowBuf = row }
            var pixels = pixelsBuf
            if (pixels == null || pixels.size < width * height) {
                pixels = IntArray(width * height); pixelsBuf = pixels
            }
            for (y in 0 until height) {
                buffer.position(y * rowStride)
                buffer.get(row, 0, minOf(rowStride, buffer.remaining()))
                var idx = y * width
                var x = 0
                while (x < width) {
                    val off = x * pixelStride
                    val r = row[off].toInt() and 0xFF
                    val g = row[off + 1].toInt() and 0xFF
                    val b = row[off + 2].toInt() and 0xFF
                    pixels[idx++] = (0xFF shl 24) or (r shl 16) or (g shl 8) or b
                    x++
                }
            }
            var bmp = bmpBuf
            if (bmp == null || bmp.width != width || bmp.height != height) {
                bmp?.recycle()
                bmp = android.graphics.Bitmap.createBitmap(width, height,
                    android.graphics.Bitmap.Config.ARGB_8888)
                bmpBuf = bmp
            }
            bmp.setPixels(pixels, 0, width, 0, 0, width, height)
            synchronized(frameLock) {
                jpegBuf.reset()
                bmp.compress(android.graphics.Bitmap.CompressFormat.JPEG, 60, jpegBuf)
            }
            val jpeg = jpegBuf.toByteArray()
            val frame = ByteArray(8 + jpeg.size)
            frame[0] = 'L'.code.toByte(); frame[1] = 'C'.code.toByte()
            frame[2] = 'F'.code.toByte(); frame[3] = '1'.code.toByte()
            frame[4] = (width shr 8).toByte(); frame[5] = (width and 0xFF).toByte()
            frame[6] = (height shr 8).toByte(); frame[7] = (height and 0xFF).toByte()
            System.arraycopy(jpeg, 0, frame, 8, jpeg.size)
            lastFrameAt = now
            lastSentFrame = frame
            ws.sendBinary(frame)
        } catch (e: Exception) {
            android.util.Log.w("LifeCalendar", "采帧失败: ${e.message}")
        } finally {
            image.close()
        }
    }

    fun stopCast() {
        wantCast = false
        stopCapture()
        controlWs?.sendJson(JSONObject().put("t", "cast-stop"))
        notifyStatus("已停止投屏")
    }

    private fun stopCapture() {
        streaming = false
        try { virtualDisplay?.release() } catch (_: Exception) {}
        virtualDisplay = null
        try { imageReader?.close() } catch (_: Exception) {}
        imageReader = null
        captureThread?.quitSafely()
        captureThread = null
        captureHandler = null
        streamWs?.close()
        streamWs = null
        rowBuf = null; pixelsBuf = null
        bmpBuf?.recycle(); bmpBuf = null
    }

    override fun onDestroy() {
        stopping = true
        running = null
        stopCapture()
        controlWs?.close()
        controlWs = null
        try { projection?.stop() } catch (_: Exception) {}
        projection = null
        CastOverlay.hide()
        super.onDestroy()
    }
}
