/* 花笺：Floral Notepaper（开源便签应用）的网页移植，入口与记账同款小圆按钮。
 *
 * 保留原项目核心功能，存储 / 同步 / 图片全部改走宿主链路：
 *   - 便签 CRUD + 分类管理（无限层级嵌套：新建子分类 / 重命名 / 移动 / 删除子树，
 *     便签随分类迁移；分类本身也可拖拽——拖到另一分类中部即成其子分类，拖到行上/下边缘同级排序，
 *     拖到「全部 / 顶级」行移回顶级，像文件管理器一样逐级展开）；
 *   - 搜索（标题 / 预览 / 正文）、按分类分组列表、钉住置顶；
 *   - Markdown 编辑：与全站日记 / 记录框共用同一套 Vditor IR 即时渲染编辑器
 *     （宿主 bindVditorField 注入），边输入边见排版效果，没有视图切换；
 *     语法 / 图片走右下角快捷选项框（md-quick.js），公式 / mermaid / 高亮 /
 *     任务列表 / 图片外置附件与日记同一套；
 *   - 磁贴：钉住区便签按原项目 Tile 样式渲染（四角角标 + 自定义底色 + 明暗自适应
 *     文字色），可选 Markdown 渲染（懒加载，进视口才渲染）；
 *   - 悬浮快捷卡片：全局快捷键（默认 Alt+N，可在设置里录制）在任意页面唤起，
 *     选中文本时自动带入选区内容；卡片可拖动、可钉住、可一键进主面板；
 *   - 图片：粘贴 / 拖拽 / 快捷选项框选择，走宿主压缩 + 哈希外置附件链路；
 *   - 回收站：删除进回收站，可恢复 / 彻底删除 / 清空；
 *   - 导入 .md/.txt 成笺、单笺导出 .md、复制全文；
 *   - 编辑即时写回（输入即 markDirty，宿主防抖落盘），Ctrl+S 立即落盘，
 *     随日历 MD「## 花笺」章节落盘与云端同步（notepaper-record.js 编解码）。
 *
 * 偏好（字号 / 磁贴渲染）随 MD 走；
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
  var view = 'list';       // list | editor | trash | cats（设置在全站设置页「花笺」栏目）
  var activeCat = '';      // '' 全部；',uncat' 未分类（DOM 属性哨兵：逗号会被 cleanCat 替换，分类名不可能含逗号，无碰撞；\u0000 会被 HTML 解析替换成 U+FFFD，不能用）
  var UNCATEGORIZED = ',uncat';
  var NEW_CATEGORY = ',new'; // 编辑器分类下拉「新建分类」哨兵（同 UNCATEGORIZED：逗号不可能出现在分类名里）
  var search = '';
  var expandedCats = {};   // 侧栏分类展开状态（会话内存，不落盘）
  var dragSuppressClick = false; // 触屏拖拽收尾后的残余 click 不触发打开
  var currentId = null;
  var lastFocus = null;
  var listObserver = null; // 磁贴 Markdown 懒渲染
  var recording = false;   // 全站设置页正在录制花笺快捷键

  // 编辑器运行时：{ id, field, host, body }，field 为宿主 bindVditorField 返回值
  var ed = null;

  var HOTKEY_KEY = 'life.notepaper.hotkey';
  var CARD_POS_KEY = 'life.notepaper.cardpos';
  var DEFAULT_HOTKEY = 'Alt+N';
  var TILE_COLORS = ['', '#f6f3ec', '#fde8e8', '#fdf3d8', '#e6f4ea', '#e8f0fe', '#f3e8fd', '#fce7f3', '#e0f2f1'];

  // 导航栏图标（线描，与 fushi 导航栏同一套视觉语言）
  var RAIL_TOGGLE_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><path d="M4 7h16M4 12h10M4 17h16"/><path d="m19 10-3 2 3 2"/></svg>';
  var RAIL_ICONS = {
    plus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
    manage: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><path d="M4 7h10M18 7h2M4 17h4M12 17h8"/><circle cx="16" cy="7" r="2"/><circle cx="10" cy="17" r="2"/></svg>',
    import: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4v10m0 0 4-4m-4 4-4-4"/><path d="M5 19h14"/></svg>',
    trash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16M9 7V5h6v2m-8 0 1 12h8l1-12"/></svg>'
  };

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

  // 与 app.js 快捷键栏目同口径：标点存语义名，输入法 / 组合字符回退物理键位。
  var HK_PUNCT = {
    Comma: ',', Period: '.', Slash: '/', Backslash: '\\', Semicolon: ';', Quote: "'",
    BracketLeft: '[', BracketRight: ']', Backquote: '`', Minus: '-', Equal: '='
  };
  var HK_NAMED_CODE = /^(F([1-9]|1[0-2])|Arrow(Left|Right|Up|Down)|Space|Home|End|PageUp|PageDown|Comma|Period|Slash|Backslash|Semicolon|Quote|BracketLeft|BracketRight|Backquote|Minus|Equal)$/;

  function hkPunctName(key) {
    for (var name in HK_PUNCT) if (HK_PUNCT[name] === key) return name;
    return key;
  }

  // key 优先（布局语义）；code 为空（如安卓虚拟按键注入）时不猜测，避免误触发。
  function canonicalEventKey(event) {
    var key = event.key === ' ' ? 'Space' : (event.key || '');
    if (key.length === 1) key = key.toUpperCase();
    var code = event.code || '';
    if (/^[A-Z0-9]$/.test(key)) return key;
    if (key.length === 1) {
      var punct = hkPunctName(key);
      if (punct !== key) return punct;
    } else if (HK_NAMED_CODE.test(key)) return key;
    if (/^Key[A-Z]$/.test(code)) return code.slice(3);
    if (/^Digit[0-9]$/.test(code)) return code.slice(5);
    if (HK_NAMED_CODE.test(code)) return code;
    return key;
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
    parts.push(hkPunctName(hk.key));
    return parts.join('+');
  }

  function hotkeyLabel(str) {
    return String(str || '').split('+').map(function (part) {
      if (part === 'Meta') return '⌘';
      return HK_PUNCT[part] || part;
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
    if (window.__lifeHotkeyOwner && window.__lifeHotkeyOwner(next)) {
      notice('与' + window.__lifeHotkeyOwner(next) + '冲突，请换一个组合', true);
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
    return canonicalEventKey(event) === hk.key && !!event.ctrlKey === hk.ctrl && !!event.altKey === hk.alt &&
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
    // × 自己按层级退（click → back），不在 pointerdown 抢先收菜单。
    if (event.target.closest && event.target.closest('[data-np-close]')) return;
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
            // 再次点击同一父项收起子菜单；点到别的父项则替换。
            var prev = container._npSub;
            if (prev) { prev.el.remove(); container._npSub = null; }
            if (prev && prev.btn === btn) return;
            var box = document.createElement('div');
            box.className = 'np-menu-sub';
            fill(box, item.sub);
            container.appendChild(box);
            container._npSub = { btn: btn, el: box };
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

  /* ---------------- 站内对话框 ---------------- */

  // 替代 window.prompt / confirm：安卓 WebView 未实现 onJsPrompt（prompt 恒返回 null），
  // 原生对话框样式也与全站不符；三端统一用站内小对话框（主题色随 --accent）。
  var dialogEl = null;
  function closeDialog() {
    if (!dialogEl) return;
    dialogEl.remove();
    dialogEl = null;
  }
  // opts: { title, message?, input?: { value, placeholder, maxLength }, confirmLabel, danger?, onConfirm(value) }
  function openDialog(opts) {
    closeDialog();
    dialogEl = document.createElement('div');
    dialogEl.className = 'np-dialog-overlay';
    var hasInput = !!opts.input;
    dialogEl.innerHTML =
      '<div class="np-dialog" role="dialog" aria-modal="true" aria-label="' + esc(opts.title) + '">' +
      '<h3 class="np-dialog-title">' + esc(opts.title) + '</h3>' +
      (opts.message ? '<p class="np-dialog-msg">' + esc(opts.message) + '</p>' : '') +
      (hasInput ? '<input type="text" class="np-dialog-input" maxlength="' + (opts.input.maxLength || 40) +
        '" placeholder="' + esc(opts.input.placeholder || '') + '" value="' + esc(opts.input.value || '') +
        '" aria-label="' + esc(opts.title) + '" data-quick-skip="1">' : '') +
      '<div class="np-dialog-actions">' +
      '<button type="button" class="btn btn-sm" data-dialog-cancel>取消</button>' +
      '<button type="button" class="btn btn-sm ' + (opts.danger ? 'np-danger' : 'btn-primary') + '" data-dialog-ok>' +
      esc(opts.confirmLabel || '确定') + '</button>' +
      '</div></div>';
    document.body.appendChild(dialogEl);
    var input = dialogEl.querySelector('.np-dialog-input');
    function submit() {
      var value = input ? input.value : true;
      closeDialog();
      opts.onConfirm(value);
    }
    dialogEl.querySelector('[data-dialog-ok]').addEventListener('click', submit);
    dialogEl.querySelector('[data-dialog-cancel]').addEventListener('click', closeDialog);
    dialogEl.addEventListener('pointerdown', function (event) {
      if (event.target === dialogEl) closeDialog();
    });
    dialogEl.addEventListener('keydown', function (event) {
      if (event.key === 'Escape') { event.stopPropagation(); closeDialog(); return; }
      if (event.key === 'Enter' && input && event.target === input) { event.preventDefault(); submit(); }
    });
    if (input) { input.focus(); input.select(); }
    else dialogEl.querySelector('[data-dialog-ok]').focus();
  }

  // 分类色点：与 graph-core.js hashColor 同算法，列表 / 管理页 / 图谱三处同色。
  function catColor(name) {
    var t = 0;
    for (var n = 0; n < name.length; n += 1) t = 31 * t + name.charCodeAt(n) | 0;
    return 'hsl(' + (Math.abs(t) % 360) + ', 62%, 55%)';
  }

  function catOptionsHtml(selected) {
    return '<option value="">未分类</option>' + R.orderedCats(data().cats).map(function (cat) {
      var indent = new Array(R.catSegments(cat).length).join('　');
      return '<option value="' + esc(cat) + '"' + (cat === selected ? ' selected' : '') + '>' +
        indent + esc(R.catLeaf(cat)) + '</option>';
    }).join('') + '<option value="' + NEW_CATEGORY + '">＋ 新建分类…</option>';
  }

  /* ---------------- 图谱状态联动 ---------------- */

  // 与 notepaper-graph.js 的 storageKey 同键：分类增 / 删 / 改名 / 移动时迁移图谱的
  // 勾选分类与详情卡指针，否则图谱按旧键筛选会空图、详情卡恢复到错误分类。
  var GRAPH_STATE_KEY = 'notepaper_graph_state';
  function patchGraphState(fn) {
    try {
      var raw = localStorage.getItem(GRAPH_STATE_KEY);
      if (!raw) return;
      var s = JSON.parse(raw);
      if (!s || typeof s !== 'object') return;
      fn(s);
      localStorage.setItem(GRAPH_STATE_KEY, JSON.stringify(s));
    } catch (err) { /* 隐私模式等忽略 */ }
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
    if (note.category) registerCatPath(d, note.category);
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
    if (cat) registerCatPath(d, cat);
    touch();
  }

  // 注册分类路径：缺失的祖先链一并补进 cats（树形渲染 / 查重都依赖完整链）。
  function registerCatPath(d, cat) {
    var prefix = '';
    R.catSegments(cat).forEach(function (seg) {
      prefix = prefix ? prefix + '/' + seg : seg;
      if (d.cats.indexOf(prefix) < 0) d.cats.push(prefix);
    });
  }

  // parent 为空建顶级分类；返回完整路径（失败返回 ''）。名字可含「/」一次建多层。
  function addCategory(name, parent) {
    var leaf = R.cleanCat(name);
    if (!leaf) { notice('分类名不能为空', true); return ''; }
    var cat = parent ? parent + '/' + leaf : leaf;
    var d = data();
    if (d.cats.indexOf(cat) >= 0) { notice('分类「' + cat + '」已存在', true); return ''; }
    registerCatPath(d, cat);
    // 图谱已有勾选集时把新分类并入，避免新建分类在图谱里被旧筛选隐藏。
    patchGraphState(function (s) {
      if (!Array.isArray(s.kinds)) return;
      var prefix = '';
      R.catSegments(cat).forEach(function (seg) {
        prefix = prefix ? prefix + '/' + seg : seg;
        var key = 'c:' + prefix;
        if (s.kinds.indexOf(key) < 0) s.kinds.push(key);
      });
    });
    touch();
    return cat;
  }

  // 子树迁移（重命名 / 移动共用）：分类、便签、回收站、选中态、展开态、
  // 图谱勾选与详情指针全部按前缀改写；键匹配带「/」边界，避免「工作」误配「工作坊」。
  function migrateSubtree(oldPath, newPath) {
    var d = data();
    function map(path) {
      return R.catWithin(path, oldPath) ? newPath + path.slice(oldPath.length) : path;
    }
    d.cats = d.cats.map(map);
    getData().cats = d.cats;
    d.notes.forEach(function (note) { note.category = map(note.category); });
    d.trash.forEach(function (note) { note.category = map(note.category); });
    if (R.catWithin(activeCat, oldPath)) activeCat = map(activeCat);
    Object.keys(expandedCats).forEach(function (key) {
      if (R.catWithin(key, oldPath)) {
        if (expandedCats[key]) expandedCats[map(key)] = true;
        delete expandedCats[key];
      }
    });
    patchGraphState(function (s) {
      var oldKey = 'c:' + oldPath;
      var newKey = 'c:' + newPath;
      function mapKey(k) {
        if (k.indexOf(oldKey) !== 0) return k;
        var rest = k.slice(oldKey.length);
        return rest && rest.charAt(0) !== '/' ? k : newKey + rest;
      }
      if (Array.isArray(s.kinds)) s.kinds = s.kinds.map(mapKey);
      if (typeof s.detailNodeId === 'string' && s.detailNodeId.indexOf('cat-c:') === 0) {
        s.detailNodeId = 'cat-' + mapKey(s.detailNodeId.slice(4));
      }
    });
  }

  function renameCategory(oldPath, newName) {
    var leaf = R.cleanCat(newName);
    if (!leaf) return false;
    if (leaf.indexOf('/') >= 0) { notice('分类名不能包含「/」（层级请用「移动」）', true); return false; }
    var parent = R.catParent(oldPath);
    var cat = parent ? parent + '/' + leaf : leaf;
    if (cat === oldPath) return false;
    if (data().cats.indexOf(cat) >= 0) { notice('分类「' + cat + '」已存在', true); return false; }
    migrateSubtree(oldPath, cat);
    touch();
    return true;
  }

  // 移动到新的父分类（'' = 顶级）；整棵子树随迁，禁止移入自身或后代（防循环）。
  function moveCategory(cat, newParent) {
    if (newParent && R.catWithin(newParent, cat)) { notice('不能移动到它自己或它的子分类里', true); return false; }
    var target = newParent ? newParent + '/' + R.catLeaf(cat) : R.catLeaf(cat);
    if (target === cat) return false;
    if (data().cats.indexOf(target) >= 0) { notice('分类「' + target + '」已存在', true); return false; }
    migrateSubtree(cat, target);
    if (newParent) expandedCats[newParent] = true;
    touch();
    return true;
  }

  // 拖拽落点统一入口（行中部）：拖到命名分类 = 成为其子分类；拖到「全部 / 顶级」行 = 移回顶级。
  function applyCatDrop(cat, target) {
    if (!cat || data().cats.indexOf(cat) < 0) return;
    if (target === cat) return;
    if (target && R.catWithin(target, cat)) { notice('不能移动到它自己或它的子分类里', true); return; }
    if (moveCategory(cat, target)) {
      notice(target ? '已把「' + R.catLeaf(cat) + '」移入「' + target + '」' : '已把「' + R.catLeaf(cat) + '」移回顶级');
      refreshCurrentView();
    }
  }

  // 边缘落点：成为 anchor 的同级并插到其前/后；跨父级时先整棵子树迁移再排序。
  // 兄弟顺序 = cats 注册序（orderedCats DFS 保持），排序随 MD「- 分类：」行持久化。
  function reorderCategory(cat, anchor, before) {
    var d = data();
    var newParent = R.catParent(anchor);
    var target = newParent ? newParent + '/' + R.catLeaf(cat) : R.catLeaf(cat);
    if (target !== cat) {
      if (d.cats.indexOf(target) >= 0) { notice('分类「' + target + '」已存在', true); return false; }
      migrateSubtree(cat, target);
    }
    // 整棵子树作为一个块移动；DFS 渲染只依赖兄弟相对序，块内顺序保持不变。
    var block = d.cats.filter(function (c) { return R.catWithin(c, target); });
    var rest = d.cats.filter(function (c) { return !R.catWithin(c, target); });
    var idx = rest.indexOf(anchor);
    if (idx < 0) return false;
    rest.splice.apply(rest, [idx + (before ? 0 : 1), 0].concat(block));
    d.cats = rest;
    getData().cats = d.cats;
    if (newParent) expandedCats[newParent] = true;
    touch();
    return true;
  }

  function applyCatReorder(cat, anchor, before) {
    if (!cat || !anchor || cat === anchor) return;
    if (data().cats.indexOf(cat) < 0) return;
    if (R.catWithin(anchor, cat)) { notice('不能移动到它自己或它的子分类里', true); return; }
    if (reorderCategory(cat, anchor, before)) {
      notice('已把「' + R.catLeaf(cat) + '」排到「' + R.catLeaf(anchor) + '」' + (before ? '之前' : '之后'));
      refreshCurrentView();
    }
  }

  // 窄屏分类为横向 chips：左右边缘判定；桌面竖排用上/下边缘。
  function narrowChips() { return window.matchMedia('(max-width: 720px)').matches; }
  function catEdgeMode(rect, x, y, horizontal) {
    var f = horizontal ? (x - rect.left) / Math.max(1, rect.width) : (y - rect.top) / Math.max(1, rect.height);
    return f < 0.25 ? 'before' : f > 0.75 ? 'after' : 'into';
  }

  function deleteCategory(path) {
    var d = data();
    d.cats = d.cats.filter(function (cat) { return !R.catWithin(cat, path); });
    getData().cats = d.cats;
    d.notes.concat(d.trash).forEach(function (note) {
      if (R.catWithin(note.category, path)) note.category = '';
    });
    if (R.catWithin(activeCat, path)) activeCat = '';
    Object.keys(expandedCats).forEach(function (key) {
      if (R.catWithin(key, path)) delete expandedCats[key];
    });
    patchGraphState(function (s) {
      var prefix = 'c:' + path;
      function gone(k) { return k === prefix || k.indexOf(prefix + '/') === 0; }
      if (Array.isArray(s.kinds)) {
        s.kinds = s.kinds.filter(function (k) { return !gone(k); });
        if (!s.kinds.length) s.kinds = null;   // 勾选集因删除变空：回落「全部」，避免空图
      }
      if (typeof s.detailNodeId === 'string' && s.detailNodeId.indexOf('cat-') === 0 &&
          gone(s.detailNodeId.slice(4))) s.detailNodeId = null;
    });
    touch();
  }

  /* ---------------- 主面板 ---------------- */

  function open() {
    if (overlay) { overlay.focus(); return; }
    lastFocus = document.activeElement;
    overlay = document.createElement('div');
    overlay.className = 'expense-modal np-modal';
    overlay.__hkClose = close;
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', '花笺');
    overlay.tabIndex = -1;
    overlay.innerHTML =
      '<div class="np-shell' + (data().prefs.rail ? ' rail-collapsed' : '') + '">' +
      '  <aside class="np-rail" aria-label="花笺导航">' +
      '    <div class="np-rail-top">' +
      '      <button type="button" class="np-rail-toggle" data-np-rail-toggle aria-label="收起分类栏" title="收起 / 展开分类栏">' + RAIL_TOGGLE_SVG + '</button>' +
      '      <button type="button" class="np-rail-close" data-np-close aria-label="关闭花笺" title="关闭花笺">×</button>' +
      '    </div>' +
      '    <input type="search" class="np-search" data-np-search placeholder="搜索标题或内容…" value="' + esc(search) + '" aria-label="搜索花笺">' +
      '    <div class="np-rail-tree" data-np-cats data-catdrop-root></div>' +
      '    <div class="np-rail-tools">' +
      '      <button type="button" class="np-rail-tool" data-np-cat-new title="新建分类"><span class="np-rail-icon">' + RAIL_ICONS.plus + '</span><span class="np-rail-label">新建分类</span></button>' +
      '      <button type="button" class="np-rail-tool" data-np-cat-manage title="管理分类"><span class="np-rail-icon">' + RAIL_ICONS.manage + '</span><span class="np-rail-label">管理分类</span></button>' +
      '      <button type="button" class="np-rail-tool" data-np-import title="导入 .md"><span class="np-rail-icon">' + RAIL_ICONS.import + '</span><span class="np-rail-label">导入</span></button>' +
      '      <button type="button" class="np-rail-tool" data-np-trash title="回收站"><span class="np-rail-icon">' + RAIL_ICONS.trash + '</span><span class="np-rail-label">回收站</span><span class="np-rail-badge" data-np-trash-count hidden></span></button>' +
      '    </div>' +
      '  </aside>' +
      '  <div class="np-main">' +
      '    <header class="np-page-head">' +
      '      <div class="np-page-title"><h2 class="np-title-main" data-np-page-title>花笺</h2>' +
      '      <span class="np-count" data-np-count></span></div>' +
      '      <div class="np-head-actions">' +
      '        <button type="button" class="btn btn-sm" data-np-graph>图谱</button>' +
      '        <button type="button" class="btn btn-sm btn-primary" data-np-new>＋ 新笺</button>' +
      '      </div>' +
      '    </header>' +
      '    <div class="np-body" data-np-main></div>' +
      '  </div>' +
      '</div>';
    document.body.appendChild(overlay);
    document.body.classList.add('modal-open');
    // × 与 Esc / 返回同层级：编辑 / 回收站先回列表，列表才关模块。
    overlay.querySelector('[data-np-close]').addEventListener('click', back);
    overlay.querySelector('[data-np-rail-toggle]').addEventListener('click', function () {
      var shell = overlay.querySelector('.np-shell');
      shell.classList.toggle('rail-collapsed');
      data().prefs.rail = shell.classList.contains('rail-collapsed');
      touch();
    });
    overlay.querySelector('[data-np-new]').addEventListener('click', function () {
      var note = createNote({});
      openEditor(note.id, true);
    });
    overlay.querySelector('[data-np-import]').addEventListener('click', importFiles);
    overlay.querySelector('[data-np-graph]').addEventListener('click', function (event) {
      if (hooks.flushEditors) hooks.flushEditors();
      openGraph(event.currentTarget);
    });
    overlay.querySelector('[data-np-trash]').addEventListener('click', function () { showView('trash'); });
    overlay.querySelector('[data-np-cat-new]').addEventListener('click', function () { newCategoryDialog(); });
    overlay.querySelector('[data-np-cat-manage]').addEventListener('click', function () { showView('cats'); });
    var searchInput = overlay.querySelector('[data-np-search]');
    var searchTimer = null;
    searchInput.addEventListener('input', function () {
      search = searchInput.value;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(function () {
        if (view !== 'list') showView('list');
        else renderNoteCards();
      }, 120);
    });
    bindTree(overlay.querySelector('[data-np-cats]'));
    document.addEventListener('keydown', onKey);
    window.addEventListener('hashchange', close);
    view = 'list';
    renderList();
    overlay.focus();
  }

  function close() {
    if (!overlay) return;
    const graphModal = document.querySelector('.graph-modal');
    if (graphModal && graphModal.__graphClose) graphModal.__graphClose();
    else if (graphModal) graphModal.remove();
    if (hooks.flushEditors) hooks.flushEditors();
    teardownEditor();
    closeMenu();
    closeDialog();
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
    if (dialogEl) return;                     // 对话框自己吃 Esc
    if (document.querySelector('.img-lightbox')) return;
    if (document.querySelector('.graph-modal')) return;   // 图谱自己吃 Esc（逐层退出）
    if (window.MdQuick && MdQuick.dismiss()) { event.preventDefault(); return; }
    event.preventDefault();
    back();
  }

  // 安卓返回手势 / Esc / × 同层级：菜单 → 编辑 / 回收站回列表；列表 → 关闭。
  function back() {
    if (!overlay) return false;
    if (dialogEl) { closeDialog(); return true; }
    if (menuEl) { closeMenu(); return true; }
    if (view === 'editor') { showView('list'); return true; }
    if (view === 'trash') { showView('list'); return true; }
    if (view === 'cats') { showView('list'); return true; }
    close();
    return false;
  }

  function main() { return overlay ? overlay.querySelector('[data-np-main]') : null; }

  // 页头标题 / 计数 / 导航栏徽标与高亮：随视图与选中分类同步（fushi 同款页头）。
  function syncChrome() {
    if (!overlay) return;
    var d = data();
    var title = overlay.querySelector('[data-np-page-title]');
    var count = overlay.querySelector('[data-np-count]');
    var label = view === 'trash' ? '回收站' : view === 'cats' ? '管理分类' :
      view === 'editor' ? '编辑花笺' :
      activeCat === '' ? '全部花笺' : activeCat === UNCATEGORIZED ? '未分类' : R.catLeaf(activeCat);
    if (title) title.textContent = label;
    if (count) count.textContent = (view === 'trash' ? d.trash.length : d.notes.length) + ' 笺';
    var badge = overlay.querySelector('[data-np-trash-count]');
    if (badge) { badge.textContent = String(d.trash.length); badge.hidden = !d.trash.length; }
    var manage = overlay.querySelector('[data-np-cat-manage]');
    if (manage) manage.classList.toggle('is-active', view === 'cats');
    var trash = overlay.querySelector('[data-np-trash]');
    if (trash) trash.classList.toggle('is-active', view === 'trash');
    var newBtn = overlay.querySelector('[data-np-new]');
    if (newBtn) newBtn.hidden = view === 'trash';
  }

  function showView(next) {
    if (hooks.flushEditors) hooks.flushEditors();
    if (view === 'editor' && next !== 'editor') teardownEditor();
    view = next;
    if (next === 'list') renderList();
    else if (next === 'trash') renderTrash();
    else if (next === 'cats') renderCatsManage();
    syncChrome();
  }

  /* ---------------- 图谱二级页 ---------------- */

  // 按需注入 graph-core.js（通用引擎）+ notepaper-graph.js（花笺适配器），
  // 首次点击才加载，与计划图谱同一套懒加载语义；列表层叠在其下。
  var graphLoading = false;
  function openGraph(btn) {
    if (window.NotepaperGraph) {
      window.NotepaperGraph.open({ data: data(), renderMarkdown: hooks.renderMd });
      return;
    }
    if (graphLoading) return;
    graphLoading = true;
    btn.disabled = true;
    var finish = function (ok) {
      graphLoading = false;
      btn.disabled = false;
      if (ok && overlay && window.NotepaperGraph) {
        window.NotepaperGraph.open({ data: data(), renderMarkdown: hooks.renderMd });
      }
    };
    var loadNext = function (srcs, i) {
      if (i >= srcs.length) { finish(true); return; }
      var s = document.createElement('script');
      s.src = srcs[i];
      s.onload = function () { loadNext(srcs, i + 1); };
      s.onerror = function () { s.remove(); finish(false); };
      document.head.appendChild(s);
    };
    loadNext(['assets/graph-core.js', 'assets/notepaper-graph.js'], 0);
  }

  /* ---------------- 列表视图 ---------------- */

  function visibleNotes() {
    var d = data();
    var query = search.trim().toLowerCase();
    return d.notes.filter(function (note) {
      if (activeCat === UNCATEGORIZED && note.category) return false;
      // 选中分类 = 整棵子树聚合（文件管理器语义）：含自身与所有后代分类的便签。
      if (activeCat && activeCat !== UNCATEGORIZED && !R.catWithin(note.category, activeCat)) return false;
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

  /* ---------------- 触屏长按拖拽 ---------------- */

  // 安卓 WebView 无原生 HTML5 拖拽：长按便签行 / 卡片 380ms 提起，
  // 移到「未分类 / 命名分类」分组上松手完成移动；长按未完成就移动 >10px 视为滚动。
  function installTouchDrag(el, id) {
    var timer = null;
    var ghost = null;
    var dropKey = null;
    var dropHead = null;
    var startX = 0;
    var startY = 0;
    function blockTouch(event) { event.preventDefault(); }
    function clearDrop() {
      if (dropHead) dropHead.classList.remove('is-drop');
      dropHead = null;
      dropKey = null;
    }
    function positionGhost(x, y) {
      ghost.style.left = x + 'px';
      ghost.style.top = (y - 40) + 'px';
    }
    function begin() {
      timer = null;
      var note = findNote(id);
      if (!note || !el.isConnected) return;
      ghost = document.createElement('div');
      ghost.className = 'np-drag-ghost';
      ghost.textContent = R.displayTitle(note);
      document.body.appendChild(ghost);
      positionGhost(startX, startY);
      el.classList.add('is-lifted');
      // 提起后屏蔽页面滚动；触摸指针有隐式 capture，move/up 仍发回原元素。
      document.addEventListener('touchmove', blockTouch, { passive: false, capture: true });
    }
    function finish(commitMove) {
      if (timer) { clearTimeout(timer); timer = null; }
      if (!ghost) return;
      document.removeEventListener('touchmove', blockTouch, true);
      ghost.remove();
      ghost = null;
      el.classList.remove('is-lifted');
      var target = dropKey;
      clearDrop();
      dragSuppressClick = true;
      setTimeout(function () { dragSuppressClick = false; }, 0);
      if (!commitMove || target === null) return;
      var note = findNote(id);
      var cat = target === UNCATEGORIZED ? '' : target;
      if (!note || note.category === cat) return;
      moveNote(id, target);
      notice('已移动到「' + (cat || '未分类') + '」');
      renderList();
    }
    el.addEventListener('pointerdown', function (event) {
      if (event.pointerType === 'mouse' || ghost || timer) return;
      startX = event.clientX;
      startY = event.clientY;
      timer = setTimeout(begin, 380);
    });
    el.addEventListener('pointermove', function (event) {
      if (timer && Math.abs(event.clientX - startX) + Math.abs(event.clientY - startY) > 10) {
        clearTimeout(timer);
        timer = null;
      }
      if (!ghost) return;
      positionGhost(event.clientX, event.clientY);
      var under = document.elementFromPoint(event.clientX, event.clientY);
      var group = under && under.closest ? under.closest('[data-cat-drop]') : null;
      var head = group ? group.querySelector('[data-cat]') : null;
      if (head === dropHead) return;
      clearDrop();
      if (head) {
        dropHead = head;
        dropKey = group.getAttribute('data-cat-drop');
        head.classList.add('is-drop');
      }
    });
    el.addEventListener('pointerup', function () { finish(true); });
    el.addEventListener('pointercancel', function () { finish(false); });
    // 长按不弹系统取词 / 右键菜单（capture 拦住卡片自身的 contextmenu）。
    el.addEventListener('contextmenu', function (event) {
      if (ghost || timer) { event.preventDefault(); event.stopPropagation(); }
    }, true);
  }

  // 分类行长按拖拽（与便签行同一套 380ms 提起语义）：落到命名分类中部 = 变子分类，
  // 上/下边缘（横向 chips 左/右边缘）= 同级排序；落到「全部 / 未分类 / 空白区」（侧栏）/
  // 顶级行（管理页）= 移回顶级；自身子树不高亮，落点防循环。
  function installCatTouchDrag(el, cat) {
    var timer = null;
    var ghost = null;
    var dropEl = null;
    var dropKey;            // undefined 无落点 / null 顶级 / 路径 命名分类
    var dropMode = 'into';  // into 嵌套 / before 插前 / after 插后
    var startX = 0;
    var startY = 0;
    function blockTouch(event) { event.preventDefault(); }
    function clearDrop() {
      if (dropEl) dropEl.classList.remove('is-drop', 'is-insert-before', 'is-insert-after');
      dropEl = null;
      dropKey = undefined;
      dropMode = 'into';
    }
    function positionGhost(x, y) {
      ghost.style.left = x + 'px';
      ghost.style.top = (y - 40) + 'px';
    }
    function begin() {
      timer = null;
      if (!el.isConnected) return;
      ghost = document.createElement('div');
      ghost.className = 'np-drag-ghost';
      ghost.textContent = '📁 ' + R.catLeaf(cat);
      document.body.appendChild(ghost);
      positionGhost(startX, startY);
      el.classList.add('is-lifted');
      // 提起后屏蔽页面滚动；触摸指针有隐式 capture，move/up 仍发回原元素。
      document.addEventListener('touchmove', blockTouch, { passive: false, capture: true });
    }
    function finish(commitMove) {
      if (timer) { clearTimeout(timer); timer = null; }
      if (!ghost) return;
      document.removeEventListener('touchmove', blockTouch, true);
      ghost.remove();
      ghost = null;
      el.classList.remove('is-lifted');
      var target = dropKey;
      var mode = dropMode;
      clearDrop();
      dragSuppressClick = true;
      setTimeout(function () { dragSuppressClick = false; }, 0);
      if (!commitMove || target === undefined) return;
      if (target !== null && mode !== 'into') applyCatReorder(cat, target, mode === 'before');
      else applyCatDrop(cat, target === null ? '' : target);
    }
    el.addEventListener('pointerdown', function (event) {
      if (event.pointerType === 'mouse' || ghost || timer) return;
      if (event.target.closest('button')) return;   // ▸ / ⋯ / ＋子 / 重命名等按钮不触发拖拽
      startX = event.clientX;
      startY = event.clientY;
      timer = setTimeout(begin, 380);
    });
    el.addEventListener('pointermove', function (event) {
      if (timer && Math.abs(event.clientX - startX) + Math.abs(event.clientY - startY) > 10) {
        clearTimeout(timer);
        timer = null;
      }
      if (!ghost) return;
      positionGhost(event.clientX, event.clientY);
      var under = document.elementFromPoint(event.clientX, event.clientY);
      var zone = under && under.closest ? under.closest('[data-catdrop], [data-catdrop-root]') : null;
      var key;
      var mode = 'into';
      var target = null;
      if (zone) {
        if (zone.hasAttribute('data-catdrop-root')) { key = null; target = zone.querySelector('[data-cat]') || zone; }
        else {
          key = zone.getAttribute('data-catdrop');
          // 自身与后代不接受高亮；仍记录落点，松手时给防循环提示。
          if (!R.catWithin(key, cat)) {
            target = zone.querySelector('[data-cat]') || zone;
            mode = catEdgeMode(target.getBoundingClientRect(), event.clientX, event.clientY, narrowChips());
          }
        }
      }
      if (target === dropEl && key === dropKey && mode === dropMode) return;
      if (dropEl) dropEl.classList.remove('is-drop', 'is-insert-before', 'is-insert-after');
      dropEl = target;
      dropKey = key;
      dropMode = mode;
      if (target) target.classList.add(mode === 'into' ? 'is-drop' : mode === 'before' ? 'is-insert-before' : 'is-insert-after');
    });
    el.addEventListener('pointerup', function () { finish(true); });
    el.addEventListener('pointercancel', function () { finish(false); });
    el.addEventListener('contextmenu', function (event) {
      if (ghost || timer) { event.preventDefault(); event.stopPropagation(); }
    }, true);
  }

  // 计数：侧栏显示子树聚合（父分类含所有后代便签）。
  function catCounts() {
    var counts = {};
    data().notes.forEach(function (note) {
      if (!note.category) {
        counts[UNCATEGORIZED] = (counts[UNCATEGORIZED] || 0) + 1;
        return;
      }
      var prefix = '';
      R.catSegments(note.category).forEach(function (seg) {
        prefix = prefix ? prefix + '/' + seg : seg;
        counts[prefix] = (counts[prefix] || 0) + 1;
      });
    });
    return counts;
  }

  // 分类树（左侧导航栏，常驻不随视图重建）：DFS 平铺 + 缩进，祖先收起时整棵子树隐藏。
  function renderTree() {
    var box = overlay && overlay.querySelector('[data-np-cats]');
    if (!box) return;
    var d = data();
    var counts = catCounts();
    var ordered = R.orderedCats(d.cats);
    function catGroupHtml(key, label, count, named, depth) {
      var open = !!expandedCats[key];
      // 有子分类时即使没有直挂便签也不显示「(空)」——子分类行就是它的内容。
      var hasKids = named && ordered.some(function (c) { return R.catParent(c) === key; });
      var rows = '';
      if (open) {
        var list = d.notes.filter(function (note) {
          if (key === '') return true;
          if (key === UNCATEGORIZED) return !note.category;
          return note.category === key;
        });
        var orderedNotes = sortNotes(list.filter(function (note) { return note.pinned; }))
          .concat(sortNotes(list.filter(function (note) { return !note.pinned; })));
        rows = orderedNotes.map(function (note) {
          return '<div class="np-cat-note" draggable="true" data-np-row-id="' + note.id +
            '" role="button" tabindex="0" aria-label="打开花笺 ' + esc(R.displayTitle(note)) + '">' +
            (note.pinned ? '<span class="np-cat-note-pin" aria-hidden="true">📌</span>' : '') +
            '<span class="np-cat-note-title">' + esc(R.displayTitle(note)) + '</span></div>';
        }).join('') || (hasKids ? '' : '<p class="np-cat-note-empty">（空）</p>');
      }
      // 「全部 / 未分类」不是便签落点，但都是「分类移回顶级」的落点（侧栏空白区同理）；
      // 未分类与命名分类是便签的拖放目标，命名分类同时也是文件夹拖拽源 / 落点。
      var dot = '<span class="np-cat-dot" style="background:' +
        (key === '' ? 'var(--accent)' : named ? catColor(key) : 'var(--muted)') + '" aria-hidden="true"></span>';
      return '<div class="np-cat-group"' + (key === '' ? '' : ' data-cat-drop="' + esc(key) + '"') +
        (key === '' || key === UNCATEGORIZED ? ' data-catdrop-root' : '') +
        (named ? ' data-catdrop="' + esc(key) + '"' : '') + '>' +
        '<div class="np-cat' + (activeCat === key && view === 'list' ? ' is-active' : '') + '" data-cat="' + esc(key) + '"' +
        (named ? ' data-cat-named="' + esc(key) + '" data-catdrag="' + esc(key) + '" draggable="true"' : '') +
        ' style="--np-depth:' + depth + '" role="button" tabindex="0"' + (named ? ' title="' + esc(key) + '"' : '') + '>' +
        '<button type="button" class="np-cat-toggle" data-cat-toggle="' + esc(key) + '" aria-expanded="' + open +
        '" aria-label="' + (open ? '收起' : '展开') + esc(label) + '列表">▸</button>' +
        dot +
        '<span class="np-cat-name">' + esc(label) + '</span>' +
        '<span class="np-cat-count">' + count + '</span>' +
        (named ? '<button type="button" class="np-cat-more" data-cat-more="' + esc(key) +
          '" aria-label="管理分类 ' + esc(label) + '" title="管理分类">⋯</button>' : '') +
        '</div>' +
        (open ? '<div class="np-cat-notes" style="--np-depth:' + depth + '">' + rows + '</div>' : '') +
        '</div>';
    }
    var cats = catGroupHtml('', '全部', d.notes.length, false, 0) +
      catGroupHtml(UNCATEGORIZED, '未分类', counts[UNCATEGORIZED] || 0, false, 0);
    // 子分类行紧跟父分类的便签行之后。
    ordered.forEach(function (cat) {
      var p = R.catParent(cat);
      while (p) {
        if (!expandedCats[p]) return;
        p = R.catParent(p);
      }
      cats += catGroupHtml(cat, R.catLeaf(cat), counts[cat] || 0, true, R.catSegments(cat).length - 1);
    });
    box.innerHTML = cats;
    box.querySelectorAll('[data-np-row-id]').forEach(function (row) {
      installTouchDrag(row, row.getAttribute('data-np-row-id'));
    });
    box.querySelectorAll('[data-catdrag]').forEach(function (head) {
      installCatTouchDrag(head, head.getAttribute('data-catdrag'));
    });
  }

  // 分类树事件只绑一次（导航栏常驻）：点选 / 展开 / 右键 / 桌面拖拽 / 触屏长按。
  function bindTree(catsBox) {
    // 落点区域：树内分组优先；导航栏空白（不含搜索 / 顶栏 / 工具）= 移回顶级。
    function zoneAt(target) {
      var zone = target.closest('[data-cat-drop], [data-catdrop], [data-catdrop-root]');
      if (!zone && target.closest('.np-rail') &&
          !target.closest('.np-rail-top, .np-rail-tools, .np-search')) zone = catsBox;
      return zone;
    }
    catsBox.addEventListener('click', function (event) {
      var toggle = event.target.closest('[data-cat-toggle]');
      if (toggle) {
        var key = toggle.getAttribute('data-cat-toggle');
        expandedCats[key] = !expandedCats[key];
        renderTree();
        return;
      }
      var more = event.target.closest('[data-cat-more]');
      if (more) {
        var moreRect = more.getBoundingClientRect();
        categoryMenu(more.getAttribute('data-cat-more'), moreRect.left, moreRect.bottom + 4);
        return;
      }
      if (dragSuppressClick) return;
      var row = event.target.closest('[data-np-row-id]');
      if (row) { openEditor(row.getAttribute('data-np-row-id'), false); return; }
      var btn = event.target.closest('[data-cat]');
      if (!btn) return;
      activeCat = btn.getAttribute('data-cat');
      // 点选分类自动展开其子树（文件管理器语义），子分类行随即可见。
      if (activeCat && activeCat !== UNCATEGORIZED) expandedCats[activeCat] = true;
      if (view !== 'list') showView('list');
      else renderList();
    });
    catsBox.addEventListener('keydown', function (event) {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      if (event.target.closest('button')) return;
      var el = event.target.closest('[data-cat], [data-np-row-id]');
      if (!el) return;
      event.preventDefault();
      el.click();
    });
    catsBox.addEventListener('contextmenu', function (event) {
      var row = event.target.closest('[data-np-row-id]');
      if (row) {
        event.preventDefault();
        noteMenu(row.getAttribute('data-np-row-id'), event.clientX, event.clientY);
        return;
      }
      var btn = event.target.closest('[data-cat-named]');
      if (!btn) return;
      event.preventDefault();
      categoryMenu(btn.getAttribute('data-cat-named'), event.clientX, event.clientY);
    });
    // 桌面原生拖拽：便签卡片 / 侧栏展开行拖到「未分类 / 命名分类」分组；
    // 分类行（文件夹）拖到命名分类中部 = 变子分类，上/下边缘 = 同级排序，
    // 拖到「全部 / 未分类 / 空白区」= 移回顶级。
    var dropHead = null;
    var dropMode = 'into';
    var dragCat = null;      // 正在拖的分类路径：自身子树不高亮、不接受落点
    function clearDropHead() {
      if (dropHead) dropHead.classList.remove('is-drop', 'is-insert-before', 'is-insert-after');
      dropHead = null;
      dropMode = 'into';
    }
    catsBox.addEventListener('dragstart', function (event) {
      var row = event.target.closest('[data-np-row-id]');
      if (row) {
        event.dataTransfer.setData('text/np-id', row.getAttribute('data-np-row-id'));
        event.dataTransfer.effectAllowed = 'move';
        return;
      }
      var head = event.target.closest('[data-catdrag]');
      if (!head) return;
      dragCat = head.getAttribute('data-catdrag');
      event.dataTransfer.setData('text/np-cat', dragCat);
      event.dataTransfer.effectAllowed = 'move';
    });
    catsBox.addEventListener('dragover', function (event) {
      var types = event.dataTransfer.types;
      var isCat = types.indexOf('text/np-cat') >= 0;
      if (!isCat && types.indexOf('text/np-id') < 0) { clearDropHead(); return; }
      var zone = zoneAt(event.target);
      if (zone) {
        if (isCat) {
          if (!zone.hasAttribute('data-catdrop') && !zone.hasAttribute('data-catdrop-root')) zone = null;
          else if (dragCat && zone.hasAttribute('data-catdrop') &&
              R.catWithin(zone.getAttribute('data-catdrop'), dragCat)) zone = null;
        } else if (!zone.hasAttribute('data-cat-drop')) zone = null;
      }
      if (!zone) { clearDropHead(); return; }
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      var head = zone.querySelector('[data-cat]');
      var mode = 'into';
      if (isCat && zone.hasAttribute('data-catdrop')) {
        mode = catEdgeMode(head.getBoundingClientRect(), event.clientX, event.clientY, narrowChips());
      }
      if (head !== dropHead || mode !== dropMode) {
        clearDropHead();
        dropHead = head;
        dropMode = mode;
        head.classList.add(mode === 'into' ? 'is-drop' : mode === 'before' ? 'is-insert-before' : 'is-insert-after');
      }
    });
    catsBox.addEventListener('dragleave', function (event) {
      if (dropHead && !catsBox.contains(event.relatedTarget)) clearDropHead();
    });
    catsBox.addEventListener('drop', function (event) {
      var zone = zoneAt(event.target);
      var mode = dropMode;
      clearDropHead();
      if (!zone) return;
      var cat = event.dataTransfer.getData('text/np-cat');
      if (cat) {
        if (!zone.hasAttribute('data-catdrop') && !zone.hasAttribute('data-catdrop-root')) return;
        event.preventDefault();
        if (zone.hasAttribute('data-catdrop') && mode !== 'into') {
          applyCatReorder(cat, zone.getAttribute('data-catdrop'), mode === 'before');
        } else {
          applyCatDrop(cat, zone.hasAttribute('data-catdrop-root') ? '' : zone.getAttribute('data-catdrop'));
        }
        return;
      }
      var id = event.dataTransfer.getData('text/np-id');
      if (id && zone.hasAttribute('data-cat-drop')) {
        event.preventDefault();
        moveNote(id, zone.getAttribute('data-cat-drop'));
        renderList();
      }
    });
    catsBox.addEventListener('dragend', function () { clearDropHead(); dragCat = null; });
  }

  function renderList() {
    var box = main();
    if (!box) return;
    if (listObserver) { listObserver.disconnect(); listObserver = null; }
    renderTree();
    syncChrome();
    box.innerHTML = '<div class="np-list" data-np-list></div>';
    renderNoteCards();
  }

  function categoryMenu(cat, x, y) {
    openMenu(x, y, [
      { label: '新建子分类', run: function () { newCategoryDialog(cat); } },
      { label: '重命名分类', run: function () { renameCategoryDialog(cat); } },
      { label: '移动到…', run: function () { moveCategoryMenu(cat, x, y); } },
      { label: '管理分类', run: function () { showView('cats'); } },
      { label: '删除分类（含子分类，便签移入未分类）', danger: true, run: function () { deleteCategoryDialog(cat); } }
    ]);
  }

  // 移动目标挑选：顶级 + 所有分类（自身与后代除外），DFS 缩进呈现层级。
  function moveCategoryMenu(cat, x, y) {
    var items = [{ label: '顶级（根目录）', active: !R.catParent(cat), run: function () {
      if (moveCategory(cat, '')) refreshCurrentView();
    } }];
    R.orderedCats(data().cats).forEach(function (target) {
      if (R.catWithin(target, cat)) return;
      var indent = new Array(R.catSegments(target).length).join('　');
      items.push({ label: indent + R.catLeaf(target), active: R.catParent(cat) === target, run: function () {
        if (moveCategory(cat, target)) refreshCurrentView();
      } });
    });
    openMenu(x, y, items);
  }

  function newCategoryDialog(parent, afterCreate) {
    openDialog({
      title: parent ? '在「' + R.catLeaf(parent) + '」下新建子分类' : '新建分类',
      input: { placeholder: '分类名（每级最多 40 字）', maxLength: 40 },
      confirmLabel: '创建',
      onConfirm: function (value) {
        var cat = addCategory(value, parent || '');
        if (!cat) return;
        if (parent) expandedCats[parent] = true;
        if (afterCreate) afterCreate(cat);
        refreshCurrentView();
      }
    });
  }

  function renameCategoryDialog(cat) {
    openDialog({
      title: '重命名分类',
      input: { value: R.catLeaf(cat), maxLength: 40 },
      confirmLabel: '保存',
      onConfirm: function (value) {
        if (renameCategory(cat, value)) refreshCurrentView();
      }
    });
  }

  function deleteCategoryDialog(cat) {
    var d = data();
    var subCats = d.cats.filter(function (c) { return c !== cat && R.catWithin(c, cat); }).length;
    var count = d.notes.filter(function (note) { return R.catWithin(note.category, cat); }).length;
    openDialog({
      title: '删除分类「' + R.catLeaf(cat) + '」',
      message: (subCats ? '它的 ' + subCats + ' 个子分类会一并删除。' : '') +
        (count ? '其中的 ' + count + ' 张便签会移入「未分类」，不会被删除。' : '这个分类（含子分类）没有便签，可以放心删除。'),
      confirmLabel: '删除', danger: true,
      onConfirm: function () {
        deleteCategory(cat);
        refreshCurrentView();
      }
    });
  }

  /* ---------------- 分类管理子页（三端同一入口） ---------------- */

  function renderCatsManage() {
    var box = main();
    if (!box) return;
    syncChrome();
    var d = data();
    // 计数与侧栏同口径：子树聚合（父分类含所有后代便签）。
    var counts = {};
    d.notes.forEach(function (note) {
      if (!note.category) {
        counts[UNCATEGORIZED] = (counts[UNCATEGORIZED] || 0) + 1;
        return;
      }
      var prefix = '';
      R.catSegments(note.category).forEach(function (seg) {
        prefix = prefix ? prefix + '/' + seg : seg;
        counts[prefix] = (counts[prefix] || 0) + 1;
      });
    });
    var rows = R.orderedCats(d.cats).map(function (cat) {
      var depth = R.catSegments(cat).length - 1;
      return '<div class="np-catrow" data-catrow="' + esc(cat) + '" data-catdrop="' + esc(cat) + '" draggable="true" style="--np-depth:' + depth + '">' +
        '<span class="np-catrow-dot" style="background:' + catColor(cat) + '" aria-hidden="true"></span>' +
        '<span class="np-catrow-name" title="' + esc(cat) + '">' + esc(R.catLeaf(cat)) + '</span>' +
        '<span class="np-catrow-count">' + (counts[cat] || 0) + ' 笺</span>' +
        '<button type="button" class="btn btn-sm" data-catrow-sub>＋子</button>' +
        '<button type="button" class="btn btn-sm" data-catrow-rename>重命名</button>' +
        '<button type="button" class="btn btn-sm" data-catrow-move>移动</button>' +
        '<button type="button" class="btn btn-sm np-danger" data-catrow-del>删除</button>' +
        '</div>';
    }).join('');
    box.innerHTML =
      '<div class="np-subpage">' +
      '<div class="np-subpage-head">' +
      '<button type="button" class="btn btn-sm btn-primary" data-np-cat-new>＋ 新建分类</button></div>' +
      '<div class="np-catrow is-fixed" data-catdrop-root title="把分类拖到这里＝移回顶级"><span class="np-catrow-dot np-catrow-dot-uncat" aria-hidden="true"></span>' +
      '<span class="np-catrow-name">未分类</span>' +
      '<span class="np-catrow-count">' + (counts[UNCATEGORIZED] || 0) + ' 笺 · 拖分类到此移回顶级</span></div>' +
      (rows || '<p class="np-empty">还没有分类。点「＋ 新建分类」创建第一个分类；分类可无限嵌套（「＋子」建子分类，或把一个分类拖到另一个中部变成子分类，拖到行上/下边缘调整顺序），便签可拖拽或经「⋯」菜单移入分类。</p>') +
      '</div>';
    box.querySelector('[data-np-cat-new]').addEventListener('click', function () { newCategoryDialog(); });
    box.addEventListener('click', function (event) {
      var row = event.target.closest('[data-catrow]');
      if (!row) return;
      var cat = row.getAttribute('data-catrow');
      if (event.target.closest('[data-catrow-sub]')) newCategoryDialog(cat);
      else if (event.target.closest('[data-catrow-rename]')) renameCategoryDialog(cat);
      else if (event.target.closest('[data-catrow-move]')) {
        var btn = event.target.closest('[data-catrow-move]');
        var rect = btn.getBoundingClientRect();
        moveCategoryMenu(cat, rect.left, rect.bottom + 4);
      }
      else if (event.target.closest('[data-catrow-del]')) deleteCategoryDialog(cat);
    });
    // 文件夹拖拽（与侧栏同一套语义）：桌面原生拖拽＋触屏长按；中部 = 嵌套，上/下边缘 = 同级排序，
    // 顶级行落点 = 移回根。
    var dropRow = null;
    var dropMode = 'into';
    var dragCat = null;
    function clearDropRow() {
      if (dropRow) dropRow.classList.remove('is-drop', 'is-insert-before', 'is-insert-after');
      dropRow = null;
      dropMode = 'into';
    }
    box.addEventListener('dragstart', function (event) {
      var row = event.target.closest('[data-catrow]');
      if (!row) return;
      dragCat = row.getAttribute('data-catrow');
      event.dataTransfer.setData('text/np-cat', dragCat);
      event.dataTransfer.effectAllowed = 'move';
    });
    box.addEventListener('dragover', function (event) {
      if (event.dataTransfer.types.indexOf('text/np-cat') < 0) return;
      var row = event.target.closest('[data-catdrop], [data-catdrop-root]');
      if (!row) { clearDropRow(); return; }
      var key = row.getAttribute('data-catdrop');
      // 自身子树不高亮、不接受落点（与侧栏同语义）。
      if (key && dragCat && R.catWithin(key, dragCat)) { clearDropRow(); return; }
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      var mode = key ? catEdgeMode(row.getBoundingClientRect(), event.clientX, event.clientY, false) : 'into';
      if (row !== dropRow || mode !== dropMode) {
        clearDropRow();
        dropRow = row;
        dropMode = mode;
        row.classList.add(mode === 'into' ? 'is-drop' : mode === 'before' ? 'is-insert-before' : 'is-insert-after');
      }
    });
    box.addEventListener('dragleave', function (event) {
      if (dropRow && !box.contains(event.relatedTarget)) clearDropRow();
    });
    box.addEventListener('drop', function (event) {
      var row = event.target.closest('[data-catdrop], [data-catdrop-root]');
      var mode = dropMode;
      clearDropRow();
      if (!row) return;
      var cat = event.dataTransfer.getData('text/np-cat');
      if (!cat) return;
      event.preventDefault();
      if (row.hasAttribute('data-catdrop') && mode !== 'into') {
        applyCatReorder(cat, row.getAttribute('data-catdrop'), mode === 'before');
      } else {
        applyCatDrop(cat, row.hasAttribute('data-catdrop-root') ? '' : row.getAttribute('data-catdrop'));
      }
    });
    box.addEventListener('dragend', function () { clearDropRow(); dragCat = null; });
    box.querySelectorAll('[data-catrow]').forEach(function (row) {
      installCatTouchDrag(row, row.getAttribute('data-catrow'));
    });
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
      (note.category ? '<span class="np-card-cat">' + esc(note.category) + '</span>' : '') +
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
      if (dragSuppressClick) return;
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
    installTouchDrag(card, note.id);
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
    R.orderedCats(d.cats).forEach(function (cat) {
      var indent = new Array(R.catSegments(cat).length).join('　');
      moveSub.push({ label: indent + R.catLeaf(cat), active: note.category === cat, run: function () { moveNote(id, cat); refreshCurrentView(); } });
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
    renderTree();
    // 列表整页重渲染：移动分类后侧栏计数 / 高亮同步刷新（renderList 末尾会调 renderNoteCards）。
    if (view === 'list') renderList();
    else if (view === 'trash') renderTrash();
    else if (view === 'cats') renderCatsManage();
    else if (view === 'editor') {
      // 编辑器里通过菜单改分类 / 钉住 / 底色：同步头部控件状态。
      var note = findNote(currentId);
      if (note) {
        var select = overlay.querySelector('[data-np-cat]');
        if (select) {
          select.innerHTML = catOptionsHtml(note.category);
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
    syncChrome();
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
            syncChrome();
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
      '<div class="np-subpage-head">' +
      (d.trash.length ? '<button type="button" class="btn btn-sm np-danger" data-np-empty-trash>清空回收站</button>' : '') +
      '</div>' +
      (rows || '<p class="np-empty">回收站是空的。删除的花笺会先移到这里，可随时恢复。</p>') +
      '</div>';
    syncChrome();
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
      if (event.target.closest('[data-restore]')) { restoreNote(id); renderTrash(); syncChrome(); }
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
    var shell = overlay.querySelector('.np-shell');
    if (shell) shell.classList.toggle('rail-collapsed', !!data().prefs.rail);
    if (ed && ed.body) ed.body.style.setProperty('--np-font', data().prefs.fontSize + 'px');
    if (view === 'list') renderNoteCards();
  }

  // container 由全站设置页提供；返回清理函数（设置页关闭 / 切栏目时调用）。
  function renderSettingsPanel(container) {
    var prefs = data().prefs;
    function toggleRow(key, label, hint) {
      return '<label class="np-set-row"><span><b>' + label + '</b><small>' + hint + '</small></span>' +
        '<input type="checkbox" data-pref="' + key + '"' + (prefs[key] ? ' checked' : '') + '></label>';
    }
    container.innerHTML =
      '<label class="np-set-row"><span><b>编辑器字号</b><small>编辑正文字号</small></span>' +
      '<span class="np-set-font"><input type="range" min="12" max="24" step="1" value="' + prefs.fontSize + '" data-np-font aria-label="编辑器字号">' +
      '<output data-np-font-out>' + prefs.fontSize + 'px</output></span></label>' +
      toggleRow('tileMd', '磁贴渲染 Markdown', '列表卡片渲染 Markdown（进视口才渲染）') +
      toggleRow('rail', '收起分类栏', '左侧分类栏只留图标（同 Fushi 导航栏）') +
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
        if (/^(Control|Alt|Shift|Meta)(Left|Right)?$/.test(event.code || '')) return;
        var parts = [];
        if (event.ctrlKey) parts.push('Ctrl');
        if (event.altKey) parts.push('Alt');
        if (event.shiftKey) parts.push('Shift');
        if (event.metaKey) parts.push('Meta');
        parts.push(canonicalEventKey(event));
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

  function openEditor(id, focusTitle) {
    var note = findNote(id);
    if (!note) return;
    if (hooks.flushEditors) hooks.flushEditors();
    teardownEditor();
    currentId = id;
    view = 'editor';
    var box = main();
    if (!box) return;
    var prefs = data().prefs;
    var catOptions = catOptionsHtml(note.category);
    box.innerHTML =
      '<div class="np-editor">' +
      '  <div class="np-editor-head">' +
      '    <input type="text" class="np-title-input" data-np-title maxlength="120" placeholder="标题" value="' + esc(note.title) + '" aria-label="花笺标题" data-quick-skip="1">' +
      '    <button type="button" class="np-icon-btn' + (note.pinned ? ' is-on' : '') + '" data-np-pin title="' + (note.pinned ? '取消钉住' : '钉住置顶') + '" aria-pressed="' + note.pinned + '">📌</button>' +
      '    <button type="button" class="np-icon-btn" data-np-more title="更多操作">⋯</button>' +
      '  </div>' +
      '  <div class="np-editor-meta">' +
      '    <select data-np-cat aria-label="分类">' + catOptions + '</select>' +
      '    <span data-np-words>' + R.countChars(note.content) + ' 字</span>' +
      '    <span class="np-stamps">创建 ' + esc(shortStamp(note.createdAt)) + ' · 更新 <span data-np-updated>' + esc(shortStamp(note.updatedAt)) + '</span></span>' +
      '  </div>' +
      '  <div class="np-editor-body md-field" data-np-body style="--np-font:' + prefs.fontSize + 'px">' +
      '    <div class="vditor-host" data-np-host></div>' +
      '  </div>' +
      '</div>';
    var host = box.querySelector('[data-np-host]');
    // 与日记 / 记录框同一套即时渲染编辑器：输入即写回便签并 markDirty，
    // 落盘 / 云同步由宿主防抖调度（宿主 flushVditorEditors 已覆盖本编辑器）。
    function commit(value) {
      var noteNow = findNote(id);
      if (!noteNow) return;
      saveNoteFields(noteNow, { content: value.replace(/\r\n?/g, '\n').replace(/\n+$/, '') });
      var words = overlay && overlay.querySelector('[data-np-words]');
      if (words) words.textContent = R.countChars(noteNow.content) + ' 字';
      var updated = overlay && overlay.querySelector('[data-np-updated]');
      if (updated) updated.textContent = shortStamp(noteNow.updatedAt);
      syncChrome();
    }
    var field = hooks.bindEditor(host, function () {
      var noteNow = findNote(id);
      return noteNow ? noteNow.content : '';
    }, commit, Math.max(320, window.innerHeight - 220), '写点什么…支持 Markdown');
    ed = { id: id, field: field, host: host, body: box.querySelector('[data-np-body]') };
    renderTree();
    syncChrome();
    var titleInput = box.querySelector('[data-np-title]');
    titleInput.addEventListener('input', function () {
      var noteNow = findNote(id);
      if (!noteNow) return;
      saveNoteFields(noteNow, { title: titleInput.value.replace(/\s+/g, ' ').trim().slice(0, 120) });
      var updated = overlay && overlay.querySelector('[data-np-updated]');
      if (updated) updated.textContent = shortStamp(noteNow.updatedAt);
    });
    box.querySelector('[data-np-cat]').addEventListener('change', function (event) {
      var select = event.target;
      var noteNow = findNote(id);
      if (!noteNow) return;
      if (select.value === NEW_CATEGORY) {
        // 「＋ 新建分类…」：还原当前值，建好后直接移入新分类。
        select.value = noteNow.category;
        newCategoryDialog('', function (cat) { moveNote(id, cat); refreshCurrentView(); });
        return;
      }
      if (hooks.flushEditors) hooks.flushEditors();
      moveNote(id, select.value || UNCATEGORIZED);
    });
    box.querySelector('[data-np-pin]').addEventListener('click', function (event) {
      var noteNow = findNote(id);
      if (!noteNow) return;
      saveNoteFields(noteNow, { pinned: !noteNow.pinned });
      event.currentTarget.classList.toggle('is-on', noteNow.pinned);
      event.currentTarget.setAttribute('aria-pressed', String(noteNow.pinned));
      event.currentTarget.title = noteNow.pinned ? '取消钉住' : '钉住置顶';
    });
    box.querySelector('[data-np-more]').addEventListener('click', function (event) {
      var rect = event.currentTarget.getBoundingClientRect();
      noteMenu(id, rect.left, rect.bottom + 4);
    });
    if (focusTitle) titleInput.focus();
    else setTimeout(function () {
      var pre = host.querySelector('.vditor-ir pre.vditor-reset') || host.querySelector('textarea');
      if (pre) pre.focus();
    }, 60);
  }

  function teardownEditor() {
    if (ed && ed.field && hooks.releaseEditor) hooks.releaseEditor(ed.field.editor);
    ed = null;
  }

  /* ---- 光标插入（悬浮快捷卡片图片链路） ---- */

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


  function clamp(value, min, max) { return Math.min(Math.max(value, min), max); }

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
      open();
      // 空卡片没有便签 id：新建一笺进编辑器接着写，不能静默无反应。
      if (id) openEditor(id, false);
      else openEditor(createNote({}).id, true);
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
    if (overlay && view === 'list') renderList();
    syncChrome();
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

  // 云端拉取 / 导入替换数据后调用：列表刷新；编辑器重载为最新正文。
  function refresh() {
    if (card && card.noteId && !findNote(card.noteId)) { card.noteId = null; }
    if (!overlay) return;
    syncChrome();
    if (view === 'list') renderList();
    else if (view === 'trash') renderTrash();
    else if (view === 'cats') renderCatsManage();
    else if (view === 'editor') {
      var note = findNote(currentId);
      if (!note) { showView('list'); return; }
      overlay.querySelector('[data-np-title]').value = note.title;
      if (ed && !ed.host.querySelector('.vditor, textarea')) {
        // 编辑器已被宿主切页销毁（导入触发 render）：原位重建。
        openEditor(currentId, false);
        return;
      }
      if (ed && ed.field && ed.field.refresh) ed.field.refresh(note.content);
      else if (ed) {
        var textarea = ed.host.querySelector('textarea');
        if (textarea) textarea.value = note.content;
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