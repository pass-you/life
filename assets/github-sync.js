/*! github-sync.js —— 私有仓库同步（网页版 PAT）
 *
 * 只做「配置 / 探测 / 拉取 / 推送」四件事，不碰 DOM：
 *   LifeGithubSync.load()                    -> Promise<config|null>
 *   LifeGithubSync.save(cfg)                 -> Promise<config>
 *   LifeGithubSync.clear()                   -> Promise
 *   LifeGithubSync.normalize(cfg)            -> config
 *   LifeGithubSync.probe(cfg)                -> {ok, sha, size, exists, private, branch}
 *   LifeGithubSync.pull(cfg)                 -> {ok, text, sha, size}
 *   LifeGithubSync.push(cfg, text, sha, opts) -> {ok, sha} | {conflict, remote...} | {empty}
 *   LifeGithubSync.digest(text)              -> 正文摘要（剔除导出时间戳）
 *   LifeGithubSync.describe(result)          -> 中文错误文案
 *   LifeGithubSync.fetchAsset(cfg, path)     -> {ok, exists, bytes:Uint8Array} 二进制读附件
 *   LifeGithubSync.pushAssets(cfg, files)    -> {ok, commit} git data API 单提交批量传附件
 *   LifeGithubSync.assetExists(cfg, path)    -> {ok, exists, size} 上传前判重
 *
 * token 存在本机浏览器的 IndexedDB，同时随日历 md 头部行导出（换设备导入可恢复，明文），
 * 也不进 URL。请求只用 api.github.com（有 CORS），不经过任何第三方中转。
 */
