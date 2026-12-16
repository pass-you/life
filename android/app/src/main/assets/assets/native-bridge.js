/*! native-bridge.js —— 桌面 / 安卓壳的原生能力桥
 *
 * 浏览器里加载本文件是无操作（detect() 超时后返回 null，一切走原有
 * File System Access / 导入导出流程）；在壳内把原生能力统一成 Promise API：
 *
 *   LifeBridgeClient.detect()            -> Promise<null | {platform, version}>
 *   LifeBridgeClient.pickSaveLocation(n) -> Promise<{ok, name} | {canceled}>
 *   LifeBridgeClient.openFile()          -> Promise<{ok, name, text} | {canceled}>
 *   LifeBridgeClient.writeFile(text)     -> Promise<{ok} | {error}>
 *   LifeBridgeClient.restoreSavedFile()  -> Promise<{ok, name, text} | {none}>
 *   LifeBridgeClient.clearSavedFile()    -> Promise<{ok}>
 *   LifeBridgeClient.checkUpdate()       -> Promise<{ok, current, latest, notes, hasUpdate}>
 *   LifeBridgeClient.applyUpdate()       -> Promise<{ok, message} | {error}>
 *
 * 桥协议（两端一致）：request(method, argsJson) -> 结果 JSON。
 *   桌面 pywebview：window.pywebview.api.request(method, argsJson)
 *                  返回 Promise<string>，resolve 即最终 JSON。
 *   安卓 WebView：  window.LifeBridge.request(method, argsJson, callId)
 *                  立即同步返回 '{"__async":true}'，结果稍后由壳回调
 *                  window.__lifeAsync.resolve(callId, resultJson)。
 */
