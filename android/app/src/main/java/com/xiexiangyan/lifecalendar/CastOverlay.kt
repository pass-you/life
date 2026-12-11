package com.xiexiangyan.lifecalendar

import android.annotation.SuppressLint
import android.app.Activity
import android.graphics.BitmapFactory
import android.graphics.Color
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.view.inputmethod.EditorInfo
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import org.json.JSONObject
import java.lang.ref.WeakReference

/** 网页 → 投屏原生层的事件推送（状态变化回传给 cast.js）。 */
object CastBridge {
    @Volatile var sink: ((String, JSONObject) -> Unit)? = null

    fun emit(event: String, data: JSONObject) {
        sink?.invoke(event, data)
    }
}

/**
 * 「看电脑」原生浮层：挂在 MainActivity 内容视图上（不申请悬浮窗权限）。
 * 以 ui 角色凭配对码连枢纽，接收电脑屏幕 JPEG 帧；
 * 触摸 = 鼠标（点按左键 / 长按右键 / 拖动按住移动 / 双指滚动），
 * 底部工具条提供键盘输入与返回。电脑侧「允许操作」关闭时只看不控。
 */
object CastOverlay {
    private var activityRef: WeakReference<Activity>? = null
    private var root: FrameLayout? = null
    @Volatile private var ws: CastWs? = null
    private var reconnectRunnable: Runnable? = null
    private var imageView: ImageView? = null
    private var statusView: TextView? = null
    private var controlAllowed = false
    private val mainHandler = Handler(Looper.getMainLooper())
    private var frameW = 0
    private var frameH = 0
    private var decoding = false
    private var pendingFrame: ByteArray? = null

    fun attach(activity: Activity) {
        activityRef = WeakReference(activity)
    }

    fun detach(activity: Activity) {
        if (activityRef?.get() === activity) {
            hide()
            activityRef = null
        }
    }

    val isShowing: Boolean get() = root != null

    fun setControlAllowed(on: Boolean) {
        controlAllowed = on
    }

