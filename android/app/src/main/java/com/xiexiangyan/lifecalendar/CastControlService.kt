package com.xiexiangyan.lifecalendar

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.graphics.Path
import android.os.Build
import android.os.Bundle
import android.view.accessibility.AccessibilityEvent
import org.json.JSONObject

/**
 * 无障碍服务：把电脑发来的鼠标/键盘事件转成系统手势与按键。
 * 仅处理来自已配对枢纽连接的 input 消息；服务未启用时电脑只能看不能操作。
 */
class CastControlService : AccessibilityService() {

    companion object {
        @Volatile var instance: CastControlService? = null
    }

    override fun onServiceConnected() {
        super.onServiceConnected()
        instance = this
        // 无障碍启停即时上报 caps.controlReady：电脑端据此显示/收起「开启手机操控」。
        CastService.running?.refreshCaps()
    }

    override fun onUnbind(intent: android.content.Intent?): Boolean {
        instance = null
        CastService.running?.refreshCaps()
        return super.onUnbind(intent)
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {}
    override fun onInterrupt() {}

    private var screenWidth = 1080
    private var screenHeight = 2400
    // 连续拖拽（scrcpy 式按住模型）：上一段 willContinue=true 保持指针按下，
    // 后续段必须用 continueStroke 续接（起点接上一段终点），且等上一段完成回调后再发。
    private val gestureLock = Any()
    private var contStroke: GestureDescription.StrokeDescription? = null
    private var lastX = 0f
    private var lastY = 0f
    private var pendingX = 0f
    private var pendingY = 0f
    private var hasPending = false
    private var endPending = false
    private var gestureBusy = false

    private val contCallback = object : GestureResultCallback() {
        override fun onCompleted(gestureDescription: GestureDescription?) {
            synchronized(gestureLock) { gestureBusy = false; flushLocked() }
        }
        override fun onCancelled(gestureDescription: GestureDescription?) {
            synchronized(gestureLock) {
                gestureBusy = false; contStroke = null
                hasPending = false; endPending = false
            }
        }
    }

    private fun refreshSize() {
        // 必须用物理屏尺寸：resources.displayMetrics 是应用窗口尺寸，
        // 键盘弹出/分屏时被压缩，手势坐标会整体偏移（实测差 ~9%）。
        val wm = getSystemService(WINDOW_SERVICE) as android.view.WindowManager
        if (Build.VERSION.SDK_INT >= 30) {
            val bounds = wm.currentWindowMetrics.bounds
            screenWidth = bounds.width()
            screenHeight = bounds.height()
        } else {
            val metrics = android.util.DisplayMetrics()
            @Suppress("DEPRECATION")
            wm.defaultDisplay.getRealMetrics(metrics)
            screenWidth = metrics.widthPixels
            screenHeight = metrics.heightPixels
        }
    }

    fun handleInput(msg: JSONObject) {
        refreshSize()
        when (msg.optString("kind")) {
            "tap" -> {
                val x = (msg.optDouble("x", 0.5) * screenWidth).toFloat()
                val y = (msg.optDouble("y", 0.5) * screenHeight).toFloat()
                val path = Path().apply { moveTo(x, y) }
                dispatch(GestureDescription.Builder()
                    .addStroke(GestureDescription.StrokeDescription(path, 0, 40)).build())
            }
            "longpress" -> {
                val x = (msg.optDouble("x", 0.5) * screenWidth).toFloat()
                val y = (msg.optDouble("y", 0.5) * screenHeight).toFloat()
                val path = Path().apply { moveTo(x, y) }
                dispatch(GestureDescription.Builder()
                    .addStroke(GestureDescription.StrokeDescription(path, 0, 650)).build())
            }
            "swipe" -> {
                val x1 = (msg.optDouble("x", 0.5) * screenWidth).toFloat()
                val y1 = (msg.optDouble("y", 0.5) * screenHeight).toFloat()
                val x2 = (msg.optDouble("x2", 0.5) * screenWidth).toFloat()
                val y2 = (msg.optDouble("y2", 0.5) * screenHeight).toFloat()
                val duration = msg.optLong("duration", 260).coerceIn(60, 1500)
                val path = Path().apply { moveTo(x1, y1); lineTo(x2, y2) }
                dispatch(GestureDescription.Builder()
                    .addStroke(GestureDescription.StrokeDescription(path, 0, duration)).build())
            }
            "drag-start" -> {
                val x = (msg.optDouble("x", 0.5) * screenWidth).toFloat()
                val y = (msg.optDouble("y", 0.5) * screenHeight).toFloat()
                synchronized(gestureLock) {
                    contStroke = null; hasPending = false; endPending = false
                    lastX = x; lastY = y
                    // 短按住段：不动时指针保持按下，系统自然触发长按；移动则续接成拖动/滚动。
                    // 段长决定跟手帧率（每段完成回调后才发下一段）：40ms ≈ 25Hz 起步。
                    val path = Path().apply { moveTo(x, y) }
                    val stroke = GestureDescription.StrokeDescription(path, 0, 40, true)
                    contStroke = stroke
                    gestureBusy = true
                    if (!dispatchGesture(GestureDescription.Builder().addStroke(stroke).build(),
                            contCallback, null)) {
                        gestureBusy = false; contStroke = null
                    }
                }
            }
            "drag-move" -> {
                val x = (msg.optDouble("x", 0.5) * screenWidth).toFloat()
                val y = (msg.optDouble("y", 0.5) * screenHeight).toFloat()
                synchronized(gestureLock) {
                    if (contStroke == null) return
                    pendingX = x; pendingY = y; hasPending = true
                    if (!gestureBusy) flushLocked()
                }
            }
            "drag-end" -> {
                val x = (msg.optDouble("x", 0.5) * screenWidth).toFloat()
                val y = (msg.optDouble("y", 0.5) * screenHeight).toFloat()
                synchronized(gestureLock) {
                    if (contStroke == null) return
                    pendingX = x; pendingY = y; hasPending = true; endPending = true
                    if (!gestureBusy) flushLocked()
                }
            }
            "back" -> performGlobalAction(GLOBAL_ACTION_BACK)
            "home" -> performGlobalAction(GLOBAL_ACTION_HOME)
            "recents" -> performGlobalAction(GLOBAL_ACTION_RECENTS)
            "notifications" -> performGlobalAction(GLOBAL_ACTION_NOTIFICATIONS)
            "power" -> performGlobalAction(GLOBAL_ACTION_POWER_DIALOG)
            "text" -> inputText(msg.optString("text"))
        }
    }

    private fun dispatch(gesture: GestureDescription) {
        try { dispatchGesture(gesture, null, null) } catch (e: Exception) {
            android.util.Log.w("LifeCalendar", "手势分发失败: ${e.message}")
        }
    }

    /** 手势空闲时把最新待发送点续接成下一段；多次 move 合并为一段，不积压。 */
    private fun flushLocked() {
        val stroke = contStroke ?: return
        if (!hasPending) return
        hasPending = false
        val final = endPending
        if (!final && pendingX == lastX && pendingY == lastY) return
        val path = Path().apply {
            moveTo(lastX, lastY)
            if (pendingX != lastX || pendingY != lastY) lineTo(pendingX, pendingY)
        }
        // 续接段 25ms ≈ 40Hz 跟手（旧 50ms 只有 ~20Hz，拖动明显滞后）；抬起段 16ms 快速收尾。
        val cont = stroke.continueStroke(path, 0, if (final) 16 else 25, !final)
        lastX = pendingX; lastY = pendingY
        if (final) { contStroke = null; endPending = false } else contStroke = cont
        gestureBusy = true
        if (!dispatchGesture(GestureDescription.Builder().addStroke(cont).build(),
                contCallback, null)) {
            gestureBusy = false; contStroke = null; endPending = false
        }
    }

    /** 文本输入：写入当前焦点输入框。
     *  WebView 里 findFocus(FOCUS_INPUT) 常返回 WebView 容器（editable=false），
     *  真正的输入节点要按 isFocused+isEditable 在节点树里找；
     *  SET_TEXT 不生效的框（contenteditable 等）回退「剪贴板 + ACTION_PASTE」。 */
    private fun inputText(text: String) {
        if (text.isEmpty()) return
        val root = rootInActiveWindow
        if (root == null) {
            android.util.Log.w("LifeCalendar", "inputText: rootInActiveWindow null")
            return
        }
        val focus = findEditableFocus(root)
        if (focus == null) {
            android.util.Log.w("LifeCalendar", "inputText: no editable focused node")
            return
        }
        val args = Bundle().apply {
            putCharSequence(
                android.view.accessibility.AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE,
                text)
        }
        val before = focus.text?.toString() ?: ""
        val ok = focus.performAction(
            android.view.accessibility.AccessibilityNodeInfo.ACTION_SET_TEXT, args)
        android.util.Log.i("LifeCalendar",
            "inputText: setText=$ok cls=${focus.className} editable=${focus.isEditable}")
        // 校验是否真的写入（contenteditable 可能返回 true 但忽略）；200ms 后仍没变则粘贴兜底。
        android.os.Handler(mainLooper).postDelayed({
            try {
                focus.refresh()
                val now = focus.text?.toString() ?: ""
                if (ok && now != before && now.contains(text)) return@postDelayed
                val cm = getSystemService(CLIPBOARD_SERVICE) as android.content.ClipboardManager
                cm.setPrimaryClip(android.content.ClipData.newPlainText("cast", text))
                val pasted = focus.performAction(
                    android.view.accessibility.AccessibilityNodeInfo.ACTION_PASTE)
                android.util.Log.i("LifeCalendar", "inputText: paste fallback=$pasted")
            } catch (e: Exception) {
                android.util.Log.w("LifeCalendar", "inputText fallback: ${e.message}")
            }
        }, 200)
    }

    /** 深度优先找「聚焦且可编辑」的节点；WebView 容器聚焦但不可编辑时继续向内找。 */
    private fun findEditableFocus(node: android.view.accessibility.AccessibilityNodeInfo):
            android.view.accessibility.AccessibilityNodeInfo? {
        if (node.isFocused && node.isEditable) return node
        // 无障碍焦点标记（WebView 内部节点用 isAccessibilityFocused 而非 isFocused）
        if (node.isAccessibilityFocused && node.isEditable) return node
        for (i in 0 until node.childCount) {
            val child = node.getChild(i) ?: continue
            val hit = findEditableFocus(child)
            if (hit != null) return hit
        }
        return null
    }
}
