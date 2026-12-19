/* fushi-video.js —— Fushi 视频播放器：字幕查词 + 句循环 + 逐句暂停
 *
 * 视频文件存 .ebooks 库（哈希命名），BookLocal.mediaSrc 走本机服务 Range 流式；
 * 字幕 SRT/VTT/ASS 解析为 cue 列表（时间 + 文本），点字幕词即查（FushiDict），
 * 整句可制卡（FushiSrs）；句循环 A-B / 单句循环 / 句末自动暂停辅助精听。
 * 字幕时间轴偏移可调（±ms，随 MD 保存）；播放位置粗存 MD（秒）。
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.FushiVideo = api;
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

  /* ---------------- 字幕解析（纯函数，可单测） ---------------- */

  function parseTimestamp(text) {
    // 支持 HH:MM:SS.mmm / MM:SS.mmm / HH:MM:SS,mmm（SRT 逗号）
    const match = /(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})/.exec(String(text || ''));
    if (!match) return NaN;
    const h = match[1] ? Number(match[1]) : 0;
    const m = Number(match[2]); const s = Number(match[3]);
    const ms = Number((match[4] + '00').slice(0, 3));
    return h * 3600 + m * 60 + s + ms / 1000;
  }

  function stripTags(text) {
    return String(text || '')
      .replace(/\{[^}]*\}/g, '')          // ASS override 块
      .replace(/<[^>]+>/g, '')            // SRT/VTT 内联标签
      .replace(/\\N|\\n/g, '\n')          // ASS 换行
      .replace(/&nbsp;/g, ' ')
      .trim();
  }

  // 统一输出 [{start, end, text}]（秒，text 单行化）。
  function parseSubtitles(text, ext) {
    const raw = String(text || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
    const cues = [];
    if (ext === 'ass') {
      let inEvents = false; let fields = null;
      raw.split('\n').forEach(function (line) {
        if (/^\[Events\]/i.test(line)) { inEvents = true; return; }
        if (/^\[/.test(line)) { inEvents = false; return; }
        if (!inEvents) return;
        if (/^Format:/i.test(line)) {
          fields = line.slice(7).split(',').map(function (f) { return f.trim().toLowerCase(); });
          return;
        }
        if (!/^Dialogue:/i.test(line) || !fields) return;
        const parts = line.slice(9).split(',');
        const iStart = fields.indexOf('start'); const iEnd = fields.indexOf('end');
        const iText = fields.indexOf('text');
        if (iStart < 0 || iEnd < 0 || iText < 0) return;
        // Text 是最后一个字段：其余逗号都归文本。
        const body = parts.slice(iText).join(',');
        const start = parseTimestamp(parts[iStart]);
        const end = parseTimestamp(parts[iEnd]);
        const clean = stripTags(body).replace(/\n+/g, ' ').trim();
        if (Number.isFinite(start) && Number.isFinite(end) && clean) {
          cues.push({ start: start, end: Math.max(end, start + 0.1), text: clean.slice(0, 400) });
        }
      });
    } else {
      // SRT / VTT：空行分块，块内含时间行 "00:00:01,000 --> 00:00:04,000"
      raw.split(/\n{2,}/).forEach(function (block) {
        const lines = block.split('\n').filter(function (l) { return l.trim(); });
        if (!lines.length) return;
        let timeIdx = -1;
        for (let i = 0; i < lines.length; i += 1) {
          if (lines[i].indexOf('-->') >= 0) { timeIdx = i; break; }
        }
        if (timeIdx < 0) return;
        const bits = lines[timeIdx].split('-->');
        const start = parseTimestamp(bits[0]);
        const end = parseTimestamp(bits[1]);
        const body = stripTags(lines.slice(timeIdx + 1).join('\n')).replace(/\n+/g, ' ').trim();
        if (Number.isFinite(start) && Number.isFinite(end) && body) {
          cues.push({ start: start, end: Math.max(end, start + 0.1), text: body.slice(0, 400) });
        }
      });
    }
    cues.sort(function (a, b) { return a.start - b.start; });
    return cues;
  }

  /* ---------------- 播放器 ---------------- */

  let player = null; // { layer, video, item, cues, offset, … }
  let openSeq = 0;

  function isOpen() { return !!player; }
  function close() { openSeq += 1; if (player) player.close(); }

  async function loadCues(item) {
    if (!item.sub || !root.BookLocal) return [];
    const bytes = await root.BookLocal.readFile(item.sub);
    if (!bytes) return [];
    const text = new TextDecoder('utf-8').decode(bytes);
    const ext = item.sub.split('.').pop();
    return parseSubtitles(text, ext);
  }

  function cueAt(cues, t, offset) {
    const time = t - offset / 1000;
    let lo = 0; let hi = cues.length - 1; let hit = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (cues[mid].start <= time) { hit = mid; lo = mid + 1; }
      else hi = mid - 1;
    }
    if (hit >= 0 && time < cues[hit].end) return hit;
    return -1;
  }

  function fmtTime(sec) {
    const s = Math.max(0, Math.floor(sec));
    const h = Math.floor(s / 3600); const m = Math.floor((s % 3600) / 60); const ss = s % 60;
    const mm = String(m).padStart(2, '0'); const sss = String(ss).padStart(2, '0');
    return (h ? h + ':' : '') + mm + ':' + sss;
  }

  /* open(item)：item 是 data.videos 条目。 */
  async function open(item) {
    close();
    const token = openSeq;
    const openedAt = Date.now();
    if (!root.BookLocal || !item) return null;
    const src = await root.BookLocal.mediaSrc(item);
    if (token !== openSeq) return null;
    if (!src) { notice('本机没有该视频文件，请在视频页重新导入', true); return null; }
    const cues = await loadCues(item);
    if (token !== openSeq) return null;

    const state = {
      item: item, cues: cues,
      offset: item.offset || 0,
      loopCue: -1,        // 单句循环的 cue 索引；-1 关闭
      loopA: -1, loopB: -1, // A-B 循环（秒）
      autoPause: !!(data() && data().prefs.pause),
      pausedForCue: -1,
      activeCue: -1,
      closed: false,
      progressTimer: 0
    };

    const layer = document.createElement('div');
    layer.className = 'fushi-video';
    layer.setAttribute('role', 'dialog');
    layer.setAttribute('aria-modal', 'true');
    layer.setAttribute('aria-label', '视频：' + item.title);
    layer.innerHTML =
      '<div class="fushi-video-bar">' +
      '<button type="button" class="book-reader-btn" data-fv-close>‹ 返回</button>' +
      '<p class="book-reader-title">' + esc(item.title) + '</p>' +
      '<div class="book-reader-actions">' +
      '<button type="button" class="book-reader-btn" data-fv-sub-import>' + (item.sub ? '换字幕' : '导入字幕') + '</button>' +
      '<input type="file" accept=".srt,.vtt,.ass" data-fv-sub-file hidden>' +
      '<button type="button" class="book-reader-btn" data-fv-pause aria-pressed="' + state.autoPause + '" title="每句字幕结束自动暂停（精听）">句停</button>' +
      '<button type="button" class="book-reader-btn" data-fv-list aria-expanded="true">字幕</button>' +
      '</div></div>' +
      '<div class="fushi-video-main">' +
      '<div class="fushi-video-stage">' +
      '<video playsinline controls preload="metadata"></video>' +
      '<div class="fushi-video-sub" data-fv-sub hidden></div>' +
      '</div>' +
      '<aside class="fushi-video-list" data-fv-list-panel aria-label="字幕列表"></aside>' +
      '</div>' +
      '<div class="fushi-video-tools">' +
      '<button type="button" class="book-reader-btn" data-fv-prev-cue title="上一句">⏮ 句</button>' +
      '<button type="button" class="book-reader-btn" data-fv-loop-cue aria-pressed="false" title="循环当前句">🔁 句</button>' +
      '<button type="button" class="book-reader-btn" data-fv-loop-a title="A-B 循环：设 A 点">A</button>' +
      '<button type="button" class="book-reader-btn" data-fv-loop-b title="A-B 循环：设 B 点">B</button>' +
      '<span class="fushi-video-offset">偏移 <button type="button" class="book-reader-btn" data-fv-off-minus aria-label="字幕提前 0.1 秒">−</button>' +
      '<output data-fv-off-out>' + (state.offset / 1000).toFixed(1) + 's</output>' +
      '<button type="button" class="book-reader-btn" data-fv-off-plus aria-label="字幕延后 0.1 秒">＋</button></span>' +
      '<span class="fushi-video-time" data-fv-time>00:00</span>' +
      '</div>';
    document.body.appendChild(layer);
    document.body.classList.add('book-reader-open');

    const video = layer.querySelector('video');
    const subEl = layer.querySelector('[data-fv-sub]');
    const listPanel = layer.querySelector('[data-fv-list-panel]');
    const timeEl = layer.querySelector('[data-fv-time]');
    video.src = src;
    if (item.progress > 0) {
      video.addEventListener('loadedmetadata', function once() {
        video.removeEventListener('loadedmetadata', once);
        if (item.progress < video.duration) video.currentTime = item.progress;
      });
    }

    function persistProgress() {
      const sec = Math.floor(video.currentTime || 0);
      if (state.item.progress !== sec) {
        state.item.progress = sec;
        changed();
      }
    }
    function scheduleProgress() {
      clearTimeout(state.progressTimer);
      state.progressTimer = setTimeout(function () {
        state.progressTimer = 0;
        if (!state.closed) persistProgress();
      }, 3000);
    }

    /* ---- 字幕渲染 ---- */
    function renderList() {
      if (!state.cues.length) {
        listPanel.innerHTML = '<p class="fushi-side-empty">没有字幕。点「导入字幕」加载 SRT / VTT / ASS 文件，字幕点词即查。</p>';
        return;
      }
      listPanel.innerHTML = state.cues.map(function (cue, i) {
        return '<div class="fushi-cue-line" data-fv-cue="' + i + '">' +
          '<button type="button" class="fushi-cue-time-btn" data-fv-seek="' + i + '">' + fmtTime(cue.start + state.offset / 1000) + '</button>' +
          '<span class="fushi-cue-body">' + esc(cue.text) + '</span>' +
          '<button type="button" class="fushi-cue-mine" data-fv-mine="' + i + '" title="整句制卡">＋</button>' +
          '</div>';
      }).join('');
      listPanel.querySelectorAll('[data-fv-seek]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          const cue = state.cues[Number(btn.getAttribute('data-fv-seek'))];
          video.currentTime = Math.max(0, cue.start + state.offset / 1000);
          video.play().catch(function () { /* 自动播放受限 */ });
        });
      });
      listPanel.querySelectorAll('[data-fv-mine]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          const cue = state.cues[Number(btn.getAttribute('data-fv-mine'))];
          mineSentence(cue.text, video.currentTime);
        });
      });
      // 点字幕正文里的词 → 查词（事件委托：取点击位置附近的词）。
      listPanel.addEventListener('click', onListWordClick);
    }
    function onListWordClick(event) {
      const body = event.target.closest('.fushi-cue-body');
      if (!body || !root.FushiDict) return;
      const text = body.textContent || '';
      // 用点击横坐标在文本中的比例估计词位置，Intl.Segmenter 分词取词。
      const rect = body.getBoundingClientRect();
      const ratio = Math.min(1, Math.max(0, (event.clientX - rect.left) / Math.max(1, rect.width)));
      const at = Math.floor(ratio * text.length);
      const word = pickWord(text, at);
      if (!word) return;
      const row = body.closest('[data-fv-cue]');
      const cue = row ? state.cues[Number(row.getAttribute('data-fv-cue'))] : null;
      root.FushiDict.openPopup({
        text: word, sentence: cue ? cue.text : text,
        source: state.item.title, x: event.clientX, y: event.clientY
      });
    }
    function highlightActive(idx) {
      listPanel.querySelectorAll('[data-fv-cue]').forEach(function (row) {
        const on = Number(row.getAttribute('data-fv-cue')) === idx;
        row.classList.toggle('is-active', on);
        if (on && !listPanel.hidden) {
          const rowRect = row.getBoundingClientRect();
          const panelRect = listPanel.getBoundingClientRect();
          if (rowRect.top < panelRect.top || rowRect.bottom > panelRect.bottom) {
            row.scrollIntoView({ block: 'nearest' });
          }
        }
      });
    }

    function mineSentence(text, atSec) {
      if (!root.FushiSrs) return;
      root.FushiSrs.mine({
        word: '', reading: '', defs: [],
        sentence: root.FushiRecord.lineText(text, 300),
        source: state.item.title + ' ' + fmtTime(atSec || 0),
        sentenceOnly: true
      });
    }

    /* ---- 播放循环 ---- */
    function onTime() {
      if (state.closed) return;
      const t = video.currentTime;
      timeEl.textContent = fmtTime(t) + (video.duration ? ' / ' + fmtTime(video.duration) : '');
      scheduleProgress();
      // A-B 循环
      if (state.loopA >= 0 && state.loopB > state.loopA && t >= state.loopB) {
        video.currentTime = state.loopA;
        return;
      }
      const idx = cueAt(state.cues, t, state.offset);
      // 单句循环
      if (state.loopCue >= 0 && state.cues[state.loopCue]) {
        const cue = state.cues[state.loopCue];
        const end = cue.end + state.offset / 1000;
        if (t >= end) { video.currentTime = Math.max(0, cue.start + state.offset / 1000); return; }
      }
      // 句末自动暂停：刚离开一句字幕（idx 变 -1 或换句）且开启句停。
      if (state.autoPause && state.activeCue >= 0 && idx !== state.activeCue &&
          state.pausedForCue !== state.activeCue && !video.paused) {
        const prevCue = state.cues[state.activeCue];
        const prevEnd = prevCue.end + state.offset / 1000;
        if (t >= prevEnd - 0.05 && t < prevEnd + 0.6) {
          video.pause();
          state.pausedForCue = state.activeCue;
        }
      }
      if (idx !== state.activeCue) {
        state.activeCue = idx;
        highlightActive(idx);
        if (idx >= 0) {
          subEl.textContent = state.cues[idx].text;
          subEl.hidden = false;
        } else {
          subEl.hidden = true;
        }
      }
    }
    video.addEventListener('timeupdate', onTime);
    video.addEventListener('play', function () {
      // 恢复播放时重置句停标记，下一句结束还会停。
      state.pausedForCue = -1;
    });
    video.addEventListener('error', function () {
      const err = video.error;
      const msg = err && err.code === 4 ? '浏览器不支持该视频编码（建议 MP4/H.264 或 WebM）' : '视频加载失败';
      notice(msg, true);
    });
    // 字幕 overlay 点词即查（原版：点画面字幕上的词直接弹词典）。
    subEl.addEventListener('click', function (event) {
      if (!root.FushiDict) return;
      const text = subEl.textContent || '';
      const rect = subEl.getBoundingClientRect();
      const ratio = Math.min(1, Math.max(0, (event.clientX - rect.left) / Math.max(1, rect.width)));
      const word = pickWord(text, Math.floor(ratio * text.length));
      if (!word) return;
      root.FushiDict.openPopup({
        text: word, sentence: text, source: state.item.title,
        x: event.clientX, y: event.clientY
      });
    });

    /* ---- 工具栏 ---- */
    layer.querySelector('[data-fv-close]').addEventListener('click', closePlayer);
    const pauseBtn = layer.querySelector('[data-fv-pause]');
    pauseBtn.classList.toggle('is-on', state.autoPause);
    pauseBtn.addEventListener('click', function () {
      state.autoPause = !state.autoPause;
      pauseBtn.setAttribute('aria-pressed', String(state.autoPause));
      pauseBtn.classList.toggle('is-on', state.autoPause);
      const d = data();
      if (d) { d.prefs.pause = state.autoPause; changed(); }
    });
    const listBtn = layer.querySelector('[data-fv-list]');
    listBtn.addEventListener('click', function () {
      listPanel.hidden = !listPanel.hidden;
      listBtn.setAttribute('aria-expanded', String(!listPanel.hidden));
    });
    const subFile = layer.querySelector('[data-fv-sub-file]');
    layer.querySelector('[data-fv-sub-import]').addEventListener('click', function () { subFile.click(); });
    subFile.addEventListener('change', async function () {
      const file = subFile.files && subFile.files[0];
      subFile.value = '';
      if (!file) return;
      const ext = (file.name.split('.').pop() || '').toLowerCase();
      if (root.FushiRecord.SUB_EXTS.indexOf(ext) < 0) { notice('字幕格式支持 SRT / VTT / ASS', true); return; }
      try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        const hash = (await cfg.hash(bytes)).slice(0, 16);
        const name = hash + '.' + ext;
        await root.BookLocal.saveFile(name, bytes, root.BookLocal.BOOK_MIME[ext]);
        if (state.item.sub && state.item.sub !== name) {
          root.BookLocal.deleteFile(state.item.sub).catch(function () { /* 旧字幕清理失败不拦 */ });
        }
        state.item.sub = name;
        state.cues = parseSubtitles(new TextDecoder('utf-8').decode(bytes), ext);
        state.activeCue = -1;
        changed();
        renderList();
        layer.querySelector('[data-fv-sub-import]').textContent = '换字幕';
        notice('字幕已加载：' + state.cues.length + ' 句');
      } catch (err) {
        notice('字幕导入失败：' + (err.message || '未知错误'), true);
      }
    });
    layer.querySelector('[data-fv-prev-cue]').addEventListener('click', function () {
      const t = video.currentTime;
      const idx = cueAt(state.cues, t, state.offset);
      const target = idx > 0 ? idx - 1 : (idx === 0 ? 0 : Math.max(0, state.activeCue - 1));
      if (state.cues[target]) video.currentTime = Math.max(0, state.cues[target].start + state.offset / 1000);
    });
    const loopCueBtn = layer.querySelector('[data-fv-loop-cue]');
    loopCueBtn.addEventListener('click', function () {
      if (state.loopCue >= 0) {
        state.loopCue = -1;
      } else {
        const idx = cueAt(state.cues, video.currentTime, state.offset);
        if (idx < 0) { notice('当前没有字幕句，先播放到有字幕的位置', true); return; }
        state.loopCue = idx;
        state.loopA = -1; state.loopB = -1;
      }
      loopCueBtn.setAttribute('aria-pressed', String(state.loopCue >= 0));
      loopCueBtn.classList.toggle('is-on', state.loopCue >= 0);
    });
    const aBtn = layer.querySelector('[data-fv-loop-a]');
    const bBtn = layer.querySelector('[data-fv-loop-b]');
    aBtn.addEventListener('click', function () {
      state.loopA = video.currentTime;
      state.loopB = -1;
      state.loopCue = -1;
      loopCueBtn.setAttribute('aria-pressed', 'false');
      loopCueBtn.classList.remove('is-on');
      aBtn.classList.add('is-on');
      bBtn.classList.remove('is-on');
      notice('A 点 ' + fmtTime(state.loopA) + '，播到目标位置后点 B');
    });
    bBtn.addEventListener('click', function () {
      if (state.loopA < 0) { notice('先点 A 设起点', true); return; }
      if (video.currentTime <= state.loopA + 0.2) { notice('B 点要在 A 点之后', true); return; }
      state.loopB = video.currentTime;
      bBtn.classList.add('is-on');
      video.currentTime = state.loopA;
      video.play().catch(function () { /* 受限 */ });
    });
    function setOffset(delta) {
      state.offset = Math.max(-600000, Math.min(600000, state.offset + delta));
      state.item.offset = state.offset;
      changed();
      layer.querySelector('[data-fv-off-out]').textContent = (state.offset / 1000).toFixed(1) + 's';
      state.activeCue = -1;
      renderList();
    }
    layer.querySelector('[data-fv-off-minus]').addEventListener('click', function () { setOffset(-100); });
    layer.querySelector('[data-fv-off-plus]').addEventListener('click', function () { setOffset(100); });

    function onKey(event) {
      if (state.closed) return;
      if (event.key === 'Escape') { event.stopPropagation(); event.preventDefault(); back(); return; }
      const target = event.target;
      if (target && target.closest && target.closest('input, textarea, select, .fushi-pop, .tr-card')) return;
      if (event.key === 'ArrowLeft' && !event.target.closest('video')) { video.currentTime = Math.max(0, video.currentTime - 5); }
      else if (event.key === 'ArrowRight' && !event.target.closest('video')) { video.currentTime += 5; }
    }
    document.addEventListener('keydown', onKey, true);

    function back() {
      if (root.FushiDict && root.FushiDict.isPopupOpen()) { root.FushiDict.closePopup(); return; }
      if (root.LifeTranslate && root.LifeTranslate.dismissCard && root.LifeTranslate.dismissCard()) return;
      if (!listPanel.hidden && root.innerWidth < 720) { listPanel.hidden = true; listBtn.setAttribute('aria-expanded', 'false'); return; }
      closePlayer();
    }
    state.back = back;

    function closePlayer() {
      if (state.closed) return;
      state.closed = true;
      if (root.FushiSrs && root.FushiSrs.logMinutes) {
        root.FushiSrs.logMinutes('w', Math.max(1, (Date.now() - openedAt) / 60000));
      }
      clearTimeout(state.progressTimer);
      persistProgress();
      document.removeEventListener('keydown', onKey, true);
      if (root.FushiDict) root.FushiDict.closePopup();
      try { video.pause(); video.removeAttribute('src'); video.load(); } catch (err) { /* 忽略 */ }
      document.body.classList.remove('book-reader-open');
      layer.remove();
      if (player === state) player = null;
      if (cfg && cfg.onClose) cfg.onClose();
    }
    state.close = closePlayer;
    player = state;
    renderList();
    // 窄屏默认收起字幕列表，宽屏展开。
    if (root.innerWidth < 720) { listPanel.hidden = true; listBtn.setAttribute('aria-expanded', 'false'); }
    return state;
  }

  // 从文本位置取日语词（与阅读器的点词逻辑同源，供字幕列表用）。
  const JP_CHAR = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3005\u30fcー々]/;
  function pickWord(text, at) {
    if (!text) return '';
    let pos = Math.min(text.length - 1, Math.max(0, at));
    if (!JP_CHAR.test(text[pos])) {
      // 就近找一个日语字符
      let found = -1;
      for (let d = 0; d < 6 && found < 0; d += 1) {
        if (pos - d >= 0 && JP_CHAR.test(text[pos - d])) found = pos - d;
        else if (pos + d < text.length && JP_CHAR.test(text[pos + d])) found = pos + d;
      }
      if (found < 0) return '';
      pos = found;
    }
    let start = pos; let end = pos + 1;
    while (start > 0 && JP_CHAR.test(text[start - 1])) start -= 1;
    while (end < text.length && JP_CHAR.test(text[end])) end += 1;
    const span = text.slice(start, end);
    const rel = pos - start;
    if (typeof Intl !== 'undefined' && Intl.Segmenter) {
      try {
        const seg = new Intl.Segmenter('ja', { granularity: 'word' });
        let acc = 0;
        for (const part of seg.segment(span)) {
          const next = acc + part.segment.length;
          if (rel >= acc && rel < next && part.isWordLike) return part.segment;
          acc = next;
        }
      } catch (err) { /* 旧内核兜底 */ }
    }
    return span.slice(0, 12);
  }

  return {
    configure: configure,
    parseSubtitles: parseSubtitles,
    parseTimestamp: parseTimestamp,
    pickWord: pickWord,
    cueAt: cueAt,
    open: open,
    close: close,
    back: function () { if (player && player.back) player.back(); else close(); },
    isOpen: isOpen
  };
});
