/* 花笺（Floral Notepaper 移植）：便签数据的 Markdown 块格式（解析 / 生成），
 * 纯函数、node 可测，与 meal-record / lang-record 同一套约定。
 *
 * 「## 花笺」章节：
 *   - 分类：工作,工作/项目A,生活（「/」分隔层级，无限嵌套；旧扁平名即顶级分类）
 *   - 偏好：字号=15 · 磁贴渲染=开
 *   ### 标题 · np-xxxx · 分类=工作 · 创建=2026-12-14 10:00 · 更新=2026-12-14 10:05 · 钉住=1 · 颜色=#f6f3ec
 *   - 内容：
 *     正文行（两空格缩进；# / \ 开头的行加 \ 转义，读回还原）
 *
 * 回收站里的便签同样成块，多一行「- 已删：时间戳」。
 * 字数 / 预览不落盘：由内容派生，读回即算，文件零冗余。
 * 便签 id 用 np- 前缀（时间戳 36 进制 + 随机段），跨设备稳定。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.NotepaperRecord = api;
})(typeof window !== 'undefined' ? window : null, function () {
  'use strict';

  const ID_RE = /^np-[0-9a-z]{4,20}$/;
  const STAMP_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/;
  const COLOR_RE = /^#[0-9a-f]{6}$/;
  const DEFAULT_PREFS = { fontSize: 15, tileMd: true, rail: false };
  const TITLE_MAX = 120;
  const CAT_MAX = 40;

  function pad2(value) { return String(value).padStart(2, '0'); }

  function nowStamp() {
    const d = new Date();
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) +
      ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }

  function newId() {
    return 'np-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  }

  // 写入 MD 前把「·」换成空格：分隔符不被内容打断，往返逐字稳定（食谱同款口径）。
  function lineText(value, max) {
    const text = String(value == null ? '' : value)
      .replace(/\s*·\s*/g, ' ').replace(/\s+/g, ' ').trim();
    return max ? text.slice(0, max) : text;
  }

  // 分类路径进「- 分类：a,b/c」逗号清单：逗号 / 顿号替换成空格；
  // 「/」（含全角）分隔层级，无限嵌套，逐段清洗（每段 ≤40 字），空段丢弃。
  function cleanCat(value) {
    return String(value == null ? '' : value).split(/[/／]/).map(function (seg) {
      return lineText(seg.replace(/[,，]/g, ' '), CAT_MAX);
    }).filter(Boolean).join('/');
  }

  function catSegments(path) {
    return String(path || '').split('/').filter(Boolean);
  }

  function catParent(path) {
    const segs = catSegments(path);
    segs.pop();
    return segs.join('/');
  }

  function catLeaf(path) {
    const segs = catSegments(path);
    return segs.length ? segs[segs.length - 1] : '';
  }

  // path 是否等于 ancestor 或位于其子树内（ancestor 为空恒 false）。
  function catWithin(path, ancestor) {
    return !!ancestor && (path === ancestor || String(path || '').indexOf(ancestor + '/') === 0);
  }

  function validStamp(value) {
    if (!STAMP_RE.test(value || '')) return false;
    const m = Number(value.slice(5, 7));
    const d = Number(value.slice(8, 10));
    const h = Number(value.slice(11, 13));
    const mi = Number(value.slice(14, 16));
    return m >= 1 && m <= 12 && d >= 1 && d <= 31 && h <= 23 && mi <= 59;
  }

  function escapeBlockLine(line) {
    return /^[#\\]/.test(line) ? '\\' + line : line;
  }

  function unescapeBlockLine(line) {
    return /^\\[#\\]/.test(line) ? line.slice(1) : line;
  }

  function clampFontSize(value) {
    const num = Number(value);
    if (!Number.isFinite(num)) return DEFAULT_PREFS.fontSize;
    return Math.min(24, Math.max(12, Math.round(num)));
  }

  function normalizePrefs(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    return {
      fontSize: clampFontSize(src.fontSize),
      tileMd: src.tileMd !== false,
      rail: src.rail === true
    };
  }

  function emptyData() {
    return { cats: [], notes: [], trash: [], prefs: normalizePrefs(null) };
  }

  function normalizeNote(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const stamp = nowStamp();
    const created = validStamp(src.createdAt) ? src.createdAt : stamp;
    return {
      id: ID_RE.test(src.id || '') ? src.id : newId(),
      title: lineText(src.title, TITLE_MAX),
      category: cleanCat(src.category),
      createdAt: created,
      updatedAt: validStamp(src.updatedAt) ? src.updatedAt : created,
      pinned: !!src.pinned,
      color: COLOR_RE.test(String(src.color || '').toLowerCase()) ? String(src.color).toLowerCase() : '',
      content: String(src.content == null ? '' : src.content).replace(/\r\n?/g, '\n').replace(/\n+$/, ''),
      deletedAt: validStamp(src.deletedAt) ? src.deletedAt : ''
    };
  }

  function uniqueCats(list) {
    const out = [];
    (Array.isArray(list) ? list : []).forEach(function (name) {
      const cat = cleanCat(name);
      if (!cat) return;
      // 祖先链自动补全：手改文件 / 旧数据缺中间层也不丢树。
      let prefix = '';
      catSegments(cat).forEach(function (seg) {
        prefix = prefix ? prefix + '/' + seg : seg;
        if (out.indexOf(prefix) < 0) out.push(prefix);
      });
    });
    return out;
  }

  // DFS 序（兄弟保持注册顺序），祖先先于后代；侧栏 / 下拉 / 图谱共用。
  function orderedCats(list) {
    const cats = uniqueCats(list);
    const out = [];
    function walk(parent) {
      cats.forEach(function (path) {
        if (out.indexOf(path) >= 0 || catParent(path) !== parent) return;
        out.push(path);
        walk(path);
      });
    }
    walk('');
    return out;
  }

  // 同 id 两块（污染 / 手工复制）：保留更新更晚的一块。
  function uniqueNotes(list) {
    const out = [];
    const byId = new Map();
    (Array.isArray(list) ? list : []).forEach(function (raw) {
      const note = normalizeNote(raw);
      const kept = byId.get(note.id);
      if (!kept) {
        byId.set(note.id, note);
        out.push(note);
        return;
      }
      if (note.updatedAt > kept.updatedAt) {
        out[out.indexOf(kept)] = note;
        byId.set(note.id, note);
      }
    });
    return out;
  }

  function normalizeData(raw) {
    const data = emptyData();
    if (!raw || typeof raw !== 'object') return data;
    data.cats = uniqueCats(raw.cats);
    data.notes = uniqueNotes(raw.notes).filter(function (note) { return !note.deletedAt; });
    data.trash = uniqueNotes(raw.trash).map(function (note) {
      if (!note.deletedAt) note.deletedAt = note.updatedAt;
      return note;
    });
    // 正文里出现过的分类自动注册（含祖先链）：手改文件 / 旧文件缺「- 分类」行也不丢树。
    const all = data.cats.slice();
    data.notes.concat(data.trash).forEach(function (note) {
      if (note.category) all.push(note.category);
    });
    data.cats = uniqueCats(all);
    data.prefs = normalizePrefs(raw.prefs);
    return data;
  }

  function hasContent(data) {
    return !!(data && ((data.notes && data.notes.length) || (data.trash && data.trash.length) ||
      (data.cats && data.cats.length)));
  }

  // 字数：非空白字符数（原项目 countNoteChars 同口径，按码点计数）。
  function countChars(content) {
    let count = 0;
    const text = String(content || '');
    for (let i = 0; i < text.length; i += 1) {
      const code = text.charCodeAt(i);
      // 代理对按一个字符计。
      if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) i += 1;
      const ch = text[i];
      if (!/\s/.test(ch)) count += 1;
    }
    return count;
  }

  function buildPreview(content) {
    return String(content || '').split(/\s+/).filter(Boolean).join(' ').slice(0, 80);
  }

  function displayTitle(note) {
    const title = String(note.title || '').trim();
    if (title) return title;
    const preview = buildPreview(note.content);
    if (preview) return preview.slice(0, 20);
    return '无标题花笺';
  }

  /* ---------------- 解析 ---------------- */

  function parseHeading(text) {
    const parts = String(text || '').split(/\s+·\s+/).map(function (part) { return part.trim(); });
    const note = {
      id: '', title: '', category: '', createdAt: '', updatedAt: '',
      pinned: false, color: '', content: '', deletedAt: ''
    };
    // 带标签字段与裸 id 从后往前剥离；标题里不会出现「xxx=」形态。
    while (parts.length) {
      const last = parts[parts.length - 1];
      const tagged = /^(分类|创建|更新|钉住|颜色)=(.*)$/.exec(last);
      if (tagged) {
        const value = tagged[2].trim();
        if (tagged[1] === '分类') note.category = value;
        else if (tagged[1] === '创建') note.createdAt = value;
        else if (tagged[1] === '更新') note.updatedAt = value;
        else if (tagged[1] === '钉住') note.pinned = value === '1';
        else if (tagged[1] === '颜色') note.color = value.toLowerCase();
        parts.pop();
        continue;
      }
      if (ID_RE.test(last)) { note.id = last; parts.pop(); continue; }
      break;
    }
    note.title = parts.join(' ');
    return note;
  }

  function parseNotepaper(lines) {
    const data = emptyData();
    let current = null;
    let inContent = false;
    let contentLines = [];
    let prefs = null;

    function flush() {
      if (!current) return;
      current.content = contentLines.join('\n').replace(/\n+$/, '');
      (current.deletedAt ? data.trash : data.notes).push(current);
      current = null;
      inContent = false;
      contentLines = [];
    }

    (Array.isArray(lines) ? lines : []).forEach(function (line) {
      let match = /^###\s+(.+?)\s*$/.exec(line);
      if (match) {
        flush();
        current = parseHeading(match[1]);
        return;
      }
      if (!current) {
        match = /^-\s*分类：\s*(.*)$/.exec(line);
        if (match) {
          data.cats = uniqueCats(match[1].split(','));
          return;
        }
        match = /^-\s*偏好：\s*(.+?)\s*$/.exec(line);
        if (match) {
          prefs = {};
          match[1].split(/\s+·\s+/).forEach(function (bit) {
            // 旧文件的 视图 / 自动保存 / 滚动同步 键不再匹配，读回即忽略（三视图已删除）。
            const kv = /^(字号|磁贴渲染|分类栏)=(.+)$/.exec(bit.trim());
            if (!kv) return;
            if (kv[1] === '字号') prefs.fontSize = Number(kv[2]);
            else if (kv[1] === '磁贴渲染') prefs.tileMd = kv[2] === '开';
            else if (kv[1] === '分类栏') prefs.rail = kv[2] === '收起';
          });
        }
        return;
      }
      match = /^-\s*已删：\s*(.+?)\s*$/.exec(line);
      if (match) { current.deletedAt = match[1]; inContent = false; return; }
      if (/^-\s*内容：\s*$/.test(line)) { inContent = true; return; }
      if (inContent) {
        // 正文行固定两空格缩进（空行保持空）；顶格「- 」行是下一个字段。
        if (/^-\s/.test(line)) { inContent = false; return; }
        const body = line.slice(0, 2) === '  ' ? line.slice(2) : line.replace(/^ {1,2}/, '');
        contentLines.push(unescapeBlockLine(body));
      }
    });
    flush();
    if (prefs) data.prefs = normalizePrefs(prefs);
    return normalizeData(data);
  }

  /* ---------------- 生成 ---------------- */

  function noteLines(note) {
    const lines = [];
    const title = lineText(note.title, TITLE_MAX);
    const bits = title ? [title, note.id] : [note.id];
    if (note.category) bits.push('分类=' + cleanCat(note.category));
    bits.push('创建=' + note.createdAt);
    bits.push('更新=' + note.updatedAt);
    if (note.pinned) bits.push('钉住=1');
    if (note.color) bits.push('颜色=' + note.color);
    lines.push('### ' + bits.join(' · '));
    if (note.deletedAt) lines.push('- 已删：' + note.deletedAt);
    lines.push('- 内容：');
    String(note.content || '').split('\n').forEach(function (line) {
      lines.push(line ? '  ' + escapeBlockLine(line) : '');
    });
    lines.push('');
    return lines;
  }

  function buildNotepaperLines(data) {
    const normalized = normalizeData(data);
    const lines = [];
    if (normalized.cats.length) lines.push('- 分类：' + normalized.cats.join(','));
    const prefs = normalized.prefs;
    lines.push('- 偏好：字号=' + prefs.fontSize +
      ' · 磁贴渲染=' + (prefs.tileMd ? '开' : '关') +
      (prefs.rail ? ' · 分类栏=收起' : ''));
    if (normalized.cats.length || normalized.notes.length || normalized.trash.length) lines.push('');
    normalized.notes.forEach(function (note) {
      noteLines(note).forEach(function (line) { lines.push(line); });
    });
    normalized.trash.forEach(function (note) {
      noteLines(note).forEach(function (line) { lines.push(line); });
    });
    while (lines.length && !lines[lines.length - 1]) lines.pop();
    return lines;
  }

  return {
    DEFAULT_PREFS: DEFAULT_PREFS,
    newId: newId,
    nowStamp: nowStamp,
    cleanCat: cleanCat,
    catSegments: catSegments,
    catParent: catParent,
    catLeaf: catLeaf,
    catWithin: catWithin,
    orderedCats: orderedCats,
    emptyData: emptyData,
    normalizeNote: normalizeNote,
    normalizePrefs: normalizePrefs,
    normalizeData: normalizeData,
    uniqueCats: uniqueCats,
    uniqueNotes: uniqueNotes,
    hasContent: hasContent,
    countChars: countChars,
    buildPreview: buildPreview,
    displayTitle: displayTitle,
    parseNotepaper: parseNotepaper,
    buildNotepaperLines: buildNotepaperLines
  };
});