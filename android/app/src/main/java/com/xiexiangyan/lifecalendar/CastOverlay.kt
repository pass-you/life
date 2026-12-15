package com.xiexiangyan.lifecalendar

import android.annotation.SuppressLint
import android.app.Activity
import android.content.pm.ActivityInfo
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Matrix
import android.graphics.Paint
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
import android.widget.HorizontalScrollView
import android.widget.LinearLayout
import android.widget.TextView
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import org.json.JSONObject
import java.lang.ref.WeakReference
import kotlin.math.abs
import kotlin.math.hypot
import kotlin.math.roundToInt

/** 网页 → 投屏原生层的事件推送（状态变化回传给 cast.js）。 */
object CastBridge {
    @Volatile var sink: ((String, JSONObject) -> Unit)? = null

    fun emit(event: String, data: JSONObject) {
        sink?.invoke(event, data)
    }
}

/**
 * 「看电脑」原生浮层：挂在 MainActivity 内容视图上（不申请悬浮窗权限）。
 * 以 ui 角色凭配对码连枢纽，接收电脑屏幕 JPEG 帧。
 *
 * 手势借鉴 RustDesk 触屏模式：画面变换与鼠标操作分离——
 *   单指点按 = 左键；单指按住拖动 = 按住左键拖动；长按 = 右键；
 *   双指捏合 = 缩放画面 + 平移（放大后单指照常精准点击）；
 *   双指平行滑动 = 未放大时滚轮（竖滑上下滚、横滑左右滚），已放大时平移画面。
 *   不用三指手势：会触发手机系统三指命令（截屏/分屏）造成冲突。
 * 显示：沉浸式全屏（隐藏状态栏/导航栏）+ 默认横屏铺满 16:9 画面，可切回竖屏；
 * 工具条可收起，提供 键盘/手势说明/缩放/适应/1:1/旋转/退出。
 * 凭配对码连接即可操作电脑（无需额外确认开关）。
 */
object CastOverlay {
    private var activityRef: WeakReference<Activity>? = null
    private var root: FrameLayout? = null
    @Volatile private var ws: CastWs? = null
    private var reconnectRunnable: Runnable? = null
    private var screenView: View? = null
    private var statusView: TextView? = null
    private var zoomLabel: TextView? = null
    private var rotateBtn: TextView? = null
    private val mainHandler = Handler(Looper.getMainLooper())
    @Volatile private var frameW = 0
    @Volatile private var frameH = 0
    @Volatile private var bitmap: Bitmap? = null
    private var decoding = false
    private var pendingFrame: ByteArray? = null

    // 画面变换（仅主线程读写）：zoom 相对「适应窗口」倍率，pan 为视图像素偏移。
    private var zoom = 1f
    private var panX = 0f
    private var panY = 0f
    private val drawMatrix = Matrix()
    private val drawPaint = Paint(Paint.FILTER_BITMAP_FLAG)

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

    private fun fitScale(): Float {
        val v = screenView ?: return 1f
        if (frameW <= 0 || frameH <= 0 || v.width <= 0 || v.height <= 0) return 1f
        return minOf(v.width.toFloat() / frameW, v.height.toFloat() / frameH)
    }

    /** [scale, offsetX, offsetY]：画面在视图里的实际缩放与左上角。 */
    private fun imageRect(): FloatArray? {
        val v = screenView ?: return null
        if (frameW <= 0 || frameH <= 0 || v.width <= 0 || v.height <= 0) return null
        val s = fitScale() * zoom
        val ox = (v.width - frameW * s) / 2 + panX
        val oy = (v.height - frameH * s) / 2 + panY
        return floatArrayOf(s, ox, oy)
    }

    private fun clampPan() {
        val v = screenView ?: return
        val s = fitScale() * zoom
        val maxPanX = maxOf(0f, (frameW * s - v.width) / 2)
        val maxPanY = maxOf(0f, (frameH * s - v.height) / 2)
        panX = panX.coerceIn(-maxPanX, maxPanX)
        panY = panY.coerceIn(-maxPanY, maxPanY)
    }

