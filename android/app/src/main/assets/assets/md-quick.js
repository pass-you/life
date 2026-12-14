/* 三端通用「快捷选项框」：所有多行文本输入框右下角常驻小按钮，点开弹出
 * 插入图片 / 语法 两个入口；「语法」展开二级选项卡，收录本应用支持的
 * 全部 Markdown 语法（加粗 / 斜体 / 列表 / 标题 / 表格 / 公式……），
 * 顶部搜索框可按名称、英文别名或语法符号快捷过滤。
 *
 * - 普通 textarea：MutationObserver 自动发现（含动态弹层），
 *   选区包裹语法或行首前缀 / 块级模板插入，写回走原生 input 事件，
 *   应用原有保存链路不变。
 * - Vditor 富文本框：由 app.js 调 attachVditor 传入插入/图片钩子，
 *   插入与写回全部走宿主原有链路。
 * - 插入图片：桌面为系统文件选择；触屏另给拍照 / 读取剪贴板图片入口。
 *   选中文件交给宿主钩子，走与粘贴完全相同的压缩 + 外置入库链路。
 * - 包裹类语法做 CommonMark flanking 修复：选区首尾空白移到标记外，
 *   中文引号等标点紧贴标记导致 ** 不被解析时，在标记外侧补一个空格，
 *   保证「点了就能用」；跨空行的多段选区逐段包裹，不被拆成散标记。
 *
 * 按元素矩形摆放 + resize 跟随，依赖 style.css 的 .md-quick-* 样式。
 */
