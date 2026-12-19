/* fushi-manga.js —— Fushi 漫画页：CBZ/ZIP 本地漫画导入 + 分页阅读（右起）+ 点词查词
 *
 * 原版漫画页 = 本地漫画 + Mihon 在线源 + OCR。网页端实现在线源不可行（JVM 扩展），
 * 这里做本地 CBZ/ZIP：解压图片列表（foliate zip.js），右起翻页 / 连续滚动，
 * 图片页无文字层时提供「整页 OCR 替代」：粘贴台词查词（与游戏页同链路）。
 * 进度（页号百分比）随 MD 保存；文件存 .ebooks 库。
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.FushiManga = api;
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

  function loadZipModule() {
    return import('./vendor/foliate-js/vendor/zip.js').then(function (mod) {
      mod.configure({ useWebWorkers: false });
      return mod;
    });
  }

  const IMG_RE = /\.(jpe?g|png|webp|gif|avif)$/i;

  async function pageEntries(item) {
    const bytes = await root.BookLocal.readFile(item.hash + '.' + item.ext);
    if (!bytes) return null;
    const mod = await loadZipModule();
    const reader = new mod.ZipReader(new mod.BlobReader(new Blob([bytes])));
    const entries = (await reader.getEntries())
      .filter(function (e) { return !e.directory && IMG_RE.test(e.filename); })
      .sort(function (a, b) { return a.filename.localeCompare(b.filename, 'en', { numeric: true }); });
    return { mod: mod, reader: reader, entries: entries };
  }

  /* ---------------- 漫画库页 ---------------- */

  function renderPage(box) {
    const d = data();
    const list = d ? d.manga : [];
    box.innerHTML =
      '<header class="fushi-page-title"><div class="fushi-page-title-row">' +
      '<h2>漫画</h2>' + (list.length ? '<span class="fushi-title-badge">' + list.length + '</span>' : '') +
      '</div><div class="fushi-page-actions">' +
      '<button type="button" class="fushi-import-fab" data-manga-import title="导入漫画" aria-label="导入漫画">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="4"/><path d="M12 8.5v7M8.5 12h7"/></svg></button>' +
      '</div></header>' +
      '<div class="fushi-notice-bar"><span>本地 CBZ / ZIP 漫画：右起翻页、连续滚动、进度同步。原版在线源（Mihon 扩展）与端上 OCR 模型网页端不可行；台词可粘贴到「查词」页。</span></div>' +
      '<input type="file" accept=".cbz,.zip" data-manga-file hidden>' +
      '<p class="settings-status" data-manga-status role="status" aria-live="polite"></p>' +
      (list.length ? '<div class="fushi-grid">' + list.map(function (item) {
        return '<div class="fushi-video-card">' +
          '<button type="button" class="fushi-book-cover fushi-manga-cover" data-manga-open="' + esc(item.hash) + '">' +
          '<span class="fushi-book-ext">CBZ</span></button>' +
          '<div class="fushi-video-meta"><b>' + esc(item.title) + '</b>' +
          '<small>' + item.pages + ' 页' + (item.progress ? ' · 读到 ' + item.progress + '%' : ' · 未读') + '</small>' +
          '<span class="fushi-progress"><span style="width:' + (item.progress || 0) + '%"></span></span></div>' +
          '<button type="button" class="fushi-row-del" data-manga-del="' + esc(item.hash) + '" aria-label="删除漫画">×</button>' +
          '</div>';
      }).join('') + '</div>' :
        '<div class="fushi-empty-hero"><p class="fushi-empty-title">还没有漫画</p>' +
        '<p>导入 CBZ / ZIP（内含 jpg / png / webp 页面图）。文件只存本机。</p>' +
        '<button type="button" class="btn btn-primary" data-manga-import-empty>导入漫画</button></div>');
    // 封面：第一页图异步补。
    list.forEach(async function (item) {
      const slot = box.querySelector('[data-manga-open="' + item.hash + '"]');
      if (!slot) return;
      try {
        const pack = await pageEntries(item);
        if (!pack || !pack.entries.length) return;
        const blob = await pack.entries[0].getData(new pack.mod.BlobWriter());
        await pack.reader.close();
        const url = URL.createObjectURL(blob);
        slot.style.backgroundImage = 'url("' + url + '")';
        slot.classList.add('has-cover');
        slot.addEventListener('life-cleanup', function () { URL.revokeObjectURL(url); });
      } catch (err) { /* 封面失败不拦库页 */ }
    });
    const fileInput = box.querySelector('[data-manga-file]');
    const status = box.querySelector('[data-manga-status]');
    function pick() { fileInput.click(); }
    box.querySelector('[data-manga-import]').addEventListener('click', pick);
    const emptyBtn = box.querySelector('[data-manga-import-empty]');
    if (emptyBtn) emptyBtn.addEventListener('click', pick);
    fileInput.addEventListener('change', async function () {
      const file = fileInput.files && fileInput.files[0];
      fileInput.value = '';
      if (!file) return;
      status.textContent = '正在导入 ' + file.name + '…';
      try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        const hash = (await cfg.hash(bytes)).slice(0, 16);
        const ext = (file.name.split('.').pop() || '').toLowerCase();
        if (d.manga.some(function (m) { return m.hash === hash; })) {
          status.textContent = '该漫画已导入过';
          return;
        }
        const mod = await loadZipModule();
        const reader = new mod.ZipReader(new mod.BlobReader(new Blob([bytes])));
        const entries = await reader.getEntries();
        const pages = entries.filter(function (e) { return !e.directory && IMG_RE.test(e.filename); }).length;
        await reader.close();
        if (!pages) throw new Error('压缩包里没有图片页面（支持 jpg / png / webp / gif / avif）');
        await root.BookLocal.saveFile(hash + '.' + ext, bytes, 'application/zip');
        d.manga.push({
          hash: hash, ext: ext,
          title: root.FushiRecord.lineText(file.name.replace(/\.[a-z0-9]+$/i, ''), 200),
          pages: pages, progress: 0, added: today()
        });
        changed();
        status.textContent = '已导入 ' + pages + ' 页';
        if (cfg.onClose) cfg.onClose();
      } catch (err) {
        status.textContent = '导入失败：' + (err.message || '未知错误');
      }
    });
    box.querySelectorAll('[data-manga-open]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        const item = d.manga.filter(function (m) { return m.hash === btn.getAttribute('data-manga-open'); })[0];
        if (item) open(item);
      });
    });
    box.querySelectorAll('[data-manga-del]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        const hash = btn.getAttribute('data-manga-del');
        const item = d.manga.filter(function (m) { return m.hash === hash; })[0];
        if (!item || !root.confirm('删除漫画「' + item.title + '」？本机文件一并删除。')) return;
        d.manga = d.manga.filter(function (m) { return m.hash !== hash; });
        changed();
        root.BookLocal.deleteFile(hash + '.' + item.ext).catch(function () { /* 忽略 */ });
        if (cfg.onClose) cfg.onClose();
      });
    });
    return null;
  }

  /* ---------------- 阅读器 ---------------- */

  let current = null;
  let openSeq = 0;

  function isOpen() { return !!current; }
  function close() { openSeq += 1; if (current) current.close(); }

  async function open(item) {
    close();
    const token = openSeq;
    const pack = await pageEntries(item);
    if (token !== openSeq) return null;
    if (!pack || !pack.entries.length) {
      notice('本机没有该漫画文件，请重新导入', true);
      return null;
    }
    const state = {
      item: item, pack: pack, page: 0, urls: [],
      mode: 'paged', rtl: true, closed: false
    };
    const total = pack.entries.length;
    state.page = Math.min(total - 1, Math.max(0, Math.round((item.progress || 0) / 100 * (total - 1))));

    const layer = document.createElement('div');
    layer.className = 'book-reader fushi-reader fushi-manga-reader';
    layer.setAttribute('role', 'dialog');
    layer.setAttribute('aria-modal', 'true');
    layer.setAttribute('aria-label', '漫画：' + item.title);
    layer.innerHTML =
      '<div class="book-reader-bar">' +
      '<button type="button" class="book-reader-btn book-reader-close" aria-label="关闭漫画">‹ 返回</button>' +
      '<p class="book-reader-title">' + esc(item.title) + '<span>' + total + ' 页</span></p>' +
      '<div class="book-reader-actions">' +
      '<button type="button" class="book-reader-btn" data-mg-rtl aria-pressed="true" title="右起（日漫）/ 左起">右起</button>' +
      '<button type="button" class="book-reader-btn" data-mg-mode title="翻页 / 连续滚动">翻页</button>' +
      '<button type="button" class="book-reader-btn" data-mg-lookup title="粘贴台词查词">查词</button>' +
      '</div></div>' +
      '<div class="fushi-manga-stage" data-mg-stage></div>' +
      '<div class="book-reader-foot">' +
      '<input type="range" class="book-reader-progress" min="0" max="' + Math.max(0, total - 1) + '" value="' + state.page + '" step="1" aria-label="页码">' +
      '<span class="book-reader-pct">' + (state.page + 1) + ' / ' + total + '</span>' +
      '</div>';
    document.body.appendChild(layer);
    document.body.classList.add('book-reader-open');
    const stage = layer.querySelector('[data-mg-stage]');
    const slider = layer.querySelector('.book-reader-progress');
    const pctEl = layer.querySelector('.book-reader-pct');

    async function pageUrl(index) {
      if (state.urls[index]) return state.urls[index];
      const blob = await pack.entries[index].getData(new pack.mod.BlobWriter());
      if (state.closed) return '';
      const url = URL.createObjectURL(blob);
      state.urls[index] = url;
      return url;
    }

    function persist() {
      const pct = total > 1 ? Math.round(state.page / (total - 1) * 100) : 100;
      if (item.progress !== pct) { item.progress = pct; changed(); }
    }

    async function paint() {
      if (state.closed) return;
      slider.value = String(state.page);
      pctEl.textContent = (state.page + 1) + ' / ' + total;
      if (state.mode === 'paged') {
        stage.classList.remove('is-scroll');
        stage.innerHTML = '<div class="fushi-manga-loading" role="status">加载中…</div>';
        const url = await pageUrl(state.page);
        if (state.closed || !url) return;
        stage.innerHTML =
          '<img class="fushi-manga-img" src="' + url + '" alt="第 ' + (state.page + 1) + ' 页">' +
          '<button type="button" class="fushi-manga-zone fushi-manga-prev" aria-label="上一页"></button>' +
          '<button type="button" class="fushi-manga-zone fushi-manga-next" aria-label="下一页"></button>';
        const prev = stage.querySelector('.fushi-manga-prev');
        const next = stage.querySelector('.fushi-manga-next');
        // 右起：右侧区域是「上一页」。
        const goPrev = function () { goto(state.page - 1); };
        const goNext = function () { goto(state.page + 1); };
        if (state.rtl) {
          prev.style.right = '0'; prev.style.left = 'auto';
          next.style.left = '0'; next.style.right = 'auto';
        }
        prev.addEventListener('click', goPrev);
        next.addEventListener('click', goNext);
        // 预取下一页
        if (state.page + 1 < total) pageUrl(state.page + 1);
      } else {
        stage.classList.add('is-scroll');
        stage.innerHTML = '<div class="fushi-manga-loading" role="status">加载全部页面…</div>';
        const frag = document.createDocumentFragment();
        for (let i = 0; i < total; i += 1) {
          if (state.closed) return;
          const url = await pageUrl(i);
          if (!url) return;
          const img = document.createElement('img');
          img.className = 'fushi-manga-img';
          img.src = url;
          img.loading = 'lazy';
          img.alt = '第 ' + (i + 1) + ' 页';
          img.setAttribute('data-mg-page', String(i));
          frag.appendChild(img);
        }
        stage.innerHTML = '';
        stage.appendChild(frag);
        const target = stage.querySelector('[data-mg-page="' + state.page + '"]');
        if (target) target.scrollIntoView({ block: 'start' });
        stage.addEventListener('scroll', onScroll, { passive: true });
      }
      persist();
    }

    let scrollTimer = 0;
    function onScroll() {
      if (scrollTimer || state.mode !== 'scroll') return;
      scrollTimer = setTimeout(function () {
        scrollTimer = 0;
        if (state.closed) return;
        const imgs = stage.querySelectorAll('[data-mg-page]');
        const top = stage.scrollTop + 40;
        let idx = 0;
        imgs.forEach(function (img) {
          if (img.offsetTop <= top) idx = Number(img.getAttribute('data-mg-page'));
        });
        if (idx !== state.page) { state.page = idx; slider.value = String(idx); pctEl.textContent = (idx + 1) + ' / ' + total; persist(); }
      }, 200);
    }

    function goto(index) {
      const next = Math.min(total - 1, Math.max(0, index));
      if (next === state.page && state.mode === 'paged') return;
      state.page = next;
      if (state.mode === 'paged') paint();
      else {
        const target = stage.querySelector('[data-mg-page="' + next + '"]');
        if (target) target.scrollIntoView({ block: 'start' });
      }
    }

    function onKey(event) {
      if (state.closed) return;
      if (event.key === 'Escape') { event.stopPropagation(); event.preventDefault(); closeReader(); return; }
      if (event.target && event.target.closest && event.target.closest('input, textarea, select, .fushi-pop')) return;
      const forward = state.rtl ? 'ArrowLeft' : 'ArrowRight';
      const back = state.rtl ? 'ArrowRight' : 'ArrowLeft';
      if (event.key === forward || event.key === 'PageDown' || event.key === ' ') { event.preventDefault(); goto(state.page + 1); }
      else if (event.key === back || event.key === 'PageUp') { event.preventDefault(); goto(state.page - 1); }
    }
    document.addEventListener('keydown', onKey, true);

    function closeReader() {
      if (state.closed) return;
      state.closed = true;
      persist();
      document.removeEventListener('keydown', onKey, true);
      stage.removeEventListener('scroll', onScroll);
      state.urls.forEach(function (url) { URL.revokeObjectURL(url); });
      try { pack.reader.close(); } catch (err) { /* 忽略 */ }
      document.body.classList.remove('book-reader-open');
      layer.remove();
      if (current === state) current = null;
      if (cfg.onClose) cfg.onClose();
    }
    state.close = closeReader;
    current = state;

    layer.querySelector('.book-reader-close').addEventListener('click', closeReader);
    const rtlBtn = layer.querySelector('[data-mg-rtl]');
    rtlBtn.addEventListener('click', function () {
      state.rtl = !state.rtl;
      rtlBtn.textContent = state.rtl ? '右起' : '左起';
      rtlBtn.setAttribute('aria-pressed', String(state.rtl));
      if (state.mode === 'paged') paint();
    });
    const modeBtn = layer.querySelector('[data-mg-mode]');
    modeBtn.addEventListener('click', function () {
      state.mode = state.mode === 'paged' ? 'scroll' : 'paged';
      modeBtn.textContent = state.mode === 'paged' ? '翻页' : '滚动';
      stage.removeEventListener('scroll', onScroll);
      paint();
    });
    layer.querySelector('[data-mg-lookup]').addEventListener('click', function () {
      const text = root.prompt('粘贴漫画台词（原版端上 OCR 网页端不可行）：');
      if (!text || !text.trim()) return;
      const clean = text.trim().slice(0, 300);
      const word = root.FushiVideo ? root.FushiVideo.pickWord(clean, 0) : clean.slice(0, 12);
      if (root.FushiSrs) root.FushiSrs.logLookup(clean);
      root.FushiDict.openPopup({
        text: word || clean.slice(0, 12), sentence: clean,
        source: item.title, x: root.innerWidth / 2 - 160, y: 120
      });
    });
    slider.addEventListener('input', function () { goto(Number(slider.value)); });
    paint();
    return state;
  }

  return {
    configure: configure,
    renderPage: renderPage,
    open: open,
    close: close,
    isOpen: isOpen
  };
});
