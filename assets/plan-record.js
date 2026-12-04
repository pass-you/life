/* 计划的 Markdown 块格式：解析（导入）与生成（保存）。
 *
 * 「## 计划」章节里每个计划（含阶段子计划）是一段：
 *   - 开始：2026-12-04 09:00
 *   - 结束：2027-03-04 09:00
 *   - 状态：45%          （或「未开始」/「已完成」）
 *   （空行）
 *   正文（Markdown，行首 # / \ 及形似结构行的列表已转义）
 *   （空行）
 *     - 阶段：           （子计划，结构行按层级缩进 2 空格/层，可继续嵌套）
 *     - 开始：…
 * 正文始终顶格书写，保持 Markdown 语义；层级只由结构行（阶段标记与元信息）
 * 的缩进表达，深层子树之后的兄弟节点不会被误并。
 * 时间精确到秒（秒为 0 时省略秒位），支持「3 小时 / 30 分钟 / 20 秒」这类短阶段。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.PlanRecord = api;
})(typeof window !== 'undefined' ? window : null, function () {
  'use strict';

  const TIME_RE = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/;
  // 任意缩进的结构行（正文里形似结构的行已被转义，不会命中）。
  const STRUCT_ANY = /^\s*-\s*(?:阶段：\s*$|开始：|结束：|状态：)/;
  const META_NAMES = ['开始', '结束', '状态'];

  function pad2(value) {
    return String(value).padStart(2, '0');
  }

  // 'YYYY-MM-DD HH:mm[:ss]'（或仅日期）→ 本地时间毫秒；非法返回 null。
  function parseTime(text) {
    const match = TIME_RE.exec(String(text || '').trim());
    if (!match) return null;
    const y = Number(match[1]);
    const m = Number(match[2]);
    const d = Number(match[3]);
    const hh = match[4] === undefined ? 0 : Number(match[4]);
    const mm = match[5] === undefined ? 0 : Number(match[5]);
    const ss = match[6] === undefined ? 0 : Number(match[6]);
    if (y < 1900 || y > 2200 || m < 1 || m > 12 || d < 1 || hh > 23 || mm > 59 || ss > 59) return null;
    const date = new Date(y, m - 1, d, hh, mm, ss);
    if (date.getFullYear() !== y || date.getMonth() !== m - 1 || date.getDate() !== d) return null;
    return date.getTime();
  }

  function formatTime(ms) {
    const date = new Date(ms);
    const base = date.getFullYear() + '-' + pad2(date.getMonth() + 1) + '-' + pad2(date.getDate()) +
      ' ' + pad2(date.getHours()) + ':' + pad2(date.getMinutes());
    // 秒为 0 时不写秒位：文件更干净，短阶段（如 20 秒）仍能精确还原。
    return date.getSeconds() ? base + ':' + pad2(date.getSeconds()) : base;
  }

  function clampProgress(value) {
    const num = Number(value);
    if (!Number.isFinite(num)) return 0;
    return Math.min(100, Math.max(0, Math.round(num)));
  }

  // 统一节点形态：text 为 Markdown 正文；start/end 为毫秒时间戳；progress 0–100。
  function normalizePlan(raw, depth) {
    if (!raw || typeof raw !== 'object' || (depth || 0) > 12) return null;
    const text = typeof raw.text === 'string' ? raw.text.replace(/\r\n?/g, '\n') : '';
    // 文件精度到秒：入库即截断毫秒，保证「写盘 → 读回」逐字节等价。
    let start = Number.isFinite(raw.start) ? Math.floor(raw.start / 1000) * 1000 : null;
    let end = Number.isFinite(raw.end) ? Math.floor(raw.end / 1000) * 1000 : null;
    if (start !== null && end !== null && end < start) {
      const swap = start;
      start = end;
      end = swap;
    }
    const children = (Array.isArray(raw.children) ? raw.children : [])
      .map(function (child) { return normalizePlan(child, (depth || 0) + 1); })
      .filter(Boolean);
    if (!text.trim() && start === null && end === null && !children.length) return null;
    return {
      text: text,
      start: start,
      end: end,
      progress: clampProgress(raw.progress),
      children: children
    };
  }

  function normalizePlanList(list) {
    return (Array.isArray(list) ? list : [])
      .map(function (item) { return normalizePlan(item, 0); })
      .filter(Boolean);
  }

  // 状态行的三种写法 → 0–100；不识别时按 0。
  function parseStatus(text) {
    const value = String(text || '').trim();
    if (value === '已完成') return 100;
    if (value === '未开始') return 0;
    const match = /^(\d{1,3})\s*%$/.exec(value);
    return match ? clampProgress(match[1]) : 0;
  }

  function statusLabel(progress) {
    if (progress >= 100) return '已完成';
    if (progress <= 0) return '未开始';
    return progress + '%';
  }

  const ESCAPE_BODY = /^\s*-\s*(开始|结束|状态|阶段)：/;

  function unescapeLine(line) {
    if (line.charAt(0) !== '\\') return line;
    const rest = line.slice(1);
    const head = rest.charAt(0);
    if (head === '\\' || head === '#' || ESCAPE_BODY.test(rest)) return rest;
    return line;
  }

  function escapeLine(line) {
    const first = line.charAt(0);
    if (first === '\\' || first === '#') return '\\' + line;
    // 只转义可能被误认成元信息/阶段结构的列表行（含缩进变体）；
    // 普通任务列表原样保留，md 可读。
    if (ESCAPE_BODY.test(line)) return '\\' + line;
    return line;
  }

  function trimBlank(lines) {
    let start = 0;
    let end = lines.length;
    while (start < end && !lines[start].trim()) start += 1;
    while (end > start && !lines[end - 1].trim()) end -= 1;
    return lines.slice(start, end);
  }

  /* ---- 解析：lines 为「## 计划」章节内的原始行 ---- */

  function parsePlans(lines) {
    let index = 0;
    const total = lines.length;

    function skipBlank() {
      while (index < total && !lines[index].trim()) index += 1;
    }

    // 精确缩进的结构行匹配：前缀必须是恰好 indent 个空格 + '-'。
    function metaAt(line, indent, name) {
      if (line.length <= indent || line.charAt(indent) !== '-') return null;
      for (let i = 0; i < indent; i += 1) {
        if (line.charAt(i) !== ' ') return null;
      }
      const match = /^-\s*(.+?)\s*$/.exec(line.slice(indent));
      if (!match) return null;
      const value = match[1];
      if (value.slice(0, name.length + 1) !== name + '：') return null;
      return value.slice(name.length + 1).trim();
    }

    function childMarkAt(line, indent) {
      if (line.length <= indent || line.charAt(indent) !== '-') return false;
      for (let i = 0; i < indent; i += 1) {
        if (line.charAt(i) !== ' ') return false;
      }
      return /^-\s*阶段：\s*$/.test(line.slice(indent));
    }

    // 一个计划块：可选的三行元信息 + 空行 + 正文 + 若干缩进「- 阶段：」子块。
    function parseBlock(depth) {
      skipBlank();
      if (index >= total || depth > 12) return null;
      const indent = depth * 2;
      const node = { text: '', start: null, end: null, progress: 0, children: [] };
      let sawMeta = false;
      while (index < total) {
        const line = lines[index];
        let value = metaAt(line, indent, '开始');
        if (value !== null) {
          node.start = parseTime(value);
          sawMeta = true;
          index += 1;
          continue;
        }
        value = metaAt(line, indent, '结束');
        if (value !== null) {
          node.end = parseTime(value);
          sawMeta = true;
          index += 1;
          continue;
        }
        value = metaAt(line, indent, '状态');
        if (value !== null) {
          node.progress = parseStatus(value);
          sawMeta = true;
          index += 1;
          continue;
        }
        break;
      }
      if (sawMeta) skipBlank();
      // 正文：直到任意缩进的结构行（子阶段标记 / 下一个块的元信息）。
      const body = [];
      let fence = '';
      while (index < total) {
        const line = lines[index];
        const fenceMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line);
        if (fenceMatch) {
          const mark = fenceMatch[1].charAt(0);
          if (!fence) fence = mark;
          else if (mark === fence) fence = '';
          body.push(line);
          index += 1;
          continue;
        }
        if (!fence) {
          if (STRUCT_ANY.test(line)) break;
          if (!line.trim()) {
            // 空行后看下一非空行：结构行则正文结束，否则空行属于正文。
            let peek = index + 1;
            while (peek < total && !lines[peek].trim()) peek += 1;
            if (peek >= total || STRUCT_ANY.test(lines[peek])) {
              index = peek;
              break;
            }
            body.push(line);
            index += 1;
            continue;
          }
        }
        body.push(line);
        index += 1;
      }
      node.text = trimBlank(body).map(unescapeLine).join('\n');
      // 子阶段：只认「本层 + 1」缩进的阶段标记；更浅的标记交还给上层。
      while (index < total && childMarkAt(lines[index], indent + 2)) {
        index += 1;
        const child = parseBlock(depth + 1);
        if (child) node.children.push(child);
        else break;
      }
      return normalizePlan(node, depth);
    }

    const plans = [];
    while (index < total) {
      const before = index;
      const node = parseBlock(0);
      if (node) plans.push(node);
      if (index === before) index += 1; // 防死循环：无法消费的行直接跳过
    }
    return plans;
  }

  /* ---- 生成 ---- */

  function pushBlock(out, node, depth) {
    const indent = '  '.repeat(depth);
    if (depth > 0) out.push(indent + '- 阶段：');
    if (node.start !== null) out.push(indent + '- 开始：' + formatTime(node.start));
    if (node.end !== null) out.push(indent + '- 结束：' + formatTime(node.end));
    out.push(indent + '- 状态：' + statusLabel(node.progress));
    const text = String(node.text || '').replace(/\r\n?/g, '\n').replace(/\n+$/, '');
    if (text.trim()) {
      out.push('');
      // 正文顶格：缩进只表达结构层级，不改变 Markdown 语义。
      text.split('\n').forEach(function (line) { out.push(escapeLine(line)); });
    }
    (node.children || []).forEach(function (child) {
      out.push('');
      pushBlock(out, child, depth + 1);
    });
  }

  function buildPlanLines(plans) {
    const out = [];
    normalizePlanList(plans).forEach(function (node) {
      // 每个顶层块前都留空行：与上一个块的结构序列明确断开。
      out.push('');
      pushBlock(out, node, 0);
    });
    return out;
  }

  /* ---- 展示辅助 ---- */

  // 倒计时文案：未开始（还没到开始时间）/ 剩余 / 已超时 / 已完成。
  function countdownInfo(node, now) {
    const ts = Number.isFinite(now) ? now : Date.now();
    if (node.progress >= 100) return { kind: 'done', text: '已完成' };
    if (node.start !== null && ts < node.start) {
      return { kind: 'pending', text: '未开始 · ' + humanDuration(node.start - ts) + '后开始' };
    }
    if (node.end === null) {
      return { kind: 'open', text: node.progress > 0 ? '完成度 ' + node.progress + '%' : '进行中' };
    }
    const left = node.end - ts;
    if (left >= 0) return { kind: 'running', text: '剩余 ' + humanDuration(left) };
    return { kind: 'overdue', text: '已超时 ' + humanDuration(-left) };
  }

  function humanDuration(ms) {
    let seconds = Math.max(0, Math.floor(ms / 1000));
    const days = Math.floor(seconds / 86400);
    seconds -= days * 86400;
    const hours = Math.floor(seconds / 3600);
    seconds -= hours * 3600;
    const minutes = Math.floor(seconds / 60);
    seconds -= minutes * 60;
    if (days > 0) return days + ' 天 ' + hours + ' 小时';
    if (hours > 0) return hours + ' 小时 ' + minutes + ' 分';
    if (minutes > 0) return minutes + ' 分 ' + seconds + ' 秒';
    return seconds + ' 秒';
  }

  // 时长输入（数量 + 单位）→ 毫秒。
  const UNIT_MS = {
    second: 1000,
    minute: 60000,
    hour: 3600000,
    day: 86400000,
    week: 604800000,
    month: 30 * 86400000,
    year: 365 * 86400000
  };

  function durationMs(amount, unit) {
    const num = Number(amount);
    if (!Number.isFinite(num) || num <= 0) return 0;
    return Math.round(num * (UNIT_MS[unit] || UNIT_MS.day));
  }

  return {
    parseTime: parseTime,
    formatTime: formatTime,
    normalizePlan: normalizePlan,
    normalizePlanList: normalizePlanList,
    parseStatus: parseStatus,
    statusLabel: statusLabel,
    parsePlans: parsePlans,
    buildPlanLines: buildPlanLines,
    countdownInfo: countdownInfo,
    humanDuration: humanDuration,
    durationMs: durationMs
  };
});