(function (root) {
  'use strict';
  if (!root || !root.document) return;

  /* ---------------- 语法目录（二级选项卡数据源） ----------------
   * kind：wrap 包裹选区 / line 行首前缀 / block 块级模板 / text 原地插入。
   * keys：搜索别名（英文名 / 符号），与 name、demo 一起参与过滤。 */
  const SYNTAX = [
    { id: 'bold', name: '加粗', demo: '**文字**', kind: 'wrap', before: '**', after: '**', keys: 'bold strong jiacu' },
    { id: 'italic', name: '斜体', demo: '*文字*', kind: 'wrap', before: '*', after: '*', keys: 'italic em xieti' },
    { id: 'bolditalic', name: '粗斜体', demo: '***文字***', kind: 'wrap', before: '***', after: '***', keys: 'bold italic strong em' },
    { id: 'strike', name: '删除线', demo: '~~文字~~', kind: 'wrap', before: '~~', after: '~~', keys: 'strike del shanchuxian' },
    { id: 'mark', name: '高亮', demo: '==文字==', kind: 'wrap', before: '==', after: '==', keys: 'mark highlight gaoliang' },
    { id: 'code', name: '行内代码', demo: '`代码`', kind: 'wrap', before: '`', after: '`', ph: '代码', keys: 'code inline hangnei' },
    { id: 'h1', name: '一级标题', demo: '# 标题', kind: 'line', prefix: '# ', keys: 'h1 heading title biaoti' },
    { id: 'h2', name: '二级标题', demo: '## 标题', kind: 'line', prefix: '## ', keys: 'h2 heading title biaoti' },
    { id: 'h3', name: '三级标题', demo: '### 标题', kind: 'line', prefix: '### ', keys: 'h3 heading title biaoti' },
    { id: 'h4', name: '四级标题', demo: '#### 标题', kind: 'line', prefix: '#### ', keys: 'h4 heading title biaoti' },
    { id: 'h5', name: '五级标题', demo: '##### 标题', kind: 'line', prefix: '##### ', keys: 'h5 heading title biaoti' },
    { id: 'h6', name: '六级标题', demo: '###### 标题', kind: 'line', prefix: '###### ', keys: 'h6 heading title biaoti' },
    { id: 'ul', name: '无序列表', demo: '- 项目', kind: 'line', prefix: '- ', keys: 'ul unordered list wuxu liebiao' },
    { id: 'ol', name: '有序列表', demo: '1. 项目', kind: 'line', prefix: '1. ', ordered: true, keys: 'ol ordered list youxu liebiao' },
    { id: 'task', name: '任务列表', demo: '- [ ] 待办', kind: 'line', prefix: '- [ ] ', task: true, keys: 'task todo checkbox renwu daiban' },
    { id: 'quote', name: '引用', demo: '> 引用内容', kind: 'line', prefix: '> ', keys: 'quote blockquote yinyong' },
    // 模板用 ***：单独一行 --- 会被 Lute 当成 YAML front-matter 开标记；
    // *** 解析成 <hr>，导出时 Lute 规范化回 ---，语义一致。
    { id: 'hr', name: '分割线', demo: '---', kind: 'block', md: '***', keys: 'hr divider rule fengexian' },
    { id: 'link', name: '链接', demo: '[标题](网址)', kind: 'wrap', before: '[', after: '](https://example.com)', ph: '链接文字', keys: 'link url lianjie' },
    { id: 'imageMd', name: '图片链接', demo: '![描述](网址)', kind: 'wrap', before: '![', after: '](https://example.com/image.png)', ph: '图片描述', keys: 'image img picture tupian' },
    { id: 'autolink', name: '自动链接', demo: '<https://…>', kind: 'wrap', before: '<', after: '>', ph: 'https://example.com', keys: 'autolink url zidong' },
    { id: 'table', name: '表格', demo: '| 列 | 列 |', kind: 'block', md: '| 列一 | 列二 | 列三 |\n| --- | --- | --- |\n| 内容 | 内容 | 内容 |', keys: 'table biaoge' },
    { id: 'codeblock', name: '代码块', demo: '``` 语言', kind: 'block', md: '```js\nconsole.log("hello");\n```', keys: 'codeblock fence daimakuai' },
    { id: 'mathInline', name: '行内公式', demo: '$E=mc^2$', kind: 'wrap', before: '$', after: '$', ph: 'E=mc^2', keys: 'math inline katex formula gongshi' },
    { id: 'mathBlock', name: '块级公式', demo: '$$ … $$', kind: 'block', md: '$$\nE = mc^2\n$$', keys: 'math block katex formula gongshi' },
    { id: 'footnote', name: '脚注', demo: '[^1]', kind: 'block', md: '正文内容[^1]\n\n[^1]: 脚注说明', keys: 'footnote jiaozhu' },
    { id: 'mermaid', name: '流程图', demo: '```mermaid', kind: 'block', md: '```mermaid\ngraph TD\n  A[开始] --> B[结束]\n```', keys: 'mermaid flowchart graph liuchengtu' },
    { id: 'deflist', name: '定义列表', demo: '术语 + : 定义', kind: 'block', md: '术语\n: 定义内容', keys: 'definition list dl dingyi' },
    { id: 'escape', name: '转义字符', demo: '\\*', kind: 'text', text: '\\', keys: 'escape backslash zhuanyi' }
  ];

  function isTouch() {
    return (root.matchMedia && root.matchMedia('(pointer: coarse)').matches) ||
      (root.navigator.maxTouchPoints || 0) > 0;
  }
  function canReadClipboardImages() {
    return !!(root.isSecureContext && root.navigator.clipboard &&
      typeof root.navigator.clipboard.read === 'function');
  }

  /* ---------------- flanking 修复（包裹类语法共用） ---------------- */

  const PUNCT_RE = /[\p{P}\p{S}]/u;
  const SPACE_RE = /\s/;
  // 标记是否为 emphasis 类（* ~ =）：只有这类受 CommonMark flanking 规则约束，
  // 行内代码 / 公式 / 链接标记不补空格（补了反而改变内容）。
  function isEmphasisMark(mark) { return /^[*~=]+$/.test(mark); }
  // 开标记成立：内侧首字符非空白，且（非标点 或 外侧是空白/标点/行首）。
  function canOpen(first, prev) {
    if (!first || SPACE_RE.test(first)) return false;
    if (!PUNCT_RE.test(first)) return true;
    return !prev || SPACE_RE.test(prev) || PUNCT_RE.test(prev);
  }
  // 闭标记成立：内侧尾字符非空白，且（非标点 或 外侧是空白/标点/行尾）。
  function canClose(last, next) {
    if (!last || SPACE_RE.test(last)) return false;
    if (!PUNCT_RE.test(last)) return true;
    return !next || SPACE_RE.test(next) || PUNCT_RE.test(next);
  }
  // 包裹一段核心文本：首尾空白移到标记外；flanking 不成立时标记外侧补空格。
  // prev / next 是选区外紧邻字符（空串表示行首 / 行尾）。
  function flankWrap(core, before, after, prev, next) {
    const lead = (core.match(/^\s+/) || [''])[0];
    const trail = (core.match(/\s+$/) || [''])[0];
    const body = core.slice(lead.length, core.length - trail.length);
    if (!body) return core;
    let b = before;
    let a = after;
    if (isEmphasisMark(before)) {
      if (!canOpen(body.charAt(0), lead ? ' ' : prev)) b = ' ' + before;
      if (!canClose(body.charAt(body.length - 1), trail ? ' ' : next)) a = after + ' ';
    }
    return lead + b + body + a + trail;
  }

  /* ---------------- 语法插入（普通输入框） ---------------- */

  // 包裹语法：有选区包住选区（flanking 修复 + 多段逐段包裹），
  // 无选区插「标记+占位+标记」并选中占位，首次键入即替换。
  function wrapPlain(el, before, after, placeholder) {
    const start = el.selectionStart == null ? el.value.length : el.selectionStart;
    const end = el.selectionEnd == null ? start : el.selectionEnd;
    const sel = el.value.slice(start, end);
    const prev = start > 0 ? el.value.charAt(start - 1) : '';
    const next = end < el.value.length ? el.value.charAt(end) : '';
    let out;
    let caretStart;
    let caretEnd;
    if (sel && sel.trim()) {
      const parts = sel.split(/\n{2,}/);
      out = parts.length > 1
        ? parts.map(function (p) { return flankWrap(p, before, after, '', ''); }).join('\n\n')
        : flankWrap(sel, before, after, prev, next);
      caretStart = start;
      caretEnd = start + out.length;
    } else {
      const ph = placeholder || '文字';
      out = before + ph + after;
      caretStart = start + before.length;
      caretEnd = caretStart + ph.length;
    }
    el.value = el.value.slice(0, start) + out + el.value.slice(end);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.focus();
    try { el.setSelectionRange(caretStart, caretEnd); } catch (err) { /* 类型不支持选区 */ }
  }

  // 纯字符串行变换：把一组行按前缀规则改写，返回新行数组。
  // 统一「剥掉行首已有块级标记（标题 / 列表 / 任务 / 引用）→ 套新前缀」，
  // 因此无序↔有序↔任务↔标题↔引用可互相转换；已是目标形态的行不重复加。
  // 有序列表保留用户手写序号；普通输入框与 Vditor 共用，保证两端一致。
  function transformLines(lines, prefix, opts) {
    opts = opts || {};
    const isHeading = /^#{1,6} $/.test(prefix);
    const isUl = prefix === '- ';
    const isQuote = prefix === '> ';
    function strip(line) {
      const indent = (line.match(/^\s*/) || [''])[0];
      let rest = line.slice(indent.length);
      rest = rest.replace(/^#{1,6}\s+/, '');
      rest = rest.replace(/^>\s?/, '');
      rest = rest.replace(/^(?:[-*+]|\d+[.)])\s+/, '');
      rest = rest.replace(/^\[[ xX]\]\s+/, '');
      return { indent: indent, rest: rest };
    }
    let ordinal = 0;
    return lines.map(function (line) {
      if (isHeading) {
        const s = strip(line);
        return s.indent + prefix + s.rest;
      }
      if (opts.task) {
        if (/^\s*[-*+]\s+\[[ xX]\]\s/.test(line)) return line;
        const s = strip(line);
        return s.indent + '- [ ] ' + s.rest;
      }
      if (opts.ordered) {
        const m = /^(\s*)(\d+[.)])\s+(?!\[[ xX]\])/.exec(line);
        if (m) { ordinal = parseInt(m[2], 10) || ordinal; return line; }
        const s = strip(line);
        ordinal += 1;
        return s.indent + ordinal + '. ' + s.rest;
      }
      if (isUl) {
        if (/^\s*[-*+]\s+(?!\[[ xX]\])/.test(line)) return line;
        const s = strip(line);
        return s.indent + '- ' + s.rest;
      }
      if (isQuote) {
        if (/^\s*>\s?/.test(line)) return line;
        const s = strip(line);
        return s.indent + '> ' + s.rest;
      }
      return prefix + line;
    });
  }

  // 行首前缀：选中的每一行（无选区则当前行）加前缀，写回并调整选区。
  function linePlain(el, prefix, opts) {
    const start = el.selectionStart == null ? el.value.length : el.selectionStart;
    const end = el.selectionEnd == null ? start : el.selectionEnd;
    const lineStart = el.value.lastIndexOf('\n', start - 1) + 1;
    let lineEnd = el.value.indexOf('\n', end);
    if (lineEnd < 0) lineEnd = el.value.length;
    const lines = el.value.slice(lineStart, lineEnd).split('\n');
    const outLines = transformLines(lines, prefix, opts);
    const out = outLines.join('\n');
    const firstAdded = outLines[0].length - lines[0].length;
    let added = 0;
    for (let i = 0; i < lines.length; i += 1) added += outLines[i].length - lines[i].length;
    el.value = el.value.slice(0, lineStart) + out + el.value.slice(lineEnd);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.focus();
    const caretStart = start + firstAdded;
    const caretEnd = start === end ? caretStart : end + added;
    try { el.setSelectionRange(caretStart, caretEnd); } catch (err) { /* 忽略 */ }
  }
  // 块级模板：光标处插入，前后补空行保证独立成块（不吞并相邻段落）。
  function blockPlain(el, md) {
    const start = el.selectionStart == null ? el.value.length : el.selectionStart;
    const end = el.selectionEnd == null ? start : el.selectionEnd;
    const before = el.value.slice(0, start);
    const after = el.value.slice(end);
    const pre = !before || /\n\n$/.test(before) ? '' : (/\n$/.test(before) ? '\n' : '\n\n');
    const post = !after || /^\n\n/.test(after) ? '' : (/^\n/.test(after) ? '\n' : '\n\n');
    el.value = before + pre + md + post + after;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.focus();
    const caret = (before + pre + md).length;
    try { el.setSelectionRange(caret, caret); } catch (err) { /* 忽略 */ }
  }

  // 原地插入文本（转义反斜杠等）：替换选区，光标落在插入内容之后。
  function textPlain(el, text) {
    const start = el.selectionStart == null ? el.value.length : el.selectionStart;
    const end = el.selectionEnd == null ? start : el.selectionEnd;
    el.value = el.value.slice(0, start) + text + el.value.slice(end);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.focus();
    const caret = start + text.length;
    try { el.setSelectionRange(caret, caret); } catch (err) { /* 忽略 */ }
  }

  function applySyntaxPlain(el, item) {
    if (item.kind === 'wrap') wrapPlain(el, item.before, item.after, item.ph);
    else if (item.kind === 'line') linePlain(el, item.prefix, item);
    else if (item.kind === 'block') blockPlain(el, item.md);
    else textPlain(el, item.text);
  }

  /* ---------------- 按钮 / 菜单 DOM ---------------- */

  const BTN_ICON =
    '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">' +
    '<path d="M14.5 4.5 19 9l-8.5 8.5H6v-4.5z"/>' +
    '<path d="M12.5 6.5 17 11"/></svg>';

  function makeBtn() {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'md-quick-btn';
    btn.title = '快捷插入：图片 / Markdown 语法';
    btn.setAttribute('aria-label', '快捷插入选项');
    btn.setAttribute('aria-haspopup', 'menu');
    btn.setAttribute('aria-expanded', 'false');
    btn.innerHTML = BTN_ICON;
    // 按下按钮不抢焦点：输入框的光标与选区原地保留，插入位置不漂移。
    btn.addEventListener('mousedown', function (e) { e.preventDefault(); });
    return btn;
  }

  function makeMenu() {
    const menu = document.createElement('div');
    menu.className = 'md-quick-menu';
    menu.hidden = true;
    menu.setAttribute('role', 'menu');
    menu.innerHTML =
      '<button type="button" role="menuitem" data-act="image">插入图片</button>' +
      '<button type="button" role="menuitem" data-act="syntax" aria-haspopup="true">语法<span class="md-quick-more" aria-hidden="true">›</span></button>';
    // 按下按钮/菜单不抢焦点：输入框的光标与选区原地保留，插入位置不漂移。
    menu.addEventListener('mousedown', function (e) { e.preventDefault(); });
    return menu;
  }

  function escAttr(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  // 语法二级选项卡：搜索框 + 全量语法列表。懒创建：首次展开才构建 DOM，
  // 页面初始化只挂主菜单两项，不给每个输入框预建几十个按钮。
  // onPick(item) 由宿主接线；vditorWrap 非空时负责选区快照与恢复
  // （搜索框聚焦会夺走富文本选区，点击语法项前必须还原光标）。
  const SYNTAX_BY_ID = {};
  SYNTAX.forEach(function (item) { SYNTAX_BY_ID[item.id] = item; });
  function makeSyntaxPanel(wrap, menu, onPick, vditorWrap) {
    let panel = null;
    let search = null;
    let empty = null;
    let buttons = [];
    let savedRange = null;
    function ensure() {
      if (panel) return;
      panel = document.createElement('div');
      panel.className = 'md-quick-menu md-quick-syntax';
      panel.hidden = true;
      panel.setAttribute('role', 'menu');
      panel.setAttribute('aria-label', 'Markdown 语法');
      panel.innerHTML =
        '<input type="search" class="md-quick-search" placeholder="搜索语法…" aria-label="搜索语法" data-quick-skip="1">' +
        '<div class="md-quick-syntax-list" role="group">' +
        SYNTAX.map(function (item) {
          return '<button type="button" role="menuitem" data-syntax="' + item.id + '" title="' +
            escAttr(item.name + '：' + item.demo) + '">' +
            '<span class="md-quick-syntax-name">' + escAttr(item.name) + '</span>' +
            '<code class="md-quick-syntax-demo">' + escAttr(item.demo) + '</code></button>';
        }).join('') +
        '<p class="md-quick-syntax-empty" hidden>没有匹配的语法</p></div>';
      wrap.appendChild(panel);
      // 普通输入框的面板锚点由 place() 写在主菜单行内样式上：复制过来，
      // 保证懒创建的面板与主菜单同位（后续 resize 由 place 统一刷新）。
      if (menu) {
        panel.style.left = menu.style.left;
        panel.style.right = menu.style.right;
        panel.style.top = menu.style.top;
        panel.style.bottom = menu.style.bottom;
      }
      search = panel.querySelector('.md-quick-search');
      empty = panel.querySelector('.md-quick-syntax-empty');
      buttons = Array.prototype.slice.call(panel.querySelectorAll('[data-syntax]'));
      // 搜索框要能聚焦输入：豁免菜单统一的 mousedown preventDefault。
      panel.addEventListener('mousedown', function (e) {
        if (e.target !== search) e.preventDefault();
      });
      search.addEventListener('input', function () {
        const q = search.value.trim().toLowerCase();
        let shown = 0;
        buttons.forEach(function (btn) {
          const item = SYNTAX_BY_ID[btn.dataset.syntax];
          const hit = !q || (item.name + ' ' + item.demo + ' ' + item.keys).toLowerCase().indexOf(q) >= 0;
          btn.hidden = !hit;
          if (hit) shown += 1;
        });
        empty.hidden = shown > 0;
      });
      panel.addEventListener('click', function (event) {
        const btn = event.target.closest ? event.target.closest('[data-syntax]') : null;
        if (!btn) return;
        const item = SYNTAX_BY_ID[btn.dataset.syntax];
        if (!item) return;
        if (vditorWrap) {
          // 还原富文本光标：先聚焦编辑区，再放回打开面板时快照的选区。
          const ed = vditorWrap.querySelector('.vditor-ir pre.vditor-reset, .vditor-wysiwyg pre.vditor-reset');
          if (ed) ed.focus();
          if (savedRange) {
            try {
              const sel = root.getSelection();
              sel.removeAllRanges();
              sel.addRange(savedRange);
            } catch (err) { savedRange = null; /* DOM 已重建：宿主按无选区兜底 */ }
          }
        }
        onPick(item);
      });
    }
    return {
      open: function () {
        ensure();
        savedRange = null;
        if (vditorWrap) {
          const sel = root.getSelection();
          if (sel && sel.rangeCount && vditorWrap.contains(sel.getRangeAt(0).commonAncestorContainer)) {
            savedRange = sel.getRangeAt(0).cloneRange();
          }
        }
        search.value = '';
        buttons.forEach(function (btn) { btn.hidden = false; });
        empty.hidden = true;
        panel.hidden = false;
        // 视口越界保护：面板锚在输入框右下角上方，窄屏 / 贴边输入框可能
        // 超出左缘或顶缘，按实际矩形平移回视口内（只动 transform，不改锚点）。
        panel.style.transform = '';
        const rect = panel.getBoundingClientRect();
        const dx = rect.left < 8 ? 8 - rect.left : (rect.right > root.innerWidth - 8 ? root.innerWidth - 8 - rect.right : 0);
        const dy = rect.top < 8 ? 8 - rect.top : 0;
        if (dx || dy) panel.style.transform = 'translate(' + dx + 'px,' + dy + 'px)';
        // 桌面直接聚焦搜索框可立即键入过滤；触屏不自动聚焦（避免弹起键盘遮挡）。
        if (!isTouch()) search.focus();
      },
      close: function () { if (panel) panel.hidden = true; },
      isOpen: function () { return !!panel && !panel.hidden; },
      contains: function (node) { return !!panel && panel.contains(node); }
    };
  }

  // 图片二级面板：桌面直接弹系统文件选择；触屏三选一（相册 / 拍照 / 剪贴板）。
  function makeImagePicker(wrap, onFiles, notice) {
    const picker = document.createElement('input');
    picker.type = 'file';
    picker.accept = 'image/*';
    picker.multiple = true;
    picker.hidden = true;
    picker.dataset.quickSkip = '1';
    let camera = null;
    let sub = null;
    if (isTouch()) {
      camera = document.createElement('input');
      camera.type = 'file';
      camera.accept = 'image/*';
      camera.setAttribute('capture', 'environment');
      camera.hidden = true;
      camera.dataset.quickSkip = '1';
      sub = document.createElement('div');
      sub.className = 'md-quick-menu md-quick-img-sub';
      sub.hidden = true;
      sub.innerHTML =
        '<button type="button" data-src="album">从相册选择</button>' +
        '<button type="button" data-src="camera">拍照</button>' +
        (canReadClipboardImages() ?
          '<button type="button" data-src="clipboard">读取剪贴板图片</button>' : '');
    }
    wrap.appendChild(picker);
    if (camera) wrap.appendChild(camera);
    if (sub) wrap.appendChild(sub);
    function onPicked(input) {
      const files = Array.prototype.filter.call(input.files || [], function (f) {
        return f && f.type.indexOf('image/') === 0;
      });
      input.value = '';
      if (files.length) onFiles(files);
    }
    picker.addEventListener('change', function () { onPicked(picker); });
    if (camera) camera.addEventListener('change', function () { onPicked(camera); });
    async function readClipboard() {
      try {
        const items = await root.navigator.clipboard.read();
        const blobs = [];
        for (let i = 0; i < items.length; i += 1) {
          const type = items[i].types.find(function (t) { return t.indexOf('image/') === 0; });
          if (type) blobs.push(await items[i].getType(type));
        }
        if (!blobs.length) {
          notice('剪贴板里没有图片：先在相册或聊天里长按图片选「复制」，再点这里读取', false);
          return;
        }
        onFiles(blobs);
      } catch (err) {
        notice('读取剪贴板失败：请允许粘贴权限，或改用「从相册选择」', true);
      }
    }
    if (sub) {
      sub.addEventListener('click', function (event) {
        const src = event.target && event.target.dataset ? event.target.dataset.src : '';
        if (!src) return;
        sub.hidden = true;
        if (src === 'album') picker.click();
        else if (src === 'camera') camera.click();
        else if (src === 'clipboard') readClipboard();
      });
    }
    return {
      hasSub: function () { return !!sub; },
      isOpen: function () { return !!sub && !sub.hidden; },
      open: function () {
        if (sub) sub.hidden = false;
        else picker.click();
      },
      closeSub: function () { if (sub) sub.hidden = true; },
      contains: function (node) {
        return !!(sub && sub.contains(node)) || picker === node || camera === node;
      }
    };
  }

  // 开合与外部点击关闭；返回 close / openImage / openSyntax 供 actions 收起面板。
  // LIVE_MENUS 登记全部实例：安卓返回手势（MdQuick.dismiss）收最上层开着的菜单。
  const LIVE_MENUS = [];
  function bindMenu(btn, menu, img, syn) {
    function close() {
      menu.hidden = true;
      btn.setAttribute('aria-expanded', 'false');
      img.closeSub();
      syn.close();
      document.removeEventListener('pointerdown', onDocDownGuarded, true);
      document.removeEventListener('keydown', onEsc, true);
    }
    function onDocDown(event) {
      if (!menu.contains(event.target) && event.target !== btn && !btn.contains(event.target) &&
          !img.contains(event.target) && !syn.contains(event.target)) close();
    }
    const onDocDownGuarded = LifeOutside.guard(onDocDown);
    // Esc 只收菜单，不穿透去关宿主弹窗（与返回手势同层级）。
    // 宿主弹窗销毁后菜单已脱离文档：解绑并放行，不吞这次 Esc。
    function onEsc(event) {
      if (event.key !== 'Escape') return;
      if (!menu.isConnected) { close(); return; }
      event.stopPropagation();
      close();
    }
    function armOutside() {
      // 触屏合成点击先派发 pointerdown 再 click：立即挂外部关闭监听会把
      // 本次点击当成「点了外面」，菜单开了即关。下一拍再挂监听。
      setTimeout(function () {
        if (!menu.hidden || syn.isOpen() || img.isOpen()) {
          document.addEventListener('pointerdown', onDocDownGuarded, true);
          document.addEventListener('keydown', onEsc, true);
        }
      }, 0);
    }
    btn.addEventListener('click', function () {
      if (!menu.hidden || syn.isOpen()) { close(); return; }
      menu.hidden = false;
      btn.setAttribute('aria-expanded', 'true');
      armOutside();
    });
    // 图片项：触屏展开二级面板（主菜单收起），桌面直接弹系统文件选择。
    function openImage() {
      if (img.hasSub()) {
        menu.hidden = true;
        btn.setAttribute('aria-expanded', 'false');
        img.open();
        armOutside();
      } else {
        close();
        img.open();
      }
    }
    // 语法项：主菜单收起，二级选项卡展开（全端一致）。
    function openSyntax() {
      menu.hidden = true;
      // 二级选项卡仍属本按钮的弹出层：aria-expanded 保持 true。
      btn.setAttribute('aria-expanded', 'true');
      syn.open();
      armOutside();
    }
    const ctl = {
      close: close, openImage: openImage, openSyntax: openSyntax,
      isOpen: function () { return !menu.hidden || syn.isOpen() || img.isOpen(); },
      isConnected: function () { return menu.isConnected; }
    };
    LIVE_MENUS.push(ctl);
    return ctl;
  }

  // 安卓返回手势：收最上层开着的快捷菜单；没有开着的返回 false，壳继续退外层。
  function dismiss() {
    for (let i = LIVE_MENUS.length - 1; i >= 0; i -= 1) {
      const ctl = LIVE_MENUS[i];
      if (!ctl.isConnected()) { LIVE_MENUS.splice(i, 1); continue; }
      if (ctl.isOpen()) { ctl.close(); return true; }
    }
    return false;
  }

  function menuAction(menu, ctl) {
    menu.addEventListener('click', function (event) {
      const target = event.target;
      if (!target || !target.closest) return;
      const btn = target.closest('[data-act]');
      if (!btn) return;
      if (btn.dataset.act === 'image') ctl.openImage();
      else if (btn.dataset.act === 'syntax') ctl.openSyntax();
    });
  }

  /* ---------------- 普通 textarea / input ---------------- */

  function attachPlain(el) {
    if (el.dataset.quickAttached || el.dataset.quickSkip) return;
    el.dataset.quickAttached = '1';
    const parent = el.parentElement;
    if (!parent) return;
    if (getComputedStyle(parent).position === 'static') parent.classList.add('md-quick-relative');
    const btn = makeBtn();
    const menu = makeMenu();
    parent.appendChild(btn);
    parent.appendChild(menu);
    const img = makeImagePicker(parent, function (files) {
      // 宿主可给纯文本框挂图片入库钩子（花笺编辑器）：与粘贴同链路。
      if (typeof el.__quickImageHook === 'function') {
        Promise.resolve(el.__quickImageHook(files)).catch(function () {
          notice('插入图片失败，请重试', true);
        });
        return;
      }
      // 普通输入框没有图片入库链路（那是富文本记录框专属）：给出可操作提示。
      notice('这个输入框是纯文本，不支持图片；请在日 / 月 / 年记录、计划内容等记录框里插入图片', false);
    }, notice);
    const syn = makeSyntaxPanel(parent, menu, function (item) {
      syn.close();
      applySyntaxPlain(el, item);
    }, null);
    const ctl = bindMenu(btn, menu, img, syn);
    menuAction(menu, ctl);

    function cleanup() {
      root.removeEventListener('resize', place);
      if (el.__quickRO) { el.__quickRO.disconnect(); el.__quickRO = null; }
      el.__quickCleanup = null;
    }
    function place() {
      if (!el.isConnected) { cleanup(); return; }
      const pr = parent.getBoundingClientRect();
      const er = el.getBoundingClientRect();
      if (!er.width && !er.height) { btn.hidden = true; ctl.close(); return; }
      btn.hidden = false;
      btn.style.right = 'auto';
      // 按钮贴输入框右下角内侧（26px 圆钮 + 4px 边距）。
      btn.style.left = (er.right - pr.left - 30) + 'px';
      btn.style.top = (er.bottom - pr.top - 30) + 'px';
      menu.style.left = 'auto';
      menu.style.right = Math.max(4, pr.right - er.right + 4) + 'px';
      menu.style.top = 'auto';
      menu.style.bottom = (pr.bottom - er.bottom + 34) + 'px';
      const panel = parent.querySelector('.md-quick-syntax');
      if (panel) {
        panel.style.left = 'auto';
        panel.style.right = menu.style.right;
        panel.style.top = 'auto';
        panel.style.bottom = menu.style.bottom;
      }
    }
    place();
    root.addEventListener('resize', place);
    if (typeof ResizeObserver === 'function') {
      const ro = new ResizeObserver(place);
      ro.observe(el);
      ro.observe(parent);
      el.__quickRO = ro;
    }
    // 元素移除后不一定再有 resize / RO 回调：登记清理钩子，
    // 由 start() 的 MutationObserver 在移除时主动解绑，防监听泄漏。
    el.__quickCleanup = cleanup;
  }

  function notice(text, bad) {
    if (root.LifeQuickNotice) { root.LifeQuickNotice(text, bad); return; }
    const tip = document.createElement('div');
    tip.className = 'md-quick-toast' + (bad ? ' is-bad' : '');
    tip.textContent = text;
    document.body.appendChild(tip);
    setTimeout(function () { tip.remove(); }, 2600);
  }

  /* ---------------- Vditor 富文本（app.js 接线） ---------------- */

  // hooks: {
  //   wrap(before, after, ph)  包裹语法（flanking 修复在宿主侧）
  //   line(prefix, opts)       行首前缀（列表 / 标题 / 引用 / 任务）
  //   block(md)                块级模板（表格 / 代码块 / 公式……）
  //   text(str)                原地插入文本（转义）
  //   image(files)             图片文件入库 + 插入（与粘贴同链路），返回 Promise
  //   notice(text, bad)        顶部提示
  // }
  function attachVditor(wrap, hooks) {
    if (!wrap || wrap.dataset.quickAttached) return null;
    wrap.dataset.quickAttached = '1';
    if (getComputedStyle(wrap).position === 'static') wrap.classList.add('md-quick-relative');
    const btn = makeBtn();
    const menu = makeMenu();
    wrap.appendChild(btn);
    wrap.appendChild(menu);
    const img = makeImagePicker(wrap, function (files) {
      Promise.resolve(hooks.image(files)).catch(function () {
        hooks.notice('插入图片失败，请重试', true);
      });
    }, hooks.notice);
    const syn = makeSyntaxPanel(wrap, menu, function (item) {
      syn.close();
      if (item.kind === 'wrap') hooks.wrap(item.before, item.after, item.ph);
      else if (item.kind === 'line') hooks.line(item.prefix, item);
      else if (item.kind === 'block') hooks.block(item.md);
      else hooks.text(item.text);
    }, wrap);
    const ctl = bindMenu(btn, menu, img, syn);
    menuAction(menu, ctl);
    return { close: ctl.close };
  }

  /* ---------------- 自动发现多行文本框 ---------------- */

  // 只挂多行正文框（textarea）：单行输入框（搜索框、记账物品名、菜名、
  // Key / 仓库等短字段）不渲染 Markdown，插入语法没有意义，还遮挡输入
  // 内容，一律不挂。Vditor 富文本记录框走 attachVditor，不受影响。
  function eligible(node) {
    if (!node || node.nodeType !== 1 || node.dataset.quickSkip) return false;
    return node.tagName === 'TEXTAREA';
  }
  function scan(rootNode) {
    if (!rootNode || rootNode.nodeType !== 1) return;
    if (eligible(rootNode)) attachPlain(rootNode);
    const list = rootNode.querySelectorAll ? rootNode.querySelectorAll('textarea') : [];
    for (let i = 0; i < list.length; i += 1) if (eligible(list[i])) attachPlain(list[i]);
  }
  // 移除节点（或其子树内的 textarea）带清理钩子且确已脱离文档时解绑。
  function cleanupRemoved(node) {
    if (!node || node.nodeType !== 1) return;
    if (node.__quickCleanup && !node.isConnected) node.__quickCleanup();
    const list = node.querySelectorAll ? node.querySelectorAll('textarea') : [];
    for (let i = 0; i < list.length; i += 1) {
      if (list[i].__quickCleanup && !list[i].isConnected) list[i].__quickCleanup();
    }
  }
  function start() {
    scan(document.body);
    const mo = new MutationObserver(function (records) {
      for (let i = 0; i < records.length; i += 1) {
        const added = records[i].addedNodes;
        for (let j = 0; j < added.length; j += 1) scan(added[j]);
        // 移除的输入框：主动解绑 resize / RO，不依赖下一次 resize 回调。
        const removed = records[i].removedNodes;
        for (let j = 0; j < removed.length; j += 1) cleanupRemoved(removed[j]);
      }
    });
    mo.observe(document.body, { childList: true, subtree: true });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();

  root.MdQuick = { attachPlain: attachPlain, attachVditor: attachVditor, dismiss: dismiss, SYNTAX: SYNTAX, flankWrap: flankWrap, transformLines: transformLines };
})(typeof window !== 'undefined' ? window : null);