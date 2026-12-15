/* book-reader.js —— 全屏阅读器（主题随网站主题色）
 *
 * EPUB/MOBI/AZW3/FB2/CBZ/PDF 走 foliate-js（首次打开才动态加载 vendor）；
 * TXT/MD 复用站点已有 marked + DOMPurify 渲染。
 * 外壳（工具栏/目录/进度条/字号面板）全部用站点 CSS 变量，无独立配色；
 * EPUB 正文通过 renderer.setStyles 注入站点字体与主题色，
 * 监听 life:theme-change（applyTheme 派发）即时重注入——切自定义色也同步变色。
 * 精确位置按设备存 localStorage；粗进度经 onProgress 回调交由 app.js 节流写 MD。
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.BookReader = api;
})(typeof window !== 'undefined' ? window : null, function (root) {
  'use strict';

  const POS_PREFIX = 'life.book.pos.';
  const PREF_KEY = 'life.book.reader';
  let current = null; // 单例：同时只开一本书
  let openSeq = 0; // open/close 序号：await 续体凭 token 判断自己是否已被新 open/close 作废

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  function prefs() {
    try { return JSON.parse(localStorage.getItem(PREF_KEY) || '{}') || {}; }
    catch (err) { return {}; }
  }
  function savePrefs(patch) {
    try { localStorage.setItem(PREF_KEY, JSON.stringify(Object.assign(prefs(), patch))); }
    catch (err) { /* 隐私模式 */ }
  }
  function readPos(hash) {
    try { return JSON.parse(localStorage.getItem(POS_PREFIX + hash) || 'null'); }
    catch (err) { return null; }
  }
  function savePos(hash, value) {
    try { localStorage.setItem(POS_PREFIX + hash, JSON.stringify(value)); }
    catch (err) { /* 隐私模式 */ }
  }
  function clearPos(hash) {
    try { localStorage.removeItem(POS_PREFIX + hash); } catch (err) { /* 忽略 */ }
  }

  function cssVar(name, fallback) {
    const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    return value || fallback;
  }

  /* EPUB 正文注入样式：站点字体 + 主题色。书籍自带花哨样式按 !important 压制，
   * 默认干净排版（正文颜色/底色/链接/选中态随主题）。 */
  function bodyStyles(fontSize) {
    const bg = cssVar('--bg', '#faf7f5');
    const text = cssVar('--text', '#2f2a2c');
    const ink = cssVar('--accent-ink', '#b24a68');
    const soft = cssVar('--accent-soft', '#fbeef2');
    const line = cssVar('--line', '#ece4e1');
    const font = cssVar('--font-sans', 'system-ui, sans-serif');
    return [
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
      'pre, code { background: ' + soft + ' !important; color: ' + text + ' !important; }'
    ].join('\n');
  }

  function tocButtons(toc, depth) {
    if (!Array.isArray(toc)) return '';
    return toc.map(function (item, index) {
      if (!item || !item.label) return '';
      const href = typeof item.href === 'string' ? item.href : '';
      return '<button type="button" class="book-toc-item" data-toc-href="' + esc(href) +
        '" style="--toc-depth:' + depth + '">' + esc(item.label) + '</button>' +
        tocButtons(item.subitems, depth + 1);
    }).join('');
  }

  function isOpen() { return !!current; }
  function close() { openSeq += 1; if (current) current.close(); }

  /* open(item, hooks)
   * hooks: { onProgress(pct), onCover(blob), onMissing(), onClose() }
   * item 是 book-record 条目；文件缺失时调 onMissing 并返回 null（书架层给重新下载入口）。 */
  async function open(item, hooks) {
    if (!root || !root.BookLocal || !item || !item.hash) return null;
    close();
    const token = openSeq; // close() 已递增；后续每个 await 之后校验，防止快速连点叠出两层阅读器
    hooks = hooks || {};
    const file = await BookLocal.bookFile(item);
    if (token !== openSeq) return null;
    if (!file) {
      if (hooks.onMissing) hooks.onMissing();
      return null;
    }

    const saved = prefs();
    const state = {
      item: item,
      fontSize: Number(saved.fontSize) >= 12 && Number(saved.fontSize) <= 32 ? Number(saved.fontSize) : 18,
      flow: saved.flow === 'scrolled' ? 'scrolled' : 'paginated',
      view: null,
      book: null,
      closed: false,
      progressTimer: 0,
      textTimer: 0,
      lastPct: -1
    };

    const layer = document.createElement('div');
    layer.className = 'book-reader';
    layer.setAttribute('role', 'dialog');
    layer.setAttribute('aria-modal', 'true');
    layer.setAttribute('aria-label', '阅读：' + item.title);
    const isText = item.ext === 'txt' || item.ext === 'md';
    layer.innerHTML =
      '<div class="book-reader-bar">' +
      '<button type="button" class="book-reader-btn book-reader-close" aria-label="关闭阅读器">‹ 书架</button>' +
      '<p class="book-reader-title">' + esc(item.title) +
      (item.author ? '<span>' + esc(item.author) + '</span>' : '') + '</p>' +
      '<div class="book-reader-actions">' +
      (isText ? '' :
        '<button type="button" class="book-reader-btn" data-book-toc aria-expanded="false" aria-label="目录">目录</button>') +
      '</div></div>' +
      '<div class="book-reader-stage">' +
      '<div class="book-reader-loading" role="status">正在打开…</div>' +
      (isText ? '<div class="book-reader-text" hidden></div>' : '') +
      (isText ? '' :
        '<button type="button" class="book-reader-nav book-reader-nav-prev" aria-label="上一页">‹</button>' +
        '<button type="button" class="book-reader-nav book-reader-nav-next" aria-label="下一页">›</button>') +
      '</div>' +
      (isText ? '' : '<aside class="book-reader-toc" hidden aria-label="目录"></aside>') +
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
    const prevButton = layer.querySelector('.book-reader-nav-prev');
    const nextButton = layer.querySelector('.book-reader-nav-next');

    /* 正文排版宽度随视口收放：滚动模式不再锁死 720px 窄栏（宽屏两侧大片留白）。
     * 翻页模式列宽上限也放宽，宽屏双栏更饱满；窄屏由 gap/margin 自适应。 */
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

    /* 鼠标滚轮翻页：paginator 只做了触屏滑动与方向键，桌面滚轮在 iframe 里只会
     * 露出截断的半页。这里在宿主与正文文档两层挂 wheel，累积阈值后整页切换；
     * 滚动模式完全不拦截，交给原生滚动。选中文本 / 缩放态不翻页。 */
    let wheelAcc = 0;
    let wheelLockUntil = 0;
    function onWheel(event) {
      if (state.closed || !state.view || state.flow !== 'paginated') return;
      if (event.ctrlKey) return; // 捏合 / Ctrl+滚轮是缩放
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
      wheelLockUntil = now + 350; // 惯性滚动收尾期间不再连翻
      if (forward) state.view.goRight(); else state.view.goLeft();
    }

    /* 点击左右边缘翻页（触屏轻点 / 鼠标点击都算），中间 50% 区域留给选字与链接。
     * pointer 位移超过 10px 视为划动 / 拖选，不触发翻页。
     * 正文在 iframe 里，clientX 是 iframe 视口坐标：必须用事件源窗口的
     * frameElement 偏移换算回宿主坐标，翻页模式的 iframe 本身比可视区宽。 */
    let tapStart = null;
    function hostPoint(event) {
      const win = event.view || root;
      let x = event.clientX, y = event.clientY, w = win;
      while (w && w !== root && w.frameElement) {
        const rect = w.frameElement.getBoundingClientRect();
        x += rect.left;
        y += rect.top;
        w = w.parent;
      }
      return { x: x, y: y };
    }
    function onTapDown(event) {
      tapStart = hostPoint(event);
    }
    function onTapUp(event) {
      if (!tapStart || state.closed || !state.view || state.flow !== 'paginated') return;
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
      if (point.x - rect.left < rect.width * 0.25) state.view.goLeft();
      else if (point.x - rect.left > rect.width * 0.75) state.view.goRight();
    }
    function bindNavDoc(event) {
      const doc = event.detail && event.detail.doc;
      if (!doc) return;
      // 翻译桥接先挂：快捷键命中时 stopImmediatePropagation，翻页键不受影响。
      if (root.LifeTranslate && root.LifeTranslate.attachFrame) root.LifeTranslate.attachFrame(doc);
      doc.addEventListener('wheel', onWheel, { passive: false });
      doc.addEventListener('pointerdown', onTapDown, { passive: true });
      doc.addEventListener('pointerup', onTapUp, { passive: true });
      doc.addEventListener('keydown', onKey, true);
    }

    function emitProgress(pct) {
      const value = Math.max(0, Math.min(100, Math.round(pct)));
      pctEl.textContent = value + '%';
      slider.value = String(Math.round(value * 10));
      if (value === state.lastPct) return;
      state.lastPct = value;
      // 粗进度节流：2 秒合并一次回调，app.js 侧再决定是否置脏。
      clearTimeout(state.progressTimer);
      state.progressTimer = setTimeout(function () {
        state.progressTimer = 0;
        if (!state.closed && hooks.onProgress) hooks.onProgress(value);
      }, 2000);
    }

    function restyle() {
      if (state.closed) return;
      if (state.view && state.view.renderer && typeof state.view.renderer.setStyles === 'function') {
        state.view.renderer.setStyles(bodyStyles(state.fontSize));
      }
      const textEl = layer.querySelector('.book-reader-text');
      if (textEl) textEl.style.fontSize = state.fontSize + 'px';
    }

    function onTheme() { restyle(); }
    root.addEventListener('life:theme-change', onTheme);

    function closeReader() {
      if (state.closed) return;
      state.closed = true;
      if (state.textTimer) {
        clearTimeout(state.textTimer);
        state.textTimer = 0;
      }
      if (state.progressTimer) {
        clearTimeout(state.progressTimer);
        state.progressTimer = 0;
        if (hooks.onProgress && state.lastPct >= 0) hooks.onProgress(state.lastPct);
      }
      root.removeEventListener('life:theme-change', onTheme);
      if (root.LifeTranslate && root.LifeTranslate.dismissCard) root.LifeTranslate.dismissCard();
      document.removeEventListener('keydown', onKey, true);
      stage.removeEventListener('wheel', onWheel);
      if (stageObserver) stageObserver.disconnect();
      try { if (state.view) state.view.close(); } catch (err) { /* 已销毁 */ }
      try { if (state.book && typeof state.book.destroy === 'function') state.book.destroy(); }
      catch (err) { /* 忽略 */ }
      document.body.classList.remove('book-reader-open');
      layer.remove();
      if (current === state) current = null;
      if (hooks.onClose) hooks.onClose();
    }
    state.close = closeReader;
    // 全站设置页「读书」栏目改字号 / 翻页模式时即时应用到打开中的书。
    state.setFontSize = function (value) {
      state.fontSize = Math.min(32, Math.max(12, Math.round(Number(value) || 18)));
      savePrefs({ fontSize: state.fontSize });
      restyle();
    };
    state.setFlow = function (value) {
      state.flow = value === 'scrolled' ? 'scrolled' : 'paginated';
      savePrefs({ flow: state.flow });
      if (state.view && state.view.renderer) {
        state.view.renderer.setAttribute('flow', state.flow);
      }
      tuneLayout();
    };
    current = state;

    // 安卓返回手势与 Esc 共用：翻译卡 / 气泡 → 目录 → 阅读器本体。
    function back() {
      if (state.closed) return;
      if (root.LifeTranslate && root.LifeTranslate.dismissCard && root.LifeTranslate.dismissCard()) return;
      if (tocPanel && !tocPanel.hidden) { toggleToc(false); return; }
      closeReader();
    }
    state.back = back;

    function onKey(event) {
      if (state.closed) return;
      if (event.key === 'Escape') {
        event.stopPropagation();
        event.preventDefault();
        back();
        return;
      }
      // 焦点在翻译卡片输入框等控件里时，方向键 / 空格留给控件本身，不翻页。
      const target = event.target;
      if (target && target.closest && target.closest('input, textarea, select, .tr-card')) return;
      if (isText || !state.view) return;
      if (event.key === 'ArrowLeft' || event.key === 'PageUp') { event.preventDefault(); state.view.goLeft(); }
      else if (event.key === 'ArrowRight' || event.key === 'PageDown' || event.key === ' ') { event.preventDefault(); state.view.goRight(); }
    }
    document.addEventListener('keydown', onKey, true);

    function toggleToc(show) {
      if (!tocPanel) return;
      const next = typeof show === 'boolean' ? show : tocPanel.hidden;
      tocPanel.hidden = !next;
      if (tocButton) tocButton.setAttribute('aria-expanded', String(next));
    }

    // × 与 Esc / 返回同层级：翻译卡 → 目录 → 关阅读器回书架。
    layer.querySelector('.book-reader-close').addEventListener('click', back);
    if (tocButton) tocButton.addEventListener('click', function () { toggleToc(); });
    if (prevButton) prevButton.addEventListener('click', function () { if (state.view) state.view.goLeft(); });
    if (nextButton) nextButton.addEventListener('click', function () { if (state.view) state.view.goRight(); });
    if (tocPanel) tocPanel.addEventListener('click', function (event) {
      const btn = event.target.closest('[data-toc-href]');
      if (!btn || !state.view) return;
      const href = btn.getAttribute('data-toc-href');
      if (href) state.view.goTo(href);
      toggleToc(false);
    });
    slider.addEventListener('input', function () {
      const fraction = Number(slider.value) / 1000;
      pctEl.textContent = Math.round(fraction * 100) + '%';
      if (state.view) state.view.goToFraction(fraction);
      else if (isText) {
        const textEl = layer.querySelector('.book-reader-text');
        const max = textEl.scrollHeight - textEl.clientHeight;
        // 短文本（不可滚动）不假装跳到 100%；拖动滑杆即真实阅读意图，直接落盘。
        const fraction = max > 0 ? Number(slider.value) / 1000 : 0;
        textEl.scrollTop = fraction * max;
        savePos(item.hash, { fraction: fraction });
        emitProgress(fraction * 100);
      }
    });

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
        textEl.addEventListener('scroll', function () {
          if (state.textTimer) return;
          state.textTimer = setTimeout(function () {
            state.textTimer = 0;
            // 关闭后定时器可能仍触发：detached 元素尺寸为 0，若不拦截会把进度覆写成 100%。
            if (state.closed) return;
            const max = textEl.scrollHeight - textEl.clientHeight;
            if (max <= 0) return; // 不可滚动的短文本没有位置可记，不落盘
            const fraction = textEl.scrollTop / max;
            savePos(item.hash, { fraction: fraction });
            emitProgress(fraction * 100);
          }, 200);
        }, { passive: true });
        // 按恢复位置报进度，不能报 0：快速关闭时 closeReader 的兜底 flush 会把 MD 粗进度清零。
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
      view.addEventListener('load', bindNavDoc);
      view.addEventListener('relocate', function (event) {
        const detail = event.detail || {};
        const fraction = Number.isFinite(detail.fraction) ? detail.fraction : 0;
        const locator = detail.cfi || { fraction: fraction };
        savePos(item.hash, typeof locator === 'string' ? { cfi: locator } : locator);
        emitProgress((detail.fraction != null ? fraction : 0) * 100);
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
      // PDF 首开补封面：导入时不解析 PDF（避免提前加载 pdf.js），这里顺带生成。
      if (!item.cover && item.ext === 'pdf' && typeof book.getCover === 'function' && hooks.onCover) {
        book.getCover().then(function (blob) {
          if (!state.closed && blob && hooks.onCover) hooks.onCover(blob);
        }).catch(function () { /* 封面失败不影响阅读 */ });
      }
      return state;
    } catch (err) {
      if (!state.closed) {
        loading.textContent = '打开失败：' + (err && err.message ? err.message : '文件可能已损坏或带 DRM');
        loading.classList.add('is-error');
      }
      return state;
    }
  }

  /* ---------------- 设置（渲染进全站设置页「读书」栏目） ---------------- */

  function renderSettingsPanel(container) {
    const saved = prefs();
    const fontSize = Number(saved.fontSize) >= 12 && Number(saved.fontSize) <= 32 ? Number(saved.fontSize) : 18;
    const flow = saved.flow === 'scrolled' ? 'scrolled' : 'paginated';
    container.innerHTML =
      '<section class="settings-section">' +
      '<h3>正文字号</h3>' +
      '<div class="np-set-row"><span><b>字号</b><small>EPUB / TXT / MD 正文的字号（12–32px）</small></span>' +
      '<span class="np-set-font"><input type="range" min="12" max="32" step="1" value="' + fontSize + '" data-book-fontsize aria-label="正文字号">' +
      '<output data-book-fontsize-out>' + fontSize + 'px</output></span></div>' +
      '</section>' +
      '<section class="settings-section">' +
      '<h3>翻页模式</h3>' +
      '<label class="np-set-row"><span><b>默认排版</b><small>EPUB / PDF 等分页书籍的阅读方式</small></span>' +
      '<select data-book-flow aria-label="翻页模式">' +
      '<option value="paginated"' + (flow === 'paginated' ? ' selected' : '') + '>翻页</option>' +
      '<option value="scrolled"' + (flow === 'scrolled' ? ' selected' : '') + '>滚动</option>' +
      '</select></label>' +
      '<p class="settings-hint">偏好存本机；书打开时修改立即生效。字体与主题色跟随全站「外观」设置。</p>' +
      '</section>';
    const sizeInput = container.querySelector('[data-book-fontsize]');
    sizeInput.addEventListener('input', function () {
      container.querySelector('[data-book-fontsize-out]').textContent = sizeInput.value + 'px';
      if (current && current.setFontSize) current.setFontSize(sizeInput.value);
      else savePrefs({ fontSize: Number(sizeInput.value) });
    });
    container.querySelector('[data-book-flow]').addEventListener('change', function (event) {
      if (current && current.setFlow) current.setFlow(event.target.value);
      else savePrefs({ flow: event.target.value });
    });
    return null;
  }

  return {
    open: open,
    close: close,
    back: function () { if (current && current.back) current.back(); else close(); },
    isOpen: isOpen,
    clearPos: clearPos,
    renderSettingsPanel: renderSettingsPanel
  };
});
