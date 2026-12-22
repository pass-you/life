/*! cast.js —— 互联：投屏 / 剪贴板 / 文件 / 照片 / 通知 / 声音 / 遥控 / 摄像头
 *
 * 架构（仿 scrcpy / Deskreen 的局域网模型，零外部依赖）：
 *   PC 上的本地服务内置互联枢纽（cast_hub.py，WebSocket 中继 + 配对码）。
 *   - 本机页面：ws://127.0.0.1:<port>/api/cast/hub（hello/ui）
 *   - 安卓 App：凭面板上的 6 位配对码连 ws://<电脑IP>:8766/api/cast/hub
 *   - 电脑屏幕：枢纽 ImageGrab 采帧 → 观看端；手机屏幕：MediaProjection 采帧 → 枢纽 → 页面
 *   - 操作：页面指针/键盘事件 → 枢纽 → 手机无障碍服务；手机触摸 → 枢纽 → SendInput
 *   - 安卓页面的遥控/声音/摄像头/文件页签：另开一条直连 WS（join 为 phone 角色），
 *     与 CastService 的屏幕流互不干扰。
 *
 * 入口与记账同款小圆按钮（app.js castEntryMarkup），全屏面板与主题色一致。
 * 浏览器（非壳）里：可观看手机 / 被手机观看需本地服务在跑；
 * 「把本机屏幕投出去」仅桌面壳可用（浏览器无屏幕采集权限，如实提示）。
 * 协议契约见 cast-v2-contract：新增消息按契约字段收发，旧枢纽无新字段时优雅降级。
 */