    private fun refreshTransform() {
        clampPan()
        zoomLabel?.text = ((fitScale() * zoom * 100).roundToInt()).toString() + "%"
        screenView?.invalidate()
    }

    /** 以视图点 (cx, cy) 为锚点缩放：锚点下的画面内容保持不动。 */
    private fun zoomAt(cx: Float, cy: Float, factor: Float) {
        val rect = imageRect() ?: return
        val fit = fitScale()
        val minZoom = minOf(1f, 1f / fit)
        val ix = (cx - rect[1]) / rect[0]
        val iy = (cy - rect[2]) / rect[0]
        zoom = (zoom * factor).coerceIn(minZoom, 12f)
        val v = screenView ?: return
        val s = fit * zoom
        panX = cx - ix * s - (v.width - frameW * s) / 2
        panY = cy - iy * s - (v.height - frameH * s) / 2
        refreshTransform()
    }

    private fun resetView() {
        zoom = 1f; panX = 0f; panY = 0f
        refreshTransform()
    }

    /** 1:1：画面像素与屏幕像素一一对应（看小字最清晰）。 */
    private fun nativeScale() {
        screenView ?: return
        val fit = fitScale()
        zoom = (1f / fit).coerceIn(minOf(1f, 1f / fit), 12f)
        panX = 0f; panY = 0f
        refreshTransform()
    }

    /** 视图坐标 → 画面归一化坐标；落在画面外（黑边）返回 null，不注入。 */
    private fun imageNorm(x: Float, y: Float): DoubleArray? {
        val rect = imageRect() ?: return null
        val nx = ((x - rect[1]) / (frameW * rect[0])).toDouble()
        val ny = ((y - rect[2]) / (frameH * rect[0])).toDouble()
        if (nx < 0.0 || nx > 1.0 || ny < 0.0 || ny > 1.0) return null
        return doubleArrayOf(nx, ny)
    }

    private fun dp(activity: Activity, value: Int): Int =
        (value * activity.resources.displayMetrics.density).roundToInt()

    @SuppressLint("ClickableViewAccessibility")
    fun show(address: String, code: String, accent: Int) {
        val activity = activityRef?.get() ?: return
        if (root != null) return
        val container = activity.findViewById<ViewGroup>(android.R.id.content)
        val accentColor = accent or 0xFF000000.toInt()

        // 沉浸式全屏 + 默认横屏：16:9 电脑画面铺满手机长边，显示面积最大化。
        activity.requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
        WindowCompat.setDecorFitsSystemWindows(activity.window, false)
        WindowInsetsControllerCompat(activity.window, activity.window.decorView).apply {
            hide(WindowInsetsCompat.Type.systemBars())
            systemBarsBehavior =
                WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        }

        val overlay = FrameLayout(activity)
        overlay.setBackgroundColor(Color.parseColor("#1c1719"))
        overlay.isClickable = true  // 吞掉触摸，不落到下层网页
        overlay.keepScreenOn = true

        zoom = 1f; panX = 0f; panY = 0f

        val screen = object : View(activity) {
            override fun onDraw(canvas: Canvas) {
                super.onDraw(canvas)
                val bmp = bitmap ?: return
                val rect = imageRect() ?: return
                drawMatrix.reset()
                drawMatrix.postScale(rect[0], rect[0])
                drawMatrix.postTranslate(rect[1], rect[2])
                canvas.drawBitmap(bmp, drawMatrix, drawPaint)
            }

            override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
                super.onSizeChanged(w, h, oldw, oldh)
                refreshTransform()
            }
        }
        // 画面与工具条垂直分栏：工具条占布局空间而非叠在画面上，
        // 「适应」时电脑任务栏完整可见、可点；收起工具条后画面自动占满。
        val column = LinearLayout(activity)
        column.orientation = LinearLayout.VERTICAL
        column.addView(screen, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
        overlay.addView(column, FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        screenView = screen

        val status = TextView(activity)
        status.setTextColor(Color.WHITE)
        status.textSize = 13f
        status.text = "正在连接电脑…"
        val statusLp = FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT)
        statusLp.gravity = Gravity.TOP or Gravity.CENTER_HORIZONTAL
        statusLp.topMargin = dp(activity, 12)
        overlay.addView(status, statusLp)
        statusView = status

        // 手势说明卡片：点任意处关闭。
        val help = TextView(activity)
        help.text = "单指点按 = 左键单击    双击 = 双击左键\n" +
            "单指按住拖动 = 按住左键拖动（滚动页面 / 框选）\n" +
            "长按 = 右键\n" +
            "双指捏合 = 缩放画面 + 平移画面\n" +
            "双指平行滑动 = 滚轮（竖滑上下滚、横滑左右滚）\n" +
            "放大后双指滑动 = 平移画面看局部\n\n" +
            "放大画面后单指照常精准点击；点任意处关闭本说明"
        help.setTextColor(Color.WHITE)
        help.textSize = 14f
        help.setLineSpacing(dp(activity, 4).toFloat(), 1f)
        help.setBackgroundColor(Color.parseColor("#E6241d20"))
        help.setPadding(dp(activity, 20), dp(activity, 16), dp(activity, 20), dp(activity, 16))
        help.visibility = View.GONE
        help.setOnClickListener { help.visibility = View.GONE }
        val helpLp = FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT)
        helpLp.gravity = Gravity.CENTER
        overlay.addView(help, helpLp)

