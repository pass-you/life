/*! cast.js —— 投屏：手机与电脑互相投屏、互相操作
 *
 * 架构（仿 scrcpy / Deskreen 的局域网模型，零外部依赖）：
 *   PC 上的本地服务内置投屏枢纽（cast_hub.py，WebSocket 中继 + 配对码）。
 *   - 本机页面：ws://127.0.0.1:<port>/api/cast/hub（hello/ui）
 *   - 安卓 App：凭面板上的 6 位配对码连 ws://<电脑IP>:8766/api/cast/hub
 *   - 电脑屏幕：枢纽 ImageGrab 采帧 → 观看端；手机屏幕：MediaProjection 采帧 → 枢纽 → 页面
 *   - 操作：页面指针/键盘事件 → 枢纽 → 手机无障碍服务；手机触摸 → 枢纽 → SendInput
 *
 * 入口与记账同款小圆按钮（app.js castEntryMarkup），全屏面板与主题色一致。
 * 浏览器（非壳）里：可观看手机 / 被手机观看需本地服务在跑；
 * 「把本机屏幕投出去」仅桌面壳可用（浏览器无屏幕采集权限，如实提示）。
 */
(function () {
  'use strict';

  var root = window;
  var session = null;          // 当前打开的面板
  var uiWs = null;             // 页面 → 枢纽
  var state = null;            // 枢纽广播的最新状态
  var reconnectTimer = null;
  var PEERS_KEY = 'life.cast.peers';
  var FRAME_MAGIC = [0x4c, 0x43, 0x46, 0x31]; // 'LCF1'

  /* ---------------- 工具 ---------------- */

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  function peers() {
    try { return JSON.parse(localStorage.getItem(PEERS_KEY) || '[]') || []; }
    catch (err) { return []; }
  }
  function savePeers(list) {
    try { localStorage.setItem(PEERS_KEY, JSON.stringify(list.slice(0, 6))); } catch (err) { /* 隐私模式 */ }
  }
  function rememberPeer(address, code) {
    var list = peers().filter(function (p) { return p.address !== address; });
    list.unshift({ address: address, code: code });
    savePeers(list);
  }

  function bridge() {
    return root.LifeBridgeClient || null;
  }

  async function bridgeCall(method, args) {
    var client = bridge();
    if (!client || !client.detect) return null;
    var info = await client.detect();
    if (!info) return null;
    return client.call(method, args || {});
  }

  function hubUrl() {
    var proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
    return proto + location.host + '/api/cast/hub';
  }

  async function fetchInfo() {
    // 桌面壳 / 本地服务：同源 /api/cast/info；安卓壳走桥。
    var viaBridge = await bridgeCall('cast_info', {});
    if (viaBridge && viaBridge.ok) {
      // 安卓壳没有本地枢纽：配对信息来自用户填写的对端地址。
      return { platform: 'android', controlReady: !!viaBridge.controlReady,
               connected: !!viaBridge.connected, streaming: !!viaBridge.streaming };
    }
    try {
      var resp = await fetch('/api/cast/info', { cache: 'no-store' });
      var data = await resp.json();
      if (data && data.ok) return data;
    } catch (err) { /* 本地服务未运行 */ }
    return null;
  }

  /* ---------------- 枢纽连接（页面侧） ---------------- */

  function connectHub(onState, onFrame, onStatus) {
    if (uiWs) { try { uiWs.close(); } catch (err) { /* ignore */ } uiWs = null; }
    var ws;
    try { ws = new WebSocket(hubUrl()); } catch (err) { onStatus('无法连接本地服务'); return null; }
    ws.binaryType = 'arraybuffer';
    uiWs = ws;
    ws.onopen = function () {
      ws.send(JSON.stringify({ t: 'hello', role: 'ui', name: '电脑页面' }));
      onStatus('已连接本地服务');
    };
    ws.onmessage = function (event) {
      if (typeof event.data === 'string') {
        var msg;
        try { msg = JSON.parse(event.data); } catch (err) { return; }
        if (msg.t === 'state' || msg.t === 'hello-ack') { state = msg; onState(msg); }
      } else {
        onFrame(new Uint8Array(event.data));
      }
    };
    ws.onclose = function () {
      if (uiWs !== ws) return;
      uiWs = null;
      onStatus('与本地服务断开，2 秒后重连…');
      clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(function () {
        if (session) connectHub(onState, onFrame, onStatus);
      }, 2000);
    };
    ws.onerror = function () { /* onclose 统一处理 */ };
    return ws;
  }

  function sendHub(obj) {
    if (uiWs && uiWs.readyState === 1) uiWs.send(JSON.stringify(obj));
  }

  /* ---------------- 帧渲染 ---------------- */

  function makeViewer(container) {
    var canvas = document.createElement('canvas');
    canvas.className = 'cast-canvas';
    container.appendChild(canvas);
    var ctx = canvas.getContext('2d');
    var busy = false;
    var pending = null;
    var frameW = 0, frameH = 0;

    function draw(bytes) {
      if (bytes.length < 9) return;
      for (var i = 0; i < 4; i += 1) if (bytes[i] !== FRAME_MAGIC[i]) return;
      frameW = (bytes[4] << 8) | bytes[5];
      frameH = (bytes[6] << 8) | bytes[7];
      var jpeg = bytes.subarray(8);
      if (busy) { pending = jpeg; return; }
      busy = true;
      render(jpeg);
    }

    function render(jpeg) {
      var blob = new Blob([jpeg], { type: 'image/jpeg' });
      var url = URL.createObjectURL(blob);
      var img = new Image();
      img.onload = function () {
        if (canvas.width !== img.width || canvas.height !== img.height) {
          canvas.width = img.width; canvas.height = img.height;
        }
        ctx.drawImage(img, 0, 0);
        URL.revokeObjectURL(url);
        busy = false;
        if (pending) { var next = pending; pending = null; busy = true; render(next); }
      };
      img.onerror = function () {
        URL.revokeObjectURL(url);
        busy = false;
        if (pending) { var next = pending; pending = null; busy = true; render(next); }
      };
      img.src = url;
    }

    return {
      canvas: canvas, draw: draw,
      size: function () { return { w: frameW, h: frameH }; },
      norm: function (clientX, clientY) {
        var rect = canvas.getBoundingClientRect();
        if (!rect.width || !rect.height || !frameW || !frameH) return null;
        var scale = Math.min(rect.width / frameW, rect.height / frameH);
        var dw = frameW * scale, dh = frameH * scale;
        var ox = rect.left + (rect.width - dw) / 2;
        var oy = rect.top + (rect.height - dh) / 2;
        return {
          x: Math.min(1, Math.max(0, (clientX - ox) / dw)),
          y: Math.min(1, Math.max(0, (clientY - oy) / dh))
        };
      }
    };
  }

  /* ---------------- 面板 ---------------- */

  function open() {
    if (session) { session.overlay.querySelector('.cast-stage').focus(); return; }
    var overlay = document.createElement('div');
    overlay.className = 'expense-modal cast-modal';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', '投屏');
    overlay.innerHTML =
      '<div class="cast-stage" tabindex="-1">' +
      '<header class="cast-top">' +
      '<div class="cast-title"><span class="cast-dot" aria-hidden="true"></span><h2>投屏</h2>' +
      '<p class="cast-status" role="status">正在检测本地服务…</p></div>' +
      '<button type="button" class="expense-close cast-close" aria-label="关闭投屏">×</button>' +
      '</header>' +
      '<div class="cast-body">' +
      '<aside class="cast-side">' +
      '<section class="cast-card cast-pair-card">' +
      '<h3>连接手机</h3>' +
      '<p class="cast-hint">手机与电脑连同一 Wi-Fi，在安卓 App 的投屏面板输入下面的地址和配对码。</p>' +
      '<div class="cast-pair-info"><span class="cast-pair-label">配对码</span>' +
      '<strong class="cast-code">······</strong></div>' +
      '<div class="cast-pair-info"><span class="cast-pair-label">电脑地址</span>' +
      '<span class="cast-addr">检测中…</span></div>' +
      '</section>' +
      '<section class="cast-card">' +
      '<h3>设备</h3><div class="cast-devices"><p class="cast-hint">还没有设备连接。</p></div>' +
      '</section>' +
      '<section class="cast-card cast-actions-card">' +
      '<h3>操作</h3>' +
      '<div class="cast-actions">' +
      '<button type="button" class="btn btn-primary cast-watch-phone">看手机屏幕</button>' +
      '<button type="button" class="btn cast-watch-pc">把电脑投给手机</button>' +
      '<label class="cast-allow"><input type="checkbox" class="cast-allow-input">' +
      '<span>允许手机操作电脑</span></label>' +
      '<p class="cast-hint cast-control-hint">手机操作电脑需要本机运行桌面版或本地服务；关闭开关时手机只能观看。</p>' +
      '</div>' +
      '</section>' +
      '</aside>' +
      '<main class="cast-view">' +
      '<div class="cast-view-empty"><p>选择「看手机屏幕」或等待手机连接后开始观看。</p>' +
      '<p class="cast-hint">画面与操作都走局域网，不经过任何外部服务器。</p></div>' +
      '<div class="cast-viewer" hidden></div>' +
      '<div class="cast-view-bar" hidden>' +
      '<span class="cast-view-label"></span>' +
      '<label class="cast-control-toggle"><input type="checkbox" class="cast-control-input" checked>' +
      '<span>操作手机</span></label>' +
      '<button type="button" class="btn cast-key-btn">键盘</button>' +
      '<button type="button" class="btn cast-back-btn">返回</button>' +
      '<button type="button" class="btn cast-home-btn">主页</button>' +
      '<button type="button" class="btn cast-stop-view">停止观看</button>' +
      '</div>' +
      '<input type="text" class="cast-key-input" placeholder="输入文字发送到手机…" hidden>' +
      '</main>' +
      '</div>' +
      '</div>';
    document.body.appendChild(overlay);
    document.body.classList.add('modal-open');

    var stage = overlay.querySelector('.cast-stage');
    var statusEl = overlay.querySelector('.cast-status');
    var codeEl = overlay.querySelector('.cast-code');
    var addrEl = overlay.querySelector('.cast-addr');
    var devicesEl = overlay.querySelector('.cast-devices');
    var viewEl = overlay.querySelector('.cast-viewer');
    var emptyEl = overlay.querySelector('.cast-view-empty');
    var barEl = overlay.querySelector('.cast-view-bar');
    var viewLabel = overlay.querySelector('.cast-view-label');
    var controlInput = overlay.querySelector('.cast-control-input');
    var allowInput = overlay.querySelector('.cast-allow-input');
    var keyInput = overlay.querySelector('.cast-key-input');
    var watchPhoneBtn = overlay.querySelector('.cast-watch-phone');
    var watchPcBtn = overlay.querySelector('.cast-watch-pc');

    var viewer = null;
    var watching = null;        // 'phone' | 'pc' | null
    var watchPhoneId = '';
    var platform = 'browser';

    session = { overlay: overlay };

    function setStatus(text) { statusEl.textContent = text; }

    function renderState(msg) {
      state = msg;
      allowInput.checked = !!msg.allowControl;
      var phones = (msg.clients || []).filter(function (c) { return c.role === 'phone'; });
      var html = '';
      if (msg.clients && msg.clients.length) {
        msg.clients.forEach(function (c) {
          if (c.role === 'ui') return;
          html += '<div class="cast-device' + (c.streaming ? ' is-live' : '') + '">' +
            '<span class="cast-device-dot" aria-hidden="true"></span>' +
            '<span class="cast-device-name">' + esc(c.name) + '</span>' +
            '<span class="cast-device-state">' + (c.streaming ? '投屏中' : '已连接') + '</span>' +
            '<button type="button" class="btn cast-device-watch" data-id="' + esc(c.id) + '">观看</button>' +
            '</div>';
        });
      }
      if (!html) html = '<p class="cast-hint">还没有设备连接。</p>';
      devicesEl.innerHTML = html;
      devicesEl.querySelectorAll('.cast-device-watch').forEach(function (btn) {
        btn.addEventListener('click', function () { startWatchPhone(btn.dataset.id); });
      });
      // 观看中的手机掉线：退回空态。
      if (watching === 'phone' && watchPhoneId) {
        var alive = phones.some(function (c) { return c.id === watchPhoneId && c.streaming; });
        if (!alive && phones.some(function (c) { return c.id === watchPhoneId; })) {
          setStatus('手机已停止投屏');
        }
      }
      if (msg.code) codeEl.textContent = msg.code;
      if (msg.lan && msg.lan.length) {
        addrEl.textContent = msg.lan[0];
      }
    }

    function onFrame(bytes) {
      if (viewer && watching) viewer.draw(bytes);
    }

    function startWatchPhone(phoneId) {
      watching = 'phone';
      watchPhoneId = phoneId || '';
      emptyEl.hidden = true;
      viewEl.hidden = false;
      barEl.hidden = false;
      viewEl.innerHTML = '';
      viewer = makeViewer(viewEl);
      viewLabel.textContent = '手机屏幕';
      wireViewerControl();
      sendHub({ t: 'watch', target: 'phone', id: watchPhoneId });
      setStatus('正在观看手机屏幕');
    }

    function startWatchPc() {
      watching = 'pc';
      watchPhoneId = '';
      emptyEl.hidden = true;
      viewEl.hidden = false;
      barEl.hidden = false;
      viewEl.innerHTML = '';
      viewer = makeViewer(viewEl);
      viewLabel.textContent = '电脑屏幕（本机预览）';
      wireViewerControl();
      sendHub({ t: 'watch', target: 'pc' });
      setStatus('正在采集电脑屏幕');
    }

    function stopWatch() {
      watching = null;
      watchPhoneId = '';
      viewer = null;
      viewEl.innerHTML = '';
      viewEl.hidden = true;
      barEl.hidden = true;
      keyInput.hidden = true;
      emptyEl.hidden = false;
      sendHub({ t: 'watch', target: null });
      setStatus('已停止观看');
    }

    /* 观看画布上的指针 → 手机输入：按下即按住（drag-start 保持指针按下），
       移动续接 drag-move，抬起 drag-end；不动的短按 = 点按，按住不动系统自然触发长按。 */
    function wireViewerControl() {
      var canvas = viewer.canvas;
      var downPos = null, lastSent = null, lastSendAt = 0;

      function sendInput(payload) {
        if (!controlInput.checked || watching !== 'phone') return;
        payload.t = 'input';
        payload.target = 'phone';
        payload.id = watchPhoneId;
        sendHub(payload);
      }

      canvas.addEventListener('pointerdown', function (event) {
        if (watching !== 'phone' || event.button > 0) return;
        canvas.setPointerCapture(event.pointerId);
        var pos = viewer.norm(event.clientX, event.clientY);
        if (!pos) return;
        downPos = pos; lastSent = pos; lastSendAt = Date.now();
        sendInput({ kind: 'drag-start', x: pos.x, y: pos.y });
      });
      canvas.addEventListener('pointermove', function (event) {
        if (watching !== 'phone' || !downPos) return;
        var pos = viewer.norm(event.clientX, event.clientY);
        if (!pos) return;
        // ~33Hz 节流：手机端本就把多次 move 合并成一段手势，多余消息只耗带宽。
        var now = Date.now();
        if (now - lastSendAt < 30) return;
        lastSendAt = now; lastSent = pos;
        sendInput({ kind: 'drag-move', x: pos.x, y: pos.y });
      });
      function finish(event) {
        if (!downPos) return;
        var pos = (event && viewer.norm(event.clientX, event.clientY)) || lastSent;
        if (watching === 'phone' && pos) {
          sendInput({ kind: 'drag-end', x: pos.x, y: pos.y });
        }
        downPos = null; lastSent = null;
      }
      canvas.addEventListener('pointerup', finish);
      canvas.addEventListener('pointercancel', finish);
      canvas.addEventListener('wheel', function (event) {
        if (watching !== 'phone') return;
        event.preventDefault();
        var pos = viewer.norm(event.clientX, event.clientY);
        if (!pos) return;
        var dy = event.deltaY > 0 ? 0.18 : -0.18;
        sendInput({ kind: 'swipe', x: pos.x, y: pos.y, x2: pos.x,
                    y2: Math.min(1, Math.max(0, pos.y - dy)), duration: 220 });
      }, { passive: false });
    }

    overlay.querySelector('.cast-back-btn').addEventListener('click', function () {
      sendHub({ t: 'input', target: 'phone', id: watchPhoneId, kind: 'back' });
    });
    overlay.querySelector('.cast-home-btn').addEventListener('click', function () {
      sendHub({ t: 'input', target: 'phone', id: watchPhoneId, kind: 'home' });
    });
    overlay.querySelector('.cast-stop-view').addEventListener('click', stopWatch);
    overlay.querySelector('.cast-key-btn').addEventListener('click', function () {
      keyInput.hidden = !keyInput.hidden;
      if (!keyInput.hidden) keyInput.focus();
    });
    keyInput.addEventListener('keydown', function (event) {
      if (event.key !== 'Enter') return;
      var text = keyInput.value;
      if (!text) return;
      sendHub({ t: 'input', target: 'phone', id: watchPhoneId, kind: 'text', text: text });
      keyInput.value = '';
    });
    allowInput.addEventListener('change', function () {
      sendHub({ t: 'allow-control', on: allowInput.checked });
    });

    watchPhoneBtn.addEventListener('click', function () {
      var phones = state && state.clients ? state.clients.filter(function (c) { return c.role === 'phone'; }) : [];
      if (!phones.length) { setStatus('还没有手机连接：先在手机 App 输入配对码'); return; }
      var live = phones.filter(function (c) { return c.streaming; });
      startWatchPhone((live[0] || phones[0]).id);
    });

    watchPcBtn.addEventListener('click', async function () {
      if (platform === 'android') {
        // 安卓壳：原生浮层看电脑（需要已保存的对端地址与配对码）。
        var list = peers();
        var peer = list[0];
        if (!peer) { setStatus('请先在下方填写电脑地址与配对码'); showAndroidForm(); return; }
        var accent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#e26a8d';
        var res = await bridgeCall('cast_watch_pc', {
          on: true, address: peer.address, code: peer.code,
          accent: parseInt(accent.replace('#', ''), 16) || 0xE26A8D
        });
        if (res && res.ok) setStatus('已打开电脑画面（手机浮层）');
        else setStatus((res && res.error) || '打开失败');
        return;
      }
      if (!state) { setStatus('本地服务未运行：请先启动 serve.py 或桌面版'); return; }
      if (!state.capture) { setStatus('当前环境缺少屏幕采集组件（Pillow），无法投出电脑屏幕'); return; }
      startWatchPc();
    });

    /* 安卓壳专属：连接电脑表单（地址 + 配对码 + 投屏/控制开关）。 */
    function showAndroidForm() {
      if (overlay.querySelector('.cast-android-form')) return;
      var card = document.createElement('section');
      card.className = 'cast-card cast-android-form';
      var saved = peers()[0] || { address: '', code: '' };
      card.innerHTML =
        '<h3>连接电脑</h3>' +
        '<div class="cast-form-row"><input type="text" class="cast-addr-input" placeholder="电脑地址，如 192.168.1.5:8766" value="' + esc(saved.address) + '" inputmode="url"></div>' +
        '<div class="cast-form-row"><input type="text" class="cast-code-input" placeholder="6 位配对码" maxlength="6" inputmode="numeric" value="' + esc(saved.code) + '"></div>' +
        '<div class="cast-form-btns">' +
        '<button type="button" class="btn btn-primary cast-connect-btn">连接并投屏</button>' +
        '<button type="button" class="btn cast-stop-btn">停止投屏</button>' +
        '<button type="button" class="btn cast-disconnect-btn">断开</button>' +
        '</div>' +
        '<div class="cast-form-btns">' +
        '<button type="button" class="btn cast-android-watch-pc">看电脑屏幕</button>' +
        '<button type="button" class="btn cast-control-setup">开启「电脑操作手机」</button>' +
        '</div>' +
        '<p class="cast-hint">「电脑操作手机」需要在系统设置里启用人生日历的无障碍服务；投屏本身不需要。</p>';
      overlay.querySelector('.cast-side').prepend(card);
      card.querySelector('.cast-connect-btn').addEventListener('click', async function () {
        var address = card.querySelector('.cast-addr-input').value.trim();
        var code = card.querySelector('.cast-code-input').value.trim();
        if (!/^[0-9.]+:\d{2,5}$/.test(address)) { setStatus('地址格式应为 IP:端口，如 192.168.1.5:8766'); return; }
        if (!/^\d{6}$/.test(code)) { setStatus('配对码是电脑投屏面板上的 6 位数字'); return; }
        rememberPeer(address, code);
        var res = await bridgeCall('cast_connect', { address: address, code: code });
        if (res && res.canceled) { setStatus('已取消屏幕采集授权'); return; }
        if (!res || !res.ok) { setStatus((res && res.error) || '连接失败'); return; }
        await bridgeCall('cast_start', {});
        setStatus('正在连接电脑…');
      });
      card.querySelector('.cast-stop-btn').addEventListener('click', async function () {
        await bridgeCall('cast_stop', {});
      });
      card.querySelector('.cast-disconnect-btn').addEventListener('click', async function () {
        await bridgeCall('cast_disconnect', {});
        setStatus('已断开与电脑的连接');
      });
      card.querySelector('.cast-control-setup').addEventListener('click', async function () {
        await bridgeCall('cast_open_control', {});
        setStatus('请在系统设置中启用「人生日历」无障碍服务后返回');
      });
      card.querySelector('.cast-android-watch-pc').addEventListener('click', async function () {
        var address = card.querySelector('.cast-addr-input').value.trim();
        var code = card.querySelector('.cast-code-input').value.trim();
        if (!/^[0-9.]+:\d{2,5}$/.test(address) || !/^\d{6}$/.test(code)) {
          setStatus('请先填写电脑地址与 6 位配对码');
          return;
        }
        rememberPeer(address, code);
        var accent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#e26a8d';
        var res = await bridgeCall('cast_watch_pc', {
          on: true, address: address, code: code,
          accent: parseInt(accent.replace('#', ''), 16) || 0xE26A8D
        });
        if (res && res.ok) setStatus('已打开电脑画面');
        else setStatus((res && res.error) || '打开失败');
      });
    }

    function close() {
      window.removeEventListener('hashchange', close);
      if (uiWs) { try { uiWs.close(); } catch (err) { /* ignore */ } uiWs = null; }
      overlay.remove();
      document.body.classList.remove('modal-open');
      session = null;
      state = null;
      var entry = document.querySelector('[data-cast-open]');
      if (entry) entry.focus();
    }

    overlay.querySelector('.cast-close').addEventListener('click', close);
    overlay.addEventListener('keydown', function (event) {
      if (event.key === 'Escape' && document.activeElement !== keyInput) close();
    });
    window.addEventListener('hashchange', close);
    session.close = close;

    stage.focus();

    /* 初始化：探测环境。 */
    (async function init() {
      var info = await fetchInfo();
      if (info && info.platform === 'android') {
        platform = 'android';
        codeEl.textContent = '—';
        addrEl.textContent = '在下方填写电脑地址';
        overlay.querySelector('.cast-pair-card').hidden = true;
        overlay.querySelector('.cast-actions-card').hidden = true;
        overlay.querySelector('.cast-devices').closest('.cast-card').hidden = true;
        overlay.querySelector('.cast-view').hidden = true;
        overlay.querySelector('.cast-body').classList.add('is-android');
        showAndroidForm();
        setStatus(info.controlReady ? '无障碍服务已启用，电脑可操作本机' : '投屏可用；启用无障碍服务后电脑可操作本机');
        return;
      }
      if (!info || !info.cast) {
        setStatus('本地服务未运行：投屏需要 serve.py 或桌面版在后台运行');
        codeEl.textContent = '—';
        addrEl.textContent = '—';
        watchPhoneBtn.disabled = true;
        return;
      }
      platform = 'pc';
      renderState(info);
      if (!info.capture) {
        watchPcBtn.disabled = true;
        watchPcBtn.title = '缺少屏幕采集组件（Pillow）';
      }
      connectHub(renderState, onFrame, setStatus);
      var saved = peers();
      if (saved.length) {
        addrEl.textContent = info.lan && info.lan.length ? info.lan[0] : addrEl.textContent;
      }
    })();
  }

  /* 安卓壳原生层 → 页面状态推送。 */
  root.__castEvent = function (event, dataJson) {
    if (!session) return;
    var data;
    try { data = JSON.parse(dataJson); } catch (err) { return; }
    if (event === 'status') {
      var statusEl = session.overlay.querySelector('.cast-status');
      if (statusEl && data.text) statusEl.textContent = data.text;
    }
  };

  root.Cast = { open: open, isOpen: function () { return !!session; } };
})();
