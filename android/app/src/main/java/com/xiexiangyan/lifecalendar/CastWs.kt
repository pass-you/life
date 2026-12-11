package com.xiexiangyan.lifecalendar

import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.ByteArrayOutputStream
import java.net.Socket
import java.net.URI
import java.security.SecureRandom
import java.util.Base64
import java.util.concurrent.LinkedBlockingQueue

/**
 * 极简 WebSocket 客户端（RFC6455，仅满足投屏协议所需）：
 * 文本 / 二进制帧、掩码、ping/pong、close。一条连接一个读线程 + 一个写线程；
 * sendText/sendBinary/sendJson 只入队（主线程调用安全，不做主线程网络写），
 * 写线程串行写 socket；写失败主动关闭，由读线程上报 onClose。
 */
class CastWs(
    url: String,
    private val listener: Listener
) {
    interface Listener {
        fun onOpen()
        fun onText(message: String)
        fun onBinary(data: ByteArray)
        fun onClose(error: String?)
    }

    private val uri = URI(url)
    private val random = SecureRandom()
    private var socket: Socket? = null
    // 读线程握手完成后才发布；写线程据此判断连接就绪（跨线程可见）。
    @Volatile private var output: BufferedOutputStream? = null
    private val queueLock = Object()
    @Volatile private var closed = false
    private var thread: Thread? = null
    // 发送掩码缓冲：仅写线程使用（复用避免每帧大数组分配）。
    private var sendBuf: ByteArray? = null
    // 发送队列：生产者（主线程 / 采集线程 / 读线程 pong）只入队，写线程串行消费。
    private val queue = LinkedBlockingQueue<Pair<ByteArray, Int>>()
    // 视频帧（LCF1）latest-wins 槽：弱网时排队旧画面直接丢弃，只发最新一帧，
    // 延迟不随时间累积。仅在 queueLock 内读写；文件分片（LCTX）等仍走有序队列。
    private var pendingVideo: ByteArray? = null

    fun start() {
        thread = Thread({ run() }, "cast-ws").apply { isDaemon = true; start() }
        Thread({ writerLoop() }, "cast-ws-send").apply { isDaemon = true; start() }
    }

    fun close() {
        closed = true
        synchronized(queueLock) { queueLock.notifyAll() }
        try { socket?.close() } catch (_: Exception) {}
    }

    val isOpen: Boolean get() = !closed && socket?.isConnected == true

    private fun run() {
        var error: String? = null
        try {
            val port = if (uri.port > 0) uri.port else 80
            val sock = Socket()
            sock.connect(java.net.InetSocketAddress(uri.host, port), 5000)
            sock.tcpNoDelay = true
            sock.soTimeout = 60000
            socket = sock
            val input = BufferedInputStream(sock.getInputStream())
            val out = BufferedOutputStream(sock.getOutputStream())
            // output 在握手完成后才发布（见下），避免写线程把 WS 帧插进 HTTP 升级请求。
            val keyBytes = ByteArray(16).also { random.nextBytes(it) }
            val key = Base64.getEncoder().encodeToString(keyBytes)
            val path = (uri.rawPath ?: "/") + (uri.rawQuery?.let { "?$it" } ?: "")
            val hostHeader = uri.host + (if (uri.port > 0) ":${uri.port}" else "")
            val request = "GET $path HTTP/1.1\r\nHost: $hostHeader\r\n" +
                "Upgrade: websocket\r\nConnection: Upgrade\r\n" +
                "Sec-WebSocket-Key: $key\r\nSec-WebSocket-Version: 13\r\n\r\n"
            out.write(request.toByteArray(Charsets.ISO_8859_1))
            out.flush()
            // 读到 101 响应头结束
            val head = ByteArrayOutputStream()
            var state = 0
            while (true) {
                val b = input.read()
                if (b < 0) throw RuntimeException("连接被拒绝")
                head.write(b)
                state = when {
                    b == '\r'.code && (state == 0 || state == 2) -> state + 1
                    b == '\n'.code && state == 1 -> 2
                    b == '\n'.code && state == 3 -> 4
                    else -> 0
                }
                if (state == 4) break
                if (head.size() > 16384) throw RuntimeException("响应头过大")
            }
            val statusLine = head.toString(Charsets.ISO_8859_1.name()).substringBefore("\r\n")
            if (!statusLine.contains("101")) throw RuntimeException("握手失败：$statusLine")
            output = out
            listener.onOpen()
            readLoop(input)
        } catch (e: Exception) {
            if (!closed) error = e.message ?: "连接失败"
        } finally {
            closed = true
            synchronized(queueLock) { queueLock.notifyAll() }
            try { socket?.close() } catch (_: Exception) {}
            listener.onClose(error)
        }
    }

    private fun readExact(input: BufferedInputStream, n: Int): ByteArray {
        val buf = ByteArray(n)
        var off = 0
        while (off < n) {
            val r = input.read(buf, off, n - off)
            if (r < 0) throw RuntimeException("连接断开")
            off += r
        }
        return buf
    }

    private fun readLoop(input: BufferedInputStream) {
        val fragments = ByteArrayOutputStream()
        var fragOp = -1
        while (!closed) {
            val head = readExact(input, 2)
            val b1 = head[0].toInt() and 0xFF
            val b2 = head[1].toInt() and 0xFF
            val fin = b1 and 0x80 != 0
            val opcode = b1 and 0x0F
            val masked = b2 and 0x80 != 0
            var length = (b2 and 0x7F).toLong()
            if (length == 126L) {
                val ext = readExact(input, 2)
                length = (((ext[0].toInt() and 0xFF) shl 8) or (ext[1].toInt() and 0xFF)).toLong()
            } else if (length == 127L) {
                val ext = readExact(input, 8)
                length = 0
                for (b in ext) length = (length shl 8) or (b.toLong() and 0xFF)
            }
            if (length > 16L * 1024 * 1024) throw RuntimeException("帧过大")
            val mask = if (masked) readExact(input, 4) else null
            val payload = if (length > 0) readExact(input, length.toInt()) else ByteArray(0)
            if (mask != null) {
                for (i in payload.indices) payload[i] = (payload[i].toInt() xor (mask[i % 4].toInt() and 0xFF)).toByte()
            }
            when (opcode) {
                0x8 -> { close(); return }
                0x9 -> sendFrame(payload, 0xA)
                0xA -> {}
                0x1, 0x2 -> {
                    if (fin) deliver(opcode, payload)
                    else { fragOp = opcode; fragments.reset(); fragments.write(payload) }
                }
                0x0 -> {
                    fragments.write(payload)
                    if (fin && fragOp >= 0) { deliver(fragOp, fragments.toByteArray()); fragOp = -1 }
                }
            }
        }
    }

    private fun deliver(opcode: Int, payload: ByteArray) {
        if (opcode == 0x1) listener.onText(String(payload, Charsets.UTF_8))
        else listener.onBinary(payload)
    }

    fun sendText(message: String) = sendFrame(message.toByteArray(Charsets.UTF_8), 0x1)

    fun sendBinary(data: ByteArray) = sendFrame(data, 0x2)

    fun sendJson(obj: JSONObject) = sendText(obj.toString())

    /** 优雅关闭：入队 WS close 帧，写线程把此前排队的消息全部写完后再关 socket。
     *  hide() 里「先发 watching-pc off 再关连接」必须走这里，直接 close() 会丢队列。 */
    fun closeAfterFlush() {
        sendFrame(ByteArray(0), 0x8)
    }

    private fun sendFrame(payload: ByteArray, opcode: Int) {
        if (closed) return
        if (isVideoFrame(payload, opcode)) {
            synchronized(queueLock) {
                pendingVideo = payload
                queueLock.notifyAll()
            }
            return
        }
        queue.add(Pair(payload, opcode))
        synchronized(queueLock) { queueLock.notifyAll() }
    }

    private fun isVideoFrame(data: ByteArray, opcode: Int): Boolean =
        opcode == 0x2 && data.size > 8 &&
            data[0] == 'L'.code.toByte() && data[1] == 'C'.code.toByte() &&
            data[2] == 'F'.code.toByte() && data[3] == '1'.code.toByte()

    private fun writerLoop() {
        var sinceVideo = 0
        var lastVideoAt = 0L
        while (!closed) {
            // 交错调度：每发 4 个普通消息优先让位一次视频帧（或距上次视频
            // ≥50ms 且有新帧），否则文件传输期间队列长期非空，投屏画面被饿死。
            val preferVideo = sinceVideo >= 4 ||
                System.currentTimeMillis() - lastVideoAt >= 50
            val item: Pair<ByteArray, Int>? = synchronized(queueLock) {
                val v = if (preferVideo) pendingVideo else null
                if (v != null) {
                    pendingVideo = null
                    Pair(v, 0x2)
                } else {
                    val queued = queue.poll()
                    if (queued != null) queued else {
                        val late = pendingVideo
                        if (late != null) {
                            pendingVideo = null
                            Pair(late, 0x2)
                        } else {
                            if (!closed) {
                                try { queueLock.wait(1000) } catch (_: InterruptedException) {}
                            }
                            null
                        }
                    }
                }
            }
            if (item == null) continue
            // 握手完成前入队的消息（connect 后立即 send）不能丢：等写者就绪或连接关闭。
            while (output == null && !closed) {
                try { Thread.sleep(10) } catch (_: InterruptedException) { return }
            }
            if (closed) return
            writeFrame(item.first, item.second)
            // 维护交错计数：视频帧重置计数并记时，普通消息累加。
            if (isVideoFrame(item.first, item.second)) {
                sinceVideo = 0
                lastVideoAt = System.currentTimeMillis()
            } else {
                sinceVideo++
            }
            if (item.second == 0x8) close()
        }
    }

    /** 唯一 socket 写者：写线程。失败主动关闭，读线程上报 onClose。 */
    private fun writeFrame(payload: ByteArray, opcode: Int) {
        val out = output ?: return
        val mask = ByteArray(4).also { random.nextBytes(it) }
        val n = payload.size
        val header = ByteArray(if (n < 126) 2 else if (n < 65536) 4 else 10)
        header[0] = (0x80 or opcode).toByte()
        when {
            n < 126 -> header[1] = (0x80 or n).toByte()
            n < 65536 -> {
                header[1] = (0x80 or 126).toByte()
                header[2] = (n shr 8).toByte(); header[3] = (n and 0xFF).toByte()
            }
            else -> {
                header[1] = (0x80 or 127).toByte()
                for (k in 0 until 8) header[2 + k] = ((n.toLong() shr (56 - k * 8)) and 0xFF).toByte()
            }
        }
        // 帧缓冲复用：20fps×百KB 下避免每帧两次大数组分配；仅写线程使用，无需加锁。
        var masked = sendBuf
        if (masked == null || masked.size < n) { masked = ByteArray(n); sendBuf = masked }
        val m0 = mask[0].toInt(); val m1 = mask[1].toInt()
        val m2 = mask[2].toInt(); val m3 = mask[3].toInt()
        var i = 0
        while (i + 4 <= n) {
            masked[i] = (payload[i].toInt() xor m0).toByte()
            masked[i + 1] = (payload[i + 1].toInt() xor m1).toByte()
            masked[i + 2] = (payload[i + 2].toInt() xor m2).toByte()
            masked[i + 3] = (payload[i + 3].toInt() xor m3).toByte()
            i += 4
        }
        while (i < n) { masked[i] = (payload[i].toInt() xor mask[i % 4].toInt()).toByte(); i++ }
        try {
            out.write(header)
            out.write(mask)
            out.write(masked, 0, n)
            out.flush()
        } catch (e: Exception) {
            close()
        }
    }
}
