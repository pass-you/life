/* fushi.js —— Fushi 沉浸学习模块外壳（入口与记账同款小圆按钮）
 *
 * 仿 hajisensai/Fushi 的沉浸学习链路：读（EPUB 竖排/翻页）→ 查（词形还原查词）
 * → 记（一键制卡）→ 复习（SM-2）→ 听（视频字幕精听 / 有声书同步翻页）。
 * 本文件与 fushi-dict / fushi-reader / fushi-video / fushi-srs 一起按需注入：
 * 首次点入口才加载，启动零解析。数据随日历 MD「## Fushi」章节同步（fushi-record）。
 * 书架与读书模块共享（同一份书、同一份进度）；主题色 / 字体全部走站点 CSS 变量。
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.LifeFushi = api;
})(typeof window !== 'undefined' ? window : null, function (root) {
  'use strict';

  let hooks = {};
  let overlay = null;
  let view = 'shelf';
  let lastFocus = null;
  let panelCleanup = null;
  let shelfStatus = ''; // 书架导入结果提示：refresh 重建 DOM 后仍显示。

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

  function init(options) {
    hooks = options || {};
    const shared = {
      getData: data, onChange: changed, notice: notice,
      hash: hooks.hash
    };
    if (root.FushiDict) root.FushiDict.configure(shared);
    if (root.FushiReader) root.FushiReader.configure(shared);
    if (root.FushiVideo) root.FushiVideo.configure(Object.assign({ onClose: function () { refresh(); } }, shared));
    if (root.FushiSrs) root.FushiSrs.configure(Object.assign({
      onStats: function () { updateBadges(); },
      onManageCards: function () { showView('cards'); }
    }, shared));
  }

  /* ---------------- 外壳 ---------------- */

  const TABS = [
    { id: 'shelf', label: '书架' },
    { id: 'video', label: '视频' },
    { id: 'audio', label: '有声' },
    { id: 'lookup', label: '查词' },
    { id: 'review', label: '复习' },
    { id: 'cards', label: '卡片' }
  ];

  function open() {
    if (overlay) { overlay.focus(); return; }
    lastFocus = document.activeElement;
    overlay = document.createElement('div');
    overlay.className = 'expense-modal fushi-modal';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', 'Fushi 沉浸学习');
    overlay.tabIndex = -1;
    overlay.innerHTML =
      '<div class="fushi-shell">' +
      '<header class="fushi-head">' +
      '<h2 class="fushi-title">Fushi</h2>' +
      '<span class="fushi-sub">沉浸学习 · 读 / 查 / 记 / 复习</span>' +
      '<button type="button" class="np-close" data-fushi-close aria-label="关闭 Fushi">×</button>' +
      '</header>' +
      '<nav class="fushi-tabs" role="tablist" aria-label="Fushi 功能">' +
      TABS.map(function (tab) {
        return '<button type="button" class="fushi-tab" role="tab" data-fushi-tab="' + tab.id +
          '" aria-selected="false">' + tab.label + '<span class="fushi-tab-badge" data-badge="' + tab.id + '" hidden></span></button>';
      }).join('') +
      '</nav>' +
      '<div class="fushi-main" data-fushi-main></div>' +
      '</div>';
    document.body.appendChild(overlay);
    document.body.classList.add('modal-open');
    overlay.querySelector('[data-fushi-close]').addEventListener('click', back);
    overlay.querySelectorAll('[data-fushi-tab]').forEach(function (btn) {
      btn.addEventListener('click', function () { showView(btn.getAttribute('data-fushi-tab')); });
    });
    document.addEventListener('keydown', onKey);
    root.addEventListener('hashchange', close);
    showView(view === 'review' || view === 'cards' ? view : 'shelf');
    overlay.focus();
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
    if (document.querySelector('.fushi-export-modal')) return; // 导出弹窗自己吃 Esc
    if (root.FushiDict && root.FushiDict.isPopupOpen()) return; // 查词弹窗自己吃 Esc？（无监听，交给 back）
    event.preventDefault();
    back();
  }

  // 返回层级：查词弹窗 → 导出弹窗 → 非书架页回书架 → 关模块。
  function back() {
    if (!overlay) return false;
    if (root.FushiDict && root.FushiDict.isPopupOpen()) { root.FushiDict.closePopup(); return true; }
    const exportModal = document.querySelector('.fushi-export-modal');
    if (exportModal) { exportModal.remove(); return true; }
    if (view !== 'shelf') { showView('shelf'); return true; }
    close();
    return false;
  }

  function main() { return overlay ? overlay.querySelector('[data-fushi-main]') : null; }

  function showView(next) {
    if (panelCleanup) { panelCleanup(); panelCleanup = null; }
    view = next;
    if (!overlay) return;
    overlay.querySelectorAll('[data-fushi-tab]').forEach(function (btn) {
      const on = btn.getAttribute('data-fushi-tab') === next;
      btn.setAttribute('aria-selected', String(on));
      btn.classList.toggle('is-active', on);
    });
    const box = main();
    box.innerHTML = '';
    box.scrollTop = 0;
    if (next === 'shelf') renderShelf(box);
    else if (next === 'video') renderVideos(box);
    else if (next === 'audio') renderAudio(box);
    else if (next === 'lookup') renderLookup(box);
    else if (next === 'review') panelCleanup = root.FushiSrs.renderReview(box);
    else if (next === 'cards') panelCleanup = root.FushiSrs.renderCards(box);
    updateBadges();
  }

  function updateBadges() {
    if (!overlay) return;
    const d = data();
    const s = root.FushiSrs ? root.FushiSrs.stats() : { due: 0, total: 0 };
    const counts = {
      shelf: books().length,
      video: d ? d.videos.length : 0,
      audio: d ? d.audio.length : 0,
      review: s.due,
      cards: s.total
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
    if (view === 'shelf' || view === 'video' || view === 'audio' || view === 'cards') showView(view);
  }

  /* ---------------- 书架（与读书模块共享书目） ---------------- */

  function renderShelf(box) {
    const list = books();
    box.innerHTML =
      '<div class="fushi-page-head">' +
      '<p>与「读书」模块共享书架与进度。点书进入沉浸阅读：点词查词、选中划线、竖排排版、有声同步。</p>' +
      '<div class="settings-actions">' +
      '<button type="button" class="btn btn-sm btn-primary" data-fushi-book-import>导入书籍</button>' +
      '<input type="file" accept=".epub,.pdf,.mobi,.azw3,.fb2,.cbz,.txt,.md" multiple data-fushi-book-file hidden>' +
      '</div>' +
      '<p class="settings-status" data-fushi-shelf-status role="status" aria-live="polite"></p>' +
      '</div>' +
      (list.length ? '<div class="fushi-grid">' + list.map(function (item) {
        return '<button type="button" class="fushi-book" data-fushi-book="' + esc(item.hash) + '">' +
          '<span class="fushi-book-cover" data-cover="' + esc(item.hash) + '"><span class="fushi-book-ext">' + esc(item.ext.toUpperCase()) + '</span></span>' +
          '<span class="fushi-book-title">' + esc(item.title) + '</span>' +
          '<span class="fushi-book-meta">' + (item.progress ? item.progress + '%' : '未读') + ' · ' + fmtSize(item.size) + '</span>' +
          '</button>';
      }).join('') + '</div>' :
        '<p class="fushi-side-empty">书架还是空的。导入 EPUB / PDF / TXT 等电子书开始沉浸阅读；也可以在「读书」模块导入，两边共享。</p>');
    // 封面异步补
    list.forEach(async function (item) {
      if (!item.cover || !root.BookLocal) return;
      const src = await root.BookLocal.coverSrc(item);
      if (!overlay || !src) return;
      const slot = box.querySelector('[data-cover="' + item.hash + '"]');
      if (slot) {
        slot.style.backgroundImage = 'url("' + src + '")';
        slot.classList.add('has-cover');
      }
    });
    const status = box.querySelector('[data-fushi-shelf-status]');
    // 导入结果提示跨重渲染保留（refresh 会重建 DOM，直接写旧节点会被清空）。
    status.textContent = shelfStatus;
    const fileInput = box.querySelector('[data-fushi-book-file]');
    box.querySelector('[data-fushi-book-import]').addEventListener('click', function () { fileInput.click(); });
    fileInput.addEventListener('change', async function () {
      const files = Array.from(fileInput.files || []);
      fileInput.value = '';
      if (!files.length) return;
      status.textContent = '正在导入…';
      try {
        const known = new Set(books().map(function (b) { return b.hash; }));
        const res = await root.BookLocal.importFiles(files, known, function (done, total, label) {
          status.textContent = label ? '正在导入 ' + (done + 1) + '/' + total + '：' + label : '';
        });
        res.added.forEach(function (item) { if (hooks.addBook) hooks.addBook(item); });
        if (res.added.length) changed();
        const bits = [];
        if (res.added.length) bits.push('入架 ' + res.added.length + ' 本');
        if (res.dup) bits.push('跳过重复 ' + res.dup + ' 本');
        if (res.failed.length) bits.push('失败 ' + res.failed.length + ' 个');
        shelfStatus = bits.join(' · ');
        refresh();
      } catch (err) {
        shelfStatus = err.message || '导入失败';
        status.textContent = shelfStatus;
      }
    });
    box.querySelectorAll('[data-fushi-book]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        const item = books().filter(function (b) { return b.hash === btn.getAttribute('data-fushi-book'); })[0];
        if (!item) return;
        openBook(item);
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

  /* ---------------- 视频 ---------------- */

  function renderVideos(box) {
    const d = data();
    const list = d ? d.videos : [];
    box.innerHTML =
      '<div class="fushi-page-head">' +
      '<p>导入本地视频 + SRT / VTT / ASS 字幕：点字幕词即查、整句制卡、单句循环、句末自动暂停精听。</p>' +
      '<div class="settings-actions">' +
      '<button type="button" class="btn btn-sm btn-primary" data-fushi-video-import>导入视频</button>' +
      '<input type="file" accept=".mp4,.webm,.mov,.m4v,.mkv" data-fushi-video-file hidden>' +
      '</div>' +
      '<p class="settings-status" data-fushi-video-status role="status" aria-live="polite"></p>' +
      '</div>' +
      (list.length ? '<div class="fushi-list">' + list.map(function (item) {
        return '<div class="fushi-row">' +
          '<button type="button" class="fushi-row-main" data-fushi-video="' + esc(item.hash) + '">' +
          '<b>' + esc(item.title) + '</b>' +
          '<small>' + esc(item.ext.toUpperCase()) + ' · ' + fmtSize(item.size) +
          (item.sub ? ' · 有字幕' : ' · 无字幕') +
          (item.progress ? ' · 看到 ' + Math.floor(item.progress / 60) + ':' + String(item.progress % 60).padStart(2, '0') : '') + '</small>' +
          '</button>' +
          '<button type="button" class="fushi-row-del" data-fushi-video-del="' + esc(item.hash) + '" aria-label="删除视频">×</button>' +
          '</div>';
      }).join('') + '</div>' :
        '<p class="fushi-side-empty">还没有视频。建议 MP4（H.264）/ WebM；MKV 等封装能否播放取决于浏览器解码支持。视频文件只存本机，不随 MD 上传。</p>');
    const status = box.querySelector('[data-fushi-video-status]');
    const fileInput = box.querySelector('[data-fushi-video-file]');
    box.querySelector('[data-fushi-video-import]').addEventListener('click', function () { fileInput.click(); });
    fileInput.addEventListener('change', async function () {
      const file = fileInput.files && fileInput.files[0];
      fileInput.value = '';
      if (!file) return;
      status.textContent = '正在导入 ' + file.name + '…（大文件需要一点时间）';
      try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        const hash = (await hooks.hash(bytes)).slice(0, 16);
        const ext = (file.name.split('.').pop() || '').toLowerCase();
        if (d.videos.some(function (v) { return v.hash === hash; })) {
          status.textContent = '该视频已导入过';
          return;
        }
        await root.BookLocal.saveFile(hash + '.' + ext, bytes, root.BookLocal.BOOK_MIME[ext]);
        d.videos.push({
          hash: hash, ext: ext,
          title: root.FushiRecord.lineText(file.name.replace(/\.[a-z0-9]+$/i, ''), 200),
          size: bytes.length, sub: '', offset: 0, progress: 0,
          added: root.FushiRecord.dayKey(Date.now())
        });
        changed();
        status.textContent = '已导入，点条目播放并加载字幕';
        refresh();
      } catch (err) {
        status.textContent = '导入失败：' + (err.message || '存储空间不足？');
      }
    });
    box.querySelectorAll('[data-fushi-video]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        const item = d.videos.filter(function (v) { return v.hash === btn.getAttribute('data-fushi-video'); })[0];
        if (item) root.FushiVideo.open(item);
      });
    });
    box.querySelectorAll('[data-fushi-video-del]').forEach(function (btn) {
      btn.addEventListener('click', function () {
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

  /* ---------------- 有声 ---------------- */

  function renderAudio(box) {
    const d = data();
    const list = d ? d.audio : [];
    const bookList = books();
    box.innerHTML =
      '<div class="fushi-page-head">' +
      '<p>导入有声书音频并绑定书架里的书：阅读器里边听边自动翻页（Sasayaki 同步）。同步点在阅读器「有声」面板标记。</p>' +
      '<div class="settings-actions">' +
      '<button type="button" class="btn btn-sm btn-primary" data-fushi-audio-import>导入音频</button>' +
      '<input type="file" accept=".mp3,.m4a,.aac,.flac,.ogg,.opus,.wav,.webm" data-fushi-audio-file hidden>' +
      '</div>' +
      '<p class="settings-status" data-fushi-audio-status role="status" aria-live="polite"></p>' +
      '</div>' +
      (list.length ? '<div class="fushi-list">' + list.map(function (item) {
        const bound = bookList.filter(function (b) { return b.hash === item.book; })[0];
        return '<div class="fushi-row fushi-audio-row">' +
          '<span class="fushi-row-main"><b>' + esc(item.title) + '</b>' +
          '<small>' + esc(item.ext.toUpperCase()) + ' · ' + item.cues.length + ' 个同步点' +
          (bound ? ' · 《' + esc(bound.title) + '》' : ' · 未绑定书') + '</small></span>' +
          '<select data-fushi-audio-bind="' + esc(item.hash) + '" aria-label="绑定书籍">' +
          '<option value="">未绑定</option>' +
          bookList.map(function (b) {
            return '<option value="' + esc(b.hash) + '"' + (b.hash === item.book ? ' selected' : '') + '>' + esc(b.title) + '</option>';
          }).join('') +
          '</select>' +
          '<button type="button" class="fushi-row-del" data-fushi-audio-del="' + esc(item.hash) + '" aria-label="删除音频">×</button>' +
          '</div>';
      }).join('') + '</div>' :
        '<p class="fushi-side-empty">还没有有声书。导入 MP3 / M4A 等音频，绑定一本 EPUB，然后在阅读器里标记章节同步点。EPUB 自带逐句音频（media overlay）时无需导入，阅读器直接播放。</p>');
    const status = box.querySelector('[data-fushi-audio-status]');
    const fileInput = box.querySelector('[data-fushi-audio-file]');
    box.querySelector('[data-fushi-audio-import]').addEventListener('click', function () { fileInput.click(); });
    fileInput.addEventListener('change', async function () {
      const file = fileInput.files && fileInput.files[0];
      fileInput.value = '';
      if (!file) return;
      status.textContent = '正在导入 ' + file.name + '…';
      try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        const hash = (await hooks.hash(bytes)).slice(0, 16);
        const ext = (file.name.split('.').pop() || '').toLowerCase();
        if (d.audio.some(function (a) { return a.hash === hash; })) {
          status.textContent = '该音频已导入过';
          return;
        }
        await root.BookLocal.saveFile(hash + '.' + ext, bytes, root.BookLocal.BOOK_MIME[ext]);
        d.audio.push({
          hash: hash, ext: ext,
          title: root.FushiRecord.lineText(file.name.replace(/\.[a-z0-9]+$/i, ''), 200),
          book: '', cues: [],
          added: root.FushiRecord.dayKey(Date.now())
        });
        changed();
        status.textContent = '已导入，选择要绑定的书';
        refresh();
      } catch (err) {
        status.textContent = '导入失败：' + (err.message || '存储空间不足？');
      }
    });
    box.querySelectorAll('[data-fushi-audio-bind]').forEach(function (sel) {
      sel.addEventListener('change', function () {
        const item = d.audio.filter(function (a) { return a.hash === sel.getAttribute('data-fushi-audio-bind'); })[0];
        if (!item) return;
        item.book = sel.value;
        changed();
        refresh();
      });
    });
    box.querySelectorAll('[data-fushi-audio-del]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        const hash = btn.getAttribute('data-fushi-audio-del');
        const item = d.audio.filter(function (a) { return a.hash === hash; })[0];
        if (!item || !root.confirm('删除有声书「' + item.title + '」？音频文件与同步点一并删除。')) return;
        d.audio = d.audio.filter(function (a) { return a.hash !== hash; });
        changed();
        root.BookLocal.deleteFile(hash + '.' + item.ext).catch(function () { /* 忽略 */ });
        refresh();
      });
    });
  }

  /* ---------------- 查词页 ---------------- */

  function renderLookup(box) {
    box.innerHTML =
      '<div class="fushi-page-head">' +
      '<p>粘贴或输入日语词句即查：自动词形还原（活用形 → 词典形）。读小说 / 玩游戏时复制文本过来查，查到即可制卡。</p>' +
      '</div>' +
      '<div class="fushi-lookup-bar">' +
      '<input type="text" data-fushi-lookup-input placeholder="输入或粘贴日语词句，如 食べさせられた" aria-label="查词输入">' +
      '<button type="button" class="btn btn-sm btn-primary" data-fushi-lookup-go>查词</button>' +
      '<button type="button" class="btn btn-sm" data-fushi-lookup-paste>读剪贴板</button>' +
      '</div>' +
      '<div class="fushi-lookup-result" data-fushi-lookup-result></div>';
    const input = box.querySelector('[data-fushi-lookup-input]');
    const result = box.querySelector('[data-fushi-lookup-result]');
    async function doLookup() {
      const text = input.value.trim();
      if (!text) return;
      result.innerHTML = '<p class="fushi-pop-loading">查询中…</p>';
      if (root.FushiSrs) root.FushiSrs.logLookup();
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
    input.focus();
  }

  /* ---------------- 设置栏目（全站设置页「Fushi」） ---------------- */

  function renderSettingsPanel(container) {
    const d = data();
    const p = (d && d.prefs) || root.FushiRecord.DEFAULT_PREFS;
    container.innerHTML =
      '<section class="settings-section">' +
      '<h3>阅读</h3>' +
      '<div class="np-set-row"><span><b>正文字号</b><small>沉浸阅读器正文（12–32px）</small></span>' +
      '<span class="np-set-font"><input type="range" min="12" max="32" step="1" value="' + p.font + '" data-fushi-font aria-label="正文字号">' +
      '<output data-fushi-font-out>' + p.font + 'px</output></span></div>' +
      '<label class="np-set-row"><span><b>翻页模式</b><small>EPUB 等分页书籍</small></span>' +
      '<select data-fushi-mode aria-label="翻页模式">' +
      '<option value="paginated"' + (p.mode === 'paginated' ? ' selected' : '') + '>翻页</option>' +
      '<option value="scrolled"' + (p.mode === 'scrolled' ? ' selected' : '') + '>滚动</option>' +
      '</select></label>' +
      '<label class="np-set-row"><span><b>排版方向</b><small>竖排适合日文小说；自动尊重书籍自带设置</small></span>' +
      '<select data-fushi-writing aria-label="排版方向">' +
      '<option value="auto"' + (p.writing === 'auto' ? ' selected' : '') + '>自动</option>' +
      '<option value="vertical"' + (p.writing === 'vertical' ? ' selected' : '') + '>竖排（右起）</option>' +
      '<option value="horizontal"' + (p.writing === 'horizontal' ? ' selected' : '') + '>横排</option>' +
      '</select></label>' +
      '</section>' +
      '<section class="settings-section">' +
      '<h3>复习</h3>' +
      '<div class="np-set-row"><span><b>每日新卡上限</b><small>到期复习卡不受限</small></span>' +
      '<input type="number" min="0" max="200" step="1" value="' + p.daily + '" data-fushi-daily aria-label="每日新卡上限" style="width:72px"></div>' +
      '<label class="settings-toggle"><input type="checkbox" role="switch" data-fushi-pause' + (p.pause ? ' checked' : '') + '><span>视频句末自动暂停（精听）</span></label>' +
      '</section>' +
      '<section class="settings-section" data-fushi-dict-mount></section>' +
      '<section class="settings-section">' +
      '<h3>Anki 导出</h3>' +
      '<div class="np-set-row"><span><b>AnkiConnect 地址</b><small>电脑上 Anki 需装 AnkiConnect 插件</small></span>' +
      '<input type="url" data-fushi-anki placeholder="http://127.0.0.1:8765" value="' + esc(p.anki) + '" aria-label="AnkiConnect 地址" style="width:180px"></div>' +
      '<div class="np-set-row"><span><b>牌组</b></span>' +
      '<input type="text" data-fushi-deck value="' + esc(p.deck) + '" aria-label="牌组" style="width:140px"></div>' +
      '<div class="np-set-row"><span><b>模板</b></span>' +
      '<input type="text" data-fushi-model value="' + esc(p.model) + '" aria-label="模板" style="width:140px"></div>' +
      '<p class="settings-hint">AnkiConnect 默认只放行 localhost 来源：请在 Anki 的 AnkiConnect 配置 webCorsOriginList 里加入本站地址。也可以随时导出 TSV 手动导入。设置随日历 MD 同步（Anki 地址含本机端口，换设备按需改）。</p>' +
      '</section>' +
      '<section class="settings-section">' +
      '<h3>关于</h3>' +
      '<p class="settings-hint">Fushi 模块基于开源项目 <a href="https://github.com/hajisensai/Fushi" target="_blank" rel="noopener noreferrer">hajisensai/Fushi</a>（GPLv3）的功能设计重新实现，仅供个人学习使用。阅读器引擎 foliate-js（MIT）；词形还原参考 Yomitan 变换表思路；有声同步参考 Sasayaki 方案。书籍 / 视频 / 音频 / 词典文件只存本机，词条清单与学习进度随日历 MD 同步。</p>' +
      '</section>';
    function save(patch) {
      const dd = data();
      if (!dd) return;
      Object.assign(dd.prefs, patch);
      changed();
    }
    const fontInput = container.querySelector('[data-fushi-font]');
    fontInput.addEventListener('input', function () {
      container.querySelector('[data-fushi-font-out]').textContent = fontInput.value + 'px';
      save({ font: Number(fontInput.value) });
    });
    container.querySelector('[data-fushi-mode]').addEventListener('change', function (event) {
      save({ mode: event.target.value });
    });
    container.querySelector('[data-fushi-writing]').addEventListener('change', function (event) {
      save({ writing: event.target.value });
    });
    container.querySelector('[data-fushi-daily]').addEventListener('change', function (event) {
      save({ daily: Number(event.target.value) });
    });
    container.querySelector('[data-fushi-pause]').addEventListener('change', function (event) {
      save({ pause: event.target.checked });
    });
    container.querySelector('[data-fushi-anki]').addEventListener('change', function (event) {
      save({ anki: event.target.value.trim() });
    });
    container.querySelector('[data-fushi-deck]').addEventListener('change', function (event) {
      save({ deck: event.target.value.trim() || 'Fushi' });
    });
    container.querySelector('[data-fushi-model]').addEventListener('change', function (event) {
      save({ model: event.target.value.trim() || 'Basic' });
    });
    // 词典管理子栏目复用 FushiDict 的渲染器。
    const dictMount = container.querySelector('[data-fushi-dict-mount]');
    const dictCleanup = root.FushiDict ? root.FushiDict.renderSettingsPanel(dictMount) : null;
    return function () { if (dictCleanup) dictCleanup(); };
  }

  return {
    init: init,
    open: open,
    close: close,
    back: back,
    isOpen: function () { return !!overlay; },
    refresh: refresh,
    renderSettingsPanel: renderSettingsPanel
  };
});