    @SuppressLint("ClickableViewAccessibility")
    fun show(address: String, code: String, accent: Int) {
        val activity = activityRef?.get() ?: return
        if (root != null) return
        val container = activity.findViewById<ViewGroup>(android.R.id.content)

        val overlay = FrameLayout(activity)
        overlay.setBackgroundColor(Color.parseColor("#1c1719"))
        overlay.isClickable = true  // 吞掉触摸，不落到下层网页

        val image = ImageView(activity)
        image.scaleType = ImageView.ScaleType.FIT_CENTER
        overlay.addView(image, FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        imageView = image

        val status = TextView(activity)
        status.setTextColor(Color.WHITE)
        status.textSize = 13f
        status.text = "正在连接电脑…"
        val statusLp = FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT)
        statusLp.gravity = Gravity.TOP or Gravity.CENTER_HORIZONTAL
        statusLp.topMargin = 24
        overlay.addView(status, statusLp)
        statusView = status

        // 底部工具条：键盘输入 + 关闭
        val bar = LinearLayout(activity)
        bar.orientation = LinearLayout.HORIZONTAL
        bar.gravity = Gravity.CENTER_VERTICAL
        bar.setPadding(24, 12, 24, 12)
        bar.setBackgroundColor(Color.parseColor("#241d20"))
        val input = EditText(activity)
        input.hint = "输入文字发送到电脑…"
        input.setTextColor(Color.WHITE)
        input.setHintTextColor(Color.parseColor("#8a7a80"))
        input.setBackgroundColor(Color.parseColor("#332a2e"))
        input.setPadding(20, 14, 20, 14)
        input.textSize = 13f
        input.imeOptions = EditorInfo.IME_ACTION_SEND
        input.setSingleLine()
        val inputLp = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
        bar.addView(input, inputLp)
        val close = TextView(activity)
        close.text = "退出"
        // hub/桥传来的 accent 是不带 alpha 的 RGB，直接 setTextColor 会全透明不可见。
        close.setTextColor(accent or 0xFF000000.toInt())
        close.textSize = 14f
        close.setPadding(32, 14, 16, 14)
        close.setOnClickListener { hide() }
        bar.addView(close, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        val barLp = FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)
        barLp.gravity = Gravity.BOTTOM
        overlay.addView(bar, barLp)

        input.setOnEditorActionListener { v, actionId, _ ->
            if (actionId == EditorInfo.IME_ACTION_SEND) {
                val text = v.text.toString()
                if (text.isNotEmpty()) {
                    sendInput(JSONObject().put("kind", "text").put("text", text))
                    v.text = ""
                }
                true
            } else false
        }
        // 注意：部分输入法（如 Gboard）拦截回车且不回调 KeyListener，
        // 此时硬件回车/退格转发不生效；文字发送走 IME_ACTION_SEND 不受影响。
        input.setOnKeyListener { _, keyCode, event ->
            if (event.action == KeyEvent.ACTION_DOWN &&
                (keyCode == KeyEvent.KEYCODE_ENTER || keyCode == KeyEvent.KEYCODE_DEL)) {
                sendInput(JSONObject().put("kind", "key")
                    .put("vk", if (keyCode == KeyEvent.KEYCODE_ENTER) 13 else 8).put("down", true))
                sendInput(JSONObject().put("kind", "key")
                    .put("vk", if (keyCode == KeyEvent.KEYCODE_ENTER) 13 else 8).put("down", false))
                keyCode == KeyEvent.KEYCODE_ENTER
            } else false
        }

        // 触摸 → 鼠标：单指按下拖动 = 按住左键移动；长按 = 右键；双指 = 滚轮。
        var downX = 0f; var downY = 0f
        var moved = false; var longPressed = false; var multi = false
        var lastY = 0f
        val longPress = Runnable {
            if (!moved && !multi && controlAllowed) {
                longPressed = true
                sendInput(JSONObject().put("kind", "click").put("button", 2))
            }
        }
        image.setOnTouchListener { v, event ->
            if (frameW <= 0 || frameH <= 0) return@setOnTouchListener true
            val norm = imageNorm(v as ImageView, event.x, event.y)
            when (event.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    downX = event.x; downY = event.y
                    moved = false; longPressed = false; multi = false
                    mainHandler.postDelayed(longPress, 550)
                    if (controlAllowed && norm != null) {
                        sendInput(JSONObject().put("kind", "move").put("x", norm[0]).put("y", norm[1]))
                        sendInput(JSONObject().put("kind", "down").put("button", 0))
                    }
                }
                MotionEvent.ACTION_POINTER_DOWN -> {
                    multi = true
                    mainHandler.removeCallbacks(longPress)
                    lastY = event.getY(event.actionIndex)
                    // 双指滚轮前彻底取消单击/长按状态：清长按标记，避免抬起时补发左键 up。
                    moved = true
                    if (controlAllowed) sendInput(JSONObject().put("kind", "up").put("button", 0))
                }
                MotionEvent.ACTION_MOVE -> {
                    if (multi) {
                        if (event.pointerCount >= 2) {
                            val y = event.getY(0)
                            val dy = y - lastY
                            lastY = y
                            if (controlAllowed && kotlin.math.abs(dy) > 2) {
                                sendInput(JSONObject().put("kind", "wheel")
                                    .put("dy", (dy * 3).toInt()))
                            }
                        }
                    } else {
                        if (kotlin.math.abs(event.x - downX) + kotlin.math.abs(event.y - downY) > 12) {
                            moved = true
                            mainHandler.removeCallbacks(longPress)
                        }
                        if (controlAllowed && norm != null && !longPressed) {
                            sendInput(JSONObject().put("kind", "move")
                                .put("x", norm[0]).put("y", norm[1]))
                        }
                    }
                }
                MotionEvent.ACTION_POINTER_UP -> {
                    if (event.pointerCount <= 2) multi = false
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                    mainHandler.removeCallbacks(longPress)
                    if (controlAllowed && !longPressed) {
                        sendInput(JSONObject().put("kind", "up").put("button", 0))
                    }
                }
            }
            true
        }

