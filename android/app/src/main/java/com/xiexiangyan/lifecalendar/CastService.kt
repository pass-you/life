package com.xiexiangyan.lifecalendar

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ContentUris
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.SharedPreferences
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.graphics.Bitmap
import android.graphics.PixelFormat
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.ImageReader
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.HandlerThread
import android.os.IBinder
import android.os.Looper
import android.provider.MediaStore
import android.provider.Settings
import android.telephony.PhoneStateListener
import android.telephony.SmsManager
import android.telephony.TelephonyCallback
import android.telephony.TelephonyManager
import android.util.Base64
import android.util.DisplayMetrics
import android.view.WindowManager
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.util.concurrent.Executors

/**
 * 投屏前台服务：持有枢纽连接（控制 + 帧上传两条 WS）与 MediaProjection。
 * 手机投屏到电脑：ImageReader 采帧 → JPEG → 帧通道；
 * 电脑操作手机：控制通道收到 input 消息 → CastControlService 无障碍手势。
 * 互联扩展（契约 §2–§5）：控制通道另承载剪贴板同步、文件互传（LCTX）、
 * phone-call RPC（照片/短信/通知）与 notify/sms/call 事件上报；
 * 开关持久化在 prefs("cast")，监听器随开关与权限注册/注销。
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

    // ---------------- 互联（剪贴板/文件/RPC/事件） ----------------
    private val prefs: SharedPreferences by lazy { getSharedPreferences("cast", MODE_PRIVATE) }
    private val mainHandler = Handler(Looper.getMainLooper())
    private var ioThread: HandlerThread? = null
    private lateinit var transfer: CastTransfer
    private val rpcExec = Executors.newSingleThreadExecutor()
    @Volatile private var linked = false
    private var lastClipSent: String? = null
    private var pendingClip: String? = null
    private var clipPolling = false
    private var smsReceiver: BroadcastReceiver? = null
    private var phoneListener: Any? = null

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
    // 采帧热路径复用位图：copyPixelsFromBuffer 是原生 memcpy，
    // 免掉每帧数十万像素的 Kotlin 逐点转换（旧实现是操作卡顿主因之一）。
    private var paddedBmp: android.graphics.Bitmap? = null
    private var bmpBuf: android.graphics.Bitmap? = null
    private var bmpCanvas: android.graphics.Canvas? = null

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
        if (ioThread == null) {
            ioThread = HandlerThread("cast-io").apply { start() }
            val io = Handler(ioThread!!.looper)
            transfer = CastTransfer(this, io, object : CastTransfer.Link {
                override fun sendJson(obj: JSONObject) {
                    if (isLinked()) controlWs?.sendJson(obj)
                }
                override fun sendBinary(data: ByteArray) {
                    if (isLinked()) controlWs?.sendBinary(data)
                }
                override val isOpen: Boolean get() = isLinked()
            })
        }
        val projCode = intent?.getIntExtra(EXTRA_PROJECTION_CODE, 0) ?: 0
        val projData = if (Build.VERSION.SDK_INT >= 33)
            intent?.getParcelableExtra(EXTRA_PROJECTION_DATA, Intent::class.java)
        else @Suppress("DEPRECATION") intent?.getParcelableExtra(EXTRA_PROJECTION_DATA)
        if (projCode != 0 && projData != null && projection == null) {
            try {
                val mgr = getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
                projection = mgr.getMediaProjection(projCode, projData)
                projection?.registerCallback(object : MediaProjection.Callback() {
                    override fun onStop() {
                        // 授权被系统/用户撤销：stop 并置空 projection，否则下次 requestCast
                        // 仍判有授权，在失效投影上 createVirtualDisplay 抛 IllegalStateException。
                        val proj = projection
                        projection = null
                        try { proj?.stop() } catch (_: Exception) {}
                        stopCapture()
                        notifyStatus("采集授权已失效，请重新发起")
                    }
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
                    .put("t", "join").put("code", code).put("native", true)
                    .put("name", "${Build.MANUFACTURER} ${Build.MODEL}"))
            }
            override fun onText(message: String) { handleControl(message) }
            override fun onBinary(data: ByteArray) { handleControlBinary(data) }
            override fun onClose(error: String?) {
                controlWs = null
                stopCapture()
                cancelTransfers()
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
                linked = true
                notifyStatus("已连接电脑")
                sendCaps()
                applyListeners()
                // 通知监听器可能早已启用：补发未连接期间缓存的通知事件。
                CastNotifyListener.drainPending().forEach { sendEvent(it) }
                startClipPoll()
                if (wantCast) openStream()
            }
            "error" -> notifyStatus(msg.optString("error", "连接失败"))
            "input" -> {
                val ctl = CastControlService.instance
                if (ctl != null) ctl.handleInput(msg)
                else {
                    // 无障碍未启用（或被系统自动关闭）：回执电脑显示开启引导，不再静默丢弃。
                    val now = System.currentTimeMillis()
                    if (now - lastInputDeniedAt >= 1000) {
                        lastInputDeniedAt = now
                        controlWs?.sendJson(JSONObject().put("t", "input-denied"))
                    }
                }
            }
            "watching-pc" -> {
                // 电脑页面「把电脑投给手机」：自动开/关本机的电脑画面浮层。
                val on = msg.optBoolean("on")
                val accent = msg.optInt("accent", 0xE26A8D)
                mainHandler.post {
                    if (on) {
                        if (!CastOverlay.isShowing) CastOverlay.show(address, code, accent)
                    } else {
                        CastOverlay.hide()
                    }
                }
            }
            "clip" -> onRemoteClip(msg)
            "phone-call" -> dispatchRpc(msg)
            "file-begin" -> if (msg.optString("to") == "phone") transfer.onBegin(msg)
            "file-end" -> transfer.onEnd(msg)
            "file-cancel" -> transfer.onCancel(msg.optString("id"))
            "file-accept" -> transfer.onAccept(msg.optString("id"))
            "file-progress", "file-done" -> {}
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
        synchronized(frameLock) {
            // 判空-创建-赋值加锁：joined（WS 读线程）与 requestCast（桥线程）并发
            // 进入时只建一条帧通道，防止双通道。
            if (projection == null || streaming || streamWs != null) return
            val ws = CastWs("ws://$address/api/cast/hub", object : CastWs.Listener {
                override fun onOpen() {
                    streamWs?.sendJson(JSONObject().put("t", "join").put("channel", "stream")
                        .put("id", clientId).put("token", streamToken))
                }
                override fun onText(message: String) {
                    val msg = try { JSONObject(message) } catch (e: Exception) { return }
                    if (msg.optString("t") == "stream-ready") {
                        // 采集启动收敛到主线程，与 stopCapture 串行，杜绝采/停并发。
                        mainHandler.post { beginCapture() }
                    }
                    else if (msg.optString("t") == "error") notifyStatus("帧通道失败")
                }
                override fun onBinary(data: ByteArray) {}
                override fun onClose(error: String?) {
                    streamWs = null
                    mainHandler.post { stopCapture() }
                }
            })
            streamWs = ws
            ws.start()
        }
    }

    private fun beginCapture() {
        // 仅主线程调用（stream-ready 经 mainHandler 转发），与 stopCapture 串行。
        val proj = projection ?: return
        if (stopping) return   // 服务已停止：丢弃断线前排队的 stream-ready，不再起采集
        if (streaming || captureHandler != null) return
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
        try {
            virtualDisplay = proj.createVirtualDisplay(
                "life-cast", captureW, captureH, metrics.densityDpi,
                DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
                reader.surface, null, captureHandler)
        } catch (e: Exception) {
            // 授权已失效等：清理半成品采集资源并提示重新发起，不让异常逃逸到 WS 读线程。
            android.util.Log.w("LifeCalendar", "创建虚拟屏失败: ${e.message}")
            projection = null
            try { proj.stop() } catch (_: Exception) {}
            stopCapture()
            notifyStatus("采集授权已失效，请重新发起")
            return
        }
        streaming = true
        controlWs?.sendJson(JSONObject().put("t", "cast-start")
            .put("w", captureW).put("h", captureH))
        notifyStatus("正在投屏到电脑")
        scheduleResend()
    }

    private fun onFrame() {
        val reader = imageReader ?: return
        if (!streaming) return   // 停采后不再建/复用位图，避免与清理回收竞态
        val image = try { reader.acquireLatestImage() } catch (e: Exception) { null } ?: return
        try {
            val now = System.currentTimeMillis()
            // 目标 ~30fps；上一帧还在发就丢帧，保证不积压不卡顿。
            if (now - lastFrameAt < 30) return
            val ws = streamWs ?: return
            if (!ws.isOpen) return
            val plane = image.planes[0]
            val buffer: ByteBuffer = plane.buffer
            val rowStride = plane.rowStride
            val pixelStride = plane.pixelStride
            val width = image.width
            val height = image.height
            // RGBA_8888 的字节序与 Bitmap ARGB_8888 原生内存一致：
            // 按行距整块拷入（含右侧 padding），再原生裁掉 padding，全程无逐像素循环。
            val paddedW = rowStride / pixelStride
            var padded = paddedBmp
            if (padded == null || padded.width != paddedW || padded.height != height) {
                padded?.recycle()
                padded = android.graphics.Bitmap.createBitmap(paddedW, height,
                    android.graphics.Bitmap.Config.ARGB_8888)
                paddedBmp = padded
            }
            buffer.rewind()
            padded.copyPixelsFromBuffer(buffer)
            var src = padded
            if (paddedW != width) {
                var bmp = bmpBuf
                if (bmp == null || bmp.width != width || bmp.height != height) {
                    bmp?.recycle()
                    bmp = android.graphics.Bitmap.createBitmap(width, height,
                        android.graphics.Bitmap.Config.ARGB_8888)
                    bmpBuf = bmp
                    bmpCanvas = android.graphics.Canvas(bmp)
                }
                bmpCanvas?.drawBitmap(padded, 0f, 0f, null)
                src = bmp
            }
            synchronized(frameLock) {
                jpegBuf.reset()
                src.compress(android.graphics.Bitmap.CompressFormat.JPEG, 60, jpegBuf)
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
        // 与 beginCapture 同收敛到主线程：WS 读线程（onStop/onClose）与桥线程
        // 调用时转 post，杜绝停/采并发（recycle 撞上正在压缩的 Bitmap）。
        if (Looper.myLooper() != Looper.getMainLooper()) {
            mainHandler.post { stopCapture() }
            return
        }
        streaming = false
        try { virtualDisplay?.release() } catch (_: Exception) {}
        virtualDisplay = null
        streamWs?.close()
        streamWs = null
        val handler = captureHandler
        val reader = imageReader
        val thread = captureThread
        // 位图引用当场取走并置空字段：清理 lambda 只回收本次会话的位图。
        // 旧实现 lambda 执行时才读字段——断线 3 秒重连后新会话已复用同一字段，
        // 旧清理会把新会话正在用的位图 recycle 掉（原生层 SIGSEGV，整个 App 被杀）。
        val padded = paddedBmp
        val buf = bmpBuf
        imageReader = null
        captureHandler = null
        captureThread = null
        paddedBmp = null
        bmpBuf = null
        bmpCanvas = null
        if (handler != null) {
            // reader 关闭、位图 recycle 全部 post 到采集线程：与 onFrame 的
            // copyPixelsFromBuffer/compress 串行，防 use-after-recycle 崩溃。
            // quitSafely 会先执行完本任务再退出，不会丢清理。
            handler.post {
                try { reader?.close() } catch (_: Exception) {}
                padded?.recycle()
                buf?.recycle()
            }
            thread?.quitSafely()
        } else {
            try { reader?.close() } catch (_: Exception) {}
            padded?.recycle()
            buf?.recycle()
        }
    }

    override fun onDestroy() {
        stopping = true
        running = null
        shutdownLink()
        stopCapture()
        controlWs?.close()
        controlWs = null
        try { projection?.stop() } catch (_: Exception) {}
        projection = null
        CastOverlay.hide()
        super.onDestroy()
    }

    // ---------------- 互联：连接状态与事件 ----------------

    /** 控制通道已 joined（事件/传输只在此状态下发出）。 */
    fun isLinked(): Boolean = linked && controlWs?.isOpen == true

    /** phone→hub 事件（notify/sms/call）：统一补 ts。 */
    fun sendEvent(event: JSONObject) {
        if (!isLinked()) return
        if (!event.has("ts")) event.put("ts", System.currentTimeMillis())
        controlWs?.sendJson(event)
    }

    /** 互联功能当前开关+就绪状态快照（MainActivity cast_info 用）。 */
    fun capsSnapshot(): JSONObject = buildCaps()

    private fun shutdownLink() {
        linked = false
        mainHandler.removeCallbacksAndMessages(null)
        clipPolling = false
        unregisterListeners()
        if (::transfer.isInitialized) transfer.cancelAll()
        ioThread?.quitSafely()
        ioThread = null
        rpcExec.shutdown()
    }

    private fun cancelTransfers() {
        linked = false
        if (::transfer.isInitialized) transfer.cancelAll()
    }

    private fun handleControlBinary(data: ByteArray) {
        // LCTX：b'LCTX' + id(8 ASCII hex) + u32be seq + payload；seq 由 hub 保序，落盘按到达序。
        if (data.size < 16) return
        if (data[0] != 'L'.code.toByte() || data[1] != 'C'.code.toByte() ||
            data[2] != 'T'.code.toByte() || data[3] != 'X'.code.toByte()) return
        val id = String(data, 4, 8, Charsets.US_ASCII)
        transfer.onChunk(id, data.copyOfRange(16, data.size))
    }

    // ---------------- 互联：caps 与开关 ----------------

    private fun flag(name: String): Boolean = prefs.getBoolean("cast_$name", false)

    private fun granted(perm: String): Boolean =
        checkSelfPermission(perm) == PackageManager.PERMISSION_GRANTED

    private fun photosPerm(): String =
        if (Build.VERSION.SDK_INT >= 33) Manifest.permission.READ_MEDIA_IMAGES
        else Manifest.permission.READ_EXTERNAL_STORAGE

    private fun notifyReady(): Boolean =
        CastNotifyListener.instance != null ||
            Settings.Secure.getString(contentResolver, "enabled_notification_listeners")
                ?.contains(packageName) == true

    @Volatile private var lastInputDeniedAt = 0L

    private fun buildCaps(): JSONObject = JSONObject()
        .put("notify", flag("notify")).put("sms", flag("sms"))
        .put("call", flag("call")).put("clip", flag("clip"))
        .put("photos", flag("photos")).put("smsSend", flag("smsSend"))
        .put("notifyReady", notifyReady())
        .put("smsReady", granted(Manifest.permission.RECEIVE_SMS))
        .put("callReady", granted(Manifest.permission.READ_PHONE_STATE))
        .put("photosReady", granted(photosPerm()))
        .put("controlReady", controlReady())

    /** 权限/监听器就绪状态变化（含系统设置侧启用通知使用权）时刷新 caps。 */
    fun refreshCaps() = sendCaps()

    private fun sendCaps() {
        if (!isLinked()) return
        controlWs?.sendJson(JSONObject().put("t", "phone-caps").put("caps", buildCaps()))
    }

    /** set-flags：持久化 → 重建监听器 → 回结果并更新 caps。 */
    private fun applyFlags(req: String, args: JSONObject) {
        val edit = prefs.edit()
        for (k in arrayOf("notify", "sms", "call", "clip", "photos", "smsSend")) {
            if (args.has(k)) edit.putBoolean("cast_$k", args.optBoolean(k))
        }
        edit.apply()
        applyListeners()
        if (flag("clip")) startClipPoll()
        rpcResult(req, true, JSONObject())
        sendCaps()
    }

    /** 按开关+权限注册/注销监听（幂等，可在主线程反复调用）。 */
    private fun applyListeners() {
        val wantSms = flag("sms") && granted(Manifest.permission.RECEIVE_SMS)
        if (wantSms && smsReceiver == null) {
            val r = object : BroadcastReceiver() {
                override fun onReceive(context: Context?, intent: Intent?) {
                    if (intent?.action != "android.provider.Telephony.SMS_RECEIVED") return
                    try {
                        val msgs = android.provider.Telephony.Sms.Intents.getMessagesFromIntent(intent)
                        if (msgs.isNullOrEmpty()) return
                        // 长短信分片合并为一条事件。
                        val body = StringBuilder()
                        for (m in msgs) body.append(m.messageBody ?: "")
                        sendEvent(JSONObject().put("t", "event").put("kind", "sms")
                            .put("addr", msgs[0].originatingAddress ?: "")
                            .put("body", body.toString())
                            .put("ts", msgs[0].timestampMillis)
                            .put("dir", "in"))
                    } catch (e: Exception) {
                        android.util.Log.w("LifeCalendar", "短信解析失败: ${e.message}")
                    }
                }
            }
            try {
                if (Build.VERSION.SDK_INT >= 33) {
                    registerReceiver(r,
                        IntentFilter("android.provider.Telephony.SMS_RECEIVED"),
                        Context.RECEIVER_EXPORTED)
                } else {
                    registerReceiver(r, IntentFilter("android.provider.Telephony.SMS_RECEIVED"))
                }
                smsReceiver = r
            } catch (e: Exception) {
                android.util.Log.w("LifeCalendar", "短信监听注册失败: ${e.message}")
            }
        } else if (!wantSms && smsReceiver != null) {
            try { unregisterReceiver(smsReceiver!!) } catch (_: Exception) {}
            smsReceiver = null
        }
        val tm = getSystemService(Context.TELEPHONY_SERVICE) as TelephonyManager
        val wantCall = flag("call") && granted(Manifest.permission.READ_PHONE_STATE)
        if (wantCall && phoneListener == null) {
            try {
                if (Build.VERSION.SDK_INT >= 31) {
                    val cb = object : TelephonyCallback(), TelephonyCallback.CallStateListener {
                        override fun onCallStateChanged(state: Int) { emitCallState(tm, state) }
                    }
                    tm.registerTelephonyCallback(mainExecutor, cb)
                    phoneListener = cb
                } else {
                    @Suppress("DEPRECATION")
                    val l = object : PhoneStateListener() {
                        @Deprecated("Deprecated in Java")
                        override fun onCallStateChanged(state: Int, phoneNumber: String?) {
                            emitCallState(tm, state, phoneNumber)
                        }
                    }
                    @Suppress("DEPRECATION")
                    tm.listen(l, PhoneStateListener.LISTEN_CALL_STATE)
                    phoneListener = l
                }
            } catch (e: Exception) {
                android.util.Log.w("LifeCalendar", "电话监听注册失败: ${e.message}")
            }
        } else if (!wantCall && phoneListener != null) {
            try {
                if (Build.VERSION.SDK_INT >= 31) {
                    tm.unregisterTelephonyCallback(phoneListener as TelephonyCallback)
                } else {
                    @Suppress("DEPRECATION")
                    tm.listen(phoneListener as PhoneStateListener, PhoneStateListener.LISTEN_NONE)
                }
            } catch (_: Exception) {}
            phoneListener = null
        }
    }

    private fun unregisterListeners() {
        smsReceiver?.let { try { unregisterReceiver(it) } catch (_: Exception) {} }
        smsReceiver = null
        val l = phoneListener ?: return
        phoneListener = null
        try {
            val tm = getSystemService(Context.TELEPHONY_SERVICE) as TelephonyManager
            if (Build.VERSION.SDK_INT >= 31) tm.unregisterTelephonyCallback(l as TelephonyCallback)
            else {
                @Suppress("DEPRECATION")
                tm.listen(l as PhoneStateListener, PhoneStateListener.LISTEN_NONE)
            }
        } catch (_: Exception) {}
    }

    private fun emitCallState(tm: TelephonyManager, state: Int, number: String? = null) {
        if (!flag("call")) return
        val s = when (state) {
            TelephonyManager.CALL_STATE_RINGING -> "ringing"
            TelephonyManager.CALL_STATE_OFFHOOK -> "offhook"
            else -> "idle"
        }
        // Android 12+ 回调不带号码，incomingNumber 需 READ_CALL_LOG（未申请）：如实留空。
        val num = number ?: ""
        sendEvent(JSONObject().put("t", "event").put("kind", "call")
            .put("state", s).put("number", num))
    }

    // ---------------- 互联：剪贴板 ----------------

    private val clipTick = object : Runnable {
        override fun run() {
            if (!clipPolling) return
            pollClipboard()
            mainHandler.postDelayed(this, 1000)
        }
    }

    private fun startClipPoll() {
        if (clipPolling) return
        clipPolling = true
        mainHandler.post(clipTick)
    }

    private fun pollClipboard() {
        if (!isLinked() || !flag("clip")) return
        // Android 10+ 仅前台可读系统剪贴板；MainActivity 生命周期标志判定。
        if (!MainActivity.foreground) return
        val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        val text = try {
            cm.primaryClip?.takeIf { it.itemCount > 0 }
                ?.getItemAt(0)?.coerceToText(this)?.toString()
        } catch (e: Exception) { null } ?: return
        if (text.isEmpty() || text == lastClipSent) return
        lastClipSent = text
        controlWs?.sendJson(JSONObject().put("t", "clip-set")
            .put("text", if (text.length > 256 * 1024) text.substring(0, 256 * 1024) else text))
    }

    private fun onRemoteClip(msg: JSONObject) {
        if (msg.optString("origin") != "pc") return
        val text = msg.optString("text")
        if (text.isEmpty()) return
        // 记录已发送值：写入系统剪贴板后下一轮轮询不会再回传（防回声）。
        lastClipSent = text
        if (MainActivity.foreground) writeClipboard(text) else pendingClip = text
    }

    private fun writeClipboard(text: String) {
        try {
            val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
            cm.setPrimaryClip(ClipData.newPlainText("人生日历", text))
        } catch (e: Exception) {
            android.util.Log.w("LifeCalendar", "写剪贴板失败: ${e.message}")
        }
    }

    /** MainActivity onResume 调用：补写后台期间收到的剪贴板并立即轮询一次。 */
    fun onAppForeground() {
        pendingClip?.let { writeClipboard(it); pendingClip = null }
        mainHandler.post { pollClipboard() }
    }

    // ---------------- 互联：RPC（phone-call） ----------------

    private fun rpcResult(req: String, ok: Boolean, data: JSONObject? = null, error: String? = null) {
        if (req.isEmpty() || !isLinked()) return
        val msg = JSONObject().put("t", "phone-result").put("req", req).put("ok", ok)
        if (data != null) msg.put("data", data)
        if (error != null) msg.put("error", error)
        controlWs?.sendJson(msg)
    }

    private fun dispatchRpc(msg: JSONObject) {
        val req = msg.optString("req")
        val method = msg.optString("method")
        val args = msg.optJSONObject("args") ?: JSONObject()
        if (method == "set-flags") { applyFlags(req, args); return }
        if (method == "control-setup") { controlSetup(req); return }
        // 照片查询/文件打开等磁盘与网络 IO 不占 WS 读线程。
        rpcExec.execute {
            try {
                when (method) {
                    "photos-list" -> photosList(req, args)
                    "photo-get" -> photoGet(req, args)
                    "photos-backup" -> photosBackup(req, args)
                    "sms-send" -> smsSend(req, args)
                    "notify-dismiss" -> notifyOp(req, "dismiss", args)
                    "notify-open" -> notifyOp(req, "open", args)
                    "notify-action" -> notifyOp(req, "action", args)
                    else -> rpcResult(req, false, error = "不支持的方法：$method")
                }
            } catch (e: Exception) {
                rpcResult(req, false, error = "执行失败：${e.message}")
            }
        }
    }

    /** 电脑端「开启手机操控」引导：前台直接打开无障碍设置；后台发通知拉回再打开。 */
    private fun controlSetup(req: String) {
        if (controlReady()) { rpcResult(req, true); return }
        mainHandler.post {
            if (MainActivity.foreground) {
                try {
                    startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                } catch (e: Exception) {
                    rpcResult(req, false, error = "无法打开无障碍设置：${e.message}")
                    return@post
                }
            } else {
                val mgr = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
                if (Build.VERSION.SDK_INT >= 26) {
                    mgr.createNotificationChannel(NotificationChannel(
                        "cast-invite", "互联邀请", NotificationManager.IMPORTANCE_HIGH))
                }
                val intent = Intent(this, MainActivity::class.java).apply {
                    flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP
                    putExtra("castControlSetup", true)
                }
                val pi = PendingIntent.getActivity(this, 2, intent,
                    PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
                val builder = if (Build.VERSION.SDK_INT >= 26)
                    Notification.Builder(this, "cast-invite")
                else @Suppress("DEPRECATION") Notification.Builder(this)
                mgr.notify(46, builder
                    .setContentTitle("电脑请求操作手机")
                    .setContentText("点按启用「人生日历」无障碍服务，启用后电脑即可操作手机")
                    .setSmallIcon(android.R.drawable.stat_notify_sync)
                    .setContentIntent(pi)
                    .setAutoCancel(true)
                    .build())
            }
            rpcResult(req, true)
        }
    }

    private fun photosList(req: String, args: JSONObject) {
        if (!granted(photosPerm())) {
            rpcResult(req, false, error = "未授予照片读取权限，请在手机上允许后重试"); return
        }
        val offset = args.optInt("offset", 0).coerceAtLeast(0)
        val limit = args.optInt("limit", 50).coerceIn(1, 200)
        val proj = arrayOf(MediaStore.Images.Media._ID,
            MediaStore.Images.Media.DISPLAY_NAME, MediaStore.Images.Media.SIZE,
            MediaStore.Images.Media.WIDTH, MediaStore.Images.Media.HEIGHT,
            MediaStore.Images.Media.DATE_ADDED)
        val total: Int
        val items = JSONArray()
        try {
            total = contentResolver.query(MediaStore.Images.Media.EXTERNAL_CONTENT_URI,
                arrayOf(MediaStore.Images.Media._ID), null, null, null)?.use { it.count } ?: 0
            val sortOrder = "${MediaStore.Images.Media.DATE_ADDED} DESC"
            val cursor = if (Build.VERSION.SDK_INT >= 26) {
                val bundle = Bundle().apply {
                    putString(android.content.ContentResolver.QUERY_ARG_SQL_SORT_ORDER, sortOrder)
                    putInt(android.content.ContentResolver.QUERY_ARG_LIMIT, limit)
                    putInt(android.content.ContentResolver.QUERY_ARG_OFFSET, offset)
                }
                contentResolver.query(MediaStore.Images.Media.EXTERNAL_CONTENT_URI,
                    proj, bundle, null)
            } else {
                contentResolver.query(MediaStore.Images.Media.EXTERNAL_CONTENT_URI,
                    proj, null, null, "$sortOrder LIMIT $limit OFFSET $offset")
            }
            cursor?.use { c ->
                while (c.moveToNext()) {
                    val id = c.getLong(0)
                    val uri = ContentUris.withAppendedId(
                        MediaStore.Images.Media.EXTERNAL_CONTENT_URI, id)
                    items.put(JSONObject()
                        .put("id", id.toString())
                        .put("name", c.getString(1) ?: "")
                        .put("size", c.getLong(2))
                        .put("w", c.getInt(3)).put("h", c.getInt(4))
                        .put("ts", c.getLong(5) * 1000)
                        .put("thumb", thumb96(uri)))
                }
            }
        } catch (e: SecurityException) {
            rpcResult(req, false, error = "系统未授权读取照片"); return
        }
        rpcResult(req, true, JSONObject().put("total", total).put("items", items))
    }

    /** 96px JPEG q60 缩略图（base64，无 data: 前缀）；失败返回空串不拖垮整页。 */
    private fun thumb96(uri: Uri): String {
        return try {
            val bmp = if (Build.VERSION.SDK_INT >= 29) {
                contentResolver.loadThumbnail(uri, android.util.Size(96, 96), null)
            } else {
                val id = ContentUris.parseId(uri)
                @Suppress("DEPRECATION")
                MediaStore.Images.Thumbnails.getThumbnail(
                    contentResolver, id, MediaStore.Images.Thumbnails.MINI_KIND, null)
                    ?.let { scaleTo96(it) }
            } ?: return ""
            val out = ByteArrayOutputStream(8 * 1024)
            bmp.compress(Bitmap.CompressFormat.JPEG, 60, out)
            if (bmp.width > 96 || bmp.height > 96) bmp.recycle()
            Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP)
        } catch (e: Exception) { "" }
    }

    private fun scaleTo96(src: Bitmap): Bitmap {
        val scale = 96.0 / maxOf(src.width, src.height)
        if (scale >= 1.0) return src
        val w = maxOf(1, (src.width * scale).toInt())
        val h = maxOf(1, (src.height * scale).toInt())
        val dst = Bitmap.createScaledBitmap(src, w, h, true)
        if (dst !== src) src.recycle()
        return dst
    }

    private fun imageUri(idStr: String): Uri? {
        val id = idStr.toLongOrNull() ?: return null
        return ContentUris.withAppendedId(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, id)
    }

    private fun photoGet(req: String, args: JSONObject) {
        if (!granted(photosPerm())) {
            rpcResult(req, false, error = "未授予照片读取权限"); return
        }
        val uri = imageUri(args.optString("id"))
        if (uri == null) { rpcResult(req, false, error = "照片 id 不合法"); return }
        val meta = queryImageMeta(uri)
        if (meta == null) { rpcResult(req, false, error = "找不到照片"); return }
        // 原图经 file-begin(to=ui, req) 走 LCTX；结果先回 ok，页面等 Blob。
        transfer.send(meta.first, meta.second, "image/jpeg", "ui", req = req) {
            contentResolver.openInputStream(uri)
        }
        rpcResult(req, true, JSONObject())
    }

    private fun photosBackup(req: String, args: JSONObject) {
        if (!granted(photosPerm())) {
            rpcResult(req, false, error = "未授予照片读取权限"); return
        }
        val ids = args.optJSONArray("ids")
        if (ids == null || ids.length() == 0) {
            rpcResult(req, false, error = "未选择照片"); return
        }
        var count = 0
        for (i in 0 until ids.length()) {
            val uri = imageUri(ids.optString(i)) ?: continue
            val meta = queryImageMeta(uri) ?: continue
            transfer.send(meta.first, meta.second, "image/jpeg", "pc", dir = "photos") {
                contentResolver.openInputStream(uri)
            }
            count++
        }
        rpcResult(req, true, JSONObject().put("count", count))
    }

    private fun queryImageMeta(uri: Uri): Pair<String, Long>? {
        return try {
            contentResolver.query(uri, arrayOf(MediaStore.Images.Media.DISPLAY_NAME,
                MediaStore.Images.Media.SIZE), null, null, null)?.use { c ->
                if (c.moveToFirst())
                    (c.getString(0) ?: "photo.jpg") to c.getLong(1)
                else null
            }
        } catch (e: Exception) { null }
    }

    private fun smsSend(req: String, args: JSONObject) {
        if (!flag("smsSend")) {
            rpcResult(req, false, error = "手机未开启「允许电脑发短信」开关"); return
        }
        if (!granted(Manifest.permission.SEND_SMS)) {
            rpcResult(req, false, error = "未授予发送短信权限"); return
        }
        val to = args.optString("to").trim()
        val text = args.optString("text")
        if (to.isEmpty() || text.isEmpty()) {
            rpcResult(req, false, error = "号码或内容为空"); return
        }
        try {
            val sm = if (Build.VERSION.SDK_INT >= 31)
                getSystemService(SmsManager::class.java)
            else @Suppress("DEPRECATION") SmsManager.getDefault()
            val parts = sm.divideMessage(text)
            if (parts.size > 1) sm.sendMultipartTextMessage(to, null, parts, null, null)
            else sm.sendTextMessage(to, null, text, null, null)
            // 发送成功没有系统回执可等（sentIntent 未挂）：如实记为已提交发送。
            sendEvent(JSONObject().put("t", "event").put("kind", "sms")
                .put("addr", to).put("body", text).put("dir", "out"))
            rpcResult(req, true, JSONObject())
        } catch (e: Exception) {
            rpcResult(req, false, error = "短信发送失败：${e.message}")
        }
    }

    private fun notifyOp(req: String, op: String, args: JSONObject) {
        if (!notifyReady()) {
            rpcResult(req, false, error = "未授予通知使用权，请在手机系统设置中开启"); return
        }
        val key = args.optString("key")
        val ok = when (op) {
            "dismiss" -> CastNotifyListener.dismiss(key)
            "open" -> CastNotifyListener.open(key)
            else -> CastNotifyListener.action(key, args.optInt("idx", -1))
        }
        if (ok) rpcResult(req, true, JSONObject())
        else rpcResult(req, false, error = "通知已失效或该操作不可用")
    }
}