(function () {
  'use strict';

  var root = window;
  var session = null;          // 当前打开的面板
  var uiWs = null;             // 页面 → 枢纽（PC/浏览器）
  var state = null;            // 枢纽广播的最新状态
  var reconnectTimer = null;
  var hubLiveProbe = null;     // 实时流需求探测（open() 注册）：仅观看/收听时启用静默看门狗
  var PEERS_KEY = 'life.cast.peers';
  var PHONE_PEER_KEY = 'life.cast.phonePeer';   // 电脑侧记住的手机地址/配对码（主动拨号用）
  var REMOTE_BTNS_KEY = 'life.cast.remoteButtons';
  var REMOTE_SENS_KEY = 'life.cast.remoteSens';
  var FRAME_MAGIC = [0x4c, 0x43, 0x46, 0x31]; // 'LCF1'
  var LCTX_MAGIC = [0x4c, 0x43, 0x54, 0x58];  // 'LCTX' 文件分片
  var LCA1_MAGIC = [0x4c, 0x43, 0x41, 0x31];  // 'LCA1' 手机麦克风 16k 单声道
  var LCA2_MAGIC = [0x4c, 0x43, 0x41, 0x32];  // 'LCA2' 电脑声音 48k 立体声
  var CHUNK_SIZE = 512 * 1024;

  // 消息/二进制分发与清理注册表：每次 open() 重建，close() 全部释放（无泄漏）。
  var hubMsgHandlers = [];
  var hubBinHandlers = [];
  var phoneMsgHandlers = [];
  var phoneBinHandlers = [];
  var cleanups = [];

  // 安卓直连 WS（遥控/声音/摄像头/文件共用一条）。
  var phoneWs = null;
  var phoneTimer = null;
  var phoneJoinedFlag = false;
  var phoneFatal = '';
  var phoneWant = false;
  var phonePeerKey = '';
  var connStatusEl = null;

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
      // 对称化：电脑邀请连接后原生记住的对端信息，其他页签免手填。
      if (viaBridge.peerAddress && viaBridge.peerCode) {
        rememberPeer(viaBridge.peerAddress, viaBridge.peerCode);
      }
      return { platform: 'android', controlReady: !!viaBridge.controlReady,
               connected: !!viaBridge.connected, streaming: !!viaBridge.streaming,
               key: viaBridge.key || '', lan: viaBridge.lan || [] };
    }
    try {
      var resp = await fetch('/api/cast/info', { cache: 'no-store' });
      var data = await resp.json();
      if (data && data.ok) return data;
    } catch (err) { /* 本地服务未运行 */ }
    return null;
  }

  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  function hexId() {
    var s = '';
    for (var i = 0; i < 8; i += 1) s += '0123456789abcdef'[Math.floor(Math.random() * 16)];
    return s;
  }

  function magicMatch(bytes, magic) {
    if (bytes.length < 4) return false;
    for (var i = 0; i < 4; i += 1) if (bytes[i] !== magic[i]) return false;
    return true;
  }

  function fmtSize(n) {
    n = Number(n) || 0;
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
    return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
  }

  function fmtTime(ts) {
    if (!ts) return '';
    var n = Number(ts);
    if (n < 1e12) n *= 1000; // 兼容秒级时间戳
    var d = new Date(n);
    function p(x) { return (x < 10 ? '0' : '') + x; }
    return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' +
           p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  }

  /* ---------------- 二进制帧 ---------------- */

  // LCTX：4 字节魔数 + 8 字节 ASCII hex id + u32be 序号 + payload（≤512KB）。
  function lctxFrame(id, seq, payload) {
    var out = new Uint8Array(16 + payload.length);
    out.set(LCTX_MAGIC, 0);
    for (var i = 0; i < 8; i += 1) out[4 + i] = id.charCodeAt(i);
    new DataView(out.buffer).setUint32(12, seq, false);
    out.set(payload, 16);
    return out.buffer;
  }

  function parseLctx(bytes) {
    if (bytes.length < 16 || !magicMatch(bytes, LCTX_MAGIC)) return null;
    var id = '';
    for (var i = 0; i < 8; i += 1) id += String.fromCharCode(bytes[4 + i]);
    var seq = ((bytes[12] << 24) | (bytes[13] << 16) | (bytes[14] << 8) | bytes[15]) >>> 0;
    return { id: id, seq: seq, payload: bytes.subarray(16) };
  }

  // LCF1：u16be 宽 + u16be 高 + JPEG（摄像头页签直接发在控制连接上）。
  function lcf1Frame(w, h, jpeg) {
    var out = new Uint8Array(8 + jpeg.length);
    out.set(FRAME_MAGIC, 0);
    out[4] = (w >> 8) & 255; out[5] = w & 255;
    out[6] = (h >> 8) & 255; out[7] = h & 255;
    out.set(jpeg, 8);
    return out.buffer;
  }

  /* ---------------- 音频 ---------------- */

  // PCM 排队播放器：固定输入采样率/声道，输出按 AudioContext 实际采样率线性重采样。
  // jitter ~120ms；积压超过 0.6s 时重置时钟，避免延迟越滚越大。
  function makePcmPlayer(rate, channels) {
    var ac = null, next = 0;
    function push(pcm) {
      if (!ac) return;
      var frames = Math.floor(pcm.length / 2 / channels);
      if (!frames) return;
      var dv = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
      var outRate = ac.sampleRate;
      var ratio = rate / outRate;
      var outFrames = Math.max(1, Math.floor(frames / ratio));
      var buf = ac.createBuffer(channels, outFrames, outRate);
      for (var c = 0; c < channels; c += 1) {
        var out = buf.getChannelData(c);
        for (var i = 0; i < outFrames; i += 1) {
          var pos = i * ratio;
          var i0 = Math.floor(pos);
          var i1 = Math.min(frames - 1, i0 + 1);
          var frac = pos - i0;
          var a = dv.getInt16((i0 * channels + c) * 2, true);
          var b = dv.getInt16((i1 * channels + c) * 2, true);
          out[i] = (a + (b - a) * frac) / 32768;
        }
      }
      var src = ac.createBufferSource();
      src.buffer = buf;
      src.connect(ac.destination);
      var now = ac.currentTime;
      if (next < now + 0.02 || next > now + 0.6) next = now + 0.12;
      src.start(next);
      next += buf.duration;
    }
    return {
      // 必须在用户手势里调用（浏览器自动播放策略）。
      start: function () {
        var AC = root.AudioContext || root.webkitAudioContext;
        if (!AC) return false;
        if (!ac) { ac = new AC(); next = 0; }
        if (ac.state === 'suspended') ac.resume();
        return true;
      },
      push: push,
      stop: function () {
        if (ac) { try { ac.close(); } catch (err) { /* ignore */ } ac = null; }
      }
    };
  }

  // 麦克风采样 → 目标采样率 Int16 PCM 帧。ScriptProcessor 输出接零增益节点，
  // 既保证处理链被调度，又不会把麦克风回放出来。
  function makePcmSender(stream, targetRate, outChannels, magic, sendBin) {
    var AC = root.AudioContext || root.webkitAudioContext;
    var ac = new AC();
    var inChannels = outChannels === 1 ? 1 : 2;
    var src = ac.createMediaStreamSource(stream);
    var proc = ac.createScriptProcessor(4096, inChannels, inChannels);
    var gain = ac.createGain();
    gain.gain.value = 0;
    var pos = 0;
    var ratio = ac.sampleRate / targetRate;
    proc.onaudioprocess = function (event) {
      var n = event.inputBuffer.length;
      var chans = [];
      for (var c = 0; c < outChannels; c += 1) {
        chans.push(event.inputBuffer.getChannelData(Math.min(c, inChannels - 1)));
      }
      var samples = [];
      var i = pos;
      while (i < n) {
        var i0 = Math.floor(i);
        var i1 = Math.min(n - 1, i0 + 1);
        var f = i - i0;
        for (var c2 = 0; c2 < outChannels; c2 += 1) {
          var v = chans[c2][i0] + (chans[c2][i1] - chans[c2][i0]) * f;
          v = Math.max(-1, Math.min(1, v));
          samples.push(v < 0 ? v * 32768 : v * 32767);
        }
        i += ratio;
      }
      pos = i - n;
      if (!samples.length) return;
      var pcm = new Int16Array(samples);
      var frame = new Uint8Array(4 + pcm.length * 2);
      frame.set(magic, 0);
      frame.set(new Uint8Array(pcm.buffer), 4);
      sendBin(frame.buffer);
    };
    src.connect(proc);
    proc.connect(gain);
    gain.connect(ac.destination);
    return {
      stop: function () {
        try { proc.disconnect(); gain.disconnect(); src.disconnect(); } catch (err) { /* ignore */ }
        try { ac.close(); } catch (err) { /* ignore */ }
      }
    };
  }

  /* ---------------- 文件发送 ---------------- */

  // sock：{json,bin,alive,buffered}；job：{file,id,progress,sent,fail}。
  // to='pc' 时等待枢纽 file-accept 再发分片；to='phone' 时枢纽直接中继。
  async function sendFileChunks(sock, job, to, waitAccept) {
    var f = job.file;
    sock.json({ t: 'file-begin', id: job.id, name: f.name, size: f.size,
                mime: f.type || 'application/octet-stream', to: to });
    if (waitAccept) {
      var ok = await waitAccept(job.id);
      if (!ok) { job.fail('电脑未接收该文件'); return; }
    }
    var seq = 0;
    for (var off = 0; off < f.size; off += CHUNK_SIZE) {
      if (!sock.alive()) { job.fail('连接已断开'); return; }
      var end = Math.min(off + CHUNK_SIZE, f.size);
      var buf = await f.slice(off, end).arrayBuffer();
      sock.bin(lctxFrame(job.id, seq, new Uint8Array(buf)));
      seq += 1;
      job.progress(end, f.size);
      // 背压：发送缓冲超过 4MB 时等它排空，避免大文件把 WS 撑爆。
      while (sock.alive() && sock.buffered() > 4 * 1024 * 1024) await sleep(30);
    }
    if (!sock.alive()) { job.fail('连接已断开'); return; }
    sock.json({ t: 'file-end', id: job.id, ok: true });
    job.sent();
  }

  // 发送队列行：名称 / 大小 / 进度条 / 状态。
  function makeSendRow(listEl, file) {
    var row = document.createElement('div');
    row.className = 'cast-file-row';
    row.innerHTML =
      '<div class="cast-file-head"><span class="cast-file-name">' + esc(file.name) + '</span>' +
      '<span class="cast-file-size">' + fmtSize(file.size) + '</span></div>' +
      '<div class="cast-progress"><div class="cast-progress-bar"></div></div>' +
      '<p class="cast-hint cast-file-status">排队中…</p>';
    listEl.appendChild(row);
    var bar = row.querySelector('.cast-progress-bar');
    var status = row.querySelector('.cast-file-status');
    var done = false;
    return {
      file: file, id: hexId(),
      progress: function (d, total) {
        if (done) return;
        bar.style.width = (total ? Math.round(d / total * 100) : 100) + '%';
        status.textContent = '发送中 ' + fmtSize(d) + ' / ' + fmtSize(total);
      },
      sent: function () {
        if (done) return;
        bar.style.width = '100%';
        status.textContent = '已发送，等待对方确认…';
      },
      ok: function () {
        done = true;
        bar.style.width = '100%';
        status.textContent = '已完成';
        row.classList.add('is-done');
      },
      fail: function (why) {
        done = true;
        status.textContent = '失败：' + why;
        row.classList.add('is-fail');
      }
    };
  }

  /* ---------------- 枢纽连接（页面侧） ---------------- */

  function connectHub(onState, onFrame, onStatus) {
    if (uiWs) { try { uiWs.close(); } catch (err) { /* ignore */ } uiWs = null; }
    var ws;
    try { ws = new WebSocket(hubUrl()); } catch (err) { onStatus('无法连接本地服务'); return null; }
    ws.binaryType = 'arraybuffer';
    uiWs = ws;
    // 静默看门狗：枢纽 ping 是协议层（浏览器自动回 pong，onmessage 收不到），
    // 且枢纽只在状态变化时广播，空闲连接没有周期应用消息——常开检测会误杀空闲连接。
    // 因此仅在需要实时流（观看/收听）时启用：45s 无任何消息视为半开，主动 close 走既有重连；
    // 静止画面静默最多触发一次轻量重连，重连后 hello-ack 补订阅恢复画面。
    var lastMsgAt = Date.now();
    var watchdog = setInterval(function () {
      if (uiWs !== ws) { clearInterval(watchdog); return; }
      if (hubLiveProbe && hubLiveProbe() && Date.now() - lastMsgAt > 45000) {
        try { ws.close(); } catch (err) { /* ignore */ }
      }
    }, 5000);
    ws.onopen = function () {
      ws.send(JSON.stringify({ t: 'hello', role: 'ui', name: '电脑页面' }));
      onStatus('已连接本地服务');
    };
    ws.onmessage = function (event) {
      lastMsgAt = Date.now();
      if (typeof event.data === 'string') {
        var msg;
        try { msg = JSON.parse(event.data); } catch (err) { return; }
        if (msg.t === 'state' || msg.t === 'hello-ack') { state = msg; onState(msg); }
        hubMsgHandlers.forEach(function (fn) { fn(msg); });
      } else {
        var bytes = new Uint8Array(event.data);
        onFrame(bytes);
        hubBinHandlers.forEach(function (fn) { fn(bytes); });
      }
    };
    ws.onclose = function () {
      clearInterval(watchdog);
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
  function sendHubBin(buf) {
    if (uiWs && uiWs.readyState === 1) uiWs.send(buf);
  }

  /* ---------------- 安卓直连 WS（phone 角色） ---------------- */

  function setConnStatus(text) {
    if (connStatusEl) connStatusEl.textContent = text;
  }

  function ensurePhoneWs() {
    var peer = peers()[0];
    if (!peer || !peer.address || !peer.code) {
      setConnStatus('未填写电脑地址 / 配对码：请先到「投屏」页签填写。');
      return null;
    }
    var key = peer.address + '|' + peer.code;
    if (phoneWs && phonePeerKey !== key) {
      // 投屏页签里改过地址/配对码：旧连接作废。
      var old = phoneWs;
      phoneWs = null;
      try { old.close(); } catch (err) { /* ignore */ }
      phoneJoinedFlag = false;
    }
    if (phoneWs && (phoneWs.readyState === 0 || phoneWs.readyState === 1)) return phoneWs;
    phoneFatal = '';
    phonePeerKey = key;
    var ws;
    try { ws = new WebSocket('ws://' + peer.address + '/api/cast/hub'); }
    catch (err) { setConnStatus('无法连接电脑：' + err.message); return null; }
    ws.binaryType = 'arraybuffer';
    phoneWs = ws;
    setConnStatus('正在连接电脑…');
    ws.onopen = function () {
      ws.send(JSON.stringify({ t: 'join', code: peer.code, name: '手机遥控' }));
    };
    ws.onmessage = function (event) {
      if (typeof event.data === 'string') {
        var msg;
        try { msg = JSON.parse(event.data); } catch (err) { return; }
        if (msg.t === 'joined') {
          phoneJoinedFlag = true;
          setConnStatus('已连接电脑（互联通道）');
        } else if (msg.t === 'error') {
          // 配对码错误等致命问题：不再自动重连，提示去投屏页签修正。
          phoneFatal = msg.error || '连接出错';
          setConnStatus(phoneFatal + '（请到「投屏」页签核对地址与配对码）');
          try { ws.close(); } catch (err) { /* ignore */ }
        }
        phoneMsgHandlers.forEach(function (fn) { fn(msg); });
      } else {
        var bytes = new Uint8Array(event.data);
        phoneBinHandlers.forEach(function (fn) { fn(bytes); });
      }
    };
    ws.onclose = function () {
      if (phoneWs !== ws) return;
      phoneWs = null;
      phoneJoinedFlag = false;
      if (phoneFatal) return;
      setConnStatus('与电脑断开，3 秒后重连…');
      clearTimeout(phoneTimer);
      phoneTimer = setTimeout(function () {
        if (session && phoneWant) ensurePhoneWs();
      }, 3000);
    };
    ws.onerror = function () { /* onclose 统一处理 */ };
    return ws;
  }

  function phoneSend(obj) {
    if (phoneWs && phoneWs.readyState === 1) phoneWs.send(JSON.stringify(obj));
  }
  function phoneSendBin(buf) {
    if (phoneWs && phoneWs.readyState === 1) phoneWs.send(buf);
  }
  function phoneSock() {
    return {
      json: phoneSend, bin: phoneSendBin,
      alive: function () { return !!phoneWs && phoneWs.readyState === 1 && phoneJoinedFlag; },
      buffered: function () { return phoneWs ? phoneWs.bufferedAmount : 0; }
    };
  }
  function uiSock() {
    return {
      json: sendHub, bin: sendHubBin,
      alive: function () { return !!uiWs && uiWs.readyState === 1; },
      buffered: function () { return uiWs ? uiWs.bufferedAmount : 0; }
    };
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
      // createImageBitmap 在后台线程解码，主线程只贴图；旧引擎回退 Image。
      if (typeof createImageBitmap === 'function') {
        createImageBitmap(blob).then(function (bmp) {
          if (canvas.width !== bmp.width || canvas.height !== bmp.height) {
            canvas.width = bmp.width; canvas.height = bmp.height;
          }
          ctx.drawImage(bmp, 0, 0);
          bmp.close();
          next();
        }, function () {
          // createImageBitmap 解码失败（坏帧/旧引擎实现缺陷）：回退 Image 解码，不直接丢帧。
          renderViaImage(blob);
        });
        return;
      }
      renderViaImage(blob);
    }

    function renderViaImage(blob) {
      var url = URL.createObjectURL(blob);
      var img = new Image();
      img.onload = function () {
        if (canvas.width !== img.width || canvas.height !== img.height) {
          canvas.width = img.width; canvas.height = img.height;
        }
        ctx.drawImage(img, 0, 0);
        URL.revokeObjectURL(url);
        next();
      };
      img.onerror = function () {
        URL.revokeObjectURL(url);
        next();
      };
      img.src = url;
    }

    function next() {
      busy = false;
      if (pending) { var p = pending; pending = null; busy = true; render(p); }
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

  /* ---------------- 页签内容：剪贴板 ---------------- */

  function buildClipPane(ctx) {
    var pane = document.createElement('section');
    pane.className = 'cast-pane';
    pane.setAttribute('role', 'tabpanel');
    pane.setAttribute('aria-label', '剪贴板');
    var isPc = ctx.platform !== 'android';
    pane.innerHTML =
      '<section class="cast-card">' +
      '<h3>最近剪贴板</h3>' +
      '<div class="cast-clip-text" tabindex="0">还没有收到剪贴板内容。</div>' +
      '<p class="cast-hint cast-clip-meta"></p>' +
      '</section>' +
      (isPc
        ? '<section class="cast-card"><label class="cast-switch-row">' +
          '<input type="checkbox" role="switch" class="cast-clip-sync"><span>同步电脑剪贴板（变化时自动发给手机）</span></label>' +
          '<p class="cast-hint">开启后电脑复制的文字会自动发到手机；手机复制的文字也会写回电脑剪贴板。</p></section>'
        : '<section class="cast-card"><p class="cast-hint">剪贴板同步需 App 在前台：安卓 10+ 限制后台读写剪贴板。' +
          '自动同步由 App 完成，这里可以手动收发。</p></section>') +
      '<section class="cast-card">' +
      '<h3>手动发送文本</h3>' +
      '<textarea class="cast-clip-input" rows="3" placeholder="输入要发到对方的文字…"></textarea>' +
      '<div class="cast-form-btns"><button type="button" class="btn btn-primary cast-clip-send">发送</button></div>' +
      '</section>';
    var textEl = pane.querySelector('.cast-clip-text');
    var metaEl = pane.querySelector('.cast-clip-meta');
    var input = pane.querySelector('.cast-clip-input');

    var lastClipText = null;   // 最近一条收发文本：枢纽对相同文本去重，本地如实提示
    function showClip(msg) {
      lastClipText = msg.text || '';
      textEl.textContent = msg.text || '（空）';
      metaEl.textContent = (msg.origin === 'pc' ? '来自电脑' : '来自手机') +
        (msg.ts ? ' · ' + fmtTime(msg.ts) : '');
    }
    (isPc ? ctx.hubMsg : ctx.phoneMsg)(function (msg) {
      if (msg.t === 'clip') showClip(msg);
      if (isPc && (msg.t === 'state' || msg.t === 'hello-ack')) {
        var sync = pane.querySelector('.cast-clip-sync');
        if (sync && typeof msg.clipSync === 'boolean') sync.checked = msg.clipSync;
      }
    });

    if (isPc) {
      pane.querySelector('.cast-clip-sync').addEventListener('change', function () {
        ctx.sendHub({ t: 'clip-sync', on: this.checked });
      });
    }
    pane.querySelector('.cast-clip-send').addEventListener('click', function () {
      var text = input.value;
      if (!text) { ctx.setStatus('请输入要发送的文字'); return; }
      // 枢纽按最近一条去重：相同文本不会再转发，不能虚报「已发送」。
      if (text === lastClipText) { ctx.setStatus('与上一条相同，未重复发送'); return; }
      if (!isPc && !ctx.ensurePhone()) return;
      (isPc ? ctx.sendHub : ctx.phoneSend)({ t: 'clip-set', text: text });
      showClip({ text: text, ts: Date.now(), origin: isPc ? 'pc' : 'phone' });
      input.value = '';
      ctx.setStatus('剪贴板文本已发送');
    });
    if (!isPc) ctx.onActivate(function () { ctx.ensurePhone(); });
    return pane;
  }

  /* ---------------- 页签内容：文件 ---------------- */

  function buildFilesPane(ctx) {
    var pane = document.createElement('section');
    pane.className = 'cast-pane';
    pane.setAttribute('role', 'tabpanel');
    pane.setAttribute('aria-label', '文件');
    var isPc = ctx.platform !== 'android';
    pane.innerHTML =
      '<section class="cast-card">' +
      '<h3>发送文件</h3>' +
      (isPc
        ? '<div class="cast-drop" tabindex="0" role="button" aria-label="拖拽或选择文件发送到手机">' +
          '把文件拖到这里，或点击选择（可多选）</div>' +
          '<p class="cast-hint cast-file-phone-hint"></p>'
        : '<div class="cast-form-btns"><button type="button" class="btn btn-primary cast-file-pick">选择文件发送到电脑</button></div>' +
          '<p class="cast-hint">手机收到的文件由 App 保存在系统下载目录；发到电脑的文件保存在电脑「下载/人生日历互传」。</p>') +
      '<input type="file" class="cast-file-input" multiple hidden>' +
      '<div class="cast-send-list"></div>' +
      '</section>' +
      (isPc
        ? '<section class="cast-card"><h3>电脑收到的文件</h3>' +
          '<div class="cast-recv-list"><p class="cast-hint">加载中…</p></div>' +
          '<div class="cast-form-btns"><button type="button" class="btn cast-files-refresh">刷新列表</button></div></section>'
        : '');
    var input = pane.querySelector('.cast-file-input');
    var sendList = pane.querySelector('.cast-send-list');
    var queue = [];
    var sending = false;
    var jobs = {};
    var settled = {};       // 已收尾的发送：忽略迟到的重复 file-done
    var acceptWaiters = {};

    // to='pc'：等枢纽 file-accept 再发分片（10 秒超时视为失败）。
    function waitAccept(id) {
      return new Promise(function (resolve) {
        var timer = setTimeout(function () {
          if (acceptWaiters[id]) { delete acceptWaiters[id]; resolve(false); }
        }, 10000);
        acceptWaiters[id] = function () {
          clearTimeout(timer);
          delete acceptWaiters[id];
          resolve(true);
        };
      });
    }

    async function drain() {
      if (sending) return;
      sending = true;
      // try/finally：读取/发送异常不能让 sending 永久卡 true，否则后续文件静默不发。
      try {
        while (queue.length) {
          var job = queue.shift();
          jobs[job.id] = job;
          try {
            if (isPc) await sendFileChunks(uiSock(), job, 'phone', null);
            else await sendFileChunks(phoneSock(), job, 'pc', waitAccept);
          } catch (err) {
            // 文件被移动/占用等导致分片读取失败：标记该条失败，继续队列。
            job.fail('发送出错：' + ((err && err.message) || err));
            delete jobs[job.id];
          }
          // jobs 保留到对方确认（file-end/file-done）；settled 防重复收尾。
        }
      } finally {
        sending = false;
      }
    }

    function enqueue(fileList) {
      var files = Array.prototype.slice.call(fileList || []);
      if (!files.length) return;
      if (!isPc && !ctx.ensurePhone()) return;
      if (isPc && (!uiWs || uiWs.readyState !== 1)) { ctx.setStatus('本地服务未连接，无法发送文件'); return; }
      files.forEach(function (f) { queue.push(makeSendRow(sendList, f)); });
      drain();
    }

    input.addEventListener('change', function () {
      enqueue(input.files);
      input.value = '';
    });
    if (isPc) {
      var drop = pane.querySelector('.cast-drop');
      drop.addEventListener('click', function () { input.click(); });
      drop.addEventListener('keydown', function (event) {
        if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); input.click(); }
      });
      ['dragenter', 'dragover'].forEach(function (name) {
        drop.addEventListener(name, function (event) {
          event.preventDefault();
          drop.classList.add('is-over');
        });
      });
      ['dragleave', 'drop'].forEach(function (name) {
        drop.addEventListener(name, function (event) {
          event.preventDefault();
          drop.classList.remove('is-over');
        });
      });
      drop.addEventListener('drop', function (event) {
        if (event.dataTransfer && event.dataTransfer.files) enqueue(event.dataTransfer.files);
      });
      pane.querySelector('.cast-files-refresh').addEventListener('click', refreshRecv);
    } else {
      pane.querySelector('.cast-file-pick').addEventListener('click', function () { input.click(); });
    }

    var recvList = isPc ? pane.querySelector('.cast-recv-list') : null;
    function refreshRecv() {
      if (isPc) ctx.sendHub({ t: 'files-list' });
    }
    function renderRecv(items) {
      if (!recvList) return;
      if (!items || !items.length) {
        recvList.innerHTML = '<p class="cast-hint">还没有收到文件。手机发来的文件会出现在这里。</p>';
        return;
      }
      var html = '';
      items.forEach(function (it) {
        // dir 一并回传：照片子目录里的文件仅凭 name 无法定位（契约只写了 name，见产出说明）。
        html += '<div class="cast-file-row">' +
          '<div class="cast-file-head"><span class="cast-file-name">' +
          (it.dir === 'photos' ? '照片/ ' : '') + esc(it.name) + '</span>' +
          '<span class="cast-file-size">' + fmtSize(it.size) + '</span></div>' +
          '<p class="cast-hint">' + fmtTime(it.ts) + '</p>' +
          '<div class="cast-form-btns">' +
          '<button type="button" class="btn cast-file-open" data-name="' + esc(it.name) + '" data-dir="' + esc(it.dir || '') + '">打开</button>' +
          '<button type="button" class="btn cast-file-del" data-name="' + esc(it.name) + '" data-dir="' + esc(it.dir || '') + '">删除</button>' +
          '</div></div>';
      });
      recvList.innerHTML = html;
      recvList.querySelectorAll('.cast-file-open').forEach(function (btn) {
        btn.addEventListener('click', function () {
          ctx.sendHub({ t: 'file-open', name: btn.dataset.name, dir: btn.dataset.dir });
        });
      });
      recvList.querySelectorAll('.cast-file-del').forEach(function (btn) {
        btn.addEventListener('click', function () {
          ctx.sendHub({ t: 'file-delete', name: btn.dataset.name, dir: btn.dataset.dir });
          setTimeout(refreshRecv, 400);
        });
      });
    }

    (isPc ? ctx.hubMsg : ctx.phoneMsg)(function (msg) {
      if (msg.t === 'file-accept' && acceptWaiters[msg.id]) acceptWaiters[msg.id]();
      if (msg.t === 'file-progress' && jobs[msg.id]) jobs[msg.id].progress(msg.done, msg.size);
      if ((msg.t === 'file-done' || msg.t === 'file-end') && jobs[msg.id] && !settled[msg.id]) {
        // file-end 转发可能不带 ok 字段：缺省视为成功，只有显式 ok:false 才算失败。
        if (msg.ok === false) {
          settled[msg.id] = true;
          jobs[msg.id].fail(msg.error || '对方未确认');
          delete jobs[msg.id];
        } else if (msg.ok === true || msg.t === 'file-end') {
          settled[msg.id] = true;
          jobs[msg.id].ok();
          delete jobs[msg.id];
        }
      }
      if (isPc && msg.t === 'files') renderRecv(msg.items);
      if (isPc && msg.t === 'file-done') refreshRecv();
      if (isPc && msg.t === 'file-error') ctx.setStatus(msg.error || '文件操作失败');
      if (isPc && (msg.t === 'state' || msg.t === 'hello-ack')) {
        var hint = pane.querySelector('.cast-file-phone-hint');
        var phones = (msg.clients || []).filter(function (c) { return c.role === 'phone'; });
        if (hint) hint.textContent = phones.length ? '' : '还没有手机连接：发送的文件需要手机在线接收。';
      }
    });
    ctx.onActivate(function () {
      if (!isPc) ctx.ensurePhone();
      refreshRecv();
    });
    // 关面板时把未收尾的发送标记为取消，避免行状态永远停在「等待确认」。
    ctx.onCleanup(function () {
      Object.keys(jobs).forEach(function (id) { jobs[id].fail('面板已关闭'); });
      jobs = {};
      queue.length = 0;
    });
    return pane;
  }

  /* ---------------- 页签内容：照片（仅 PC） ---------------- */

  function buildPhotosPane(ctx) {
    var pane = document.createElement('section');
    pane.className = 'cast-pane';
    pane.setAttribute('role', 'tabpanel');
    pane.setAttribute('aria-label', '照片');
    pane.innerHTML =
      '<section class="cast-card">' +
      '<h3>手机照片</h3>' +
      '<p class="cast-hint">浏览与备份需要手机授予媒体/存储权限；未授权时会如实显示错误。</p>' +
      '<div class="cast-photo-bar">' +
      '<label class="cast-switch-row"><input type="checkbox" class="cast-photo-all"><span>全选本页</span></label>' +
      '<button type="button" class="btn btn-primary cast-photo-backup" disabled>备份所选到电脑</button>' +
      '<span class="cast-hint cast-photo-count"></span>' +
      '</div>' +
      '<p class="cast-hint cast-photo-error" role="alert"></p>' +
      '<div class="cast-grid"></div>' +
      '<div class="cast-form-btns">' +
      '<button type="button" class="btn cast-photo-prev">上一页</button>' +
      '<button type="button" class="btn cast-photo-next">下一页</button>' +
      '<span class="cast-hint cast-photo-page"></span>' +
      '</div>' +
      '</section>';
    var grid = pane.querySelector('.cast-grid');
    var errEl = pane.querySelector('.cast-photo-error');
    var pageEl = pane.querySelector('.cast-photo-page');
    var countEl = pane.querySelector('.cast-photo-count');
    var allBox = pane.querySelector('.cast-photo-all');
    var backupBtn = pane.querySelector('.cast-photo-backup');
    var prevBtn = pane.querySelector('.cast-photo-prev');
    var nextBtn = pane.querySelector('.cast-photo-next');
    var LIMIT = 24;
    var offset = 0, total = 0, items = [];
    var selected = {};
    var loading = false;

    // 原图传输：phone 经 file-begin(to:'ui',req) + LCTX + file-end 把原图拼成 Blob。
    var transfers = {};
    var lightbox = null;

    function closeLightbox() {
      if (!lightbox) return;
      clearTimeout(lightbox.timer);
      if (lightbox.url) URL.revokeObjectURL(lightbox.url);
      lightbox.el.remove();
      lightbox = null;
    }
    ctx.onCleanup(closeLightbox);

    function showBlob(tr) {
      if (!lightbox || lightbox.req !== tr.req) return;
      var blob = new Blob(tr.chunks, { type: 'image/jpeg' });
      if (lightbox.url) URL.revokeObjectURL(lightbox.url);
      lightbox.url = URL.createObjectURL(blob);
      var img = lightbox.el.querySelector('img');
      img.src = lightbox.url;
      img.hidden = false;
      lightbox.el.querySelector('.cast-lightbox-status').hidden = true;
      var dl = lightbox.el.querySelector('.cast-lightbox-dl');
      dl.href = lightbox.url;
      dl.download = tr.name || 'photo.jpg';
      dl.hidden = false;
      clearTimeout(lightbox.timer);
    }

    function openLightbox(id, name) {
      closeLightbox();
      var el = document.createElement('div');
      el.className = 'cast-lightbox';
      el.setAttribute('role', 'dialog');
      el.setAttribute('aria-modal', 'true');
      el.setAttribute('aria-label', '照片预览');
      el.innerHTML =
        '<div class="cast-lightbox-inner">' +
        '<p class="cast-lightbox-status">正在获取原图…</p>' +
        '<img alt="' + esc(name) + '" hidden>' +
        '<div class="cast-lightbox-bar">' +
        '<a class="btn cast-lightbox-dl" download hidden>下载</a>' +
        '<button type="button" class="btn cast-lightbox-close">关闭</button>' +
        '</div></div>';
      ctx.overlay.appendChild(el);
      lightbox = {
        el: el, req: null, url: '',
        timer: setTimeout(function () {
          if (lightbox && lightbox.el === el && el.querySelector('img').hidden) {
            el.querySelector('.cast-lightbox-status').textContent = '获取原图超时，请重试。';
          }
        }, 60000)
      };
      el.querySelector('.cast-lightbox-close').addEventListener('click', closeLightbox);
      el.addEventListener('click', function (event) {
        if (event.target === el) closeLightbox();
      });
      el.addEventListener('keydown', function (event) {
        if (event.key === 'Escape') { event.stopPropagation(); closeLightbox(); }
      });
      el.querySelector('.cast-lightbox-close').focus();
      ctx.rpc('photo-get', { id: id }, 60000).then(function (res) {
        if (!lightbox || lightbox.el !== el) return;
        if (!res.ok) {
          el.querySelector('.cast-lightbox-status').textContent = res.error || '获取失败';
          return;
        }
        lightbox.req = res.req;
        // 原图可能先于 phone-result 完成：补查已完成的传输（按 req 留存）。
        if (doneByReq[res.req]) showBlob(doneByReq[res.req]);
      });
    }

    var doneByReq = {};
    ctx.hubMsg(function (msg) {
      if (msg.t === 'file-begin' && msg.req) {
        transfers[msg.id] = { req: msg.req, name: msg.name, chunks: [], done: false };
      }
      if ((msg.t === 'file-end' || msg.t === 'file-done') && transfers[msg.id]) {
        var tr = transfers[msg.id];
        if (msg.ok === false) {
          if (lightbox && lightbox.req === tr.req) {
            lightbox.el.querySelector('.cast-lightbox-status').textContent = msg.error || '传输失败';
          }
        } else {
          tr.done = true;
          doneByReq[tr.req] = tr;
          // 只保留最近 6 张原图，避免浏览大量照片时内存无限增长。
          var reqKeys = Object.keys(doneByReq);
          while (reqKeys.length > 6) delete doneByReq[reqKeys.shift()];
          showBlob(tr);
        }
        delete transfers[msg.id];
        // 双向回执：页面拼装完成/失败后也向枢纽回发 file-end 撤销传输表项，
        // 此前只有安卓 CastTransfer 回执，网页收图不回执会让枢纽传输表滞留。
        ctx.sendHub({ t: 'file-end', id: msg.id, ok: msg.ok !== false });
      }
    });
    ctx.hubBin(function (bytes) {
      var chunk = parseLctx(bytes);
      if (chunk && transfers[chunk.id]) transfers[chunk.id].chunks.push(chunk.payload);
    });

    function selectedIds() {
      return Object.keys(selected).filter(function (id) { return selected[id]; });
    }
    function updateBar() {
      var n = selectedIds().length;
      backupBtn.disabled = !n;
      countEl.textContent = n ? '已选 ' + n + ' 张' : '';
      allBox.checked = items.length > 0 && items.every(function (it) { return selected[it.id]; });
    }

    function render() {
      var html = '';
      items.forEach(function (it) {
        html += '<div class="cast-photo">' +
          '<img src="data:image/jpeg;base64,' + esc(it.thumb) + '" alt="' + esc(it.name) + '" ' +
          'data-id="' + esc(it.id) + '" tabindex="0" role="button" aria-label="查看 ' + esc(it.name) + '">' +
          '<input type="checkbox" class="cast-photo-check" data-id="' + esc(it.id) + '"' +
          (selected[it.id] ? ' checked' : '') + ' aria-label="选择 ' + esc(it.name) + '">' +
          '</div>';
      });
      grid.innerHTML = html || '<p class="cast-hint">没有照片。</p>';
      grid.querySelectorAll('img').forEach(function (img) {
        function view() {
          var it = items.filter(function (x) { return String(x.id) === img.dataset.id; })[0];
          openLightbox(img.dataset.id, it ? it.name : 'photo.jpg');
        }
        img.addEventListener('click', view);
        img.addEventListener('keydown', function (event) {
          if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); view(); }
        });
      });
      grid.querySelectorAll('.cast-photo-check').forEach(function (box) {
        box.addEventListener('change', function () {
          selected[box.dataset.id] = box.checked;
          updateBar();
        });
      });
      pageEl.textContent = total
        ? '第 ' + (offset + 1) + '–' + Math.min(offset + LIMIT, total) + ' 张 / 共 ' + total + ' 张'
        : '';
      prevBtn.disabled = offset <= 0;
      nextBtn.disabled = offset + LIMIT >= total;
      updateBar();
    }

    async function load() {
      if (loading) return;
      loading = true;
      errEl.textContent = '';
      var res = await ctx.rpc('photos-list', { offset: offset, limit: LIMIT });
      loading = false;
      if (!res.ok) {
        errEl.textContent = res.error || '读取手机照片失败';
        grid.innerHTML = '';
        pageEl.textContent = '';
        return;
      }
      var data = res.data || {};
      total = data.total || 0;
      items = data.items || [];
      render();
    }

    prevBtn.addEventListener('click', function () {
      offset = Math.max(0, offset - LIMIT);
      load();
    });
    nextBtn.addEventListener('click', function () {
      offset += LIMIT;
      load();
    });
    allBox.addEventListener('change', function () {
      items.forEach(function (it) { selected[it.id] = allBox.checked; });
      render();
    });
    backupBtn.addEventListener('click', async function () {
      var ids = selectedIds();
      if (!ids.length) return;
      backupBtn.disabled = true;
      var res = await ctx.rpc('photos-backup', { ids: ids }, 60000);
      backupBtn.disabled = false;
      if (!res.ok) { errEl.textContent = res.error || '备份失败'; return; }
      errEl.textContent = '';
      ctx.setStatus('已请求备份 ' + ((res.data && res.data.count) || ids.length) + ' 张照片，完成后见「文件」页签');
    });
    ctx.onActivate(function () {
      if (!items.length && !errEl.textContent) load();
    });
    return pane;
  }

  /* ---------------- 页签内容：通知 / 短信 / 来电（仅 PC） ---------------- */

  function buildEventsPane(ctx) {
    var pane = document.createElement('section');
    pane.className = 'cast-pane';
    pane.setAttribute('role', 'tabpanel');
    pane.setAttribute('aria-label', '通知');
    var FLAGS = [['notify', '通知'], ['sms', '短信'], ['call', '来电'], ['clip', '剪贴板'], ['photos', '照片']];
    var switchesHtml = FLAGS.map(function (f) {
      return '<label class="cast-switch-row"><input type="checkbox" role="switch" class="cast-flag" data-flag="' + f[0] + '">' +
        '<span>' + f[1] + '</span></label>';
    }).join('');
    pane.innerHTML =
      '<section class="cast-card">' +
      '<h3>同步开关</h3>' +
      '<div class="cast-flag-grid">' + switchesHtml + '</div>' +
      '<p class="cast-hint cast-flag-hint" role="status"></p>' +
      '<p class="cast-hint">通知需要在手机系统设置授予「通知使用权」；短信/电话/照片需运行时权限。' +
      '授权入口在手机 App 的投屏页签。短信发送 ok 仅表示已提交系统；安卓 12+ 来电号码可能显示为「未知号码」。</p>' +
      '</section>' +
      '<section class="cast-card cast-call-card" hidden>' +
      '<h3>来电</h3><p class="cast-call-state"></p></section>' +
      '<section class="cast-card">' +
      '<div class="cast-photo-bar"><h3>时间线</h3>' +
      '<button type="button" class="btn cast-events-clear">清空</button></div>' +
      '<div class="cast-events-list"><p class="cast-hint">还没有事件。手机开启同步后，通知/短信会出现在这里。</p></div>' +
      '</section>';
    var listEl = pane.querySelector('.cast-events-list');
    var hintEl = pane.querySelector('.cast-flag-hint');
    var callCard = pane.querySelector('.cast-call-card');
    var callState = pane.querySelector('.cast-call-state');
    var caps = {};
    var hasItems = false;

    function phoneCaps(msg) {
      var merged = {};
      (msg.clients || []).forEach(function (c) {
        if (c.role === 'phone' && c.caps) {
          Object.keys(c.caps).forEach(function (k) { merged[k] = c.caps[k]; });
        }
      });
      return merged;
    }

    function updateFlags() {
      pane.querySelectorAll('.cast-flag').forEach(function (box) {
        box.checked = !!caps[box.dataset.flag];
      });
      var pending = [];
      [['notify', '通知'], ['sms', '短信'], ['call', '来电'], ['photos', '照片']].forEach(function (f) {
        if (caps[f[0]] && !caps[f[0] + 'Ready']) pending.push(f[1]);
      });
      hintEl.textContent = pending.length
        ? '「' + pending.join('、') + '」已开启但尚未授权：请在手机 App 的投屏页签点「去授权」完成授权。'
        : '';
    }

    pane.querySelectorAll('.cast-flag').forEach(function (box) {
      box.addEventListener('change', async function () {
        var f = box.dataset.flag;
        var args = {};
        args[f] = box.checked;
        var res = await ctx.rpc('set-flags', args);
        if (!res.ok) {
          ctx.setStatus(res.error || '设置失败');
          box.checked = !!caps[f];
        }
      });
    });

    function eventNode(ev) {
      var node = document.createElement('div');
      node.className = 'cast-event';
      if (ev.kind === 'notify') {
        var actions = '';
        (ev.actions || []).forEach(function (a) {
          actions += '<button type="button" class="btn cast-notify-action" data-idx="' + esc(a.idx) + '">' +
            esc(a.title) + '</button>';
        });
        if (ev.canOpen) actions += '<button type="button" class="btn cast-notify-open">打开</button>';
        if (ev.canDismiss) actions += '<button type="button" class="btn cast-notify-dismiss">清除</button>';
        node.innerHTML =
          '<div class="cast-event-head"><strong>' + esc(ev.app || ev.pkg || '通知') + '</strong>' +
          '<span class="cast-event-time">' + fmtTime(ev.ts) + '</span></div>' +
          (ev.title ? '<p class="cast-event-title">' + esc(ev.title) + '</p>' : '') +
          (ev.text ? '<p class="cast-event-text">' + esc(ev.text) + '</p>' : '') +
          (actions ? '<div class="cast-event-actions">' + actions + '</div>' : '');
        node.querySelectorAll('.cast-notify-action').forEach(function (btn) {
          btn.addEventListener('click', function () {
            ctx.rpc('notify-action', { key: ev.key, idx: Number(btn.dataset.idx) }).then(function (res) {
              if (!res.ok) ctx.setStatus(res.error || '操作失败');
            });
          });
        });
        var openBtn = node.querySelector('.cast-notify-open');
        if (openBtn) openBtn.addEventListener('click', function () {
          ctx.rpc('notify-open', { key: ev.key }).then(function (res) {
            if (!res.ok) ctx.setStatus(res.error || '打开失败');
          });
        });
        var dismissBtn = node.querySelector('.cast-notify-dismiss');
        if (dismissBtn) dismissBtn.addEventListener('click', function () {
          ctx.rpc('notify-dismiss', { key: ev.key }).then(function (res) {
            if (!res.ok) ctx.setStatus(res.error || '清除失败');
            else node.remove();
          });
        });
      } else if (ev.kind === 'sms') {
        var canSend = !!caps.smsSend;
        node.innerHTML =
          '<div class="cast-event-head"><strong>' + esc(ev.addr || '未知号码') + '</strong>' +
          '<span class="cast-event-time">' + (ev.dir === 'out' ? '发送 · ' : '收到 · ') + fmtTime(ev.ts) + '</span></div>' +
          '<p class="cast-event-text">' + esc(ev.body || '') + '</p>' +
          '<div class="cast-reply-row">' +
          '<input type="text" class="cast-reply-input" placeholder="回复短信…"' +
          (canSend ? '' : ' disabled title="手机未开启短信发送（需 SEND_SMS 权限与开关）"') + '>' +
          '<button type="button" class="btn cast-reply-send"' + (canSend ? '' : ' disabled') + '>发送</button>' +
          '</div>';
        var replyInput = node.querySelector('.cast-reply-input');
        function sendReply() {
          var text = replyInput.value.trim();
          if (!text) return;
          ctx.rpc('sms-send', { to: ev.addr, text: text }).then(function (res) {
            if (!res.ok) { ctx.setStatus(res.error || '短信发送失败'); return; }
            replyInput.value = '';
            ctx.setStatus('短信已提交系统发送');
          });
        }
        node.querySelector('.cast-reply-send').addEventListener('click', sendReply);
        replyInput.addEventListener('keydown', function (event) {
          if (event.key === 'Enter') sendReply();
        });
      }
      return node;
    }

    function renderAll(items) {
      listEl.innerHTML = '';
      hasItems = false;
      (items || []).forEach(function (ev) {
        if (ev.kind === 'call') { showCall(ev); return; }
        listEl.appendChild(eventNode(ev));
        hasItems = true;
      });
      if (!hasItems) {
        listEl.innerHTML = '<p class="cast-hint">还没有事件。手机开启同步后，通知/短信会出现在这里。</p>';
      }
    }

    function showCall(ev) {
      callCard.hidden = false;
      var label = ev.state === 'ringing' ? '来电响铃' : ev.state === 'offhook' ? '通话中' : '通话结束';
      callState.textContent = label + ' · ' + (ev.number || '未知号码') + ' · ' + fmtTime(ev.ts);
    }

    ctx.hubMsg(function (msg) {
      if (msg.t === 'events') renderAll(msg.items);
      if (msg.t === 'event') {
        if (msg.kind === 'call') { showCall(msg); return; }
        if (!hasItems) { listEl.innerHTML = ''; hasItems = true; }
        listEl.prepend(eventNode(msg));
        while (listEl.children.length > 300) listEl.lastChild.remove();
      }
      if (msg.t === 'state' || msg.t === 'hello-ack') {
        caps = phoneCaps(msg);
        updateFlags();
      }
    });
    // 页签懒创建：激活时套用已缓存的最新 state，回填同步开关（否则已开启的开关显示未勾）。
    ctx.onActivate(function () {
      if (state) { caps = phoneCaps(state); updateFlags(); }
    });
    pane.querySelector('.cast-events-clear').addEventListener('click', function () {
      ctx.sendHub({ t: 'events-clear' });
    });
    return pane;
  }

  /* ---------------- 页签内容：声音 ---------------- */

  function buildAudioPane(ctx) {
    var pane = document.createElement('section');
    pane.className = 'cast-pane';
    pane.setAttribute('role', 'tabpanel');
    pane.setAttribute('aria-label', '声音');
    var isPc = ctx.platform !== 'android';

    if (isPc) {
      pane.innerHTML =
        '<section class="cast-card">' +
        '<h3>听手机麦克风</h3>' +
        '<label class="cast-switch-row"><input type="checkbox" role="switch" class="cast-mic-watch">' +
        '<span>实时收听手机麦克风（16kHz）</span></label>' +
        '<p class="cast-hint">需要手机 App 或手机页面在线；声音只在互联面板内可听，不做系统级虚拟麦克风。</p>' +
        '</section>' +
        '<section class="cast-card">' +
        '<h3>把电脑声音投给手机</h3>' +
        '<p class="cast-hint">推荐：在手机「声音」页签打开「听电脑声音」，电脑端自动采集系统声音，无需本页操作。</p>' +
        '<p class="cast-hint cast-audio-pc-state"></p>' +
        '<div class="cast-form-btns">' +
        '<button type="button" class="btn cast-share-start">用本页分享电脑声音（兜底）</button>' +
        '<button type="button" class="btn cast-share-stop" hidden>停止分享</button>' +
        '</div>' +
        '<p class="cast-hint">兜底方式会弹出系统「共享屏幕」选择器：请选一个屏幕并勾选「共享音频」。' +
        '声音以页面播放方式送到手机，不做系统级虚拟音箱。</p>' +
        '</section>';
      var micBox = pane.querySelector('.cast-mic-watch');
      var player16 = makePcmPlayer(16000, 1);
      var shareSender = null, shareStream = null;
      var startBtn = pane.querySelector('.cast-share-start');
      var stopBtn = pane.querySelector('.cast-share-stop');

      micBox.addEventListener('change', function () {
        if (micBox.checked) {
          // audio-watch 每连接只有一个槽位：与页面分享互斥，先停分享。
          if (shareStream) stopShare();
          if (!player16.start()) {
            micBox.checked = false;
            ctx.setStatus('当前浏览器不支持 WebAudio');
            return;
          }
          ctx.sendHub({ t: 'audio-watch', on: 'phone-mic' });
          ctx.setStatus('正在收听手机麦克风');
        } else {
          ctx.sendHub({ t: 'audio-watch', on: null });
          player16.stop();
        }
      });
      ctx.hubBin(function (bytes) {
        if (micBox.checked && magicMatch(bytes, LCA1_MAGIC)) player16.push(bytes.subarray(4));
      });

      function stopShare() {
        if (shareSender) { shareSender.stop(); shareSender = null; }
        if (shareStream) {
          shareStream.getTracks().forEach(function (t) { t.stop(); });
          shareStream = null;
        }
        startBtn.hidden = false;
        stopBtn.hidden = true;
        // 退出页面自采集模式；若仍在听手机麦克风则恢复该请求。
        ctx.sendHub({ t: 'audio-watch', on: micBox.checked ? 'phone-mic' : null });
      }
      startBtn.addEventListener('click', async function () {
        if (!uiWs || uiWs.readyState !== 1) { ctx.setStatus('本地服务未连接'); return; }
        if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
          ctx.setStatus('当前浏览器不支持屏幕/音频共享');
          return;
        }
        var stream;
        try {
          stream = await navigator.mediaDevices.getDisplayMedia({ audio: true, video: true });
        } catch (err) {
          ctx.setStatus('已取消共享或共享失败：' + err.message);
          return;
        }
        if (!stream.getAudioTracks().length) {
          stream.getTracks().forEach(function (t) { t.stop(); });
          ctx.setStatus('没有共享到音频：请在系统选择器里勾选「共享音频」');
          return;
        }
        shareStream = stream;
        try {
          shareSender = makePcmSender(stream, 48000, 2, LCA2_MAGIC, sendHubBin);
        } catch (err) {
          stopShare();
          ctx.setStatus('音频采集初始化失败：' + err.message);
          return;
        }
        // 页面自采集与收听手机麦克风共用 audio-watch 槽位：开始分享即停收听。
        if (micBox.checked) {
          micBox.checked = false;
          player16.stop();
        }
        ctx.sendHub({ t: 'audio-watch', on: 'pc-sound' });
        startBtn.hidden = true;
        stopBtn.hidden = false;
        ctx.setStatus('正在把电脑声音分享给手机');
        // 用户从系统 UI 停止共享时同步收尾。
        stream.getTracks().forEach(function (track) {
          track.addEventListener('ended', function () {
            if (shareStream === stream) stopShare();
          });
        });
      });
      stopBtn.addEventListener('click', stopShare);
      ctx.hubMsg(function (msg) {
        if (msg.t === 'state' || msg.t === 'hello-ack') {
          pane.querySelector('.cast-audio-pc-state').textContent =
            '电脑系统声音采集：' + (msg.audioPc ? '运行中（有手机在听）' : '未运行');
        }
      });
      // 页面 WS 重连后枢纽侧 audio-watch 订阅已丢失：hello-ack 时按开关/分享状态重发（同安卓 joined 模式）。
      ctx.hubMsg(function (msg) {
        if (msg.t !== 'hello-ack') return;
        if (shareStream) ctx.sendHub({ t: 'audio-watch', on: 'pc-sound' });
        else if (micBox.checked) ctx.sendHub({ t: 'audio-watch', on: 'phone-mic' });
      });
      ctx.onCleanup(function () {
        // 关面板前显式退订，避免枢纽侧残留订阅/采集线程。
        if (micBox.checked || shareStream) ctx.sendHub({ t: 'audio-watch', on: null });
        player16.stop();
        if (shareStream) stopShare();
      });
    } else {
      pane.innerHTML =
        '<section class="cast-card">' +
        '<h3>听电脑声音</h3>' +
        '<label class="cast-switch-row"><input type="checkbox" role="switch" class="cast-pc-listen">' +
        '<span>实时收听电脑系统声音（48kHz 立体声）</span></label>' +
        '<p class="cast-hint">电脑端自动采集系统声音；声音只在互联面板内可听，不做系统级虚拟音箱。</p>' +
        '</section>' +
        '<section class="cast-card">' +
        '<h3>本机麦克风</h3>' +
        '<p class="cast-hint cast-mic-state">电脑没有请求收听本机麦克风。</p>' +
        '<div class="cast-form-btns"><button type="button" class="btn cast-mic-stop" hidden>停止发送麦克风</button></div>' +
        '</section>';
      var listenBox = pane.querySelector('.cast-pc-listen');
      var player48 = makePcmPlayer(48000, 2);
      var micSender = null, micStream = null, micStarting = false;
      var micState = pane.querySelector('.cast-mic-state');
      var micStop = pane.querySelector('.cast-mic-stop');

      listenBox.addEventListener('change', function () {
        if (listenBox.checked) {
          if (!player48.start()) {
            listenBox.checked = false;
            ctx.setStatus('当前浏览器不支持 WebAudio');
            return;
          }
          if (!ctx.ensurePhone()) { listenBox.checked = false; player48.stop(); return; }
          ctx.phoneSend({ t: 'audio-watch', on: 'pc-sound' });
        } else {
          ctx.phoneSend({ t: 'audio-watch', on: null });
          player48.stop();
        }
      });
      ctx.phoneBin(function (bytes) {
        if (listenBox.checked && magicMatch(bytes, LCA2_MAGIC)) player48.push(bytes.subarray(4));
      });
      // 直连 WS 重连后枢纽侧订阅已丢失：joined 时按开关状态重新订阅。
      ctx.phoneMsg(function (msg) {
        if (msg.t === 'joined' && listenBox.checked) {
          ctx.phoneSend({ t: 'audio-watch', on: 'pc-sound' });
        }
      });

      function stopMic() {
        if (micSender) { micSender.stop(); micSender = null; }
        if (micStream) {
          micStream.getTracks().forEach(function (t) { t.stop(); });
          micStream = null;
        }
        micState.textContent = '电脑没有请求收听本机麦克风。';
        micStop.hidden = true;
      }
      async function startMic() {
        if (micSender || micStarting) return;
        micStarting = true;
        // 安卓壳：先按需申请系统麦克风权限（同摄像头，WebView 授权依赖 App 权限）。
        if (ctx.platform === 'android') {
          var perm = await bridgeCall('cast_request_perms', { perms: ['mic'] });
          if (perm && perm.ok && perm.granted && perm.granted.mic === false) {
            micStarting = false;
            micState.textContent = '未授予麦克风权限：请在系统弹窗允许后重试。';
            return;
          }
        }
        var stream;
        try {
          stream = await navigator.mediaDevices.getUserMedia({
            audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true }
          });
        } catch (err) {
          micStarting = false;
          micState.textContent = '无法打开麦克风：' + err.message;
          return;
        }
        micStarting = false;
        micStream = stream;
        try {
          micSender = makePcmSender(stream, 16000, 1, LCA1_MAGIC, phoneSendBin);
        } catch (err) {
          stopMic();
          micState.textContent = '麦克风采集初始化失败：' + err.message;
          return;
        }
        micState.textContent = '电脑正在听本机麦克风';
        micStop.hidden = false;
        stream.getAudioTracks()[0].addEventListener('ended', function () {
          if (micStream === stream) stopMic();
        });
      }
      micStop.addEventListener('click', stopMic);
      // 电脑端「听手机麦克风」开关 → 枢纽转发 audio-req：自动开始/停止采集。
      ctx.phoneMsg(function (msg) {
        if (msg.t !== 'audio-req') return;
        if (msg.on) {
          ctx.ensurePhone();
          startMic();
        } else {
          stopMic();
        }
      });
      ctx.onActivate(function () { ctx.ensurePhone(); });
      ctx.onCleanup(function () {
        if (listenBox.checked) ctx.phoneSend({ t: 'audio-watch', on: null });
        player48.stop();
        stopMic();
      });
    }
    return pane;
  }

  /* ---------------- 页签内容：遥控（仅安卓） ---------------- */

  var VK_NAMES = {
    0x08: 'Backspace', 0x09: 'Tab', 0x0D: 'Enter', 0x10: 'Shift', 0x11: 'Ctrl',
    0x12: 'Alt', 0x1B: 'Esc', 0x20: 'Space', 0x25: '←', 0x26: '↑', 0x27: '→',
    0x28: '↓', 0x2E: 'Delete', 0x5B: 'Win', 0x73: 'F4'
  };
  function vkName(vk) {
    if (VK_NAMES[vk]) return VK_NAMES[vk];
    if (vk >= 0x41 && vk <= 0x5A) return String.fromCharCode(vk);
    if (vk >= 0x30 && vk <= 0x39) return String.fromCharCode(vk);
    if (vk >= 0x70 && vk <= 0x7B) return 'F' + (vk - 0x6F);
    return '0x' + vk.toString(16).toUpperCase();
  }

  function buildRemotePane(ctx) {
    var pane = document.createElement('section');
    pane.className = 'cast-pane';
    pane.setAttribute('role', 'tabpanel');
    pane.setAttribute('aria-label', '遥控');
    pane.innerHTML =
      '<section class="cast-card">' +
      '<div class="cast-remote-padrow">' +
      '<div class="cast-pad" tabindex="0" role="application" aria-label="触摸板：滑动移动鼠标，轻点单击，方向键微调">触摸板</div>' +
      '<div class="cast-wheel" tabindex="0" role="slider" aria-label="滚轮：上下拖动滚动" aria-valuemin="-1" aria-valuemax="1" aria-valuenow="0"><span>滚轮</span></div>' +
      '</div>' +
      '<div class="cast-remote-row">' +
      '<button type="button" class="btn cast-btn-left">左键</button>' +
      '<button type="button" class="btn cast-btn-right">右键</button>' +
      '<button type="button" class="btn cast-btn-dbl">双击</button>' +
      '<label class="cast-switch-row"><input type="checkbox" role="switch" class="cast-drag-lock"><span>拖动锁定</span></label>' +
      '</div>' +
      '<div class="cast-reply-row">' +
      '<input type="text" class="cast-remote-text" placeholder="输入文字发送到电脑…">' +
      '<button type="button" class="btn cast-remote-text-send">发送</button>' +
      '</div>' +
      '<div class="cast-remote-row cast-keys-special"></div>' +
      '<div class="cast-remote-row cast-keys-combo"></div>' +
      '<div class="cast-remote-row cast-keys-media"></div>' +
      '</section>' +
      '<section class="cast-card">' +
      '<h3>自定义按钮</h3>' +
      '<div class="cast-custom-list"></div>' +
      '</section>';


    function sendInput(payload) {
      if (!ctx.ensurePhone()) return false;
      payload.t = 'input';
      payload.target = 'pc';
      ctx.phoneSend(payload);
      return true;
    }

    /* 触摸板：相对位移 × 灵敏度，33Hz 节流（两次发送之间的位移累加）。 */
    var pad = pane.querySelector('.cast-pad');
    var padActive = false, padLast = null, accX = 0, accY = 0;
    var padTimer = null, downAt = 0, moved = 0;
    var padId = null;            // 只跟踪第一指：多余手指忽略，防单槽位移双指混算
    function flushPad() {
      if (!padActive || (!accX && !accY)) return;
      var dx = Math.round(accX * remoteSens()), dy = Math.round(accY * remoteSens());
      accX = 0; accY = 0;
      if (dx || dy) sendInput({ kind: 'move-rel', dx: dx, dy: dy });
    }
    pad.addEventListener('pointerdown', function (event) {
      if (padActive) return;   // 已有手指在板上：忽略第二指
      event.preventDefault();
      pad.setPointerCapture(event.pointerId);
      padId = event.pointerId;
      padActive = true;
      padLast = { x: event.clientX, y: event.clientY };
      downAt = Date.now(); moved = 0;
      clearInterval(padTimer);
      padTimer = setInterval(flushPad, 30);
    });
    pad.addEventListener('pointermove', function (event) {
      if (!padActive || !padLast || event.pointerId !== padId) return;
      var dx = event.clientX - padLast.x, dy = event.clientY - padLast.y;
      padLast = { x: event.clientX, y: event.clientY };
      accX += dx; accY += dy;
      moved += Math.abs(dx) + Math.abs(dy);
    });
    function padEnd(event) {
      if (!padActive || (event && event.pointerId !== padId)) return;
      flushPad();
      padActive = false;
      padLast = null;
      padId = null;
      clearInterval(padTimer);
      padTimer = null;
      // 轻点 = 单击（拖动锁定时不触发，避免拖拽中误点）。
      if (moved < 6 && Date.now() - downAt < 250 && !dragLock.checked) {
        sendInput({ kind: 'click', button: 0 });
      }
    }
    pad.addEventListener('pointerup', padEnd);
    pad.addEventListener('pointercancel', padEnd);
    pad.addEventListener('keydown', function (event) {
      var step = { ArrowLeft: [-8, 0], ArrowRight: [8, 0], ArrowUp: [0, -8], ArrowDown: [0, 8] }[event.key];
      if (step) {
        event.preventDefault();
        sendInput({ kind: 'move-rel', dx: Math.round(step[0] * remoteSens()), dy: Math.round(step[1] * remoteSens()) });
      } else if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        sendInput({ kind: 'click', button: 0 });
      }
    });

    /* 左/右键：按住模型（pointerdown=down，pointerup=up）；键盘 Enter/Space 同样按住。 */
    function wireHoldButton(btn, button) {
      var held = false;
      function down(event) {
        if (event) event.preventDefault();
        if (held) return;
        held = true;
        sendInput({ kind: 'down', button: button });
      }
      function up() {
        if (!held) return;
        held = false;
        sendInput({ kind: 'up', button: button });
      }
      btn.addEventListener('pointerdown', function (event) {
        btn.setPointerCapture(event.pointerId);
        down(event);
      });
      btn.addEventListener('pointerup', up);
      btn.addEventListener('pointercancel', up);
      btn.addEventListener('keydown', function (event) {
        if (event.key === 'Enter' || event.key === ' ') down(event);
      });
      btn.addEventListener('keyup', function (event) {
        if (event.key === 'Enter' || event.key === ' ') up();
      });
      btn.addEventListener('blur', up);
      ctx.onCleanup(up);
    }
    wireHoldButton(pane.querySelector('.cast-btn-left'), 0);
    wireHoldButton(pane.querySelector('.cast-btn-right'), 2);
    pane.querySelector('.cast-btn-dbl').addEventListener('click', function () {
      sendInput({ kind: 'dblclick', button: 0 });
    });
    var dragLock = pane.querySelector('.cast-drag-lock');
    dragLock.addEventListener('change', function () {
      sendInput({ kind: dragLock.checked ? 'down' : 'up', button: 0 });
    });
    ctx.onCleanup(function () {
      if (dragLock.checked) sendInput({ kind: 'up', button: 0 });
      clearInterval(padTimer);
    });

    /* 滚轮竖条：拖动像素每 40px 折算一格（WHEEL_DELTA=120）。 */
    var wheelEl = pane.querySelector('.cast-wheel');
    var wheelActive = false, wheelLastY = 0, wheelAcc = 0;
    function wheelStep(dy) {
      sendInput({ kind: 'wheel', dy: dy });
      wheelEl.setAttribute('aria-valuenow', dy > 0 ? '-1' : '1');
    }
    wheelEl.addEventListener('pointerdown', function (event) {
      event.preventDefault();
      wheelEl.setPointerCapture(event.pointerId);
      wheelActive = true;
      wheelLastY = event.clientY;
      wheelAcc = 0;
    });
    wheelEl.addEventListener('pointermove', function (event) {
      if (!wheelActive) return;
      wheelAcc += event.clientY - wheelLastY;
      wheelLastY = event.clientY;
      while (Math.abs(wheelAcc) >= 40) {
        // 手指下滑 = 内容向上滚（负 delta），与触摸板自然方向一致。
        wheelStep(wheelAcc > 0 ? -120 : 120);
        wheelAcc += wheelAcc > 0 ? -40 : 40;
      }
    });
    function wheelEnd() { wheelActive = false; wheelAcc = 0; }
    wheelEl.addEventListener('pointerup', wheelEnd);
    wheelEl.addEventListener('pointercancel', wheelEnd);
    wheelEl.addEventListener('keydown', function (event) {
      if (event.key === 'ArrowUp') { event.preventDefault(); wheelStep(120); }
      if (event.key === 'ArrowDown') { event.preventDefault(); wheelStep(-120); }
    });

    /* 文本发送 */
    var textInput = pane.querySelector('.cast-remote-text');
    function sendText() {
      var text = textInput.value;
      if (!text) return;
      if (sendInput({ kind: 'text', text: text })) textInput.value = '';
    }
    pane.querySelector('.cast-remote-text-send').addEventListener('click', sendText);
    textInput.addEventListener('keydown', function (event) {
      if (event.key === 'Enter') sendText();
    });

    /* 特殊键 / 组合键 / 媒体键 */
    function addKeys(containerSel, defs) {
      var box = pane.querySelector(containerSel);
      defs.forEach(function (def) {
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn cast-key';
        btn.textContent = def[0];
        btn.addEventListener('click', function () {
          if (def[2]) sendInput({ kind: 'combo', vks: def[2] });
          else sendInput({ kind: 'key', vk: def[1] });
        });
        box.appendChild(btn);
      });
    }
    addKeys('.cast-keys-special', [
      ['Esc', 0x1B], ['Tab', 0x09], ['Enter', 0x0D], ['⌫', 0x08],
      ['←', 0x25], ['↑', 0x26], ['→', 0x27], ['↓', 0x28], ['Win', 0x5B]
    ]);
    addKeys('.cast-keys-combo', [
      ['Alt+Tab', 0, [0x12, 0x09]], ['Alt+F4', 0, [0x12, 0x73]],
      ['Ctrl+C', 0, [0x11, 0x43]], ['Ctrl+V', 0, [0x11, 0x56]],
      ['Ctrl+X', 0, [0x11, 0x58]], ['Ctrl+Z', 0, [0x11, 0x5A]],
      ['Ctrl+A', 0, [0x11, 0x41]]
    ]);
    addKeys('.cast-keys-media', [
      ['⏯', 0xB3], ['⏹', 0xB2], ['⏮', 0xB1], ['⏭', 0xB0],
      ['音量+', 0xAF], ['音量−', 0xAE], ['静音', 0xAD]
    ]);

    /* 自定义按钮：增删管理在全站设置页「互联」栏目；这里只渲染发送按钮，
     * 设置页变更后经 life:cast-buttons-change 事件即时刷新。 */
    var customList = pane.querySelector('.cast-custom-list');
    function renderCustom() {
      customList.innerHTML = '';
      var list = loadCustomButtons();
      if (!list.length) {
        customList.innerHTML = '<p class="cast-hint">还没有自定义按钮，可在「设置 → 互联」里添加。</p>';
        return;
      }
      list.forEach(function (item) {
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn cast-key';
        btn.textContent = item.label;
        btn.title = item.vks ? item.vks.map(vkName).join('+') : (item.text || '');
        btn.addEventListener('click', function () {
          if (item.vks && item.vks.length) sendInput({ kind: 'combo', vks: item.vks });
          else if (item.text) sendInput({ kind: 'text', text: item.text });
        });
        customList.appendChild(btn);
      });
    }
    renderCustom();
    var onCustomChange = function () { renderCustom(); };
    window.addEventListener('life:cast-buttons-change', onCustomChange);
    ctx.onCleanup(function () { window.removeEventListener('life:cast-buttons-change', onCustomChange); });

    ctx.onActivate(function () { ctx.ensurePhone(); });
    return pane;
  }

  /* ---------------- 页签内容：摄像头（仅安卓） ---------------- */

  function buildCameraPane(ctx) {
    var pane = document.createElement('section');
    pane.className = 'cast-pane';
    pane.setAttribute('role', 'tabpanel');
    pane.setAttribute('aria-label', '摄像头');
    pane.innerHTML =
      '<section class="cast-card">' +
      '<h3>把手机摄像头投给电脑</h3>' +
      '<div class="cast-form-btns">' +
      '<button type="button" class="btn btn-primary cast-cam-start">开始</button>' +
      '<button type="button" class="btn cast-cam-stop" hidden>停止</button>' +
      '<button type="button" class="btn cast-cam-flip">切换前后摄</button>' +
      '</div>' +
      '<p class="cast-hint cast-cam-state" role="status">未开始。开始后电脑在互联面板「设备」列表点「观看」即可看到画面。</p>' +
      '<p class="cast-hint">画面只在互联面板内可见，不做系统级虚拟摄像头。长边 640、约 12fps。</p>' +
      '<video class="cast-cam-video" playsinline muted hidden></video>' +
      '</section>';
    var video = pane.querySelector('.cast-cam-video');
    var canvas = document.createElement('canvas');
    var cctx = canvas.getContext('2d');
    var stateEl = pane.querySelector('.cast-cam-state');
    var startBtn = pane.querySelector('.cast-cam-start');
    var stopBtn = pane.querySelector('.cast-cam-stop');
    var flipBtn = pane.querySelector('.cast-cam-flip');
    var stream = null, timer = null, facing = 'environment', starting = false;
    var streaming = false;
    var sentStart = false;       // 已发 cast-start：joined 重连时复位以重发（枢纽 streaming 随断连清零）
    var gen = 0;                 // 启停代数：停止后丢弃旧会话仍在途的编码回调

    function stopCamera() {
      gen += 1;
      clearInterval(timer);
      timer = null;
      if (streaming) {
        ctx.phoneSend({ t: 'cast-stop' });
        streaming = false;
      }
      if (stream) {
        stream.getTracks().forEach(function (t) { t.stop(); });
        stream = null;
      }
      video.srcObject = null;
      startBtn.hidden = false;
      stopBtn.hidden = true;
      stateEl.textContent = '未开始。开始后电脑在互联面板「设备」列表点「观看」即可看到画面。';
    }

    async function startCamera() {
      if (starting || stream) return;
      if (!ctx.ensurePhone()) return;
      starting = true;
      // 安卓壳：WebView 的 getUserMedia 需要 App 先持有系统 CAMERA 运行时权限，
      // 没授权时 onPermissionRequest 放行了也会失败——这里先按需弹系统授权框。
      if (ctx.platform === 'android') {
        var perm = await bridgeCall('cast_request_perms', { perms: ['camera'] });
        if (perm && perm.ok && perm.granted && perm.granted.camera === false) {
          starting = false;
          stateEl.textContent = '未授予摄像头权限：请在系统弹窗允许后再点「开始」。';
          return;
        }
      }
      var media;
      try {
        media = await navigator.mediaDevices.getUserMedia({
          video: { width: { ideal: 1280 }, facingMode: facing }, audio: false
        });
      } catch (err) {
        starting = false;
        stateEl.textContent = '无法打开摄像头：' + err.message;
        return;
      }
      starting = false;
      stream = media;
      video.srcObject = media;
      try { await video.play(); } catch (err) { /* 部分 WebView 自动播放即可 */ }
      startBtn.hidden = true;
      stopBtn.hidden = false;
      stateEl.textContent = '正在投出摄像头画面：电脑在「设备」列表点「观看」。';
      sentStart = false;
      var encoding = false;
      var myGen = gen;
      // 诊断打点 #7：编码耗时桶 + 10 秒窗口实际 fps（发送成功的帧计数）。
      var diagWinStart = performance.now();
      var diagWinFrames = 0;
      function diagFrame(encMs, w, h) {
        if (!window.LifeDiag || !window.LifeDiag.enabled()) return;
        window.LifeDiag.mark('cast.frame', encMs, { dim: w + 'x' + h });
        diagWinFrames += 1;
        var nowMs = performance.now();
        if (nowMs - diagWinStart >= 10000) {
          window.LifeDiag.gauge('cast.fps', Math.round(diagWinFrames * 1000 / (nowMs - diagWinStart) * 10) / 10);
          diagWinStart = nowMs;
          diagWinFrames = 0;
        }
      }
      // 串行管线 + 丢帧背压：上一帧还没编码完、或发送缓冲积压超过 128KB 时跳过本拍。
      // 发出去的永远是最新画面——弱网/编码慢只降帧率，延迟不会越滚越大。
      timer = setInterval(function () {
        if (!stream || !phoneWs || phoneWs.readyState !== 1 || !phoneJoinedFlag) return;
        if (encoding || phoneWs.bufferedAmount > 128 * 1024) return;
        var vw = video.videoWidth, vh = video.videoHeight;
        if (!vw || !vh) return;
        var scale = 640 / Math.max(vw, vh);
        var w = Math.max(2, Math.round(vw * Math.min(1, scale)));
        var h = Math.max(2, Math.round(vh * Math.min(1, scale)));
        if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
        cctx.drawImage(video, 0, 0, w, h);
        encoding = true;
        var encT0 = performance.now();
        canvas.toBlob(function (blob) {
          if (myGen !== gen) return;
          if (!blob || !stream) { encoding = false; return; }
          blob.arrayBuffer().then(function (buf) {
            if (myGen !== gen) return;
            encoding = false;
            if (!stream || !phoneWs || phoneWs.readyState !== 1) return;
            if (!sentStart) {
              sentStart = true;
              streaming = true;
              ctx.phoneSend({ t: 'cast-start', w: w, h: h, source: 'camera' });
            }
            phoneSendBin(lcf1Frame(w, h, new Uint8Array(buf)));
            diagFrame(performance.now() - encT0, w, h);
          }, function () { encoding = false; });
        }, 'image/jpeg', 0.6);
      }, 83);
      media.getVideoTracks()[0].addEventListener('ended', function () {
        if (stream === media) stopCamera();
      });
    }

    startBtn.addEventListener('click', startCamera);
    stopBtn.addEventListener('click', stopCamera);
    flipBtn.addEventListener('click', function () {
      facing = facing === 'environment' ? 'user' : 'environment';
      if (stream) {
        stopCamera();
        startCamera();
      } else {
        stateEl.textContent = '已选择' + (facing === 'environment' ? '后置' : '前置') + '摄像头，点「开始」投出。';
      }
    });
    // 直连 WS 重连后枢纽 streaming 已清零但本地仍在编码：joined 时复位 sentStart，下一帧重发 cast-start。
    ctx.phoneMsg(function (msg) {
      if (msg.t === 'joined' && stream && streaming) sentStart = false;
    });
    ctx.onActivate(function () { ctx.ensurePhone(); });
    ctx.onCleanup(stopCamera);
    return pane;
  }

  /* ---------------- 面板 ---------------- */

  var TAB_DEFS_PC = [
    ['screen', '投屏'], ['clip', '剪贴板'], ['files', '文件'],
    ['photos', '照片'], ['events', '通知'], ['audio', '声音']
  ];
  var TAB_DEFS_ANDROID = [
    ['screen', '投屏'], ['remote', '遥控'], ['audio', '声音'],
    ['camera', '摄像头'], ['files', '文件']
  ];

  function open() {
    if (session) { session.overlay.querySelector('.cast-stage').focus(); return; }
    hubMsgHandlers = [];
    hubBinHandlers = [];
    phoneMsgHandlers = [];
    phoneBinHandlers = [];
    cleanups = [];
    phoneWs = null;
    phoneJoinedFlag = false;
    phoneFatal = '';
    phoneWant = false;
    phonePeerKey = '';
    clearTimeout(phoneTimer);

    var overlay = document.createElement('div');
    overlay.className = 'expense-modal cast-modal';
    overlay.__hkClose = close;
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', '互联');
    overlay.innerHTML =
      '<div class="cast-stage" tabindex="-1">' +
      '<header class="cast-top">' +
      '<div class="cast-title"><span class="cast-dot" aria-hidden="true"></span><h2>互联</h2>' +
      '<p class="cast-status" role="status">正在检测本地服务…</p></div>' +
      '<button type="button" class="expense-close cast-close" aria-label="关闭互联">×</button>' +
      '</header>' +
      '<div class="cast-tabs" role="tablist" aria-label="互联功能" hidden></div>' +
      '<div class="cast-body">' +
      '<div class="cast-pane cast-pane-screen">' +
      '<aside class="cast-side">' +
      '<section class="cast-card cast-pair-card">' +
      '<h3>连接手机</h3>' +
      '<p class="cast-hint">手机与电脑连同一 Wi-Fi，在安卓 App 的投屏面板输入下面的地址和配对码。</p>' +
      '<div class="cast-pair-info"><span class="cast-pair-label">配对码</span>' +
      '<strong class="cast-code">······</strong></div>' +
      '<div class="cast-pair-info"><span class="cast-pair-label">电脑地址</span>' +
      '<span class="cast-addr">检测中…</span></div>' +
      '</section>' +
      '<section class="cast-card cast-dial-card">' +
      '<h3>主动连接手机</h3>' +
      '<p class="cast-hint">也可以由电脑发起：填手机 App 互联面板上显示的地址与配对码，手机确认屏幕采集授权后自动连接。手机打开互联面板即进入待机，息屏 / 后台也可被连接。</p>' +
      '<div class="cast-form-row"><input type="text" class="cast-dial-addr" placeholder="手机地址，如 192.168.1.8:8766" inputmode="url" spellcheck="false"></div>' +
      '<div class="cast-form-row"><input type="text" class="cast-dial-code" placeholder="手机配对码（6 位数字）" maxlength="6" inputmode="numeric"></div>' +
      '<div class="cast-form-btns"><button type="button" class="btn btn-primary cast-dial-btn">连接手机</button></div>' +
      '</section>' +
      '<section class="cast-card">' +
      '<h3>设备</h3><div class="cast-devices"><p class="cast-hint">还没有设备连接。</p></div>' +
      '</section>' +
      '<section class="cast-card cast-actions-card">' +
      '<h3>操作</h3>' +
      '<div class="cast-actions">' +
      '<button type="button" class="btn btn-primary cast-watch-phone">看手机屏幕</button>' +
      '<button type="button" class="btn cast-watch-pc">把电脑投给手机</button>' +
      '<p class="cast-hint cast-control-hint">手机连接后即可互相投屏与操作，无需额外确认；电脑操作手机需手机启用无障碍服务。若开关置灰，先在「设置→应用→人生日历→右上角⋮」里「允许受限制的设置」。</p>' +
      '</div>' +
      '</section>' +
      '</aside>' +
      '<main class="cast-view">' +
      '<div class="cast-view-empty"><p>选择「看手机屏幕」或等待手机连接后开始观看。</p>' +
      '<p class="cast-hint">画面与操作都走局域网，不经过任何外部服务器。</p></div>' +
      '<div class="cast-viewer" hidden></div>' +
      '<div class="cast-view-bottom">' +
      '<div class="cast-view-bar" hidden>' +
      '<span class="cast-view-label"></span>' +
      '<label class="cast-control-toggle"><input type="checkbox" role="switch" class="cast-control-input" checked>' +
      '<span>操作手机</span></label>' +
      '<button type="button" class="btn cast-setup-control-btn" hidden>开启手机操控</button>' +
      '<button type="button" class="btn cast-key-btn">键盘</button>' +
      '<button type="button" class="btn cast-back-btn">返回</button>' +
      '<button type="button" class="btn cast-home-btn">主页</button>' +
      '<button type="button" class="btn cast-full-btn" aria-pressed="false">全屏</button>' +
      '<button type="button" class="btn cast-stop-view">停止观看</button>' +
      '</div>' +
      '<input type="text" class="cast-key-input" placeholder="输入文字发送到手机…" hidden>' +
      '</div>' +
      '</main>' +
      '</div>' +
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
    var setupBtn = overlay.querySelector('.cast-setup-control-btn');
    var keyInput = overlay.querySelector('.cast-key-input');
    var watchPhoneBtn = overlay.querySelector('.cast-watch-phone');
    var watchPcBtn = overlay.querySelector('.cast-watch-pc');
    var tabsEl = overlay.querySelector('.cast-tabs');
    var bodyEl = overlay.querySelector('.cast-body');
    var screenPane = overlay.querySelector('.cast-pane-screen');
    screenPane.setAttribute('role', 'tabpanel');
    screenPane.setAttribute('aria-label', '投屏');

    var viewer = null;
    var watching = null;        // 'phone' | null（电脑推送状态由 state.pcPush 承载）
    var watchPhoneId = '';
    var dialWaiting = false;     // 配对邀请已送达，等手机原生连接上线
    var dialWaitTimer = null;
    var viewerFinishDrag = null; // 观看画布手势收尾钩子：stopWatch/关面板时补发 drag-end
    var platform = 'browser';
    var activeTab = 'screen';
    var paneMap = { screen: screenPane };
    var activateHooks = { screen: [] };
    var tabButtons = {};

    session = { overlay: overlay };

    function setStatus(text) { statusEl.textContent = text; }
    // 手机无障碍就绪状态：true/false/null（旧版 App 不上报 controlReady）。
    var controlReadyState = null;
    function phoneControlReady() {
      var c = state && (state.clients || []).find(function (x) { return x.id === watchPhoneId; });
      if (!c || !c.caps || !('controlReady' in c.caps)) return null;
      return !!c.caps.controlReady;
    }
    function updateControlUI(announce) {
      var ready = watching === 'phone' ? phoneControlReady() : null;
      var changed = ready !== controlReadyState;
      controlReadyState = ready;
      setupBtn.hidden = !(watching === 'phone' && ready === false);
      if (!changed || !announce || watching !== 'phone') return;
      if (ready === false) {
        setStatus('手机未启用无障碍服务：当前只能观看。点「开启手机操控」，在手机上启用「人生日历」无障碍服务');
      } else if (ready === true) {
        setStatus('可以操作手机：在画面上点按 / 拖动 / 滚轮即可');
      }
    }
    setupBtn.addEventListener('click', function () {
      setStatus('正在向手机发送开启请求…');
      rpc('control-setup').then(function (res) {
        setStatus(res.ok
          ? '请在手机上启用「人生日历」无障碍服务（手机在后台时先点通知）；启用后即可操作'
          : (res.error || '发送开启请求失败'));
      });
    });
    // 手机回执：无障碍未启用，输入被拒（旧版 App 不发此消息，靠 caps 判定）。
    hubMsgHandlers.push(function (msg) {
      if (msg.t !== 'input-denied') return;
      if (watching !== 'phone' || (msg.id && watchPhoneId && msg.id !== watchPhoneId)) return;
      controlReadyState = false;
      setupBtn.hidden = false;
      setStatus('手机未启用无障碍服务：当前只能观看。点「开启手机操控」，在手机上启用「人生日历」无障碍服务');
    });
    // 页面 WS 重连后枢纽按新连接的 watching 路由帧（watching=None → 画面静默冻结）：
    // hello-ack 时若仍在观看则补发 watch 订阅（同安卓直连 joined 重订阅模式）。
    hubMsgHandlers.push(function (msg) {
      if (msg.t === 'hello-ack' && watching === 'phone') {
        sendHub({ t: 'watch', target: 'phone', id: watchPhoneId });
      }
    });
    // 电脑主动拨号手机的结果回执（cast_hub dial-phone → dial-result）。
    hubMsgHandlers.push(function (msg) {
      if (msg.t !== 'dial-result') return;
      var btn = overlay.querySelector('.cast-dial-btn');
      if (btn) { btn.disabled = false; btn.textContent = '连接手机'; }
      if (msg.ok) {
        setStatus('邀请已送达：请在手机上确认屏幕采集授权（手机在后台时点通知确认）');
        dialWaiting = true;
        clearTimeout(dialWaitTimer);
        dialWaitTimer = setTimeout(function () {
          if (!dialWaiting) return;
          dialWaiting = false;
          setStatus('手机尚未连回：请在手机上确认授权，或点亮手机后重试');
        }, 45000);
      } else {
        dialWaiting = false;
        clearTimeout(dialWaitTimer);
        setStatus(msg.error || '连接手机失败');
      }
    });
    // 看门狗启用条件：观看/收听时才有持续帧流，静默才异常；空闲连接不检测，避免误杀。
    hubLiveProbe = function () {
      if (watching === 'phone') return true;
      var audioPane = paneMap.audio;
      if (!audioPane) return false;
      var mic = audioPane.querySelector('.cast-mic-watch');
      return !!(mic && mic.checked);
    };

    /* RPC：phone-call → phone-result（按 req 路由），带超时与连接守卫。 */
    var rpcSeq = 0;
    var rpcPending = {};
    function rpc(method, args, timeoutMs) {
      return new Promise(function (resolve) {
        if (!uiWs || uiWs.readyState !== 1) {
          resolve({ ok: false, error: '本地服务未连接' });
          return;
        }
        rpcSeq += 1;
        var req = 'r' + Date.now().toString(36) + '-' + rpcSeq;
        var timer = setTimeout(function () {
          if (rpcPending[req]) {
            delete rpcPending[req];
            resolve({ ok: false, error: '手机响应超时' });
          }
        }, timeoutMs || 15000);
        rpcPending[req] = {
          done: function (msg) {
            clearTimeout(timer);
            resolve({ ok: !!msg.ok, data: msg.data, error: msg.error, req: req });
          }
        };
        sendHub({ t: 'phone-call', req: req, method: method, args: args || {} });
      });
    }
    hubMsgHandlers.push(function (msg) {
      if (msg.t === 'phone-result' && rpcPending[msg.req]) {
        var entry = rpcPending[msg.req];
        delete rpcPending[msg.req];
        entry.done(msg);
      }
    });

    function paneCtx() {
      return {
        platform: platform,
        overlay: overlay,
        setStatus: setStatus,
        sendHub: sendHub,
        phoneSend: phoneSend,
        ensurePhone: function () {
          phoneWant = true;
          return !!ensurePhoneWs();
        },
        rpc: rpc,
        hubMsg: function (fn) { hubMsgHandlers.push(fn); },
        hubBin: function (fn) { hubBinHandlers.push(fn); },
        phoneMsg: function (fn) { phoneMsgHandlers.push(fn); },
        phoneBin: function (fn) { phoneBinHandlers.push(fn); },
        onActivate: function (fn) { activateHooks[buildingTab].push(fn); },
        onCleanup: function (fn) { cleanups.push(fn); }
      };
    }
    // onActivate 需要知道注册者所属页签：build 时临时设置。
    var buildingTab = 'screen';

    function buildPane(id) {
      buildingTab = id;
      activateHooks[id] = activateHooks[id] || [];
      var ctx = paneCtx();
      var pane;
      if (id === 'clip') pane = buildClipPane(ctx);
      else if (id === 'files') pane = buildFilesPane(ctx);
      else if (id === 'photos') pane = buildPhotosPane(ctx);
      else if (id === 'events') pane = buildEventsPane(ctx);
      else if (id === 'audio') pane = buildAudioPane(ctx);
      else if (id === 'remote') pane = buildRemotePane(ctx);
      else if (id === 'camera') pane = buildCameraPane(ctx);
      buildingTab = 'screen';
      pane.hidden = true;
      pane.dataset.tab = id;
      bodyEl.appendChild(pane);
      paneMap[id] = pane;
      return pane;
    }

    function activateTab(id) {
      if (!paneMap[id]) return;
      activeTab = id;
      Object.keys(paneMap).forEach(function (key) {
        paneMap[key].hidden = key !== id;
      });
      Object.keys(tabButtons).forEach(function (key) {
        var on = key === id;
        tabButtons[key].classList.toggle('is-on', on);
        tabButtons[key].setAttribute('aria-selected', on ? 'true' : 'false');
        tabButtons[key].tabIndex = on ? 0 : -1;
      });
      if (tabButtons[id] && tabButtons[id].scrollIntoView) {
        tabButtons[id].scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
      if (connStatusEl) connStatusEl.hidden = id === 'screen';
      (activateHooks[id] || []).forEach(function (fn) { fn(); });
    }

    function setupTabs(defs) {
      tabsEl.hidden = false;
      tabsEl.innerHTML = '';
      defs.forEach(function (def) {
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'lang-tab cast-tab';
        btn.setAttribute('role', 'tab');
        btn.setAttribute('aria-selected', 'false');
        btn.tabIndex = -1;
        btn.textContent = def[1];
        btn.addEventListener('click', function () { activateTab(def[0]); });
        btn.addEventListener('keydown', function (event) {
          var dir = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
          if (!dir) return;
          event.preventDefault();
          var index = defs.findIndex(function (d) { return d[0] === def[0]; });
          var next = defs[(index + dir + defs.length) % defs.length];
          activateTab(next[0]);
          tabButtons[next[0]].focus();
        });
        tabsEl.appendChild(btn);
        tabButtons[def[0]] = btn;
        if (def[0] !== 'screen') buildPane(def[0]);
      });
      activateTab('screen');
    }

    function renderState(msg) {
      state = msg;
      var pushOn = !!msg.watchingPc;
      watchPcBtn.textContent = pushOn ? '停止投给手机' : '把电脑投给手机';
      watchPcBtn.classList.toggle('btn-primary', pushOn);
      var phones = (msg.clients || []).filter(function (c) { return c.role === 'phone'; });
      if (dialWaiting && phones.some(function (c) { return c.native; })) {
        dialWaiting = false;
        clearTimeout(dialWaitTimer);
        setStatus('手机已连接：可「看手机屏幕」或「把电脑投给手机」');
      }
      var html = '';
      if (msg.clients && msg.clients.length) {
        msg.clients.forEach(function (c) {
          if (c.role === 'ui') return;
          var liveLabel = c.streaming ? (c.source === 'camera' ? '摄像头' : '投屏中') : '已连接';
          html += '<div class="cast-device' + (c.streaming ? ' is-live' : '') + '">' +
            '<span class="cast-device-dot" aria-hidden="true"></span>' +
            '<span class="cast-device-name">' + esc(c.name) + '</span>' +
            '<span class="cast-device-state">' + liveLabel + '</span>' +
            '<button type="button" class="btn cast-device-watch" data-id="' + esc(c.id) + '">观看</button>' +
            '</div>';
        });
      }
      if (!html) html = '<p class="cast-hint">还没有设备连接。</p>';
      devicesEl.innerHTML = html;
      devicesEl.querySelectorAll('.cast-device-watch').forEach(function (btn) {
        btn.addEventListener('click', function () { startWatchPhone(btn.dataset.id); });
      });
      // 观看中的手机掉线/停止投屏：真正退回空态（清画布与工具条），不留冻结画面。
      if (watching === 'phone' && watchPhoneId) {
        var still = phones.some(function (c) { return c.id === watchPhoneId; });
        var alive = phones.some(function (c) { return c.id === watchPhoneId && c.streaming; });
        if (!still) { stopWatch(); setStatus('手机已断开，已停止观看'); }
        else if (!alive) { stopWatch(); setStatus('手机已停止投屏'); }
      }
      updateControlUI(true);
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
      viewLabel.textContent = '手机画面';
      wireViewerControl();
      sendHub({ t: 'watch', target: 'phone', id: watchPhoneId });
      setStatus('正在观看手机画面');
      updateControlUI(true);
    }

    function stopWatch() {
      setFull(false);
      // 拖动中停止观看：先补发 drag-end，避免手机端指针悬挂按住。
      if (viewerFinishDrag) viewerFinishDrag();
      watching = null;
      watchPhoneId = '';
      viewer = null;
      viewEl.innerHTML = '';
      viewEl.hidden = true;
      barEl.hidden = true;
      keyInput.hidden = true;
      emptyEl.hidden = false;
      controlReadyState = null;
      setupBtn.hidden = true;
      sendHub({ t: 'watch', target: null });
      setStatus('已停止观看');
    }

    /* 观看画布上的指针 → 手机输入：按下即按住（drag-start 保持指针按下），
       移动续接 drag-move，抬起 drag-end；不动的短按 = 点按，按住不动系统自然触发长按。 */
    function wireViewerControl() {
      var canvas = viewer.canvas;
      var downPos = null, lastSent = null, lastSendAt = 0, moveTimer = null;
      var downId = null;           // 只跟踪第一指：多余手指忽略，防单槽手势双指产生多余 drag-start

      function sendInput(payload) {
        if (!controlInput.checked || watching !== 'phone') return;
        payload.t = 'input';
        payload.target = 'phone';
        payload.id = watchPhoneId;
        sendHub(payload);
      }

      canvas.addEventListener('pointerdown', function (event) {
        if (watching !== 'phone' || event.button > 0) return;
        if (downPos) return;   // 已有一指按住：忽略多余手指
        canvas.setPointerCapture(event.pointerId);
        downId = event.pointerId;
        var pos = viewer.norm(event.clientX, event.clientY);
        if (!pos) return;
        downPos = pos; lastSent = pos; lastSendAt = Date.now();
        sendInput({ kind: 'drag-start', x: pos.x, y: pos.y });
      });
      canvas.addEventListener('pointermove', function (event) {
        if (watching !== 'phone' || !downPos || event.pointerId !== downId) return;
        var pos = viewer.norm(event.clientX, event.clientY);
        if (!pos) return;
        lastSent = pos;
        // ~60Hz 节流 + 尾点补发：节流窗口内只留最新点，窗口结束补发，拖动不丢尾。
        var now = Date.now();
        var wait = 16 - (now - lastSendAt);
        if (wait <= 0) {
          lastSendAt = now;
          sendInput({ kind: 'drag-move', x: pos.x, y: pos.y });
        } else if (!moveTimer) {
          moveTimer = setTimeout(function () {
            moveTimer = null;
            if (!downPos || !lastSent) return;
            lastSendAt = Date.now();
            sendInput({ kind: 'drag-move', x: lastSent.x, y: lastSent.y });
          }, wait);
        }
      });
      function finish(event) {
        if (moveTimer) { clearTimeout(moveTimer); moveTimer = null; }
        if (!downPos || (event && event.pointerId !== downId)) return;
        var pos = (event && viewer.norm(event.clientX, event.clientY)) || lastSent;
        if (watching === 'phone' && pos) {
          sendInput({ kind: 'drag-end', x: pos.x, y: pos.y });
        }
        downPos = null; lastSent = null; downId = null;
      }
      // stopWatch/关面板时若指针仍按住：补发 drag-end 再清空，避免手机端悬挂按住。
      viewerFinishDrag = function () { if (downPos) finish(null); };
      cleanups.push(viewerFinishDrag);
      canvas.addEventListener('pointerup', finish);
      canvas.addEventListener('pointercancel', finish);
      // 滚轮 → 手机滚动：首个 notch 立即发，其余在 140ms 窗口内合并增量一次滚完。
      // 连续滚轮各发一条手势会互相取消（dispatchGesture 新取消旧），合并后才跟手。
      var wheelAcc = 0, wheelTimer = null, wheelPos = null, wheelLastAt = 0;
      function flushWheel() {
        var dy = Math.max(-0.45, Math.min(0.45, wheelAcc * 0.0016));
        wheelAcc = 0;
        if (!dy || !wheelPos || watching !== 'phone') return;
        sendInput({ kind: 'swipe', x: wheelPos.x, y: wheelPos.y, x2: wheelPos.x,
                    y2: Math.min(1, Math.max(0, wheelPos.y - dy)), duration: 120 });
      }
      canvas.addEventListener('wheel', function (event) {
        if (watching !== 'phone') return;
        event.preventDefault();
        var pos = viewer.norm(event.clientX, event.clientY);
        if (!pos) return;
        wheelPos = pos;
        wheelAcc += event.deltaY;
        var now = Date.now();
        if (!wheelTimer && now - wheelLastAt >= 140) {
          wheelLastAt = now;
          flushWheel();
        } else if (!wheelTimer) {
          wheelTimer = setTimeout(function () {
            wheelTimer = null;
            wheelLastAt = Date.now();
            flushWheel();
          }, 140 - (now - wheelLastAt));
        }
      }, { passive: false });
    }

    overlay.querySelector('.cast-back-btn').addEventListener('click', function () {
      sendHub({ t: 'input', target: 'phone', id: watchPhoneId, kind: 'back' });
    });
    overlay.querySelector('.cast-home-btn').addEventListener('click', function () {
      sendHub({ t: 'input', target: 'phone', id: watchPhoneId, kind: 'home' });
    });
    overlay.querySelector('.cast-stop-view').addEventListener('click', stopWatch);
    /* 预览全屏：CSS 覆盖层实现（安卓 WebView 未实现 onShowCustomView，
       元素 requestFullscreen 会静默失败），三端一致，Esc 先退全屏再关面板。
       全屏时画面占满整个视口（零内边距），工具条悬浮：有操作即显示，闲置自动淡出。 */
    var viewMain = overlay.querySelector('.cast-view');
    var fullBtn = overlay.querySelector('.cast-full-btn');
    var barHideTimer = null;
    function pokeBar() {
      if (!viewMain.classList.contains('is-full')) return;
      viewMain.classList.remove('bar-hidden');
      clearTimeout(barHideTimer);
      barHideTimer = setTimeout(function () {
        // 正在输入文字时不隐藏，避免输入框凭空消失。
        if (document.activeElement === keyInput && !keyInput.hidden) { pokeBar(); return; }
        viewMain.classList.add('bar-hidden');
      }, 2600);
    }
    function setFull(on) {
      viewMain.classList.toggle('is-full', on);
      fullBtn.textContent = on ? '退出全屏' : '全屏';
      fullBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
      clearTimeout(barHideTimer);
      viewMain.classList.remove('bar-hidden');
      if (on) pokeBar();
    }
    viewMain.addEventListener('pointermove', pokeBar);
    viewMain.addEventListener('pointerdown', pokeBar);
    viewMain.addEventListener('focusin', pokeBar);
    viewMain.addEventListener('keydown', pokeBar);
    fullBtn.addEventListener('click', function () {
      setFull(!viewMain.classList.contains('is-full'));
    });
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

    watchPhoneBtn.addEventListener('click', function () {
      var phones = state && state.clients ? state.clients.filter(function (c) { return c.role === 'phone'; }) : [];
      if (!phones.length) { setStatus('还没有手机连接：在手机 App 输入配对码，或用「主动连接手机」'); return; }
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
      var phones = (state.clients || []).filter(function (c) { return c.role === 'phone'; });
      if (!phones.length) { setStatus('还没有手机连接：在手机 App 输入配对码，或用「主动连接手机」'); return; }
      var on = !state.watchingPc;
      var accentHex = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#e26a8d';
      sendHub({ t: 'watching-pc', on: on,
                accent: parseInt(accentHex.replace('#', ''), 16) || 0xE26A8D });
      setStatus(on ? '正在把电脑屏幕投给手机（手机上自动打开观看浮层）' : '已停止投给手机');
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
        '<p class="cast-hint">「电脑操作手机」需要在系统设置里启用人生日历的无障碍服务；投屏本身不需要。若开关置灰（Android 13+ 侧载安装常见），先到「设置→应用→人生日历→右上角⋮」点「允许受限制的设置」再回来启用。</p>' +
        '<div class="cast-form-btns">' +
        '<button type="button" class="btn cast-perms-btn">授予照片/短信/电话权限</button>' +
        '<button type="button" class="btn cast-notify-access-btn">启用通知同步</button>' +
        '</div>' +
        '<p class="cast-hint">通知同步需在系统设置里为人生日历开启「通知使用权」；照片/短信/来电同步与短信回复需对应运行时权限，按需授予即可。</p>';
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
        setStatus('请在系统设置中启用「人生日历」无障碍服务后返回；若开关置灰，先在应用信息页右上角⋮「允许受限制的设置」');
      });
      card.querySelector('.cast-perms-btn').addEventListener('click', async function () {
        var res = await bridgeCall('cast_request_perms',
          { perms: ['photos', 'sms', 'call', 'sendSms', 'storage'] });
        if (res && res.ok && res.granted) {
          var denied = Object.keys(res.granted).filter(function (k) { return !res.granted[k]; });
          setStatus(denied.length ? '未授予：' + denied.join('、') + '（对应功能不可用）' : '权限已全部授予');
        } else {
          setStatus((res && res.error) || '权限申请失败');
        }
      });
      card.querySelector('.cast-notify-access-btn').addEventListener('click', async function () {
        await bridgeCall('cast_open_notify_access', {});
        setStatus('请在系统设置中为「人生日历」开启通知使用权后返回');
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
      // 先跑各页签清理（停采集/播放/定时器），再关连接。
      cleanups.forEach(function (fn) { try { fn(); } catch (err) { /* ignore */ } });
      cleanups = [];
      hubLiveProbe = null;
      hubMsgHandlers = [];
      hubBinHandlers = [];
      phoneMsgHandlers = [];
      phoneBinHandlers = [];
      Object.keys(rpcPending).forEach(function (req) {
        rpcPending[req].done({ ok: false, error: '面板已关闭' });
        delete rpcPending[req];
      });
      // 面板关闭时若仍在「投给手机」，显式撤销：否则电脑持续采屏、手机浮层留在屏上。
      if (state && state.watchingPc) {
        try { sendHub({ t: 'watching-pc', on: false }); } catch (err) { /* ignore */ }
      }
      clearTimeout(reconnectTimer);
      clearTimeout(phoneTimer);
      clearTimeout(barHideTimer);
      if (uiWs) { try { uiWs.close(); } catch (err) { /* ignore */ } uiWs = null; }
      phoneWant = false;
      if (phoneWs) { try { phoneWs.close(); } catch (err) { /* ignore */ } phoneWs = null; }
      connStatusEl = null;
      overlay.remove();
      document.body.classList.remove('modal-open');
      session = null;
      state = null;
      var entry = document.querySelector('[data-cast-open]');
      if (entry) entry.focus();
    }

    // × 与 Esc / 返回同层级：照片预览 → 退出全屏 → 关面板。
    overlay.querySelector('.cast-close').addEventListener('click', function () {
      var lb = overlay.querySelector('.cast-lightbox');
      if (lb) { lb.querySelector('.cast-lightbox-close').click(); return; }
      if (viewMain.classList.contains('is-full')) { setFull(false); return; }
      close();
    });
    overlay.addEventListener('keydown', function (event) {
      if (event.key !== 'Escape' || document.activeElement === keyInput) return;
      // 照片预览在最上层：先收预览，再退全屏，最后才关面板（与返回手势一致）。
      var lb = overlay.querySelector('.cast-lightbox');
      if (lb) { lb.querySelector('.cast-lightbox-close').click(); return; }
      if (viewMain.classList.contains('is-full')) { setFull(false); return; }
      close();
    });
    window.addEventListener('hashchange', close);
    session.close = close;

    stage.focus();

    /* 初始化：探测环境。 */
    (async function init() {
      var info = await fetchInfo();
      if (!session || session.overlay !== overlay) return; // 探测期间面板已被关闭
      if (info && info.platform === 'android') {
        platform = 'android';
        // 互联对称化：展示本机配对码与地址，电脑可凭它们主动连入。
        codeEl.textContent = info.key || '—';
        addrEl.textContent = (info.lan && info.lan[0]) || '无局域网地址';
        var pairCard = overlay.querySelector('.cast-pair-card');
        pairCard.querySelector('h3').textContent = '本机配对信息';
        pairCard.querySelector('.cast-hint').textContent =
          '电脑在互联面板填上面的地址与配对码即可主动连接本机；打开本面板即进入待机（通知栏「互联待机中」），息屏或切后台也能被电脑连接。也可以在下方主动连接电脑。';
        var pairLabels = pairCard.querySelectorAll('.cast-pair-label');
        if (pairLabels[0]) pairLabels[0].textContent = '本机配对码';
        if (pairLabels[1]) pairLabels[1].textContent = '本机地址';
        overlay.querySelector('.cast-dial-card').hidden = true;
        overlay.querySelector('.cast-actions-card').hidden = true;
        overlay.querySelector('.cast-devices').closest('.cast-card').hidden = true;
        overlay.querySelector('.cast-view').hidden = true;
        overlay.querySelector('.cast-body').classList.add('is-android');
        showAndroidForm();
        // 互联待机：保活 8766 配对接收，息屏/后台也能被电脑拨号（用户可从通知停止）。
        bridgeCall('cast_standby', { on: true });
        // 直连通道状态行：非投屏页签可见。
        connStatusEl = document.createElement('p');
        connStatusEl.className = 'cast-hint cast-conn-status';
        connStatusEl.setAttribute('role', 'status');
        connStatusEl.textContent = '未连接电脑：到「投屏」页签填写地址与配对码后，其他页签会自动连接。';
        connStatusEl.hidden = true;
        tabsEl.after(connStatusEl);
        setupTabs(TAB_DEFS_ANDROID);
        setStatus(info.controlReady ? '无障碍服务已启用，电脑可操作本机' : '投屏可用；启用无障碍服务后电脑可操作本机');
        return;
      }
      if (!info || !info.cast) {
        setStatus('本地服务未运行：互联需要 serve.py 或桌面版在后台运行');
        codeEl.textContent = '—';
        addrEl.textContent = '—';
        watchPhoneBtn.disabled = true;
        return;
      }
      platform = 'pc';
      renderState(info);
      connectHub(renderState, onFrame, setStatus);
      setupTabs(TAB_DEFS_PC);
      // 电脑主动拨号手机：表单绑定 + 回填上次成功填写的手机地址/配对码。
      var dialBtn = overlay.querySelector('.cast-dial-btn');
      var dialAddr = overlay.querySelector('.cast-dial-addr');
      var dialCode = overlay.querySelector('.cast-dial-code');
      try {
        var savedPhone = JSON.parse(localStorage.getItem(PHONE_PEER_KEY) || 'null');
        if (savedPhone) {
          dialAddr.value = savedPhone.address || '';
          dialCode.value = savedPhone.code || '';
        }
      } catch (err) { /* 隐私模式 */ }
      var dialTimer = null;
      hubMsgHandlers.push(function (msg) {
        if (msg.t === 'dial-result') clearTimeout(dialTimer);
      });
      dialBtn.addEventListener('click', function () {
        var addr = dialAddr.value.trim();
        var code = dialCode.value.trim();
        if (!/^[0-9.]+:\d{2,5}$/.test(addr)) { setStatus('手机地址格式应为 IP:端口，如 192.168.1.8:8766'); return; }
        if (!/^\d{6}$/.test(code)) { setStatus('手机配对码是手机 App 互联面板上的 6 位数字'); return; }
        try { localStorage.setItem(PHONE_PEER_KEY, JSON.stringify({ address: addr, code: code })); } catch (err) { /* ignore */ }
        dialBtn.disabled = true;
        dialBtn.textContent = '连接中…';
        setStatus('正在连接手机…');
        // 回连地址交给枢纽按通往手机的路由探测（多网卡机器 lan[0] 可能是虚拟网卡）。
        sendHub({ t: 'dial-phone', address: addr, code: code });
        clearTimeout(dialTimer);
        dialTimer = setTimeout(function () {
          if (!dialBtn.disabled) return;
          dialBtn.disabled = false;
          dialBtn.textContent = '连接手机';
          setStatus('手机未应答：请确认手机 App 已打开且与电脑同一 Wi-Fi');
        }, 15000);
      });
      cleanups.push(function () { clearTimeout(dialTimer); });
      cleanups.push(function () { dialWaiting = false; clearTimeout(dialWaitTimer); });
      if (!info.capture) {
        watchPcBtn.disabled = true;
        watchPcBtn.title = '缺少屏幕采集组件（Pillow）';
      }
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
    if (event === 'invite' && data.address && data.code) {
      // 电脑主动邀请：记住对端信息并刷新已打开的表单，其他页签免手填。
      rememberPeer(data.address, data.code);
      var form = session.overlay.querySelector('.cast-android-form');
      if (form) {
        form.querySelector('.cast-addr-input').value = data.address;
        form.querySelector('.cast-code-input').value = data.code;
      }
    }
  };

  /* ---------------- 遥控偏好（遥控页签与全站设置页共用） ---------------- */

  function remoteSens() {
    var v = 1.5;
    try { v = Math.min(3, Math.max(0.5, parseFloat(localStorage.getItem(REMOTE_SENS_KEY)) || 1.5)); }
    catch (err) { /* 隐私模式 */ }
    return v;
  }

  function loadCustomButtons() {
    try { return JSON.parse(localStorage.getItem(REMOTE_BTNS_KEY) || '[]') || []; }
    catch (err) { return []; }
  }
  function saveCustomButtons(list) {
    try { localStorage.setItem(REMOTE_BTNS_KEY, JSON.stringify(list.slice(0, 24))); }
    catch (err) { /* 隐私模式 */ }
    window.dispatchEvent(new Event('life:cast-buttons-change'));
  }

  /* ---------------- 设置（渲染进全站设置页「互联」栏目） ---------------- */

  function renderSettingsPanel(container) {
    var sens = remoteSens();
    container.innerHTML =
      '<section class="settings-section">' +
      '<h3>遥控</h3>' +
      '<div class="np-set-row"><span><b>鼠标灵敏度</b><small>触摸板 / 方向键微调的位移倍率</small></span>' +
      '<span class="np-set-font"><input type="range" class="cast-set-sens" min="0.5" max="3" step="0.1" value="' + sens + '" aria-label="鼠标灵敏度">' +
      '<output class="cast-set-sens-val">' + sens.toFixed(1) + '×</output></span></div>' +
      '</section>' +
      '<section class="settings-section">' +
      '<h3>自定义按钮</h3>' +
      '<div class="cast-custom-list cast-set-list"></div>' +
      '<div class="cast-form-btns"><button type="button" class="btn cast-custom-add">添加按钮</button></div>' +
      '<div class="cast-custom-form" hidden>' +
      '<div class="cast-form-row"><input type="text" class="cast-custom-name" placeholder="按钮名称" maxlength="12"></div>' +
      '<div class="cast-form-row"><select class="cast-custom-mode" aria-label="按钮类型">' +
      '<option value="combo">组合键（在下方录制框按键）</option>' +
      '<option value="text">发送文本</option></select></div>' +
      '<div class="cast-form-row cast-custom-rec-row"><input type="text" class="cast-custom-rec" readonly ' +
      'placeholder="点这里聚焦后按下组合键，如 Ctrl+Shift+S" aria-label="组合键录制"></div>' +
      '<div class="cast-form-row cast-custom-text-row" hidden><input type="text" class="cast-custom-text" placeholder="要发送的文本"></div>' +
      '<div class="cast-form-btns">' +
      '<button type="button" class="btn cast-custom-rec-clear">清空录制</button>' +
      '<button type="button" class="btn btn-primary cast-custom-save">保存</button>' +
      '<button type="button" class="btn cast-custom-cancel">取消</button>' +
      '</div></div>' +
      '<p class="settings-status" data-cast-set-status role="status" aria-live="polite"></p>' +
      '<p class="settings-hint">按钮出现在互联「遥控」页签，按下即向电脑发送组合键或文本。存本机，最多 24 个。</p>' +
      '</section>';

    var status = container.querySelector('[data-cast-set-status]');
    var sensInput = container.querySelector('.cast-set-sens');
    var sensVal = container.querySelector('.cast-set-sens-val');
    sensInput.addEventListener('input', function () {
      var v = parseFloat(sensInput.value) || 1.5;
      sensVal.textContent = v.toFixed(1) + '×';
      try { localStorage.setItem(REMOTE_SENS_KEY, String(v)); } catch (err) { /* ignore */ }
    });

    var customList = container.querySelector('.cast-set-list');
    var form = container.querySelector('.cast-custom-form');
    var nameInput = container.querySelector('.cast-custom-name');
    var modeSelect = container.querySelector('.cast-custom-mode');
    var recInput = container.querySelector('.cast-custom-rec');
    var textRow = container.querySelector('.cast-custom-text-row');
    var recRow = container.querySelector('.cast-custom-rec-row');
    var customTextInput = container.querySelector('.cast-custom-text');
    var recorded = [];

    function renderList() {
      customList.innerHTML = '';
      var list = loadCustomButtons();
      if (!list.length) {
        customList.innerHTML = '<p class="cast-hint">还没有自定义按钮。</p>';
        return;
      }
      list.forEach(function (item, index) {
        var row = document.createElement('div');
        row.className = 'cast-custom-row';
        var label = document.createElement('span');
        label.className = 'cast-set-label';
        label.textContent = item.label;
        label.title = item.vks ? item.vks.map(vkName).join('+') : (item.text || '');
        var del = document.createElement('button');
        del.type = 'button';
        del.className = 'btn cast-custom-del';
        del.textContent = '×';
        del.setAttribute('aria-label', '删除按钮 ' + item.label);
        del.addEventListener('click', function () {
          var next = loadCustomButtons();
          next.splice(index, 1);
          saveCustomButtons(next);
          renderList();
        });
        row.appendChild(label);
        row.appendChild(del);
        customList.appendChild(row);
      });
    }
    renderList();

    container.querySelector('.cast-custom-add').addEventListener('click', function () {
      form.hidden = !form.hidden;
      if (!form.hidden) nameInput.focus();
    });
    modeSelect.addEventListener('change', function () {
      var isCombo = modeSelect.value === 'combo';
      recRow.hidden = !isCombo;
      textRow.hidden = isCombo;
      container.querySelector('.cast-custom-rec-clear').hidden = !isCombo;
    });
    recInput.addEventListener('keydown', function (event) {
      // Esc 不拦截（关设置页）；其余按键录进组合键。Alt+Tab 可录，裸 Tab 放行做焦点导航。
      if (event.key === 'Escape') return;
      if (event.key === 'Tab' && !event.altKey && !event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      // keyCode 与 Windows VK 对字母/数字/功能键一致；修饰键单独收集。
      var vk = event.keyCode || 0;
      if (!vk) return;
      var mods = [];
      if (event.ctrlKey && vk !== 0x11) mods.push(0x11);
      if (event.altKey && vk !== 0x12) mods.push(0x12);
      if (event.shiftKey && vk !== 0x10) mods.push(0x10);
      if (event.metaKey && vk !== 0x5B) mods.push(0x5B);
      if (vk === 0x10 || vk === 0x11 || vk === 0x12 || vk === 0x5B) return; // 只按修饰键不算完成
      recorded = mods.concat([vk]);
      recInput.value = recorded.map(vkName).join(' + ');
    });
    container.querySelector('.cast-custom-rec-clear').addEventListener('click', function () {
      recorded = [];
      recInput.value = '';
    });
    container.querySelector('.cast-custom-cancel').addEventListener('click', function () {
      form.hidden = true;
    });
    container.querySelector('.cast-custom-save').addEventListener('click', function () {
      var label = nameInput.value.trim();
      if (!label) { status.textContent = '请填写按钮名称'; return; }
      var item = { label: label };
      if (modeSelect.value === 'combo') {
        if (!recorded.length) { status.textContent = '请先在录制框按下组合键'; return; }
        item.vks = recorded.slice();
      } else {
        var text = customTextInput.value;
        if (!text) { status.textContent = '请填写要发送的文本'; return; }
        item.text = text;
      }
      var list = loadCustomButtons();
      list.push(item);
      saveCustomButtons(list);
      renderList();
      status.textContent = '';
      nameInput.value = '';
      customTextInput.value = '';
      recorded = [];
      recInput.value = '';
      form.hidden = true;
    });
    return null;
  }

  root.Cast = { open: open, isOpen: function () { return !!session; }, renderSettingsPanel: renderSettingsPanel };
})();