        container.addView(overlay, ViewGroup.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        root = overlay

        // 以 ui 角色加入枢纽（凭配对码），订阅电脑屏幕帧；掉线 3 秒自动重连。
        fun connect() {
            if (root == null) return
            // holder 延迟绑定：Kotlin 不允许在 val conn 的初始化表达式里引用 conn 自身。
            var holder: CastWs? = null
            val conn = CastWs("ws://$address/api/cast/hub", object : CastWs.Listener {
                override fun onOpen() {
                    holder?.sendJson(JSONObject().put("t", "join").put("code", code)
                        .put("role", "ui").put("name", "手机观看"))
                    holder?.sendJson(JSONObject().put("t", "watch").put("target", "pc"))
                }
                override fun onText(message: String) {
                    val msg = try { JSONObject(message) } catch (e: Exception) { return }
                    when (msg.optString("t")) {
                        "hello-ack", "state" -> {
                            if (ws !== holder) return
                            controlAllowed = msg.optBoolean("allowControl")
                            mainHandler.post {
                                if (ws !== holder) return@post
                                status.text = if (controlAllowed) "已连接 · 可操作电脑" else "已连接 · 仅观看（电脑端未允许操作）"
                            }
                        }
                        "error" -> mainHandler.post {
                            if (ws === holder) status.text = msg.optString("error", "连接失败")
                        }
                    }
                }
                override fun onBinary(data: ByteArray) { queueFrame(data) }
                override fun onClose(error: String?) {
                    mainHandler.post {
                        if (root == null || ws !== holder) return@post
                        statusView?.visibility = View.VISIBLE
                        statusView?.text = (error ?: "连接已断开") + "，3 秒后重连…"
                        val retry = Runnable { connect() }
                        reconnectRunnable = retry
                        mainHandler.postDelayed(retry, 3000)
                    }
                }
            })
            holder = conn
            ws = conn
            conn.start()
        }
        connect()
    }

    /** 把视图坐标换算成画面归一化坐标（FIT_CENTER 有黑边，需扣除）。 */
    private fun imageNorm(view: ImageView, x: Float, y: Float): DoubleArray? {
        if (frameW <= 0 || frameH <= 0) return null
        val vw = view.width.toFloat(); val vh = view.height.toFloat()
        if (vw <= 0 || vh <= 0) return null
        val scale = minOf(vw / frameW, vh / frameH)
        val dw = frameW * scale; val dh = frameH * scale
        val ox = (vw - dw) / 2; val oy = (vh - dh) / 2
        val nx = ((x - ox) / dw).toDouble().coerceIn(0.0, 1.0)
        val ny = ((y - oy) / dh).toDouble().coerceIn(0.0, 1.0)
        return doubleArrayOf(nx, ny)
    }

    private fun sendInput(payload: JSONObject) {
        ws?.sendJson(payload.put("t", "input").put("target", "pc"))
    }

    /** 解码放后台线程，主线程只贴图；解码期间新帧只保留最新一帧。 */
    private fun queueFrame(data: ByteArray) {
        synchronized(this) {
            pendingFrame = data
            if (decoding) return
            decoding = true
        }
        Thread {
            while (true) {
                val frame = synchronized(this) {
                    val f = pendingFrame
                    pendingFrame = null
                    if (f == null) { decoding = false; return@Thread }
                    f
                }
                try {
                    if (frame.size < 9 || frame[0] != 'L'.code.toByte()) continue
                    frameW = ((frame[4].toInt() and 0xFF) shl 8) or (frame[5].toInt() and 0xFF)
                    frameH = ((frame[6].toInt() and 0xFF) shl 8) or (frame[7].toInt() and 0xFF)
                    val bmp = BitmapFactory.decodeByteArray(frame, 8, frame.size - 8) ?: continue
                    mainHandler.post {
                        imageView?.setImageBitmap(bmp)
                        statusView?.visibility = View.GONE
                    }
                } catch (_: Exception) {}
            }
        }.start()
    }

    fun hide() {
        reconnectRunnable?.let { mainHandler.removeCallbacks(it) }
        reconnectRunnable = null
        // 用户主动退出浮层：通知枢纽停止电脑采集（电脑面板按钮随之复位）。
        // 队列化发送下必须先写完 off 消息再关 socket，否则通知丢失、电脑永久采屏。
        if (root != null) {
            ws?.sendJson(JSONObject().put("t", "watching-pc").put("on", false))
            ws?.closeAfterFlush()
        } else {
            ws?.close()
        }
        ws = null
        val overlay = root
        root = null
        imageView = null
        statusView = null
        frameW = 0; frameH = 0
        if (overlay != null) {
            mainHandler.post {
                (overlay.parent as? ViewGroup)?.removeView(overlay)
            }
        }
    }
}
