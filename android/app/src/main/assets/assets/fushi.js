/* fushi.js —— Fushi 沉浸学习模块外壳（界面结构对照原版 Fushi 3.4.2）
 *
 * 原版导航栏：首页 / 书架 / 漫画 / 视频 / 音乐 / 游戏 / 浏览 / 查词 / 复习 / 浏览器 / 设置。
 * 首页仪表盘（继续 · 今日 · 复习 · 最近添加 · 收藏），媒体库大标题 + 徽标 + 导入按钮，
 * 导入对话框（书籍/音频/字幕/封面 + 书名作者），复习牌组页 + 热力图，
 * 设置入口跳转全站设置「Fushi」栏目（全站只有日/月/年三个设置入口）。
 * 引擎复用：fushi-dict（查词）/ fushi-reader（阅读）/ fushi-video（播放）/
 * fushi-srs（制卡复习）/ fushi-manga（漫画）/ fushi-music（音乐）。
 * 数据随日历 MD「## Fushi」章节同步（fushi-record）；书架与读书模块共享。
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.LifeFushi = api;
})(typeof window !== 'undefined' ? window : null, function (root) {
  'use strict';

  let hooks = {};
  let overlay = null;
  let view = 'home';
  let lastFocus = null;
  let panelCleanup = null;
  const pageState = {}; // 各页临时 UI 状态（搜索词 / 选项卡），切页保留。

  function data() { return hooks.getData ? hooks.getData() : null; }
  function books() { return hooks.getBooks ? hooks.getBooks() : []; }
  function changed() { if (hooks.onChange) hooks.onChange(); }
  function notice(msg, isErr) { if (hooks.notice) hooks.notice(msg, isErr); }

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }
  function fmtSize(bytes) {
    if (!bytes) return '';
    if (bytes < 1048576) return Math.round(bytes / 1024) + ' KB';
    if (bytes < 1073741824) return (bytes / 1048576).toFixed(1) + ' MB';
    return (bytes / 1073741824).toFixed(2) + ' GB';
  }
  function today() { return root.FushiRecord.dayKey(Date.now()); }

  /* ---------------- 导航（对照原版侧栏） ---------------- */

  const NAV = [
    { id: 'home', label: '首页', icon: '<path d="M3 11.5 12 4l9 7.5"/><path d="M5.5 10.5V20h13v-9.5"/>' },
    { id: 'shelf', label: '书架', icon: '<path d="M4 5.5c2.7-1.2 5.3-1.2 8 0s5.3 1.2 8 0"/><path d="M4 5.5V18c2.7-1.2 5.3-1.2 8 0s5.3 1.2 8 0V5.5"/><path d="M12 5.5V18"/>' },
    { id: 'manga', label: '漫画', icon: '<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><path d="m7 15 3.2-4 2.6 3 1.8-2.2L18 15"/><circle cx="9" cy="8.6" r="1.1"/>' },
    { id: 'video', label: '视频', icon: '<rect x="3.5" y="5.5" width="17" height="13" rx="2.5"/><path d="M3.5 9h17M7 5.5 5.5 9M12 5.5 10.5 9M17 5.5 15.5 9"/>' },
    { id: 'music', label: '音乐', icon: '<path d="M9 18V6l10-2v11.5"/><circle cx="6.8" cy="18" r="2.4"/><circle cx="16.8" cy="15.5" r="2.4"/>' },
    { id: 'games', label: '游戏', icon: '<path d="M7 8h10a4.5 4.5 0 0 1 4.4 5.4l-.8 4A2.6 2.6 0 0 1 16 18.6L14.5 17h-5L8 18.6a2.6 2.6 0 0 1-4.6-1.2l-.8-4A4.5 4.5 0 0 1 7 8Z"/><path d="M8 11v3M6.5 12.5h3"/><circle cx="15.5" cy="11.6" r=".9"/><circle cx="17.6" cy="13.4" r=".9"/>' },
    { id: 'browse', label: '浏览', icon: '<circle cx="12" cy="12" r="8.5"/><path d="m15.5 8.5-2 5-5 2 2-5z"/>' },
    { id: 'lookup', label: '查词', icon: '<circle cx="10.5" cy="10.5" r="6"/><path d="m15 15 5 5"/>' },
    { id: 'review', label: '复习', icon: '<path d="M4 8h13l-3-3M20 16H7l3 3"/>' },
    { id: 'browser', label: '浏览器', icon: '<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.6 2.3 3.9 5.2 3.9 8.5s-1.3 6.2-3.9 8.5c-2.6-2.3-3.9-5.2-3.9-8.5s1.3-6.2 3.9-8.5Z"/>' },
    { id: 'settings', label: '设置', icon: '<path d="M5 7h14M5 12h14M5 17h14"/><circle cx="9" cy="7" r="1.8"/><circle cx="15" cy="12" r="1.8"/><circle cx="8" cy="17" r="1.8"/>' }
  ];

  function navIcon(item) {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + item.icon + '</svg>';
  }

  function init(options) {
    hooks = options || {};
    const shared = {
      getData: data, onChange: changed, notice: notice,
      hash: hooks.hash
    };
    if (root.FushiDict) root.FushiDict.configure(shared);
    if (root.FushiReader) root.FushiReader.configure(shared);
    if (root.FushiVideo) root.FushiVideo.configure(Object.assign({ onClose: function () { refresh(); } }, shared));
    if (root.FushiManga) root.FushiManga.configure(Object.assign({ onClose: function () { refresh(); } }, shared));
    if (root.FushiMusic) root.FushiMusic.configure(shared);
    if (root.FushiSrs) root.FushiSrs.configure(Object.assign({
      onStats: function () { updateBadges(); },
      onManageCards: function () { showView('cards'); },
      onReviewDeck: function (deck) { pageState.reviewDeck = deck; showView('review'); }
    }, shared));
  }

  /* ---------------- 外壳 ---------------- */

  function open() {
    if (overlay) { overlay.focus(); return; }
    lastFocus = document.activeElement;
    overlay = document.createElement('div');
    overlay.className = 'expense-modal fushi-modal';
    overlay.__hkClose = function () {
      if (root.FushiDict && root.FushiDict.isPopupOpen()) root.FushiDict.closePopup();
      if (root.FushiReader && root.FushiReader.isOpen()) root.FushiReader.close();
      if (root.FushiVideo && root.FushiVideo.isOpen()) root.FushiVideo.close();
      close();
    };
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', 'Fushi 沉浸学习');
    overlay.tabIndex = -1;
    const d = data();
    const collapsed = d && d.prefs.rail;
    overlay.innerHTML =
      '<div class="fushi-shell' + (collapsed ? ' rail-collapsed' : '') + '">' +
      '<nav class="fushi-rail" aria-label="Fushi 导航">' +
      '<div class="fushi-rail-top">' +
      '<button type="button" class="fushi-rail-toggle" data-fushi-rail-toggle aria-label="收起导航栏" title="收起 / 展开导航栏">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><path d="M4 7h16M4 12h10M4 17h16"/><path d="m19 10-3 2 3 2"/></svg></button>' +
      '<button type="button" class="fushi-rail-logo" data-fushi-close aria-label="关闭 Fushi" title="关闭 Fushi">🐾</button>' +
      '</div>' +
      NAV.map(function (item) {
        return '<button type="button" class="fushi-rail-item" data-fushi-nav="' + item.id +
          '" aria-selected="false" title="' + item.label + '">' +
          '<span class="fushi-rail-icon">' + navIcon(item) + '</span>' +
          '<span class="fushi-rail-label">' + item.label + '</span>' +
          '<span class="fushi-rail-badge" data-badge="' + item.id + '" hidden></span>' +
          '</button>';
      }).join('') +
      '</nav>' +
      '<div class="fushi-main" data-fushi-main></div>' +
      '</div>';
    document.body.appendChild(overlay);
    document.body.classList.add('modal-open');
    overlay.querySelector('[data-fushi-close]').addEventListener('click', close);
    overlay.querySelector('[data-fushi-rail-toggle]').addEventListener('click', function () {
      const shell = overlay.querySelector('.fushi-shell');
      shell.classList.toggle('rail-collapsed');
      const dd = data();
      if (dd) { dd.prefs.rail = shell.classList.contains('rail-collapsed'); changed(); }
    });
    overlay.querySelectorAll('[data-fushi-nav]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        const id = btn.getAttribute('data-fushi-nav');
        if (id === 'settings') { openSiteSettings(); return; }
        showView(id);
      });
    });
    document.addEventListener('keydown', onKey);
    root.addEventListener('hashchange', close);
    showView(view === 'settings' ? 'home' : view);
    overlay.focus();
  }

  function openSiteSettings() {
    if (hooks.openSettings) hooks.openSettings('fushi');
    else notice('请从主页面打开设置，进入「Fushi」栏目', true);
  }

  function close() {
    if (!overlay) return;
    if (panelCleanup) { panelCleanup(); panelCleanup = null; }
    document.removeEventListener('keydown', onKey);
    root.removeEventListener('hashchange', close);
    overlay.remove();
    overlay = null;
    if (!document.querySelector('.expense-modal')) document.body.classList.remove('modal-open');
    if (hooks.onClose) hooks.onClose();
    if (lastFocus && lastFocus.focus) lastFocus.focus();
    lastFocus = null;
  }

  function onKey(event) {
    if (event.key !== 'Escape') return;
    if (document.querySelector('.fushi-export-modal, .fushi-import-modal')) return;
    if (root.FushiDict && root.FushiDict.isPopupOpen()) return;
    event.preventDefault();
    back();
  }

  // 返回层级：查词弹窗 → 导入/导出弹窗 → 卡片浏览回复习 → 非首页回首页 → 关模块。
  function back() {
    if (!overlay) return false;
    if (root.FushiDict && root.FushiDict.isPopupOpen()) { root.FushiDict.closePopup(); return true; }
    const modal = document.querySelector('.fushi-import-modal, .fushi-export-modal');
    if (modal) { modal.remove(); return true; }
    if (view === 'cards') { showView('review'); return true; }
    if (view !== 'home') { showView('home'); return true; }
    close();
    return false;
  }

  function main() { return overlay ? overlay.querySelector('[data-fushi-main]') : null; }

  function showView(next) {
    if (panelCleanup) { panelCleanup(); panelCleanup = null; }
    view = next;
    if (!overlay) return;
    overlay.querySelectorAll('[data-fushi-nav]').forEach(function (btn) {
      const on = btn.getAttribute('data-fushi-nav') === next;
      btn.setAttribute('aria-selected', String(on));
      btn.classList.toggle('is-active', on);
    });
    const box = main();
    box.innerHTML = '';
    box.scrollTop = 0;
    if (next === 'home') renderHome(box);
    else if (next === 'shelf') renderShelf(box);
    else if (next === 'manga') panelCleanup = root.FushiManga ? root.FushiManga.renderPage(box) : missing(box, '漫画');
    else if (next === 'video') renderVideos(box);
    else if (next === 'music') panelCleanup = root.FushiMusic ? root.FushiMusic.renderPage(box) : missing(box, '音乐');
    else if (next === 'games') renderGames(box);
    else if (next === 'browse') renderBrowse(box);
    else if (next === 'lookup') renderLookup(box);
    else if (next === 'review') panelCleanup = root.FushiSrs.renderReview(box, pageState.reviewDeck || '');
    else if (next === 'cards') panelCleanup = root.FushiSrs.renderCards(box);
    else if (next === 'browser') renderBrowser(box);
    updateBadges();
  }

  function missing(box, label) {
    box.innerHTML = '<p class="fushi-side-empty">' + label + '组件未加载，请关闭模块后重新打开。</p>';
    return null;
  }

  function updateBadges() {
    if (!overlay) return;
    const d = data();
    const s = root.FushiSrs ? root.FushiSrs.stats() : { due: 0, total: 0 };
    const counts = {
      shelf: books().length,
      manga: d ? d.manga.length : 0,
      video: d ? d.videos.length : 0,
      music: d ? d.music.length : 0,
      games: d ? d.games.length : 0,
      review: s.due
    };
    overlay.querySelectorAll('[data-badge]').forEach(function (el) {
      const n = counts[el.getAttribute('data-badge')] || 0;
      el.textContent = String(n);
      el.hidden = !n;
    });
  }

  function refresh() {
    if (!overlay) return;
    updateBadges();
    if (view === 'home' || view === 'shelf' || view === 'video' || view === 'games' ||
        view === 'cards' || view === 'manga' || view === 'music') showView(view);
  }

  /* ---------------- 页头（原版：大标题 + 徽标 + 副选项卡 + 右上动作） ---------------- */

  function pageHead(title, badge, subTabs, activeTab, actions) {
    return '<header class="fushi-page-title">' +
      '<div class="fushi-page-title-row">' +
      '<h2>' + esc(title) + '</h2>' +
      (badge ? '<span class="fushi-title-badge">' + badge + '</span>' : '') +
      (subTabs && subTabs.length ? '<div class="fushi-subtabs" role="tablist">' + subTabs.map(function (tab) {
        return '<button type="button" class="fushi-subtab' + (tab.id === activeTab ? ' is-active' : '') +
          '" role="tab" aria-selected="' + (tab.id === activeTab) + '" data-fushi-subtab="' + tab.id + '">' + esc(tab.label) + '</button>';
      }).join('') + '</div>' : '') +
      '</div>' +
      '<div class="fushi-page-actions">' + (actions || '') + '</div>' +
      '</header>';
  }

  function importBtn(label) {
    return '<button type="button" class="fushi-import-fab" data-fushi-import title="' + esc(label) + '" aria-label="' + esc(label) + '">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="4"/><path d="M12 8.5v7M8.5 12h7"/></svg></button>';
  }

  /* ---------------- 首页仪表盘（原版：继续 / 今日 / 复习 / 最近添加 / 收藏） ---------------- */

  function renderHome(box) {
    const d = data();
    const s = root.FushiSrs ? root.FushiSrs.stats() : { total: 0, due: 0, todayNew: 0, todayReview: 0, todayLookup: 0, streak: 0 };
    const list = books();
    const reading = list.filter(function (b) { return b.progress > 0 && b.progress < 100; })
      .sort(function (a, b) { return (b.progress || 0) - (a.progress || 0); })[0] || list[0];
    const rec = (d && d.days[today()]) || { n: 0, r: 0, l: 0, m: 0, w: 0 };
    const recent = [];
    list.slice(-3).reverse().forEach(function (b) { recent.push({ kind: 'book', title: b.title, hash: b.hash, cover: b.cover, sub: '书籍' }); });
    if (d) {
      d.videos.slice(-2).reverse().forEach(function (v) { recent.push({ kind: 'video', title: v.title, hash: v.hash, sub: '视频' }); });
      d.manga.slice(-2).reverse().forEach(function (m) { recent.push({ kind: 'manga', title: m.title, hash: m.hash, sub: '漫画' }); });
      d.music.slice(-2).reverse().forEach(function (t) { recent.push({ kind: 'music', title: t.title, hash: t.hash, sub: '音乐' }); });
    }
    box.innerHTML =
      pageHead('首页', '', null, '', '') +
      '<div class="fushi-dash">' +
      '<section class="fushi-dash-card fushi-dash-continue">' +
      '<h3>继续</h3>' +
      (reading ?
        '<button type="button" class="fushi-continue-book" data-home-book="' + esc(reading.hash) + '">' +
        '<span class="fushi-book-cover fushi-continue-cover" data-cover="' + esc(reading.hash) + '"><span class="fushi-book-ext">' + esc((reading.ext || '').toUpperCase()) + '</span></span>' +
        '<span class="fushi-continue-meta"><b>' + esc(reading.title) + '</b>' +
        '<small>' + (reading.author ? esc(reading.author) + ' · ' : '') + (reading.progress ? '读到 ' + reading.progress + '%' : '未读') + '</small>' +
        '<span class="fushi-progress"><span style="width:' + (reading.progress || 0) + '%"></span></span>' +
        '</span></button>'
        : '<p class="fushi-side-empty">书架还是空的。到「书架」导入 EPUB 开始沉浸阅读。</p>') +
      '</section>' +
      '<section class="fushi-dash-card">' +
      '<h3>今日</h3>' +
      '<div class="fushi-kpis">' +
      '<span><b>' + (rec.m || 0) + '</b><small>阅读分钟</small></span>' +
      '<span><b>' + (rec.w || 0) + '</b><small>观看分钟</small></span>' +
      '<span><b>' + s.todayLookup + '</b><small>查词</small></span>' +
      '<span><b>' + s.todayNew + '</b><small>新卡</small></span>' +
      '<span><b>' + s.todayReview + '</b><small>复习</small></span>' +
      '</div>' +
      '<p class="fushi-dash-note">连续打卡 ' + s.streak + ' 天</p>' +
      '</section>' +
      '<section class="fushi-dash-card">' +
      '<h3>复习</h3>' +
      '<p class="fushi-dash-big">' + s.due + '<small> 张待复习</small></p>' +
      '<div class="settings-actions"><button type="button" class="btn btn-sm btn-primary" data-home-review>开始复习</button>' +
      '<button type="button" class="btn btn-sm" data-home-cards>浏览卡片</button></div>' +
      '</section>' +
      '<section class="fushi-dash-card fushi-dash-wide">' +
      '<h3>最近添加</h3>' +
      (recent.length ? '<div class="fushi-recent">' + recent.map(function (item) {
        return '<button type="button" class="fushi-recent-item" data-home-recent="' + item.kind + ':' + esc(item.hash) + '">' +
          '<span class="fushi-book-cover" ' + (item.kind === 'book' ? 'data-cover="' + esc(item.hash) + '"' : '') + '><span class="fushi-book-ext">' + esc(item.sub) + '</span></span>' +
          '<b>' + esc(item.title) + '</b><small>' + esc(item.sub) + '</small></button>';
      }).join('') + '</div>' : '<p class="fushi-side-empty">导入书籍 / 视频 / 漫画 / 音乐后会出现在这里。</p>') +
      '</section>' +
      '<section class="fushi-dash-card fushi-dash-wide">' +
      '<h3>收藏的词</h3>' +
      (d && d.favs.length ? '<div class="fushi-fav-chips">' + d.favs.slice(-12).reverse().map(function (f) {
        return '<button type="button" class="fushi-chip" data-home-fav="' + esc(f.w) + '">' + esc(f.w) +
          (f.r && f.r !== f.w ? '<small>' + esc(f.r) + '</small>' : '') + '</button>';
      }).join('') + '</div>' : '<p class="fushi-side-empty">查词弹窗里点 ☆ 收藏单词，收藏随日历文件同步。</p>') +
      '</section>' +
      '</div>';
    // 封面异步补
    box.querySelectorAll('[data-cover]').forEach(async function (slot) {
      const hash = slot.getAttribute('data-cover');
      const item = list.filter(function (b) { return b.hash === hash; })[0];
      if (!item || !item.cover || !root.BookLocal) return;
      const src = await root.BookLocal.coverSrc(item);
      if (!overlay || !src) return;
      slot.style.backgroundImage = 'url("' + src + '")';
      slot.classList.add('has-cover');
    });
    const continueBtn = box.querySelector('[data-home-book]');
    if (continueBtn) continueBtn.addEventListener('click', function () {
      const item = list.filter(function (b) { return b.hash === continueBtn.getAttribute('data-home-book'); })[0];
      if (item) openBook(item);
    });
    box.querySelector('[data-home-review]').addEventListener('click', function () { showView('review'); });
    box.querySelector('[data-home-cards]').addEventListener('click', function () { showView('cards'); });
    box.querySelectorAll('[data-home-recent]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        const parts = btn.getAttribute('data-home-recent').split(':');
        const kind = parts[0]; const hash = parts[1];
        const dd = data();
        if (kind === 'book') {
          const item = list.filter(function (b) { return b.hash === hash; })[0];
          if (item) openBook(item);
        } else if (kind === 'video') {
          const item = dd.videos.filter(function (v) { return v.hash === hash; })[0];
          if (item) root.FushiVideo.open(item);
        } else if (kind === 'manga') {
          const item = dd.manga.filter(function (m) { return m.hash === hash; })[0];
          if (item && root.FushiManga) root.FushiManga.open(item);
        } else if (kind === 'music') {
          showView('music');
        }
      });
    });
    box.querySelectorAll('[data-home-fav]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        pageState.lookupQuery = btn.getAttribute('data-home-fav');
        showView('lookup');
      });
    });
  }

  /* ---------------- 书架（原版：工具栏 + 书卡网格） ---------------- */

  function renderShelf(box) {
    const d = data();
    const layout = (d && d.prefs.layout) || 'grid';
    const query = pageState.shelfQuery || '';
    const sort = pageState.shelfSort || 'added';
    let list = books().slice();
    if (query) {
      const q = query.toLowerCase();
      list = list.filter(function (b) {
        return (b.title || '').toLowerCase().indexOf(q) >= 0 || (b.author || '').toLowerCase().indexOf(q) >= 0;
      });
    }
    if (sort === 'title') list.sort(function (a, b) { return a.title.localeCompare(b.title, 'ja'); });
    else if (sort === 'progress') list.sort(function (a, b) { return (b.progress || 0) - (a.progress || 0); });
    box.innerHTML =
      pageHead('书架', list.length || '', null, '', importBtn('导入书籍')) +
      '<div class="fushi-lib-toolbar">' +
      '<input type="search" class="fushi-lib-search" data-shelf-search placeholder="搜索书名 / 作者" value="' + esc(query) + '" aria-label="搜索书架">' +
      '<select data-shelf-sort aria-label="排序">' +
      '<option value="added"' + (sort === 'added' ? ' selected' : '') + '>最近添加</option>' +
      '<option value="title"' + (sort === 'title' ? ' selected' : '') + '>书名</option>' +
      '<option value="progress"' + (sort === 'progress' ? ' selected' : '') + '>阅读进度</option>' +
      '</select>' +
      '<div class="fushi-layout-toggle" role="group" aria-label="布局">' +
      ['grid', 'compact', 'list'].map(function (mode) {
        const labels = { grid: '网格', compact: '紧凑', list: '列表' };
        return '<button type="button" class="fushi-layout-btn' + (layout === mode ? ' is-active' : '') +
          '" data-shelf-layout="' + mode + '" aria-pressed="' + (layout === mode) + '">' + labels[mode] + '</button>';
      }).join('') +
      '</div></div>' +
      '<p class="settings-status" data-shelf-status role="status" aria-live="polite"></p>' +
      (list.length ?
        '<div class="fushi-grid fushi-layout-' + layout + '">' + list.map(function (item) {
          return '<button type="button" class="fushi-book" data-fushi-book="' + esc(item.hash) + '">' +
            '<span class="fushi-book-cover" data-cover="' + esc(item.hash) + '"><span class="fushi-book-ext">' + esc(item.ext.toUpperCase()) + '</span></span>' +
            '<span class="fushi-book-info">' +
            '<span class="fushi-book-title">' + esc(item.title) + '</span>' +
            '<span class="fushi-book-meta">' + (item.author ? esc(item.author) + ' · ' : '') +
            (item.progress ? item.progress + '%' : '未读') + (item.size ? ' · ' + fmtSize(item.size) : '') + '</span>' +
            '<span class="fushi-progress"><span style="width:' + (item.progress || 0) + '%"></span></span>' +
            '</span></button>';
        }).join('') + '</div>' :
        '<div class="fushi-empty-hero"><p class="fushi-empty-title">书架还是空的</p>' +
        '<p>导入 EPUB / PDF / TXT 等电子书开始沉浸阅读；与「读书」模块共享书架和进度。</p>' +
        '<button type="button" class="btn btn-primary" data-shelf-import-empty>导入书籍</button></div>');
    box.querySelectorAll('[data-cover]').forEach(async function (slot) {
      const item = list.filter(function (b) { return b.hash === slot.getAttribute('data-cover'); })[0];
      if (!item || !item.cover || !root.BookLocal) return;
      const src = await root.BookLocal.coverSrc(item);
      if (!overlay || !src) return;
      slot.style.backgroundImage = 'url("' + src + '")';
      slot.classList.add('has-cover');
    });
    const search = box.querySelector('[data-shelf-search]');
    let searchTimer = 0;
    search.addEventListener('input', function () {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(function () {
        pageState.shelfQuery = search.value.trim();
        const at = search.selectionStart;
        showView('shelf');
        const next = main().querySelector('[data-shelf-search]');
        next.focus();
        try { next.setSelectionRange(at, at); } catch (err) { /* search 类型不支持时忽略 */ }
      }, 250);
    });
    box.querySelector('[data-shelf-sort]').addEventListener('change', function (event) {
      pageState.shelfSort = event.target.value;
      showView('shelf');
    });
    box.querySelectorAll('[data-shelf-layout]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        const dd = data();
        if (dd) { dd.prefs.layout = btn.getAttribute('data-shelf-layout'); changed(); }
        showView('shelf');
      });
    });
    box.querySelector('[data-fushi-import]').addEventListener('click', function () { bookImportDialog(box); });
    const emptyBtn = box.querySelector('[data-shelf-import-empty]');
    if (emptyBtn) emptyBtn.addEventListener('click', function () { bookImportDialog(box); });
    box.querySelectorAll('[data-fushi-book]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        const item = books().filter(function (b) { return b.hash === btn.getAttribute('data-fushi-book'); })[0];
        if (item) openBook(item);
      });
    });
  }

  function openBook(item) {
    root.FushiReader.open(item, {
      onProgress: function (pct) {
        if (item.progress !== pct) { item.progress = pct; changed(); }
      },
      onMissing: function () { notice('本机没有这本书的文件，请重新导入', true); },
      onClose: function () { refresh(); }
    });
  }

  /* ---------------- 导入对话框（原版：选择书籍/音频/字幕/封面 + 书名作者） ---------------- */

  function importDialog(opts) {
    const layer = document.createElement('div');
    layer.className = 'expense-modal fushi-import-modal';
    layer.setAttribute('role', 'dialog');
    layer.setAttribute('aria-modal', 'true');
    layer.setAttribute('aria-label', opts.title);
    layer.innerHTML =
      '<div class="expense-sheet fushi-import-sheet">' +
      '<div class="settings-top"><h2>' + esc(opts.title) + '</h2>' +
      '<button type="button" class="expense-close" data-imp-close aria-label="关闭">×</button></div>' +
      '<div class="fushi-import-body">' +
      opts.rows.map(function (row) {
        return '<div class="fushi-import-row">' +
          '<button type="button" class="btn btn-sm" data-imp-pick="' + row.id + '">' + esc(row.label) + '</button>' +
          '<span class="fushi-import-name" data-imp-name="' + row.id + '">未选择</span>' +
          '<input type="file" accept="' + row.accept + '" data-imp-file="' + row.id + '" hidden>' +
          '</div>';
      }).join('') +
      (opts.fields || []).map(function (field) {
        if (field.options) {
          return '<label class="fushi-import-field"><span>' + esc(field.label) + '</span>' +
            '<select data-imp-field="' + field.id + '">' + field.options.map(function (op) {
              return '<option value="' + esc(op.value) + '"' + (op.selected ? ' selected' : '') + '>' + esc(op.label) + '</option>';
            }).join('') + '</select></label>';
        }
        return '<label class="fushi-import-field"><span>' + esc(field.label) + '</span>' +
          '<input type="text" data-imp-field="' + field.id + '" value="' + esc(field.value || '') + '" placeholder="' + esc(field.placeholder || '') + '"></label>';
      }).join('') +
      '<p class="settings-status" data-imp-status role="status" aria-live="polite"></p>' +
      '<div class="settings-actions fushi-import-actions">' +
      '<button type="button" class="btn btn-primary" data-imp-ok>导入</button>' +
      '<button type="button" class="btn" data-imp-cancel>取消</button>' +
      '</div></div></div>';
    document.body.appendChild(layer);
    const picked = {};
    function dismiss() { layer.remove(); }
    layer.querySelector('[data-imp-close]').addEventListener('click', dismiss);
    layer.querySelector('[data-imp-cancel]').addEventListener('click', dismiss);
    layer.addEventListener('click', function (event) { if (event.target === layer) dismiss(); });
    opts.rows.forEach(function (row) {
      const input = layer.querySelector('[data-imp-file="' + row.id + '"]');
      layer.querySelector('[data-imp-pick="' + row.id + '"]').addEventListener('click', function () { input.click(); });
      input.addEventListener('change', function () {
        const file = input.files && input.files[0];
        picked[row.id] = file || null;
        layer.querySelector('[data-imp-name="' + row.id + '"]').textContent = file ? file.name : '未选择';
        if (row.id === opts.mainRow && file) {
          const titleField = layer.querySelector('[data-imp-field="title"]');
          if (titleField && !titleField.value) {
            titleField.value = file.name.replace(/\.[a-z0-9]+$/i, '');
          }
          if (opts.autoPair) opts.autoPair(picked, layer);
        }
      });
    });
    layer.querySelector('[data-imp-ok]').addEventListener('click', async function () {
      const status = layer.querySelector('[data-imp-status]');
      const fields = {};
      layer.querySelectorAll('[data-imp-field]').forEach(function (el) {
        fields[el.getAttribute('data-imp-field')] = el.value;
      });
      if (opts.required && !picked[opts.mainRow]) {
        status.textContent = '请先选择' + opts.rows[0].label.replace(/^选择/, '');
        return;
      }
      status.textContent = '正在导入…';
      try {
        const msg = await opts.onImport(picked, fields, function (text) { status.textContent = text; });
        dismiss();
        if (msg) notice(msg);
        refresh();
      } catch (err) {
        status.textContent = '导入失败：' + (err.message || '未知错误');
      }
    });
    return layer;
  }

  function bookImportDialog(box) {
    const d = data();
    importDialog({
      title: '导入书籍',
      mainRow: 'book',
      required: true,
      rows: [
        { id: 'book', label: '选择书籍文件', accept: '.epub,.pdf,.mobi,.azw3,.fb2,.cbz,.txt,.md' },
        { id: 'audio', label: '选择有声书音频（可选）', accept: '.mp3,.m4a,.aac,.flac,.ogg,.opus,.wav,.webm' },
        { id: 'sub', label: '选择字幕（可选）', accept: '.srt,.vtt,.ass' }
      ],
      fields: [
        { id: 'title', label: '书名', placeholder: '默认取文件元数据 / 文件名' },
        { id: 'author', label: '作者', placeholder: '可选' }
      ],
      onImport: async function (picked, fields, progress) {
        // 先算书籍哈希：重复导入时也要能把随附音频绑定到已在架的书。
        const bookBytes = new Uint8Array(await picked.book.arrayBuffer());
        const bookHash = (await hooks.hash(bookBytes)).slice(0, 16);
        let item = books().filter(function (b) { return b.hash === bookHash; })[0] || null;
        const dup = !!item;
        if (!item) {
          const known = new Set(books().map(function (b) { return b.hash; }));
          const res = await root.BookLocal.importFiles([picked.book], known, function (done, total, label) {
            progress(label ? '正在导入：' + label : '正在导入…');
          });
          if (res.failed.length) throw new Error(res.failed[0].error || '文件无法解析');
          if (!res.added.length) throw new Error('导入失败：文件无法解析');
          item = res.added[0];
          if (fields.title) item.title = root.FushiRecord.lineText(fields.title, 200);
          if (fields.author) item.author = root.FushiRecord.lineText(fields.author, 120);
          if (hooks.addBook) hooks.addBook(item);
        }
        // 有声书音频：入库并绑定这本书（书重复时同样绑定）。
        if (picked.audio && d) {
          const bytes = new Uint8Array(await picked.audio.arrayBuffer());
          const hash = (await hooks.hash(bytes)).slice(0, 16);
          const ext = (picked.audio.name.split('.').pop() || '').toLowerCase();
          await root.BookLocal.saveFile(hash + '.' + ext, bytes, root.BookLocal.BOOK_MIME[ext]);
          const hit = d.audio.filter(function (a) { return a.hash === hash; })[0];
          if (hit) hit.book = item.hash;
          else {
            d.audio.push({
              hash: hash, ext: ext,
              title: root.FushiRecord.lineText(picked.audio.name.replace(/\.[a-z0-9]+$/i, ''), 200),
              book: item.hash, cues: [], added: today()
            });
          }
        }
        changed();
        if (dup) return picked.audio ? '该书已在书架，音频已绑定《' + item.title + '》' : '该书已在书架（跳过重复）';
        return '已入架《' + item.title + '》' + (picked.audio ? '，有声书已绑定' : '');
      }
    });
    void box;
  }

  /* ---------------- 视频（原版：媒体库/在线 选项卡 + 首页/系列/全部视频） ---------------- */

  function renderVideos(box) {
    const d = data();
    const list = d ? d.videos : [];
    const tab = pageState.videoTab || 'home';
    const seriesNames = [];
    list.forEach(function (v) {
      if (v.series && seriesNames.indexOf(v.series) < 0) seriesNames.push(v.series);
    });
    let body = '';
    if (tab === 'series') {
      body = seriesNames.length ? seriesNames.map(function (name) {
        const items = list.filter(function (v) { return v.series === name; });
        return '<section class="fushi-series-group"><h3>' + esc(name) + ' <small>' + items.length + ' 个视频</small></h3>' +
          videoGrid(items) + '</section>';
      }).join('') : '<p class="fushi-side-empty">还没有系列。导入视频时填写「系列」即可按作品分组。</p>';
    } else if (tab === 'servers') {
      body = '<div class="fushi-empty-hero"><p class="fushi-empty-title">媒体服务器</p>' +
        '<p>原版支持 Jellyfin / Emby / Plex / Audiobookshelf。网页版受浏览器跨域限制，请把这些服务的视频下载到本地后从「全部视频」导入；有声书服务器同理走「书架 → 导入 → 音频」。</p></div>';
    } else {
      const items = tab === 'all' ? list : list.slice(-8).reverse();
      body = items.length ?
        (tab === 'home' ? '<h3 class="fushi-section-title">最近添加</h3>' : '') + videoGrid(items) :
        '<div class="fushi-empty-hero"><p class="fushi-empty-title">还没有视频</p>' +
        '<p>导入本地视频 + SRT / VTT / ASS 字幕：点字幕词即查、整句制卡、单句循环、句末自动暂停精听。</p>' +
        '<button type="button" class="btn btn-primary" data-video-import-empty>导入视频</button></div>';
    }
    box.innerHTML =
      pageHead('视频', list.length || '', [
        { id: 'home', label: '首页' }, { id: 'series', label: '系列' },
        { id: 'all', label: '全部视频' }, { id: 'servers', label: '媒体服务器' }
      ], tab, importBtn('导入视频')) +
      '<div class="fushi-notice-bar"><span>字幕点词即查 · 整句制卡 · 单句 / A-B 循环 · 句末自动暂停。视频文件只存本机，不随日历文件上传。</span></div>' +
      body;
    box.querySelectorAll('[data-fushi-subtab]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        pageState.videoTab = btn.getAttribute('data-fushi-subtab');
        showView('video');
      });
    });
    box.querySelector('[data-fushi-import]').addEventListener('click', videoImportDialog);
    const emptyBtn = box.querySelector('[data-video-import-empty]');
    if (emptyBtn) emptyBtn.addEventListener('click', videoImportDialog);
    box.querySelectorAll('[data-fushi-video]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        const item = d.videos.filter(function (v) { return v.hash === btn.getAttribute('data-fushi-video'); })[0];
        if (item) root.FushiVideo.open(item);
      });
    });
    box.querySelectorAll('[data-fushi-video-del]').forEach(function (btn) {
      btn.addEventListener('click', function (event) {
        event.stopPropagation();
        const hash = btn.getAttribute('data-fushi-video-del');
        const item = d.videos.filter(function (v) { return v.hash === hash; })[0];
        if (!item || !root.confirm('删除视频「' + item.title + '」？本机视频文件与字幕一并删除。')) return;
        d.videos = d.videos.filter(function (v) { return v.hash !== hash; });
        changed();
        root.BookLocal.deleteFile(hash + '.' + item.ext).catch(function () { /* 忽略 */ });
        if (item.sub) root.BookLocal.deleteFile(item.sub).catch(function () { /* 忽略 */ });
        refresh();
      });
    });
  }

  function videoGrid(items) {
    return '<div class="fushi-grid fushi-video-grid">' + items.map(function (item) {
      return '<div class="fushi-video-card">' +
        '<button type="button" class="fushi-video-thumb" data-fushi-video="' + esc(item.hash) + '">' +
        '<span class="fushi-video-ext">' + esc(item.ext.toUpperCase()) + '</span>' +
        '<span class="fushi-play-glyph">▶</span>' +
        (item.progress ? '<span class="fushi-progress"><span style="width:' + Math.min(100, Math.round(item.progress / 6)) + '%"></span></span>' : '') +
        '</button>' +
        '<div class="fushi-video-meta"><b>' + esc(item.title) + '</b>' +
        '<small>' + (item.series ? esc(item.series) + ' · ' : '') + fmtSize(item.size) +
        (item.sub ? ' · 有字幕' : ' · 无字幕') + '</small></div>' +
        '<button type="button" class="fushi-row-del" data-fushi-video-del="' + esc(item.hash) + '" aria-label="删除视频">×</button>' +
        '</div>';
    }).join('') + '</div>';
  }

  function videoImportDialog() {
    const d = data();
    importDialog({
      title: '导入视频',
      mainRow: 'video',
      required: true,
      rows: [
        { id: 'video', label: '选择视频文件', accept: '.mp4,.webm,.mov,.m4v,.mkv' },
        { id: 'sub', label: '选择字幕（可选）', accept: '.srt,.vtt,.ass' }
      ],
      fields: [
        { id: 'title', label: '标题', placeholder: '默认取文件名' },
        { id: 'series', label: '系列（可选）', placeholder: '按作品分组，如 葬送のフリーレン' }
      ],
      autoPair: function (picked, layer) {
        // 原版行为：自动找同名字幕——网页端无法扫目录，提示用户手动选。
        if (!picked.sub) {
          const nameEl = layer.querySelector('[data-imp-name="sub"]');
          nameEl.textContent = '未选择（建议选同名 .srt / .ass）';
        }
      },
      onImport: async function (picked, fields) {
        const bytes = new Uint8Array(await picked.video.arrayBuffer());
        const hash = (await hooks.hash(bytes)).slice(0, 16);
        const ext = (picked.video.name.split('.').pop() || '').toLowerCase();
        if (d.videos.some(function (v) { return v.hash === hash; })) return '该视频已导入过';
        await root.BookLocal.saveFile(hash + '.' + ext, bytes, root.BookLocal.BOOK_MIME[ext]);
        let subName = '';
        if (picked.sub) {
          const subBytes = new Uint8Array(await picked.sub.arrayBuffer());
          const subHash = (await hooks.hash(subBytes)).slice(0, 16);
          const subExt = (picked.sub.name.split('.').pop() || '').toLowerCase();
          subName = subHash + '.' + subExt;
          await root.BookLocal.saveFile(subName, subBytes, root.BookLocal.BOOK_MIME[subExt]);
        }
        d.videos.push({
          hash: hash, ext: ext,
          title: root.FushiRecord.lineText(fields.title || picked.video.name.replace(/\.[a-z0-9]+$/i, ''), 200),
          series: root.FushiRecord.lineText(fields.series || '', 120),
          size: bytes.length, sub: subName, offset: 0, progress: 0, added: today()
        });
        changed();
        return '已导入视频' + (subName ? '（含字幕）' : '');
      }
    });
  }

  /* ---------------- 游戏（原版 Galgame 的网页可行版：游戏库 + 计时 + 剪贴板查词） ---------------- */

  function renderGames(box) {
    const d = data();
    const list = d ? d.games : [];
    const active = pageState.gameSession || null; // { hash, startMs }
    box.innerHTML =
      pageHead('游戏', list.length || '', null, '', '') +
      '<div class="fushi-notice-bar"><span>原版 Galgame 文本 / 语音 Hook 依赖 Windows 进程注入，网页端不可行。这里提供游戏库计时 + 剪贴板台词查词制卡（配合 LunaTranslator / Textractor 的剪贴板输出即可用）。</span></div>' +
      '<div class="fushi-game-add">' +
      '<input type="text" data-game-title placeholder="游戏名，如 Summer Pockets" aria-label="游戏名">' +
      '<button type="button" class="btn btn-sm btn-primary" data-game-add>＋ 添加游戏</button>' +
      '</div>' +
      (list.length ? '<div class="fushi-list">' + list.map(function (g) {
        const running = active && active.hash === g.hash;
        return '<div class="fushi-row fushi-game-row">' +
          '<span class="fushi-row-main"><b>' + esc(g.title) + '</b>' +
          '<small>累计 ' + g.minutes + ' 分钟' + (g.last ? ' · 最近 ' + g.last : '') + '</small></span>' +
          '<button type="button" class="btn btn-sm' + (running ? ' btn-primary' : '') + '" data-game-timer="' + esc(g.hash) + '">' +
          (running ? '⏹ 停止计时' : '▶ 开始游玩') + '</button>' +
          '<button type="button" class="fushi-row-del" data-game-del="' + esc(g.hash) + '" aria-label="删除游戏">×</button>' +
          '</div>';
      }).join('') + '</div>' : '<p class="fushi-side-empty">还没有游戏。添加后点「开始游玩」自动计时，时长随日历文件同步。</p>') +
      '<section class="fushi-game-hook">' +
      '<h3>台词查词（剪贴板 Hook）</h3>' +
      '<p class="settings-hint">在 Textractor / LunaTranslator 里开启「输出到剪贴板」，复制台词后点「读剪贴板」；或直接粘贴文本。点句中的词即查、整句可制卡。</p>' +
      '<textarea data-game-text rows="3" placeholder="粘贴游戏台词，如：相変わらず忙しい毎日を送っていた。" aria-label="游戏台词"></textarea>' +
      '<div class="settings-actions">' +
      '<button type="button" class="btn btn-sm" data-game-paste>读剪贴板</button>' +
      '<button type="button" class="btn btn-sm btn-primary" data-game-lookup>查词</button>' +
      '<button type="button" class="btn btn-sm" data-game-mine>整句制卡</button>' +
      '</div></section>';
    box.querySelector('[data-game-add]').addEventListener('click', async function () {
      const input = box.querySelector('[data-game-title]');
      const title = root.FushiRecord.lineText(input.value, 200);
      if (!title) { notice('先填游戏名', true); return; }
      const hash = (await hooks.hash(new TextEncoder().encode('game:' + title))).slice(0, 16);
      if (d.games.some(function (g) { return g.hash === hash; })) { notice('该游戏已在库里', true); return; }
      d.games.push({ hash: hash, title: title, minutes: 0, last: '', added: today() });
      changed();
      showView('games');
    });
    box.querySelectorAll('[data-game-timer]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        const hash = btn.getAttribute('data-game-timer');
        if (pageState.gameSession && pageState.gameSession.hash === hash) {
          stopGameSession();
        } else {
          if (pageState.gameSession) stopGameSession();
          pageState.gameSession = { hash: hash, startMs: Date.now() };
          notice('开始计时，再点一次停止');
        }
        showView('games');
      });
    });
    box.querySelectorAll('[data-game-del]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        const hash = btn.getAttribute('data-game-del');
        const g = d.games.filter(function (x) { return x.hash === hash; })[0];
        if (!g || !root.confirm('删除游戏「' + g.title + '」？时长记录一并删除。')) return;
        if (pageState.gameSession && pageState.gameSession.hash === hash) pageState.gameSession = null;
        d.games = d.games.filter(function (x) { return x.hash !== hash; });
        changed();
        showView('games');
      });
    });
    const textarea = box.querySelector('[data-game-text]');
    box.querySelector('[data-game-paste]').addEventListener('click', async function () {
      try {
        const text = await navigator.clipboard.readText();
        if (text) textarea.value = text.trim().slice(0, 400);
      } catch (err) {
        notice('剪贴板不可用，请手动粘贴（Ctrl+V）', true);
        textarea.focus();
      }
    });
    box.querySelector('[data-game-lookup]').addEventListener('click', function () {
      const text = textarea.value.trim();
      if (!text) { notice('先粘贴台词', true); return; }
      const word = root.FushiVideo.pickWord(text, 0) || text.slice(0, 12);
      if (root.FushiSrs) root.FushiSrs.logLookup(text);
      root.FushiDict.openPopup({
        text: word, sentence: text.slice(0, 300),
        source: (active && (d.games.filter(function (g) { return g.hash === active.hash; })[0] || {}).title) || '游戏台词',
        x: root.innerWidth / 2 - 160, y: 120
      });
    });
    box.querySelector('[data-game-mine]').addEventListener('click', function () {
      const text = textarea.value.trim();
      if (!text) { notice('先粘贴台词', true); return; }
      root.FushiSrs.mine({ word: '', sentence: text.slice(0, 300), source: '游戏台词', sentenceOnly: true });
    });
  }

  function stopGameSession() {
    const session = pageState.gameSession;
    if (!session) return;
    pageState.gameSession = null;
    const d = data();
    const g = d && d.games.filter(function (x) { return x.hash === session.hash; })[0];
    if (!g) return;
    const minutes = Math.max(1, Math.round((Date.now() - session.startMs) / 60000));
    g.minutes += minutes;
    g.last = today();
    changed();
    notice('本次游玩 ' + minutes + ' 分钟，已记录');
  }

  /* ---------------- 浏览（在线书源，复用读书模块 BookSource） ---------------- */

  function renderBrowse(box) {
    const query = pageState.browseQuery || '';
    box.innerHTML =
      pageHead('浏览', '', null, '', '') +
      '<div class="fushi-notice-bar"><span>在线书源与「读书」模块共享（微信读书 / Open Library）。原版漫画 / 动画在线源依赖 Mihon / Aniyomi 扩展运行时（Android JVM），网页端不可行。</span></div>' +
      '<div class="fushi-lookup-bar">' +
      '<input type="search" data-browse-input placeholder="搜索在线书籍，如 日本語 小説" value="' + esc(query) + '" aria-label="搜索在线书源">' +
      '<button type="button" class="btn btn-sm btn-primary" data-browse-go>搜索</button>' +
      '</div>' +
      '<div class="fushi-browse-result" data-browse-result><p class="fushi-side-empty">输入关键词搜索在线书源；结果可直接导入书架。</p></div>';
    const input = box.querySelector('[data-browse-input]');
    const result = box.querySelector('[data-browse-result]');
    async function doSearch() {
      const text = input.value.trim();
      if (!text) return;
      pageState.browseQuery = text;
      if (!root.BookSource) {
        result.innerHTML = '<p class="fushi-side-empty">书源组件未加载。请先打开一次「读书」模块再回来。</p>';
        return;
      }
      result.innerHTML = '<p class="fushi-pop-loading">搜索中…</p>';
      try {
        const res = await root.BookSource.search(text);
        if (!overlay || view !== 'browse') return;
        const items = (res && res.items) || [];
        if (!items.length) {
          result.innerHTML = '<p class="fushi-side-empty">没有结果，换个关键词试试。</p>';
          return;
        }
        result.innerHTML = '<div class="fushi-list">' + items.slice(0, 20).map(function (item, i) {
          return '<div class="fushi-row">' +
            '<span class="fushi-row-main"><b>' + esc(item.title || '') + '</b>' +
            '<small>' + esc(item.author || '') + (item.provider ? ' · ' + esc(item.provider) : '') + '</small></span>' +
            '<button type="button" class="btn btn-sm" data-browse-open="' + i + '">详情</button>' +
            '</div>';
        }).join('') + '</div>';
        result.querySelectorAll('[data-browse-open]').forEach(function (btn) {
          btn.addEventListener('click', function () {
            const item = items[Number(btn.getAttribute('data-browse-open'))];
            if (root.BookSource && item.url) root.open(item.url, '_blank', 'noopener');
            else if (root.BookReader && root.BookReader.openSource) root.BookReader.openSource(item);
          });
        });
      } catch (err) {
        result.innerHTML = '<p class="fushi-side-empty">搜索失败：' + esc(err.message || '网络不可用') + '</p>';
      }
    }
    box.querySelector('[data-browse-go]').addEventListener('click', doSearch);
    input.addEventListener('keydown', function (event) {
      if (event.key === 'Enter') { event.preventDefault(); doSearch(); }
    });
  }

  /* ---------------- 浏览器（原版内置浏览器的网页可行版） ---------------- */

  function renderBrowser(box) {
    const url = pageState.browserUrl || '';
    box.innerHTML =
      pageHead('浏览器', '', null, '', '') +
      '<div class="fushi-notice-bar"><span>多数网站禁止被内嵌（X-Frame-Options）。打不开时用「新窗口打开」，复制文字后到「查词」页粘贴即查——等价原版浏览器扩展的 Shift 查词链路。</span></div>' +
      '<div class="fushi-lookup-bar">' +
      '<input type="url" data-browser-url placeholder="https://www3.nhk.or.jp/news/easy/" value="' + esc(url) + '" aria-label="网址">' +
      '<button type="button" class="btn btn-sm btn-primary" data-browser-go>打开</button>' +
      '<button type="button" class="btn btn-sm" data-browser-ext>新窗口打开</button>' +
      '</div>' +
      '<div class="fushi-browser-chips">' +
      [['NHK Easy', 'https://www3.nhk.or.jp/news/easy/'],
       ['青空文庫', 'https://www.aozora.gr.jp/'],
       ['syosetu', 'https://syosetu.com/'],
       ['Yahoo! JP', 'https://www.yahoo.co.jp/']].map(function (pair) {
        return '<button type="button" class="fushi-chip" data-browser-quick="' + esc(pair[1]) + '">' + esc(pair[0]) + '</button>';
      }).join('') + '</div>' +
      '<div class="fushi-browser-stage" data-browser-stage>' +
      (url ? '<iframe src="' + esc(url) + '" title="内置浏览器" referrerpolicy="no-referrer"></iframe>' :
        '<p class="fushi-side-empty">输入网址或点快捷入口。页面拒绝内嵌时点「新窗口打开」。</p>') +
      '</div>';
    const input = box.querySelector('[data-browser-url]');
    function go(nextUrl) {
      let text = String(nextUrl || '').trim();
      if (!text) return;
      if (!/^https?:\/\//i.test(text)) text = 'https://' + text;
      pageState.browserUrl = text;
      showView('browser');
    }
    box.querySelector('[data-browser-go]').addEventListener('click', function () { go(input.value); });
    input.addEventListener('keydown', function (event) {
      if (event.key === 'Enter') { event.preventDefault(); go(input.value); }
    });
    box.querySelector('[data-browser-ext]').addEventListener('click', function () {
      const text = input.value.trim() || pageState.browserUrl;
      if (text) root.open(/^https?:\/\//i.test(text) ? text : 'https://' + text, '_blank', 'noopener');
    });
    box.querySelectorAll('[data-browser-quick]').forEach(function (btn) {
      btn.addEventListener('click', function () { go(btn.getAttribute('data-browser-quick')); });
    });
  }

  /* ---------------- 查词页（原版：查一个词 + 历史 + 收藏） ---------------- */

  function renderLookup(box) {
    const d = data();
    const preset = pageState.lookupQuery || '';
    pageState.lookupQuery = '';
    box.innerHTML =
      pageHead('查词', '', null, '', '') +
      '<div class="fushi-lookup-bar">' +
      '<input type="text" data-fushi-lookup-input placeholder="输入或粘贴日语词句，如 食べさせられた" value="' + esc(preset) + '" aria-label="查词输入">' +
      '<button type="button" class="btn btn-sm btn-primary" data-fushi-lookup-go>查词</button>' +
      '<button type="button" class="btn btn-sm" data-fushi-lookup-paste>读剪贴板</button>' +
      '</div>' +
      '<div class="fushi-lookup-result" data-fushi-lookup-result></div>' +
      '<div class="fushi-lookup-side">' +
      '<section><h3>查词历史</h3>' +
      (d && d.history.length ? '<div class="fushi-fav-chips">' + d.history.slice(-16).reverse().map(function (h) {
        return '<button type="button" class="fushi-chip" data-lk-history="' + esc(h.t) + '">' + esc(h.t) + '</button>';
      }).join('') + '</div>' : '<p class="fushi-side-empty">查过的词会记在这里。</p>') +
      '</section>' +
      '<section><h3>收藏的词</h3>' +
      (d && d.favs.length ? '<div class="fushi-fav-chips">' + d.favs.slice(-16).reverse().map(function (f) {
        return '<button type="button" class="fushi-chip" data-lk-history="' + esc(f.w) + '">★ ' + esc(f.w) + '</button>';
      }).join('') + '</div>' : '<p class="fushi-side-empty">查词弹窗里点 ☆ 收藏。</p>') +
      '</section></div>';
    const input = box.querySelector('[data-fushi-lookup-input]');
    const result = box.querySelector('[data-fushi-lookup-result]');
    async function doLookup() {
      const text = input.value.trim();
      if (!text) return;
      result.innerHTML = '<p class="fushi-pop-loading">查询中…</p>';
      if (root.FushiSrs) root.FushiSrs.logLookup(text);
      const res = await root.FushiDict.lookup(text.slice(0, 60));
      if (!overlay || view !== 'lookup') return;
      if (!res.results.length) {
        result.innerHTML = '<p class="fushi-side-empty">未收录「' + esc(text) + '」。内置 N2 词库覆盖有限，可在设置导入 Yomitan 词典（JMdict 等）扩充。</p>' +
          '<div class="settings-actions"><button type="button" class="btn btn-sm" data-fushi-lookup-mine>整句制卡</button></div>';
        result.querySelector('[data-fushi-lookup-mine]').addEventListener('click', function () {
          root.FushiSrs.mine({ word: '', sentence: text, source: '查词页', sentenceOnly: true });
        });
        return;
      }
      result.innerHTML = res.results.map(function (entry, i) {
        return '<div class="fushi-lookup-entry">' +
          '<div class="fushi-pop-word"><b>' + esc(entry.word) + '</b>' +
          (entry.reading && entry.reading !== entry.word ? '<span class="fushi-pop-reading">' + esc(entry.reading) + '</span>' : '') +
          '<button type="button" class="fushi-pop-speak" data-lk-speak="' + esc(entry.word) + '" aria-label="朗读">🔊</button></div>' +
          (entry.reasons && entry.reasons.length ? '<p class="fushi-pop-reason">还原：' + esc(entry.reasons.join(' + ')) + '</p>' : '') +
          '<ul class="fushi-pop-defs">' + entry.defs.slice(0, 6).map(function (def) { return '<li>' + esc(def) + '</li>'; }).join('') + '</ul>' +
          '<div class="fushi-pop-meta"><span>' + esc(entry.source) + '</span>' +
          '<button type="button" class="btn btn-sm btn-primary" data-lk-mine="' + i + '">＋ 制卡</button></div>' +
          '</div>';
      }).join('');
      result.querySelectorAll('[data-lk-speak]').forEach(function (btn) {
        btn.addEventListener('click', function () { root.FushiDict.speak(btn.getAttribute('data-lk-speak')); });
      });
      result.querySelectorAll('[data-lk-mine]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          const entry = res.results[Number(btn.getAttribute('data-lk-mine'))];
          root.FushiSrs.mine({
            word: entry.word, reading: entry.reading, defs: entry.defs,
            sentence: text !== entry.word ? text : '', source: '查词页'
          });
        });
      });
    }
    box.querySelector('[data-fushi-lookup-go]').addEventListener('click', doLookup);
    input.addEventListener('keydown', function (event) {
      if (event.key === 'Enter') { event.preventDefault(); doLookup(); }
    });
    box.querySelector('[data-fushi-lookup-paste]').addEventListener('click', async function () {
      try {
        const text = await navigator.clipboard.readText();
        if (text) { input.value = text.trim().slice(0, 200); doLookup(); }
      } catch (err) {
        notice('剪贴板不可用，请手动粘贴（Ctrl+V）', true);
        input.focus();
      }
    });
    box.querySelectorAll('[data-lk-history]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        input.value = btn.getAttribute('data-lk-history');
        doLookup();
      });
    });
    if (preset) doLookup();
    else input.focus();
  }

  /* ---------------- 设置栏目（全站设置页「Fushi」，二级选项卡分类） ---------------- */

  const SETTINGS_TABS = [
    { id: 'read', label: '阅读' },
    { id: 'video', label: '视频 · 听书' },
    { id: 'dict', label: '查词 · 词典' },
    { id: 'srs', label: '复习 · Anki' },
    { id: 'ui', label: '外观 · 导航' },
    { id: 'about', label: '关于' }
  ];

  function renderSettingsPanel(container) {
    const d = data();
    const p = (d && d.prefs) || root.FushiRecord.DEFAULT_PREFS;
    let active = pageState.settingsTab || 'read';
    let dictCleanup = null;
    container.innerHTML =
      '<div class="fushi-set-tabs" role="tablist" aria-label="Fushi 设置分类">' +
      SETTINGS_TABS.map(function (tab) {
        return '<button type="button" class="fushi-subtab' + (tab.id === active ? ' is-active' : '') +
          '" role="tab" aria-selected="' + (tab.id === active) + '" data-fset-tab="' + tab.id + '">' + tab.label + '</button>';
      }).join('') + '</div>' +
      '<div data-fset-body></div>';
    const body = container.querySelector('[data-fset-body]');
    function save(patch) {
      const dd = data();
      if (!dd) return;
      Object.assign(dd.prefs, patch);
      changed();
    }
    function paint() {
      if (dictCleanup) { dictCleanup(); dictCleanup = null; }
      container.querySelectorAll('[data-fset-tab]').forEach(function (btn) {
        const on = btn.getAttribute('data-fset-tab') === active;
        btn.classList.toggle('is-active', on);
        btn.setAttribute('aria-selected', String(on));
      });
      if (active === 'read') {
        body.innerHTML =
          '<section class="settings-section">' +
          '<h3>阅读器</h3>' +
          '<div class="np-set-row"><span><b>正文字号</b><small>沉浸阅读器正文（12–32px）</small></span>' +
          '<span class="np-set-font"><input type="range" min="12" max="32" step="1" value="' + p.font + '" data-fushi-font aria-label="正文字号">' +
          '<output data-fushi-font-out>' + p.font + 'px</output></span></div>' +
          '<label class="np-set-row"><span><b>翻页模式</b><small>EPUB 等分页书籍</small></span>' +
          '<select data-fushi-mode aria-label="翻页模式">' +
          '<option value="paginated"' + (p.mode === 'paginated' ? ' selected' : '') + '>翻页</option>' +
          '<option value="scrolled"' + (p.mode === 'scrolled' ? ' selected' : '') + '>连续滚动</option>' +
          '</select></label>' +
          '<label class="np-set-row"><span><b>排版方向</b><small>竖排适合日文小说；自动尊重书籍自带设置</small></span>' +
          '<select data-fushi-writing aria-label="排版方向">' +
          '<option value="auto"' + (p.writing === 'auto' ? ' selected' : '') + '>自动</option>' +
          '<option value="vertical"' + (p.writing === 'vertical' ? ' selected' : '') + '>竖排（右起）</option>' +
          '<option value="horizontal"' + (p.writing === 'horizontal' ? ' selected' : '') + '>横排</option>' +
          '</select></label>' +
          '<label class="settings-toggle"><input type="checkbox" role="switch" data-fushi-tts' + (p.tts ? ' checked' : '') + '><span>朗读按钮使用日语 TTS</span></label>' +
          '<p class="settings-hint">有声书：在「书架 → 导入书籍」里同时选音频，或在阅读器「有声」面板绑定；播放到同步点自动翻页（Sasayaki 方案）。EPUB 自带 media overlay 时直接播放。</p>' +
          '</section>';
        const fontInput = body.querySelector('[data-fushi-font]');
        fontInput.addEventListener('input', function () {
          body.querySelector('[data-fushi-font-out]').textContent = fontInput.value + 'px';
          save({ font: Number(fontInput.value) });
        });
        body.querySelector('[data-fushi-mode]').addEventListener('change', function (event) { save({ mode: event.target.value }); });
        body.querySelector('[data-fushi-writing]').addEventListener('change', function (event) { save({ writing: event.target.value }); });
        body.querySelector('[data-fushi-tts]').addEventListener('change', function (event) { save({ tts: event.target.checked }); });
      } else if (active === 'video') {
        body.innerHTML =
          '<section class="settings-section">' +
          '<h3>视频精听</h3>' +
          '<label class="settings-toggle"><input type="checkbox" role="switch" data-fushi-pause' + (p.pause ? ' checked' : '') + '><span>句末自动暂停（每句字幕结束后停下，精听）</span></label>' +
          '<p class="settings-hint">播放器内还可调字幕偏移（±0.1s 步进）、单句循环、A-B 循环；这些状态随视频条目保存。</p>' +
          '</section>' +
          '<section class="settings-section">' +
          '<h3>听书 · 音乐</h3>' +
          '<p class="settings-hint">有声书在「书架」导入并绑定书籍；音乐在「音乐」页导入（支持 .lrc 歌词）。原版 Audiobookshelf / Jellyfin 服务器与 DLsite / Apple Music 集成依赖原生客户端，网页版走本地文件。</p>' +
          '</section>';
        body.querySelector('[data-fushi-pause]').addEventListener('change', function (event) { save({ pause: event.target.checked }); });
      } else if (active === 'dict') {
        body.innerHTML = '<div data-fushi-dict-mount></div>';
        dictCleanup = root.FushiDict ? root.FushiDict.renderSettingsPanel(body.querySelector('[data-fushi-dict-mount]')) : null;
      } else if (active === 'srs') {
        body.innerHTML =
          '<section class="settings-section">' +
          '<h3>复习</h3>' +
          '<div class="np-set-row"><span><b>每日新卡上限</b><small>到期复习卡不受限</small></span>' +
          '<input type="number" min="0" max="200" step="1" value="' + p.daily + '" data-fushi-daily aria-label="每日新卡上限" style="width:72px"></div>' +
          '<p class="settings-hint">SM-2 间隔重复，与语言学习模块同算法。制卡时可指定牌组；复习页按牌组出题。</p>' +
          '</section>' +
          '<section class="settings-section">' +
          '<h3>Anki 导出</h3>' +
          '<div class="np-set-row"><span><b>AnkiConnect 地址</b><small>电脑上 Anki 需装 AnkiConnect 插件</small></span>' +
          '<input type="url" data-fushi-anki placeholder="http://127.0.0.1:8765" value="' + esc(p.anki) + '" aria-label="AnkiConnect 地址" style="width:180px"></div>' +
          '<div class="np-set-row"><span><b>牌组</b></span>' +
          '<input type="text" data-fushi-deck value="' + esc(p.deck) + '" aria-label="牌组" style="width:140px"></div>' +
          '<div class="np-set-row"><span><b>模板</b></span>' +
          '<input type="text" data-fushi-model value="' + esc(p.model) + '" aria-label="模板" style="width:140px"></div>' +
          '<p class="settings-hint">AnkiConnect 默认只放行 localhost 来源：请在 Anki 的 AnkiConnect 配置 webCorsOriginList 里加入本站地址。也可以随时导出 TSV 手动导入。</p>' +
          '</section>';
        body.querySelector('[data-fushi-daily]').addEventListener('change', function (event) { save({ daily: Number(event.target.value) }); });
        body.querySelector('[data-fushi-anki]').addEventListener('change', function (event) { save({ anki: event.target.value.trim() }); });
        body.querySelector('[data-fushi-deck]').addEventListener('change', function (event) { save({ deck: event.target.value.trim() || 'Fushi' }); });
        body.querySelector('[data-fushi-model]').addEventListener('change', function (event) { save({ model: event.target.value.trim() || 'Basic' }); });
      } else if (active === 'ui') {
        body.innerHTML =
          '<section class="settings-section">' +
          '<h3>外观 · 导航</h3>' +
          '<label class="np-set-row"><span><b>书架布局</b><small>网格 / 紧凑 / 列表</small></span>' +
          '<select data-fushi-layout aria-label="书架布局">' +
          '<option value="grid"' + (p.layout === 'grid' ? ' selected' : '') + '>网格</option>' +
          '<option value="compact"' + (p.layout === 'compact' ? ' selected' : '') + '>紧凑</option>' +
          '<option value="list"' + (p.layout === 'list' ? ' selected' : '') + '>列表</option>' +
          '</select></label>' +
          '<label class="settings-toggle"><input type="checkbox" role="switch" data-fushi-rail' + (p.rail ? ' checked' : '') + '><span>收起导航栏（只留图标）</span></label>' +
          '<p class="settings-hint">主题色 / 字体跟随全站外观设置（设置 → 外观），Fushi 所有页面即时生效。窄屏下导航栏自动变为底部横条。</p>' +
          '</section>';
        body.querySelector('[data-fushi-layout]').addEventListener('change', function (event) { save({ layout: event.target.value }); });
        body.querySelector('[data-fushi-rail]').addEventListener('change', function (event) { save({ rail: event.target.checked }); });
      } else {
        body.innerHTML =
          '<section class="settings-section">' +
          '<h3>关于 Fushi 模块</h3>' +
          '<p class="settings-hint">界面与功能对照开源项目 <a href="https://github.com/hajisensai/Fushi" target="_blank" rel="noopener noreferrer">hajisensai/Fushi</a>（GPLv3）3.4.2 重新实现，仅供个人学习使用。阅读器引擎 foliate-js（MIT）；词形还原参考 Yomitan 变换表；有声同步参考 Sasayaki 方案。</p>' +
          '<p class="settings-hint">原版独有、网页端物理不可行的部分：Galgame 进程注入 Hook、libtorrent 下载、Mihon/Aniyomi 扩展运行时、端上 ASR/OCR 模型（数百 MB）、iroh P2P 互联。对应替代：游戏页剪贴板查词、本地文件导入、在线书源共享读书模块、查词页粘贴文本。</p>' +
          '<p class="settings-hint">书籍 / 视频 / 音频 / 漫画 / 音乐 / 词典文件只存本机；卡片、划线、收藏、历史、时长与偏好随日历 MD「## Fushi」章节同步。</p>' +
          '</section>';
      }
    }
    container.querySelectorAll('[data-fset-tab]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        active = btn.getAttribute('data-fset-tab');
        pageState.settingsTab = active;
        paint();
      });
    });
    paint();
    return function () { if (dictCleanup) dictCleanup(); };
  }

  return {
    init: init,
    open: open,
    close: close,
    back: back,
    isOpen: function () { return !!overlay; },
    refresh: refresh,
    showView: showView,
    stopGameSession: stopGameSession,
    renderSettingsPanel: renderSettingsPanel
  };
});