(function () {
  'use strict';

  if (window.LifeGithubSync) return;

  var API = 'https://api.github.com';
  var DB_NAME = 'life-calendar-sync';
  var DB_VERSION = 1;
  var STORE = 'settings';
  var KEY = 'github';
  var META_KEY = 'github-meta';
  var DEFAULT_PATH = '人生日历.md';
  var TIMEOUT = 15000;
  // 最近一次 load/save 的配置：buildMarkdown() 是同步函数，靠它读到当前 token。
  var memory = null;

  function normalize(input) {
    var cfg = input || {};
    var owner = String(cfg.owner || '').trim().replace(/^@/, '');
    var repo = String(cfg.repo || '').trim();
    // 粘贴时常见的隐形字符（零宽空格、不间断空格、换行）会让 GitHub 认不出 token，
    // 而 trim 只处理首尾普通空白，所以这里整体剥掉所有空白与零宽字符。
    var token = String(cfg.token || '').replace(/[\s\u00a0\u3000\u200b-\u200f\ufeff]/g, '');
    var branch = String(cfg.branch || '').trim() || 'main';
    var path = String(cfg.path || '').trim().replace(/^\/+/, '') || DEFAULT_PATH;

    // 允许直接粘贴 https://github.com/owner/repo 或 owner/repo。
    var combined = owner && repo ? owner + '/' + repo : owner || repo;
    var match = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(combined) ||
      /^([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(combined);
    if (match) {
      owner = match[1];
      repo = match[2];
    }
    return {
      token: token,
      owner: owner,
      repo: repo,
      branch: branch,
      path: path
    };
  }

  function validConfig(cfg) {
    return !!(cfg && cfg.token && cfg.owner && cfg.repo);
  }

  /* ---------------- 本机存储（独立 IndexedDB，避免和文件句柄库互相升级） ---------------- */

  function openDb() {
    return new Promise(function (resolve, reject) {
      if (!('indexedDB' in window)) {
        reject(new Error('IndexedDB unavailable'));
        return;
      }
      var request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = function () {
        if (!request.result.objectStoreNames.contains(STORE)) {
          request.result.createObjectStore(STORE);
        }
      };
      request.onsuccess = function () { resolve(request.result); };
      request.onerror = function () { reject(request.error); };
    });
  }

  async function load() {
    try {
      var db = await openDb();
      var value = await new Promise(function (resolve, reject) {
        var tx = db.transaction(STORE, 'readonly');
        var request = tx.objectStore(STORE).get(KEY);
        request.onsuccess = function () { resolve(request.result || null); };
        request.onerror = function () { reject(request.error); };
      });
      db.close();
      if (!value) return null;
      var cfg = normalize(value);
      if (!validConfig(cfg)) return null;
      memory = cfg;
      return cfg;
    } catch (err) {
      return null;
    }
  }

  async function save(input) {
    var cfg = normalize(input);
    var db = await openDb();
    await new Promise(function (resolve, reject) {
      var tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).put({
        token: cfg.token,
        owner: cfg.owner,
        repo: cfg.repo,
        branch: cfg.branch,
        path: cfg.path,
        savedAt: Date.now()
      }, KEY);
      tx.oncomplete = function () { resolve(); };
      tx.onerror = function () { reject(tx.error); };
      tx.onabort = function () { reject(tx.error); };
    });
    db.close();
    memory = cfg;
    return cfg;
  }

  async function clear() {
    try {
      var db = await openDb();
      await new Promise(function (resolve, reject) {
        var tx = db.transaction(STORE, 'readwrite');
        tx.objectStore(STORE).delete(KEY);
        tx.objectStore(STORE).delete(META_KEY);
        tx.oncomplete = function () { resolve(); };
        tx.onerror = function () { reject(tx.error); };
        tx.onabort = function () { reject(tx.error); };
      });
      db.close();
    } catch (err) {
      /* 清不掉也不影响本次会话断开 */
    }
    memory = null;
  }

  // sha 与「上次同步的正文摘要」必须跨刷新保存：
  // 否则每次重开页面都会把「本地没改、云端没改」误判成冲突。
  async function saveMeta(input) {
    var meta = input || {};
    try {
      var db = await openDb();
      await new Promise(function (resolve, reject) {
        var tx = db.transaction(STORE, 'readwrite');
        tx.objectStore(STORE).put({
          sha: meta.sha || null,
          digest: String(meta.digest || ''),
          units: Number(meta.units) || 0,
          at: Date.now()
        }, META_KEY);
        tx.oncomplete = function () { resolve(); };
        tx.onerror = function () { reject(tx.error); };
        tx.onabort = function () { reject(tx.error); };
      });
      db.close();
    } catch (err) {
      /* 元数据写失败只会多一次比对，不影响正文同步 */
    }
  }

  async function loadMeta() {
    try {
      var db = await openDb();
      var value = await new Promise(function (resolve, reject) {
        var tx = db.transaction(STORE, 'readonly');
        var request = tx.objectStore(STORE).get(META_KEY);
        request.onsuccess = function () { resolve(request.result || null); };
        request.onerror = function () { reject(request.error); };
      });
      db.close();
      if (!value) return null;
      return {
        sha: value.sha || null,
        digest: String(value.digest || ''),
        units: Number(value.units) || 0,
        at: value.at || 0
      };
    } catch (err) {
      return null;
    }
  }

  /* ---------------- 网络 ---------------- */

  function headers(token, accept) {
    return {
      'Accept': accept || 'application/vnd.github+json',
      'Authorization': 'Bearer ' + token,
      'X-GitHub-Api-Version': '2022-11-28'
    };
  }

  function encodePath(path) {
    return String(path).split('/').map(encodeURIComponent).join('/');
  }

  function repoPath(cfg) {
    return '/repos/' + encodeURIComponent(cfg.owner) + '/' + encodeURIComponent(cfg.repo);
  }

  function filePath(cfg) {
    return repoPath(cfg) + '/contents/' + encodePath(cfg.path);
  }

  async function api(cfg, path, init) {
    var opts = init || {};
    var controller = null;
    var timer = 0;
    var requestInit = {
      method: opts.method || 'GET',
      headers: headers(cfg.token, opts.accept),
      cache: 'no-store'
    };
    if (opts.body !== undefined) {
      requestInit.headers['Content-Type'] = 'application/json';
      requestInit.body = JSON.stringify(opts.body);
    }
    if (typeof AbortController === 'function') {
      controller = new AbortController();
      requestInit.signal = controller.signal;
      timer = setTimeout(function () { controller.abort(); }, TIMEOUT);
    }

    var response;
    try {
      response = await fetch(API + path, requestInit);
    } catch (err) {
      return {
        ok: false,
        offline: true,
        error: (err && err.name === 'AbortError')
          ? '连接 GitHub 超时'
          : '网络不可用，无法连接 GitHub'
      };
    } finally {
      if (timer) clearTimeout(timer);
    }

    var data = null;
    var text = '';
    var bytes = null;
    try {
      if (opts.binary && response.ok) {
        // 二进制响应不能过 text/json（会破坏字节）；错误响应仍按 JSON 读原因。
        bytes = new Uint8Array(await response.arrayBuffer());
      } else if (opts.raw) {
        text = await response.text();
      } else {
        data = await response.json();
      }
    } catch (err) {
      data = null;
    }

    if (response.ok) {
      var okResult = { ok: true, status: response.status, data: data, text: text, headers: response.headers };
      if (bytes) okResult.bytes = bytes;
      return okResult;
    }

    var message = (data && data.message) || '';
    var result = {
      ok: false,
      status: response.status,
      error: message || ('GitHub 返回 ' + response.status),
      remaining: response.headers.get('x-ratelimit-remaining')
    };
    if (response.status === 401) {
      result.auth = true;
      result.error = 'token 无效或已过期';
    } else if (response.status === 403) {
      if (result.remaining === '0') {
        result.rateLimit = true;
        var reset = Number(response.headers.get('x-ratelimit-reset') || 0);
        result.resetAt = reset ? reset * 1000 : 0;
        result.error = 'GitHub 接口调用次数已用完';
      } else {
        result.forbidden = true;
        result.error = 'token 没有该仓库的读写权限';
      }
    } else if (response.status === 404) {
      result.notFound = true;
    } else if (response.status === 409 || (response.status === 422 && /sha|does not match/i.test(message))) {
      result.conflict = true;
      result.error = '云端文件已被其他设备改动';
    } else if (response.status === 429) {
      result.rateLimit = true;
      result.error = 'GitHub 接口请求过于频繁';
    } else if (response.status >= 500) {
      // 服务端瞬时故障与断网同类：静默退避重试，不打扰用户。
      result.offline = true;
      result.error = 'GitHub 服务暂时不可用（' + response.status + '）';
    }
    return result;
  }

  function branchQuery(cfg) {
    return '?ref=' + encodeURIComponent(cfg.branch);
  }

  /* ---------------- 404 归因 ----------------
   * GitHub 对「token 无权访问的私有仓库」一律返回 404 而不是 403，所以单纯看到 404
   * 无法区分「仓库不存在」「token 属于别的账号」「token 没勾这个仓库」。
   * 这里用两个只读接口把原因定位清楚：/user 看 token 属于谁，/user/repos 看它实际能看见什么。
   */

  function tokenShape(token) {
    var t = String(token || '');
    if (/^github_pat_/.test(t)) {
      return t.length === 93 ? '' : 'token 长度 ' + t.length + ' 位（GitHub 固定 93 位），很可能没复制完整';
    }
    if (/^gh[opsur]_/.test(t)) {
      return t.length === 40 ? '' : 'token 长度 ' + t.length + ' 位（GitHub 固定 40 位），很可能没复制完整';
    }
    return 'token 既不以 ghp_ 也不以 github_pat_ 开头，可能粘错了内容';
  }

  async function diagnose(cfg) {
    var me = await api(cfg, '/user');
    if (!me.ok) return null;
    var login = String((me.data && me.data.login) || '');
    var out = { login: login, ownerMismatch: false, visible: null, sampled: 0 };
    if (login && login.toLowerCase() !== cfg.owner.toLowerCase()) {
      out.ownerMismatch = true;
      return out;
    }
    var list = await api(cfg, '/user/repos?per_page=100&sort=updated');
    if (list.ok && Array.isArray(list.data)) {
      var full = (cfg.owner + '/' + cfg.repo).toLowerCase();
      out.sampled = list.data.length;
      out.visible = list.data.some(function (item) {
        return String((item && item.full_name) || '').toLowerCase() === full;
      });
    }
    return out;
  }

  function notFoundHint(cfg, diag) {
    var tips = [];
    var shape = tokenShape(cfg.token);
    if (shape) tips.push(shape);
    if (!diag) {
      tips.push('这个 token 连账号信息都读不到，请重新生成后再试');
      return tips.join('；');
    }
    var target = cfg.owner + '/' + cfg.repo;
    if (diag.ownerMismatch) {
      tips.push('这个 token 属于账号 ' + diag.login + '，但仓库填的是 ' + target +
        '：私有仓库只能用它所有者自己的 token 读，请把仓库改成 ' + diag.login + '/… 或换成 ' + cfg.owner + ' 账号的 token');
      return tips.join('；');
    }
    if (diag.visible === false) {
      tips.push('token 属于 ' + diag.login + '，但它能看见的仓库里没有 ' + cfg.repo +
        (diag.sampled >= 100 ? '（该账号仓库超过 100 个，此项仅供参考）' : '') +
        '：Fine-grained token 要在 Repository access 里勾上这个仓库并给 Contents: Read and write，classic token 要勾 repo 权限');
      return tips.join('；');
    }
    tips.push('token 能看到 ' + target + '，但仍返回 404：请确认仓库名拼写、仓库是否已删除或改名、分支 ' +
      cfg.branch + ' 是否存在');
    return tips.join('；');
  }

  /* ---------------- 探测 ---------------- */

  async function probe(input) {
    var cfg = normalize(input);
    if (!validConfig(cfg)) return { ok: false, error: '请先填写 token 和仓库' };

    var repo = await api(cfg, repoPath(cfg));
    if (!repo.ok) {
      if (repo.notFound) {
        var diag = await diagnose(cfg);
        return {
          ok: false,
          notFound: true,
          diagAuthOk: !!diag,
          error: '仓库 ' + cfg.owner + '/' + cfg.repo + ' 不存在，或 token 无权访问',
          hint: notFoundHint(cfg, diag)
        };
      }
      return repo;
    }

    var info = repo.data || {};
    var file = await api(cfg, filePath(cfg) + branchQuery(cfg));
    if (file.ok && file.data && (file.data.type === 'file' || file.data.sha)) {
      return {
        ok: true,
        sha: file.data.sha,
        size: file.data.size || 0,
        exists: true,
        private: !!info.private,
        branch: cfg.branch,
        repo: cfg.owner + '/' + cfg.repo,
        defaultBranch: info.default_branch || cfg.branch,
        empty: false
      };
    }
    if (file.status === 404) {
      // 空仓库（没有任何提交）时分支还不存在，按「云端无文件」处理，首次推送会建出分支。
      var empty = !info.size || info.size === 0;
      return {
        ok: true,
        sha: null,
        size: 0,
        exists: false,
        private: !!info.private,
        branch: cfg.branch,
        repo: cfg.owner + '/' + cfg.repo,
        defaultBranch: info.default_branch || cfg.branch,
        empty: empty
      };
    }
    return file;
  }

  /* ---------------- 拉取 ---------------- */

  // 让出主线程：MB 级正文的编解码若一口气跑完，手机端每次同步都掉帧甚至假死。
  // 不用 setTimeout(0)：嵌套超过 5 层被钳到 ≥4ms，几十块就是几百毫秒纯等待；
  // MessageChannel 的 macrotask 无钳制，渲染与输入照常插队。
  var yieldChannel = typeof MessageChannel === 'function' ? new MessageChannel() : null;
  var yieldQueue = [];
  if (yieldChannel) {
    yieldChannel.port1.onmessage = function () {
      var resolve = yieldQueue.shift();
      if (resolve) resolve();
    };
  }
  function yieldToMain() {
    if (typeof scheduler !== 'undefined' && scheduler.yield) return scheduler.yield();
    if (yieldChannel) {
      return new Promise(function (resolve) {
        yieldQueue.push(resolve);
        yieldChannel.port2.postMessage(0);
      });
    }
    return new Promise(function (resolve) { setTimeout(resolve, 0); });
  }
  // 诊断打点 #2（同步模块同款让出）：让出前后差值 = 主线程排队延迟。
  function yieldDiag() {
    if (!window.LifeDiag || !window.LifeDiag.enabled()) return yieldToMain();
    var t0 = performance.now();
    return yieldToMain().then(function () {
      window.LifeDiag.mark('yield.lag', performance.now() - t0);
    });
  }


  // 分块解码 + 块间让出：atob/TextDecoder 每块 ≤256KB，主线程单次占用毫秒级。
  async function decodeBase64Async(value) {
    var clean = String(value || '').replace(/\s+/g, '');
    var decoder = new TextDecoder('utf-8');
    var chunk = 0x40000 - (0x40000 % 4); // 4 的倍数：块边界不切断 base64 量子
    var parts = [];
    // 诊断打点 #3：每块耗时入桶（MB 级 base64 是手机端掉帧主因之一），块间让出延迟同记。
    var diagOn = !!(window.LifeDiag && window.LifeDiag.enabled());
    var diagSize = diagOn ? window.LifeDiag.sizeBucket(clean.length * 0.75) : '';
    for (var i = 0; i < clean.length; i += chunk) {
      var t0 = diagOn ? performance.now() : 0;
      var binary = atob(clean.slice(i, i + chunk));
      var bytes = new Uint8Array(binary.length);
      for (var j = 0; j < binary.length; j += 1) bytes[j] = binary.charCodeAt(j);
      // stream:true 保留跨块的多字节 UTF-8 序列（块按字节切，可能落在字符中间）。
      parts.push(decoder.decode(bytes, { stream: true }));
      if (diagOn) window.LifeDiag.mark('sync.decode', performance.now() - t0, { size: diagSize });
      if (i + chunk < clean.length) await yieldDiag();
    }
    parts.push(decoder.decode());
    return parts.join('');
  }

  // 分块编码 + 块间让出：每块 192KB（3 的倍数，块边界不产生跨块 padding）。
  async function encodeBase64Async(text) {
    var bytes = new TextEncoder().encode(String(text));
    var chunk = 0x30000; // 196608 = 3 * 65536
    var parts = [];
    var diagOn = !!(window.LifeDiag && window.LifeDiag.enabled());
    var diagSize = diagOn ? window.LifeDiag.sizeBucket(bytes.length) : '';
    for (var i = 0; i < bytes.length; i += chunk) {
      var t0 = diagOn ? performance.now() : 0;
      var slice = bytes.subarray(i, i + chunk);
      var binary = '';
      for (var j = 0; j < slice.length; j += 0x8000) {
        binary += String.fromCharCode.apply(null, slice.subarray(j, j + 0x8000));
      }
      parts.push(btoa(binary));
      if (diagOn) window.LifeDiag.mark('sync.encode', performance.now() - t0, { size: diagSize });
      if (i + chunk < bytes.length) await yieldDiag();
    }
    return parts.join('');
  }

  async function pull(input) {
    var cfg = normalize(input);
    if (!validConfig(cfg)) return { ok: false, error: '请先填写 token 和仓库' };

    var file = await api(cfg, filePath(cfg) + branchQuery(cfg));
    if (file.status === 404) {
      return { ok: true, exists: false, sha: null, size: 0, text: '' };
    }
    if (!file.ok) {
      if (file.notFound) {
        return {
          ok: false,
          notFound: true,
          error: '云端还没有 ' + cfg.path + '，可以先从本地推送'
        };
      }
      return file;
    }

    var data = file.data || {};
    if (typeof data.content === 'string' && data.content) {
      return {
        ok: true,
        exists: true,
        sha: data.sha,
        size: data.size || 0,
        text: await decodeBase64Async(data.content)
      };
    }

    // 超过 1 MB 时 contents 接口不回内容，改用 raw 媒体类型读。
    // raw:true 让 api 按文本读响应；漏传会把 raw Markdown 送进 response.json() 抛异常，
    // text 恒为空串——>1MB 云端文件在拉取/冲突判定/自动恢复三处全部失效。
    var raw = await api(cfg, filePath(cfg) + branchQuery(cfg), { accept: 'application/vnd.github.raw', raw: true });
    if (!raw.ok) return raw;
    return {
      ok: true,
      exists: true,
      sha: data.sha,
      size: data.size || 0,
      text: raw.text
    };
  }

  /* ---------------- 推送 ---------------- */

  async function latestRemote(cfg) {
    var res = await pull(cfg);
    if (!res.ok) return null;
    return res.exists ? res : { ok: true, exists: false, sha: null, text: '', size: 0 };
  }

  async function put(cfg, text, sha, useBranch) {
    var body = {
      message: '更新人生日历 ' + new Date().toISOString().slice(0, 16).replace('T', ' '),
      content: await encodeBase64Async(text)
    };
    if (useBranch !== false) body.branch = cfg.branch;
    if (sha) body.sha = sha;
    var res = await api(cfg, filePath(cfg), { method: 'PUT', body: body });
    if (!res.ok) return res;
    var data = res.data || {};
    return {
      ok: true,
      sha: data.content ? data.content.sha : '',
      commit: data.commit ? data.commit.sha : ''
    };
  }

  async function push(input, text, sha, options) {
    var cfg = normalize(input);
    if (!validConfig(cfg)) return { ok: false, error: '请先填写 token 和仓库' };
    // 空文件防线（最后一道闸）：正文没有任何记录章节（## ）时拒绝推送，
    // 只有调用方显式 allowEmpty（冲突弹窗里用户确认覆盖）才放行。
    if (!(options && options.allowEmpty) && !/^## /m.test(String(text || ''))) {
      return { ok: false, empty: true, error: '正文没有任何记录，已阻止上传空文件' };
    }

    var res = await put(cfg, text, sha || null, true);
    if (res.ok) return res;

    // 空仓库里指定分支还不存在：退回不指定分支，让 GitHub 自己建默认分支。
    // 422 也可能是 sha 不匹配（已标记 conflict），那种情况绝不能重试成「新建」。
    if (sha && !res.conflict && (res.notFound || res.status === 422)) {
      var retry = await put(cfg, text, null, false);
      if (retry.ok) return retry;
    }
    if (!sha && !res.conflict && (res.notFound || res.status === 422)) {
      var create = await put(cfg, text, null, false);
      if (create.ok) return create;
    }

    if (res.conflict) {
      var remote = await latestRemote(cfg);
      return {
        ok: false,
        conflict: true,
        error: res.error,
        remote: remote,
        remoteText: remote ? remote.text : '',
        remoteSha: remote ? remote.sha : null
      };
    }
    return res;
  }

  /* ---------------- 图片附件（<base>.assets 目录，内容哈希命名） ---------------- */

  // 二进制安全读取：contents 的 raw 媒体类型上限 100MB，覆盖 8MB 附件绰绰有余。
  async function fetchAsset(input, path) {
    var cfg = normalize(input);
    if (!validConfig(cfg)) return { ok: false, error: '请先填写 token 和仓库' };
    var res = await api(cfg, repoPath(cfg) + '/contents/' + encodePath(path) + branchQuery(cfg), {
      accept: 'application/vnd.github.raw',
      binary: true
    });
    if (res.ok) return { ok: true, exists: true, bytes: res.bytes };
    if (res.status === 404) return { ok: true, exists: false };
    return res;
  }

  // 上传前判重：只取 contents 元数据（size），避免为已存在的附件重复建 blob。
  async function assetExists(input, path) {
    var cfg = normalize(input);
    if (!validConfig(cfg)) return { ok: false, error: '请先填写 token 和仓库' };
    var res = await api(cfg, repoPath(cfg) + '/contents/' + encodePath(path) + branchQuery(cfg));
    if (res.ok) return { ok: true, exists: true, size: (res.data && res.data.size) || 0 };
    if (res.status === 404) return { ok: true, exists: false };
    return res;
  }

  // git data API 单提交批量上传：blob → tree → commit → ref，附件再多也只产生一个提交。
  async function pushAssets(input, files) {
    var cfg = normalize(input);
    if (!validConfig(cfg)) return { ok: false, error: '请先填写 token 和仓库' };
    var list = Array.isArray(files) ? files : [];
    if (!list.length) return { ok: true, skipped: true };

    var git = repoPath(cfg) + '/git';
    var branch = encodeURIComponent(cfg.branch);
    var ref = await api(cfg, git + '/ref/heads/' + branch);
    var empty = false;
    var commitSha = null;
    var baseTree = null;
    if (ref.ok) {
      commitSha = ref.data && ref.data.object && ref.data.object.sha;
      var head = await api(cfg, git + '/commits/' + commitSha);
      if (!head.ok) return head;
      baseTree = head.data && head.data.tree && head.data.tree.sha;
    } else if (ref.status === 404) {
      // 空仓库：分支还不存在，最后用 POST /git/refs 建出来。
      empty = true;
    } else {
      return ref;
    }

    var entries = [];
    for (var i = 0; i < list.length; i += 1) {
      var blob = await api(cfg, git + '/blobs', {
        method: 'POST',
        body: { content: list[i].base64, encoding: 'base64' }
      });
      if (!blob.ok) return blob;
      entries.push({ path: String(list[i].path), mode: '100644', type: 'blob', sha: blob.data.sha });
    }

    var treeBody = { tree: entries };
    if (!empty) treeBody.base_tree = baseTree;
    var tree = await api(cfg, git + '/trees', { method: 'POST', body: treeBody });
    if (!tree.ok) return tree;

    var commit = await api(cfg, git + '/commits', {
      method: 'POST',
      body: { message: '同步日历图片附件', tree: tree.data.sha, parents: empty ? [] : [commitSha] }
    });
    if (!commit.ok) return commit;
    var sha = commit.data.sha;

    var update = empty
      ? await api(cfg, git + '/refs', { method: 'POST', body: { ref: 'refs/heads/' + cfg.branch, sha: sha } })
      : await api(cfg, git + '/refs/heads/' + branch, { method: 'PATCH', body: { sha: sha, force: false } });
    if (!update.ok) {
      // PATCH 422 = non-fast-forward：别的设备刚推过，调用方需要先拉再重试。
      if (!empty && update.status === 422) {
        return { ok: false, conflict: true, error: '云端分支已被其他设备改动' };
      }
      return update;
    }
    return { ok: true, commit: sha };
  }

  /* ---------------- 摘要与文案 ---------------- */

  // 导出时间每次都会变，比对正文时必须剔除，否则会不停产生空提交。
  // 正文摘要按原串缓存：同一份文本在 push/pull/冲突比对里会被反复 digest，
  // MB 级正文逐字符 FNV 一次要几十毫秒，缓存后重复调用零成本。
  var digestCache = new Map();
  function digest(text) {
    var source = String(text == null ? '' : text);
    var hit = digestCache.get(source);
    if (hit !== undefined) return hit;
    var normalized = source
      .replace(/^\uFEFF/, '')
      .replace(/\r\n?/g, '\n')
      .split('\n')
      .filter(function (line) { return !/^- 导出时间：/.test(line); })
      .join('\n')
      .replace(/\s+$/, '');
    var hash = 0x811c9dc5;
    for (var i = 0; i < normalized.length; i += 1) {
      hash ^= normalized.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    var out = normalized.length + ':' + hash.toString(16);
    if (digestCache.size >= 4) digestCache.clear();
    digestCache.set(source, out);
    return out;
  }

  function describe(result) {
    if (!result) return '未知错误';
    if (result.offline) return result.error || '网络不可用';
    if (result.auth) return 'token 无效或已过期，请重新填写';
    if (result.forbidden) return 'token 没有该仓库 Contents 读写权限';
    if (result.rateLimit) {
      var wait = result.resetAt ? Math.max(1, Math.ceil((result.resetAt - Date.now()) / 60000)) : 0;
      return 'GitHub 接口调用次数已用完' + (wait ? '，约 ' + wait + ' 分钟后恢复' : '');
    }
    if (result.notFound) {
      return (result.error || '仓库或文件不存在，或 token 无权访问') + (result.hint ? '。' + result.hint : '');
    }
    if (result.conflict) return '云端文件已被改动，需要先处理冲突';
    return result.error || '同步失败';
  }

  window.LifeGithubSync = {
    DEFAULT_PATH: DEFAULT_PATH,
    normalize: normalize,
    valid: validConfig,
    last: function () { return memory; },
    load: load,
    save: save,
    clear: clear,
    loadMeta: loadMeta,
    saveMeta: saveMeta,
    probe: probe,
    pull: pull,
    push: push,
    fetchAsset: fetchAsset,
    pushAssets: pushAssets,
    assetExists: assetExists,
    digest: digest,
    describe: describe
  };
})();
