/* 花笺：Floral Notepaper（开源便签应用）的网页移植，入口与记账同款小圆按钮。
 *
 * 保留原项目核心功能，存储 / 同步 / 图片全部改走宿主链路：
 *   - 便签 CRUD + 分类管理（新建 / 重命名 / 删除，便签随分类迁移，支持拖拽移动）；
 *   - 搜索（标题 / 预览 / 正文）、按分类分组列表、钉住置顶；
 *   - Markdown 编辑器：编辑 / 分栏 / 预览三视图，格式工具栏（粗体 / 斜体 / 标题循环 /
 *     列表 / 引用 / 代码 / 分割线 / 公式），撤销重做走浏览器原生栈；
 *   - 分栏双向同步滚动：按块映射 + 线性插值（原项目 scrollSync 算法移植），
 *     异步测量可取消，图片加载 / 字号 / 分栏宽度变化后自动重测；
 *   - 预览：宿主 renderMarkdown（Lute / marked + 消毒），公式 / mermaid / 高亮 /
 *     图片外置附件与日记同一套；预览里点任务列表复选框直接写回正文；
 *   - 磁贴：钉住区便签按原项目 Tile 样式渲染（四角角标 + 自定义底色 + 明暗自适应
 *     文字色），可选 Markdown 渲染（懒加载，进视口才渲染）；
 *   - 悬浮快捷卡片：全局快捷键（默认 Alt+N，可在设置里录制）在任意页面唤起，
 *     选中文本时自动带入选区内容；卡片可拖动、可钉住、可一键进主面板；
 *   - 图片：粘贴 / 拖拽 / 工具栏选择，走宿主压缩 + 哈希外置附件链路；
 *   - 回收站：删除进回收站，可恢复 / 彻底删除 / 清空；
 *   - 导入 .md/.txt 成笺、单笺导出 .md、复制全文；
 *   - 自动保存（900ms 防抖，可关）+ Ctrl+S 立即保存，保存即 markDirty，
 *     随日历 MD「## 花笺」章节落盘与云端同步（notepaper-record.js 编解码）。
 *
 * 偏好（字号 / 默认视图 / 自动保存 / 滚动同步 / 磁贴渲染）随 MD 走；
 * 快捷键存本机并随 MD 头部「花笺快捷键」行导出 / 恢复。
 * 主题色全部走 style.css 的 --accent 变量，与全站一致。
 */
