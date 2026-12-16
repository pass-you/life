/* music-hash.js —— 内容哈希（SHA-256）后台化
 *
 * 借鉴 Velopack 的做法：包体校验哈希全部在原生二进制里跑，UI 进程只收结果。
 * 这里同样把纯 JS SHA-256 的压缩循环放进 Web Worker，主线程只发字节、收摘要，
 * 导入几十 MB 的 FLAC / WAV 不再把页面卡住；crypto.subtle 可用时由浏览器原生算。
 * Worker 建不起来（严格 CSP / 旧 WebView / Node 测试）自动回退主线程分块实现，
 * 每 256KB 让出一次主线程。三条路径共用同一份压缩内核，结果完全一致。
 *
 * 用法：
 *   MusicHash.hex(bytes) → Promise<string>（64 位小写 hex，整份字节一次算）。
 *   MusicHash.createStream() → {update(bytes), digest()}：增量流式哈希，
 *     大文件按块喂入（块可零拷贝转移给 Worker），峰值内存 = 一块。
 * configure({yieldMain})：主线程回退实现每段之间的让出函数（可选）。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.MusicHash = api;
})(typeof window !== 'undefined' ? window : null, function () {
  'use strict';

  /* SHA-256 压缩内核：对 view 的 [start,end) 区间按 64 字节块续算链接向量 H。
   * Worker 源码与主线程回退共用这一份函数文本，两条路径不会实现漂移。 */
  function sha256Blocks(view, start, end, H) {
    const K = [
      0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
      0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
      0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
      0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
      0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
      0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
      0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
      0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
    ];
    const w = new Uint32Array(64);
    for (let off = start; off < end; off += 64) {
      for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(off + i * 4, false);
      for (let i = 16; i < 64; i += 1) {
        const a = w[i - 15]; const b = w[i - 2];
        const s0 = ((a >>> 7) | (a << 25)) ^ ((a >>> 18) | (a << 14)) ^ (a >>> 3);
        const s1 = ((b >>> 17) | (b << 15)) ^ ((b >>> 19) | (b << 13)) ^ (b >>> 10);
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
      }
      let a = H[0]; let b = H[1]; let c = H[2]; let d = H[3];
      let e = H[4]; let f = H[5]; let g = H[6]; let h = H[7];
      for (let i = 0; i < 64; i += 1) {
        const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
        const ch = (e & f) ^ (~e & g);
        const t1 = (h + S1 + ch + K[i] + w[i]) >>> 0;
        const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
        const maj = (a & b) ^ (a & c) ^ (b & c);
        const t2 = (S0 + maj) >>> 0;
        h = g; g = f; f = e; e = (d + t1) >>> 0;
        d = c; c = b; b = a; a = (t1 + t2) >>> 0;
      }
      H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0; H[2] = (H[2] + c) >>> 0; H[3] = (H[3] + d) >>> 0;
      H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0; H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + h) >>> 0;
    }
  }

  function initState() {
    return [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  }

  function toHex(H) {
    return H.map(function (n) { return n.toString(16).padStart(8, '0'); }).join('');
  }

  /* 增量状态：H 链接向量 + 不足 64 字节的尾巴 + 已喂入总长。 */
  function newStreamState() {
    return { H: initState(), tail: new Uint8Array(0), len: 0 };
  }

  /* 喂入一块字节：拼上上次尾巴，整 64 字节块立即压缩，余量留作新尾巴。 */
  function feedStream(state, bytes) {
    let data = bytes;
    if (state.tail.length) {
      data = new Uint8Array(state.tail.length + bytes.length);
      data.set(state.tail);
      data.set(bytes, state.tail.length);
    }
    const full = data.length - (data.length % 64);
    if (full) sha256Blocks(new DataView(data.buffer, data.byteOffset, full), 0, full, state.H);
    state.len += bytes.length;
    state.tail = data.slice(full);
  }

  /* 收尾：对尾巴按 SHA-256 规则补齐（0x80 + 零 + 64 位大端比特长度）再压缩。 */
  function finishStream(state) {
    const tail = state.tail;
    const padded = new Uint8Array(((tail.length + 8) >> 6 << 6) + 64);
    padded.set(tail);
    padded[tail.length] = 0x80;
    const view = new DataView(padded.buffer);
    view.setUint32(padded.length - 4, state.len << 3, false);
    view.setUint32(padded.length - 8, Math.floor(state.len / 536870912), false);
    sha256Blocks(view, 0, padded.length, state.H);
    return toHex(state.H);
  }

  function padBytes(bytes) {
    const len = bytes.length;
    const padded = new Uint8Array(((len + 8) >> 6 << 6) + 64);
    padded.set(bytes);
    padded[len] = 0x80;
    const view = new DataView(padded.buffer);
    view.setUint32(padded.length - 4, len << 3, false);
    view.setUint32(padded.length - 8, Math.floor(len / 536870912), false);
    return padded;
  }

  /* ---------------- Web Worker（首选，主线程零阻塞） ----------------
   * 协议：{id, op:'hash'|'update'|'final', buffer}。
   * hash 一次算完；update/final 是流式会话，Worker 按 id 保存中间状态，
   * 每块处理完回 ack（调用方逐块 await，传输中的字节峰值 = 一块）。 */

  let worker = null;
  let workerBroken = false;
  let jobId = 0;
  const pending = new Map(); // id -> {resolve, reject, ack}

  function workerSource() {
    return '"use strict";\n' +
      [sha256Blocks, initState, toHex, newStreamState, feedStream, finishStream, padBytes]
        .map(function (fn) { return fn.toString(); }).join('\n') + '\n' +
      'var streams = {};\n' +
      'self.onmessage = function (event) {\n' +
      '  var msg = event.data || {};\n' +
      '  try {\n' +
      '    if (msg.op === "hash") {\n' +
      '      var padded = padBytes(new Uint8Array(msg.buffer));\n' +
      '      var H = initState();\n' +
      '      sha256Blocks(new DataView(padded.buffer), 0, padded.length, H);\n' +
      '      self.postMessage({ id: msg.id, hex: toHex(H) });\n' +
      '      return;\n' +
      '    }\n' +
      '    if (msg.op === "update") {\n' +
      '      var st = streams[msg.id] || (streams[msg.id] = newStreamState());\n' +
      '      feedStream(st, new Uint8Array(msg.buffer));\n' +
      '      self.postMessage({ id: msg.id, ack: true });\n' +
      '      return;\n' +
      '    }\n' +
      '    if (msg.op === "final") {\n' +
      '      var s = streams[msg.id] || newStreamState();\n' +
      '      delete streams[msg.id];\n' +
      '      self.postMessage({ id: msg.id, hex: finishStream(s) });\n' +
      '      return;\n' +
      '    }\n' +
      '    throw new Error("未知哈希指令");\n' +
      '  } catch (err) {\n' +
      '    delete streams[msg.id];\n' +
      '    self.postMessage({ id: msg.id, error: String(err && err.message || err) });\n' +
      '  }\n' +
      '};\n';
  }

  let workerBlobUrl = '';
  function failAllWorkerJobs() {
    pending.forEach(function (job) { job.reject(new Error('哈希 Worker 中断')); });
    pending.clear();
    if (worker) { try { worker.terminate(); } catch (err) { /* 已停 */ } }
    worker = null;
    if (workerBlobUrl) { URL.revokeObjectURL(workerBlobUrl); workerBlobUrl = ''; }
    workerBroken = true;
  }

  function ensureWorker() {
    if (worker || workerBroken) return worker;
    if (typeof Worker !== 'function' || typeof Blob !== 'function' ||
        typeof URL === 'undefined' || !URL.createObjectURL) {
      workerBroken = true;
      return null;
    }
    try {
      const blob = new Blob([workerSource()], { type: 'text/javascript' });
      const url = URL.createObjectURL(blob);
      worker = new Worker(url);
      // blob URL 留到 Worker 终止再释放：部分运行时（Bun / 旧 WebView）是异步
      // 取源码，构造后立刻 revoke 会让 Worker 报「Blob URL is missing」。
      workerBlobUrl = url;
      worker.onmessage = function (event) {
        const data = event.data || {};
        const job = pending.get(data.id);
        if (!job) return;
        if (data.ack) { if (job.ack) job.ack(); return; }
        pending.delete(data.id);
        if (data.error) job.reject(new Error(data.error));
        else job.resolve(data.hex);
      };
      worker.onerror = function () { failAllWorkerJobs(); };
    } catch (err) {
      workerBroken = true;
      worker = null;
    }
    return worker;
  }

  function bufferOf(bytes) {
    if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) return bytes.buffer;
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  }

  function postToWorker(w, msg, buffer, transfer) {
    msg.buffer = buffer;
    if (transfer) w.postMessage(msg, [buffer]); // 零拷贝转移：主线程立即释放大缓冲
    else w.postMessage(msg); // 结构化克隆拷贝，调用方的 bytes 之后还要用
  }

  function hashViaWorker(bytes) {
    const w = ensureWorker();
    if (!w) return null;
    return new Promise(function (resolve, reject) {
      const id = ++jobId;
      pending.set(id, { resolve: resolve, reject: reject });
      postToWorker(w, { id: id, op: 'hash' }, bufferOf(bytes), false);
    });
  }

  function streamViaWorker() {
    const w = ensureWorker();
    if (!w) return null;
    const id = ++jobId;
    let broken = false;
    let waiter = null; // 当前在等的 update/digest（调用方逐块 await，同时只有一个）
    // 整个流式会话共用一条 pending 记录：ack 兑现 update，hex/error 兑现 digest。
    pending.set(id, {
      ack: function () { const cur = waiter; waiter = null; if (cur) cur.resolve(); },
      resolve: function (hexValue) { const cur = waiter; waiter = null; if (cur) cur.resolve(hexValue); },
      reject: function (err) {
        broken = true;
        const cur = waiter; waiter = null;
        if (cur) cur.reject(err);
      }
    });
    function send(msg, buffer, transfer) {
      if (broken) return Promise.reject(new Error('哈希 Worker 中断'));
      return new Promise(function (resolve, reject) {
        waiter = { resolve: resolve, reject: reject };
        try {
          if (buffer) postToWorker(w, msg, buffer, transfer);
          else w.postMessage(msg);
        } catch (err) {
          waiter = null;
          pending.delete(id);
          reject(err);
        }
      });
    }
    return {
      // 块零拷贝转移给 Worker：调用方（File.slice 读出的一次性缓冲）不再需要它。
      update: function (bytes) { return send({ id: id, op: 'update' }, bufferOf(bytes), true); },
      digest: function () { return send({ id: id, op: 'final' }); }
    };
  }

  /* ---------------- 主线程回退：分块 + 让出 ---------------- */

  let yieldMain = function () { return Promise.resolve(); };
  function configure(options) {
    if (options && typeof options.yieldMain === 'function') yieldMain = options.yieldMain;
  }

  async function hashOnMain(bytes) {
    const padded = padBytes(bytes);
    const view = new DataView(padded.buffer);
    const H = initState();
    const SEG = 256 * 1024; // 64 的整数倍：段间以链接向量续算，与整段一次算完等价
    for (let off = 0; off < padded.length; off += SEG) {
      if (off > 0) await yieldMain();
      sha256Blocks(view, off, Math.min(off + SEG, padded.length), H);
    }
    return toHex(H);
  }

  function streamOnMain() {
    const state = newStreamState();
    return {
      update: async function (bytes) {
        // 大块再切 256KB 小段让出主线程：与整块一次算完等价（链接向量续算）。
        let data = bytes;
        if (state.tail.length) {
          data = new Uint8Array(state.tail.length + bytes.length);
          data.set(state.tail);
          data.set(bytes, state.tail.length);
          state.tail = new Uint8Array(0);
        }
        const SEG = 256 * 1024;
        let off = 0;
        while (off + 64 <= data.length) {
          const end = Math.min(data.length - (data.length % 64), off + SEG);
          if (off > 0) await yieldMain();
          sha256Blocks(new DataView(data.buffer, data.byteOffset, end), off, end, state.H);
          off = end;
        }
        state.len += bytes.length;
        state.tail = data.slice(off);
      },
      digest: function () { return Promise.resolve(finishStream(state)); }
    };
  }

  /* Worker 中途崩溃：当前文件如实报错（导入按文件粒度捕获，不影响其余文件），
   * workerBroken 置位后后续文件自动走主线程分块实现。不做整曲字节重放——
   * 那会把「峰值内存 = 一块」的流式设计抵消掉。 */

  /* ---------------- 对外入口 ---------------- */

  async function hex(bytes) {
    const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    // 诊断打点 #4：通道（subtle/worker/main）+ 耗时 + 字节桶；关闭态一次布尔判断。
    const diagOn = !!(typeof window !== 'undefined' && window.LifeDiag && window.LifeDiag.enabled());
    const diagT0 = diagOn ? performance.now() : 0;
    const diagSize = diagOn ? window.LifeDiag.sizeBucket(data.length) : '';
    // 1) crypto.subtle：浏览器原生实现，本就不占 JS 主线程（安全上下文才有）。
    if (typeof crypto !== 'undefined' && crypto.subtle && crypto.subtle.digest) {
      try {
        const digest = await crypto.subtle.digest('SHA-256', data);
        if (diagOn) window.LifeDiag.mark('hash', performance.now() - diagT0, { channel: 'subtle', size: diagSize });
        return Array.prototype.map.call(new Uint8Array(digest), function (b) {
          return b.toString(16).padStart(2, '0');
        }).join('');
      } catch (err) { /* 落到 Worker / 主线程 */ }
    }
    // 2) Worker：非安全上下文（局域网 http / file://）大文件不卡 UI。
    try {
      const viaWorker = hashViaWorker(data);
      if (viaWorker) {
        const out = await viaWorker;
        if (diagOn) window.LifeDiag.mark('hash', performance.now() - diagT0, { channel: 'worker', size: diagSize });
        return out;
      }
    } catch (err) { /* Worker 中断：回退主线程 */ }
    // 3) 主线程分块回退。
    const out = await hashOnMain(data);
    if (diagOn) window.LifeDiag.mark('hash', performance.now() - diagT0, { channel: 'main', size: diagSize });
    return out;
  }

  /* 增量流式哈希：大文件逐块 update（块转移后主线程即释放），digest() 收尾。
   * Worker 可用时压缩循环全在后台线程；不可用走主线程分块实现，接口一致。 */
  function createStream() {
    const worker = streamViaWorker();
    const impl = worker || streamOnMain();
    const diagOn = !!(typeof window !== 'undefined' && window.LifeDiag && window.LifeDiag.enabled());
    if (!diagOn) return impl;
    const t0 = performance.now();
    let bytes = 0;
    return {
      update: function (chunk) {
        bytes += chunk && chunk.length ? chunk.length : 0;
        return impl.update(chunk);
      },
      digest: function () {
        return impl.digest().then(function (out) {
          window.LifeDiag.mark('hash', performance.now() - t0, {
            channel: worker ? 'worker' : 'main', size: window.LifeDiag.sizeBucket(bytes)
          });
          return out;
        });
      }
    };
  }

  return { configure: configure, hex: hex, createStream: createStream };
});