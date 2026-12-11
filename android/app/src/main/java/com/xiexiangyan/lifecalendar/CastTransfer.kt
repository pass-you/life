package com.xiexiangyan.lifecalendar

import android.content.ContentValues
import android.content.Context
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.Handler
import android.provider.MediaStore
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.InputStream
import java.io.OutputStream
import java.security.SecureRandom

/**
 * 文件互传（契约 §3）：LCTX 二进制分片（512KB）的收发两侧。
 * 收：hub 转发 file-begin(to=phone) → MediaStore Downloads（Q+ IS_PENDING，
 * <Q 公共 Downloads 目录 .part 临时文件），file-end 完成后回 file-end。
 * 发：photos-backup / photo-get 走同一套 LCTX；to=pc 需等 file-accept 再发数据。
 * 所有磁盘 IO 与状态都收敛在单线程 io Handler 上，避免并发写同一传输。
 */
class CastTransfer(
    private val ctx: Context,
    private val io: Handler,
    private val link: Link
) {
    /** 控制通道抽象： joined 前发送静默丢弃。 */
    interface Link {
        fun sendJson(obj: JSONObject)
        fun sendBinary(data: ByteArray)
        val isOpen: Boolean
    }

    companion object {
        const val CHUNK = 512 * 1024
        private val random = SecureRandom()

        fun newId(): String {
            val b = ByteArray(4)
            random.nextBytes(b)
            return b.joinToString("") { "%02x".format(it) }
        }

        /** 文件名清洗：去路径分隔符与控制字符，防目录穿越。 */
        fun sanitize(name: String): String {
            val cleaned = name.replace(Regex("[\\\\/:*?\"<>|\\x00-\\x1f]"), "_").trim()
            return cleaned.ifEmpty { "file" }.take(128)
        }
    }

    private class Incoming(val id: String, val name: String, val size: Long) {
        var uri: Uri? = null
        var file: File? = null
        var out: OutputStream? = null
        var received = 0L
    }

    private class Outgoing(
        val id: String, val input: InputStream, val size: Long
    ) {
        var seq = 0
        var sent = 0L
    }

    // 仅 io 线程访问。
    private val incoming = HashMap<String, Incoming>()
    private val outgoing = HashMap<String, Outgoing>()

    fun onBegin(msg: JSONObject) {
        val id = msg.optString("id")
        val name = sanitize(msg.optString("name"))
        val size = msg.optLong("size", 0)
        val mime = msg.optString("mime").ifEmpty { "application/octet-stream" }
        if (id.isEmpty()) return
        io.post {
            if (incoming.containsKey(id)) return@post
            val t = Incoming(id, name, size)
            try {
                if (Build.VERSION.SDK_INT >= 29) {
                    val values = ContentValues().apply {
                        put(MediaStore.MediaColumns.DISPLAY_NAME, name)
                        put(MediaStore.MediaColumns.MIME_TYPE, mime)
                        put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)
                        // IS_PENDING 仅 Q(29)+；API 29 的 insert 自有项在 scoped storage 下可写，
                        // 无需 legacy 存储开关（gradle/manifest application 属性分工外）。
                        if (Build.VERSION.SDK_INT >= 29)
                            put(MediaStore.MediaColumns.IS_PENDING, 1)
                    }
                    val uri = ctx.contentResolver.insert(
                        MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                        ?: throw RuntimeException("无法创建下载文件")
                    t.uri = uri
                    t.out = ctx.contentResolver.openOutputStream(uri)
                        ?: throw RuntimeException("无法打开下载文件")
                } else {
                    // ≤P：公共 Downloads 直写需运行时 WRITE_EXTERNAL_STORAGE，未授予如实报错。
                    if (ctx.checkSelfPermission(android.Manifest.permission.WRITE_EXTERNAL_STORAGE)
                        != PackageManager.PERMISSION_GRANTED) {
                        throw RuntimeException("需要存储权限才能接收文件，请在手机 App 内授予后重试")
                    }
                    @Suppress("DEPRECATION")
                    val dir = Environment.getExternalStoragePublicDirectory(
                        Environment.DIRECTORY_DOWNLOADS)
                    if (!dir.isDirectory && !dir.mkdirs())
                        throw RuntimeException("无法创建 Downloads 目录")
                    t.file = uniquePart(dir, name)
                    t.out = FileOutputStream(t.file!!)
                }
                incoming[id] = t
            } catch (e: Exception) {
                closeQuietly(t.out)
                deleteIncoming(t)
                link.sendJson(JSONObject().put("t", "file-end")
                    .put("id", id).put("ok", false))
            }
        }
    }

    fun onChunk(id: String, payload: ByteArray) {
        io.post {
            val t = incoming[id] ?: return@post
            try {
                // 校验累计写入不超声明 size：对端异常/恶意重发分片时立即失败
                // 并删临时项，防无限写盘。
                if (t.size > 0 && t.received + payload.size > t.size) {
                    failIncoming(id, t)
                    return@post
                }
                t.out?.write(payload)
                t.received += payload.size
            } catch (e: Exception) {
                failIncoming(id, t)
            }
        }
    }

    fun onEnd(msg: JSONObject) {
        val id = msg.optString("id")
        val ok = msg.optBoolean("ok", true)
        io.post {
            val t = incoming.remove(id) ?: return@post
            closeQuietly(t.out)
            t.out = null
            if (!ok || (t.size > 0 && t.received != t.size)) {
                deleteIncoming(t)
                link.sendJson(JSONObject().put("t", "file-end")
                    .put("id", id).put("ok", false))
                return@post
            }
            try {
                if (Build.VERSION.SDK_INT >= 29) {
                    val values = ContentValues().apply {
                        put(MediaStore.MediaColumns.IS_PENDING, 0)
                    }
                    ctx.contentResolver.update(t.uri!!, values, null, null)
                } else {
                    val part = t.file!!
                    val final = uniqueFinal(part.parentFile!!, t.name)
                    if (!part.renameTo(final)) throw RuntimeException("无法完成文件改名")
                    t.file = final
                }
                link.sendJson(JSONObject().put("t", "file-end")
                    .put("id", id).put("ok", true))
            } catch (e: Exception) {
                deleteIncoming(t)
                link.sendJson(JSONObject().put("t", "file-end")
                    .put("id", id).put("ok", false))
            }
        }
    }

    fun onCancel(id: String) {
        io.post {
            val t = incoming.remove(id)
            if (t != null) {
                closeQuietly(t.out)
                deleteIncoming(t)
            }
            val o = outgoing.remove(id)
            if (o != null) closeQuietly(o.input)
        }
    }

    fun onAccept(id: String) {
        io.post {
            val o = outgoing[id] ?: return@post
            pump(o)
        }
    }

    /** 断线 / 服务销毁：取消全部传输，删未完成文件（对端 hub 自己也会清理）。 */
    fun cancelAll() {
        io.post {
            for (t in incoming.values) {
                closeQuietly(t.out)
                deleteIncoming(t)
            }
            incoming.clear()
            for (o in outgoing.values) closeQuietly(o.input)
            outgoing.clear()
        }
    }

    /**
     * 发送一个文件：open 在 io 线程惰性打开流（权限/存在性错误在 begin 前暴露）。
     * to=pc 等 file-accept 再发分片；to=ui 立即发。
     */
    fun send(
        name: String, size: Long, mime: String, to: String,
        dir: String? = null, req: String? = null, open: () -> InputStream?
    ): String {
        val id = newId()
        io.post {
            if (!link.isOpen) return@post
            val input = try { open() } catch (e: Exception) { null }
            if (input == null) {
                link.sendJson(JSONObject().put("t", "file-end")
                    .put("id", id).put("ok", false))
                return@post
            }
            val begin = JSONObject().put("t", "file-begin")
                .put("id", id).put("name", sanitize(name))
                .put("size", size).put("mime", mime).put("to", to)
            if (dir != null) begin.put("dir", dir)
            if (req != null) begin.put("req", req)
            val o = Outgoing(id, input, size)
            outgoing[id] = o
            link.sendJson(begin)
            if (to != "pc") pump(o)
        }
        return id
    }

    /** 逐片 post：单片读写不长时间霸占 io 线程，收文件/心跳消息可穿插。 */
    private fun pump(o: Outgoing) {
        if (!link.isOpen) {
            outgoing.remove(o.id)
            closeQuietly(o.input)
            return
        }
        val buf = ByteArray(CHUNK)
        val n = try { o.input.read(buf) } catch (e: Exception) { -1 }
        if (n <= 0) {
            outgoing.remove(o.id)
            closeQuietly(o.input)
            val ok = o.size <= 0 || o.sent == o.size
            link.sendJson(JSONObject().put("t", "file-end")
                .put("id", o.id).put("ok", ok))
            return
        }
        val frame = ByteArray(16 + n)
        frame[0] = 'L'.code.toByte(); frame[1] = 'C'.code.toByte()
        frame[2] = 'T'.code.toByte(); frame[3] = 'X'.code.toByte()
        val idBytes = o.id.toByteArray(Charsets.US_ASCII)
        System.arraycopy(idBytes, 0, frame, 4, 8)
        val seq = o.seq++
        frame[12] = (seq ushr 24).toByte(); frame[13] = (seq ushr 16).toByte()
        frame[14] = (seq ushr 8).toByte(); frame[15] = seq.toByte()
        System.arraycopy(buf, 0, frame, 16, n)
        o.sent += n
        link.sendBinary(frame)
        io.post { pump(o) }
    }

    private fun failIncoming(id: String, t: Incoming) {
        incoming.remove(id)
        closeQuietly(t.out)
        deleteIncoming(t)
        link.sendJson(JSONObject().put("t", "file-end")
            .put("id", id).put("ok", false))
    }

    private fun deleteIncoming(t: Incoming) {
        try {
            if (Build.VERSION.SDK_INT >= 29) {
                t.uri?.let { ctx.contentResolver.delete(it, null, null) }
            } else {
                t.file?.delete()
            }
        } catch (_: Exception) {}
    }

    private fun closeQuietly(c: java.io.Closeable?) {
        try { c?.close() } catch (_: Exception) {}
    }

    /** <Q：.part 临时名避免半成品被媒体扫描/用户看到。 */
    private fun uniquePart(dir: File, name: String): File {
        var f = File(dir, "$name.part")
        var n = 1
        while (f.exists()) { f = File(dir, "$name ($n).part"); n++ }
        return f
    }

    private fun uniqueFinal(dir: File, name: String): File {
        val dot = name.lastIndexOf('.')
        val base = if (dot > 0) name.substring(0, dot) else name
        val ext = if (dot > 0) name.substring(dot) else ""
        var f = File(dir, name)
        var n = 1
        while (f.exists()) { f = File(dir, "$base ($n)$ext"); n++ }
        return f
    }
}
