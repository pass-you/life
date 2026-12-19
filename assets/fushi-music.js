/* fushi-music.js —— Fushi 音乐页：本地音乐库 + 播放器 + LRC 歌词 + 歌词点词查词
 *
 * 原版音乐页 = 本地音乐 + DLsite / Apple Music 集成 + 桌面歌词 + 音效。
 * 网页端实现：本地音频导入（哈希存 .ebooks 库）、列表播放（上一首/下一首/循环）、
 * LRC 逐句歌词（点句跳转、点词查词、整句制卡）、媒体会话（锁屏控制）。
 * DLsite / Apple Music / 均衡器依赖原生客户端，网页端不可行（关于页说明）。
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.FushiMusic = api;
})(typeof window !== 'undefined' ? window : null, function (root) {
  'use strict';

  let cfg = null;
  function configure(options) { cfg = options || {}; }
  function data() { return cfg && cfg.getData ? cfg.getData() : null; }
  function changed() { if (cfg && cfg.onChange) cfg.onChange(); }
  function notice(msg, isErr) { if (cfg && cfg.notice) cfg.notice(msg, isErr); }

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }
  function today() { return root.FushiRecord.dayKey(Date.now()); }
  function fmtTime(sec) {
    const s = Math.max(0, Math.floor(sec || 0));
    return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
  }

  /* ---------------- LRC 解析（纯函数） ---------------- */

  function parseLrc(text) {
    const out = [];
    String(text || '').split(/\r?\n/).forEach(function (line) {
      const stamps = line.match(/\[(\d{1,2}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g);
      if (!stamps) return;
      const body = line.replace(/\[[^\]]*\]/g, '').trim();
      if (!body) return;
      stamps.forEach(function (stamp) {
        const m = /\[(\d{1,2}):(\d{1,2})(?:[.:](\d{1,3}))?\]/.exec(stamp);
        const ms = m[3] ? Number((m[3] + '00').slice(0, 3)) : 0;
        out.push({ t: Number(m[1]) * 60 + Number(m[2]) + ms / 1000, text: body.slice(0, 300) });
      });
    });
    out.sort(function (a, b) { return a.t - b.t; });
    return out.slice(0, 1000);
  }

  /* ---------------- 音乐库页 ---------------- */

  let player = null; // { el, track, lrc, idx, mode, layer 内嵌于页面 }

  function renderPage(box) {
    const d = data();
    const list = d ? d.music : [];
    box.innerHTML =
      '<header class="fushi-page-title"><div class="fushi-page-title-row">' +
      '<h2>音乐</h2>' + (list.length ? '<span class="fushi-title-badge">' + list.length + '</span>' : '') +
      '</div><div class="fushi-page-actions">' +
      '<button type="button" class="fushi-import-fab" data-music-import title="导入音乐" aria-label="导入音乐">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="4"/><path d="M12 8.5v7M8.5 12h7"/></svg></button>' +
      '</div></header>' +
      '<div class="fushi-notice-bar"><span>本地音乐 + LRC 逐句歌词：点句跳转、点词查词、整句制卡。原版 DLsite / Apple Music / 桌面歌词依赖原生客户端，网页端不可行。</span></div>' +
      '<input type="file" accept=".mp3,.m4a,.aac,.flac,.ogg,.opus,.wav,.webm" multiple data-music-file hidden>' +
      '<input type="file" accept=".lrc,.txt" data-music-lrc-file hidden>' +
      '<p class="settings-status" data-music-status role="status" aria-live="polite"></p>' +
      (list.length ?
        '<div class="fushi-music-layout">' +
        '<div class="fushi-list fushi-music-list">' + list.map(function (t, i) {
          return '<div class="fushi-row' + (player && player.track && player.track.hash === t.hash ? ' is-playing' : '') + '">' +
            '<button type="button" class="fushi-row-main" data-music-play="' + i + '">' +
            '<b>' + esc(t.title) + '</b>' +
            '<small>' + (t.artist ? esc(t.artist) + ' · ' : '') + esc(t.ext.toUpperCase()) +
            (t.lrc ? ' · 有歌词' : '') + '</small></button>' +
            '<button type="button" class="btn btn-sm" data-music-lrc="' + i + '">' + (t.lrc ? '换歌词' : '＋歌词') + '</button>' +
            '<button type="button" class="fushi-row-del" data-music-del="' + esc(t.hash) + '" aria-label="删除曲目">×</button>' +
            '</div>';
        }).join('') + '</div>' +
        '<aside class="fushi-music-now" data-music-now>' +
        (player && player.track ? nowMarkup() : '<p class="fushi-side-empty">点曲目开始播放。歌词句可点词查词 / 整句制卡。</p>') +
        '</aside></div>' :
        '<div class="fushi-empty-hero"><p class="fushi-empty-title">还没有音乐</p>' +
        '<p>导入 MP3 / M4A / FLAC 等音频，可配 .lrc 歌词。文件只存本机。</p>' +
        '<button type="button" class="btn btn-primary" data-music-import-empty>导入音乐</button></div>');

    const status = box.querySelector('[data-music-status]');
    const fileInput = box.querySelector('[data-music-file]');
    const lrcInput = box.querySelector('[data-music-lrc-file]');
    function pick() { fileInput.click(); }
    box.querySelector('[data-music-import]').addEventListener('click', pick);
    const emptyBtn = box.querySelector('[data-music-import-empty]');
    if (emptyBtn) emptyBtn.addEventListener('click', pick);
    fileInput.addEventListener('change', async function () {
      const files = Array.from(fileInput.files || []);
      fileInput.value = '';
      if (!files.length) return;
      status.textContent = '正在导入 ' + files.length + ' 个文件…';
      let added = 0;
      try {
        for (let i = 0; i < files.length; i += 1) {
          const file = files[i];
          const bytes = new Uint8Array(await file.arrayBuffer());
          const hash = (await cfg.hash(bytes)).slice(0, 16);
          const ext = (file.name.split('.').pop() || '').toLowerCase();
          if (root.FushiRecord.AUDIO_EXTS.indexOf(ext) < 0) continue;
          if (d.music.some(function (t) { return t.hash === hash; })) continue;
          await root.BookLocal.saveFile(hash + '.' + ext, bytes, root.BookLocal.BOOK_MIME[ext]);
          const base = file.name.replace(/\.[a-z0-9]+$/i, '');
          const dash = base.split(/\s+-\s+/);
          d.music.push({
            hash: hash, ext: ext,
            title: root.FushiRecord.lineText(dash.length > 1 ? dash.slice(1).join(' - ') : base, 200),
            artist: root.FushiRecord.lineText(dash.length > 1 ? dash[0] : '', 120),
            album: '', lrc: '', added: today()
          });
          added += 1;
        }
        changed();
        status.textContent = '已导入 ' + added + ' 首';
        renderPage(box);
      } catch (err) {
        status.textContent = '导入失败：' + (err.message || '存储空间不足？');
      }
    });
    let lrcTarget = null;
    box.querySelectorAll('[data-music-lrc]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        lrcTarget = list[Number(btn.getAttribute('data-music-lrc'))];
        lrcInput.click();
      });
    });
    lrcInput.addEventListener('change', async function () {
      const file = lrcInput.files && lrcInput.files[0];
      lrcInput.value = '';
      if (!file || !lrcTarget) return;
      try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        const hash = (await cfg.hash(bytes)).slice(0, 16);
        const name = hash + '.lrc';
        await root.BookLocal.saveFile(name, bytes, 'text/plain');
        if (lrcTarget.lrc && lrcTarget.lrc !== name) {
          root.BookLocal.deleteFile(lrcTarget.lrc).catch(function () { /* 忽略 */ });
        }
        lrcTarget.lrc = name;
        changed();
        if (player && player.track && player.track.hash === lrcTarget.hash) loadLrc(lrcTarget);
        status.textContent = '歌词已加载';
        renderPage(box);
      } catch (err) {
        status.textContent = '歌词导入失败：' + (err.message || '未知错误');
      }
    });
    box.querySelectorAll('[data-music-play]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        play(list[Number(btn.getAttribute('data-music-play'))], box);
      });
    });
    box.querySelectorAll('[data-music-del]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        const hash = btn.getAttribute('data-music-del');
        const t = d.music.filter(function (x) { return x.hash === hash; })[0];
        if (!t || !root.confirm('删除「' + t.title + '」？本机音频与歌词一并删除。')) return;
        if (player && player.track && player.track.hash === hash) stop();
        d.music = d.music.filter(function (x) { return x.hash !== hash; });
        changed();
        root.BookLocal.deleteFile(hash + '.' + t.ext).catch(function () { /* 忽略 */ });
        if (t.lrc) root.BookLocal.deleteFile(t.lrc).catch(function () { /* 忽略 */ });
        renderPage(box);
      });
    });
    wireNow(box);
    return function () { /* 播放器跨页保留（后台播放），关模块时 stop */ };
  }

  function nowMarkup() {
    const t = player.track;
    return '<div class="fushi-music-head"><b>' + esc(t.title) + '</b>' +
      (t.artist ? '<small>' + esc(t.artist) + '</small>' : '') + '</div>' +
      '<div class="fushi-music-controls">' +
      '<button type="button" class="btn btn-sm" data-music-prev aria-label="上一首">⏮</button>' +
      '<button type="button" class="btn btn-sm btn-primary" data-music-toggle aria-label="播放/暂停">⏸</button>' +
      '<button type="button" class="btn btn-sm" data-music-next aria-label="下一首">⏭</button>' +
      '<button type="button" class="btn btn-sm" data-music-mode title="列表循环 / 单曲循环">🔁</button>' +
      '</div>' +
      '<div class="fushi-music-progress"><input type="range" min="0" max="1000" value="0" step="1" data-music-seek aria-label="播放进度">' +
      '<span data-music-time>0:00</span></div>' +
      '<div class="fushi-music-lrc" data-music-lrc-box><p class="fushi-side-empty">没有歌词。点曲目右侧「＋歌词」导入 .lrc。</p></div>';
  }

  function wireNow(box) {
    const now = box.querySelector('[data-music-now]');
    if (!now || !player || !player.track) return;
    player.nowEl = now;
    const toggle = now.querySelector('[data-music-toggle]');
    toggle.textContent = player.el.paused ? '▶' : '⏸';
    toggle.addEventListener('click', function () {
      if (player.el.paused) player.el.play().catch(function () { /* 受限 */ });
      else player.el.pause();
      toggle.textContent = player.el.paused ? '▶' : '⏸';
    });
    now.querySelector('[data-music-prev]').addEventListener('click', function () { step(-1, box); });
    now.querySelector('[data-music-next]').addEventListener('click', function () { step(1, box); });
    now.querySelector('[data-music-mode]').addEventListener('click', function (event) {
      player.mode = player.mode === 'one' ? 'list' : 'one';
      event.target.textContent = player.mode === 'one' ? '🔂' : '🔁';
    });
    const seek = now.querySelector('[data-music-seek]');
    seek.addEventListener('input', function () {
      if (player.el.duration) player.el.currentTime = Number(seek.value) / 1000 * player.el.duration;
    });
    renderLrc(now);
  }

  async function loadLrc(track) {
    player.lrc = [];
    if (!track.lrc || !root.BookLocal) return;
    const bytes = await root.BookLocal.readFile(track.lrc);
    if (!bytes) return;
    player.lrc = parseLrc(new TextDecoder('utf-8').decode(bytes));
    if (player.nowEl) renderLrc(player.nowEl);
  }

  function renderLrc(now) {
    const lrcBox = now.querySelector('[data-music-lrc-box]');
    if (!lrcBox) return;
    if (!player.lrc.length) {
      lrcBox.innerHTML = '<p class="fushi-side-empty">没有歌词。点曲目右侧「＋歌词」导入 .lrc。</p>';
      return;
    }
    lrcBox.innerHTML = player.lrc.map(function (line, i) {
      return '<div class="fushi-lrc-line" data-lrc-i="' + i + '">' +
        '<button type="button" class="fushi-lrc-time" data-lrc-seek="' + line.t + '">' + fmtTime(line.t) + '</button>' +
        '<span class="fushi-lrc-text">' + esc(line.text) + '</span>' +
        '<button type="button" class="fushi-cue-mine" data-lrc-mine="' + i + '" title="整句制卡">＋</button>' +
        '</div>';
    }).join('');
    lrcBox.querySelectorAll('[data-lrc-seek]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        player.el.currentTime = Number(btn.getAttribute('data-lrc-seek'));
        player.el.play().catch(function () { /* 受限 */ });
      });
    });
    lrcBox.querySelectorAll('[data-lrc-mine]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        const line = player.lrc[Number(btn.getAttribute('data-lrc-mine'))];
        root.FushiSrs.mine({
          word: '', sentence: line.text,
          source: player.track.title, sentenceOnly: true
        });
      });
    });
    lrcBox.addEventListener('click', function (event) {
      const textEl = event.target.closest('.fushi-lrc-text');
      if (!textEl || !root.FushiDict) return;
      const text = textEl.textContent || '';
      const rect = textEl.getBoundingClientRect();
      const ratio = Math.min(1, Math.max(0, (event.clientX - rect.left) / Math.max(1, rect.width)));
      const word = root.FushiVideo.pickWord(text, Math.floor(ratio * text.length));
      if (!word) return;
      root.FushiDict.openPopup({
        text: word, sentence: text, source: player.track.title,
        x: event.clientX, y: event.clientY
      });
    });
  }

  function onTime() {
    if (!player || !player.nowEl || !player.nowEl.isConnected) return;
    const now = player.nowEl;
    const seek = now.querySelector('[data-music-seek]');
    const timeEl = now.querySelector('[data-music-time]');
    if (seek && player.el.duration) seek.value = String(Math.round(player.el.currentTime / player.el.duration * 1000));
    if (timeEl) timeEl.textContent = fmtTime(player.el.currentTime) + ' / ' + fmtTime(player.el.duration);
    // 高亮当前歌词句
    if (player.lrc.length) {
      let idx = -1;
      for (let i = 0; i < player.lrc.length; i += 1) {
        if (player.lrc[i].t <= player.el.currentTime) idx = i; else break;
      }
      if (idx !== player.lrcIdx) {
        player.lrcIdx = idx;
        now.querySelectorAll('[data-lrc-i]').forEach(function (row) {
          const on = Number(row.getAttribute('data-lrc-i')) === idx;
          row.classList.toggle('is-active', on);
          if (on) row.scrollIntoView({ block: 'nearest' });
        });
      }
    }
  }

  async function play(track, box) {
    if (!track || !root.BookLocal) return;
    stop();
    const src = await root.BookLocal.mediaSrc(track);
    if (!src) { notice('本机没有该音频文件，请重新导入', true); return; }
    const el = new Audio();
    el.src = src;
    player = { el: el, track: track, lrc: [], lrcIdx: -1, mode: 'list', nowEl: null, src: src };
    el.addEventListener('timeupdate', onTime);
    el.addEventListener('ended', function () {
      if (player && player.mode === 'one') { el.currentTime = 0; el.play().catch(function () { /* 受限 */ }); }
      else step(1, box);
    });
    el.play().catch(function () { notice('浏览器限制自动播放，请再点一次播放', true); });
    if ('mediaSession' in navigator) {
      try {
        navigator.mediaSession.metadata = new MediaMetadata({ title: track.title, artist: track.artist || '' });
        navigator.mediaSession.setActionHandler('previoustrack', function () { step(-1, box); });
        navigator.mediaSession.setActionHandler('nexttrack', function () { step(1, box); });
      } catch (err) { /* 旧内核 */ }
    }
    await loadLrc(track);
    if (box && box.isConnected) renderPage(box);
  }

  function step(delta, box) {
    const d = data();
    if (!d || !d.music.length || !player) return;
    const at = d.music.findIndex(function (t) { return t.hash === player.track.hash; });
    const next = d.music[(at + delta + d.music.length) % d.music.length];
    play(next, box);
  }

  function stop() {
    if (!player) return;
    try { player.el.pause(); player.el.removeAttribute('src'); player.el.load(); } catch (err) { /* 忽略 */ }
    if (player.src && player.src.indexOf('blob:') === 0) URL.revokeObjectURL(player.src);
    player = null;
  }

  return {
    configure: configure,
    parseLrc: parseLrc,
    renderPage: renderPage,
    stop: stop,
    isPlaying: function () { return !!(player && !player.el.paused); }
  };
});
