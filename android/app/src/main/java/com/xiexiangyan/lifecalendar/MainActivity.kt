package com.xiexiangyan.lifecalendar

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.util.Log
import android.view.View
import android.webkit.JavascriptInterface
import android.webkit.JsResult
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Toast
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
    private var pendingCallId: String? = null
    private var pendingExportText: String? = null

    /** 根页面双击返回退出：第一次提示，2 秒内第二次才真正退出。 */
    private var lastBackAt = 0L

    @Volatile
    private var updateInFlight = false

    /** 已下载待安装的安装包：用户去「安装未知应用」授权后返回，onResume 直接安装，不再重复下载。 */
    private var pendingInstallApk: File? = null

    private val VERSION: String by lazy {
        try {
            packageManager.getPackageInfo(packageName, 0).versionName ?: "0.0.0"
        } catch (e: Exception) {
            "0.0.0"
        }
    }

    companion object {
        const val PICK_SAVE = 1001
        const val PICK_OPEN = 1002
        const val PICK_EXPORT = 1003
        const val TAG = "LifeCalendar"
        const val VERSION_URL = "https://pass-you.github.io/life/release/version.json"
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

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
        }

        webView.addJavascriptInterface(Bridge(), "LifeBridge")
        webView.loadUrl("https://appassets.androidplatform.net/index.html")

        // 返回手势 / 返回键：先交给网页按层级退出（详情 → 清单 → 弹窗 → 日 → 月 → 年），
        // 网页没有可退的层级时才进入「再按一次退出」，绝不左滑一下就直接杀掉应用。
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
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

    // ---------------- SAF 文件选择 ----------------

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        val uri = if (resultCode == Activity.RESULT_OK) data?.data else null
        if (uri == null) {
            // 取消系统文件选择器也要兑现桥调用，否则网页那头的 Promise 永远挂着。
            pendingExportText = null
            resolvePending("{\"canceled\":true}")
            return
        }
        when (requestCode) {
            PICK_SAVE -> {
                savedUri = uri
                savedName = queryName(uri)
                persistUri(uri)
                resolvePending("{\"ok\":true,\"name\":\"${savedName}\"}")
            }
            PICK_OPEN -> {
                savedUri = uri
                savedName = queryName(uri)
                persistUri(uri)
                val text = readSavedUri() ?: ""
                resolvePending("{\"ok\":true,\"name\":\"${savedName}\",\"text\":${JSONObject.quote(text)}}")
            }
            PICK_EXPORT -> {
                val text = pendingExportText ?: ""
                pendingExportText = null
                val resultJson = try {
                    contentResolver.openOutputStream(uri, "wt")?.use { out ->
                        out.write(text.toByteArray(Charsets.UTF_8))
                        out.flush()
                    } ?: throw RuntimeException("无法打开文件")
                    "{\"ok\":true,\"name\":${JSONObject.quote(queryName(uri))}}"
                } catch (e: Exception) {
                    "{\"ok\":false,\"error\":\"导出失败：${e.message}\"}"
                }
                resolvePending(resultJson)
            }
        }
    }

    private fun resolvePending(resultJson: String) {
        val callId = pendingCallId ?: return
        pendingCallId = null
        runOnUiThread {
            webView.evaluateJavascript(
                "(window.__lifeAsync && window.__lifeAsync.resolve)(${JSONObject.quote(callId)}, ${JSONObject.quote(resultJson)})",
                null)
        }
    }

    // ---------------- 持久化 ----------------

    private fun prefs() = getSharedPreferences("life", MODE_PRIVATE)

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
                "pick_save_location" -> pickFile(PICK_SAVE, callId)
                "open_file" -> pickFile(PICK_OPEN, callId)
                "export_copy" -> exportCopy(args, callId)
                "write_file" -> writeFile(args)
                "restore_saved_file" -> restoreFile()
                "clear_saved_file" -> clearFile()
                "read_image" -> readImage(args)
                "check_update" -> checkUpdate(callId)
                "apply_update" -> applyUpdate(callId)
                else -> "{\"ok\":false,\"error\":\"unknown method $method\"}"
            }
        }
    }

    private fun pickFile(code: Int, callId: String): String {
        pendingCallId = callId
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
        pendingCallId = callId
        pendingExportText = args.optString("text")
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

    /** 相对路径图片：尝试按 MD 同目录的兄弟文档读取（SAF 授权可能只覆盖 MD 本身，
     *  失败时网页显示占位提示；粘贴/内嵌图片不受影响）。 */
    private fun readImage(args: JSONObject): String {
        val raw = args.optString("path").trim()
        if (raw.isEmpty() || raw.startsWith("http") || raw.startsWith("data:")) {
            return "{\"ok\":false,\"error\":\"只支持本地相对路径\"}"
        }
        if (raw.contains("..")) return "{\"ok\":false,\"error\":\"图片路径不合法\"}"
        val uri = savedUri ?: return "{\"ok\":false,\"error\":\"尚未选择保存位置\"}"
        val mime = when (raw.substringAfterLast('.', "").lowercase()) {
            "png" -> "image/png"; "jpg", "jpeg" -> "image/jpeg"; "gif" -> "image/gif"
            "webp" -> "image/webp"; "bmp" -> "image/bmp"; "svg" -> "image/svg+xml"
            "avif" -> "image/avif"; "ico" -> "image/x-icon"
            else -> return "{\"ok\":false,\"error\":\"不支持的图片类型\"}"
        }
        return try {
            val docId = android.provider.DocumentsContract.getDocumentId(uri)
            val sep = docId.lastIndexOf(':')
            val slash = docId.lastIndexOf('/')
            if (slash < 0 || slash < sep) return "{\"ok\":false,\"error\":\"找不到图片文件\"}"
            val siblingId = docId.substring(0, slash + 1) + raw
            val sibling = android.provider.DocumentsContract.buildDocumentUri(uri.authority, siblingId)
            val bytes = contentResolver.openInputStream(sibling)?.use { input ->
                val buf = java.io.ByteArrayOutputStream()
                val chunk = ByteArray(64 * 1024)
                var total = 0
                while (true) {
                    val n = input.read(chunk)
                    if (n <= 0) break
                    total += n
                    if (total > 8 * 1024 * 1024) return "{\"ok\":false,\"error\":\"图片超过 8 MB\"}"
                    buf.write(chunk, 0, n)
                }
                buf.toByteArray()
            } ?: return "{\"ok\":false,\"error\":\"找不到图片文件\"}"
            val b64 = android.util.Base64.encodeToString(bytes, android.util.Base64.NO_WRAP)
            "{\"ok\":true,\"dataUrl\":\"data:$mime;base64,$b64\"}"
        } catch (e: SecurityException) {
            "{\"ok\":false,\"error\":\"系统未授权读取图片文件\"}"
        } catch (e: Exception) {
            "{\"ok\":false,\"error\":\"找不到图片文件\"}"
        }
    }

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
            runOnUiThread {
                webView.evaluateJavascript(
                    "(window.__lifeAsync && window.__lifeAsync.resolve)(${JSONObject.quote(callId)}, ${JSONObject.quote(result)})",
                    null)
            }
        }
        return "{\"__async\":true}"
    }

    private fun applyUpdate(callId: String): String {
        updateInFlight = true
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
            runOnUiThread {
                webView.evaluateJavascript(
                    "(window.__lifeAsync && window.__lifeAsync.resolve)(${JSONObject.quote(callId)}, ${JSONObject.quote(result)})",
                    null)
            }
        }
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

    override fun onDestroy() {
        super.onDestroy()
        if (this::webView.isInitialized) webView.destroy()
    }

}
