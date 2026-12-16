/* diagnostics.js —— 真机卡顿 / WebView 问题脱敏诊断采集器
 *
 * 借鉴 Velopack 的诊断体系（共享日志、慢操作耗时打点、用户一键带报告），
 * 但采集默认关闭、显式开启、只存本机、绝不自动上传：
 *   - 关闭态零开销：不注册 observer、不起 rAF 探针，mark() 是一次布尔判断。
 *   - 开启态：longtask/event 由浏览器推送；rAF 帧距探针只在页面可见且
 *     最近 10 秒有交互时运行，空闲自动停；聚合用增量公式（count/sum/max +
 *     固定 6 桶直方图），不排序、不存原始数组，常驻内存 O(桶数)。
 *   - 脱敏走序列化白名单：逐字段挑选构造导出对象；打点名 / 方法名 / 原因码
 *     全部是固定枚举，日记正文、文件名、路径、URL、Key、异常原文一律不进报告。
 *
 * 用法：
 *   LifeDiag.configure({platform, version})  启动时补环境信息（app.js）
 *   LifeDiag.setEnabled(on) / setDetail(on)  设置页开关（localStorage 持久化）
 *   LifeDiag.mark(name, ms, extra)           业务打点（白名单拒收非法名/字段）
 *   LifeDiag.gauge(name, value)              瞬时量（如投屏 fps 窗口均值）
 *   LifeDiag.sizeBucket(bytes)               字节数 → 分桶枚举
 *   LifeDiag.export()                        脱敏 JSON（设置页下载）
 *   LifeDiag.clear()                         清除本机全部诊断数据
 *   LifeDiag.onRecord(fn)                    订阅口（仿 Velopack SetLogger；
 *                                            只推慢事件 ≥100ms 或带原因码的记录）
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.LifeDiag = api;
})(typeof window !== 'undefined' ? window : null, function () {
  'use strict';

  /* ---------------- 白名单（新增打点必须同时进表，否则拒收） ---------------- */

  const MARK_NAMES = [
    'md.parse', 'md.build', 'yield.lag', 'sync.encode', 'sync.decode', 'hash',
    'audio.load', 'music.import', 'cast.frame', 'map.frame', 'graph.frame',
    'bridge', 'bridge.queue', 'update.apply',
    'longtask', 'event', 'frame.gap'
  ];
  const GAUGE_NAMES = ['cast.fps'];
  const CHANNELS = ['subtle', 'worker', 'main', 'serve', 'blob', 'fs', 'opfs', 'bridge', 'delta', 'full'];
  const ERR_CODES = ['timeout', 'read_error', 'missing', 'format', 'storage', 'duplicate',
    'need_tree', 'checksum', 'network', 'cancelled', 'error', 'unknown'];
  const SIZE_BUCKETS = ['<1MB', '1-5MB', '5-20MB', '>20MB'];
  const ATTRS = ['window', 'iframe', 'embed', 'object', 'unknown'];
  const STAGES = ['manifest', 'download', 'verify', 'mirror', 'handoff'];
  const EVENT_KINDS = ['pointerdown', 'pointerup', 'keydown', 'click', 'other'];
  const BRIDGE_METHODS = ['info', 'pick_save_location', 'open_file', 'export_copy',
    'write_file', 'restore_saved_file', 'clear_saved_file', 'read_image', 'save_asset',
    'pick_assets_dir', 'has_assets_dir', 'save_music', 'read_music', 'list_music',
    'delete_music', 'music_info', 'fetch_url', 'check_update', 'apply_update',
    'cast_info', 'cast_connect', 'cast_start', 'cast_stop', 'cast_disconnect',
    'cast_watch_pc', 'cast_standby', 'cast_open_control', 'cast_request_perms',
    'cast_open_notify_access', 'cast_foreground', 'diag_set', 'diag_log', 'other'];
  const STORAGE_CHANNELS = ['bridge', 'fs', 'serve', 'opfs'];

  const HIST_EDGES = [0, 16, 50, 100, 250, 1000, 2000]; // 末桶 >1000 估算上界取 2000
  const EVENT_CAP = 2000;
  const ON_KEY = 'life.diag.on';
  const DETAIL_KEY = 'life.diag.detail';
  const SESSIONS_KEY = 'life.diag.sessions';
  const SESSIONS_MAX = 5;
  const SESSIONS_BYTES = 32 * 1024;

  /* ---------------- 状态 ---------------- */

  let enabled = false;
  let detail = false;
  let env = { platform: 'web', version: '' };
  let sessionStart = 0;
  let metrics = Object.create(null);   // name -> 聚合行
  let events = [];                     // 环形缓冲（明细开关开启时才写）
  let eventHead = 0;
  let subscribers = [];
  let longtaskTotalMs = 0;
  let fgSwitches = 0;
  let heap = { first: -1, peak: -1, last: -1 };
  let jankFrames = 0;
  let totalFrames = 0;
  let lastChannel = '';
  let observers = [];
  let heapTimer = 0;
  let rafId = 0;
  let rafPrev = 0;
  let lastInput = 0;
  let probesBound = false;

  const hasWin = typeof window !== 'undefined' && typeof document !== 'undefined';
  const now = typeof performance !== 'undefined' && performance.now
    ? function () { return performance.now(); }
    : function () { return Date.now(); };

  function pref(key, value) {
    try {
      if (value === undefined) return localStorage.getItem(key);
      if (value === null) localStorage.removeItem(key);
      else localStorage.setItem(key, value);
    } catch (err) { /* 隐私模式：本次会话仍生效 */ }
    return null;
  }

  function sizeBucket(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1048576) return '<1MB';
    if (n < 5 * 1048576) return '1-5MB';
    if (n < 20 * 1048576) return '5-20MB';
    return '>20MB';
  }

  /* extra 逐字段白名单清洗：枚举字段必须在表内，整数字段钳制范围，
   * 其余一律丢弃——不是「先全量再删敏感字段」。 */
  function cleanExtra(extra) {
    if (!extra || typeof extra !== 'object') return null;
    const out = {};
    const pick = function (key, list) {
      if (list.indexOf(extra[key]) >= 0) out[key] = extra[key];
    };
    pick('channel', CHANNELS);
    pick('err', ERR_CODES);
    pick('size', SIZE_BUCKETS);
    pick('attr', ATTRS);
    pick('stage', STAGES);
    pick('ev', EVENT_KINDS);
    pick('method', BRIDGE_METHODS);
    if (Number.isFinite(extra.segments)) out.segments = Math.max(0, Math.min(1e6, Math.round(extra.segments)));
    if (extra.pull === 1 || extra.pull === true) out.pull = 1;
    if (extra.needTree === 1 || extra.needTree === true) out.needTree = 1;
    if (typeof extra.dim === 'string' && /^\d{2,4}x\d{2,4}$/.test(extra.dim)) out.dim = extra.dim;
    if (out.channel && STORAGE_CHANNELS.indexOf(out.channel) >= 0) lastChannel = out.channel;
    return Object.keys(out).length ? out : null;
  }

  function metricRow(name) {
    let row = metrics[name];
    if (!row) {
      row = metrics[name] = {
        count: 0, sumMs: 0, maxMs: 0, hist: [0, 0, 0, 0, 0, 0],
        err: Object.create(null), channel: Object.create(null),
        byMethod: Object.create(null), size: Object.create(null), stage: Object.create(null)
      };
    }
    return row;
  }

  function histIndex(ms) {
    for (let i = 1; i < 6; i += 1) if (ms < HIST_EDGES[i]) return i - 1;
    return 5;
  }

  /* p50/p95 由直方图桶线性插值估算（导出里标注 estimated）。 */
  function histQuantile(hist, q) {
    let total = 0;
    for (let i = 0; i < 6; i += 1) total += hist[i];
    if (!total) return 0;
    const target = q * total;
    let acc = 0;
    for (let i = 0; i < 6; i += 1) {
      if (acc + hist[i] >= target && hist[i] > 0) {
        const lo = HIST_EDGES[i];
        const hi = HIST_EDGES[i + 1];
        return Math.round(lo + (hi - lo) * ((target - acc) / hist[i]));
      }
      acc += hist[i];
    }
    return Math.round(HIST_EDGES[6]);
  }

  function pushEvent(record) {
    if (events.length < EVENT_CAP) events.push(record);
    else { events[eventHead] = record; eventHead = (eventHead + 1) % EVENT_CAP; }
  }

  function notify(record) {
    // 订阅口只推慢事件 / 失败：yield.lag 每秒上百次，不能全量推给日志接收器。
    if (record.ms < 100 && !(record.extra && record.extra.err)) return;
    for (let i = 0; i < subscribers.length; i += 1) {
      try { subscribers[i](record); } catch (err) { /* 接收器异常不影响采集 */ }
    }
  }

  function mark(name, ms, extra) {
    if (!enabled) return false;
    if (MARK_NAMES.indexOf(name) < 0) return false;
    const value = Number(ms);
    if (!Number.isFinite(value) || value < 0) return false;
    const msR = Math.round(value * 10) / 10;
    const clean = cleanExtra(extra);
    const row = metricRow(name);
    row.count += 1;
    row.sumMs += msR;
    if (msR > row.maxMs) row.maxMs = msR;
    row.hist[histIndex(msR)] += 1;
    if (clean) {
      if (clean.err) row.err[clean.err] = (row.err[clean.err] || 0) + 1;
      if (clean.channel) row.channel[clean.channel] = (row.channel[clean.channel] || 0) + 1;
      if (clean.size) row.size[clean.size] = (row.size[clean.size] || 0) + 1;
      if (clean.stage) row.stage[clean.stage] = (row.stage[clean.stage] || 0) + 1;
      if (clean.method) {
        const m = row.byMethod[clean.method] || (row.byMethod[clean.method] = { count: 0, maxMs: 0 });
        m.count += 1;
        if (msR > m.maxMs) m.maxMs = msR;
      }
    }
    if (name === 'longtask') longtaskTotalMs += msR;
    if (name === 'frame.gap') jankFrames += 1;
    const record = { t: Math.round(now() - sessionStart), kind: 'mark', name: name, ms: msR };
    if (clean) record.extra = clean;
    if (detail) pushEvent(record);
    notify(record);
    return true;
  }

  function gauge(name, value) {
    if (!enabled) return false;
    if (GAUGE_NAMES.indexOf(name) < 0) return false;
    const v = Number(value);
    if (!Number.isFinite(v)) return false;
    let row = metrics[name];
    if (!row) row = metrics[name] = { gauge: true, count: 0, sum: 0, min: v, max: v, last: v };
    row.count += 1;
    row.sum += v;
    if (v < row.min) row.min = v;
    if (v > row.max) row.max = v;
    row.last = v;
    return true;
  }

  /* ---------------- 通用探针（只在开启态注册） ---------------- */

  function sampleHeap() {
    if (!hasWin || !performance.memory) return;
    const mb = Math.round(performance.memory.usedJSHeapSize / 1048576);
    if (heap.first < 0) heap.first = mb;
    if (mb > heap.peak) heap.peak = mb;
    heap.last = mb;
  }

  function startRaf() {
    if (rafId || !hasWin || document.hidden) return;
    rafPrev = now();
    const loop = function () {
      rafId = 0;
      if (!enabled || document.hidden) return;
      const ts = now();
      // 空闲自动停：最近 10 秒无交互就不再排下一帧，输入/回前台时重启。
      if (ts - lastInput > 10000) return;
      const gap = ts - rafPrev;
      rafPrev = ts;
      totalFrames += 1;
      if (gap > 100) mark('frame.gap', gap);
      rafId = requestAnimationFrame(loop);
    };
    rafId = requestAnimationFrame(loop);
  }

  function stopRaf() {
    if (rafId && hasWin) cancelAnimationFrame(rafId);
    rafId = 0;
  }

  function onInput() {
    lastInput = now();
    if (enabled) startRaf();
  }

  function onVisibility() {
    if (!enabled) return;
    if (document.hidden) {
      stopRaf();
      saveSession();
    } else {
      fgSwitches += 1;
      lastInput = now();
      startRaf();
    }
  }

  function startProbes() {
    if (!hasWin) return;
    sessionStart = now();
    lastInput = now();
    sampleHeap();
    if (!probesBound) {
      document.addEventListener('pointerdown', onInput, { passive: true, capture: true });
      document.addEventListener('keydown', onInput, { passive: true, capture: true });
      document.addEventListener('visibilitychange', onVisibility);
      window.addEventListener('pagehide', saveSession);
      probesBound = true;
    }
    startRaf();
    if (typeof PerformanceObserver === 'function') {
      try {
        const lt = new PerformanceObserver(function (list) {
          list.getEntries().forEach(function (entry) {
            const attr = entry.attribution && entry.attribution[0] && entry.attribution[0].containerType;
            mark('longtask', entry.duration, { attr: ATTRS.indexOf(attr) >= 0 ? attr : 'unknown' });
          });
        });
        lt.observe({ entryTypes: ['longtask'] });
        observers.push(lt);
      } catch (err) { /* WebView 不支持 longtask：rAF 探针兜底 */ }
      try {
        if (PerformanceObserver.supportedEntryTypes &&
            PerformanceObserver.supportedEntryTypes.indexOf('event') >= 0) {
          const ev = new PerformanceObserver(function (list) {
            list.getEntries().forEach(function (entry) {
              const processing = entry.processingEnd - entry.processingStart;
              mark('event', processing, { ev: EVENT_KINDS.indexOf(entry.name) >= 0 ? entry.name : 'other' });
            });
          });
          ev.observe({ type: 'event', durationThreshold: 40 });
          observers.push(ev);
        }
      } catch (err) { /* event timing 不可用则跳过 */ }
    }
    heapTimer = setInterval(sampleHeap, 30000);
  }

  function stopProbes() {
    observers.forEach(function (o) { try { o.disconnect(); } catch (err) { /* 已断开 */ } });
    observers = [];
    stopRaf();
    if (heapTimer) { clearInterval(heapTimer); heapTimer = 0; }
    if (probesBound && hasWin) {
      document.removeEventListener('pointerdown', onInput, { capture: true });
      document.removeEventListener('keydown', onInput, { capture: true });
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', saveSession);
      probesBound = false;
    }
  }

  /* ---------------- 会话摘要持久化（只存本机，最近 5 次，≤32KB） ---------------- */

  function sessionSummary() {
    const yieldRow = metrics['yield.lag'];
    return {
      date: new Date().toISOString().slice(0, 10),
      durationMin: Math.round((now() - sessionStart) / 60000),
      foregroundSwitches: fgSwitches,
      jankRatio: totalFrames ? Math.round((jankFrames / totalFrames) * 1000) / 1000 : 0,
      longtaskTotalMs: Math.round(longtaskTotalMs),
      yieldLagP95Ms: yieldRow ? histQuantile(yieldRow.hist, 0.95) : 0,
      heapMB: { first: heap.first, peak: heap.peak, last: heap.last },
      marks: Object.keys(metrics).length
    };
  }

  function saveSession() {
    if (!enabled || !sessionStart || !Object.keys(metrics).length) return;
    let list = [];
    try { list = JSON.parse(pref(SESSIONS_KEY) || '[]') || []; } catch (err) { list = []; }
    if (!Array.isArray(list)) list = [];
    list.push(sessionSummary());
    while (list.length > SESSIONS_MAX) list.shift();
    let text = JSON.stringify(list);
    while (text.length > SESSIONS_BYTES && list.length > 1) { list.shift(); text = JSON.stringify(list); }
    if (text.length <= SESSIONS_BYTES) pref(SESSIONS_KEY, text);
  }

  function pastSessions() {
    try {
      const list = JSON.parse(pref(SESSIONS_KEY) || '[]');
      if (!Array.isArray(list)) return [];
      // 读回也走白名单：localStorage 可能被外部改写，不信任其中多余字段。
      return list.slice(-SESSIONS_MAX).map(function (s) {
        if (!s || typeof s !== 'object') return null;
        return {
          date: typeof s.date === 'string' ? s.date.slice(0, 10) : '',
          durationMin: Number(s.durationMin) || 0,
          foregroundSwitches: Number(s.foregroundSwitches) || 0,
          jankRatio: Number(s.jankRatio) || 0,
          longtaskTotalMs: Number(s.longtaskTotalMs) || 0,
          yieldLagP95Ms: Number(s.yieldLagP95Ms) || 0,
          marks: Number(s.marks) || 0
        };
      }).filter(Boolean);
    } catch (err) { return []; }
  }

  /* ---------------- 开关 ---------------- */

  function setEnabled(on) {
    const next = !!on;
    if (next === enabled) return;
    if (enabled && !next) saveSession();
    enabled = next;
    pref(ON_KEY, next ? '1' : '0');
    if (next) startProbes();
    else stopProbes();
  }

  function setDetail(on) {
    detail = !!on;
    pref(DETAIL_KEY, detail ? '1' : '0');
    if (!detail) { events = []; eventHead = 0; }
  }

  function configure(options) {
    if (!options) return;
    if (options.platform === 'web' || options.platform === 'desktop' || options.platform === 'android') {
      env.platform = options.platform;
    }
    if (typeof options.version === 'string') env.version = options.version.slice(0, 20);
  }

  function clear() {
    metrics = Object.create(null);
    events = [];
    eventHead = 0;
    longtaskTotalMs = 0;
    fgSwitches = 0;
    jankFrames = 0;
    totalFrames = 0;
    heap = { first: -1, peak: -1, last: -1 };
    lastChannel = '';
    sessionStart = enabled ? now() : 0;
    pref(SESSIONS_KEY, null);
    sampleHeap();
  }

  /* ---------------- 脱敏导出（序列化白名单） ---------------- */

  function exportEnv() {
    const caps = {
      worker: typeof Worker === 'function',
      subtle: !!(typeof crypto !== 'undefined' && crypto.subtle && crypto.subtle.digest),
      schedulerYield: !!(typeof scheduler !== 'undefined' && scheduler.yield),
      longtask: typeof PerformanceObserver === 'function' &&
        !!(PerformanceObserver.supportedEntryTypes &&
          PerformanceObserver.supportedEntryTypes.indexOf('longtask') >= 0),
      opfs: !!(typeof navigator !== 'undefined' && navigator.storage && navigator.storage.getDirectory),
      fsa: typeof window !== 'undefined' && typeof window.showOpenFilePicker === 'function',
      mediaSession: typeof navigator !== 'undefined' && 'mediaSession' in navigator
    };
    let webview = 'unknown';
    let viewport = '';
    let cores = 0;
    let memGB = 0;
    let secure = false;
    if (hasWin) {
      const ua = navigator.userAgent || '';
      const chrome = /Chrome\/(\d+)/.exec(ua);
      webview = chrome ? 'chrome/' + chrome[1] + (/\bwv\b/.test(ua) ? ' wv' : '') : 'unknown';
      secure = !!window.isSecureContext;
      const bucket = function (n) { return Math.max(100, Math.round(n / 100) * 100); };
      viewport = bucket(window.innerWidth) + 'x' + bucket(window.innerHeight) +
        '@' + Math.round(window.devicePixelRatio || 1);
      cores = navigator.hardwareConcurrency || 0;
      memGB = navigator.deviceMemory ? Math.round(navigator.deviceMemory) : 0;
    }
    return {
      webview: webview, secureContext: secure, caps: caps,
      storageChannel: lastChannel || 'unknown',
      viewport: viewport, cores: cores, deviceMemoryGB: memGB
    };
  }

  function exportMetrics() {
    const rows = [];
    MARK_NAMES.concat(GAUGE_NAMES).forEach(function (name) {
      const row = metrics[name];
      if (!row || !row.count) return;
      if (row.gauge) {
        rows.push({
          name: name, gauge: true, count: row.count,
          avg: Math.round((row.sum / row.count) * 10) / 10,
          min: row.min, max: row.max, last: row.last
        });
        return;
      }
      const out = {
        name: name, count: row.count,
        sumMs: Math.round(row.sumMs), maxMs: Math.round(row.maxMs * 10) / 10,
        hist: row.hist.slice(),
        p50Ms: histQuantile(row.hist, 0.5), p95Ms: histQuantile(row.hist, 0.95),
        estimated: true
      };
      const errKeys = Object.keys(row.err);
      if (errKeys.length) {
        out.err = {};
        errKeys.forEach(function (k) { if (ERR_CODES.indexOf(k) >= 0) out.err[k] = row.err[k]; });
      }
      const chanKeys = Object.keys(row.channel);
      if (chanKeys.length) {
        out.channel = {};
        chanKeys.forEach(function (k) { if (CHANNELS.indexOf(k) >= 0) out.channel[k] = row.channel[k]; });
      }
      const sizeKeys = Object.keys(row.size);
      if (sizeKeys.length) {
        out.size = {};
        sizeKeys.forEach(function (k) { if (SIZE_BUCKETS.indexOf(k) >= 0) out.size[k] = row.size[k]; });
      }
      const stageKeys = Object.keys(row.stage);
      if (stageKeys.length) {
        out.stage = {};
        stageKeys.forEach(function (k) { if (STAGES.indexOf(k) >= 0) out.stage[k] = row.stage[k]; });
      }
      const methodKeys = Object.keys(row.byMethod);
      if (methodKeys.length) {
        out.byMethod = {};
        methodKeys.forEach(function (k) {
          if (BRIDGE_METHODS.indexOf(k) >= 0) {
            out.byMethod[k] = { count: row.byMethod[k].count, maxMs: Math.round(row.byMethod[k].maxMs) };
          }
        });
      }
      rows.push(out);
    });
    return rows;
  }

  function exportEvents() {
    const ordered = events.length < EVENT_CAP
      ? events.slice()
      : events.slice(eventHead).concat(events.slice(0, eventHead));
    return ordered.map(function (e) {
      const out = { t: e.t, kind: e.kind, name: e.name, ms: e.ms };
      if (e.extra) out.extra = cleanExtra(e.extra);
      return out;
    });
  }

  function exportReport() {
    const summary = sessionSummary();
    const report = {
      schema: 1,
      app: {
        version: env.version || 'unknown',
        platform: env.platform === 'desktop' ? 'desktop-win' : env.platform,
        exported: new Date().toISOString().slice(0, 10)
      },
      env: exportEnv(),
      session: {
        durationMin: summary.durationMin,
        foregroundSwitches: summary.foregroundSwitches,
        jankRatio: summary.jankRatio,
        longtaskTotalMs: summary.longtaskTotalMs,
        yieldLagP95Ms: summary.yieldLagP95Ms,
        heapMB: { first: heap.first, peak: heap.peak, last: heap.last }
      },
      metrics: exportMetrics(),
      history: pastSessions(),
      notes: 'p50/p95 由固定桶直方图估算；events 仅在详细采样开启时存在（上限 ' + EVENT_CAP + ' 条）'
    };
    if (detail) report.events = exportEvents();
    return report;
  }

  function onRecord(fn) {
    if (typeof fn !== 'function') return function () {};
    subscribers.push(fn);
    return function () {
      const at = subscribers.indexOf(fn);
      if (at >= 0) subscribers.splice(at, 1);
    };
  }

  function stats() {
    return {
      enabled: enabled, detail: detail,
      marks: Object.keys(metrics).length,
      events: events.length,
      durationMin: sessionStart ? Math.round((now() - sessionStart) / 60000) : 0
    };
  }

  /* 启动即恢复上次开关（默认关）；探针在脚本加载时就位，早于 app.js configure。 */
  if (hasWin) {
    detail = pref(DETAIL_KEY) === '1';
    if (pref(ON_KEY) === '1') {
      enabled = true;
      startProbes();
    }
  }

  return {
    configure: configure,
    enabled: function () { return enabled; },
    setEnabled: setEnabled,
    setDetail: setDetail,
    mark: mark,
    gauge: gauge,
    sizeBucket: sizeBucket,
    export: exportReport,
    clear: clear,
    onRecord: onRecord,
    stats: stats
  };
});
