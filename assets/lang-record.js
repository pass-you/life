/* 语言学习进度的 Markdown 块格式：解析（导入）与生成（保存）。
 *
 * 「## 语言学习」章节：
 *   - 每日新词：ielts=20 · n2v=20 · n2k=10 · n2g=5
 *   - 打卡：2026-12-09 · 新20 · 复35
 *   ### ielts
 *   - ability · 2.50 · 3 · 12 · 2026-12-21
 *
 * 卡片行字段：id · 难度系数EF · 连续答对次数 · 间隔天数 · 到期日期。
 * id 对雅思是单词本身，N2 词汇/语法是 OpenJLPT 稳定 id，汉字是字本身。
 * SM-2 以「天」为粒度，due 只存日期，写盘 → 读回逐字节等价。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.LangRecord = api;
})(typeof window !== 'undefined' ? window : null, function () {
  'use strict';

  const BOOK_IDS = ['ielts', 'n2v', 'n2k', 'n2g'];
  const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  const DEFAULT_DAILY = { ielts: 20, n2v: 20, n2k: 10, n2g: 5 };

  function pad2(value) { return String(value).padStart(2, '0'); }

  function dayKey(ms) {
    const d = new Date(ms);
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  }

  const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

  // 纯算术校验（含闰年）：不构造 Date。几千张卡片逐行解析 / 每次保存规范化
  // 都要过这里，Date 分配曾是语言进度读写最大的单项开销。
  // y<100 拒收：与旧 Date 实现对齐（new Date(50,…) 落到 1950，旧版判非法）。
  function validDay(text) {
    if (!DATE_RE.test(text)) return false;
    const y = Number(text.slice(0, 4));
    const m = Number(text.slice(5, 7));
    const d = Number(text.slice(8, 10));
    if (y < 100 || m < 1 || m > 12 || d < 1) return false;
    let max = MONTH_DAYS[m - 1];
    if (m === 2 && ((y % 4 === 0 && y % 100 !== 0) || y % 400 === 0)) max = 29;
    return d <= max;
  }

  function clampDaily(value, fallback) {
    const num = Number(value);
    if (!Number.isFinite(num)) return fallback;
    return Math.min(200, Math.max(0, Math.round(num)));
  }

  function clampEf(value) {
    const num = Number(value);
    if (!Number.isFinite(num)) return 2.5;
    return Math.min(3, Math.max(1.3, Math.round(num * 100) / 100));
  }

  function emptyData() {
    return { daily: Object.assign({}, DEFAULT_DAILY), days: {}, cards: {} };
  }

  // 卡片 id 合法性：导入（parseLang）与保存（normalizeData）共用同一判定，
  // 防导入收下含分隔符 ' · ' 或过长的 id、下次落盘又被静默丢弃。
  function validCardId(id) {
    return !!id && id.indexOf(' · ') === -1 && id.length <= 120;
  }

  // 卡片记录形态：{ ef, reps, iv, due }；due 为 'YYYY-MM-DD'。
  // 已规范形态（本模块解析 / SM-2 产出的卡片）直接复用原对象：
  // 每次保存都要全量规范化几千张卡，逐张重建对象是无谓的分配。
  function normalizeCard(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const ef = raw.ef; const reps = raw.reps; const iv = raw.iv; const due = raw.due;
    if (typeof ef === 'number' && ef >= 1.3 && ef <= 3 && ef === Math.round(ef * 100) / 100 &&
        Number.isInteger(reps) && reps >= 0 && reps <= 999 &&
        Number.isInteger(iv) && iv >= 0 && iv <= 36500 &&
        typeof due === 'string' && validDay(due)) {
      return raw;
    }
    if (!validDay(String(due || ''))) return null;
    const nreps = Math.max(0, Math.min(999, Math.round(Number(reps) || 0)));
    const niv = Math.max(0, Math.min(36500, Math.round(Number(iv) || 0)));
    return { ef: clampEf(ef), reps: nreps, iv: niv, due: due };
  }

  function normalizeData(raw) {
    const data = emptyData();
    if (!raw || typeof raw !== 'object') return data;
    if (raw.daily && typeof raw.daily === 'object') {
      BOOK_IDS.forEach(function (id) {
        data.daily[id] = clampDaily(raw.daily[id], DEFAULT_DAILY[id]);
      });
    }
    if (raw.days && typeof raw.days === 'object') {
      Object.keys(raw.days).forEach(function (day) {
        if (!validDay(day)) return;
        const rec = raw.days[day] || {};
        const out = {};
        let total = 0;
        BOOK_IDS.forEach(function (book) {
          const cell = rec[book];
          if (!cell || typeof cell !== 'object') return;
          const n = Math.max(0, Math.min(99999, Math.round(Number(cell.n) || 0)));
          const r = Math.max(0, Math.min(99999, Math.round(Number(cell.r) || 0)));
          if (n || r) { out[book] = { n: n, r: r }; total += n + r; }
        });
        if (total) data.days[day] = out;
      });
    }
    if (raw.cards && typeof raw.cards === 'object') {
      BOOK_IDS.forEach(function (book) {
        const src = raw.cards[book];
        if (!src || typeof src !== 'object') return;
        const out = {};
        Object.keys(src).forEach(function (id) {
          if (!validCardId(id)) return;
          const card = normalizeCard(src[id]);
          if (card) out[id] = card;
        });
        if (Object.keys(out).length) data.cards[book] = out;
      });
    }
    return data;
  }

  /* ---------------- 生成 ---------------- */

  function buildLangLines(data) {
    const norm = normalizeData(data);
    const parts = [];
    const dailyBits = BOOK_IDS.map(function (id) { return id + '=' + norm.daily[id]; });
    parts.push('- 每日新词：' + dailyBits.join(' · '));
    const days = Object.keys(norm.days).sort();
    days.forEach(function (day) {
      const rec = norm.days[day];
      const bits = [];
      BOOK_IDS.forEach(function (book) {
        const cell = rec[book];
        if (cell) bits.push(book + ' 新' + cell.n + ' 复' + cell.r);
      });
      if (bits.length) parts.push('- 打卡：' + day + ' · ' + bits.join(' · '));
    });
    BOOK_IDS.forEach(function (book) {
      const cards = norm.cards[book];
      if (!cards) return;
      const ids = Object.keys(cards).sort();
      if (!ids.length) return;
      parts.push('', '### ' + book, '');
      ids.forEach(function (id) {
        const c = cards[id];
        parts.push('- ' + id + ' · ' + c.ef.toFixed(2) + ' · ' + c.reps + ' · ' + c.iv + ' · ' + c.due);
      });
    });
    return parts;
  }

  /* ---------------- 解析 ---------------- */

  function parseLang(lines) {
    const data = emptyData();
    let book = null;
    const seen = {};
    (lines || []).forEach(function (line) {
      // 廉价门槛：卡片行（占绝大多数）以「-」开头且不含标题/打卡标记，
      // 不必逐行跑 4 条正则。几千张卡的导入曾在这里花掉大半时间。
      const first = line.charCodeAt(0);
      if (first === 35) {
        const match = /^###\s*(ielts|n2v|n2k|n2g)\s*$/.exec(line);
        if (match) { book = match[1]; return; }
        // 未知子标题：终止当前书目归属，后续行不得误并入上一本书。
        if (/^#{2,3}\s/.test(line)) { book = null; return; }
        return;
      }
      if (first !== 45) return;
      let match = null;
      if (line.indexOf('每日新词：') !== -1) {
        match = /^-\s*每日新词：\s*(.+?)\s*$/.exec(line);
        if (match) {
          match[1].split('·').forEach(function (bit) {
            const kv = /^\s*(ielts|n2v|n2k|n2g)\s*=\s*(\d{1,3})\s*$/.exec(bit);
            if (kv) data.daily[kv[1]] = clampDaily(kv[2], DEFAULT_DAILY[kv[1]]);
          });
          return;
        }
      }
      if (line.indexOf('打卡：') !== -1) {
        match = /^-\s*打卡：\s*(\d{4}-\d{2}-\d{2})\s*·\s*(.+?)\s*$/.exec(line);
      }
      if (match && validDay(match[1])) {
        const day = match[1];
        match[2].split('·').forEach(function (bit) {
          const cell = /^\s*(ielts|n2v|n2k|n2g)\s*新(\d{1,5})\s*复(\d{1,5})\s*$/.exec(bit);
          if (!cell) return;
          const n = Number(cell[2]);
          const r = Number(cell[3]);
          if (!(n || r)) return;
          if (!data.days[day]) data.days[day] = {};
          data.days[day][cell[1]] = { n: n, r: r };
        });
        return;
      }
      if (!book) return;
      // 卡片行固定 5 段：id · EF · reps · iv · due。id 含分隔符 ' · ' 的行
      // 无法无损还原，与 normalizeData 同规则由 validCardId 拒收，防导入后落盘静默消失。
      // due 合法性由 normalizeCard 统一校验，这里不再重复 validDay。
      const bits = line.slice(1).trim().split(' · ');
      if (bits.length !== 5) return;
      const due = bits[4];
      const iv = Number(bits[3]);
      const reps = Number(bits[2]);
      const ef = Number(bits[1]);
      const id = bits[0];
      if (!validCardId(id) || !Number.isFinite(iv) || !Number.isFinite(reps) || !Number.isFinite(ef)) return;
      const card = normalizeCard({ ef: ef, reps: reps, iv: iv, due: due });
      if (!card) return;
      if (!data.cards[book]) { data.cards[book] = {}; seen[book] = {}; }
      if (seen[book][id]) return; // 重复行取首条
      seen[book][id] = true;
      data.cards[book][id] = card;
    });
    return data;
  }

  function cardCount(data) {
    let total = 0;
    BOOK_IDS.forEach(function (book) {
      const cards = data && data.cards && data.cards[book];
      if (cards) total += Object.keys(cards).length;
    });
    return total;
  }

  function hasContent(data) {
    return cardCount(data) > 0 || Object.keys((data && data.days) || {}).length > 0;
  }

  return {
    BOOK_IDS: BOOK_IDS,
    DEFAULT_DAILY: DEFAULT_DAILY,
    dayKey: dayKey,
    emptyData: emptyData,
    normalizeData: normalizeData,
    buildLangLines: buildLangLines,
    parseLang: parseLang,
    cardCount: cardCount,
    hasContent: hasContent
  };
});
