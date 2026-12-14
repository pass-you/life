package com.xiexiangyan.lifecalendar

import org.json.JSONObject
import java.io.BufferedReader
import java.io.ByteArrayOutputStream
import java.net.Socket
import java.security.MessageDigest

/**
 * 手机侧「配对接收」WebSocket 端点（挂在既有 8766 局域网服务上，路径 /api/cast/pair）。
 *
 * 互联对称化：电脑不再只能被动等手机连入——电脑枢纽凭本机 6 位配对码主动拨号到这里，
 * 手机校验通过后按邀请里的电脑地址 + 电脑配对码发起既有出站会话（CastService），
 * 此后投屏 / 剪贴板 / 文件 / 照片 / 通知 / 声音与手机主动连接完全一致。
 *
 * 一次性请求-应答：握手 → 读一帧 pair → 校验 → 回 pair-ok / error → 关闭。
 * 真正的互联会话由 CastService 另开控制 + 帧两条 WS 承载，本端点只做配对邀请。
 * 凭配对码鉴权 + 按来源 IP 限频（与电脑枢纽 _join 同口径），防局域网猜码。
 *
 * 帧必须从调用方的 BufferedReader 继续读（ISO_8859_1 一字节一字符无损）：
 * HTTP 头之后的 WS 帧可能已被 reader 预读进缓冲，另开 InputStream 会丢帧。
 */
object CastPairServer {

    private const val WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
    private const val MAX_FRAME = 1024 * 1024
    private val attemptsLock = Any()
    private val attempts = HashMap<String, MutableList<Long>>()

    /**
     * 处理一条已读完 HTTP 头的升级请求。
     * @param reader 调用方读 HTTP 头用的同一个 reader（可能已缓冲了 WS 帧字节）。
     * @param verify 配对码校验（MainActivity 传入与 musicPairKey 比对）。
     * @param onPaired 校验通过后回调（电脑回连地址, 电脑配对码）；在 LAN 线程调用，调用方自行切主线程。
     * @return 是否已接管该连接（true 时调用方不要再写响应 / 关流，由本方法收尾）。
     */
    fun handle(
        client: Socket,
        reader: BufferedReader,
        headers: Map<String, String>,
        verify: (String) -> Boolean,
        onPaired: (address: String, hubCode: String) -> Unit
    ): Boolean {
        val key = headers["sec-websocket-key"] ?: return false
        if ((headers["upgrade"] ?: "").lowercase() != "websocket") return false
        val ip = client.inetAddress?.hostAddress ?: ""
        val out = client.getOutputStream()
        try {
            val accept = android.util.Base64.encodeToString(
                MessageDigest.getInstance("SHA-1")
                    .digest((key + WS_GUID).toByteArray(Charsets.US_ASCII)),
                android.util.Base64.NO_WRAP)
            out.write(("HTTP/1.1 101 Switching Protocols\r\n" +
                "Upgrade: websocket\r\nConnection: Upgrade\r\n" +
                "Sec-WebSocket-Accept: $accept\r\n\r\n").toByteArray(Charsets.ISO_8859_1))
            out.flush()

            val text = readTextFrame(reader)
            val msg = text?.let { try { JSONObject(it) } catch (e: Exception) { null } }
            if (msg == null || msg.optString("t") != "pair") {
                sendText(out, JSONObject().put("t", "error").put("error", "无效的配对请求"))
                return true
            }
            val now = System.currentTimeMillis()
            val code = msg.optString("code")
            val ok = verify(code)
            var err: String? = null
            if (!ok) {
                synchronized(attemptsLock) {
                    val recent = attempts.getOrPut(ip) { mutableListOf() }
                    recent.removeAll { now - it > 60_000 }
                    recent.add(now)
                    err = if (recent.size >= 6) "尝试过于频繁，请稍后再试" else "配对码不正确"
                }
            }
            if (err != null) {
                sendText(out, JSONObject().put("t", "error").put("error", err))
                return true
            }
            val address = msg.optString("address")
            val hubCode = msg.optString("hubCode")
            val portOk = address.substringAfterLast(':', "").toIntOrNull()
                ?.let { it in 1..65535 } == true
            if (!Regex("^[0-9.]+:\\d{2,5}$").matches(address) || !portOk ||
                !Regex("^\\d{6}$").matches(hubCode)) {
                sendText(out, JSONObject().put("t", "error").put("error", "电脑回连地址或配对码不合法"))
                return true
            }
            sendText(out, JSONObject().put("t", "pair-ok"))
            onPaired(address, hubCode)
        } catch (e: Exception) {
            android.util.Log.w("LifeCalendar", "配对接收失败: ${e.message}")
        } finally {
            try { client.close() } catch (_: Exception) {}
        }
        return true
    }

    /** 服务端 → 客户端文本帧：不掩码（RFC6455）。 */
    private fun sendText(out: java.io.OutputStream, obj: JSONObject) {
        val payload = obj.toString().toByteArray(Charsets.UTF_8)
        val n = payload.size
        val header = ByteArrayOutputStream()
        header.write(0x81)
        when {
            n < 126 -> header.write(n)
            n < 65536 -> { header.write(126); header.write(n shr 8); header.write(n and 0xFF) }
            else -> {
                header.write(127)
                for (k in 0 until 8) header.write(((n.toLong() shr (56 - k * 8)) and 0xFF).toInt())
            }
        }
        out.write(header.toByteArray())
        out.write(payload)
        out.flush()
    }

    /** 读一帧客户端文本帧（客户端帧带掩码）；返回 UTF-8 文本，非文本 / 异常返回 null。 */
    private fun readTextFrame(reader: BufferedReader): String? {
        val head = readExact(reader, 2) ?: return null
        val b1 = head[0].toInt() and 0xFF
        val b2 = head[1].toInt() and 0xFF
        val fin = b1 and 0x80 != 0
        val opcode = b1 and 0x0F
        val masked = b2 and 0x80 != 0
        var length = (b2 and 0x7F).toLong()
        if (length == 126L) {
            val ext = readExact(reader, 2) ?: return null
            length = (((ext[0].toInt() and 0xFF) shl 8) or (ext[1].toInt() and 0xFF)).toLong()
        } else if (length == 127L) {
            val ext = readExact(reader, 8) ?: return null
            length = 0
            for (b in ext) length = (length shl 8) or (b.toLong() and 0xFF)
        }
        if (length > MAX_FRAME) return null
        val mask = if (masked) readExact(reader, 4) ?: return null else null
        val payload = if (length > 0) readExact(reader, length.toInt()) ?: return null else ByteArray(0)
        if (mask != null) {
            for (i in payload.indices)
                payload[i] = (payload[i].toInt() xor (mask[i % 4].toInt() and 0xFF)).toByte()
        }
        if (opcode == 0x8) return null            // close
        if (opcode != 0x1 || !fin) return null     // 只接受单帧文本
        return String(payload, Charsets.UTF_8)
    }

    /** ISO_8859_1 reader 一字符一字节（0-255），无损还原原始字节流。 */
    private fun readExact(reader: BufferedReader, n: Int): ByteArray? {
        val buf = ByteArray(n)
        for (i in 0 until n) {
            val c = try { reader.read() } catch (e: Exception) { -1 }
            if (c < 0) return null
            buf[i] = (c and 0xFF).toByte()
        }
        return buf
    }
}