        // 底部工具条（可横向滚动容纳全部按钮）+ 输入行。
        val bottom = LinearLayout(activity)
        bottom.orientation = LinearLayout.VERTICAL
        bottom.setBackgroundColor(Color.parseColor("#241d20"))

        val inputRow = LinearLayout(activity)
        inputRow.orientation = LinearLayout.HORIZONTAL
        inputRow.gravity = Gravity.CENTER_VERTICAL
        inputRow.setPadding(dp(activity, 12), dp(activity, 6), dp(activity, 12), 0)
        inputRow.visibility = View.GONE
        val input = EditText(activity)
        input.hint = "输入文字发送到电脑…"
        input.setTextColor(Color.WHITE)
        input.setHintTextColor(Color.parseColor("#8a7a80"))
        input.setBackgroundColor(Color.parseColor("#332a2e"))
        input.setPadding(dp(activity, 10), dp(activity, 8), dp(activity, 10), dp(activity, 8))
        input.textSize = 13f
        input.imeOptions = EditorInfo.IME_ACTION_SEND
        input.setSingleLine()
        inputRow.addView(input, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
        val sendBtn = TextView(activity)
        sendBtn.text = "发送"
        sendBtn.setTextColor(accentColor)
        sendBtn.textSize = 14f
        sendBtn.setPadding(dp(activity, 14), dp(activity, 8), dp(activity, 6), dp(activity, 8))
        fun sendInputText() {
            val text = input.text.toString()
            if (text.isNotEmpty()) {
                sendInput(JSONObject().put("kind", "text").put("text", text))
                input.setText("")
            }
        }
        sendBtn.setOnClickListener { sendInputText() }
        inputRow.addView(sendBtn, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        bottom.addView(inputRow, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))

        val barScroll = HorizontalScrollView(activity)
        barScroll.isHorizontalScrollBarEnabled = false
        val bar = LinearLayout(activity)
        bar.orientation = LinearLayout.HORIZONTAL
        bar.gravity = Gravity.CENTER_VERTICAL
        bar.setPadding(dp(activity, 8), dp(activity, 4), dp(activity, 8), dp(activity, 6))
        barScroll.addView(bar, ViewGroup.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.MATCH_PARENT))
        bottom.addView(barScroll, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))

        fun barButton(label: String, color: Int = Color.WHITE, onClick: () -> Unit): TextView {
            val btn = TextView(activity)
            btn.text = label
            btn.setTextColor(color)
            btn.textSize = 13.5f
            btn.setPadding(dp(activity, 12), dp(activity, 8), dp(activity, 12), dp(activity, 8))
            btn.setOnClickListener { onClick() }
            bar.addView(btn, LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT))
            return btn
        }

        // 收起后的小圆钮：点按重新展开工具条。
        val expand = TextView(activity)
        expand.text = "☰"
        expand.setTextColor(accentColor)
        expand.textSize = 18f
        expand.setBackgroundColor(Color.parseColor("#B3241d20"))
        expand.setPadding(dp(activity, 12), dp(activity, 8), dp(activity, 12), dp(activity, 8))
        expand.visibility = View.GONE
        val expandLp = FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT)
        expandLp.gravity = Gravity.BOTTOM or Gravity.END
        expandLp.rightMargin = dp(activity, 10)
        expandLp.bottomMargin = dp(activity, 10)
        expand.setOnClickListener {
            bottom.visibility = View.VISIBLE
            expand.visibility = View.GONE
        }

        barButton("键盘") {
            inputRow.visibility = if (inputRow.visibility == View.GONE) View.VISIBLE else View.GONE
            if (inputRow.visibility == View.VISIBLE) input.requestFocus()
        }
        barButton("手势") {
            help.visibility = if (help.visibility == View.GONE) View.VISIBLE else View.GONE
        }
        barButton("−") {
            val v = screenView ?: return@barButton
            zoomAt(v.width / 2f, v.height / 2f, 1f / 1.25f)
        }
        val zl = TextView(activity)
        zl.setTextColor(Color.parseColor("#c9bfc3"))
        zl.textSize = 12.5f
        zl.setPadding(dp(activity, 4), 0, dp(activity, 4), 0)
        bar.addView(zl, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        zoomLabel = zl
        barButton("+") {
            val v = screenView ?: return@barButton
            zoomAt(v.width / 2f, v.height / 2f, 1.25f)
        }
        barButton("适应") { resetView() }
        barButton("1:1") { nativeScale() }
        val rotate = barButton("竖屏") {
            val landscape = activity.requestedOrientation !=
                ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
            activity.requestedOrientation = if (landscape)
                ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
            else ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
            rotateBtn?.text = if (landscape) "横屏" else "竖屏"
        }
        rotateBtn = rotate
        barButton("收起") {
            bottom.visibility = View.GONE
            inputRow.visibility = View.GONE
            expand.visibility = View.VISIBLE
        }
        barButton("退出", accentColor) { hide() }

        val bottomLp = LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)
        column.addView(bottom, bottomLp)
        overlay.addView(expand, expandLp)
        refreshTransform()

        input.setOnEditorActionListener { _, actionId, _ ->
            if (actionId == EditorInfo.IME_ACTION_SEND) {
                sendInputText()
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

        // ---- 手势状态机（RustDesk 触屏模式）----
        // 单指：按下即按住左键（点按=单击，拖动=按住拖动）；长按先抬起左键再发右键。
        // 双指：按起始动作分类锁定——捏合（指距先变）= 缩放 + 平移画面；
        //       平行滑动（质心先动）= 已放大时平移画面，未放大时滚轮（竖滑上下滚、横滑左右滚）。
        // 不用三指：三指手势会被手机系统三指命令（截屏/分屏等）拦截，产生冲突。
        // 多指结束后剩余手指不再触发点击，直到全部抬起。
        var downX = 0f; var downY = 0f
        var moved = false; var longPressed = false
        var leftHeld = false
        var multi = false          // 双指及以上：画面变换 / 滚轮
        var suppressTap = false    // 多指收尾：忽略剩余单指
        var pinchDist = 0f; var pinchX = 0f; var pinchY = 0f
        var gestureMode = 0        // 0=未分类 1=缩放/平移 2=滚轮
        var scrollAccX = 0f; var scrollAccY = 0f
        val slop = dp(activity, 10)
        val longPress = Runnable {
            if (!moved && !multi && !suppressTap) {
                longPressed = true
                if (leftHeld) {
                    leftHeld = false
                    sendInput(JSONObject().put("kind", "up").put("button", 0))
                }
                val norm = imageNorm(downX, downY)
                if (norm != null) {
                    sendInput(JSONObject().put("kind", "click").put("button", 2)
                        .put("x", norm[0]).put("y", norm[1]))
                }
            }
        }
        fun releaseLeft() {
            if (leftHeld) {
                leftHeld = false
                sendInput(JSONObject().put("kind", "up").put("button", 0))
            }
        }
        fun pinchBaseline(event: MotionEvent) {
            pinchDist = hypot(event.getX(0) - event.getX(1), event.getY(0) - event.getY(1))
            pinchX = (event.getX(0) + event.getX(1)) / 2
            pinchY = (event.getY(0) + event.getY(1)) / 2
            gestureMode = 0
            scrollAccX = 0f; scrollAccY = 0f
        }
        screen.setOnTouchListener { _, event ->
            if (frameW <= 0 || frameH <= 0) return@setOnTouchListener true
            when (event.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    downX = event.x; downY = event.y
                    moved = false; longPressed = false; multi = false; suppressTap = false
                    mainHandler.postDelayed(longPress, 450)
                    val norm = imageNorm(event.x, event.y)
                    if (norm != null) {
                        sendInput(JSONObject().put("kind", "move").put("x", norm[0]).put("y", norm[1]))
                        sendInput(JSONObject().put("kind", "down").put("button", 0))
                        leftHeld = true
                    }
                }
                MotionEvent.ACTION_POINTER_DOWN -> {
                    mainHandler.removeCallbacks(longPress)
                    releaseLeft()
                    moved = true
                    multi = true
                    // 一律取前两指建立基线；第三指及以上忽略（避免触发系统三指命令后状态悬挂）。
                    pinchBaseline(event)
                }
                MotionEvent.ACTION_MOVE -> {
                    if (multi) {
                        if (event.pointerCount >= 2) {
                            val dist = hypot(event.getX(0) - event.getX(1),
                                event.getY(0) - event.getY(1))
                            val mx = (event.getX(0) + event.getX(1)) / 2
                            val my = (event.getY(0) + event.getY(1)) / 2
                            if (gestureMode == 0) {
                                // 起始动作分类：指距先变 = 捏合；质心先动 = 平行滑动。
                                // 平行滑动在已放大时平移画面（看局部），未放大时滚轮（滚页面）。
                                if (abs(dist - pinchDist) > slop) {
                                    gestureMode = 1
                                } else if (abs(mx - pinchX) + abs(my - pinchY) > slop) {
                                    gestureMode = if (zoom > 1.01f) 1 else 2
                                }
                                if (gestureMode != 0) {
                                    // 分类成立即以当前值重建基线，避免首段位移跳变。
                                    pinchDist = dist; pinchX = mx; pinchY = my
                                }
                            }
                            if (gestureMode == 1) {
                                if (pinchDist > 0 && dist > 0) zoomAt(mx, my, dist / pinchDist)
                                panX += mx - pinchX
                                panY += my - pinchY
                                pinchDist = dist; pinchX = mx; pinchY = my
                                refreshTransform()
                            } else if (gestureMode == 2) {
                                // 双指平行滑动 = 滚轮：每 24px 折算一格（WHEEL_DELTA=120）。
                                // 手指下滑 = 内容向上滚（负 delta）、右滑 = 内容向左滚，与遥控页签一致。
                                scrollAccX += mx - pinchX
                                scrollAccY += my - pinchY
                                pinchX = mx; pinchY = my
                                while (abs(scrollAccY) >= 24) {
                                    sendInput(JSONObject().put("kind", "wheel")
                                        .put("dy", if (scrollAccY > 0) -120 else 120))
                                    scrollAccY += if (scrollAccY > 0) -24f else 24f
                                }
                                while (abs(scrollAccX) >= 24) {
                                    sendInput(JSONObject().put("kind", "wheel")
                                        .put("dx", if (scrollAccX > 0) -120 else 120))
                                    scrollAccX += if (scrollAccX > 0) -24f else 24f
                                }
                            }
                        }
                    } else if (!suppressTap) {
                        if (abs(event.x - downX) + abs(event.y - downY) > slop) {
                            moved = true
                            mainHandler.removeCallbacks(longPress)
                        }
                        if (leftHeld && !longPressed) {
                            val norm = imageNorm(event.x, event.y)
                            if (norm != null) {
                                sendInput(JSONObject().put("kind", "move")
                                    .put("x", norm[0]).put("y", norm[1]))
                            }
                        }
                    }
                }
                MotionEvent.ACTION_POINTER_UP -> {
                    val remaining = event.pointerCount - 1
                    if (remaining >= 2) {
                        // 多指 → 双指：取剩余前两指（跳过刚抬起的 actionIndex）重建基线并重新分类。
                        val up = event.actionIndex
                        var a = -1; var b = -1
                        for (p in 0 until event.pointerCount) {
                            if (p == up) continue
                            if (a < 0) a = p else if (b < 0) b = p
                        }
                        pinchDist = hypot(event.getX(a) - event.getX(b),
                            event.getY(a) - event.getY(b))
                        pinchX = (event.getX(a) + event.getX(b)) / 2
                        pinchY = (event.getY(a) + event.getY(b)) / 2
                        gestureMode = 0
                        scrollAccX = 0f; scrollAccY = 0f
                    } else if (remaining == 1) {
                        // 双指 → 单指：剩余手指只收尾，不再触发点击/拖动。
                        multi = false
                        suppressTap = true
                    }
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                    mainHandler.removeCallbacks(longPress)
                    releaseLeft()
                    multi = false; suppressTap = false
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
                            mainHandler.post {
                                if (ws !== holder) return@post
                                status.text = "已连接 · 可操作电脑"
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
                    val w = ((frame[4].toInt() and 0xFF) shl 8) or (frame[5].toInt() and 0xFF)
                    val h = ((frame[6].toInt() and 0xFF) shl 8) or (frame[7].toInt() and 0xFF)
                    val bmp = BitmapFactory.decodeByteArray(frame, 8, frame.size - 8) ?: continue
                    mainHandler.post {
                        val sizeChanged = w != frameW || h != frameH
                        frameW = w; frameH = h
                        bitmap = bmp
                        if (sizeChanged) refreshTransform() else screenView?.invalidate()
                        statusView?.visibility = View.GONE
                    }
                } catch (_: Exception) {}
            }
        }.start()
    }

    fun hide() {
        // WS 读线程（onClose）也会调用：视图/窗口操作收敛到主线程，
        // 否则 CalledFromWrongThreadException 直接杀掉整个 App 进程（断线即崩溃）。
        if (Looper.myLooper() != Looper.getMainLooper()) {
            mainHandler.post { hide() }
            return
        }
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
        screenView = null
        statusView = null
        zoomLabel = null
        rotateBtn = null
        bitmap = null
        frameW = 0; frameH = 0
        zoom = 1f; panX = 0f; panY = 0f
        val activity = activityRef?.get()
        if (activity != null) {
            // 恢复系统栏与竖屏默认，回到正常网页布局。
            activity.requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
            WindowCompat.setDecorFitsSystemWindows(activity.window, true)
            WindowInsetsControllerCompat(activity.window, activity.window.decorView)
                .show(WindowInsetsCompat.Type.systemBars())
        }
        if (overlay != null) {
            mainHandler.post {
                (overlay.parent as? ViewGroup)?.removeView(overlay)
            }
        }
    }
}