window.LifeNotepaper = (function () {
  'use strict';

  var R = window.NotepaperRecord;
  var getData = null;      // () => state.notepaper（app.js 注入）
  var onChange = null;     // 数据变化 → markDirty
  var hooks = {};          // renderMd / decorate / ingestImage / notice

  var overlay = null;
  var view = 'list';       // list | editor | trash（设置在全站设置页「花笺」栏目）
  var activeCat = '';      // '' 全部；'\u0000' 未分类
  var UNCATEGORIZED = '\u0000';
  var search = '';
  var currentId = null;
  var dirty = false;
  var saveTimer = null;
  var lastFocus = null;
  var listObserver = null; // 磁贴 Markdown 懒渲染
  var recording = false;   // 全站设置页正在录制花笺快捷键

  // 编辑器运行时
  var ed = null;           // { textarea, preview, body, divider, epoch, renderEpoch, map, mapRev, syncSource, ratio }
  var previewRenderTimer = null;
  var measureTimer = null;

  var HOTKEY_KEY = 'life.notepaper.hotkey';
  var CARD_POS_KEY = 'life.notepaper.cardpos';
  var DEFAULT_HOTKEY = 'Alt+N';
  var TILE_COLORS = ['', '#f6f3ec', '#fde8e8', '#fdf3d8', '#e6f4ea', '#e8f0fe', '#f3e8fd', '#fce7f3', '#e0f2f1'];

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  function notice(text, bad) {
    if (hooks.notice) hooks.notice(text, bad);
  }

  function data() { return getData ? getData() : R.emptyData(); }

  function touch() { if (onChange) onChange(); }

  function findNote(id) {
    var d = data();
    for (var i = 0; i < d.notes.length; i += 1) if (d.notes[i].id === id) return d.notes[i];
    return null;
  }

  function findTrash(id) {
    var d = data();
    for (var i = 0; i < d.trash.length; i += 1) if (d.trash[i].id === id) return d.trash[i];
    return null;
  }

  /* ---------------- 快捷键 ---------------- */

  function parseHotkey(str) {
    var parts = String(str || '').split('+');
    var key = parts[parts.length - 1];
    if (!key) return null;
    return {
      ctrl: parts.indexOf('Ctrl') !== -1,
      alt: parts.indexOf('Alt') !== -1,
      shift: parts.indexOf('Shift') !== -1,
      meta: parts.indexOf('Meta') !== -1,
      key: key.length === 1 ? key.toUpperCase() : key
    };
  }

  // 与翻译模块同口径：必须带 Ctrl / Alt / Meta，或是 F1–F12，避免裸键打断输入。
  function normalizeHotkey(str) {
    var hk = parseHotkey(str);
    if (!hk) return '';
    var isF = /^F([1-9]|1[0-2])$/.test(hk.key);
    if (!hk.ctrl && !hk.alt && !hk.meta && !isF) return '';
    if (hk.key === 'Control' || hk.key === 'Alt' || hk.key === 'Shift' || hk.key === 'Meta') return '';
    var parts = [];
    if (hk.ctrl) parts.push('Ctrl');
    if (hk.alt) parts.push('Alt');
    if (hk.shift) parts.push('Shift');
    if (hk.meta) parts.push('Meta');
    parts.push(hk.key);
    return parts.join('+');
  }

  function hotkeyLabel(str) {
    return String(str || '').split('+').map(function (part) {
      return part === 'Meta' ? '⌘' : part;
    }).join(' + ');
  }

  var hotkey = DEFAULT_HOTKEY;
  try {
    var storedHotkey = normalizeHotkey(localStorage.getItem(HOTKEY_KEY));
    if (storedHotkey) hotkey = storedHotkey;
  } catch (err) { /* 隐私模式沿用默认 */ }

  function persistHotkey() {
    try { localStorage.setItem(HOTKEY_KEY, hotkey); } catch (err) { /* 本次会话仍生效 */ }
  }

  function setHotkey(str) {
    var next = normalizeHotkey(str);
    if (!next) return false;
    if (window.LifeTranslate && LifeTranslate.getHotkey && LifeTranslate.getHotkey() === next) {
      notice('与翻译快捷键冲突，请换一个组合', true);
      return false;
    }
    hotkey = next;
    persistHotkey();
    window.dispatchEvent(new Event('life:notepaper-change'));
    return true;
  }

  function restoreHotkey(str) {
    var next = normalizeHotkey(str);
    if (!next || next === hotkey) return;
    hotkey = next;
    persistHotkey();
  }

  function eventMatch(event, hk) {
    var key = event.key.length === 1 ? event.key.toUpperCase() : event.key;
    if (key !== hk.key && event.code) {
      // 真实硬件键盘上 Alt+字母可能被系统字符表改写成死键 / 组合字符（event.key 不再是字母），
      // 回退按物理键位 code 匹配。code 为空（如安卓虚拟按键注入）时不猜测，避免误触发。
      var m = /^Key([A-Z])$/.exec(event.code);
      if (m) key = m[1];
      else if (/^Digit[0-9]$/.test(event.code)) key = event.code.slice(5);
      else if (/^F([1-9]|1[0-2])$/.test(event.code)) key = event.code;
    }
    return key === hk.key && !!event.ctrlKey === hk.ctrl && !!event.altKey === hk.alt &&
      !!event.shiftKey === hk.shift && !!event.metaKey === hk.meta;
  }

  /* ---------------- 通用小件 ---------------- */

  function shortStamp(stamp) {
    if (!stamp) return '';
    var year = String(new Date().getFullYear());
    return stamp.slice(0, 4) === year ? stamp.slice(5) : stamp;
  }

  function downloadText(name, text) {
    var blob = new Blob([text], { type: 'text/markdown;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
  }

  function safeFileStem(title) {
    var text = String(title || '').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
      .replace(/\s+/g, '_').replace(/_+/g, '_').replace(/^_+|_+$/g, '');
    return text.slice(0, 60) || '无标题花笺';
  }

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { notice('已复制全文'); },
        function () { notice('复制失败，请手动选择复制', true); });
      return;
    }
    notice('当前环境不支持一键复制', true);
  }

  // 明度判定（原项目 chroma.luminance 的轻量替代：sRGB 相对亮度）。
  function luminance(hex) {
    var r = parseInt(hex.slice(1, 3), 16) / 255;
    var g = parseInt(hex.slice(3, 5), 16) / 255;
    var b = parseInt(hex.slice(5, 7), 16) / 255;
    function lin(c) { return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); }
    return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  }

  function mix(hex, target, ratio) {
    var out = '#';
    for (var i = 1; i < 7; i += 2) {
      var a = parseInt(hex.slice(i, i + 2), 16);
      var b = parseInt(target.slice(i, i + 2), 16);
      out += ('0' + Math.round(a + (b - a) * ratio).toString(16)).slice(-2);
    }
    return out;
  }

  // 磁贴文字 / 角标颜色：浅底混深墨、深底混白（原项目 Tile 同思路）。
  function tileInk(color) {
    var base = color || '#f6f3ec';
    var target = luminance(base) > 0.18 ? '#1a1a18' : '#ffffff';
    return {
      bg: base,
      border: mix(base, target, 0.18),
      corner: mix(base, target, 0.3),
      title: mix(base, target, 0.4),
      text: mix(base, target, 0.65),
      faint: mix(base, target, 0.25)
    };
  }

  var CORNER_SVG =
    '<svg class="np-corner np-corner-tl" viewBox="0 0 8 8" aria-hidden="true"><path d="M0,8 L0,0 L8,0"/></svg>' +
    '<svg class="np-corner np-corner-tr" viewBox="0 0 8 8" aria-hidden="true"><path d="M0,0 L8,0 L8,8"/></svg>' +
    '<svg class="np-corner np-corner-bl" viewBox="0 0 8 8" aria-hidden="true"><path d="M0,0 L0,8 L8,8"/></svg>' +
    '<svg class="np-corner np-corner-br" viewBox="0 0 8 8" aria-hidden="true"><path d="M8,0 L8,8 L0,8"/></svg>';

  /* ---------------- 上下文菜单 ---------------- */

  var menuEl = null;
  function closeMenu() {
    if (!menuEl) return;
    menuEl.remove();
    menuEl = null;
    document.removeEventListener('pointerdown', onMenuOutside, true);
    document.removeEventListener('keydown', onMenuKey, true);
  }
  function onMenuOutside(event) {
    if (menuEl && !menuEl.contains(event.target)) closeMenu();
  }
  function onMenuKey(event) {
    if (event.key === 'Escape') { event.stopPropagation(); closeMenu(); }
  }
  // items: [{ label, danger?, run }] 或 { sep: true } 或 { label, sub: [...] }
  function openMenu(x, y, items) {
    closeMenu();
    menuEl = document.createElement('div');
    menuEl.className = 'np-menu';
    menuEl.setAttribute('role', 'menu');
    function fill(container, list) {
      list.forEach(function (item) {
        if (item.sep) {
          var hr = document.createElement('div');
          hr.className = 'np-menu-sep';
          container.appendChild(hr);
          return;
        }
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'np-menu-item' + (item.danger ? ' is-danger' : '') + (item.active ? ' is-active' : '');
        btn.textContent = item.label;
        btn.setAttribute('role', 'menuitem');
        btn.addEventListener('click', function (event) {
          event.stopPropagation();
          if (item.sub) {
            var sub = container.querySelector('.np-menu-sub');
            if (sub) sub.remove();
            var box = document.createElement('div');
            box.className = 'np-menu-sub';
            fill(box, item.sub);
            container.appendChild(box);
            return;
          }
          closeMenu();
          item.run();
        });
        container.appendChild(btn);
      });
    }
    fill(menuEl, items);
    document.body.appendChild(menuEl);
    var rect = menuEl.getBoundingClientRect();
    var left = Math.min(x, window.innerWidth - rect.width - 8);
    var top = Math.min(y, window.innerHeight - rect.height - 8);
    menuEl.style.left = Math.max(8, left) + 'px';
    menuEl.style.top = Math.max(8, top) + 'px';
    setTimeout(function () {
      document.addEventListener('pointerdown', window.LifeOutside ? LifeOutside.guard(onMenuOutside) : onMenuOutside, true);
      document.addEventListener('keydown', onMenuKey, true);
    }, 0);
  }

  /* ---------------- 数据操作 ---------------- */

  function createNote(fields) {
    var d = data();
    var note = R.normalizeNote(Object.assign({
      id: R.newId(),
      createdAt: R.nowStamp(),
      updatedAt: R.nowStamp(),
      category: activeCat && activeCat !== UNCATEGORIZED ? activeCat : ''
    }, fields || {}));
    d.notes.unshift(note);
    if (note.category && d.cats.indexOf(note.category) < 0) d.cats.push(note.category);
    touch();
    return note;
  }

  function saveNoteFields(note, fields) {
    var changed = false;
    Object.keys(fields).forEach(function (key) {
      if (note[key] !== fields[key]) { note[key] = fields[key]; changed = true; }
    });
    if (changed) {
      note.updatedAt = R.nowStamp();
      touch();
    }
    return changed;
  }

  function deleteNote(id) {
    var d = data();
    var index = -1;
    for (var i = 0; i < d.notes.length; i += 1) if (d.notes[i].id === id) { index = i; break; }
    if (index < 0) return;
    var note = d.notes.splice(index, 1)[0];
    note.deletedAt = R.nowStamp();
    d.trash.unshift(note);
    touch();
    notice('已移入回收站');
  }

  function restoreNote(id) {
    var d = data();
    var index = -1;
    for (var i = 0; i < d.trash.length; i += 1) if (d.trash[i].id === id) { index = i; break; }
    if (index < 0) return;
    var note = d.trash.splice(index, 1)[0];
    note.deletedAt = '';
    d.notes.unshift(note);
    touch();
  }

  function purgeNote(id) {
    var d = data();
    d.trash = d.trash.filter(function (note) { return note.id !== id; });
    getData().trash = d.trash;
    touch();
  }

  function moveNote(id, category) {
    var note = findNote(id);
    if (!note) return;
    var cat = category === UNCATEGORIZED ? '' : R.cleanCat(category);
    if (note.category === cat) return;
    note.category = cat;
    note.updatedAt = R.nowStamp();
    var d = data();
    if (cat && d.cats.indexOf(cat) < 0) d.cats.push(cat);
    touch();
  }

  function addCategory(name) {
    var cat = R.cleanCat(name);
    if (!cat) { notice('分类名不能为空', true); return false; }
    var d = data();
    if (d.cats.indexOf(cat) >= 0) { notice('分类「' + cat + '」已存在', true); return false; }
    d.cats.push(cat);
    touch();
    return true;
  }

  function renameCategory(oldName, newName) {
    var cat = R.cleanCat(newName);
    var d = data();
    if (!cat || cat === oldName) return false;
    if (d.cats.indexOf(cat) >= 0) { notice('分类「' + cat + '」已存在', true); return false; }
    d.cats = d.cats.map(function (name) { return name === oldName ? cat : name; });
    getData().cats = d.cats;
    d.notes.forEach(function (note) { if (note.category === oldName) note.category = cat; });
    d.trash.forEach(function (note) { if (note.category === oldName) note.category = cat; });
    if (activeCat === oldName) activeCat = cat;
    touch();
    return true;
  }

  function deleteCategory(name) {
    var d = data();
    d.cats = d.cats.filter(function (cat) { return cat !== name; });
    getData().cats = d.cats;
    d.notes.forEach(function (note) { if (note.category === name) note.category = ''; });
    if (activeCat === name) activeCat = '';
    touch();
  }

  /* ---------------- 主面板 ---------------- */

  function open() {
    if (overlay) { overlay.focus(); return; }
    lastFocus = document.activeElement;
    overlay = document.createElement('div');
    overlay.className = 'expense-modal np-modal';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', '花笺');
    overlay.tabIndex = -1;
    overlay.innerHTML =
      '<div class="np-shell">' +
      '  <header class="np-head">' +
      '    <h2 class="np-title-main">花笺</h2>' +
      '    <span class="np-count" data-np-count></span>' +
      '    <div class="np-head-actions">' +
      '      <button type="button" class="btn btn-sm btn-primary" data-np-new>＋ 新笺</button>' +
      '      <button type="button" class="btn btn-sm" data-np-import>导入</button>' +
      '      <button type="button" class="btn btn-sm" data-np-trash>回收站</button>' +
      '      <button type="button" class="np-close" data-np-close aria-label="关闭花笺">×</button>' +
      '    </div>' +
      '  </header>' +
      '  <div class="np-main" data-np-main></div>' +
      '</div>';
    document.body.appendChild(overlay);
    document.body.classList.add('modal-open');
    overlay.querySelector('[data-np-close]').addEventListener('click', close);
    overlay.querySelector('[data-np-new]').addEventListener('click', function () {
      var note = createNote({});
      openEditor(note.id, true);
    });
    overlay.querySelector('[data-np-import]').addEventListener('click', importFiles);
    overlay.querySelector('[data-np-trash]').addEventListener('click', function () { showView('trash'); });
    document.addEventListener('keydown', onKey);
    window.addEventListener('hashchange', close);
    view = 'list';
    renderList();
    overlay.focus();
  }

  function close() {
    if (!overlay) return;
    flushEditorSave();
    teardownEditor();
    closeMenu();
    if (listObserver) { listObserver.disconnect(); listObserver = null; }
    document.removeEventListener('keydown', onKey);
    window.removeEventListener('hashchange', close);
    overlay.remove();
    overlay = null;
    currentId = null;
    if (!document.querySelector('.expense-modal')) document.body.classList.remove('modal-open');
    if (lastFocus && lastFocus.focus) lastFocus.focus();
    lastFocus = null;
  }

  function onKey(event) {
    if (event.key !== 'Escape') return;
    if (menuEl) return;                       // 菜单自己吃 Esc
    if (document.querySelector('.img-lightbox')) return;
    if (window.MdQuick && MdQuick.dismiss()) { event.preventDefault(); return; }
    event.preventDefault();
    back();
  }

  // 安卓返回手势 / Esc 同层级：编辑 → 列表；回收站 → 列表；列表 → 关闭。
  function back() {
    if (!overlay) return false;
    if (view === 'editor') { showView('list'); return true; }
    if (view === 'trash') { showView('list'); return true; }
    close();
    return false;
  }

  function main() { return overlay ? overlay.querySelector('[data-np-main]') : null; }

  function updateCount() {
    var el = overlay && overlay.querySelector('[data-np-count]');
    if (el) el.textContent = data().notes.length + ' 笺';
  }

  function showView(next) {
    flushEditorSave();
    if (view === 'editor' && next !== 'editor') teardownEditor();
    view = next;
    if (next === 'list') renderList();
    else if (next === 'trash') renderTrash();
  }

  /* ---------------- 列表视图 ---------------- */

  function visibleNotes() {
    var d = data();
    var query = search.trim().toLowerCase();
    return d.notes.filter(function (note) {
      if (activeCat === UNCATEGORIZED && note.category) return false;
      if (activeCat && activeCat !== UNCATEGORIZED && note.category !== activeCat) return false;
      if (!query) return true;
      var haystack = (note.title + ' ' + R.buildPreview(note.content) + ' ' + note.content).toLowerCase();
      return haystack.indexOf(query) >= 0;
    });
  }

  function sortNotes(list) {
    return list.slice().sort(function (a, b) {
      return b.updatedAt.localeCompare(a.updatedAt);
    });
  }

  function renderList() {
    var box = main();
    if (!box) return;
    if (listObserver) { listObserver.disconnect(); listObserver = null; }
    updateCount();
    var d = data();
    var counts = {};
    d.notes.forEach(function (note) {
      var key = note.category || UNCATEGORIZED;
      counts[key] = (counts[key] || 0) + 1;
    });
    var cats = '';
    cats += '<button type="button" class="np-cat' + (activeCat === '' ? ' is-active' : '') +
      '" data-cat="">全部<span>' + d.notes.length + '</span></button>';
    cats += '<button type="button" class="np-cat' + (activeCat === UNCATEGORIZED ? ' is-active' : '') +
      '" data-cat="' + UNCATEGORIZED + '">未分类<span>' + (counts[UNCATEGORIZED] || 0) + '</span></button>';
    d.cats.forEach(function (cat) {
      cats += '<button type="button" class="np-cat' + (activeCat === cat ? ' is-active' : '') +
        '" data-cat="' + esc(cat) + '" data-cat-named="' + esc(cat) + '">' + esc(cat) +
        '<span>' + (counts[cat] || 0) + '</span></button>';
    });
    box.innerHTML =
      '<div class="np-layout">' +
      '  <aside class="np-side">' +
      '    <input type="search" class="np-search" data-np-search placeholder="搜索标题或内容…" value="' + esc(search) + '" aria-label="搜索花笺">' +
      '    <div class="np-cats" data-np-cats>' + cats + '</div>' +
      '    <form class="np-cat-add" data-np-cat-add>' +
      '      <input type="text" maxlength="40" placeholder="新分类名" aria-label="新分类名" data-quick-skip="1">' +
      '      <button type="submit" class="btn btn-sm">添加</button>' +
      '    </form>' +
      '  </aside>' +
      '  <div class="np-list" data-np-list></div>' +
      '</div>';
    var searchInput = box.querySelector('[data-np-search]');
    var searchTimer = null;
    searchInput.addEventListener('input', function () {
      search = searchInput.value;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(renderNoteCards, 120);
    });
    box.querySelector('[data-np-cats]').addEventListener('click', function (event) {
      var btn = event.target.closest('[data-cat]');
      if (!btn) return;
      activeCat = btn.getAttribute('data-cat');
      renderList();
    });
    box.querySelector('[data-np-cats]').addEventListener('contextmenu', function (event) {
      var btn = event.target.closest('[data-cat-named]');
      if (!btn) return;
      event.preventDefault();
      categoryMenu(btn.getAttribute('data-cat-named'), event.clientX, event.clientY);
    });
    // 拖拽移动到分类（桌面）；触屏走卡片菜单「移动到分类」。
    var catsBox = box.querySelector('[data-np-cats]');
    catsBox.addEventListener('dragover', function (event) {
      var btn = event.target.closest('[data-cat]');
      if (!btn) return;
      event.preventDefault();
      btn.classList.add('is-drop');
    });
    catsBox.addEventListener('dragleave', function (event) {
      var btn = event.target.closest('[data-cat]');
      if (btn) btn.classList.remove('is-drop');
    });
    catsBox.addEventListener('drop', function (event) {
      var btn = event.target.closest('[data-cat]');
      if (!btn) return;
      event.preventDefault();
      btn.classList.remove('is-drop');
      var id = event.dataTransfer.getData('text/np-id');
      if (id) { moveNote(id, btn.getAttribute('data-cat')); renderList(); }
    });
    box.querySelector('[data-np-cat-add]').addEventListener('submit', function (event) {
      event.preventDefault();
      var input = event.currentTarget.querySelector('input');
      if (addCategory(input.value)) { input.value = ''; renderList(); }
    });
    renderNoteCards();
  }

  function categoryMenu(cat, x, y) {
    openMenu(x, y, [
      { label: '重命名分类', run: function () {
        var name = window.prompt('重命名分类「' + cat + '」为：', cat);
        if (name !== null && renameCategory(cat, name)) renderList();
      } },
      { label: '删除分类（便签移入未分类）', danger: true, run: function () {
        if (!window.confirm('删除分类「' + cat + '」？其中的便签会移入「未分类」，不会被删除。')) return;
        deleteCategory(cat);
        renderList();
      } }
    ]);
  }

  function noteCard(note) {
    var card = document.createElement('article');
    card.className = 'np-card' + (note.pinned ? ' is-pinned' : '');
    card.tabIndex = 0;
    card.setAttribute('role', 'button');
    card.setAttribute('aria-label', '打开花笺 ' + R.displayTitle(note));
    card.draggable = true;
    card.dataset.npId = note.id;
    var ink = note.color ? tileInk(note.color) : null;
    if (ink) {
      card.style.background = ink.bg;
      card.style.borderColor = ink.border;
      card.classList.add('is-tile');
    }
    var titleColor = ink ? ink.title : '';
    var textColor = ink ? ink.text : '';
    card.innerHTML =
      (note.pinned ? '<span class="np-pin-flag" title="已钉住">📌</span>' : '') +
      '<h3 class="np-card-title"' + (titleColor ? ' style="color:' + titleColor + '"' : '') + '>' +
      esc(R.displayTitle(note)) + '</h3>' +
      '<div class="np-card-body' + (data().prefs.tileMd ? ' is-md' : '') + '"' +
      (textColor ? ' style="color:' + textColor + '"' : '') + '></div>' +
      '<footer class="np-card-meta"' + (ink ? ' style="color:' + ink.faint + '"' : '') + '>' +
      '<span>' + R.countChars(note.content) + ' 字</span>' +
      (note.category ? '<span>' + esc(note.category) + '</span>' : '') +
      '<span>' + esc(shortStamp(note.updatedAt)) + '</span>' +
      '<button type="button" class="np-card-more" aria-label="更多操作">⋯</button>' +
      '</footer>' +
      (ink ? CORNER_SVG : '');
    var bodyEl = card.querySelector('.np-card-body');
    if (data().prefs.tileMd && note.content.trim()) {
      bodyEl.dataset.md = '1';
      bodyEl.textContent = R.buildPreview(note.content).slice(0, 160);
    } else {
      bodyEl.textContent = R.buildPreview(note.content).slice(0, 160) || '（空）';
    }
    card.addEventListener('click', function (event) {
      if (event.target.closest('.np-card-more')) return;
      openEditor(note.id, false);
    });
    card.addEventListener('keydown', function (event) {
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); openEditor(note.id, false); }
    });
    card.querySelector('.np-card-more').addEventListener('click', function (event) {
      event.stopPropagation();
      var rect = event.currentTarget.getBoundingClientRect();
      noteMenu(note.id, rect.left, rect.bottom + 4);
    });
    card.addEventListener('contextmenu', function (event) {
      event.preventDefault();
      noteMenu(note.id, event.clientX, event.clientY);
    });
    card.addEventListener('dragstart', function (event) {
      event.dataTransfer.setData('text/np-id', note.id);
      event.dataTransfer.effectAllowed = 'move';
    });
    return card;
  }

  function renderNoteCards() {
    var box = overlay && overlay.querySelector('[data-np-list]');
    if (!box) return;
    if (listObserver) { listObserver.disconnect(); listObserver = null; }
    var notes = visibleNotes();
    var pinned = sortNotes(notes.filter(function (note) { return note.pinned; }));
    var rest = sortNotes(notes.filter(function (note) { return !note.pinned; }));
    box.innerHTML = '';
    if (!notes.length) {
      box.innerHTML = '<p class="np-empty">' +
        (search.trim() ? '没有匹配「' + esc(search.trim()) + '」的花笺。' : '这里还没有花笺，点「＋ 新笺」写下第一张。') + '</p>';
      return;
    }
    function section(title, list) {
      if (!list.length) return;
      var head = document.createElement('h4');
      head.className = 'np-group-title';
      head.textContent = title;
      box.appendChild(head);
      var grid = document.createElement('div');
      grid.className = 'np-grid';
      list.forEach(function (note) { grid.appendChild(noteCard(note)); });
      box.appendChild(grid);
    }
    section('钉住', pinned);
    section(pinned.length ? '其他' : '全部花笺', rest);
    // 磁贴 Markdown 懒渲染：进视口才调宿主渲染器，长列表零启动开销。
    var pending = box.querySelectorAll('.np-card-body[data-md]');
    if (pending.length && typeof IntersectionObserver === 'function' && hooks.renderMd) {
      listObserver = new IntersectionObserver(function (entries) {
        entries.forEach(function (entry) {
          if (!entry.isIntersecting) return;
          var el = entry.target;
          listObserver.unobserve(el);
          var card = el.closest('[data-np-id]');
          var note = card && findNote(card.dataset.npId);
          if (!note) return;
          var source = note.content.length > 4000 ? note.content.slice(0, 4000) + '\n\n…' : note.content;
          hooks.renderMd(source).then(function (html) {
            if (!el.isConnected) return;
            el.innerHTML = html;
            el.classList.add('md-body');
            if (hooks.decorate) hooks.decorate(el);
            // 磁贴里的任务复选框保持只读展示：点击不写回（进编辑器才可勾选）。
            el.querySelectorAll('input[type="checkbox"]').forEach(function (box) {
              box.disabled = true;
            });
          }).catch(function () { /* 保留纯文本预览 */ });
        });
      }, { root: box, rootMargin: '200px' });
      pending.forEach(function (el) { listObserver.observe(el); });
    }
  }

  function noteMenu(id, x, y) {
    var note = findNote(id);
    if (!note) return;
    var d = data();
    var moveSub = [{ label: '未分类', active: !note.category, run: function () { moveNote(id, UNCATEGORIZED); refreshCurrentView(); } }];
    d.cats.forEach(function (cat) {
      moveSub.push({ label: cat, active: note.category === cat, run: function () { moveNote(id, cat); refreshCurrentView(); } });
    });
    var colorSub = TILE_COLORS.map(function (color) {
      return {
        label: color ? '● ' + color : '默认底色',
        active: (note.color || '') === color,
        run: function () { saveNoteFields(note, { color: color }); refreshCurrentView(); }
      };
    });
    openMenu(x, y, [
      { label: '打开', run: function () { openEditor(id, false); } },
      { label: note.pinned ? '取消钉住' : '钉住置顶', run: function () { saveNoteFields(note, { pinned: !note.pinned }); refreshCurrentView(); } },
      { label: '移动到分类 ▸', sub: moveSub },
      { label: '磁贴底色 ▸', sub: colorSub },
      { sep: true },
      { label: '导出 .md', run: function () { downloadText(safeFileStem(R.displayTitle(note)) + '.md', note.content); } },
      { label: '复制全文', run: function () { copyText(note.content); } },
      { sep: true },
      { label: '移入回收站', danger: true, run: function () {
        deleteNote(id);
        if (currentId === id) { currentId = null; showView('list'); } else refreshCurrentView();
      } }
    ]);
  }

  function refreshCurrentView() {
    if (!overlay) return;
    if (view === 'list') renderNoteCards();
    else if (view === 'trash') renderTrash();
    else if (view === 'editor') {
      // 编辑器里通过菜单改分类 / 钉住 / 底色：同步头部控件状态。
      var note = findNote(currentId);
      if (note) {
        var select = overlay.querySelector('[data-np-cat]');
        if (select) {
          select.innerHTML = '<option value="">未分类</option>' + data().cats.map(function (cat) {
            return '<option value="' + esc(cat) + '">' + esc(cat) + '</option>';
          }).join('');
          select.value = note.category;
        }
        var pinBtn = overlay.querySelector('[data-np-pin]');
        if (pinBtn) {
          pinBtn.classList.toggle('is-on', note.pinned);
          pinBtn.setAttribute('aria-pressed', String(note.pinned));
          pinBtn.title = note.pinned ? '取消钉住' : '钉住置顶';
        }
      }
    }
    updateCount();
  }

  /* ---------------- 导入 ---------------- */

  function importFiles() {
    var picker = document.createElement('input');
    picker.type = 'file';
    picker.accept = '.md,.markdown,.txt,text/markdown,text/plain';
    picker.multiple = true;
    picker.hidden = true;
    picker.dataset.quickSkip = '1';
    document.body.appendChild(picker);
    picker.addEventListener('change', function () {
      var files = Array.prototype.slice.call(picker.files || []);
      picker.remove();
      if (!files.length) return;
      var done = 0;
      files.forEach(function (file) {
        file.text().then(function (text) {
          createNote({
            title: file.name.replace(/\.(md|markdown|txt)$/i, ''),
            content: text.replace(/\r\n?/g, '\n')
          });
        }).catch(function () {
          notice('「' + file.name + '」读取失败', true);
        }).then(function () {
          done += 1;
          if (done === files.length) {
            notice('已导入 ' + files.length + ' 个文件');
            if (view === 'list') renderList();
            updateCount();
          }
        });
      });
    });
    picker.click();
  }

  /* ---------------- 回收站 ---------------- */

  function renderTrash() {
    var box = main();
    if (!box) return;
    var d = data();
    var rows = '';
    sortNotes(d.trash).forEach(function (note) {
      rows += '<div class="np-trash-row" data-np-id="' + note.id + '">' +
        '<div class="np-trash-info"><b>' + esc(R.displayTitle(note)) + '</b>' +
        '<span>' + R.countChars(note.content) + ' 字 · 删除于 ' + esc(shortStamp(note.deletedAt)) + '</span></div>' +
        '<button type="button" class="btn btn-sm" data-restore>恢复</button>' +
        '<button type="button" class="btn btn-sm np-danger" data-purge>彻底删除</button>' +
        '</div>';
    });
    box.innerHTML =
      '<div class="np-subpage">' +
      '<div class="np-subpage-head"><button type="button" class="btn btn-sm" data-np-back>‹ 返回</button>' +
      '<h3>回收站</h3>' +
      (d.trash.length ? '<button type="button" class="btn btn-sm np-danger" data-np-empty-trash>清空回收站</button>' : '') +
      '</div>' +
      (rows || '<p class="np-empty">回收站是空的。删除的花笺会先移到这里，可随时恢复。</p>') +
      '</div>';
    box.querySelector('[data-np-back]').addEventListener('click', function () { showView('list'); });
    var emptyBtn = box.querySelector('[data-np-empty-trash]');
    if (emptyBtn) emptyBtn.addEventListener('click', function () {
      if (!window.confirm('清空回收站？' + d.trash.length + ' 张花笺将被彻底删除，无法恢复。')) return;
      getData().trash = [];
      touch();
      renderTrash();
    });
    box.addEventListener('click', function (event) {
      var row = event.target.closest('[data-np-id]');
      if (!row) return;
      var id = row.dataset.npId;
      if (event.target.closest('[data-restore]')) { restoreNote(id); renderTrash(); updateCount(); }
      else if (event.target.closest('[data-purge]')) {
        var note = findTrash(id);
        if (!window.confirm('彻底删除「' + (note ? R.displayTitle(note) : '') + '」？无法恢复。')) return;
        purgeNote(id);
        renderTrash();
      }
    });
  }

  /* ---------------- 设置（渲染进全站设置页「花笺」栏目） ---------------- */

  var stopHotkeyRecord = null; // 录制中的收尾函数：设置页关闭时调用，防监听器泄漏

  // 偏好变更后同步已打开的花笺界面：字号即时生效，磁贴开关重渲染列表。
  function applyPrefsLive() {
    if (!overlay) return;
    if (ed && ed.body) ed.body.style.setProperty('--np-font', data().prefs.fontSize + 'px');
    if (view === 'list') renderNoteCards();
    if (ed && ed.mode === 'split') scheduleMeasure();
  }

  // container 由全站设置页提供；返回清理函数（设置页关闭 / 切栏目时调用）。
  function renderSettingsPanel(container) {
    var prefs = data().prefs;
    function toggleRow(key, label, hint) {
      return '<label class="np-set-row"><span><b>' + label + '</b><small>' + hint + '</small></span>' +
        '<input type="checkbox" data-pref="' + key + '"' + (prefs[key] ? ' checked' : '') + '></label>';
    }
    container.innerHTML =
      '<label class="np-set-row"><span><b>编辑器字号</b><small>编辑与预览正文的字号</small></span>' +
      '<span class="np-set-font"><input type="range" min="12" max="24" step="1" value="' + prefs.fontSize + '" data-np-font aria-label="编辑器字号">' +
      '<output data-np-font-out>' + prefs.fontSize + 'px</output></span></label>' +
      '<label class="np-set-row"><span><b>默认视图</b><small>打开花笺时的编辑 layout</small></span>' +
      '<select data-np-viewmode aria-label="默认视图">' +
      '<option value="edit"' + (prefs.viewMode === 'edit' ? ' selected' : '') + '>编辑</option>' +
      '<option value="split"' + (prefs.viewMode === 'split' ? ' selected' : '') + '>分栏</option>' +
      '<option value="preview"' + (prefs.viewMode === 'preview' ? ' selected' : '') + '>预览</option>' +
      '</select></label>' +
      toggleRow('autoSave', '自动保存', '停止输入 0.9 秒后自动保存；Ctrl+S 随时立即保存') +
      toggleRow('scrollSync', '分栏滚动同步', '编辑与预览按块对齐双向滚动') +
      toggleRow('tileMd', '磁贴渲染 Markdown', '列表卡片渲染 Markdown（进视口才渲染）') +
      '<div class="np-set-row"><span><b>快捷卡片快捷键</b><small>任意页面唤起悬浮花笺；选中文本时自动带入</small></span>' +
      '<button type="button" class="btn btn-sm np-hotkey" data-np-hotkey>' + esc(hotkeyLabel(hotkey)) + '</button></div>' +
      '<p class="np-set-note">偏好与便签随日历文件保存并同步；快捷键同时存本机。主题色跟随全站设置。</p>';
    var fontInput = container.querySelector('[data-np-font]');
    fontInput.addEventListener('input', function () {
      container.querySelector('[data-np-font-out]').textContent = fontInput.value + 'px';
      data().prefs.fontSize = Number(fontInput.value);
      touch();
      applyPrefsLive();
    });
    container.querySelector('[data-np-viewmode]').addEventListener('change', function (event) {
      data().prefs.viewMode = event.target.value;
      touch();
    });
    container.querySelectorAll('[data-pref]').forEach(function (input) {
      input.addEventListener('change', function () {
        data().prefs[input.getAttribute('data-pref')] = input.checked;
        touch();
        applyPrefsLive();
      });
    });
    var hotkeyBtn = container.querySelector('[data-np-hotkey]');
    hotkeyBtn.addEventListener('click', function () {
      if (recording) return;
      recording = true;
      hotkeyBtn.textContent = '按下新快捷键…（Esc 取消）';
      hotkeyBtn.classList.add('is-recording');
      function finish() {
        recording = false;
        stopHotkeyRecord = null;
        hotkeyBtn.classList.remove('is-recording');
        hotkeyBtn.textContent = hotkeyLabel(hotkey);
        document.removeEventListener('keydown', onRecord, true);
      }
      function onRecord(event) {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (event.key === 'Escape') { finish(); return; }
        if (event.key === 'Control' || event.key === 'Alt' || event.key === 'Shift' || event.key === 'Meta') return;
        var parts = [];
        if (event.ctrlKey) parts.push('Ctrl');
        if (event.altKey) parts.push('Alt');
        if (event.shiftKey) parts.push('Shift');
        if (event.metaKey) parts.push('Meta');
        parts.push(event.key.length === 1 ? event.key.toUpperCase() : event.key);
        var combo = normalizeHotkey(parts.join('+'));
        if (!combo) { notice('需要 Ctrl / Alt / ⌘ 修饰键，或 F1–F12', true); return; }
        if (setHotkey(combo)) finish();
      }
      stopHotkeyRecord = finish;
      document.addEventListener('keydown', onRecord, true);
    });
    return function () { if (stopHotkeyRecord) stopHotkeyRecord(); };
  }

  /* ---------------- 编辑器 ---------------- */

  var FORMAT_BUTTONS = [
    { id: 'bold', label: 'B', title: '粗体 (Ctrl+B)', style: 'font-weight:700' },
    { id: 'italic', label: 'I', title: '斜体 (Ctrl+I)', style: 'font-style:italic' },
    { id: 'heading', label: 'H', title: '标题级别循环' },
    { id: 'ul', label: '•≡', title: '无序列表' },
    { id: 'ol', label: '1≡', title: '有序列表' },
    { id: 'quote', label: '❝', title: '引用' },
    { id: 'code', label: '</>', title: '代码（选区多行成代码块）' },
    { id: 'hr', label: '―', title: '分割线' },
    { id: 'inlineMath', label: '$x$', title: '行内公式' },
    { id: 'blockMath', label: '$$', title: '块级公式' }
  ];

  function openEditor(id, focusTitle) {
    var note = findNote(id);
    if (!note) return;
    flushEditorSave();
    teardownEditor();
    currentId = id;
    view = 'editor';
    dirty = false;
    var box = main();
    if (!box) return;
    var prefs = data().prefs;
    var mode = prefs.viewMode;
    var toolbar = FORMAT_BUTTONS.map(function (btn) {
      return '<button type="button" class="np-fmt" data-fmt="' + btn.id + '" title="' + esc(btn.title) + '"' +
        (btn.style ? ' style="' + btn.style + '"' : '') + '>' + btn.label + '</button>';
    }).join('');
    var catOptions = '<option value="">未分类</option>' + data().cats.map(function (cat) {
      return '<option value="' + esc(cat) + '"' + (note.category === cat ? ' selected' : '') + '>' + esc(cat) + '</option>';
    }).join('');
    box.innerHTML =
      '<div class="np-editor" data-mode="' + mode + '">' +
      '  <div class="np-editor-head">' +
      '    <button type="button" class="btn btn-sm" data-np-back aria-label="返回列表">‹</button>' +
      '    <input type="text" class="np-title-input" data-np-title maxlength="120" placeholder="标题" value="' + esc(note.title) + '" aria-label="花笺标题" data-quick-skip="1">' +
      '    <span class="np-savestate" data-np-savestate>已保存</span>' +
      '    <button type="button" class="np-icon-btn' + (note.pinned ? ' is-on' : '') + '" data-np-pin title="' + (note.pinned ? '取消钉住' : '钉住置顶') + '" aria-pressed="' + note.pinned + '">📌</button>' +
      '    <button type="button" class="np-icon-btn" data-np-more title="更多操作">⋯</button>' +
      '  </div>' +
      '  <div class="np-editor-meta">' +
      '    <select data-np-cat aria-label="分类">' + catOptions + '</select>' +
      '    <span data-np-words>' + R.countChars(note.content) + ' 字</span>' +
      '    <span class="np-stamps">创建 ' + esc(shortStamp(note.createdAt)) + ' · 更新 <span data-np-updated>' + esc(shortStamp(note.updatedAt)) + '</span></span>' +
      '  </div>' +
      '  <div class="np-toolbar">' +
      '    <div class="np-viewgroup" role="group" aria-label="视图模式">' +
      '      <button type="button" data-mode-btn="edit"' + (mode === 'edit' ? ' class="is-on" aria-pressed="true"' : ' aria-pressed="false"') + '>编辑</button>' +
      '      <button type="button" data-mode-btn="split"' + (mode === 'split' ? ' class="is-on" aria-pressed="true"' : ' aria-pressed="false"') + '>分栏</button>' +
      '      <button type="button" data-mode-btn="preview"' + (mode === 'preview' ? ' class="is-on" aria-pressed="true"' : ' aria-pressed="false"') + '>预览</button>' +
      '    </div>' +
      '    <div class="np-fmtgroup">' + toolbar + '</div>' +
      '    <div class="np-fmtgroup">' +
      '      <button type="button" class="np-fmt" data-np-undo title="撤销 (Ctrl+Z)">↶</button>' +
      '      <button type="button" class="np-fmt" data-np-redo title="重做 (Ctrl+Y)">↷</button>' +
      '      <button type="button" class="np-fmt" data-np-image title="插入图片（也可直接粘贴 / 拖拽）">🖼</button>' +
      '      <button type="button" class="np-fmt" data-np-save title="立即保存 (Ctrl+S)">💾</button>' +
      '    </div>' +
      '  </div>' +
      '  <div class="np-editor-body" data-np-body style="--np-font:' + prefs.fontSize + 'px">' +
      '    <div class="np-edit-pane"><textarea class="np-textarea" data-np-textarea placeholder="写点什么…支持 Markdown" aria-label="花笺正文" spellcheck="false"></textarea></div>' +
      '    <div class="np-divider" data-np-divider role="separator" aria-orientation="vertical" title="拖动调整分栏宽度"></div>' +
      '    <div class="np-preview-pane" data-np-preview-pane><div class="np-preview md-body" data-np-preview></div></div>' +
      '  </div>' +
      '</div>';
    var root = box.querySelector('.np-editor');
    var textarea = box.querySelector('[data-np-textarea]');
    textarea.value = note.content;
    // 纯文本框图片钩子（md-quick.js）：走与粘贴相同的宿主入库链路。
    textarea.__quickImageHook = function (files) { insertImages(files, textarea); };
    ed = {
      root: root,
      textarea: textarea,
      preview: box.querySelector('[data-np-preview]'),
      previewPane: box.querySelector('[data-np-preview-pane]'),
      body: box.querySelector('[data-np-body]'),
      divider: box.querySelector('[data-np-divider]'),
      mode: mode,
      epoch: 0,
      renderEpoch: 0,
      map: null,
      mapRev: null,
      syncSource: null,
      ratio: 0.5
    };
    box.querySelector('[data-np-back]').addEventListener('click', function () { showView('list'); });
    var titleInput = box.querySelector('[data-np-title]');
    titleInput.addEventListener('input', markEditorDirty);
    textarea.addEventListener('input', markEditorDirty);
    textarea.addEventListener('paste', function (event) {
      var files = event.clipboardData && event.clipboardData.files;
      var images = files ? Array.prototype.filter.call(files, function (f) { return /^image\//.test(f.type); }) : [];
      if (images.length) { event.preventDefault(); insertImages(images, textarea); }
    });
    textarea.addEventListener('drop', function (event) {
      var files = event.dataTransfer && event.dataTransfer.files;
      var images = files ? Array.prototype.filter.call(files, function (f) { return /^image\//.test(f.type); }) : [];
      if (images.length) { event.preventDefault(); insertImages(images, textarea); }
    });
    textarea.addEventListener('keydown', function (event) {
      if ((event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey) {
        var key = event.key.toLowerCase();
        if (key === 'b') { event.preventDefault(); applyFormat(textarea, 'bold'); }
        else if (key === 'i') { event.preventDefault(); applyFormat(textarea, 'italic'); }
      }
      // Tab 缩进两空格（原项目 tabIndentSize 默认 2）。
      if (event.key === 'Tab' && !event.ctrlKey && !event.metaKey && !event.altKey) {
        event.preventDefault();
        insertAtCursor(textarea, '  ');
      }
    });
    box.querySelector('[data-np-cat]').addEventListener('change', function (event) {
      var noteNow = findNote(currentId);
      if (!noteNow) return;
      flushEditorSave();
      moveNote(currentId, event.target.value || UNCATEGORIZED);
    });
    box.querySelector('[data-np-pin]').addEventListener('click', function (event) {
      var noteNow = findNote(currentId);
      if (!noteNow) return;
      saveNoteFields(noteNow, { pinned: !noteNow.pinned });
      event.currentTarget.classList.toggle('is-on', noteNow.pinned);
      event.currentTarget.setAttribute('aria-pressed', String(noteNow.pinned));
      event.currentTarget.title = noteNow.pinned ? '取消钉住' : '钉住置顶';
    });
    box.querySelector('[data-np-more]').addEventListener('click', function (event) {
      var rect = event.currentTarget.getBoundingClientRect();
      noteMenu(currentId, rect.left, rect.bottom + 4);
    });
    box.querySelectorAll('[data-fmt]').forEach(function (btn) {
      btn.addEventListener('click', function () { applyFormat(textarea, btn.getAttribute('data-fmt')); });
    });
    box.querySelector('[data-np-undo]').addEventListener('click', function () { editorCommand(textarea, 'undo'); });
    box.querySelector('[data-np-redo]').addEventListener('click', function () { editorCommand(textarea, 'redo'); });
    box.querySelector('[data-np-save]').addEventListener('click', function () { flushEditorSave(true); });
    box.querySelector('[data-np-image]').addEventListener('click', function () {
      var picker = document.createElement('input');
      picker.type = 'file';
      picker.accept = 'image/*';
      picker.multiple = true;
      picker.hidden = true;
      picker.dataset.quickSkip = '1';
      document.body.appendChild(picker);
      picker.addEventListener('change', function () {
        var files = Array.prototype.slice.call(picker.files || []);
        picker.remove();
        if (files.length) insertImages(files, textarea);
      });
      picker.click();
    });
    box.querySelectorAll('[data-mode-btn]').forEach(function (btn) {
      btn.addEventListener('click', function () { setEditorMode(btn.getAttribute('data-mode-btn')); });
    });
    // 预览任务列表：点复选框写回正文第 n 个任务行。
    ed.preview.addEventListener('click', function (event) {
      var boxEl = event.target.closest('input[type="checkbox"]');
      if (!boxEl) return;
      event.preventDefault();
      var boxes = Array.prototype.slice.call(ed.preview.querySelectorAll('input[type="checkbox"]'));
      var index = boxes.indexOf(boxEl);
      if (index < 0) return;
      toggleTaskLine(textarea, index);
    });
    bindDivider();
    bindScrollSync();
    setEditorMode(mode, true);
    if (focusTitle) titleInput.focus();
    else textarea.focus();
  }

  function teardownEditor() {
    clearTimeout(saveTimer);
    clearTimeout(previewRenderTimer);
    clearTimeout(measureTimer);
    saveTimer = previewRenderTimer = measureTimer = null;
    if (ed) {
      ed.epoch += 1;
      ed.renderEpoch += 1;
      if (ed.resizeObserver) ed.resizeObserver.disconnect();
      window.removeEventListener('resize', ed.onResize);
    }
    ed = null;
  }

  function setSaveState(text, cls) {
    var el = overlay && overlay.querySelector('[data-np-savestate]');
    if (!el) return;
    el.textContent = text;
    el.className = 'np-savestate' + (cls ? ' ' + cls : '');
  }

  function markEditorDirty() {
    dirty = true;
    setSaveState('未保存', 'is-dirty');
    updateCount();
    var words = overlay && overlay.querySelector('[data-np-words]');
    if (words && ed) words.textContent = R.countChars(ed.textarea.value) + ' 字';
    schedulePreviewRender();
    clearTimeout(saveTimer);
    if (data().prefs.autoSave) {
      saveTimer = setTimeout(function () { flushEditorSave(); }, 900);
    }
  }

  // 保存是同步内存写 + 宿主 markDirty（落盘 / 云同步由宿主防抖调度）。
  function flushEditorSave(force) {
    clearTimeout(saveTimer);
    saveTimer = null;
    if (!ed || !currentId || (!dirty && !force)) return;
    var note = findNote(currentId);
    if (!note) return;
    var titleInput = overlay.querySelector('[data-np-title]');
    var changed = saveNoteFields(note, {
      title: titleInput.value.replace(/\s+/g, ' ').trim().slice(0, 120),
      content: ed.textarea.value.replace(/\r\n?/g, '\n').replace(/\n+$/, '')
    });
    dirty = false;
    setSaveState('已保存', 'is-saved');
    if (changed) {
      var updated = overlay.querySelector('[data-np-updated]');
      if (updated) updated.textContent = shortStamp(note.updatedAt);
    }
  }

  function setEditorMode(mode, initial) {
    if (!ed) return;
    ed.mode = mode;
    ed.root.setAttribute('data-mode', mode);
    overlay.querySelectorAll('[data-mode-btn]').forEach(function (btn) {
      var on = btn.getAttribute('data-mode-btn') === mode;
      btn.classList.toggle('is-on', on);
      btn.setAttribute('aria-pressed', String(on));
    });
    if (mode !== 'edit') schedulePreviewRender(true);
    if (mode === 'split') scheduleMeasure();
    if (!initial && ed.textarea && mode !== 'preview') ed.textarea.focus();
  }

  function schedulePreviewRender(immediate) {
    if (!ed || ed.mode === 'edit') return;
    clearTimeout(previewRenderTimer);
    previewRenderTimer = setTimeout(renderPreview, immediate ? 0 : 260);
  }

  function renderPreview() {
    if (!ed || !hooks.renderMd) return;
    var epoch = ++ed.renderEpoch;
    var source = ed.textarea.value;
    hooks.renderMd(source).then(function (html) {
      if (!ed || ed.renderEpoch !== epoch) return;
      ed.preview.innerHTML = html || '<p class="np-preview-empty">（空）</p>';
      if (hooks.decorate) hooks.decorate(ed.preview);
      // Lute 产出的任务复选框带 disabled：花笺预览允许直接勾选写回。
      ed.preview.querySelectorAll('input[type="checkbox"]').forEach(function (box) {
        box.disabled = false;
      });
      // 图片异步解码完成后高度会变：加载事件触发重测。
      ed.preview.querySelectorAll('img').forEach(function (img) {
        if (!img.complete) img.addEventListener('load', function () { scheduleMeasure(); }, { once: true });
      });
      if (ed.mode === 'split') scheduleMeasure();
    }).catch(function () { /* 渲染失败保留上一版预览 */ });
  }

  /* ---- 格式工具栏（原项目 applyFormat 移植） ---- */

  function replaceSelection(textarea, result, cursorStart, cursorEnd) {
    var previousScrollTop = textarea.scrollTop;
    var value = textarea.value;
    textarea.focus();
    textarea.setSelectionRange(0, value.length);
    var ok = false;
    try { ok = document.execCommand('insertText', false, result); } catch (err) { ok = false; }
    if (!ok || textarea.value !== result) {
      textarea.value = result;
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    }
    requestAnimationFrame(function () {
      if (!textarea.isConnected) return;
      textarea.setSelectionRange(cursorStart, cursorEnd);
      textarea.scrollTop = previousScrollTop;
    });
  }

  function insertAtCursor(textarea, text) {
    var start = textarea.selectionStart;
    var end = textarea.selectionEnd;
    var result = textarea.value.slice(0, start) + text + textarea.value.slice(end);
    replaceSelection(textarea, result, start + text.length, start + text.length);
  }

  function applyFormat(textarea, action) {
    var start = textarea.selectionStart;
    var end = textarea.selectionEnd;
    var value = textarea.value;
    var selected = value.slice(start, end);
    var before = value.slice(0, start);
    var after = value.slice(end);
    var lineStart = before.lastIndexOf('\n') + 1;
    var currentLine = before.slice(lineStart);
    var result, cursorStart, cursorEnd;

    function wrap(mark, fallback) {
      var inner = selected || fallback;
      result = before + mark + inner + mark + after;
      cursorStart = start + mark.length;
      cursorEnd = cursorStart + inner.length;
    }
    function linePrefix(prefix, ordered) {
      if (selected.indexOf('\n') >= 0) {
        var lines = selected.split('\n').map(function (line, index) {
          return (ordered ? (index + 1) + '. ' : prefix) + line;
        }).join('\n');
        result = before + lines + after;
        cursorStart = start;
        cursorEnd = start + lines.length;
      } else {
        var inner = selected || '列表项';
        var head = ordered ? '1. ' : prefix;
        result = before + head + inner + after;
        cursorStart = start + head.length;
        cursorEnd = cursorStart + inner.length;
      }
    }

    switch (action) {
      case 'bold': wrap('**', '粗体文本'); break;
      case 'italic': wrap('*', '斜体文本'); break;
      case 'heading': {
        var prefix = currentLine.match(/^(#{1,5})\s/);
        if (prefix) {
          var newLevel = prefix[1].length < 5 ? '#'.repeat(prefix[1].length + 1) : '#';
          result = value.slice(0, lineStart) + newLevel + ' ' + value.slice(lineStart + prefix[0].length);
          var offset = newLevel.length + 1 - prefix[0].length;
          cursorStart = start + offset;
          cursorEnd = end + offset;
        } else if (currentLine.length > 0 && start === end) {
          result = value.slice(0, lineStart) + '## ' + value.slice(lineStart);
          cursorStart = cursorEnd = start + 3;
        } else {
          var inner = selected || '标题';
          result = before + '## ' + inner + after;
          cursorStart = start + 3;
          cursorEnd = cursorStart + inner.length;
        }
        break;
      }
      case 'hr': {
        var nlBefore = before.endsWith('\n') || before === '' ? '' : '\n';
        var nlAfter = after.startsWith('\n') || after === '' ? '' : '\n';
        result = before + nlBefore + '---' + nlAfter + after;
        cursorStart = cursorEnd = before.length + nlBefore.length + 3;
        break;
      }
      case 'ul': linePrefix('- ', false); break;
      case 'ol': linePrefix('', true); break;
      case 'quote': linePrefix('> ', false); break;
      case 'code':
        if (selected.indexOf('\n') >= 0) {
          result = before + '```\n' + selected + '\n```' + after;
          cursorStart = start + 4;
          cursorEnd = cursorStart + selected.length;
        } else {
          wrap('`', '代码');
        }
        break;
      case 'inlineMath': wrap('$', 'E=mc^2'); break;
      case 'blockMath': {
        var inner = selected || 'x^2 + y^2 = r^2';
        result = before + '\n$$\n' + inner + '\n$$\n' + after;
        cursorStart = start + 4;
        cursorEnd = cursorStart + inner.length;
        break;
      }
      default: return;
    }
    replaceSelection(textarea, result, cursorStart, cursorEnd);
  }

  function editorCommand(textarea, command) {
    textarea.focus();
    try { document.execCommand(command); } catch (err) { /* 浏览器不支持时忽略 */ }
  }

  function toggleTaskLine(textarea, index) {
    var lines = textarea.value.split('\n');
    var seen = 0;
    var fence = '';
    for (var i = 0; i < lines.length; i += 1) {
      var line = lines[i];
      var fenceMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line);
      if (fenceMatch) {
        var mark = fenceMatch[1].charAt(0);
        if (!fence) fence = mark;
        else if (mark === fence) fence = '';
        continue;
      }
      if (fence) continue;
      var match = /^(\s*[-*+]\s+\[)([ xX])(\].*)$/.exec(line);
      if (!match) continue;
      if (seen === index) {
        lines[i] = match[1] + (match[2] === ' ' ? 'x' : ' ') + match[3];
        textarea.value = lines.join('\n');
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
        return;
      }
      seen += 1;
    }
  }

  /* ---- 图片插入（宿主压缩 + 外置附件链路） ---- */

  function insertImages(files, textarea) {
    if (!hooks.ingestImage) { notice('当前环境不支持插入图片', true); return; }
    var images = Array.prototype.filter.call(files || [], function (file) {
      return file && /^image\//.test(file.type);
    });
    if (!images.length) return;
    var noteId = currentId;
    images.forEach(function (file) {
      hooks.ingestImage(file, true).then(function (result) {
        if (!textarea.isConnected) return;
        if (currentId !== noteId && overlay) return;
        var ref = result.ref || result.dataUrl;
        if (!ref) return;
        insertAtCursor(textarea, '\n![](' + ref + ')\n');
      }).catch(function () {
        notice('有一张图片读取失败，其余照常插入', true);
      });
    });
  }

  /* ---- 分栏宽度拖拽 ---- */

  function bindDivider() {
    var divider = ed.divider;
    var body = ed.body;
    var dragging = false;
    divider.addEventListener('pointerdown', function (event) {
      if (ed.mode !== 'split') return;
      dragging = true;
      divider.setPointerCapture(event.pointerId);
      event.preventDefault();
    });
    divider.addEventListener('pointermove', function (event) {
      if (!dragging) return;
      var rect = body.getBoundingClientRect();
      var ratio = (event.clientX - rect.left) / rect.width;
      ed.ratio = Math.min(0.8, Math.max(0.2, ratio));
      body.style.setProperty('--np-split', (ed.ratio * 100).toFixed(1) + '%');
    });
    function stop() {
      if (!dragging) return;
      dragging = false;
      scheduleMeasure();
    }
    divider.addEventListener('pointerup', stop);
    divider.addEventListener('pointercancel', stop);
  }

  /* ---- 双向同步滚动（原项目 scrollSync 算法移植） ---- */

  function parseBlocks(text) {
    var lines = text.split('\n');
    var blocks = [];
    var i = 0;
    function push(start, end) { blocks.push({ startLine: start, endLine: end }); }
    while (i < lines.length) {
      if (lines[i].trim() === '') { i += 1; continue; }
      var line = lines[i];
      var trimmed = line.trim();
      if (/^\s{0,3}\[[^\]]+]:\s*\S/.test(line)) { i += 1; continue; }
      var fenceMatch = trimmed.match(/^(```|~~~)/);
      if (fenceMatch) {
        var fence = fenceMatch[1];
        var start = i;
        i += 1;
        while (i < lines.length && !lines[i].trim().startsWith(fence)) i += 1;
        if (i < lines.length) i += 1;
        push(start, i);
        continue;
      }
      if (trimmed === '$$') {
        var mstart = i;
        i += 1;
        while (i < lines.length && lines[i].trim() !== '$$') i += 1;
        if (i < lines.length) i += 1;
        push(mstart, i);
        continue;
      }
      if (/^#{1,6}\s/.test(line) || /^(-{3,}|\*{3,}|_{3,})\s*$/.test(trimmed)) {
        push(i, i + 1);
        i += 1;
        continue;
      }
      if (line.startsWith('>')) {
        var qstart = i;
        while (i < lines.length && lines[i].startsWith('>')) i += 1;
        push(qstart, i);
        continue;
      }
      if (/^\s*\|/.test(line)) {
        var tstart = i;
        while (i < lines.length && /^\s*\|/.test(lines[i])) i += 1;
        push(tstart, i);
        continue;
      }
      if (/^(\s*[-*+]\s|\s*\d+[.)]\s)/.test(line)) {
        var lstart = i;
        while (i < lines.length) {
          var l = lines[i];
          if (l.trim() === '') {
            var next = i + 1;
            if (next < lines.length && /^(\s*[-*+]\s|\s*\d+[.)]\s)/.test(lines[next])) { i += 1; continue; }
            break;
          }
          if (/^(#{1,6}\s|```|~~~|>)/.test(l) || l.trim() === '$$') break;
          i += 1;
        }
        push(lstart, i);
        continue;
      }
      var pstart = i;
      while (i < lines.length && lines[i].trim() !== '') {
        var pl = lines[i];
        if (/^(#{1,6}\s|```|~~~|>)/.test(pl)) break;
        if (pl.trim() === '$$') break;
        if (/^(-{3,}|\*{3,}|_{3,})\s*$/.test(pl.trim())) break;
        i += 1;
      }
      if (i > pstart) push(pstart, i);
      else i += 1;
    }
    return blocks;
  }

  var MIRROR_PROPS = ['font', 'fontSize', 'fontFamily', 'fontWeight', 'fontStyle', 'lineHeight',
    'letterSpacing', 'wordSpacing', 'wordBreak', 'overflowWrap', 'wordWrap', 'tabSize',
    'padding', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
    'border', 'borderTop', 'borderRight', 'borderBottom', 'borderLeft'];

  function yieldToPending() { return new Promise(function (resolve) { setTimeout(resolve, 0); }); }

  // 镜像 div 测量每个块在 textarea 里的 scrollTop 偏移；epoch 失效即中止。
  function measureBlockOffsets(content, textarea, epoch) {
    var blocks = parseBlocks(content);
    if (!blocks.length) return Promise.resolve([]);
    var style = getComputedStyle(textarea);
    var paddingTop = parseFloat(style.paddingTop) || 0;
    var measure = document.createElement('div');
    var width = style.width && style.width !== 'auto' ? style.width : textarea.clientWidth + 'px';
    measure.style.cssText = 'position:fixed;top:-9999px;left:-9999px;visibility:hidden;width:' + width +
      ';height:auto;margin:0;box-sizing:' + style.boxSizing + ';white-space:pre-wrap;overflow:hidden;' +
      'pointer-events:none;contain:layout style;' +
      MIRROR_PROPS.map(function (prop) {
        var cssName = prop.replace(/[A-Z]/g, function (letter) { return '-' + letter.toLowerCase(); });
        return cssName + ':' + style[prop] + ';';
      }).join('');
    var markers = [];
    var markerLines = new Map();
    blocks.forEach(function (block, index) { markerLines.set(block.startLine, index); });
    var lines = content.split('\n');
    return (async function () {
      for (var lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
        var markerIndex = markerLines.get(lineIndex);
        if (markerIndex !== undefined) {
          var marker = document.createElement('span');
          marker.style.cssText = 'display:inline-block;width:0;height:0;overflow:hidden;line-height:0;font-size:0;vertical-align:top;';
          markers[markerIndex] = marker;
          measure.appendChild(marker);
        }
        measure.appendChild(document.createTextNode(lines[lineIndex]));
        if (lineIndex < lines.length - 1) measure.appendChild(document.createTextNode('\n'));
        if ((lineIndex + 1) % 500 === 0) {
          await yieldToPending();
          if (!ed || ed.epoch !== epoch) return [];
        }
      }
      if (!ed || ed.epoch !== epoch) return [];
      document.body.appendChild(measure);
      var offsets = [];
      try {
        for (var index = 0; index < markers.length; index += 1) {
          if (!ed || ed.epoch !== epoch) break;
          var mark = markers[index];
          offsets.push(mark ? Math.max(0, mark.offsetTop - paddingTop) : 0);
          if ((index + 1) % 64 === 0) await yieldToPending();
        }
      } finally {
        measure.remove();
      }
      return offsets;
    })();
  }

  function clamp(value, min, max) { return Math.min(Math.max(value, min), max); }

  function createScrollSyncMap(sourceOffsets, targetOffsets, sourceMaxScroll, targetMaxScroll) {
    var sourceMax = Math.max(0, sourceMaxScroll);
    var targetMax = Math.max(0, targetMaxScroll);
    var source = [0];
    var target = [0];
    var count = Math.min(sourceOffsets.length, targetOffsets.length);
    for (var index = 0; index < count; index += 1) {
      var rawSource = sourceOffsets[index];
      var rawTarget = targetOffsets[index];
      if (!Number.isFinite(rawSource) || !Number.isFinite(rawTarget)) continue;
      var nextSource = clamp(rawSource, 0, sourceMax);
      if (nextSource <= 0 || nextSource >= sourceMax) continue;
      var previousSource = source[source.length - 1];
      var nextTarget = Math.max(target[target.length - 1], clamp(rawTarget, 0, targetMax));
      if (nextSource <= previousSource) {
        if (nextSource === previousSource) target[target.length - 1] = nextTarget;
        continue;
      }
      source.push(nextSource);
      target.push(nextTarget);
    }
    if (sourceMax > 0) {
      source.push(sourceMax);
      target.push(targetMax);
    }
    return { source: source, target: target };
  }

  function interpolateScrollOffset(map, scrollTop) {
    if (!map || map.source.length < 2) return 0;
    var source = map.source;
    var target = map.target;
    var maxSource = source[source.length - 1];
    var position = clamp(scrollTop, 0, maxSource);
    if (position <= 0) return 0;
    if (position >= maxSource) return target[target.length - 1];
    var low = 0;
    var high = source.length - 1;
    while (low + 1 < high) {
      var middle = Math.floor((low + high) / 2);
      if (source[middle] <= position) low = middle;
      else high = middle;
    }
    var range = source[high] - source[low];
    if (range <= 0) return target[high];
    var progress = (position - source[low]) / range;
    return target[low] + (target[high] - target[low]) * progress;
  }

  function scheduleMeasure() {
    if (!ed || ed.mode !== 'split' || !data().prefs.scrollSync) return;
    clearTimeout(measureTimer);
    measureTimer = setTimeout(measureSync, 180);
  }

  function measureSync() {
    if (!ed || ed.mode !== 'split') return;
    var epoch = ++ed.epoch;
    var textarea = ed.textarea;
    var pane = ed.previewPane;
    var preview = ed.preview;
    measureBlockOffsets(textarea.value, textarea, epoch).then(function (sourceOffsets) {
      if (!ed || ed.epoch !== epoch) return;
      // 预览块打标：根元素直接子节点按序编号（与 parseBlocks 近似对齐）。
      var children = preview.children;
      for (var i = 0; i < children.length; i += 1) children[i].setAttribute('data-block-index', String(i));
      var paneRect = pane.getBoundingClientRect();
      var targetOffsets = [];
      preview.querySelectorAll('[data-block-index]').forEach(function (el) {
        var index = Number(el.getAttribute('data-block-index'));
        if (!Number.isFinite(index)) return;
        targetOffsets[index] = Math.max(0, pane.scrollTop + el.getBoundingClientRect().top - paneRect.top - pane.clientTop);
      });
      var sourceMax = textarea.scrollHeight - textarea.clientHeight;
      var targetMax = pane.scrollHeight - pane.clientHeight;
      ed.map = createScrollSyncMap(sourceOffsets, targetOffsets, sourceMax, targetMax);
      ed.mapRev = createScrollSyncMap(targetOffsets, sourceOffsets, targetMax, sourceMax);
    }).catch(function () { /* 测量失败保持上次映射 */ });
  }

  function releaseSyncSource() {
    requestAnimationFrame(function () {
      requestAnimationFrame(function () {
        if (ed) ed.syncSource = null;
      });
    });
  }

  function bindScrollSync() {
    var textarea = ed.textarea;
    var pane = ed.previewPane;
    textarea.addEventListener('scroll', function () {
      if (!ed || ed.mode !== 'split' || !data().prefs.scrollSync || !ed.map) return;
      if (ed.syncSource === 'preview') return;
      ed.syncSource = 'editor';
      pane.scrollTop = interpolateScrollOffset(ed.map, textarea.scrollTop);
      releaseSyncSource();
    }, { passive: true });
    pane.addEventListener('scroll', function () {
      if (!ed || ed.mode !== 'split' || !data().prefs.scrollSync || !ed.mapRev) return;
      if (ed.syncSource === 'editor') return;
      ed.syncSource = 'preview';
      textarea.scrollTop = interpolateScrollOffset(ed.mapRev, pane.scrollTop);
      releaseSyncSource();
    }, { passive: true });
    ed.onResize = function () { scheduleMeasure(); };
    window.addEventListener('resize', ed.onResize);
    if (typeof ResizeObserver === 'function') {
      ed.resizeObserver = new ResizeObserver(function () { scheduleMeasure(); });
      ed.resizeObserver.observe(ed.body);
    }
  }

  /* ---------------- 悬浮快捷卡片 ---------------- */

  var card = null; // { el, textarea, titleInput, noteId, dirty, status }

  function selectedText() {
    var active = document.activeElement;
    if (active && (active.tagName === 'TEXTAREA' || (active.tagName === 'INPUT' && active.type === 'text')) &&
        typeof active.selectionStart === 'number' && active.selectionEnd > active.selectionStart) {
      return active.value.slice(active.selectionStart, active.selectionEnd);
    }
    var sel = window.getSelection();
    return sel ? String(sel).trim() : '';
  }

  function cardPosition() {
    try {
      var raw = JSON.parse(localStorage.getItem(CARD_POS_KEY) || 'null');
      if (raw && Number.isFinite(raw.x) && Number.isFinite(raw.y)) return raw;
    } catch (err) { /* 忽略 */ }
    return null;
  }

  function saveCardPosition(x, y) {
    try { localStorage.setItem(CARD_POS_KEY, JSON.stringify({ x: x, y: y })); } catch (err) { /* 忽略 */ }
  }

  function openCard(prefill) {
    if (card) { card.textarea.focus(); return; }
    var el = document.createElement('div');
    el.className = 'np-card-float';
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-label', '花笺快捷卡片');
    el.innerHTML =
      '<div class="np-card-float-head" data-np-drag>' +
      '  <span class="np-card-float-title">花笺</span>' +
      '  <button type="button" class="np-icon-btn" data-card-pin title="钉住置顶" aria-pressed="false">📌</button>' +
      '  <button type="button" class="np-card-float-close" data-card-close aria-label="关闭快捷卡片">×</button>' +
      '</div>' +
      '<input type="text" class="np-card-float-name" data-card-title maxlength="120" placeholder="标题" aria-label="花笺标题" data-quick-skip="1">' +
      '<textarea class="np-card-float-text" data-card-text placeholder="随手记一笔…支持 Markdown" aria-label="花笺内容" spellcheck="false"></textarea>' +
      '<div class="np-card-float-foot">' +
      '  <span class="np-card-float-status" data-card-status></span>' +
      '  <button type="button" class="btn btn-sm" data-card-open>在花笺中打开</button>' +
      '  <button type="button" class="btn btn-sm btn-primary" data-card-save>保存</button>' +
      '</div>';
    document.body.appendChild(el);
    var pos = cardPosition();
    var width = Math.min(340, window.innerWidth - 24);
    el.style.width = width + 'px';
    var x = pos ? pos.x : window.innerWidth - width - 24;
    var y = pos ? pos.y : 80;
    x = clamp(x, 8, Math.max(8, window.innerWidth - width - 8));
    y = clamp(y, 8, Math.max(8, window.innerHeight - 120));
    el.style.left = x + 'px';
    el.style.top = y + 'px';
    card = {
      el: el,
      textarea: el.querySelector('[data-card-text]'),
      titleInput: el.querySelector('[data-card-title]'),
      noteId: null,
      pinned: false,
      dirty: false
    };
    if (prefill) {
      card.textarea.value = prefill;
      card.dirty = true;
    }
    card.textarea.__quickImageHook = function (files) { insertImages(files, card.textarea); };
    card.textarea.addEventListener('paste', function (event) {
      var files = event.clipboardData && event.clipboardData.files;
      var images = files ? Array.prototype.filter.call(files, function (f) { return /^image\//.test(f.type); }) : [];
      if (images.length) { event.preventDefault(); insertImages(images, card.textarea); }
    });
    function markCardDirty() {
      card.dirty = true;
      el.querySelector('[data-card-status]').textContent = '未保存';
    }
    card.textarea.addEventListener('input', markCardDirty);
    card.titleInput.addEventListener('input', markCardDirty);
    el.querySelector('[data-card-save]').addEventListener('click', function () { saveCard(false); });
    el.querySelector('[data-card-open]').addEventListener('click', function () {
      var id = saveCard(true);
      closeCard(true);
      if (id) {
        open();
        openEditor(id, false);
      }
    });
    el.querySelector('[data-card-close]').addEventListener('click', function () { closeCard(false); });
    el.querySelector('[data-card-pin]').addEventListener('click', function (event) {
      card.pinned = !card.pinned;
      event.currentTarget.classList.toggle('is-on', card.pinned);
      event.currentTarget.setAttribute('aria-pressed', String(card.pinned));
      if (card.noteId) {
        var note = findNote(card.noteId);
        if (note) saveNoteFields(note, { pinned: card.pinned });
      }
    });
    el.addEventListener('keydown', function (event) {
      if (event.key === 'Escape') { event.stopPropagation(); closeCard(false); }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        saveCard(false);
      }
    });
    // 拖动（标题栏）
    var head = el.querySelector('[data-np-drag]');
    var dragState = null;
    head.addEventListener('pointerdown', function (event) {
      if (event.target.closest('button')) return;
      dragState = { dx: event.clientX - el.offsetLeft, dy: event.clientY - el.offsetTop };
      head.setPointerCapture(event.pointerId);
      event.preventDefault();
    });
    head.addEventListener('pointermove', function (event) {
      if (!dragState) return;
      var nx = clamp(event.clientX - dragState.dx, 8, window.innerWidth - el.offsetWidth - 8);
      var ny = clamp(event.clientY - dragState.dy, 8, window.innerHeight - 60);
      el.style.left = nx + 'px';
      el.style.top = ny + 'px';
    });
    function endDrag() {
      if (!dragState) return;
      dragState = null;
      saveCardPosition(el.offsetLeft, el.offsetTop);
    }
    head.addEventListener('pointerup', endDrag);
    head.addEventListener('pointercancel', endDrag);
    card.textarea.focus();
  }

  // 保存卡片内容；返回便签 id。空内容不建笺。
  function saveCard(silent) {
    if (!card) return null;
    var content = card.textarea.value.replace(/\r\n?/g, '\n').replace(/\n+$/, '');
    var title = card.titleInput.value.replace(/\s+/g, ' ').trim().slice(0, 120);
    if (!content.trim() && !title) {
      if (!silent) notice('卡片是空的，先写点什么', true);
      return card.noteId;
    }
    var note = card.noteId ? findNote(card.noteId) : null;
    if (note) {
      saveNoteFields(note, { title: title, content: content, pinned: card.pinned });
    } else {
      note = createNote({ title: title, content: content, pinned: card.pinned });
      card.noteId = note.id;
    }
    card.dirty = false;
    var status = card.el.querySelector('[data-card-status]');
    if (status) status.textContent = '已保存 ' + R.nowStamp().slice(11);
    if (overlay && view === 'list') renderNoteCards();
    updateCount();
    return note.id;
  }

  function closeCard(skipSave) {
    if (!card) return;
    if (!skipSave && card.dirty) saveCard(true);
    card.el.remove();
    card = null;
  }

  function onGlobalKey(event) {
    if (recording || event.isComposing || event.repeat) return;
    // 设置页正在录制快捷键（花笺 / 翻译按钮，或互联组合键录制框）：
    // 按键归录制方，不抢去弹悬浮卡，否则对方收不到按键、冲突检测失效。
    var act = document.activeElement;
    if (document.querySelector('.settings-modal .is-recording') ||
        (act && act.classList && act.classList.contains('cast-custom-rec'))) return;
    var hk = parseHotkey(hotkey);
    if (!hk || !eventMatch(event, hk)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (card) { closeCard(false); return; }
    openCard(selectedText());
  }

  /* ---------------- 对外接口 ---------------- */

  function init(options) {
    getData = options.getData;
    onChange = options.onChange;
    hooks = options.hooks || {};
    document.addEventListener('keydown', onGlobalKey, true);
  }

  // 云端拉取 / 导入替换数据后调用：列表刷新；编辑器无未保存修改时重载正文。
  function refresh() {
    if (card && card.noteId && !findNote(card.noteId)) { card.noteId = null; }
    if (!overlay) return;
    updateCount();
    if (view === 'list') renderList();
    else if (view === 'trash') renderTrash();
    else if (view === 'editor') {
      var note = findNote(currentId);
      if (!note) { showView('list'); return; }
      if (!dirty && ed) {
        ed.textarea.value = note.content;
        overlay.querySelector('[data-np-title]').value = note.title;
        schedulePreviewRender(true);
        scheduleMeasure();
      }
    }
  }

  return {
    init: init,
    open: open,
    openNote: function (id) { open(); openEditor(id, false); },
    back: back,
    isOpen: function () { return !!overlay; },
    refresh: refresh,
    renderSettingsPanel: renderSettingsPanel,
    getHotkey: function () { return hotkey; },
    setHotkey: setHotkey,
    restoreHotkey: restoreHotkey,
    normalizeHotkey: normalizeHotkey,
    isDefaultHotkey: function (str) { return normalizeHotkey(str) === DEFAULT_HOTKEY; }
  };
})();