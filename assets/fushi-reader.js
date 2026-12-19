/* fushi-reader.js —— Fushi 沉浸阅读器（主题随网站主题色）
 *
 * 在读书模块的 foliate-js 引擎与 BookLocal 存储之上叠加沉浸学习层：
 *   选词/点词查词（FushiDict 词形还原）、划线笔记（CFI 锚点随 MD 同步）、
 *   竖排/翻页/滚动三种排版、TTS 朗读、有声书 cue 同步翻页（Sasayaki 方案）、
 *   EPUB3 原生 media overlay（书内自带 SMIL 音频时直接播放）。
 * 书籍条目与阅读位置和读书模块共享（state.books + life.book.pos.*），
 * 同一本书两个入口打开进度一致；粗进度经 onProgress 回调交宿主写 MD。
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.FushiReader = api;
})(typeof window !== 'undefined' ? window : null, function (root) {
  'use strict';

  const POS_PREFIX = 'life.book.pos.';
  let current = null;
  let openSeq = 0;
  let cfg = null;

  function configure(options) { cfg = options || {}; }
  function data() { return cfg && cfg.getData ? cfg.getData() : null; }
  function changed() { if (cfg && cfg.onChange) cfg.onChange(); }
  function prefs() {
    const d = data();
    return (d && d.prefs) || { font: 18, mode: 'paginated', writing: 'auto', tts: true };
  }

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }
  function cssVar(name, fallback) {
    const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    return value || fallback;
  }
  function readPos(hash) {
    try { return JSON.parse(localStorage.getItem(POS_PREFIX + hash) || 'null'); }
    catch (err) { return null; }
  }
  function savePos(hash, value) {
    try { localStorage.setItem(POS_PREFIX + hash, JSON.stringify(value)); }
    catch (err) { /* 隐私模式 */ }
  }

  /* 正文注入样式：站点字体 + 主题色 + 排版方向。auto 尊重书籍自带 writing-mode。 */
  function bodyStyles(fontSize, writing) {
    const bg = cssVar('--bg', '#faf7f5');
    const text = cssVar('--text', '#2f2a2c');
    const ink = cssVar('--accent-ink', '#b24a68');
    const soft = cssVar('--accent-soft', '#fbeef2');
    const line = cssVar('--line', '#ece4e1');
    const font = cssVar('--font-sans', 'system-ui, sans-serif');
    const rules = [
      'html { background: ' + bg + ' !important; }',
      'body { background: ' + bg + ' !important; color: ' + text + ' !important;',
      '  font-family: ' + font + ' !important; font-size: ' + fontSize + 'px !important;',
      '  line-height: 1.85 !important; }',
      'p, div, span, li, td, th, blockquote, figcaption, dt, dd, em, strong, small, h1, h2, h3, h4, h5, h6 {',
      '  color: ' + text + ' !important; font-family: ' + font + ' !important; }',
      'a, a * { color: ' + ink + ' !important; }',
      '::selection { background: ' + soft + ' !important; }',
      'img, svg, video { max-width: 100% !important; height: auto !important; }',
      'hr { border-color: ' + line + ' !important; }',
      'pre, code { background: ' + soft + ' !important; color: ' + text + ' !important; }',
      'ruby rt { color: ' + ink + ' !important; }'
    ];
    if (writing === 'vertical') {
      rules.push('html, body { writing-mode: vertical-rl !important; text-orientation: mixed !important; }');
      rules.push('body { line-height: 2 !important; }');
    } else if (writing === 'horizontal') {
      rules.push('html, body { writing-mode: horizontal-tb !important; }');
    }
    return rules.join('\n');
  }

  function tocButtons(toc, depth) {
    if (!Array.isArray(toc)) return '';
    return toc.map(function (item) {
      if (!item || !item.label) return '';
      const href = typeof item.href === 'string' ? item.href : '';
      return '<button type="button" class="book-toc-item" data-toc-href="' + esc(href) +
        '" style="--toc-depth:' + depth + '">' + esc(item.label) + '</button>' +
        tocButtons(item.subitems, depth + 1);
    }).join('');
  }
  function flatToc(toc, out) {
    (toc || []).forEach(function (item) {
      if (item && item.label) out.push(item);
      if (item && item.subitems) flatToc(item.subitems, out);
    });
    return out;
  }

  /* ---------------- 点词取词 ---------------- */

  const JP_CHAR = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3005\u30fcー々]/;

  // 从点击位置提取日语词：向两侧扩展汉字/假名串，Intl.Segmenter 分词取所在段；
  // 无 Segmenter 时整串交给 lookup 逐级缩短。
  function wordAtPoint(doc, x, y) {
    let node = null; let offset = 0;
    if (doc.caretRangeFromPoint) {
      const range = doc.caretRangeFromPoint(x, y);
      if (range) { node = range.startContainer; offset = range.startOffset; }
    } else if (doc.caretPositionFromPoint) {
      const pos = doc.caretPositionFromPoint(x, y);
      if (pos) { node = pos.offsetNode; offset = pos.offset; }
    }
    if (!node || node.nodeType !== 3) return null;
    const text = node.nodeValue || '';
    if (!JP_CHAR.test(text[offset] || '') && !JP_CHAR.test(text[offset - 1] || '')) return null;
    let start = offset; let end = offset;
    while (start > 0 && JP_CHAR.test(text[start - 1])) start -= 1;
    while (end < text.length && JP_CHAR.test(text[end])) end += 1;
    const span = text.slice(start, end);
    if (!span) return null;
    const rel = offset - start;
    if (typeof Intl !== 'undefined' && Intl.Segmenter) {
      try {
        const seg = new Intl.Segmenter('ja', { granularity: 'word' });
        let acc = 0;
        for (const part of seg.segment(span)) {
          const next = acc + part.segment.length;
          if (rel >= acc && rel < next && part.isWordLike) return { word: part.segment, span: span };
          acc = next;
        }
      } catch (err) { /* 旧内核：整串兜底 */ }
    }
    return { word: span.slice(0, 12), span: span };
  }

  // 选区扩展到整句（。！？.!? 边界），供制卡语境。
  function sentenceOf(range) {
    const node = range.startContainer;
    if (!node || node.nodeType !== 3) return range.toString();
    let el = node.parentElement;
    while (el && !/^(P|DIV|LI|TD|BLOCKQUOTE|BODY|H[1-6])$/.test(el.tagName)) el = el.parentElement;
    const text = (el || node.parentElement || {}).textContent || '';
    const sel = range.toString();
    const at = text.indexOf(sel);
    if (at < 0) return sel;
    let start = at; let end = at + sel.length;
    while (start > 0 && !/[。！？.!?\n]/.test(text[start - 1])) start -= 1;
    while (end < text.length && !/[。！？.!?\n]/.test(text[end])) end += 1;
    if (end < text.length) end += 1;
    return text.slice(start, end).trim().slice(0, 300);
  }

  // 在文档里找文本并返回 Range（有声 cue 全文定位用）。
  function findTextRange(doc, needle) {
    const walker = doc.createTreeWalker(doc.body, 4 /* SHOW_TEXT */);
    const nodes = [];
    let full = '';
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      nodes.push({ node: n, start: full.length });
      full += n.nodeValue || '';
    }
    const at = full.indexOf(needle);
    if (at < 0) return null;
    const endAt = at + needle.length;
    let startNode = null; let startOff = 0; let endNode = null; let endOff = 0;
    for (let i = 0; i < nodes.length; i += 1) {
      const item = nodes[i];
      const nextStart = i + 1 < nodes.length ? nodes[i + 1].start : full.length;
      if (startNode === null && at >= item.start && at < nextStart) {
        startNode = item.node; startOff = at - item.start;
      }
      if (endAt > item.start && endAt <= nextStart) {
        endNode = item.node; endOff = endAt - item.start;
        break;
      }
    }
    if (!startNode || !endNode) return null;
    const range = doc.createRange();
    try {
      range.setStart(startNode, startOff);
      range.setEnd(endNode, endOff);
    } catch (err) { return null; }
    return range;
  }

  function isOpen() { return !!current; }
  function close() { openSeq += 1; if (current) current.close(); }

  /* open(item, hooks)：item 是 book-record 条目（与读书模块同一份）。
   * hooks: { onProgress(pct), onClose(), onMissing() } */
  async function open(item, hooks) {
    if (!root || !root.BookLocal || !item || !item.hash) return null;
    close();
    const token = openSeq;
    const openedAt = Date.now();
    hooks = hooks || {};
    const file = await BookLocal.bookFile(item);
    if (token !== openSeq) return null;
    if (!file) {
      if (hooks.onMissing) hooks.onMissing();
      return null;
    }

    const p = prefs();
    const state = {
      item: item,
      fontSize: p.font,
      flow: p.mode === 'scrolled' ? 'scrolled' : 'paginated',
      writing: p.writing || 'auto',
      lookupOn: true,
      view: null, book: null, closed: false,
      progressTimer: 0, lastPct: -1,
      audio: null, audioEl: null, cueIdx: -1, audioNavBusy: false,
      selBar: null, marksShown: new Set()
    };

    const layer = document.createElement('div');
    layer.className = 'book-reader fushi-reader';
    layer.setAttribute('role', 'dialog');
    layer.setAttribute('aria-modal', 'true');
    layer.setAttribute('aria-label', '沉浸阅读：' + item.title);
    const isText = item.ext === 'txt' || item.ext === 'md';
    const boundAudio = (data() ? data().audio : []).filter(function (a) { return a.book === item.hash; });
    layer.innerHTML =
      '<div class="book-reader-bar">' +
      '<button type="button" class="book-reader-btn book-reader-close" aria-label="关闭阅读器">‹ 返回</button>' +
      '<p class="book-reader-title">' + esc(item.title) +
      (item.author ? '<span>' + esc(item.author) + '</span>' : '') + '</p>' +
      '<div class="book-reader-actions">' +
      '<button type="button" class="book-reader-btn" data-fr-lookup aria-pressed="true" title="点词查词开关">查词</button>' +
      (isText ? '' : '<button type="button" class="book-reader-btn" data-fr-writing title="切换竖排 / 横排">' +
        (state.writing === 'vertical' ? '竖排' : state.writing === 'horizontal' ? '横排' : '排版') + '</button>') +
      '<button type="button" class="book-reader-btn" data-fr-speak title="朗读当前段落">朗读</button>' +
      (isText ? '' : '<button type="button" class="book-reader-btn" data-fr-marks aria-expanded="false">划线</button>') +
      (boundAudio.length || !isText ? '<button type="button" class="book-reader-btn" data-fr-audio aria-expanded="false">有声</button>' : '') +
      (isText ? '' : '<button type="button" class="book-reader-btn" data-book-toc aria-expanded="false">目录</button>') +
      '</div></div>' +
      '<div class="book-reader-stage">' +
      '<div class="book-reader-loading" role="status">正在打开…</div>' +
      (isText ? '<div class="book-reader-text" hidden></div>' : '') +
      (isText ? '' :
        '<button type="button" class="book-reader-nav book-reader-nav-prev" aria-label="上一页">‹</button>' +
        '<button type="button" class="book-reader-nav book-reader-nav-next" aria-label="下一页">›</button>') +
      '</div>' +
      (isText ? '' : '<aside class="book-reader-toc" hidden aria-label="目录"></aside>') +
      '<aside class="fushi-side-panel" hidden data-fr-marks-panel aria-label="划线笔记"></aside>' +
      '<aside class="fushi-side-panel" hidden data-fr-audio-panel aria-label="有声同步"></aside>' +
      '<div class="book-reader-foot">' +
      '<input type="range" class="book-reader-progress" min="0" max="1000" value="0" step="1" aria-label="阅读进度">' +
      '<span class="book-reader-pct">0%</span>' +
      '</div>';
    document.body.appendChild(layer);
    document.body.classList.add('book-reader-open');

    const stage = layer.querySelector('.book-reader-stage');
    const loading = layer.querySelector('.book-reader-loading');
    const slider = layer.querySelector('.book-reader-progress');
    const pctEl = layer.querySelector('.book-reader-pct');
    const tocPanel = layer.querySelector('.book-reader-toc');
    const tocButton = layer.querySelector('[data-book-toc]');
    const marksPanel = layer.querySelector('[data-fr-marks-panel]');
    const audioPanel = layer.querySelector('[data-fr-audio-panel]');
    const prevButton = layer.querySelector('.book-reader-nav-prev');
    const nextButton = layer.querySelector('.book-reader-nav-next');

    function tuneLayout() {
      const renderer = state.view && state.view.renderer;
      if (!renderer || state.closed) return;
      const wide = Math.min(Math.max(stage.clientWidth - 48, 320), 1100);
      renderer.setAttribute('max-inline-size', wide + 'px');
      renderer.setAttribute('max-block-size', Math.max(stage.clientHeight, 320) + 'px');
      const narrow = stage.clientWidth < 640;
      renderer.setAttribute('gap', narrow ? '5%' : '7%');
      renderer.setAttribute('margin', narrow ? '20px' : '40px');
    }
    const stageObserver = typeof ResizeObserver === 'function'
      ? new ResizeObserver(function () { tuneLayout(); }) : null;
    if (stageObserver) stageObserver.observe(stage);

    function restyle() {
      if (state.closed) return;
      if (state.view && state.view.renderer && typeof state.view.renderer.setStyles === 'function') {
        state.view.renderer.setStyles(bodyStyles(state.fontSize, state.writing));
      }
      const textEl = layer.querySelector('.book-reader-text');
      if (textEl) textEl.style.fontSize = state.fontSize + 'px';
    }
    function onTheme() { restyle(); }
    root.addEventListener('life:theme-change', onTheme);

    /* ---- 进度 ---- */
    function emitProgress(pct) {
      const value = Math.max(0, Math.min(100, Math.round(pct)));
      pctEl.textContent = value + '%';
      slider.value = String(Math.round(value * 10));
      if (value === state.lastPct) return;
      state.lastPct = value;
      clearTimeout(state.progressTimer);
      state.progressTimer = setTimeout(function () {
        state.progressTimer = 0;
        if (!state.closed && hooks.onProgress) hooks.onProgress(value);
      }, 2000);
    }

    /* ---- 翻页：滚轮 / 边缘轻点 / 键盘（与读书模块同交互） ---- */
    let wheelAcc = 0;
    let wheelLockUntil = 0;
    function onWheel(event) {
      if (state.closed || !state.view || state.flow !== 'paginated') return;
      if (event.ctrlKey) return;
      const doc = event.view && event.view.document;
      const sel = doc && doc.getSelection ? doc.getSelection() : null;
      if (sel && !sel.isCollapsed) return;
      const now = Date.now();
      if (now < wheelLockUntil) { event.preventDefault(); return; }
      let delta = Math.abs(event.deltaY) >= Math.abs(event.deltaX) ? event.deltaY : event.deltaX;
      if (event.deltaMode === 1) delta *= 33;
      else if (event.deltaMode === 2) delta *= stage.clientHeight;
      if (!delta) return;
      event.preventDefault();
      wheelAcc += delta;
      if (Math.abs(wheelAcc) < 60) return;
      const forward = wheelAcc > 0;
      wheelAcc = 0;
      wheelLockUntil = now + 350;
      if (forward) state.view.goRight(); else state.view.goLeft();
    }
    let tapStart = null;
    function hostPoint(event) {
      const win = event.view || root;
      let x = event.clientX, y = event.clientY, w = win;
      while (w && w !== root && w.frameElement) {
        const rect = w.frameElement.getBoundingClientRect();
        x += rect.left; y += rect.top;
        w = w.parent;
      }
      return { x: x, y: y };
    }
    function onTapDown(event) { tapStart = hostPoint(event); }
    function onTapUp(event) {
      if (!tapStart || state.closed) return;
      const point = hostPoint(event);
      const dx = point.x - tapStart.x;
      const dy = point.y - tapStart.y;
      tapStart = null;
      if (dx * dx + dy * dy > 100) return;
      const doc = event.view && event.view.document;
      const sel = doc && doc.getSelection ? doc.getSelection() : null;
      if (sel && !sel.isCollapsed) return;
      if (event.target && event.target.closest && event.target.closest('a, button, input, textarea, select, video, audio')) return;
      const rect = stage.getBoundingClientRect();
      if (point.y < rect.top || point.y > rect.bottom) return;
      const rel = (point.x - rect.left) / rect.width;
      // 点词查词优先：中间区域点词；两侧边缘翻页。
      if (state.lookupOn && rel >= 0.25 && rel <= 0.75 && doc && root.FushiDict) {
        const hit = wordAtPoint(doc, event.clientX, event.clientY);
        if (hit && hit.word) {
          lookupWord(hit, doc, point);
          return;
        }
      }
      if (state.flow !== 'paginated' || !state.view) return;
      if (rel < 0.25) state.view.goLeft();
      else if (rel > 0.75) state.view.goRight();
    }

    async function lookupWord(hit, doc, point) {
      // 逐级缩短候选：分词结果 → 点击位置起的串 → 整串（词典命中率优先）。
      const queries = [hit.word];
      if (hit.span && hit.span !== hit.word) queries.push(hit.span.slice(0, 12));
      for (let i = 0; i < queries.length; i += 1) {
        const res = await root.FushiDict.lookup(queries[i]);
        if (state.closed) return;
        if (res.results.length) {
          root.FushiDict.openPopup({
            text: queries[i], sentence: '', source: state.item.title,
            x: point.x, y: point.y
          });
          return;
        }
      }
      // 全部未命中也弹一次（提示可导入词典），用首个候选。
      root.FushiDict.openPopup({ text: queries[0], sentence: '', source: state.item.title, x: point.x, y: point.y });
    }

    /* ---- 选区动作条：查词 / 划线 / 朗读 / 翻译 ---- */
    function dismissSelBar() {
      if (state.selBar) { state.selBar.remove(); state.selBar = null; }
    }
    function showSelBar(doc) {
      dismissSelBar();
      const sel = doc.getSelection ? doc.getSelection() : null;
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;
      const text = sel.toString().trim();
      if (!text || text.length > 200) return;
      const range = sel.getRangeAt(0);
      const rects = range.getClientRects();
      if (!rects.length) return;
      const rect = rects[0];
      const point = hostPoint({ view: doc.defaultView, clientX: rect.left, clientY: rect.top });
      const bar = document.createElement('div');
      bar.className = 'fushi-selbar';
      bar.setAttribute('role', 'toolbar');
      bar.innerHTML =
        '<button type="button" data-sel-lookup>查词</button>' +
        (isText ? '' : '<button type="button" data-sel-mark>划线</button>') +
        '<button type="button" data-sel-speak>朗读</button>' +
        '<button type="button" data-sel-tr>翻译</button>';
      document.body.appendChild(bar);
      state.selBar = bar;
      const barRect = bar.getBoundingClientRect();
      let left = Math.max(8, Math.min(point.x, root.innerWidth - barRect.width - 8));
      let top = point.y - barRect.height - 8;
      if (top < 8) top = point.y + rect.height + 8;
      bar.style.left = left + 'px';
      bar.style.top = top + 'px';
      bar.querySelector('[data-sel-lookup]').addEventListener('click', function () {
        dismissSelBar();
        if (root.FushiDict) {
          root.FushiDict.openPopup({
            text: text.slice(0, 60), sentence: sentenceOf(range),
            source: state.item.title, x: point.x, y: point.y
          });
        }
      });
      const markBtn = bar.querySelector('[data-sel-mark]');
      if (markBtn) markBtn.addEventListener('click', function () {
        dismissSelBar();
        addMark(range, text);
      });
      bar.querySelector('[data-sel-speak]').addEventListener('click', function () {
        dismissSelBar();
        if (root.FushiDict) root.FushiDict.speak(text.slice(0, 200));
      });
      bar.querySelector('[data-sel-tr]').addEventListener('click', function () {
        dismissSelBar();
        if (root.LifeTranslate) root.LifeTranslate.openCard({ text: text.slice(0, 500) });
      });
    }

    /* ---- 划线 ---- */
    function bookMarks() {
      const d = data();
      return (d ? d.marks : []).filter(function (m) { return m.book === state.item.hash; });
    }
    function addMark(range, text) {
      if (!state.view) return;
      const contents = state.view.renderer.getContents();
      const hit = contents.filter(function (c) { return c.doc === range.startContainer.ownerDocument; })[0];
      if (!hit) return;
      const cfi = state.view.getCFI(hit.index, range);
      const d = data();
      if (!d) return;
      if (d.marks.some(function (m) { return m.book === state.item.hash && m.cfi === cfi; })) return;
      d.marks.push({
        book: state.item.hash, cfi: cfi,
        text: root.FushiRecord.lineText(text, 300), note: '',
        added: root.FushiRecord.dayKey(Date.now())
      });
      changed();
      state.view.addAnnotation({ value: cfi });
      renderMarksPanel();
      if (cfg && cfg.notice) cfg.notice('已划线，随日历文件同步');
    }
    function removeMark(cfi) {
      const d = data();
      if (!d) return;
      d.marks = d.marks.filter(function (m) { return !(m.book === state.item.hash && m.cfi === cfi); });
      changed();
      if (state.view) state.view.deleteAnnotation({ value: cfi });
      renderMarksPanel();
    }
    function restoreMarks() {
      if (!state.view) return;
      bookMarks().forEach(function (m) { state.view.addAnnotation({ value: m.cfi }); });
    }
    function renderMarksPanel() {
      if (!marksPanel) return;
      const marks = bookMarks();
      marksPanel.innerHTML =
        '<div class="fushi-side-head"><b>划线笔记</b><button type="button" class="expense-close" data-fr-marks-close aria-label="关闭划线">×</button></div>' +
        (marks.length ? marks.map(function (m) {
          return '<div class="fushi-mark-item">' +
            '<button type="button" class="fushi-mark-text" data-mark-goto="' + esc(m.cfi) + '">' + esc(m.text) + '</button>' +
            '<div class="fushi-mark-meta"><span>' + esc(m.added) + '</span>' +
            '<button type="button" data-mark-del="' + esc(m.cfi) + '">删除</button></div>' +
            '</div>';
        }).join('') : '<p class="fushi-side-empty">选中正文文字，点「划线」即可收藏句子；随日历文件同步。</p>');
      marksPanel.querySelector('[data-fr-marks-close]').addEventListener('click', function () { togglePanel(marksPanel, false); });
      marksPanel.querySelectorAll('[data-mark-goto]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          if (state.view) state.view.goTo(btn.getAttribute('data-mark-goto'));
          togglePanel(marksPanel, false);
        });
      });
      marksPanel.querySelectorAll('[data-mark-del]').forEach(function (btn) {
        btn.addEventListener('click', function () { removeMark(btn.getAttribute('data-mark-del')); });
      });
    }

    /* ---- 有声书同步（Sasayaki：cue 驱动翻页） ---- */
    function currentAudio() {
      const d = data();
      return (d ? d.audio : []).filter(function (a) { return a.book === state.item.hash; })[0] || null;
    }
    function tocLabelNow() {
      const loc = state.view && state.view.lastLocation;
      return (loc && loc.tocItem && loc.tocItem.label) || '';
    }
    async function gotoCueText(text) {
      if (!state.view || !state.book || state.audioNavBusy) return;
      state.audioNavBusy = true;
      try {
        // 1) 目录标签匹配（含去空白宽松匹配）
        const flat = flatToc(state.book.toc, []);
        const norm = function (s) { return String(s).replace(/\s+/g, ''); };
        let hit = flat.filter(function (t) { return norm(t.label) === norm(text); })[0] ||
          flat.filter(function (t) { return norm(t.label).indexOf(norm(text)) >= 0 || norm(text).indexOf(norm(t.label)) >= 0; })[0];
        if (hit && hit.href) { await state.view.goTo(hit.href); return; }
        // 2) 全文逐节定位
        const sections = state.book.sections || [];
        for (let i = 0; i < sections.length; i += 1) {
          if (state.closed || !state.audioEl || state.audioEl.paused) return;
          const section = sections[i];
          if (!section || !section.createDocument) continue;
          let doc = null;
          try { doc = await section.createDocument(); } catch (err) { continue; }
          const range = findTextRange(doc, text);
          if (range) {
            const cfi = state.view.getCFI(i, range);
            await state.view.goTo(cfi);
            return;
          }
        }
      } finally {
        state.audioNavBusy = false;
      }
    }
    function onAudioTime() {
      const audio = currentAudio();
      if (!audio || !state.audioEl) return;
      const t = state.audioEl.currentTime;
      let idx = -1;
      for (let i = 0; i < audio.cues.length; i += 1) {
        if (audio.cues[i].t <= t) idx = i; else break;
      }
      if (idx === state.cueIdx || idx < 0) return;
      state.cueIdx = idx;
      highlightCueRow(idx);
      gotoCueText(audio.cues[idx].c);
    }
    function highlightCueRow(idx) {
      if (!audioPanel) return;
      audioPanel.querySelectorAll('[data-cue-i]').forEach(function (row) {
        row.classList.toggle('is-active', Number(row.getAttribute('data-cue-i')) === idx);
      });
    }
    function stopAudio() {
      if (state.audioEl) {
        state.audioEl.pause();
        state.audioEl.removeAttribute('src');
        state.audioEl = null;
      }
      state.cueIdx = -1;
    }
    async function startAudio() {
      const audio = currentAudio();
      if (!audio || !root.BookLocal) return;
      if (state.audioEl) { state.audioEl.play().catch(function () { /* 自动播放受限 */ }); return; }
      const src = await root.BookLocal.mediaSrc(audio);
      if (state.closed) return;
      if (!src) { if (cfg && cfg.notice) cfg.notice('本机没有该音频文件，请在有声页重新导入', true); return; }
      const el = new Audio();
      el.src = src;
      el.addEventListener('timeupdate', onAudioTime);
      el.addEventListener('play', function () { renderAudioPanel(); });
      el.addEventListener('pause', function () { renderAudioPanel(); });
      state.audioEl = el;
      state.cueIdx = -1;
      el.play().catch(function () { /* 用户再点一次播放 */ });
      renderAudioPanel();
    }
    function renderAudioPanel() {
      if (!audioPanel) return;
      const audio = currentAudio();
      const playing = state.audioEl && !state.audioEl.paused;
      const hasSmil = !!(state.book && state.book.sections &&
        state.book.sections.some(function (s) { return s.mediaOverlay; }));
      let html =
        '<div class="fushi-side-head"><b>有声同步</b><button type="button" class="expense-close" data-fr-audio-close aria-label="关闭有声">×</button></div>';
      if (hasSmil) {
        html += '<div class="settings-actions"><button type="button" class="btn btn-sm btn-primary" data-fr-smil>播放书内自带音频</button></div>' +
          '<p class="settings-hint">这本 EPUB 自带逐句音频（media overlay），播放时自动高亮跟读。</p>';
      }
      if (!audio) {
        html += '<p class="fushi-side-empty">还没有绑定有声书。到「书架 → 导入书籍」同时选择音频文件（或在导入对话框补选音频），再回来标记同步点。</p>';
      } else {
        html += '<div class="fushi-audio-bar">' +
          '<button type="button" class="btn btn-sm btn-primary" data-fr-audio-toggle>' + (playing ? '⏸ 暂停' : '▶ 播放') + '</button>' +
          '<button type="button" class="btn btn-sm" data-fr-cue-add>＋ 标记当前位置</button>' +
          '</div>' +
          '<p class="settings-hint">' + esc(audio.title) + ' · 播放到同步点自动翻页；「标记当前位置」把当前章节记为同步点。</p>';
        html += audio.cues.length ? audio.cues.map(function (cue, i) {
          const mm = Math.floor(cue.t / 60); const ss = Math.floor(cue.t % 60);
          return '<div class="fushi-cue-row" data-cue-i="' + i + '">' +
            '<button type="button" class="fushi-cue-text" data-cue-seek="' + cue.t + '">' +
            '<span class="fushi-cue-time">' + mm + ':' + String(ss).padStart(2, '0') + '</span>' + esc(cue.c) + '</button>' +
            '<button type="button" class="fushi-cue-del" data-cue-del="' + i + '" aria-label="删除同步点">×</button>' +
            '</div>';
        }).join('') : '<p class="fushi-side-empty">还没有同步点：播放音频，在章节开头点「标记当前位置」。</p>';
      }
      audioPanel.innerHTML = html;
      audioPanel.querySelector('[data-fr-audio-close]').addEventListener('click', function () { togglePanel(audioPanel, false); });
      const smilBtn = audioPanel.querySelector('[data-fr-smil]');
      if (smilBtn) smilBtn.addEventListener('click', function () {
        if (state.view && state.view.startMediaOverlay) {
          state.view.startMediaOverlay();
          togglePanel(audioPanel, false);
        }
      });
      const toggleBtn = audioPanel.querySelector('[data-fr-audio-toggle]');
      if (toggleBtn) toggleBtn.addEventListener('click', function () {
        if (state.audioEl && !state.audioEl.paused) { state.audioEl.pause(); renderAudioPanel(); }
        else startAudio();
      });
      const addBtn = audioPanel.querySelector('[data-fr-cue-add]');
      if (addBtn) addBtn.addEventListener('click', function () {
        const a = currentAudio();
        if (!a || !state.audioEl) { if (cfg && cfg.notice) cfg.notice('先点播放，再标记同步点', true); return; }
        const label = tocLabelNow() || ('位置 ' + state.lastPct + '%');
        a.cues.push({ t: Math.round(state.audioEl.currentTime * 100) / 100, c: root.FushiRecord.lineText(label, 400) });
        a.cues.sort(function (x, y) { return x.t - y.t; });
        changed();
        renderAudioPanel();
      });
      audioPanel.querySelectorAll('[data-cue-seek]').forEach(function (btn) {
        btn.addEventListener('click', async function () {
          if (!state.audioEl) await startAudio();
          if (state.audioEl) {
            state.audioEl.currentTime = Number(btn.getAttribute('data-cue-seek'));
            state.cueIdx = -1;
            onAudioTime();
          }
        });
      });
      audioPanel.querySelectorAll('[data-cue-del]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          const a = currentAudio();
          if (!a) return;
          a.cues.splice(Number(btn.getAttribute('data-cue-del')), 1);
          changed();
          state.cueIdx = -1;
          renderAudioPanel();
        });
      });
    }

    /* ---- 面板开合 ---- */
    function togglePanel(panel, show) {
      if (!panel) return;
      const next = typeof show === 'boolean' ? show : panel.hidden;
      [tocPanel, marksPanel, audioPanel].forEach(function (other) {
        if (other && other !== panel) other.hidden = true;
      });
      panel.hidden = !next;
      const btn = panel === tocPanel ? tocButton :
        panel === marksPanel ? layer.querySelector('[data-fr-marks]') : layer.querySelector('[data-fr-audio]');
      if (btn) btn.setAttribute('aria-expanded', String(next));
      if (tocButton && panel !== tocPanel) tocButton.setAttribute('aria-expanded', 'false');
    }

    function onKey(event) {
      if (state.closed) return;
      if (event.key === 'Escape') {
        event.stopPropagation();
        event.preventDefault();
        back();
        return;
      }
      const target = event.target;
      if (target && target.closest && target.closest('input, textarea, select, .tr-card, .fushi-pop')) return;
      if (isText || !state.view) return;
      if (event.key === 'ArrowLeft' || event.key === 'PageUp') { event.preventDefault(); state.view.goLeft(); }
      else if (event.key === 'ArrowRight' || event.key === 'PageDown' || event.key === ' ') { event.preventDefault(); state.view.goRight(); }
    }
    document.addEventListener('keydown', onKey, true);

    function back() {
      if (state.closed) return;
      if (root.FushiDict && root.FushiDict.isPopupOpen()) { root.FushiDict.closePopup(); return; }
      if (root.LifeTranslate && root.LifeTranslate.dismissCard && root.LifeTranslate.dismissCard()) return;
      if (state.selBar) { dismissSelBar(); return; }
      if (tocPanel && !tocPanel.hidden) { togglePanel(tocPanel, false); return; }
      if (marksPanel && !marksPanel.hidden) { togglePanel(marksPanel, false); return; }
      if (audioPanel && !audioPanel.hidden) { togglePanel(audioPanel, false); return; }
      closeReader();
    }
    state.back = back;

    function closeReader() {
      if (state.closed) return;
      state.closed = true;
      // 阅读分钟打卡（首页「今日」口径；不足 1 分钟按 1 分钟计）。
      if (root.FushiSrs && root.FushiSrs.logMinutes) {
        root.FushiSrs.logMinutes('m', Math.max(1, (Date.now() - openedAt) / 60000));
      }
      if (state.progressTimer) {
        clearTimeout(state.progressTimer);
        state.progressTimer = 0;
        if (hooks.onProgress && state.lastPct >= 0) hooks.onProgress(state.lastPct);
      }
      stopAudio();
      if (root.speechSynthesis) { try { root.speechSynthesis.cancel(); } catch (err) { /* 忽略 */ } }
      dismissSelBar();
      if (root.FushiDict) root.FushiDict.closePopup();
      if (root.LifeTranslate && root.LifeTranslate.dismissCard) root.LifeTranslate.dismissCard();
      root.removeEventListener('life:theme-change', onTheme);
      document.removeEventListener('keydown', onKey, true);
      stage.removeEventListener('wheel', onWheel);
      if (stageObserver) stageObserver.disconnect();
      try { if (state.view) state.view.close(); } catch (err) { /* 已销毁 */ }
      try { if (state.book && typeof state.book.destroy === 'function') state.book.destroy(); } catch (err) { /* 忽略 */ }
      document.body.classList.remove('book-reader-open');
      layer.remove();
      if (current === state) current = null;
      if (hooks.onClose) hooks.onClose();
    }
    state.close = closeReader;
    current = state;

    /* ---- 工具栏 ---- */
    layer.querySelector('.book-reader-close').addEventListener('click', back);
    const lookupBtn = layer.querySelector('[data-fr-lookup]');
    lookupBtn.addEventListener('click', function () {
      state.lookupOn = !state.lookupOn;
      lookupBtn.setAttribute('aria-pressed', String(state.lookupOn));
      lookupBtn.classList.toggle('is-off', !state.lookupOn);
    });
    const writingBtn = layer.querySelector('[data-fr-writing]');
    if (writingBtn) writingBtn.addEventListener('click', function () {
      // auto → vertical → horizontal → auto 循环；写回偏好随 MD 同步。
      state.writing = state.writing === 'auto' ? 'vertical' : state.writing === 'vertical' ? 'horizontal' : 'auto';
      writingBtn.textContent = state.writing === 'vertical' ? '竖排' : state.writing === 'horizontal' ? '横排' : '自动';
      const d = data();
      if (d) { d.prefs.writing = state.writing; changed(); }
      restyle();
      // writing-mode 变化后需要重新分页：切 flow 触发 render，再调布局。
      if (state.view && state.view.renderer) {
        state.view.renderer.setAttribute('flow', state.flow);
        tuneLayout();
      }
    });
    layer.querySelector('[data-fr-speak]').addEventListener('click', function () {
      if (!root.FushiDict) return;
      let text = '';
      if (isText) {
        const textEl = layer.querySelector('.book-reader-text');
        text = (textEl.textContent || '').slice(0, 400);
      } else if (state.view && state.view.lastLocation && state.view.lastLocation.range) {
        const range = state.view.lastLocation.range;
        let el = range.startContainer;
        if (el && el.nodeType === 3) el = el.parentElement;
        while (el && !/^(P|DIV|LI|BODY)$/.test(el.tagName || '')) el = el.parentElement;
        text = ((el && el.textContent) || '').slice(0, 400);
      }
      if (text) root.FushiDict.speak(text);
      else if (cfg && cfg.notice) cfg.notice('没有可朗读的正文', true);
    });
    const marksBtn = layer.querySelector('[data-fr-marks]');
    if (marksBtn) marksBtn.addEventListener('click', function () {
      renderMarksPanel();
      togglePanel(marksPanel);
    });
    const audioBtn = layer.querySelector('[data-fr-audio]');
    if (audioBtn) audioBtn.addEventListener('click', function () {
      renderAudioPanel();
      togglePanel(audioPanel);
    });
    if (tocButton) tocButton.addEventListener('click', function () { togglePanel(tocPanel); });
    if (prevButton) prevButton.addEventListener('click', function () { if (state.view) state.view.goLeft(); });
    if (nextButton) nextButton.addEventListener('click', function () { if (state.view) state.view.goRight(); });
    if (tocPanel) tocPanel.addEventListener('click', function (event) {
      const btn = event.target.closest('[data-toc-href]');
      if (!btn || !state.view) return;
      const href = btn.getAttribute('data-toc-href');
      if (href) state.view.goTo(href);
      togglePanel(tocPanel, false);
    });
    slider.addEventListener('input', function () {
      const fraction = Number(slider.value) / 1000;
      pctEl.textContent = Math.round(fraction * 100) + '%';
      if (state.view) state.view.goToFraction(fraction);
      else if (isText) {
        const textEl = layer.querySelector('.book-reader-text');
        const max = textEl.scrollHeight - textEl.clientHeight;
        const frac = max > 0 ? fraction : 0;
        textEl.scrollTop = frac * max;
        savePos(item.hash, { fraction: frac });
        emitProgress(frac * 100);
      }
    });

    /* ---- iframe 正文事件绑定 ---- */
    function bindDoc(event) {
      const doc = event.detail && event.detail.doc;
      if (!doc) return;
      if (root.LifeTranslate && root.LifeTranslate.attachFrame) root.LifeTranslate.attachFrame(doc);
      doc.addEventListener('wheel', onWheel, { passive: false });
      doc.addEventListener('pointerdown', onTapDown, { passive: true });
      doc.addEventListener('pointerup', function (ev) {
        // 先让选区稳定（浏览器在 pointerup 后才完成选区），再决定动作条 / 点词 / 翻页。
        setTimeout(function () {
          if (state.closed) return;
          const sel = doc.getSelection ? doc.getSelection() : null;
          if (sel && !sel.isCollapsed) { showSelBar(doc); return; }
          dismissSelBar();
          onTapUp(ev);
        }, 10);
      }, { passive: true });
      doc.addEventListener('keydown', onKey, true);
      // 划线重绘：新 section 加载后恢复本书划线。
      restoreMarks();
    }

    try {
      if (isText) {
        const textEl = layer.querySelector('.book-reader-text');
        const raw = await file.text();
        if (state.closed || token !== openSeq) return null;
        if (item.ext === 'md' && root.marked && root.DOMPurify) {
          textEl.innerHTML = DOMPurify.sanitize(marked.parse(raw));
        } else {
          const pre = document.createElement('pre');
          pre.className = 'book-reader-pre';
          pre.textContent = raw;
          textEl.appendChild(pre);
        }
        textEl.style.fontSize = state.fontSize + 'px';
        loading.remove();
        textEl.hidden = false;
        const pos = readPos(item.hash);
        let restored = 0;
        if (pos && Number.isFinite(pos.fraction)) {
          const max = textEl.scrollHeight - textEl.clientHeight;
          if (max > 0) {
            restored = Math.min(1, Math.max(0, pos.fraction));
            textEl.scrollTop = restored * max;
          }
        }
        let textTimer = 0;
        textEl.addEventListener('scroll', function () {
          if (textTimer) return;
          textTimer = setTimeout(function () {
            textTimer = 0;
            if (state.closed) return;
            const max = textEl.scrollHeight - textEl.clientHeight;
            if (max <= 0) return;
            const fraction = textEl.scrollTop / max;
            savePos(item.hash, { fraction: fraction });
            emitProgress(fraction * 100);
          }, 200);
        }, { passive: true });
        textEl.addEventListener('pointerup', function () {
          setTimeout(function () {
            if (state.closed) return;
            const sel = root.getSelection ? root.getSelection() : null;
            if (sel && !sel.isCollapsed) showSelBar(textEl.ownerDocument);
            else dismissSelBar();
          }, 10);
        }, { passive: true });
        emitProgress(restored * 100);
        return state;
      }

      const { makeBook } = await BookLocal.loadFoliate();
      if (state.closed || token !== openSeq) return null;
      const book = await makeBook(file);
      if (state.closed || token !== openSeq) {
        try { if (typeof book.destroy === 'function') book.destroy(); } catch (err) { /* 忽略 */ }
        return null;
      }
      state.book = book;
      const view = document.createElement('foliate-view');
      state.view = view;
      stage.appendChild(view);
      stage.addEventListener('wheel', onWheel, { passive: false });
      view.addEventListener('load', bindDoc);
      view.addEventListener('relocate', function (event) {
        const detail = event.detail || {};
        const fraction = Number.isFinite(detail.fraction) ? detail.fraction : 0;
        const locator = detail.cfi || { fraction: fraction };
        savePos(item.hash, typeof locator === 'string' ? { cfi: locator } : locator);
        emitProgress((detail.fraction != null ? fraction : 0) * 100);
      });
      // 划线绘制：主题色高亮（Overlayer.highlight 由 draw 回调提供）。
      view.addEventListener('draw-annotation', function (event) {
        const detail = event.detail || {};
        if (detail.draw) {
          import('./vendor/foliate-js/overlayer.js').then(function (mod) {
            if (state.closed) return;
            detail.draw(mod.Overlayer.highlight, { color: cssVar('--accent', '#e26a8d') });
          }).catch(function () { /* 高亮失败不拦阅读 */ });
        }
      });
      view.addEventListener('show-annotation', function (event) {
        const detail = event.detail || {};
        const mark = bookMarks().filter(function (m) { return m.cfi === detail.value; })[0];
        if (!mark) return;
        if (root.confirm('删除这条划线？\n\n' + mark.text)) removeMark(mark.cfi);
      });
      await view.open(book);
      if (state.closed || token !== openSeq) {
        try { book.destroy(); } catch (err) { /* 忽略 */ }
        return null;
      }
      if (view.renderer) view.renderer.setAttribute('flow', state.flow);
      tuneLayout();
      restyle();
      if (tocPanel) {
        const html = tocButtons(book.toc, 0);
        tocPanel.innerHTML = html || '<p class="book-toc-empty">这本书没有目录</p>';
      }
      const pos = readPos(item.hash);
      const lastLocation = pos && (pos.cfi || Number.isFinite(pos.fraction))
        ? (pos.cfi || { fraction: pos.fraction }) : null;
      await view.init({ lastLocation: lastLocation, showTextStart: !lastLocation });
      if (state.closed || token !== openSeq) return null;
      loading.remove();
      restoreMarks();
      return state;
    } catch (err) {
      if (!state.closed) {
        loading.textContent = '打开失败：' + (err && err.message ? err.message : '文件可能已损坏或带 DRM');
        loading.classList.add('is-error');
      }
      return state;
    }
  }

  return {
    configure: configure,
    open: open,
    close: close,
    back: function () { if (current && current.back) current.back(); else close(); },
    isOpen: isOpen
  };
});
