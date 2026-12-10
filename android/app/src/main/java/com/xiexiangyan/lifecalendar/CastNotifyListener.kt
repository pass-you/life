package com.xiexiangyan.lifecalendar

import android.app.Notification
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import org.json.JSONArray
import org.json.JSONObject

/**
 * 通知监听：把系统通知转成 event notify 发给枢纽，并支持电脑侧
 * 清除 / 打开 / 点按钮。服务由用户在系统「通知使用权」设置里手动启用；
 * 未连接投屏时事件本地缓存（上限 100），CastService joined 后取走补发。
 */
class CastNotifyListener : NotificationListenerService() {

    companion object {
        @Volatile var instance: CastNotifyListener? = null

        // 未连接期间的事件缓存与 key→sbn 映射：监听器可能先于 CastService 存活。
        private val pending = ArrayDeque<JSONObject>()
        private val sbns = LinkedHashMap<String, StatusBarNotification>()
        private val lock = Any()
        private const val MAX_PENDING = 100
        private const val MAX_SBNS = 200

        /** CastService joined 后取走缓存事件（取走即清空）。 */
        fun drainPending(): List<JSONObject> = synchronized(lock) {
            val out = pending.toList()
            pending.clear()
            out
        }

        fun dismiss(key: String): Boolean {
            val svc = instance ?: return false
            synchronized(lock) { sbns[key] } ?: return false
            return try {
                svc.cancelNotification(key)
                true
            } catch (e: Exception) {
                false
            }
        }

        fun open(key: String): Boolean {
            val sbn = synchronized(lock) { sbns[key] } ?: return false
            val intent = sbn.notification.contentIntent ?: return false
            return try {
                intent.send()
                true
            } catch (e: Exception) {
                false
            }
        }

        fun action(key: String, idx: Int): Boolean {
            val sbn = synchronized(lock) { sbns[key] } ?: return false
            val actions = sbn.notification.actions ?: return false
            if (idx < 0 || idx >= actions.size) return false
            val intent = actions[idx].actionIntent ?: return false
            // RemoteInput（快捷回复）不做：只点无输入的动作按钮。
            return try {
                intent.send()
                true
            } catch (e: Exception) {
                false
            }
        }

        private fun remember(sbn: StatusBarNotification) {
            synchronized(lock) {
                sbns[sbn.key] = sbn
                // 上限防泄漏：通知量大时淘汰最旧映射（事件 deque 另有上限）。
                while (sbns.size > MAX_SBNS) {
                    val it = sbns.entries.iterator()
                    it.next()
                    it.remove()
                }
            }
        }

        private fun forget(key: String) {
            synchronized(lock) { sbns.remove(key) }
        }

        private fun offer(event: JSONObject) {
            synchronized(lock) {
                pending.addLast(event)
                while (pending.size > MAX_PENDING) pending.removeFirst()
            }
        }

        private fun appLabel(sbn: StatusBarNotification): String {
            val inst = instance ?: return sbn.packageName
            return try {
                val pm = inst.packageManager
                pm.getApplicationLabel(
                    pm.getApplicationInfo(sbn.packageName, 0)).toString()
            } catch (e: Exception) {
                sbn.packageName
            }
        }

        private fun eventOf(sbn: StatusBarNotification): JSONObject? {
            // 系统自动分组的 summary（FLAG_GROUP_SUMMARY）标题正文皆空：
            // 电脑侧只会看到空卡片，跳过；真实子通知照常上报。
            if (sbn.notification.flags and Notification.FLAG_GROUP_SUMMARY != 0) return null
            val extras = sbn.notification.extras
            val actions = JSONArray()
            sbn.notification.actions?.forEachIndexed { i, a ->
                actions.put(JSONObject()
                    .put("title", a.title?.toString() ?: "")
                    .put("idx", i))
            }
            return JSONObject()
                .put("t", "event").put("kind", "notify")
                .put("key", sbn.key)
                .put("pkg", sbn.packageName)
                .put("app", appLabel(sbn))
                .put("title", extras?.getCharSequence(Notification.EXTRA_TITLE)?.toString() ?: "")
                .put("text", extras?.getCharSequence(Notification.EXTRA_TEXT)?.toString() ?: "")
                .put("ts", sbn.postTime)
                .put("actions", actions)
                .put("canOpen", sbn.notification.contentIntent != null)
                .put("canDismiss", sbn.isClearable)
        }
    }

    override fun onListenerConnected() {
        super.onListenerConnected()
        instance = this
        // 启用时已挂着的通知也同步一份（电脑侧能看到当前通知栏）。
        try {
            activeNotifications?.forEach { sbn ->
                remember(sbn)
                eventOf(sbn)?.let { deliver(it) }
            }
        } catch (e: Exception) {
            android.util.Log.w("LifeCalendar", "读取当前通知失败: ${e.message}")
        }
        // 用户在系统设置里刚启用：立即刷新 caps 的 notifyReady。
        CastService.running?.refreshCaps()
    }

    override fun onListenerDisconnected() {
        instance = null
        CastService.running?.refreshCaps()
        super.onListenerDisconnected()
    }

    override fun onDestroy() {
        instance = null
        CastService.running?.refreshCaps()
        super.onDestroy()
    }

    override fun onNotificationPosted(sbn: StatusBarNotification?) {
        if (sbn == null) return
        // 自己的前台服务通知不转发，避免电脑侧看到无意义的「投屏中」。
        if (sbn.packageName == packageName) return
        remember(sbn)
        eventOf(sbn)?.let { deliver(it) }
    }

    override fun onNotificationRemoved(sbn: StatusBarNotification?) {
        if (sbn == null) return
        forget(sbn.key)
    }

    private fun deliver(event: JSONObject) {
        val svc = CastService.running
        if (svc != null && svc.isLinked()) svc.sendEvent(event) else offer(event)
    }
}
