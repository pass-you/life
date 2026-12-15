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
 * - 表格编辑（对齐 MarkText）：「表格」语法项弹出 6×8 棋盘格选尺寸插入
 *   （底部行列数输入支持精确 / 大表格，触屏点格即插）；光标落在表格里时
 *   输入框右下角出现「表格」按钮，展开行 / 列增删六动作；表格内 Tab /
 *   Shift+Tab 跳格，末格 Tab 自动加行。纯文本框与 Vditor 共用同一套
 *   表格解析 / 操作纯函数，两端行为一致。
 * - 快捷键（对齐 MarkText，网页端避开浏览器保留键）：Ctrl/Cmd+B 加粗、
 *   I 斜体、D 删除线、E 行内代码；Ctrl+Shift+H 高亮、K 代码块、Q 引用；
 *   Ctrl+Alt+1..6 标题、0 正文、T 表格棋盘格。纯文本框另支持回车续列表
 *   （有序递增 / 任务 / 引用，空项回车退出）。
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
    { id: 'p', name: '正文', demo: '去掉块级前缀', kind: 'line', prefix: '', paragraph: true, keys: 'p paragraph text zhengwen clear' },
    // 模板用 ***：单独一行 --- 会被 Lute 当成 YAML front-matter 开标记；
    // *** 解析成 <hr>，导出时 Lute 规范化回 ---，语义一致。
    { id: 'hr', name: '分割线', demo: '---', kind: 'block', md: '***', keys: 'hr divider rule fengexian' },
    { id: 'link', name: '链接', demo: '[标题](网址)', kind: 'wrap', before: '[', after: '](https://example.com)', ph: '链接文字', keys: 'link url lianjie' },
    { id: 'imageMd', name: '图片链接', demo: '![描述](网址)', kind: 'wrap', before: '![', after: '](https://example.com/image.png)', ph: '图片描述', keys: 'image img picture tupian' },
    { id: 'autolink', name: '自动链接', demo: '<https://…>', kind: 'wrap', before: '<', after: '>', ph: 'https://example.com', keys: 'autolink url zidong' },
    { id: 'table', name: '表格', demo: '棋盘格选尺寸', kind: 'picker', keys: 'table biaoge checkerboard' },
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
      if (opts.paragraph) {
        const s = strip(line);
        return s.indent + s.rest;
      }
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

  /* ---------------- 表格模型（纯文本框与 Vditor 共用） ----------------
   * 解析 / 序列化 / 行列操作都是纯函数：plain 端直接改 textarea 文本，
   * Vditor 端由宿主把 table 块反推成 md 后走同一套函数，保证两端一致。 */

  // 位置 i 的字符是否被反斜杠转义（前面连续反斜杠个数为奇数）。
  function escapedAt(s, i) {
    let n = 0;
    for (let j = i - 1; j >= 0 && s.charAt(j) === '\\'; j -= 1) n += 1;
    return n % 2 === 1;
  }
  // 拆一行表格为单元格：去掉首尾未转义管道，\| 保留在内容里。
  function splitTableRow(line) {
    let s = line.trim();
    if (s.charAt(0) === '|') s = s.slice(1);
    if (s.charAt(s.length - 1) === '|' && !escapedAt(s, s.length - 1)) s = s.slice(0, -1);
    const cells = [];
    let cur = '';
    for (let i = 0; i < s.length; i += 1) {
      const ch = s.charAt(i);
      if (ch === '\\' && s.charAt(i + 1) === '|') { cur += '\\|'; i += 1; continue; }
      if (ch === '|') { cells.push(cur.trim()); cur = ''; continue; }
      cur += ch;
    }
    cells.push(cur.trim());
    return cells;
  }
  // 解析表格块（行数组）：第二行必须是分隔行且列数与表头一致，否则 null。
  function parseTable(lines) {
    if (!lines || lines.length < 2) return null;
    const delim = splitTableRow(lines[1]);
    if (!delim.length || !delim.every(function (c) { return /^:?-+:?$/.test(c); })) return null;
    const header = splitTableRow(lines[0]);
    if (header.length !== delim.length) return null;
    const align = delim.map(function (c) {
      const l = c.charAt(0) === ':';
      const r = c.charAt(c.length - 1) === ':';
      return l && r ? 'center' : (r ? 'right' : (l ? 'left' : null));
    });
    const rows = lines.slice(2).map(function (line) {
      const cells = splitTableRow(line);
      while (cells.length < header.length) cells.push('');
      cells.length = header.length;
      return cells;
    });
    return { header: header, align: align, rows: rows };
  }
  // 显示宽度（CJK 等全角字符按 2 列），用于对齐管道符。
  function textWidth(s) {
    let w = 0;
    for (const ch of s) {
      const c = ch.codePointAt(0);
      w += (c >= 0x1100 && (c <= 0x115f || (c >= 0x2e80 && c <= 0xa4cf) ||
        (c >= 0xac00 && c <= 0xd7a3) || (c >= 0xf900 && c <= 0xfaff) ||
        (c >= 0xfe30 && c <= 0xfe4f) || (c >= 0xff00 && c <= 0xff60) ||
        (c >= 0xffe0 && c <= 0xffe6) || c >= 0x20000)) ? 2 : 1;
    }
    return w;
  }
  function padCell(s, w) { return s + ' '.repeat(Math.max(0, w - textWidth(s))); }
  // 序列化：按列宽对齐（MarkText 同款整洁输出），保留对齐标记。
  function serializeTable(t) {
    const cols = t.header.length;
    const widths = [];
    for (let i = 0; i < cols; i += 1) {
      let w = Math.max(3, textWidth(t.header[i]));
      t.rows.forEach(function (r) { w = Math.max(w, textWidth(r[i])); });
      widths.push(w);
    }
    function row(cells) {
      return '| ' + cells.map(function (c, i) { return padCell(c, widths[i]); }).join(' | ') + ' |';
    }
    const delim = widths.map(function (w, i) {
      const a = t.align[i];
      if (a === 'center') return ':' + '-'.repeat(w - 2) + ':';
      if (a === 'right') return '-'.repeat(w - 1) + ':';
      if (a === 'left') return ':' + '-'.repeat(w - 1);
      return '-'.repeat(w);
    });
    return [row(t.header), '| ' + delim.join(' | ') + ' |']
      .concat(t.rows.map(row)).join('\n');
  }
  // 新建表格：rows 含表头行（棋盘格选「3 行」= 表头 + 2 空行）。
  function buildTable(rows, cols) {
    const header = [];
    for (let i = 0; i < cols; i += 1) header.push('列' + (i + 1));
    const body = [];
    for (let r = 1; r < rows; r += 1) {
      body.push(new Array(cols).fill(''));
    }
    return serializeTable({ header: header, align: new Array(cols).fill(null), rows: body });
  }
  // 行列操作：row 为数据行下标（-1 = 表头 / 分隔行），返回 { table, row, col }
  // 新光标位置；不合法操作（删表头 / 删最后一列）返回 null。
  function tableOp(t, op, row, col) {
    const cols = t.header.length;
    const rows = t.rows.map(function (r) { return r.slice(); });
    const header = t.header.slice();
    const align = t.align.slice();
    let nr = row;
    let nc = col;
    if (op === 'insertRowAbove' || op === 'insertRowBelow') {
      const idx = row < 0 ? 0 : (op === 'insertRowBelow' ? row + 1 : row);
      rows.splice(idx, 0, new Array(cols).fill(''));
      nr = idx;
    } else if (op === 'removeRow') {
      if (row < 0 || !rows.length) return null;
      rows.splice(row, 1);
      nr = rows.length ? Math.min(row, rows.length - 1) : -1;
    } else if (op === 'insertColLeft' || op === 'insertColRight') {
      const idx = op === 'insertColRight' ? col + 1 : col;
      header.splice(idx, 0, '列' + (header.length + 1));
      align.splice(idx, 0, null);
      rows.forEach(function (r) { r.splice(idx, 0, ''); });
      nc = idx;
    } else if (op === 'removeCol') {
      if (cols <= 1) return null;
      header.splice(col, 1);
      align.splice(col, 1);
      rows.forEach(function (r) { r.splice(col, 1); });
      nc = Math.min(col, header.length - 1);
    } else {
      return null;
    }
    return { table: { header: header, align: align, rows: rows }, row: nr, col: nc };
  }
  // 一行里第 col 格内容的字符区间 [a, b)（trim 掉管道两侧空白）。
  function cellRange(line, col) {
    const pipes = [];
    for (let i = 0; i < line.length; i += 1) {
      if (line.charAt(i) === '|' && !escapedAt(line, i)) pipes.push(i);
    }
    const lead = /^\s*\|/.test(line);
    let a;
    let b;
    if (lead) {
      a = (pipes[col] == null ? 0 : pipes[col]) + 1;
      b = pipes[col + 1] == null ? line.length : pipes[col + 1];
    } else {
      a = col === 0 ? 0 : (pipes[col - 1] == null ? line.length : pipes[col - 1] + 1);
      b = pipes[col] == null ? line.length : pipes[col];
    }
    while (a < b && /\s/.test(line.charAt(a))) a += 1;
    while (b > a && /\s/.test(line.charAt(b - 1))) b -= 1;
    return [a, b];
  }
  // 在全文中定位光标所在表格块：从光标行向上下扩展连续表格行。
  // 返回 { start, end, lines, table, row, col, rows, cols }；不在表格里 null。
  // row：-1 表头 / -2 分隔行 / >=0 数据行。只扫光标附近，MB 级文本不整串 split。
  function findTableAt(text, pos) {
    if (pos == null || text.indexOf('|') < 0) return null;
    const isRow = function (s) { return /^\s*\|/.test(s) || /\|\s*$/.test(s); };
    let first = text.lastIndexOf('\n', pos - 1) + 1;
    let last = text.indexOf('\n', pos);
    if (last < 0) last = text.length;
    if (!isRow(text.slice(first, last))) return null;
    let start = first;
    let end = last;
    let guard = 0;
    while (start > 0 && guard < 5000) {
      const ps = text.lastIndexOf('\n', start - 2) + 1;
      const line = text.slice(ps, start - 1);
      if (!isRow(line)) break;
      start = ps;
      guard += 1;
    }
    guard = 0;
    while (end < text.length && guard < 5000) {
      const ne = text.indexOf('\n', end + 1);
      const lineEnd = ne < 0 ? text.length : ne;
      const line = text.slice(end + 1, lineEnd);
      if (!isRow(line)) break;
      end = lineEnd;
      guard += 1;
    }
    const lines = text.slice(start, end).split('\n');
    const table = parseTable(lines);
    if (!table) return null;
    const lineIdx = text.slice(start, first).split('\n').length - 1;
    const row = lineIdx === 0 ? -1 : (lineIdx === 1 ? -2 : lineIdx - 2);
    const line = text.slice(first, last);
    let col = 0;
    const offset = pos - first;
    for (let i = 0; i < offset && i < line.length; i += 1) {
      if (line.charAt(i) === '|' && !escapedAt(line, i)) col += 1;
    }
    if (/^\s*\|/.test(line)) col = Math.max(0, col - 1);
    col = Math.min(col, table.header.length - 1);
    return {
      start: start, end: end, lines: lines, table: table,
      row: row, col: col, rows: table.rows.length, cols: table.header.length
    };
  }

  /* ---------------- 表格操作（普通输入框） ---------------- */

  // 表格块插入：前后补空行独立成块；光标落在表头第一格并全选，键入即写表头。
  function insertTablePlain(el, rows, cols) {
    const md = buildTable(rows, cols);
    const start = el.selectionStart == null ? el.value.length : el.selectionStart;
    const end = el.selectionEnd == null ? start : el.selectionEnd;
    const before = el.value.slice(0, start);
    const after = el.value.slice(end);
    const pre = !before || /\n\n$/.test(before) ? '' : (/\n$/.test(before) ? '\n' : '\n\n');
    const post = !after || /^\n\n/.test(after) ? '' : (/^\n/.test(after) ? '\n' : '\n\n');
    const head = (before + pre).length;
    el.value = before + pre + md + post + after;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.focus();
    const firstLine = md.split('\n')[0];
    const r = cellRange(firstLine, 0);
    try { el.setSelectionRange(head + r[0], head + r[1]); } catch (err) { /* 忽略 */ }
  }
  // 行列增删：光标所在表格解析 → tableOp → 序列化回写，光标落新位置格内。
  // 返回 { rows, cols } 供宿主提示；不在表格 / 操作不合法返回 null。
  function tableOpPlain(el, op) {
    const info = findTableAt(el.value, el.selectionStart);
    if (!info) return null;
    const res = tableOp(info.table, op, info.row, info.col);
    if (!res) return null;
    const md = serializeTable(res.table);
    el.value = el.value.slice(0, info.start) + md + el.value.slice(info.end);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.focus();
    const lines = md.split('\n');
    const li = res.row < 0 ? 0 : res.row + 2;
    let caret = 0;
    for (let i = 0; i < li; i += 1) caret += lines[i].length + 1;
    const r = cellRange(lines[li], res.col);
    try { el.setSelectionRange(info.start + caret + r[0], info.start + caret + r[1]); } catch (err) { /* 忽略 */ }
    return { rows: res.table.rows.length + 1, cols: res.table.header.length };
  }
  // 表格内 Tab / Shift+Tab：跳下一格 / 上一格（含表头），末格 Tab 追加空行。
  function tableTabPlain(el, back) {
    const info = findTableAt(el.value, el.selectionStart);
    if (!info) return false;
    const cols = info.cols;
    const total = (info.rows + 1) * cols;
    const cur = (info.row < 0 ? 0 : info.row + 1) * cols + info.col;
    let next = back ? cur - 1 : cur + 1;
    if (!back && next >= total) {
      const res = tableOp(info.table, 'insertRowBelow', info.rows - 1, 0);
      const md = serializeTable(res.table);
      el.value = el.value.slice(0, info.start) + md + el.value.slice(info.end);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      next = total;
      const lines = md.split('\n');
      let caret = 0;
      for (let i = 0; i < lines.length - 1; i += 1) caret += lines[i].length + 1;
      const r = cellRange(lines[lines.length - 1], 0);
      el.focus();
      try { el.setSelectionRange(info.start + caret + r[0], info.start + caret + r[1]); } catch (err) { /* 忽略 */ }
      return true;
    }
    if (next < 0) next = total - 1;
    const ri = Math.floor(next / cols);
    const ci = next % cols;
    // 可视行号（表头 0 / 数据行 r+1）→ md 行号（分隔行占第 1 行）。
    const li = ri === 0 ? 0 : ri + 1;
    let caret = info.start;
    for (let i = 0; i < li; i += 1) caret += info.lines[i].length + 1;
    const r = cellRange(info.lines[li], ci);
    el.focus();
    try { el.setSelectionRange(caret + r[0], caret + r[1]); } catch (err) { /* 忽略 */ }
    return true;
  }

  /* ---------------- 回车续列表（普通输入框，MarkText 同款） ---------------- */

  // 光标在列表 / 任务 / 引用行内按回车：自动生成下一项前缀（有序递增、
  // 任务空勾选、引用续行）；空项回车 = 退出列表（剥掉当前行标记）。
  // 表格行 / 代码围栏内不处理；Shift+Enter 交原生换行。
  function continueListPlain(el, event) {
    if (event.key !== 'Enter' || event.isComposing || event.shiftKey ||
        event.ctrlKey || event.metaKey || event.altKey) return;
    const pos = el.selectionStart;
    if (pos == null || pos !== el.selectionEnd) return;
    const text = el.value;
    const lineStart = text.lastIndexOf('\n', pos - 1) + 1;
    let lineEnd = text.indexOf('\n', pos);
    if (lineEnd < 0) lineEnd = text.length;
    const line = text.slice(lineStart, lineEnd);
    if (findTableAt(text, pos)) return;
    // 代码围栏内不续列表：从文首数围栏开闭行，奇数个 = 在围栏里。
    let fences = 0;
    const headText = text.slice(0, lineStart);
    const fenceRe = /^[ \t]*(?:```|~~~)/gm;
    while (fenceRe.exec(headText)) fences += 1;
    if (fences % 2 === 1) return;
    const m = /^(\s*)(?:([-*+])\s+(\[[ xX]\]\s+)?|(\d+)([.)])\s+|(>)\s?)(.*)$/.exec(line);
    if (!m) return;
    event.preventDefault();
    const indent = m[1];
    const rest = m[7];
    let marker;
    if (m[2]) marker = indent + m[2] + ' ' + (m[3] ? '[ ] ' : '');
    else if (m[4]) marker = indent + (parseInt(m[4], 10) + 1) + m[5] + ' ';
    else marker = indent + '> ';
    if (!rest.trim()) {
      // 空项：剥掉标记退出列表，光标留在原行。
      el.value = text.slice(0, lineStart) + indent + text.slice(lineEnd);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      try { el.setSelectionRange(lineStart + indent.length, lineStart + indent.length); } catch (err) { /* 忽略 */ }
      return;
    }
    const before = text.slice(0, pos);
    const after = text.slice(pos);
    const ins = '\n' + marker;
    el.value = before + ins + after;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    const caret = pos + ins.length;
    try { el.setSelectionRange(caret, caret); } catch (err) { /* 忽略 */ }
  }

  /* ---------------- 快捷键（两端共用映射） ---------------- */

  // MarkText 键位映射到语法 id；网页端避开浏览器保留键：
  // 高亮 ⇧H（MarkText ⌘⇧H）、代码块 ⇧K、引用 ⇧Q；标题 ⌥1..6（MarkText ⌘⌥1..6）、
  // ⌥0 正文、⌥T 表格棋盘格。返回 SYNTAX 项或 null。
  function hotkeyItem(event) {
    const mod = event.ctrlKey || event.metaKey;
    if (!mod || event.isComposing) return null;
    const key = (event.key || '').toLowerCase();
    const shift = event.shiftKey;
    const alt = event.altKey;
    let id = null;
    if (alt && !shift) {
      if (key >= '1' && key <= '6') id = 'h' + key;
      else if (key === '0') id = 'p';
      else if (key === 't') id = 'table';
    } else if (shift && !alt) {
      if (key === 'h') id = 'mark';
      else if (key === 'k') id = 'codeblock';
      else if (key === 'q') id = 'quote';
    } else if (!shift && !alt) {
      if (key === 'b') id = 'bold';
      else if (key === 'i') id = 'italic';
      else if (key === 'd') id = 'strike';
      else if (key === 'e') id = 'code';
    }
    return id ? SYNTAX_BY_ID[id] : null;
  }

  /* ---------------- 棋盘格 / 表格工具条面板 ---------------- */

  // 棋盘格插入面板（MarkText tablePicker 同款）：6×8 格子悬停 / 点选尺寸，
  // 底部行列数输入支持精确 / 大表格；桌面点格即插，触屏点格选中、OK 确认。
  function makeTablePicker(wrap, onPick, vditorWrap) {
    let panel = null;
    let rowInput = null;
    let colInput = null;
    let label = null;
    let cells = [];
    let savedRange = null;
    let sel = { r: 3, c: 3 };
    const ROWS = 6;
    const COLS = 8;
    function clampSel() {
      sel.r = Math.max(1, Math.min(99, sel.r));
      sel.c = Math.max(1, Math.min(99, sel.c));
    }
    function paint() {
      clampSel();
      cells.forEach(function (cell) {
        const r = +cell.dataset.r;
        const c = +cell.dataset.c;
        cell.classList.toggle('is-on', r <= sel.r && c <= sel.c);
        cell.setAttribute('aria-pressed', r === sel.r && c === sel.c ? 'true' : 'false');
      });
      rowInput.value = sel.r;
      colInput.value = sel.c;
      label.textContent = sel.r + ' 行 × ' + sel.c + ' 列';
    }
    function ensure() {
      if (panel) return;
      panel = document.createElement('div');
      panel.className = 'md-quick-menu md-quick-table-picker';
      panel.hidden = true;
      panel.setAttribute('role', 'dialog');
      panel.setAttribute('aria-label', '插入表格：选择行列数');
      let gridHtml = '';
      for (let r = 1; r <= ROWS; r += 1) {
        gridHtml += '<div class="md-quick-checker-row" role="row">';
        for (let c = 1; c <= COLS; c += 1) {
          gridHtml += '<button type="button" class="md-quick-checker-cell" data-r="' + r +
            '" data-c="' + c + '" aria-label="' + r + ' 行 ' + c + ' 列"></button>';
        }
        gridHtml += '</div>';
      }
      panel.innerHTML =
        '<div class="md-quick-checker" role="grid" aria-label="表格尺寸棋盘格">' + gridHtml + '</div>' +
        '<div class="md-quick-picker-foot">' +
        '<span class="md-quick-picker-label" aria-live="polite"></span>' +
        '<label>行<input type="number" class="md-quick-picker-num" data-axis="r" min="1" max="99" inputmode="numeric" aria-label="行数"></label>' +
        '<span aria-hidden="true">×</span>' +
        '<label>列<input type="number" class="md-quick-picker-num" data-axis="c" min="1" max="99" inputmode="numeric" aria-label="列数"></label>' +
        '<button type="button" class="md-quick-picker-ok">插入</button></div>';
      wrap.appendChild(panel);
      label = panel.querySelector('.md-quick-picker-label');
      rowInput = panel.querySelector('[data-axis="r"]');
      colInput = panel.querySelector('[data-axis="c"]');
      cells = Array.prototype.slice.call(panel.querySelectorAll('.md-quick-checker-cell'));
      // 面板不抢输入框焦点；行列输入框要能键入，豁免。
      panel.addEventListener('mousedown', function (e) {
        if (!e.target.closest || !e.target.closest('.md-quick-picker-num')) e.preventDefault();
      });
      const checker = panel.querySelector('.md-quick-checker');
      checker.addEventListener('mouseover', function (e) {
        const cell = e.target.closest ? e.target.closest('.md-quick-checker-cell') : null;
        if (!cell) return;
        sel = { r: +cell.dataset.r, c: +cell.dataset.c };
        paint();
      });
      checker.addEventListener('click', function (e) {
        const cell = e.target.closest ? e.target.closest('.md-quick-checker-cell') : null;
        if (!cell) return;
        sel = { r: +cell.dataset.r, c: +cell.dataset.c };
        paint();
        // 桌面点格即插（MarkText 行为）；触屏点格选中，OK 确认，防误触。
        if (!isTouch()) commit();
      });
      // 触屏拖动滑选：pointermove 按坐标找格子。
      checker.addEventListener('pointermove', function (e) {
        if (e.pointerType !== 'touch' || !e.buttons) return;
        const el = document.elementFromPoint(e.clientX, e.clientY);
        const cell = el && el.closest ? el.closest('.md-quick-checker-cell') : null;
        if (!cell) return;
        sel = { r: +cell.dataset.r, c: +cell.dataset.c };
        paint();
      });
      [rowInput, colInput].forEach(function (input) {
        input.addEventListener('input', function () {
          const v = parseInt(input.value, 10);
          if (!isNaN(v)) { sel[input.dataset.axis] = v; paint(); }
        });
        input.addEventListener('keydown', function (e) {
          if (e.key === 'Enter') { e.preventDefault(); commit(); }
        });
      });
      panel.querySelector('.md-quick-picker-ok').addEventListener('click', commit);
    }
    function commit() {
      clampSel();
      const r = sel.r;
      const c = sel.c;
      // 先还原光标再收面板：close() 会解绑外部点击监听，若先收面板，
      // 行列输入框聚焦触发的 blur/选区变化会把刚还原的光标又挪走。
      if (vditorWrap) {
        const ed = vditorWrap.querySelector('.vditor-ir pre.vditor-reset, .vditor-wysiwyg pre.vditor-reset');
        if (ed) ed.focus();
        if (savedRange) {
          try {
            const sel2 = root.getSelection();
            sel2.removeAllRanges();
            sel2.addRange(savedRange);
          } catch (err) { savedRange = null; /* DOM 已重建：宿主按无选区兜底 */ }
        }
      }
      api.close();
      onPick(r, c);
    }
    const api = {
      open: function (anchor) {
        ensure();
        savedRange = null;
        if (vditorWrap) {
          const sel2 = root.getSelection();
          if (sel2 && sel2.rangeCount && vditorWrap.contains(sel2.getRangeAt(0).commonAncestorContainer)) {
            savedRange = sel2.getRangeAt(0).cloneRange();
          }
        }
        sel = { r: 3, c: 3 };
        paint();
        panel.hidden = false;
        if (anchor) {
          panel.style.left = anchor.style.left;
          panel.style.right = anchor.style.right;
          panel.style.top = anchor.style.top;
          panel.style.bottom = anchor.style.bottom;
        }
        panel.style.transform = '';
        const rect = panel.getBoundingClientRect();
        const dx = rect.left < 8 ? 8 - rect.left : (rect.right > root.innerWidth - 8 ? root.innerWidth - 8 - rect.right : 0);
        const dy = rect.top < 8 ? 8 - rect.top : 0;
        if (dx || dy) panel.style.transform = 'translate(' + dx + 'px,' + dy + 'px)';
        if (!isTouch()) rowInput.focus();
      },
      close: function () { if (panel) panel.hidden = true; },
      isOpen: function () { return !!panel && !panel.hidden; },
      contains: function (node) { return !!panel && panel.contains(node); }
    };
    return api;
  }

  // 表格工具条（MarkText tableBarTools 同款六动作）：光标在表格内时出现。
  const TABLE_OPS = [
    { op: 'insertRowAbove', label: '上方插入行' },
    { op: 'insertRowBelow', label: '下方插入行' },
    { op: 'removeRow', label: '删除当前行' },
    { op: 'insertColLeft', label: '左侧插入列' },
    { op: 'insertColRight', label: '右侧插入列' },
    { op: 'removeCol', label: '删除当前列' }
  ];
  function makeTableBar(wrap, onOp) {
    let panel = null;
    function ensure() {
      if (panel) return;
      panel = document.createElement('div');
      panel.className = 'md-quick-menu md-quick-table-bar';
      panel.hidden = true;
      panel.setAttribute('role', 'menu');
      panel.setAttribute('aria-label', '表格行列操作');
      panel.innerHTML = TABLE_OPS.map(function (item) {
        return '<button type="button" role="menuitem" data-op="' + item.op + '">' + item.label + '</button>';
      }).join('');
      wrap.appendChild(panel);
      panel.addEventListener('mousedown', function (e) { e.preventDefault(); });
      panel.addEventListener('click', function (e) {
        const btn = e.target.closest ? e.target.closest('[data-op]') : null;
        if (!btn) return;
        api.close();
        onOp(btn.dataset.op);
      });
    }
    const api = {
      open: function (anchor) {
        ensure();
        panel.hidden = false;
        if (anchor) {
          panel.style.left = anchor.style.left;
          panel.style.right = anchor.style.right;
          panel.style.top = anchor.style.top;
          panel.style.bottom = anchor.style.bottom;
        }
        panel.style.transform = '';
        const rect = panel.getBoundingClientRect();
        const dx = rect.left < 8 ? 8 - rect.left : (rect.right > root.innerWidth - 8 ? root.innerWidth - 8 - rect.right : 0);
        const dy = rect.top < 8 ? 8 - rect.top : 0;
        if (dx || dy) panel.style.transform = 'translate(' + dx + 'px,' + dy + 'px)';
      },
      close: function () { if (panel) panel.hidden = true; },
      isOpen: function () { return !!panel && !panel.hidden; },
      contains: function (node) { return !!panel && panel.contains(node); }
    };
    return api;
  }
  // 「表格」小按钮：光标进表格才显示，摆在快捷按钮左侧；点击开工具条。
  const TABLE_BTN_ICON =
    '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">' +
    '<rect x="4" y="5" width="16" height="14" rx="1.5"/>' +
    '<path d="M4 10h16M4 14.5h16M10 5v14"/></svg>';
  function makeTableBtn() {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'md-quick-btn md-quick-table-btn';
    btn.hidden = true;
    btn.title = '表格：行列增删';
    btn.setAttribute('aria-label', '表格行列操作');
    btn.setAttribute('aria-haspopup', 'menu');
    btn.setAttribute('aria-expanded', 'false');
    btn.innerHTML = TABLE_BTN_ICON;
    btn.addEventListener('mousedown', function (e) { e.preventDefault(); });
    return btn;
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
      // 搜索框 / 行列数输入要能聚焦输入：豁免菜单统一的 mousedown preventDefault。
      panel.addEventListener('mousedown', function (e) {
        if (e.target.tagName !== 'INPUT') e.preventDefault();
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

  // 开合与外部点击关闭；返回 close / openImage / openSyntax / openPicker 供
  // actions 收起面板。extras = { picker, bar, tableBtn }：棋盘格 / 表格工具条
  // 与主菜单同属一个弹出层体系（外部点击 / Esc / 返回手势统一收）。
  // LIVE_MENUS 登记全部实例：安卓返回手势（MdQuick.dismiss）收最上层开着的菜单。
  const LIVE_MENUS = [];
  function bindMenu(btn, menu, img, syn, extras) {
    function close() {
      menu.hidden = true;
      btn.setAttribute('aria-expanded', 'false');
      img.closeSub();
      syn.close();
      if (extras) {
        extras.picker.close();
        extras.bar.close();
        extras.tableBtn.setAttribute('aria-expanded', 'false');
      }
      document.removeEventListener('pointerdown', onDocDownGuarded, true);
      document.removeEventListener('keydown', onEsc, true);
    }
    function onDocDown(event) {
      if (menu.contains(event.target) || event.target === btn || btn.contains(event.target) ||
          img.contains(event.target) || syn.contains(event.target)) return;
      if (extras && (extras.tableBtn.contains(event.target) ||
          extras.picker.contains(event.target) || extras.bar.contains(event.target))) return;
      close();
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
    function anyOpen() {
      return !menu.hidden || syn.isOpen() || img.isOpen() ||
        (extras && (extras.picker.isOpen() || extras.bar.isOpen()));
    }
    function armOutside() {
      // 触屏合成点击先派发 pointerdown 再 click：立即挂外部关闭监听会把
      // 本次点击当成「点了外面」，菜单开了即关。下一拍再挂监听。
      setTimeout(function () {
        if (anyOpen()) {
          document.addEventListener('pointerdown', onDocDownGuarded, true);
          document.addEventListener('keydown', onEsc, true);
        }
      }, 0);
    }
    btn.addEventListener('click', function () {
      if (!menu.hidden || syn.isOpen()) { close(); return; }
      if (extras) { extras.picker.close(); extras.bar.close(); }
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
    // 棋盘格：语法面板「表格」项 / Ctrl+Alt+T 唤起，主菜单与语法面板收起。
    function openPicker() {
      if (!extras) return;
      menu.hidden = true;
      syn.close();
      extras.bar.close();
      btn.setAttribute('aria-expanded', 'true');
      extras.picker.open(menu);
      armOutside();
    }
    if (extras) {
      extras.tableBtn.addEventListener('click', function () {
        if (extras.bar.isOpen()) { close(); return; }
        menu.hidden = true;
        syn.close();
        img.closeSub();
        extras.picker.close();
        extras.bar.open(menu);
        extras.tableBtn.setAttribute('aria-expanded', 'true');
        armOutside();
      });
    }
    const ctl = {
      close: close, openImage: openImage, openSyntax: openSyntax, openPicker: openPicker,
      isOpen: anyOpen,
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
    const tableBtn = makeTableBtn();
    parent.appendChild(btn);
    parent.appendChild(tableBtn);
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
    const picker = makeTablePicker(parent, function (rows, cols) {
      insertTablePlain(el, rows, cols);
      updateTableBtn();
    });
    const bar = makeTableBar(parent, function (op) {
      if (!tableOpPlain(el, op)) notice('表头行与最后一列不能删除', false);
      updateTableBtn();
    });
    const syn = makeSyntaxPanel(parent, menu, function (item) {
      if (item.kind === 'picker') { ctl.openPicker(); return; }
      syn.close();
      applySyntaxPlain(el, item);
      updateTableBtn();
    }, null);
    const ctl = bindMenu(btn, menu, img, syn, { picker: picker, bar: bar, tableBtn: tableBtn });
    menuAction(menu, ctl);

    // 光标进表格才显示「表格」按钮；离开表格收按钮与工具条。
    function updateTableBtn() {
      if (!el.isConnected) return;
      const inside = document.activeElement === el && !!findTableAt(el.value, el.selectionStart);
      tableBtn.hidden = !inside;
      if (!inside && bar.isOpen()) bar.close();
    }
    function onSelChange() {
      if (!el.isConnected) { cleanup(); return; }
      if (document.activeElement === el) updateTableBtn();
    }
    function onBlur() {
      tableBtn.hidden = true;
      if (bar.isOpen()) bar.close();
    }
    document.addEventListener('selectionchange', onSelChange);
    el.addEventListener('blur', onBlur);
    el.addEventListener('input', updateTableBtn);
    // Tab 表格跳格 / 末格加行；回车续列表；MarkText 式快捷键。
    el.addEventListener('keydown', function (event) {
      if (event.key === 'Tab' && !event.ctrlKey && !event.metaKey && !event.altKey) {
        if (tableTabPlain(el, event.shiftKey)) {
          event.preventDefault();
          updateTableBtn();
        }
        return;
      }
      if (event.key === 'Enter') { continueListPlain(el, event); return; }
      const item = hotkeyItem(event);
      if (!item) return;
      event.preventDefault();
      event.stopPropagation();
      if (item.kind === 'picker') ctl.openPicker();
      else { applySyntaxPlain(el, item); updateTableBtn(); }
    });

    function cleanup() {
      root.removeEventListener('resize', place);
      document.removeEventListener('selectionchange', onSelChange);
      el.removeEventListener('blur', onBlur);
      el.removeEventListener('input', updateTableBtn);
      if (el.__quickRO) { el.__quickRO.disconnect(); el.__quickRO = null; }
      el.__quickCleanup = null;
    }
    function place() {
      if (!el.isConnected) { cleanup(); return; }
      const pr = parent.getBoundingClientRect();
      const er = el.getBoundingClientRect();
      if (!er.width && !er.height) { btn.hidden = true; tableBtn.hidden = true; ctl.close(); return; }
      btn.hidden = false;
      btn.style.right = 'auto';
      // 按钮贴输入框右下角内侧（26px 圆钮 + 4px 边距）；表格按钮在其左侧。
      btn.style.left = (er.right - pr.left - 30) + 'px';
      btn.style.top = (er.bottom - pr.top - 30) + 'px';
      tableBtn.style.right = 'auto';
      tableBtn.style.left = (er.right - pr.left - 60) + 'px';
      tableBtn.style.top = (er.bottom - pr.top - 30) + 'px';
      menu.style.left = 'auto';
      menu.style.right = Math.max(4, pr.right - er.right + 4) + 'px';
      menu.style.top = 'auto';
      menu.style.bottom = (pr.bottom - er.bottom + 34) + 'px';
      const panels = parent.querySelectorAll('.md-quick-syntax, .md-quick-table-picker, .md-quick-table-bar');
      for (let i = 0; i < panels.length; i += 1) {
        panels[i].style.left = 'auto';
        panels[i].style.right = menu.style.right;
        panels[i].style.top = 'auto';
        panels[i].style.bottom = menu.style.bottom;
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
  //   line(prefix, opts)       行首前缀（列表 / 标题 / 引用 / 任务 / 正文）
  //   block(md)                块级模板（表格 / 代码块 / 公式……）
  //   text(str)                原地插入文本（转义）
  //   image(files)             图片文件入库 + 插入（与粘贴同链路），返回 Promise
  //   tableOp(op)              表格行列增删（宿主反推 md 走共用表格模型）
  //   inTable()                光标是否在表格单元格内（表格按钮显隐）
  //   notice(text, bad)        顶部提示
  // }
  function attachVditor(wrap, hooks) {
    if (!wrap || wrap.dataset.quickAttached) return null;
    wrap.dataset.quickAttached = '1';
    if (getComputedStyle(wrap).position === 'static') wrap.classList.add('md-quick-relative');
    const btn = makeBtn();
    const menu = makeMenu();
    const tableBtn = makeTableBtn();
    wrap.appendChild(btn);
    wrap.appendChild(tableBtn);
    wrap.appendChild(menu);
    const img = makeImagePicker(wrap, function (files) {
      Promise.resolve(hooks.image(files)).catch(function () {
        hooks.notice('插入图片失败，请重试', true);
      });
    }, hooks.notice);
    const picker = makeTablePicker(wrap, function (rows, cols) {
      hooks.block(buildTable(rows, cols));
    }, wrap);
    const bar = makeTableBar(wrap, function (op) {
      if (hooks.tableOp) hooks.tableOp(op);
    });
    const syn = makeSyntaxPanel(wrap, menu, function (item) {
      if (item.kind === 'picker') { ctl.openPicker(); return; }
      syn.close();
      if (item.kind === 'wrap') hooks.wrap(item.before, item.after, item.ph);
      else if (item.kind === 'line') hooks.line(item.prefix, item);
      else if (item.kind === 'block') hooks.block(item.md);
      else hooks.text(item.text);
    }, wrap);
    const ctl = bindMenu(btn, menu, img, syn, { picker: picker, bar: bar, tableBtn: tableBtn });
    menuAction(menu, ctl);
    // 表格按钮显隐：光标在单元格内才出现（宿主 inTable 判定）。
    function updateTableBtn() {
      if (!wrap.isConnected) {
        document.removeEventListener('selectionchange', onSelChange);
        return;
      }
      const inside = wrap.contains(document.activeElement) && hooks.inTable && hooks.inTable();
      tableBtn.hidden = !inside;
      if (!inside && bar.isOpen()) bar.close();
    }
    function onSelChange() { updateTableBtn(); }
    document.addEventListener('selectionchange', onSelChange);
    // MarkText 式快捷键：焦点在本编辑区才接管，避免影响页面其它输入框。
    wrap.addEventListener('keydown', function (event) {
      const item = hotkeyItem(event);
      if (!item || !wrap.contains(document.activeElement)) return;
      event.preventDefault();
      event.stopPropagation();
      if (item.kind === 'picker') { ctl.openPicker(); return; }
      if (item.kind === 'wrap') hooks.wrap(item.before, item.after, item.ph);
      else if (item.kind === 'line') hooks.line(item.prefix, item);
      else if (item.kind === 'block') hooks.block(item.md);
      else hooks.text(item.text);
    }, true);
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

  root.MdQuick = {
    attachPlain: attachPlain, attachVditor: attachVditor, dismiss: dismiss,
    SYNTAX: SYNTAX, flankWrap: flankWrap, transformLines: transformLines,
    buildTable: buildTable, parseTable: parseTable, serializeTable: serializeTable, tableOp: tableOp
  };
})(typeof window !== 'undefined' ? window : null);