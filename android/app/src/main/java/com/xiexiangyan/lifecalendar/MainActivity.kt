package com.xiexiangyan.lifecalendar

import android.annotation.SuppressLint
import android.app.Activity
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Intent
import android.content.Context
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.DocumentsContract
import android.provider.MediaStore
import android.util.Log
import android.view.View
import android.webkit.JavascriptInterface
import android.webkit.JsResult
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.ValueCallback
import android.webkit.WebViewClient
import android.widget.Toast
import android.webkit.PermissionRequest
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.webkit.WebViewAssetLoader
import org.json.JSONObject
import java.io.File
import java.util.concurrent.Executors

class MainActivity : AppCompatActivity() {
    private lateinit var webView: WebView
    private val executor = Executors.newSingleThreadExecutor()

    private var savedUri: Uri? = null
    private var savedName: String = ""
    // pending 按 callId 键控：并发 picker 调用不再互相覆盖 callId（单槽时被覆盖者永不兑现）。
    private class Pending(val callId: String, val exportText: String? = null)
    private val pendingCalls = LinkedHashMap<Int, Pending>()

    /** 根页面双击返回退出：第一次提示，2 秒内第二次才真正退出。 */
    private var lastBackAt = 0L

    @Volatile
    private var updateInFlight = false

    /** 已下载待安装的安装包：用户去「安装未知应用」授权后返回，onResume 直接安装，不再重复下载。 */
    private var pendingInstallApk: File? = null

    /** 网页 <input type=file> 的图片选择回调：手机插图按钮 → 系统相册/相机。 */
    private var imagePickerCallback: ValueCallback<Array<Uri>>? = null

    /** 「拍照」入口的相机输出 Uri（FileProvider）；非 null 表示本次选择走的是相机。 */
    private var cameraOutputUri: Uri? = null

    private val VERSION: String by lazy {
        try {
            packageManager.getPackageInfo(packageName, 0).versionName ?: "0.0.0"
        } catch (e: Exception) {
            "0.0.0"
        }
    }

    companion object {
        /** App 是否前台：Android 10+ 剪贴板读写仅前台可用，CastService 据此判定。 */
        @Volatile var foreground = false

        const val PICK_SAVE = 1001
        const val PICK_OPEN = 1002
        const val PICK_EXPORT = 1003
        const val PICK_ASSETS_TREE = 1004
        const val PICK_IMAGE = 1005
        const val PICK_PROJECTION = 1006
        const val REQ_CAST_PERMS = 1007
        const val MAX_IMAGE_BYTES = 8 * 1024 * 1024
        // fetch_url/read_music 全量入内存再 Base64：上限压到内存安全值，防大文件 OOM。
        const val MAX_BRIDGE_BYTES = 48L * 1024 * 1024
        val ASSET_NAME_REGEX = Regex("^[0-9a-f]{16}\\.(png|jpg|jpeg|gif|webp|bmp|svg|avif|ico)$")
        val MUSIC_NAME_REGEX = Regex("^[0-9a-f]{16}\\.(mp3|m4a|aac|flac|ogg|opus|wav|webm|jpg|png|webp|epub|pdf|mobi|azw3|fb2|cbz|txt|md|mp4|mov|m4v|mkv|srt|vtt|ass|zip)$")
        const val LAN_MUSIC_PORT = 8766
        const val TAG = "LifeCalendar"
        const val VERSION_URL = "https://pass-you.github.io/life/release/version.json"
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        diagOn = prefs().getBoolean("diagOn", false)

        val assetLoader = WebViewAssetLoader.Builder()
            .addPathHandler("/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()

        webView = WebView(this)
        setContentView(webView)

        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            allowFileAccess = false
            setSupportZoom(false)
            useWideViewPort = true
            loadWithOverviewMode = true
            // 页面源是 https（assetLoader），投屏要连局域网 http/ws：显式放行混合内容。
            mixedContentMode = android.webkit.WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
        }
        // 边缘滑动交给系统返回手势，WebView 自己不再画拉伸辉光。
        webView.overScrollMode = View.OVER_SCROLL_NEVER
        webView.setBackgroundColor(0xFFFAF7F5.toInt())

        webView.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(
                view: WebView,
                request: WebResourceRequest
            ): WebResourceResponse? {
                return assetLoader.shouldInterceptRequest(request.url)
            }

            // 外链（TMDB / IMDb / GitHub 等）跳系统浏览器：不困在应用内 WebView，
            // 返回手势始终作用于日历本身。
            override fun shouldOverrideUrlLoading(
                view: WebView,
                request: WebResourceRequest
            ): Boolean {
                val url = request.url
                if (request.isForMainFrame &&
                    (url.scheme == "http" || url.scheme == "https") &&
                    url.host != "appassets.androidplatform.net") {
                    try {
                        startActivity(Intent(Intent.ACTION_VIEW, url))
                    } catch (e: Exception) {
                        Log.w(TAG, "无法打开外部链接: ${e.message}")
                    }
                    return true
                }
                return false
            }
        }