(function () {
  'use strict';

  if (window.LifeBridgeClient) return;

  var pending = new Map();
  var seq = 0;
  var info = null;
  var detectPromise = null;

  function parseResult(text) {
    if (text == null) return { ok: false, error: '空响应' };
    if (typeof text === 'object') return text;
    try {
      var parsed = JSON.parse(String(text));
      return parsed && typeof parsed === 'object' ? parsed : { ok: false, error: '响应格式异常' };
    } catch (err) {
      return { ok: false, error: '响应解析失败' };
    }
  }

  /* 桥调用超时：回调丢失（壳异常/WebView 销毁）时 Promise 不能永久悬挂，
   * 否则 syncToFile 卡死后续写盘全丢。文件选择/权限授权类要等用户操作，
   * 给 5 分钟；普通读写类 30 秒。超时以 ok:false 兑现并清 pending。 */
  var USER_WAIT_METHODS = {
    pick_save_location: 1, open_file: 1, export_copy: 1, pick_assets_dir: 1,
    cast_connect: 1, cast_request_perms: 1
  };

  /* 安卓壳的回调入口：Kotlin 处理完成后 evaluateJavascript 调到这里。 */
  window.__lifeAsync = {
    resolve: function (callId, resultJson) {
      var entry = pending.get(callId);
      if (!entry) return;
      pending.delete(callId);
      clearTimeout(entry.timer);
      entry.resolve(parseResult(resultJson));
    }
  };

  function requestAndroid(method, args) {
    return new Promise(function (resolve) {
      var bridge = window.LifeBridge;
      if (!bridge || typeof bridge.request !== 'function') {
        resolve({ ok: false, error: '桥不可用' });
        return;
      }
      var callId = 'c' + (++seq);
      var timer = setTimeout(function () {
        if (!pending.has(callId)) return;
        pending.delete(callId);
        resolve({ ok: false, error: '原生调用超时' });
      }, USER_WAIT_METHODS[method] ? 5 * 60 * 1000 : 30 * 1000);
      pending.set(callId, { resolve: resolve, timer: timer });
      var raw = null;
      try {
        raw = bridge.request(method, JSON.stringify(args || {}), callId);
      } catch (err) {
        pending.delete(callId);
        clearTimeout(timer);
        resolve({ ok: false, error: String(err) });
        return;
      }
      var parsed = parseResult(raw);
      if (parsed.__async) return; /* 稍后由 __lifeAsync.resolve 兑现 */
      pending.delete(callId);
      clearTimeout(timer);
      resolve(parsed);
    });
  }

  function requestDesktop(method, args) {
    var api = window.pywebview && window.pywebview.api;
    if (!api || typeof api.request !== 'function') {
      return Promise.resolve({ ok: false, error: '桥不可用' });
    }
    return api.request(method, JSON.stringify(args || {})).then(parseResult, function () {
      return { ok: false, error: '调用失败' };
    });
  }

  function isDesktopShell() {
    return !!(window.pywebview && window.pywebview.api &&
      typeof window.pywebview.api.request === 'function');
  }

  function isAndroidShell() {
    return !!(window.LifeBridge && typeof window.LifeBridge.request === 'function');
  }

  function shellHint() {
    /* pywebview 会先注入 window.pywebview 占位对象（api 稍后 ready）；
     * 安卓壳加载时同步注入 window.LifeBridge。出现任一迹象就值得等。
     * pywebview 6.x 的 window.pywebview 在 NavigationCompleted 才注入（晚于
     * 页面脚本），但 WebView2 的 window.chrome.webview 宿主对象在文档脚本前
     * 就存在——普通 Chrome 只有 window.chrome 没有 .webview，不会误判。 */
    return typeof window.pywebview !== 'undefined' || typeof window.LifeBridge !== 'undefined' ||
      !!(window.chrome && window.chrome.webview);
  }

  function detect() {
    if (detectPromise) return detectPromise;
    detectPromise = new Promise(function (resolve) {
      var tries = 0;
      var maxTries = 20; /* 有壳迹象但对象未就绪时最多等 2 秒，不让文件恢复白等 */
      (function poll() {
        if (isDesktopShell()) {
          requestDesktop('info', {}).then(function (res) {
            info = res && res.ok ? res : null;
            resolve(info);
          });
          return;
        }
        if (isAndroidShell()) {
          requestAndroid('info', {}).then(function (res) {
            info = res && res.ok ? res : null;
            resolve(info);
          });
          return;
        }
        /* 没有任何壳迹象 = 普通浏览器：立即返回，文件恢复不等 2 秒探测。
         * 壳内注入晚于脚本执行的场景由 shellHint()（UA / 注入痕迹）兜住。 */
        if (!shellHint()) { resolve(null); return; }
        if (tries >= maxTries) { resolve(null); return; }
        tries += 1;
        setTimeout(poll, 100);
      })();
    });
    return detectPromise;
  }

  function call(method, args) {
    if (!info) return Promise.resolve({ ok: false, error: '桥不可用' });
    // 诊断打点 #9 统一入口：所有桥调用都经过这里（含音乐/书籍/更新模块），
    // 方法名是固定枚举；关闭态 LifeDiag.mark 是一次布尔判断。
    // diag_log / diag_set 自身不打点：慢日志行会再触发 diag_log，形成回环。
    var diagOn = method !== 'diag_log' && method !== 'diag_set' &&
      !!(window.LifeDiag && window.LifeDiag.enabled());
    var t0 = diagOn ? performance.now() : 0;
    var task = info.platform === 'android' ? requestAndroid(method, args) : requestDesktop(method, args);
    if (!diagOn) return task;
    return task.then(function (res) {
      var extra = { method: method };
      if (res && res.ok === false) {
        extra.err = res.needTree ? 'need_tree' :
          String(res.error || '').indexOf('超时') >= 0 ? 'timeout' : 'error';
      }
      if (res && res.needTree) extra.needTree = 1;
      window.LifeDiag.mark('bridge', performance.now() - t0, extra);
      return res;
    });
  }

  window.LifeBridgeClient = {
    detect: detect,
    call: call,
    platform: function () { return info ? info.platform : null; },
    version: function () { return info ? info.version : ''; },
    pickSaveLocation: function (defaultName) {
      return call('pick_save_location', { defaultName: defaultName || '人生日历.md' });
    },
    openFile: function () { return call('open_file', {}); },
    writeFile: function (text) { return call('write_file', { text: text }); },
    restoreSavedFile: function () { return call('restore_saved_file', {}); },
    clearSavedFile: function () { return call('clear_saved_file', {}); },
    readImage: function (path) { return call('read_image', { path: path || '' }); },
    /* 图片外置附件：写入 MD 同目录的 <base>.assets/（内容哈希命名）。 */
    saveAsset: function (dir, name, dataUrl) {
      return call('save_asset', { dir: dir, name: name, dataUrl: dataUrl });
    },
    /* 安卓 SAF 需要目录树授权才能写附件文件夹。 */
    hasAssetsDir: function () { return call('has_assets_dir', {}); },
    pickAssetsDir: function () { return call('pick_assets_dir', {}); },
    checkUpdate: function () { return call('check_update', {}); },
    applyUpdate: function () { return call('apply_update', {}); },
    /* 安卓壳导出副本（SAF 选位置）；桌面 / 浏览器仍走 <a download>。 */
    exportCopy: function (name, text) {
      return call('export_copy', { name: name || '人生日历.md', text: text || '' });
    }
  };
})();