        // 没有 WebChromeClient 时 confirm()/alert() 会被 WebView 静默吞掉
        // （表现为「导入没反应」），这里用原生对话框承接。
        webView.webChromeClient = object : WebChromeClient() {
            override fun onJsAlert(
                view: WebView?, url: String?, message: String?, result: JsResult?
            ): Boolean {
                AlertDialog.Builder(this@MainActivity)
                    .setMessage(message ?: "")
                    .setPositiveButton("确定") { _, _ -> result?.confirm() }
                    .setOnCancelListener { result?.cancel() }
                    .show()
                return true
            }

            override fun onJsConfirm(
                view: WebView?, url: String?, message: String?, result: JsResult?
            ): Boolean {
                AlertDialog.Builder(this@MainActivity)
                    .setMessage(message ?: "")
                    .setPositiveButton("确定") { _, _ -> result?.confirm() }
                    .setNegativeButton("取消") { _, _ -> result?.cancel() }
                    .setOnCancelListener { result?.cancel() }
                    .show()
                return true
            }

            // 网页插图按钮走 <input type=file accept="image/*">：不实现该回调时
            // WebView 里点文件选择完全没反应（手机端无法插图的根因之一）。
            override fun onShowFileChooser(
                view: WebView?,
                filePathCallback: ValueCallback<Array<Uri>>?,
                fileChooserParams: FileChooserParams?
            ): Boolean {
                imagePickerCallback?.onReceiveValue(null)
                imagePickerCallback = filePathCallback
                // 「拍照」入口（input capture）：必须走 ACTION_IMAGE_CAPTURE +
                // FileProvider 输出；ACTION_GET_CONTENT 会忽略 capture 属性，
                // 点拍照仍然弹相册。
                if (fileChooserParams?.isCaptureEnabled == true) {
                    return try {
                        val photo = File(cacheDir, "camera-capture.jpg")
                        val uri = androidx.core.content.FileProvider.getUriForFile(
                            this@MainActivity, "$packageName.fileprovider", photo)
                        cameraOutputUri = uri
                        val capture = Intent(MediaStore.ACTION_IMAGE_CAPTURE).apply {
                            putExtra(MediaStore.EXTRA_OUTPUT, uri)
                            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or
                                Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
                        }
                        @Suppress("DEPRECATION")
                        packageManager.queryIntentActivities(capture, 0).forEach { info ->
                            grantUriPermission(info.activityInfo.packageName, uri,
                                Intent.FLAG_GRANT_READ_URI_PERMISSION or
                                    Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
                        }
                        startActivityForResult(capture, PICK_IMAGE)
                        true
                    } catch (e: Exception) {
                        Log.w(TAG, "无法打开相机: ${e.message}")
                        cameraOutputUri = null
                        imagePickerCallback = null
                        filePathCallback?.onReceiveValue(null)
                        false
                    }
                }
                // acceptTypes 为空、全空串（WebView 对无 accept 的 input 可能传 [""]）、
                // 或含非 image 类型时用 */*；纯图片入口保留 image/* 与多选，拍照分支不受影响。
                val accepts = (fileChooserParams?.acceptTypes ?: emptyArray())
                    .map { it.trim() }.filter { it.isNotEmpty() }
                val anyFile = accepts.isEmpty() || accepts.any {
                    it != "image/*" && !it.startsWith("image/")
                }
                val intent = Intent(Intent.ACTION_GET_CONTENT).apply {
                    addCategory(Intent.CATEGORY_OPENABLE)
                    type = if (anyFile) "*/*" else "image/*"
                    putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                }
                return try {
                    startActivityForResult(Intent.createChooser(intent,
                        if (anyFile) "选择文件" else "选择图片"), PICK_IMAGE)
                    true
                } catch (e: Exception) {
                    Log.w(TAG, "无法打开文件选择器: ${e.message}")
                    imagePickerCallback = null
                    filePathCallback?.onReceiveValue(null)
                    false
                }
            }

            // getUserMedia（手机麦克风/摄像头页签）必需：仅放行本应用页面源的
            // 采集请求，其余一律拒绝；系统运行时权限由 cast_request_perms 先申请。
            override fun onPermissionRequest(request: PermissionRequest?) {
                if (request == null) return
                val fromApp = request.origin?.host == "appassets.androidplatform.net"
                val wanted = request.resources.filter {
                    it == PermissionRequest.RESOURCE_VIDEO_CAPTURE ||
                        it == PermissionRequest.RESOURCE_AUDIO_CAPTURE
                }
                if (fromApp && wanted.isNotEmpty()) {
                    request.grant(wanted.toTypedArray())
                } else {
                    request.deny()
                }
            }
        }

        webView.addJavascriptInterface(Bridge(), "LifeBridge")
        webView.loadUrl("https://appassets.androidplatform.net/index.html")

        CastOverlay.attach(this)
        CastBridge.sink = { event, data ->
            runOnUiThread {
                // Activity 已销毁时不再向 destroy 掉的 WebView 注入脚本（防崩溃）。
                if (webViewAlive()) webView.evaluateJavascript(
                    "(window.__castEvent && window.__castEvent)(${JSONObject.quote(event)}, ${JSONObject.quote(data.toString())})",
                    null)
            }
        }

        // 返回手势 / 返回键：先交给网页按层级退出（详情 → 清单 → 弹窗 → 日 → 月 → 年），
        // 网页没有可退的层级时才进入「再按一次退出」，绝不左滑一下就直接杀掉应用。
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (CastOverlay.isShowing) {
                    CastOverlay.hide()
                    return
                }
                webView.evaluateJavascript(
                    "(function(){try{return !!(window.__lifeBack && window.__lifeBack());}catch(e){return false;}})()"
                ) { value ->
                    if (value == "true") return@evaluateJavascript
                    val now = System.currentTimeMillis()
                    if (now - lastBackAt < 2000) {
                        finish()
                    } else {
                        lastBackAt = now
                        Toast.makeText(this@MainActivity, "再按一次退出人生日历", Toast.LENGTH_SHORT).show()
                    }
                }
            }
        })

        restoreSavedUri()
        cleanupUpdateLeftovers()
        startMusicLanServer()
        consumeCastInvite(intent)
    }

    /** 更新完成后清理残留：上次更新下载的安装包在新版启动时删除，不留在磁盘。 */
    private fun cleanupUpdateLeftovers() {
        if (updateInFlight) return  // 更新下载中，避免误删正在写入的安装包
        try {
            val stale = File(cacheDir, "LifeCalendar-new.apk")
            if (stale.exists()) stale.delete()
        } catch (e: Exception) {
            Log.w(TAG, "清理更新残留失败: ${e.message}")
        }
    }

    override fun onResume() {
        super.onResume()
        foreground = true
        CastService.running?.onAppForeground()
        // 通知拉回/冷启动携带的电脑邀请：前台就绪后再弹采集授权。
        pendingInvite?.let {
            pendingInvite = null
            startCastFromInvite(it.first, it.second)
        }
        // 系统分组摘要可能以启动器 intent 拉回（extras 丢失）：回前台时消费持久化的未决邀请。
        consumeSavedInvite()
        consumeControlSetup()
        // 从「安装未知应用」设置页返回时，权限已放开就直接安装，省掉二次下载与二次点击。
        val apk = pendingInstallApk ?: return
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
            !packageManager.canRequestPackageInstalls()) return
        if (!apk.isFile) {
            pendingInstallApk = null
            return
        }
        pendingInstallApk = null
        try {
            startInstaller(apk)
        } catch (e: Exception) {
            Log.w(TAG, "授权后自动安装失败: ${e.message}")
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        consumeCastInvite(intent)
        // 已在前台时 onResume 不会再走：直接消费邀请。
        if (foreground) {
            pendingInvite?.let {
                pendingInvite = null
                startCastFromInvite(it.first, it.second)
            }
            consumeControlSetup()
        }
    }

    // ---------------- 局域网音乐互取（App 打开时可被其他设备拉取，只读） ----------------

    private var musicLanSocket: java.net.ServerSocket? = null
    private var musicLanThread: Thread? = null

    private fun startMusicLanServer() {
        if (musicLanSocket != null) return
        val server = try {
            java.net.ServerSocket(LAN_MUSIC_PORT)
        } catch (e: Exception) {
            Log.w(TAG, "局域网音乐端口 $LAN_MUSIC_PORT 不可用: ${e.message}")
            return
        }
        musicLanSocket = server
        musicLanThread = Thread {
            while (!server.isClosed) {
                val client = try { server.accept() } catch (e: Exception) { break }
                try { handleMusicLanClient(client) } catch (e: Exception) {
                    Log.w(TAG, "局域网音乐请求失败: ${e.message}")
                } finally {
                    try { client.close() } catch (e: Exception) { /* ignore */ }
                }
            }
        }.apply { isDaemon = true; start() }
    }

    private fun stopMusicLanServer() {
        try { musicLanSocket?.close() } catch (e: Exception) { /* ignore */ }
        musicLanSocket = null
        musicLanThread = null
    }

    private fun handleMusicLanClient(client: java.net.Socket) {
        client.soTimeout = 15000
        val reader = client.getInputStream().bufferedReader(Charsets.ISO_8859_1)
        val requestLine = reader.readLine() ?: return
        val headers = HashMap<String, String>()
        while (true) {
            val line = reader.readLine() ?: break
            if (line.isEmpty()) break
            val colon = line.indexOf(':')
            if (colon > 0) headers[line.substring(0, colon).trim().lowercase()] =
                line.substring(colon + 1).trim()
        }
        val parts = requestLine.split(" ")
        if (parts.size < 2) return
        val method = parts[0]
        val target = java.net.URI(parts[1])
        val path = target.path ?: ""
        // 互联对称化：电脑凭配对码主动拨号到手机（/api/cast/pair），校验后走既有出站会话。
        if (path == "/api/cast/pair") {
            val handled = CastPairServer.handle(client, reader, headers,
                verify = { it == musicPairKey() },
                onPaired = { address, hubCode ->
                    runOnUiThread { startCastFromInvite(address, hubCode) }
                })
            if (handled) return
        }
        val out = client.getOutputStream()

        fun sendJson(status: String, body: String) {
            val bytes = body.toByteArray(Charsets.UTF_8)
            out.write(("HTTP/1.1 $status\r\nContent-Type: application/json; charset=utf-8\r\n" +
                "Content-Length: ${bytes.size}\r\nAccess-Control-Allow-Origin: *\r\n" +
                "Cache-Control: no-store\r\nConnection: close\r\n\r\n").toByteArray(Charsets.ISO_8859_1))
            out.write(bytes)
            out.flush()
        }

        if (method == "OPTIONS") {
            out.write(("HTTP/1.1 204 No Content\r\nAccess-Control-Allow-Origin: *\r\n" +
                "Access-Control-Allow-Methods: GET, HEAD, OPTIONS\r\n" +
                "Access-Control-Allow-Headers: X-Music-Key, Range\r\n" +
                "Access-Control-Max-Age: 600\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                .toByteArray(Charsets.ISO_8859_1))
            out.flush()
            return
        }
        if (method != "GET" && method != "HEAD") {
            sendJson("405 Method Not Allowed", "{\"ok\":false,\"error\":\"只支持读取\"}")
            return
        }
        if (path == "/api/music/info") {
            sendJson("200 OK", "{\"ok\":true,\"serve\":true}")
            return
        }
        if (path != "/api/music/list" && path != "/api/music/file") {
            sendJson("404 Not Found", "{\"ok\":false,\"error\":\"not found\"}")
            return
        }
        // 局域网实例一律凭配对码：本机回环也不豁免，防恶意网页绕过。
        val key = headers["x-music-key"] ?: ""
        if (key != musicPairKey()) {
            sendJson("403 Forbidden", "{\"ok\":false,\"error\":\"配对码不正确或缺失\"}")
            return
        }
        if (path == "/api/music/list") {
            // 安卓 SAF 只授权了一个树：列当前 MD 的音乐 + 书籍文件夹（并集）。
            val stem = savedName.removeSuffix(".md").removeSuffix(".markdown")
            val files = org.json.JSONArray()
            var ok = true
            for (suffix in listOf(".music", ".ebooks")) {
                val listed = JSONObject(listMusic(JSONObject().put("dir", stem + suffix)))
                if (!listed.optBoolean("ok")) { ok = false; continue }
                val arr = listed.optJSONArray("files") ?: continue
                for (i in 0 until arr.length()) files.put(arr.get(i))
            }
            sendJson("200 OK", JSONObject().put("ok", ok).put("files", files).toString())
            return
        }
        val query = (target.rawQuery ?: "").split("&").mapNotNull { pair ->
            val eq = pair.indexOf('=')
            if (eq < 0) null else java.net.URLDecoder.decode(pair.substring(0, eq), "UTF-8") to
                java.net.URLDecoder.decode(pair.substring(eq + 1), "UTF-8")
        }.toMap()
        val name = query["name"] ?: ""
        val dir = query["dir"] ?: ""
        if (!MUSIC_NAME_REGEX.matches(name) || !musicDirValid(dir)) {
            sendJson("400 Bad Request", "{\"ok\":false,\"error\":\"音乐路径不合法\"}")
            return
        }
        // 跨布局兜底：先按请求目录找，找不到再试新/旧分类目录与根平铺（对端可能未迁移）。
        val tree = assetsTreeUri()
        val folder = if (tree != null) musicFolder(dir, false) else null
        var doc = if (tree != null && folder != null) findTreeChild(tree, folder, name) else null
        if (doc == null && tree != null && dir.contains('/')) {
            val stem = dir.substringBefore('/')
            val cover = Regex("\\.(jpg|png|webp)$").containsMatchIn(name)
            val alts = listOf(
                stem + if (cover) "/pictures" else "/ebooks",
                stem + if (cover) "/covers" else "/files", stem)
            for (alt in alts) {
                if (alt == dir) continue
                val altFolder = musicFolder(alt, false) ?: continue
                doc = findTreeChild(tree, altFolder, name)
                if (doc != null) break
            }
        }
        if (doc == null) {
            sendJson("404 Not Found", "{\"ok\":false,\"error\":\"找不到音频文件\"}")
            return
        }
        val size = querySize(doc)
        if (size < 0) {
            sendJson("404 Not Found", "{\"ok\":false,\"error\":\"找不到音频文件\"}")
            return
        }
        val mime = musicMime(name.substringAfterLast('.', "")) ?: "application/octet-stream"
        var start = 0L
        var end = size - 1
        var status = "200 OK"
        val range = headers["range"] ?: ""
        val rangeMatch = Regex("^bytes=(\\d*)-(\\d*)$").matchEntire(range)
        if (rangeMatch != null && (rangeMatch.groupValues[1].isNotEmpty() || rangeMatch.groupValues[2].isNotEmpty())) {
            val g1 = rangeMatch.groupValues[1]
            val g2 = rangeMatch.groupValues[2]
            if (g1.isNotEmpty()) {
                start = g1.toLong()
                end = if (g2.isNotEmpty()) minOf(g2.toLong(), size - 1) else size - 1
            } else {
                start = maxOf(0L, size - g2.toLong())
            }
            if (start >= size || start > end) {
                out.write(("HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */$size\r\n" +
                    "Content-Length: 0\r\nConnection: close\r\n\r\n").toByteArray(Charsets.ISO_8859_1))
                out.flush()
                return
            }
            status = "206 Partial Content"
        }
        val length = end - start + 1
        val head = StringBuilder("HTTP/1.1 $status\r\nContent-Type: $mime\r\n" +
            "Content-Length: $length\r\nAccept-Ranges: bytes\r\n" +
            "Access-Control-Allow-Origin: *\r\n" +
            "Access-Control-Expose-Headers: Content-Range, Accept-Ranges, Content-Length\r\n" +
            "Cache-Control: private, max-age=31536000, immutable\r\nConnection: close\r\n")
        if (status.startsWith("206")) head.append("Content-Range: bytes $start-$end/$size\r\n")
        head.append("\r\n")
        out.write(head.toString().toByteArray(Charsets.ISO_8859_1))
        if (method == "HEAD") { out.flush(); return }
        contentResolver.openInputStream(doc)?.use { input ->
            var skipped = 0L
            while (skipped < start) {
                val n = input.skip(start - skipped)
                if (n <= 0) break
                skipped += n
            }
            val buf = ByteArray(256 * 1024)
            var remaining = length
            while (remaining > 0) {
                val n = input.read(buf, 0, minOf(buf.size.toLong(), remaining).toInt())
                if (n <= 0) break
                out.write(buf, 0, n)
                remaining -= n
            }
        }
        out.flush()
    }

    // ---------------- SAF 文件选择 ----------------

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        // 权限申请若被系统对话框打断后返回，onActivityResult 可能先于权限回调到达：
        // 非选择器请求不能落进下面的取消分支误兑现 pendingCalls。
        if (requestCode == REQ_CAST_PERMS) return
        // 图片选择器与 SAF 桥调用不同通道：多选结果在 clipData，取消也要
        // 回调 onReceiveValue(null)，否则 WebView 后续不再弹选择器。
        if (requestCode == PICK_IMAGE) {
            val callback = imagePickerCallback
            val camera = cameraOutputUri
            imagePickerCallback = null
            cameraOutputUri = null
            if (callback == null) return
            val uris = mutableListOf<Uri>()
            if (resultCode == Activity.RESULT_OK) {
                if (camera != null) {
                    // 相机走 EXTRA_OUTPUT：结果 data 为 null，照片在输出文件里。
                    uris.add(camera)
                } else if (data != null) {
                    val clip = data.clipData
                    if (clip != null) {
                        for (i in 0 until clip.itemCount) uris.add(clip.getItemAt(i).uri)
                    } else {
                        data.data?.let { uris.add(it) }
                    }
                }
            }
            callback.onReceiveValue(if (uris.isEmpty()) null else uris.toTypedArray())
            return
        }
        if (requestCode == PICK_PROJECTION) {
            val pending = pendingCalls.remove(requestCode)
            if (resultCode == Activity.RESULT_OK && data != null) {
                val intent = Intent(this, CastService::class.java).apply {
                    putExtra(CastService.EXTRA_ADDRESS, pendingCastAddress)
                    putExtra(CastService.EXTRA_CODE, pendingCastCode)
                    putExtra(CastService.EXTRA_PROJECTION_CODE, resultCode)
                    putExtra(CastService.EXTRA_PROJECTION_DATA, data)
                    putExtra(CastService.EXTRA_AUTOSTART, true)
                }
                if (Build.VERSION.SDK_INT >= 26) startForegroundService(intent)
                else startService(intent)
                resolvePending(pending, "{\"ok\":true}")
            } else {
                resolvePending(pending, "{\"canceled\":true}")
            }
            return
        }
        val uri = if (resultCode == Activity.RESULT_OK) data?.data else null
        if (uri == null) {
            // 取消系统文件选择器也要兑现桥调用，否则网页那头的 Promise 永远挂着。
            // pending 状态在对应分支按 requestCode 键控清理，这里只兑现取消结果。
            resolvePending(pendingCalls.remove(requestCode), "{\"canceled\":true}")
            return
        }
        when (requestCode) {
            PICK_SAVE -> {
                savedUri = uri
                savedName = queryName(uri)
                persistUri(uri)
                resolvePending(pendingCalls.remove(requestCode), "{\"ok\":true,\"name\":\"${savedName}\"}")
            }
            PICK_OPEN -> {
                savedUri = uri
                savedName = queryName(uri)
                persistUri(uri)
                val text = readSavedUri() ?: ""
                resolvePending(pendingCalls.remove(requestCode), "{\"ok\":true,\"name\":\"${savedName}\",\"text\":${JSONObject.quote(text)}}")
            }
            PICK_EXPORT -> {
                val pending = pendingCalls.remove(requestCode)
                val text = pending?.exportText ?: ""
                val resultJson = try {
                    contentResolver.openOutputStream(uri, "wt")?.use { out ->
                        out.write(text.toByteArray(Charsets.UTF_8))
                        out.flush()
                    } ?: throw RuntimeException("无法打开文件")
                    "{\"ok\":true,\"name\":${JSONObject.quote(queryName(uri))}}"
                } catch (e: Exception) {
                    "{\"ok\":false,\"error\":\"导出失败：${e.message}\"}"
                }
                resolvePending(pending, resultJson)
            }
            PICK_ASSETS_TREE -> {
                val pending = pendingCalls.remove(requestCode)
                try {
                    contentResolver.takePersistableUriPermission(
                        uri,
                        Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION
                    )
                } catch (e: SecurityException) {
                    resolvePending(pending, "{\"ok\":false,\"error\":\"无法持久化文件夹授权：${e.message}\"}")
                    return
                }
                prefs().edit().putString("assetsTreeUri", uri.toString()).apply()
                resolvePending(pending, "{\"ok\":true}")
            }
        }
    }

    private fun resolvePending(pending: Pending?, resultJson: String) {
        val callId = pending?.callId ?: return
        deliver(callId, resultJson)
    }

    /** WebView 仍可用（Activity 未销毁/未 finish）才允许 evaluateJavascript，防销毁后回调崩溃。 */
    private fun webViewAlive(): Boolean =
        !isDestroyed && !isFinishing && this::webView.isInitialized

    // ---------------- 持久化 ----------------

    private fun prefs() = getSharedPreferences("life", MODE_PRIVATE)

    // ---------------- 脱敏诊断（默认关闭，只存本机，绝不上传） ----------------

    @Volatile private var diagOn = false
    private val diagLogLock = Any()

    /** 行式诊断日志：1MB 轮转，filesDir/diag.log。行内容来自网页白名单打点，
     *  这里再剥控制字符并截长，双保险防异常原文 / 路径混入。 */
    private fun diagLogWrite(line: String) {
        if (!diagOn) return
        val clean = line.filter { !it.isISOControl() }.take(500)
        if (clean.isEmpty()) return
        try {
            synchronized(diagLogLock) {
                val f = File(filesDir, "diag.log")
                val append = !(f.isFile && f.length() > 1048576)
                java.io.FileOutputStream(f, append).use { out ->
                    out.write((clean + "\n").toByteArray(Charsets.UTF_8))
                }
            }
        } catch (e: Exception) {
            Log.w(TAG, "诊断日志写入失败: ${e.message}")
        }
    }

    /** 诊断打点 #11：桥队列排队时长在原生侧才可见，算好后注入网页采集器
     *  （name/method 都是代码内固定枚举，数值毫秒，无敏感内容）。 */
    private fun diagMark(name: String, ms: Long, method: String) {
        if (!diagOn) return
        val extra = JSONObject().put("method", method).toString()
        runOnUiThread {
            if (webViewAlive()) webView.evaluateJavascript(
                "(window.LifeDiag && window.LifeDiag.enabled()) && window.LifeDiag.mark('$name', $ms, $extra)",
                null)
        }
    }

    private fun persistUri(uri: Uri) {
        try {
            contentResolver.takePersistableUriPermission(
                uri,
                Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION
            )
        } catch (e: SecurityException) {
            Log.w(TAG, "takePersistableUriPermission failed: ${e.message}")
        }
        prefs().edit().putString("calendarUri", uri.toString()).apply()
    }

    private fun restoreSavedUri() {
        val raw = prefs().getString("calendarUri", null) ?: return
        try {
            val uri = Uri.parse(raw)
            savedUri = uri
            savedName = queryName(uri)
        } catch (e: Exception) {
            prefs().edit().remove("calendarUri").apply()
        }
    }

    private fun queryName(uri: Uri): String {
        try {
            contentResolver.query(uri, null, null, null, null)?.use { c ->
                val idx = c.getColumnIndex(android.provider.OpenableColumns.DISPLAY_NAME)
                if (idx >= 0 && c.moveToFirst()) {
                    return c.getString(idx) ?: "人生日历.md"
                }
            }
        } catch (e: Exception) {
            // ignore
        }
        return uri.lastPathSegment ?: "人生日历.md"
    }

    private fun readSavedUri(): String? {
        val uri = savedUri ?: return null
        return try {
            contentResolver.openInputStream(uri)?.bufferedReader(Charsets.UTF_8)?.use { it.readText() }
        } catch (e: Exception) {
            null
        }
    }

    // ---------------- 桥 ----------------

    private inner class Bridge {
        @JavascriptInterface
        fun request(method: String, argsJson: String, callId: String): String {
            val args = try {
                JSONObject(argsJson)
            } catch (e: Exception) {
                JSONObject()
            }
            return when (method) {
                "info" -> "{\"ok\":true,\"platform\":\"android\",\"version\":\"$VERSION\"}"
                "diag_set" -> {
                    diagOn = args.optBoolean("on", false)
                    prefs().edit().putBoolean("diagOn", diagOn).apply()
                    "{\"ok\":true}"
                }
                "diag_log" -> {
                    val line = args.optString("line")
                    try { executor.execute { diagLogWrite(line) } }
                    catch (e: java.util.concurrent.RejectedExecutionException) { /* 页面已关闭 */ }
                    "{\"ok\":true}"
                }
                "pick_save_location" -> pickFile(PICK_SAVE, callId)
                "open_file" -> pickFile(PICK_OPEN, callId)
                "export_copy" -> exportCopy(args, callId)
                // 文件/音乐读写走后台单线程队列：同步桥调用会阻塞 JS 主线程，
                // SAF 文件在云盘/慢速存储上时一次写入可达数秒，页面直接冻住。
                // 立即返回，结果由 deliver 异步兑现；单线程保证写入按序执行。
                "write_file" -> background(callId, "write_file") { writeFile(args) }
                "restore_saved_file" -> background(callId, "restore_saved_file") { restoreFile() }
                "clear_saved_file" -> background(callId, "clear_saved_file") { clearFile() }
                "read_image" -> background(callId, "read_image") { readImage(args) }
                "save_asset" -> background(callId, "save_asset") { saveAsset(args) }
                "pick_assets_dir" -> pickAssetsDir(callId)
                "has_assets_dir" -> hasAssetsDir()
                "save_music" -> background(callId, "save_music") { saveMusic(args) }
                "read_music" -> background(callId, "read_music") { readMusic(args) }
                "list_music" -> background(callId, "list_music") { listMusic(args) }
                "delete_music" -> background(callId, "delete_music") { deleteMusic(args) }
                "music_info" -> musicInfo()
                "fetch_url" -> background(callId, "fetch_url") { fetchUrl(args) }
                "check_update" -> checkUpdate(callId)
                "apply_update" -> applyUpdate(callId)
                "cast_info" -> castInfo()
                "cast_connect" -> castConnect(args, callId)
                "cast_start" -> castStart()
                "cast_stop" -> castStop()
                "cast_disconnect" -> castDisconnect()
                "cast_watch_pc" -> castWatchPc(args)
                "cast_standby" -> castStandby(args)
                "cast_open_control" -> castOpenControl()
                "cast_request_perms" -> castRequestPerms(args, callId)
                "cast_open_notify_access" -> castOpenNotifyAccess()
                "cast_foreground" -> {
                    foreground = args.optBoolean("on", foreground)
                    "{\"ok\":true}"
                }
                else -> "{\"ok\":false,\"error\":\"unknown method $method\"}"
            }
        }
    }

    // ---------------- 投屏桥 ----------------

    private var pendingCastAddress = ""
    private var pendingCastCode = ""
    /** 通知拉回/冷启动携带的电脑邀请：等 onResume（前台）再弹采集授权。 */
    private var pendingInvite: Pair<String, String>? = null
    /** 「开启手机操控」通知拉回：前台就绪后打开无障碍设置。 */
    private var pendingControlSetup = false

    private fun castInfo(): String {
        val svc = CastService.running
        return "{\"ok\":true,\"platform\":\"android\"," +
            "\"controlReady\":${CastService.controlReady()}," +
            "\"connected\":${svc != null},\"streaming\":${svc?.isStreaming() == true}," +
            "\"key\":\"${musicPairKey()}\",\"lan\":${lanIps()},\"lanPort\":$LAN_MUSIC_PORT," +
            "\"peerAddress\":${JSONObject.quote(prefs().getString("castPeerAddress", "") ?: "")}," +
            "\"peerCode\":${JSONObject.quote(prefs().getString("castPeerCode", "") ?: "")}," +
            "\"caps\":${svc?.capsSnapshot() ?: JSONObject()}}"
    }

    /** 连接电脑：先拿 MediaProjection 授权（前台服务必需），再启动 CastService。 */
    private fun castConnect(args: JSONObject, callId: String): String {
        val address = args.optString("address").trim()
        val code = args.optString("code").trim()
        if (!Regex("^[0-9.]+:\\d{2,5}$").matches(address) || !Regex("^\\d{6}$").matches(code)) {
            return "{\"ok\":false,\"error\":\"地址或配对码格式不正确\"}"
        }
        if (Build.VERSION.SDK_INT >= 33 &&
            checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) !=
            android.content.pm.PackageManager.PERMISSION_GRANTED) {
            requestPermissions(arrayOf(android.Manifest.permission.POST_NOTIFICATIONS), 0)
        }
        pendingCastAddress = address
        pendingCastCode = code
        requestProjection(callId)
        return "{\"__async\":true}"
    }

    /** 前台弹 MediaProjection 授权（互联对称化：手机主动连接与电脑邀请共用）。 */
    private fun requestProjection(callId: String) {
        val mgr = getSystemService(android.content.Context.MEDIA_PROJECTION_SERVICE)
            as android.media.projection.MediaProjectionManager
        // 邀请路径 callId 为空：不注册网页 Promise，授权结果只用于启动 CastService。
        if (callId.isNotEmpty()) pendingCalls[PICK_PROJECTION] = Pending(callId)
        startActivityForResult(mgr.createScreenCaptureIntent(), PICK_PROJECTION)
    }

    /**
     * 互联对称化：电脑凭本机配对码主动拨号（/api/cast/pair）校验通过后调用。
     * 前台直接弹屏幕采集授权（用户点「立即开始」即建立与手机主动连接完全一致的会话）；
     * 后台发高优先级通知拉回 App 确认——Android 不允许后台弹采集授权框。
     */
    private fun startCastFromInvite(address: String, hubCode: String) {
        if (isDestroyed || isFinishing) return
        pendingCastAddress = address
        pendingCastCode = hubCode
        // 对称化：记住电脑地址与配对码，其他页签 /「看电脑屏幕」不再需要手填。
        prefs().edit().putString("castPeerAddress", address)
            .putString("castPeerCode", hubCode).apply()
        CastBridge.emit("invite", JSONObject().put("address", address).put("code", hubCode))
        CastBridge.emit("status", JSONObject().put("text", "电脑请求互联：请在手机上确认屏幕采集授权"))
        if (foreground) {
            clearSavedInvite()
            val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            nm.cancel(43); nm.cancel(45)
            requestProjection("")
        } else {
            // 持久化未决邀请：分组摘要/启动器方式拉回时（extras 丢失）onResume 仍能消费。
            prefs().edit().putString("castInviteAddress", address)
                .putString("castInviteCode", hubCode)
                .putLong("castInviteAt", System.currentTimeMillis()).apply()
            postInviteNotification(address, hubCode)
        }
    }

    /** 回前台消费未决邀请（10 分钟内有效）；过期静默清理，不弹陈旧授权框。 */
    private fun consumeSavedInvite() {
        val address = prefs().getString("castInviteAddress", null) ?: return
        val code = prefs().getString("castInviteCode", null) ?: return
        val at = prefs().getLong("castInviteAt", 0)
        clearSavedInvite()
        if (System.currentTimeMillis() - at > 10 * 60_000) return
        startCastFromInvite(address, code)
    }

    private fun clearSavedInvite() {
        prefs().edit().remove("castInviteAddress").remove("castInviteCode")
            .remove("castInviteAt").apply()
    }

    private fun postInviteNotification(address: String, hubCode: String) {
        val mgr = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (Build.VERSION.SDK_INT >= 26) {
            mgr.createNotificationChannel(NotificationChannel(
                "cast-invite", "互联邀请", NotificationManager.IMPORTANCE_HIGH))
        }
        val intent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP
            putExtra("castInviteAddress", address)
            putExtra("castInviteCode", hubCode)
        }
        val pi = PendingIntent.getActivity(this, 1, intent,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val builder = if (Build.VERSION.SDK_INT >= 26)
            Notification.Builder(this, "cast-invite")
        else @Suppress("DEPRECATION") Notification.Builder(this)
        val n = builder
            .setContentTitle("电脑请求互联")
            .setContentText("点按确认屏幕采集授权，即可互相投屏与操作")
            .setSmallIcon(android.R.drawable.stat_notify_sync)
            .setContentIntent(pi)
            .setAutoCancel(true)
            // 独立分组：不与「互联待机」自动归组——系统自动组摘要用启动器 intent，
            // 点击会丢邀请 extras；自带组摘要后点子通知或摘要都走邀请 PendingIntent。
            .setGroup("cast-invite-group")
            .build()
        mgr.notify(43, n)
        val summaryBuilder = if (Build.VERSION.SDK_INT >= 26)
            Notification.Builder(this, "cast-invite")
        else @Suppress("DEPRECATION") Notification.Builder(this)
        val summary = summaryBuilder
            .setContentTitle("电脑请求互联")
            .setContentText("点按确认屏幕采集授权")
            .setSmallIcon(android.R.drawable.stat_notify_sync)
            .setContentIntent(pi)
            .setAutoCancel(true)
            .setGroup("cast-invite-group")
            .setGroupSummary(true)
            .build()
        mgr.notify(45, summary)
    }

    /** 通知拉回 / 冷启动携带邀请：onCreate 与 onNewIntent 共用。 */
    private fun consumeCastInvite(intent: Intent?) {
        if (intent?.getBooleanExtra("castControlSetup", false) == true) {
            intent.removeExtra("castControlSetup")
            pendingControlSetup = true
            return
        }
        val address = intent?.getStringExtra("castInviteAddress") ?: return
        val code = intent.getStringExtra("castInviteCode") ?: return
        intent.removeExtra("castInviteAddress")
        intent.removeExtra("castInviteCode")
        // 只暂存：onResume / onNewIntent（前台）消费，避免冷启动时误发二次通知。
        pendingInvite = address to code
    }

    /** 消费「开启手机操控」拉回：直接打开系统无障碍设置。 */
    private fun consumeControlSetup() {
        if (!pendingControlSetup) return
        pendingControlSetup = false
        castOpenControl()
    }

    private fun castStart(): String {
        val svc = CastService.running
            ?: return "{\"ok\":false,\"error\":\"尚未连接电脑\"}"
        svc.requestCast()
        return "{\"ok\":true}"
    }

    private fun castStop(): String {
        CastService.running?.stopCast()
        return "{\"ok\":true}"
    }

    private fun castDisconnect(): String {
        stopService(Intent(this, CastService::class.java))
        return "{\"ok\":true}"
    }

    /** 互联待机：面板打开即启动前台服务保活 8766 配对接收（息屏/后台可被电脑拨号）。 */
    private fun castStandby(args: JSONObject): String {
        val intent = Intent(this, CastStandbyService::class.java)
        if (args.optBoolean("on", true)) {
            // 邀请通知需要通知权限：面板打开时 App 在前台，顺带补申请（拒绝也不影响待机本身）。
            if (Build.VERSION.SDK_INT >= 33 &&
                checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) !=
                android.content.pm.PackageManager.PERMISSION_GRANTED) {
                requestPermissions(arrayOf(android.Manifest.permission.POST_NOTIFICATIONS), 0)
            }
            if (Build.VERSION.SDK_INT >= 26) startForegroundService(intent) else startService(intent)
        } else {
            stopService(intent)
        }
        return "{\"ok\":true}"
    }

    private fun castWatchPc(args: JSONObject): String {
        val on = args.optBoolean("on")
        if (on) {
            val address = args.optString("address").trim()
            val code = args.optString("code").trim()
            if (!Regex("^[0-9.]+:\\d{2,5}$").matches(address) || !Regex("^\\d{6}$").matches(code)) {
                return "{\"ok\":false,\"error\":\"地址或配对码格式不正确\"}"
            }
            val accent = args.optInt("accent", 0xFFE26A8D.toInt())
            // 桥方法跑在 JavaBridge 后台线程，addView 等视图操作必须回主线程。
            runOnUiThread { if (!isDestroyed && !isFinishing) CastOverlay.show(address, code, accent) }
        } else {
            runOnUiThread { if (!isDestroyed && !isFinishing) CastOverlay.hide() }
        }
        return "{\"ok\":true}"
    }

    private fun castOpenControl(): String {
        return try {
            startActivity(Intent(android.provider.Settings.ACTION_ACCESSIBILITY_SETTINGS)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            "{\"ok\":true}"
        } catch (e: Exception) {
            "{\"ok\":false,\"error\":\"无法打开无障碍设置：${e.message}\"}"
        }
    }

    /** 通知同步前提：引导用户去系统「通知使用权」设置启用 CastNotifyListener。 */
    private fun castOpenNotifyAccess(): String {
        return try {
            startActivity(Intent(android.provider.Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            "{\"ok\":true}"
        } catch (e: Exception) {
            "{\"ok\":false,\"error\":\"无法打开通知使用权设置：${e.message}\"}"
        }
    }

    // ---------------- 互联：运行时权限 ----------------

    private var pendingPermsCallId: String? = null
    private var pendingPermsList: List<String> = emptyList()

    /** 互联功能权限键 → 系统权限（photos 按版本分流 33+ 媒体权限）。 */
    private fun castPermMap(): Map<String, String> = buildMap {
        put("photos", if (Build.VERSION.SDK_INT >= 33)
            android.Manifest.permission.READ_MEDIA_IMAGES
        else android.Manifest.permission.READ_EXTERNAL_STORAGE)
        put("sms", android.Manifest.permission.RECEIVE_SMS)
        put("call", android.Manifest.permission.READ_PHONE_STATE)
        put("sendSms", android.Manifest.permission.SEND_SMS)
        put("mic", android.Manifest.permission.RECORD_AUDIO)
        put("camera", android.Manifest.permission.CAMERA)
        // ≤P 接收文件写公共 Downloads 需存储写权限（Q+ 走 MediaStore 自有项，不需要）。
        if (Build.VERSION.SDK_INT < 29)
            put("storage", android.Manifest.permission.WRITE_EXTERNAL_STORAGE)
    }

    /** cast_request_perms {perms:[...]}：已授予直接回结果，缺的弹系统授权框。 */
    private fun castRequestPerms(args: JSONObject, callId: String): String {
        val map = castPermMap()
        val arr = args.optJSONArray("perms") ?: org.json.JSONArray()
        val keys = (0 until arr.length()).map { arr.optString(it) }.filter { map.containsKey(it) }
        if (keys.isEmpty()) return "{\"ok\":false,\"error\":\"未指定有效权限\"}"
        if (pendingPermsCallId != null)
            return "{\"ok\":false,\"error\":\"上一个权限申请尚未完成\"}"
        val missing = keys.filter {
            checkSelfPermission(map.getValue(it)) !=
                android.content.pm.PackageManager.PERMISSION_GRANTED
        }
        if (missing.isEmpty()) {
            return "{\"ok\":true,\"granted\":${permsResult(keys)}}"
        }
        pendingPermsCallId = callId
        pendingPermsList = keys
        requestPermissions(missing.map { map.getValue(it) }.toTypedArray(), REQ_CAST_PERMS)
        return "{\"__async\":true}"
    }

    private fun permsResult(keys: List<String>): String {
        val map = castPermMap()
        val obj = JSONObject()
        keys.forEach { k ->
            obj.put(k, checkSelfPermission(map.getValue(k)) ==
                android.content.pm.PackageManager.PERMISSION_GRANTED)
        }
        return obj.toString()
    }

    override fun onRequestPermissionsResult(
        requestCode: Int, permissions: Array<out String>, grantResults: IntArray
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode != REQ_CAST_PERMS) return
        val callId = pendingPermsCallId ?: return
        val keys = pendingPermsList
        pendingPermsCallId = null
        pendingPermsList = emptyList()
        deliver(callId, "{\"ok\":true,\"granted\":${permsResult(keys)}}")
    }

    /** 后台执行文件 IO，完成后经 __lifeAsync.resolve 兑现网页侧 Promise。
     *  诊断打点 #11：入队 → 开始执行的排队时长（SAF 慢存储时区分「排队慢」还是「执行慢」）。 */
    private fun background(callId: String, method: String, block: () -> String): String {
        val enqueuedAt = android.os.SystemClock.elapsedRealtime()
        val submitted = try {
            executor.execute {
                diagMark("bridge.queue", android.os.SystemClock.elapsedRealtime() - enqueuedAt, method)
                val result = try {
                    block()
                } catch (e: Exception) {
                    "{\"ok\":false,\"error\":\"操作失败：${e.message}\"}"
                }
                deliver(callId, result)
            }
            true
        } catch (e: java.util.concurrent.RejectedExecutionException) {
            // onDestroy 已 shutdownNow：如实拒绝，不让网页 Promise 挂着。
            false
        }
        if (!submitted) return "{\"ok\":false,\"error\":\"页面已关闭，操作未执行\"}"
        return "{\"__async\":true}"
    }

    private fun deliver(callId: String, resultJson: String) {
        runOnUiThread {
            if (webViewAlive()) webView.evaluateJavascript(
                "(window.__lifeAsync && window.__lifeAsync.resolve)(${JSONObject.quote(callId)}, ${JSONObject.quote(resultJson)})",
                null)
        }
    }

    private fun pickFile(code: Int, callId: String): String {
        pendingCalls[code] = Pending(callId)
        val intent = if (code == PICK_OPEN) {
            Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                addCategory(Intent.CATEGORY_OPENABLE)
                type = "*/*"
            }
        } else {
            Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
                addCategory(Intent.CATEGORY_OPENABLE)
                type = "text/markdown"
                putExtra(Intent.EXTRA_TITLE, "人生日历.md")
            }
        }
        startActivityForResult(intent, code)
        return "{\"__async\":true}"
    }

    /** 导出副本：WebView 不支持 <a download>，改走 SAF 让用户选导出位置。 */
    private fun exportCopy(args: JSONObject, callId: String): String {
        pendingCalls[PICK_EXPORT] = Pending(callId, args.optString("text"))
        val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = "text/markdown"
            putExtra(Intent.EXTRA_TITLE, args.optString("name", "人生日历.md"))
        }
        startActivityForResult(intent, PICK_EXPORT)
        return "{\"__async\":true}"
    }

    private fun writeFile(args: JSONObject): String {
        val uri = savedUri ?: return "{\"ok\":false,\"error\":\"尚未选择保存位置\"}"
        val text = args.optString("text")
        return try {
            contentResolver.openOutputStream(uri, "rwt")?.use { out ->
                out.write(text.toByteArray(Charsets.UTF_8))
                out.flush()
            } ?: return "{\"ok\":false,\"error\":\"无法打开文件\"}"
            "{\"ok\":true}"
        } catch (e: Exception) {
            "{\"ok\":false,\"error\":\"写入失败：${e.message}\"}"
        }
    }

    /** 图片扩展名 → MIME 白名单；readImage 与 saveAsset 共用。 */
    private fun imageMime(ext: String): String? = when (ext.lowercase()) {
        "png" -> "image/png"; "jpg", "jpeg" -> "image/jpeg"; "gif" -> "image/gif"
        "webp" -> "image/webp"; "bmp" -> "image/bmp"; "svg" -> "image/svg+xml"
        "avif" -> "image/avif"; "ico" -> "image/x-icon"
        else -> null
    }

    private class ImageTooLarge : Exception("图片超过 8 MB")

    /** 相对路径图片：有持久化目录树授权时优先按树逐级解析（dir/name 形式），
     *  失败再落回 MD 同目录的兄弟文档读取（SAF 单文件授权可能只覆盖 MD 本身）。 */
    private fun readImage(args: JSONObject): String {
        val raw = args.optString("path").trim()
        if (raw.isEmpty() || raw.startsWith("http") || raw.startsWith("data:")) {
            return "{\"ok\":false,\"error\":\"只支持本地相对路径\"}"
        }
        if (raw.contains("..")) return "{\"ok\":false,\"error\":\"图片路径不合法\"}"
        val mime = imageMime(raw.substringAfterLast('.', ""))
            ?: return "{\"ok\":false,\"error\":\"不支持的图片类型\"}"
        val tree = assetsTreeUri()
        if (tree != null && raw.contains('/') && !raw.contains('\\')) {
            try {
                val doc = resolveTreePath(tree, raw)
                if (doc != null) {
                    val bytes = readCapped(doc)
                        ?: return "{\"ok\":false,\"error\":\"找不到图片文件\"}"
                    return imageJson(mime, bytes)
                }
            } catch (e: ImageTooLarge) {
                return "{\"ok\":false,\"error\":\"图片超过 8 MB\"}"
            } catch (e: Exception) {
                Log.w(TAG, "目录树读图失败，落回兄弟文档: ${e.message}")
            }
        }
        val uri = savedUri ?: return "{\"ok\":false,\"error\":\"尚未选择保存位置\"}"
        return try {
            val docId = DocumentsContract.getDocumentId(uri)
            val sep = docId.lastIndexOf(':')
            val slash = docId.lastIndexOf('/')
            if (slash < 0 || slash < sep) return "{\"ok\":false,\"error\":\"找不到图片文件\"}"
            val siblingId = docId.substring(0, slash + 1) + raw
            val sibling = DocumentsContract.buildDocumentUri(uri.authority, siblingId)
            val bytes = readCapped(sibling)
                ?: return "{\"ok\":false,\"error\":\"找不到图片文件\"}"
            imageJson(mime, bytes)
        } catch (e: ImageTooLarge) {
            "{\"ok\":false,\"error\":\"图片超过 8 MB\"}"
        } catch (e: SecurityException) {
            "{\"ok\":false,\"error\":\"系统未授权读取图片文件\"}"
        } catch (e: Exception) {
            "{\"ok\":false,\"error\":\"找不到图片文件\"}"
        }
    }

    /** 读取字节，超过 8MB 抛 ImageTooLarge；流打不开返回 null。 */
    private fun readCapped(uri: Uri): ByteArray? {
        return contentResolver.openInputStream(uri)?.use { input ->
            val buf = java.io.ByteArrayOutputStream()
            val chunk = ByteArray(64 * 1024)
            var total = 0
            while (true) {
                val n = input.read(chunk)
                if (n <= 0) break
                total += n
                if (total > MAX_IMAGE_BYTES) throw ImageTooLarge()
                buf.write(chunk, 0, n)
            }
            buf.toByteArray()
        }
    }

    private fun imageJson(mime: String, bytes: ByteArray): String {
        val b64 = android.util.Base64.encodeToString(bytes, android.util.Base64.NO_WRAP)
        return "{\"ok\":true,\"dataUrl\":\"data:$mime;base64,$b64\"}"
    }

    // ---------------- 图片外置附件（持久化目录树授权） ----------------

    /** 单文件 SAF 授权写不了 .assets 文件夹，附件能力需要整个文件夹的持久化授权。 */
    private fun pickAssetsDir(callId: String): String {
        pendingCalls[PICK_ASSETS_TREE] = Pending(callId)
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT_TREE).apply {
            addFlags(
                Intent.FLAG_GRANT_READ_URI_PERMISSION or
                    Intent.FLAG_GRANT_WRITE_URI_PERMISSION or
                    Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION
            )
        }
        startActivityForResult(intent, PICK_ASSETS_TREE)
        return "{\"__async\":true}"
    }

    private fun hasAssetsDir(): String =
        "{\"ok\":true,\"ready\":${assetsTreeUri() != null}}"

    /** 授权仍在系统 persistedUriPermissions 里才可用；被撤销时按未授权处理。
     *  独立于 calendarUri：换 MD 文件（clear_saved_file）不影响树授权。 */
    private fun assetsTreeUri(): Uri? {
        val raw = prefs().getString("assetsTreeUri", null) ?: return null
        return try {
            val uri = Uri.parse(raw)
            val held = contentResolver.persistedUriPermissions.any {
                it.uri == uri && it.isReadPermission && it.isWritePermission
            }
            if (held) uri else null
        } catch (e: Exception) {
            null
        }
    }

    /** 按目录树逐级解析相对路径；任一段缺失返回 null。 */
    private fun resolveTreePath(tree: Uri, path: String): Uri? {
        var cur = DocumentsContract.buildDocumentUriUsingTree(
            tree, DocumentsContract.getTreeDocumentId(tree))
        val segments = path.split('/').filter { it.isNotEmpty() && it != "." }
        if (segments.isEmpty()) return null
        for (seg in segments) {
            cur = findTreeChild(tree, cur, seg) ?: return null
        }
        return cur
    }

    /** 在树内父目录下按 displayName 精确查找子文档。 */
    private fun findTreeChild(tree: Uri, parent: Uri, name: String): Uri? {
        val children = DocumentsContract.buildChildDocumentsUriUsingTree(
            tree, DocumentsContract.getDocumentId(parent))
        contentResolver.query(
            children,
            arrayOf(
                DocumentsContract.Document.COLUMN_DOCUMENT_ID,
                DocumentsContract.Document.COLUMN_DISPLAY_NAME
            ),
            null, null, null
        )?.use { c ->
            val idIdx = c.getColumnIndex(DocumentsContract.Document.COLUMN_DOCUMENT_ID)
            val nameIdx = c.getColumnIndex(DocumentsContract.Document.COLUMN_DISPLAY_NAME)
            if (idIdx < 0 || nameIdx < 0) return null
            while (c.moveToNext()) {
                if (c.getString(nameIdx) == name) {
                    return DocumentsContract.buildDocumentUriUsingTree(tree, c.getString(idIdx))
                }
            }
        }
        return null
    }

    private fun queryDisplayName(uri: Uri): String? = try {
        contentResolver.query(
            uri, arrayOf(DocumentsContract.Document.COLUMN_DISPLAY_NAME), null, null, null
        )?.use { c -> if (c.moveToFirst()) c.getString(0) else null }
    } catch (e: Exception) {
        null
    }

    private fun querySize(uri: Uri): Long = try {
        contentResolver.query(
            uri, arrayOf(DocumentsContract.Document.COLUMN_SIZE), null, null, null
        )?.use { c -> if (c.moveToFirst() && !c.isNull(0)) c.getLong(0) else -1L } ?: -1L
    } catch (e: Exception) {
        -1L
    }

    /** 保存外置附件：<base>.assets/<sha256前16位>.<ext>，内容哈希命名天然去重。 */
    private fun saveAsset(args: JSONObject): String {
        val dir = args.optString("dir")
        val name = args.optString("name")
        if (dir.length <= ".assets".length || !dir.endsWith(".assets") ||
            dir.contains('/') || dir.contains('\\') || dir.contains("..")) {
            return "{\"ok\":false,\"error\":\"附件目录名不合法\"}"
        }
        if (!ASSET_NAME_REGEX.matches(name)) {
            return "{\"ok\":false,\"error\":\"附件文件名不合法\"}"
        }
        val mime = imageMime(name.substringAfterLast('.', ""))
            ?: return "{\"ok\":false,\"error\":\"不支持的图片类型\"}"
        val dataUrl = args.optString("dataUrl")
        val marker = ";base64,"
        val markerAt = dataUrl.indexOf(marker)
        if (!dataUrl.startsWith("data:image/") || markerAt < 0) {
            return "{\"ok\":false,\"error\":\"图片数据格式不合法\"}"
        }
        val b64 = dataUrl.substring(markerAt + marker.length)
        // base64 长度粗检，避免超限数据先解码占内存。
        if (b64.length > (MAX_IMAGE_BYTES / 3 + 1) * 4 + 4) {
            return "{\"ok\":false,\"error\":\"图片超过 8 MB\"}"
        }
        val bytes = try {
            android.util.Base64.decode(b64, android.util.Base64.DEFAULT)
        } catch (e: IllegalArgumentException) {
            return "{\"ok\":false,\"error\":\"图片数据解码失败\"}"
        }
        if (bytes.size > MAX_IMAGE_BYTES) return "{\"ok\":false,\"error\":\"图片超过 8 MB\"}"
        val tree = assetsTreeUri()
            ?: return "{\"ok\":false,\"needTree\":true,\"error\":\"需要选择日历文件所在文件夹\"}"
        return try {
            val root = DocumentsContract.buildDocumentUriUsingTree(
                tree, DocumentsContract.getTreeDocumentId(tree))
            val dirDoc = findTreeChild(tree, root, dir)
                ?: DocumentsContract.createDocument(
                    contentResolver, root, DocumentsContract.Document.MIME_TYPE_DIR, dir)
                ?: return "{\"ok\":false,\"error\":\"无法创建附件文件夹\"}"
            val existing = findTreeChild(tree, dirDoc, name)
            val fileDoc: Uri
            if (existing != null) {
                // 内容哈希命名：同名且同长度即同一内容，幂等返回。
                if (querySize(existing) == bytes.size.toLong()) return "{\"ok\":true}"
                fileDoc = existing
            } else {
                var doc = DocumentsContract.createDocument(contentResolver, dirDoc, mime, name)
                    ?: return "{\"ok\":false,\"error\":\"无法创建附件文件\"}"
                // SAF 可能自动改名（如 abc (1).webp）：rename 兜底，仍不一致则清理并报错。
                if (queryDisplayName(doc) != name) {
                    doc = try {
                        DocumentsContract.renameDocument(contentResolver, doc, name) ?: doc
                    } catch (e: Exception) {
                        doc
                    }
                    if (queryDisplayName(doc) != name) {
                        try {
                            DocumentsContract.deleteDocument(contentResolver, doc)
                        } catch (e: Exception) {
                            Log.w(TAG, "清理改名失败的附件失败: ${e.message}")
                        }
                        return "{\"ok\":false,\"error\":\"附件文件名被系统更改，无法保存\"}"
                    }
                }
                fileDoc = doc
            }
            contentResolver.openOutputStream(fileDoc, "wt")?.use { out ->
                out.write(bytes)
                out.flush()
            } ?: return "{\"ok\":false,\"error\":\"无法写入附件文件\"}"
            "{\"ok\":true}"
        } catch (e: Exception) {
            "{\"ok\":false,\"error\":\"保存附件失败：${e.message}\"}"
        }
    }

    // ---------------- 本地媒体库（<MD名>.music/ 音频、<MD名>.ebooks/ 书籍，SAF 目录树） ----------------

    private fun musicMime(ext: String): String? = when (ext.lowercase()) {
        "mp3" -> "audio/mpeg"; "m4a" -> "audio/mp4"; "aac" -> "audio/aac"
        "flac" -> "audio/flac"; "ogg", "opus" -> "audio/ogg"
        "wav" -> "audio/wav"; "webm" -> "audio/webm"
        "jpg" -> "image/jpeg"; "png" -> "image/png"; "webp" -> "image/webp"
        "epub" -> "application/epub+zip"; "pdf" -> "application/pdf"
        "mobi" -> "application/x-mobipocket-ebook"; "azw3" -> "application/vnd.amazon.ebook"
        "fb2" -> "application/x-fictionbook+xml"; "cbz" -> "application/vnd.comicbook+zip"
        "txt" -> "text/plain"; "md" -> "text/markdown"
        // Fushi 沉浸学习：视频 / 字幕 / Yomitan 词典 zip。
        "mp4" -> "video/mp4"; "mov" -> "video/quicktime"; "m4v" -> "video/x-m4v"
        "mkv" -> "video/x-matroska"
        "srt" -> "application/x-subrip"; "vtt" -> "text/vtt"; "ass" -> "text/x-ssa"
        "zip" -> "application/zip"
        else -> null
    }

    private fun musicDirValid(dir: String): Boolean {
        if (dir.contains('\\') || dir.contains("..")) return false
        if (dir.length > ".music".length && dir.endsWith(".music") && !dir.contains('/')) return true
        // 书籍库支持分类子目录：ebooks/ 本体、pictures/ 封面；旧分类 files/covers 与根平铺仍合法（旧文件迁移）。
        return Regex("^[^/]{1,80}\\.ebooks(/(ebooks|pictures|files|covers))?$").matches(dir)
    }

    /** 原生 HTTP GET（不受 WebView CORS 限制）：书源直链下载兜底，只收 http/https。 */
    private fun fetchUrl(args: JSONObject): String {
        val url = args.optString("url")
        if (!Regex("^https?://\\S{1,2048}$").matches(url)) {
            return "{\"ok\":false,\"error\":\"只支持 http/https 直链\"}"
        }
        val requested = args.optLong("maxBytes", 0)
        val limit = if (requested in 1..MAX_BRIDGE_BYTES) requested else MAX_BRIDGE_BYTES
        return try {
            val conn = java.net.URL(url).openConnection() as java.net.HttpURLConnection
            conn.instanceFollowRedirects = true
            conn.connectTimeout = 30000
            conn.readTimeout = 120000
            conn.setRequestProperty("User-Agent", "LifeCalendar/$VERSION")
            val code = conn.responseCode
            if (code !in 200..299) {
                conn.disconnect()
                return "{\"ok\":false,\"error\":\"下载失败：HTTP $code（链接可能已失效）\"}"
            }
            val disposition = conn.getHeaderField("Content-Disposition") ?: ""
            val mime = conn.getHeaderField("Content-Type") ?: ""
            val finalUrl = conn.url.toString()
            val input = conn.inputStream
            val buffer = java.io.ByteArrayOutputStream()
            val chunk = ByteArray(64 * 1024)
            var total = 0L
            while (true) {
                val n = input.read(chunk)
                if (n < 0) break
                total += n
                if (total > limit) {
                    input.close(); conn.disconnect()
                    return "{\"ok\":false,\"error\":\"文件过大（>48MB），请用浏览器下载\"}"
                }
                buffer.write(chunk, 0, n)
            }
            input.close()
            conn.disconnect()
            val bytes = buffer.toByteArray()
            if (bytes.isEmpty()) return "{\"ok\":false,\"error\":\"下载内容为空\"}"
            var name = ""
            val cdMatch = Regex("filename\\*?=(?:UTF-8''|\")?([^\";]+)", RegexOption.IGNORE_CASE).find(disposition)
            if (cdMatch != null) {
                name = try { java.net.URLDecoder.decode(cdMatch.groupValues[1].trim().trimEnd('"'), "UTF-8") }
                    catch (e: Exception) { "" }
            }
            if (name.isEmpty()) {
                name = try {
                    java.net.URLDecoder.decode(finalUrl.substringBefore('?').trimEnd('/').substringAfterLast('/'), "UTF-8")
                } catch (e: Exception) { "" }
            }
            val b64 = android.util.Base64.encodeToString(bytes, android.util.Base64.NO_WRAP)
            JSONObject().put("ok", true)
                .put("dataUrl", "data:application/octet-stream;base64,$b64")
                .put("name", name).put("mime", mime).toString()
        } catch (e: Exception) {
            JSONObject().put("ok", false).put("error", "下载失败：${e.message}").toString()
        }
    }

    /** 在授权目录树里找（或建）媒体文件夹，支持 .ebooks/ebooks 这类一级子目录；未授权返回 needTree。 */
    private fun musicFolder(dir: String, create: Boolean): Uri? {
        val tree = assetsTreeUri() ?: return null
        val root = DocumentsContract.buildDocumentUriUsingTree(
            tree, DocumentsContract.getTreeDocumentId(tree))
        var current = root
        for (part in dir.split('/')) {
            val existing = findTreeChild(tree, current, part)
            if (existing != null) { current = existing; continue }
            if (!create) return null
            current = DocumentsContract.createDocument(
                contentResolver, current, DocumentsContract.Document.MIME_TYPE_DIR, part) ?: return null
        }
        return current
    }

    private fun saveMusic(args: JSONObject): String {
        val dir = args.optString("dir")
        val name = args.optString("name")
        if (!musicDirValid(dir)) return "{\"ok\":false,\"error\":\"音乐目录名不合法\"}"
        if (!MUSIC_NAME_REGEX.matches(name)) return "{\"ok\":false,\"error\":\"音乐文件名不合法\"}"
        val mime = musicMime(name.substringAfterLast('.', ""))
            ?: return "{\"ok\":false,\"error\":\"不支持的文件类型\"}"
        val dataUrl = args.optString("dataUrl")
        val marker = ";base64,"
        val markerAt = dataUrl.indexOf(marker)
        if (!dataUrl.startsWith("data:") || markerAt < 0) {
            return "{\"ok\":false,\"error\":\"音频数据格式不合法\"}"
        }
        val bytes = try {
            android.util.Base64.decode(dataUrl.substring(markerAt + marker.length),
                android.util.Base64.DEFAULT)
        } catch (e: IllegalArgumentException) {
            return "{\"ok\":false,\"error\":\"音频数据解码失败\"}"
        }
        if (bytes.isEmpty()) return "{\"ok\":false,\"error\":\"音频数据为空\"}"
        if (assetsTreeUri() == null) {
            return "{\"ok\":false,\"needTree\":true,\"error\":\"需要选择日历文件所在文件夹\"}"
        }
        return try {
            val tree = assetsTreeUri()!!
            val folder = musicFolder(dir, true)
                ?: return "{\"ok\":false,\"error\":\"无法创建音乐文件夹\"}"
            val existing = findTreeChild(tree, folder, name)
            val fileDoc: Uri
            if (existing != null) {
                if (querySize(existing) == bytes.size.toLong()) return "{\"ok\":true}"
                fileDoc = existing
            } else {
                var doc = DocumentsContract.createDocument(contentResolver, folder, mime, name)
                    ?: return "{\"ok\":false,\"error\":\"无法创建音频文件\"}"
                if (queryDisplayName(doc) != name) {
                    doc = try {
                        DocumentsContract.renameDocument(contentResolver, doc, name) ?: doc
                    } catch (e: Exception) { doc }
                    if (queryDisplayName(doc) != name) {
                        try { DocumentsContract.deleteDocument(contentResolver, doc) }
                        catch (e: Exception) { Log.w(TAG, "清理改名失败的音频失败: ${e.message}") }
                        return "{\"ok\":false,\"error\":\"音频文件名被系统更改，无法保存\"}"
                    }
                }
                fileDoc = doc
            }
            contentResolver.openOutputStream(fileDoc, "wt")?.use { out ->
                out.write(bytes)
                out.flush()
            } ?: return "{\"ok\":false,\"error\":\"无法写入音频文件\"}"
            "{\"ok\":true}"
        } catch (e: Exception) {
            "{\"ok\":false,\"error\":\"保存音频失败（存储空间不足？）：${e.message}\"}"
        }
    }

    private fun readMusic(args: JSONObject): String {
        val dir = args.optString("dir")
        val name = args.optString("name")
        if (!musicDirValid(dir) || !MUSIC_NAME_REGEX.matches(name)) {
            return "{\"ok\":false,\"error\":\"音乐路径不合法\"}"
        }
        val mime = musicMime(name.substringAfterLast('.', ""))
            ?: return "{\"ok\":false,\"error\":\"不支持的文件类型\"}"
        val tree = assetsTreeUri() ?: return "{\"ok\":false,\"error\":\"找不到音频文件\"}"
        val folder = musicFolder(dir, false) ?: return "{\"ok\":false,\"error\":\"找不到音频文件\"}"
        val doc = findTreeChild(tree, folder, name)
            ?: return "{\"ok\":false,\"error\":\"找不到音频文件\"}"
        return try {
            // 无分块读通道：48MB 封顶防整文件入内存 OOM；更大文件由网页侧本机 HTTP 流式通道兜底。
            val size = querySize(doc)
            if (size > MAX_BRIDGE_BYTES) {
                return "{\"ok\":false,\"error\":\"文件过大（>48MB），请用浏览器下载\"}"
            }
            val bytes = contentResolver.openInputStream(doc)?.use { input ->
                val buf = java.io.ByteArrayOutputStream()
                val chunk = ByteArray(64 * 1024)
                var total = 0L
                while (true) {
                    val n = input.read(chunk)
                    if (n <= 0) break
                    total += n
                    // size 元数据可能失真：边读边兜底，超限立即停，不整读入内存。
                    if (total > MAX_BRIDGE_BYTES) {
                        return "{\"ok\":false,\"error\":\"文件过大（>48MB），请用浏览器下载\"}"
                    }
                    buf.write(chunk, 0, n)
                }
                buf.toByteArray()
            } ?: return "{\"ok\":false,\"error\":\"无法读取音频文件\"}"
            val b64 = android.util.Base64.encodeToString(bytes, android.util.Base64.NO_WRAP)
            "{\"ok\":true,\"dataUrl\":\"data:$mime;base64,$b64\"}"
        } catch (e: Exception) {
            "{\"ok\":false,\"error\":\"读取音频失败：${e.message}\"}"
        }
    }

    private fun listMusic(args: JSONObject): String {
        val dir = args.optString("dir")
        if (!musicDirValid(dir)) return "{\"ok\":false,\"error\":\"音乐目录名不合法\"}"
        val tree = assetsTreeUri() ?: return "{\"ok\":true,\"files\":[]}"
        val folder = musicFolder(dir, false) ?: return "{\"ok\":true,\"files\":[]}"
        val items = org.json.JSONArray()
        val children = DocumentsContract.buildChildDocumentsUriUsingTree(
            tree, DocumentsContract.getDocumentId(folder))
        try {
            contentResolver.query(
                children,
                arrayOf(
                    DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                    DocumentsContract.Document.COLUMN_SIZE,
                    DocumentsContract.Document.COLUMN_MIME_TYPE
                ), null, null, null
            )?.use { c ->
                val nameIdx = c.getColumnIndex(DocumentsContract.Document.COLUMN_DISPLAY_NAME)
                val sizeIdx = c.getColumnIndex(DocumentsContract.Document.COLUMN_SIZE)
                val mimeIdx = c.getColumnIndex(DocumentsContract.Document.COLUMN_MIME_TYPE)
                while (c.moveToNext()) {
                    val name = c.getString(nameIdx) ?: continue
                    val isDir = c.getString(mimeIdx) == DocumentsContract.Document.MIME_TYPE_DIR
                    if (isDir && (name == "ebooks" || name == "pictures" || name == "files" || name == "covers")) {
                        // 分类子目录：列出其中的书籍/封面，sub 标记来源子目录。
                        val subDir = findTreeChild(tree, folder, name) ?: continue
                        val subChildren = DocumentsContract.buildChildDocumentsUriUsingTree(
                            tree, DocumentsContract.getDocumentId(subDir))
                        contentResolver.query(
                            subChildren,
                            arrayOf(
                                DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                                DocumentsContract.Document.COLUMN_SIZE
                            ), null, null, null
                        )?.use { sc ->
                            val sNameIdx = sc.getColumnIndex(DocumentsContract.Document.COLUMN_DISPLAY_NAME)
                            val sSizeIdx = sc.getColumnIndex(DocumentsContract.Document.COLUMN_SIZE)
                            while (sc.moveToNext()) {
                                val sName = sc.getString(sNameIdx) ?: continue
                                if (!MUSIC_NAME_REGEX.matches(sName)) continue
                                items.put(JSONObject().put("name", sName).put("size", sc.getLong(sSizeIdx)).put("sub", name))
                            }
                        }
                        continue
                    }
                    if (isDir || !MUSIC_NAME_REGEX.matches(name)) continue
                    items.put(JSONObject().put("name", name).put("size", c.getLong(sizeIdx)).put("sub", ""))
                }
            }
        } catch (e: Exception) {
            return "{\"ok\":false,\"error\":\"读取音乐文件夹失败：${e.message}\"}"
        }
        return "{\"ok\":true,\"files\":$items}"
    }

    private fun deleteMusic(args: JSONObject): String {
        val dir = args.optString("dir")
        val names = args.optJSONArray("names")
        if (!musicDirValid(dir) || names == null || names.length() == 0) {
            return "{\"ok\":false,\"error\":\"删除清单不合法\"}"
        }
        val tree = assetsTreeUri() ?: return "{\"ok\":true,\"removed\":0}"
        val folder = musicFolder(dir, false) ?: return "{\"ok\":true,\"removed\":0}"
        var removed = 0
        for (i in 0 until names.length()) {
            val name = names.optString(i)
            if (!MUSIC_NAME_REGEX.matches(name)) continue
            val doc = findTreeChild(tree, folder, name) ?: continue
            try {
                if (DocumentsContract.deleteDocument(contentResolver, doc)) removed += 1
            } catch (e: Exception) {
                Log.w(TAG, "删除音频失败: ${e.message}")
            }
        }
        if (removed > 0 && args.optBoolean("pruneEmpty") &&
            Regex("\\.ebooks/(files|covers)$").containsMatchIn(dir)) {
            // 旧分类目录清空后连目录一并移除；非空时系统拒绝删除，自动保留。
            try { DocumentsContract.deleteDocument(contentResolver, folder) }
            catch (e: Exception) { Log.w(TAG, "清理空旧目录失败: ${e.message}") }
        }
        return "{\"ok\":true,\"removed\":$removed}"
    }

    private fun musicPairKey(): String {
        val existing = prefs().getString("musicPairKey", null)
        if (existing != null && Regex("^\\d{6}$").matches(existing)) return existing
        // 旧 16 位码不再识别：升级后换新 6 位码并覆写。
        val key = "%06d".format(java.security.SecureRandom().nextInt(1000000))
        prefs().edit().putString("musicPairKey", key).apply()
        return key
    }

    private fun lanIps(): org.json.JSONArray {
        val out = org.json.JSONArray()
        try {
            java.net.NetworkInterface.getNetworkInterfaces()?.toList()?.forEach { nif ->
                if (!nif.isUp || nif.isLoopback) return@forEach
                nif.inetAddresses.toList().forEach { addr ->
                    if (addr is java.net.Inet4Address && !addr.isLoopbackAddress) {
                        out.put("${addr.hostAddress}:$LAN_MUSIC_PORT")
                    }
                }
            }
        } catch (e: Exception) {
            Log.w(TAG, "枚举局域网地址失败: ${e.message}")
        }
        return out
    }

    private fun musicInfo(): String =
        "{\"ok\":true,\"serve\":true,\"key\":\"${musicPairKey()}\"," +
            "\"lan\":${lanIps()},\"lanPort\":$LAN_MUSIC_PORT}"

    private fun restoreFile(): String {
        if (savedUri == null) {
            val raw = prefs().getString("calendarUri", null)
            if (raw == null) return "{\"ok\":false,\"none\":true}"
            try {
                val parsed = Uri.parse(raw)
                savedUri = parsed
                savedName = queryName(parsed)
            } catch (e: Exception) {
                return "{\"ok\":false,\"none\":true}"
            }
        }
        val text = readSavedUri() ?: return "{\"ok\":false,\"none\":true}"
        return "{\"ok\":true,\"name\":\"${savedName}\",\"text\":${JSONObject.quote(text)}}"
    }

    private fun releaseUrl(raw: String): String {
        val full = if (raw.startsWith("http")) raw
        else "https://pass-you.github.io/life/${raw.removePrefix("/")}"
        return try {
            val u = java.net.URL(full)
            val encodedPath = u.path.split("/").joinToString("/") { segment ->
                java.net.URLEncoder.encode(segment, "UTF-8")
            }
            java.net.URL(u.protocol, u.host, u.port,
                encodedPath + (u.query?.let { "?$it" } ?: "")).toString()
        } catch (e: Exception) {
            full
        }
    }

    private fun clearFile(): String {
        savedUri = null
        savedName = ""
        prefs().edit().remove("calendarUri").apply()
        return "{\"ok\":true}"
    }

    // ---------------- 更新 ----------------

    /** GitHub Pages 会缓存版本清单约 10 分钟；时间戳参数保证拿到最新版本。 */
    private fun manifestUrl(): String =
        VERSION_URL + (if (VERSION_URL.contains("?")) "&" else "?") + "t=" + System.currentTimeMillis()

    /** 检查更新走网络，放到后台线程执行，避免阻塞 WebView 桥线程卡住页面。 */
    private fun checkUpdate(callId: String): String {
        val submitted = try {
            executor.execute {
                val result = try {
                    val obj = JSONObject(httpGet(manifestUrl()))
                    val latest = obj.optString("version", "0")
                    val hasUpdate = compareVersion(latest, VERSION) > 0
                    val android = obj.optJSONObject("android") ?: JSONObject()
                    "{\"ok\":true,\"hasUpdate\":$hasUpdate,\"current\":\"$VERSION\"," +
                        "\"latest\":\"$latest\",\"notes\":${JSONObject.quote(obj.optString("notes", ""))}," +
                        "\"size\":${android.optInt("size", 0)}}"
                } catch (e: Exception) {
                    "{\"ok\":false,\"error\":\"检查更新失败：${e.message}\"}"
                }
                // 统一走 deliver：Activity 销毁后不再注入已 destroy 的 WebView。
                deliver(callId, result)
            }
            true
        } catch (e: java.util.concurrent.RejectedExecutionException) {
            false
        }
        if (!submitted) return "{\"ok\":false,\"error\":\"页面已关闭，操作未执行\"}"
        return "{\"__async\":true}"
    }

    private fun applyUpdate(callId: String): String {
        updateInFlight = true
        val submitted = try {
            executor.execute {
                val result = try {
                    val manifest = JSONObject(httpGet(manifestUrl()))
                    val android = manifest.optJSONObject("android")
                        ?: throw RuntimeException("版本清单缺少 Android 安装包地址")
                    val url = android.optString("url")
                    val expected = android.optString("sha256", "")
                    val target = File(cacheDir, "LifeCalendar-new.apk")
                    downloadAndVerify(releaseUrl(url), target, expected)
                    installApk(target)
                    "{\"ok\":true,\"message\":\"已下载 ${manifest.optString("version")}，请在系统弹窗中确认安装\"}"
                } catch (e: Exception) {
                    "{\"ok\":false,\"error\":\"更新失败：${e.message}\"}"
                } finally {
                    updateInFlight = false
                }
                deliver(callId, result)
            }
            true
        } catch (e: java.util.concurrent.RejectedExecutionException) {
            updateInFlight = false
            false
        }
        if (!submitted) return "{\"ok\":false,\"error\":\"页面已关闭，操作未执行\"}"
        return "{\"__async\":true}"
    }

    private fun installApk(file: File) {
        // Android 8+ 没有「安装未知应用」权限时系统不会弹安装界面，先引导授权；
        // 安装包留在 cacheDir，用户授权返回后由 onResume 直接安装。
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
            !packageManager.canRequestPackageInstalls()) {
            pendingInstallApk = file
            try {
                startActivity(Intent(
                    android.provider.Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.parse("package:$packageName")))
            } catch (e: Exception) {
                pendingInstallApk = null
                Log.w(TAG, "无法打开未知来源设置: ${e.message}")
                throw RuntimeException("无法打开「安装未知应用」设置，请在系统设置中允许后重试")
            }
            throw RuntimeException("已打开「安装未知应用」设置，允许并返回后会自动安装")
        }
        startInstaller(file)
    }

    private fun startInstaller(file: File) {
        val authority = "$packageName.fileprovider"
        val uri = androidx.core.content.FileProvider.getUriForFile(this, authority, file)
        val intent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, "application/vnd.android.package-archive")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
            clipData = android.content.ClipData.newRawUri(null, uri)
            putExtra(Intent.EXTRA_NOT_UNKNOWN_SOURCE, true)
            putExtra(Intent.EXTRA_INSTALLER_PACKAGE_NAME, packageName)
        }
        startActivity(intent)
        // 覆盖安装后系统自动替换旧版本；cacheDir 里的新 apk 由系统定期回收，
        // 这里下载前同名覆盖，不累积旧安装包。
    }

    private fun httpGet(url: String): String {
        val connection = java.net.URL(url).openConnection() as java.net.HttpURLConnection
        connection.connectTimeout = 10000
        connection.readTimeout = 10000
        connection.setRequestProperty("User-Agent", "LifeCalendar/$VERSION")
        try {
            val code = connection.responseCode
            if (code != 200) throw RuntimeException("HTTP $code")
            return connection.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() }
        } finally {
            connection.disconnect()
        }
    }

    private fun downloadAndVerify(url: String, target: File, expectedSha256: String) {
        val connection = java.net.URL(url).openConnection() as java.net.HttpURLConnection
        connection.connectTimeout = 15000
        connection.readTimeout = 60000
        try {
            val code = connection.responseCode
            if (code != 200) throw RuntimeException("下载失败 HTTP $code")
            val digest = java.security.MessageDigest.getInstance("SHA-256")
            connection.inputStream.use { input ->
                target.outputStream().use { out ->
                    val buf = ByteArray(64 * 1024)
                    while (true) {
                        val n = input.read(buf)
                        if (n < 0) break
                        out.write(buf, 0, n)
                        digest.update(buf, 0, n)
                    }
                }
            }
            val actual = digest.digest().joinToString("") { "%02x".format(it) }
            if (expectedSha256.isNotBlank() && actual != expectedSha256.lowercase()) {
                target.delete()
                throw RuntimeException("安装包校验失败")
            }
        } finally {
            connection.disconnect()
        }
    }

    private fun compareVersion(a: String, b: String): Int {
        val pa = a.split('.').map { it.toIntOrNull() ?: 0 }
        val pb = b.split('.').map { it.toIntOrNull() ?: 0 }
        for (i in 0 until maxOf(pa.size, pb.size)) {
            val x = pa.getOrElse(i) { 0 }
            val y = pb.getOrElse(i) { 0 }
            if (x != y) return if (x > y) 1 else -1
        }
        return 0
    }

    // ---------------- 生命周期 ----------------

    override fun onPause() {
        foreground = false
        super.onPause()
    }

    override fun onDestroy() {
        stopMusicLanServer()
        stopService(Intent(this, CastStandbyService::class.java))
        CastBridge.sink = null
        CastOverlay.detach(this)
        // 停掉后台 IO 线程：Activity 销毁后回调不再执行，防线程泄漏与销毁后注入。
        executor.shutdownNow()
        // 未兑现的 picker 调用直接失败兑现（WebView 尚存活），不让网页 Promise 永久挂着。
        for (p in pendingCalls.values.toList()) {
            deliver(p.callId, "{\"ok\":false,\"error\":\"页面已关闭\"}")
        }
        pendingCalls.clear()
        super.onDestroy()
        if (this::webView.isInitialized) webView.destroy()
    }

}
