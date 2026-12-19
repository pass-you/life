/* Fushi 沉浸学习数据的 Markdown 块格式：解析（导入）与生成（保存）。
 *
 * 「## Fushi」章节：
 *   - 设置：font=18 · mode=paginated · writing=auto · daily=20 · tts=1 · pause=0 · layout=grid · rail=0 · anki=… · deck=… · model=…
 *   - 打卡：2026-12-18 · 新2 复5 查10 读30 看15
 *   ### 词典 / 视频 / 有声 / 漫画 / 音乐 / 游戏 / 历史 / 收藏 / 卡片 / 划线
 *
 * 书籍本体与进度复用「读书」模块（state.books / BookLocal），这里不重复存书目。
 * 视频 / 有声 / 漫画 / 音乐 / 词典文件存 .ebooks 库（哈希命名，不进 git）；
 * 卡片 SM-2 字段与语言学习同口径（ef · reps · iv · due），due 只存日期，写盘 → 读回逐字节等价。
 * 旧版 10 字段卡片行（无牌组）读回时牌组归 Default，写出时补第 11 字段。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.FushiRecord = api;
})(typeof window !== 'undefined' ? window : null, function () {
  'use strict';

  const HASH_RE = /^[0-9a-f]{16}$/;
  const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  const VIDEO_EXTS = ['mp4', 'webm', 'mov', 'm4v', 'mkv'];
  const AUDIO_EXTS = ['mp3', 'm4a', 'aac', 'flac', 'ogg', 'opus', 'wav', 'webm'];
  const SUB_EXTS = ['srt', 'vtt', 'ass'];
  const MANGA_EXTS = ['cbz', 'zip'];
  const DEFAULT_PREFS = {
    font: 18, mode: 'paginated', writing: 'auto', daily: 20,
    tts: true, pause: false, layout: 'grid', rail: false,
    anki: '', deck: 'Fushi', model: 'Basic'
  };
  const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

  function pad2(value) { return String(value).padStart(2, '0'); }

  function dayKey(ms) {
    const d = new Date(ms);
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  }

  // 纯算术日期校验（含闰年），与 lang-record 同规则：几千行解析不构造 Date。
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

  // 行内文本清洗：压空白、去分隔符 ' · '（换成无空格 '·'，写盘 → 读回无损）。
  function lineText(value, max) {
    return String(value == null ? '' : value)
      .replace(/\s*·\s*/g, '·').replace(/\s+/g, ' ').trim().slice(0, max || 200);
  }

  function clampInt(value, min, max, fallback) {
    const num = Number(value);
    if (!Number.isFinite(num)) return fallback;
    return Math.min(max, Math.max(min, Math.round(num)));
  }

  function httpUrl(value) {
    const text = typeof value === 'string' ? value.trim() : '';
    if (!text || text.length > 200 || !/^https?:\/\/\S+$/i.test(text)) return '';
    return text;
  }

  function normalizePrefs(raw) {
    const p = raw && typeof raw === 'object' ? raw : {};
    return {
      font: clampInt(p.font, 12, 32, DEFAULT_PREFS.font),
      mode: p.mode === 'scrolled' ? 'scrolled' : 'paginated',
      writing: p.writing === 'vertical' || p.writing === 'horizontal' ? p.writing : 'auto',
      daily: clampInt(p.daily, 0, 200, DEFAULT_PREFS.daily),
      tts: p.tts === false || p.tts === 0 ? false : true,
      pause: p.pause === true || p.pause === 1 ? true : false,
      layout: p.layout === 'list' || p.layout === 'compact' ? p.layout : 'grid',
      rail: p.rail === true || p.rail === 1 ? true : false,
      anki: httpUrl(p.anki),
      deck: lineText(p.deck, 60) || DEFAULT_PREFS.deck,
      model: lineText(p.model, 60) || DEFAULT_PREFS.model
    };
  }

  function emptyData() {
    return {
      prefs: normalizePrefs(null), days: {}, dicts: [],
      videos: [], audio: [], manga: [], music: [], games: [],
      history: [], favs: [], cards: {}, marks: []
    };
  }

  /* ---------------- 各条目规范化 ---------------- */

  function normalizeDict(raw) {
    const d = raw && typeof raw === 'object' ? raw : {};
    const name = lineText(d.name, 100);
    if (!name || !HASH_RE.test(d.hash || '')) return null;
    return {
      name: name, hash: d.hash,
      entries: clampInt(d.entries, 0, 9999999, 0),
      added: validDay(d.added || '') ? d.added : ''
    };
  }

  function subFileName(value) {
    const text = String(value || '');
    const match = /^([0-9a-f]{16})\.(srt|vtt|ass)$/.exec(text);
    return match ? text : '';
  }

  function normalizeVideo(raw) {
    const v = raw && typeof raw === 'object' ? raw : {};
    const ext = String(v.ext || '').toLowerCase();
    const title = lineText(v.title, 200);
    if (!title || !HASH_RE.test(v.hash || '') || VIDEO_EXTS.indexOf(ext) < 0) return null;
    return {
      hash: v.hash, ext: ext, title: title,
      size: clampInt(v.size, 0, Number.MAX_SAFE_INTEGER, 0),
      sub: subFileName(v.sub),
      series: lineText(v.series, 120),
      offset: clampInt(v.offset, -600000, 600000, 0),
      progress: clampInt(v.progress, 0, 999999, 0),
      added: validDay(v.added || '') ? v.added : ''
    };
  }

  function normalizeCues(raw) {
    const out = [];
    const seen = {};
    (Array.isArray(raw) ? raw : []).forEach(function (cue) {
      if (!cue || typeof cue !== 'object') return;
      const t = Number(cue.t);
      const c = typeof cue.c === 'string' ? cue.c : '';
      if (!Number.isFinite(t) || t < 0 || t > 864000) return;
      if (!c || c.length > 400 || c.indexOf(' · ') >= 0) return;
      const key = t.toFixed(2);
      if (seen[key]) return;
      seen[key] = true;
      out.push({ t: Math.round(t * 100) / 100, c: c });
    });
    out.sort(function (a, b) { return a.t - b.t; });
    return out.slice(0, 2000);
  }

  function normalizeAudio(raw) {
    const a = raw && typeof raw === 'object' ? raw : {};
    const ext = String(a.ext || '').toLowerCase();
    const title = lineText(a.title, 200);
    if (!title || !HASH_RE.test(a.hash || '') || AUDIO_EXTS.indexOf(ext) < 0) return null;
    return {
      hash: a.hash, ext: ext, title: title,
      book: HASH_RE.test(a.book || '') ? a.book : '',
      cues: normalizeCues(a.cues),
      added: validDay(a.added || '') ? a.added : ''
    };
  }

  function normalizeManga(raw) {
    const m = raw && typeof raw === 'object' ? raw : {};
    const ext = String(m.ext || '').toLowerCase();
    const title = lineText(m.title, 200);
    if (!title || !HASH_RE.test(m.hash || '') || MANGA_EXTS.indexOf(ext) < 0) return null;
    return {
      hash: m.hash, ext: ext, title: title,
      pages: clampInt(m.pages, 0, 99999, 0),
      progress: clampInt(m.progress, 0, 100, 0),
      added: validDay(m.added || '') ? m.added : ''
    };
  }

  function normalizeTrack(raw) {
    const t = raw && typeof raw === 'object' ? raw : {};
    const ext = String(t.ext || '').toLowerCase();
    const title = lineText(t.title, 200);
    if (!title || !HASH_RE.test(t.hash || '') || AUDIO_EXTS.indexOf(ext) < 0) return null;
    return {
      hash: t.hash, ext: ext, title: title,
      artist: lineText(t.artist, 120),
      album: lineText(t.album, 120),
      lrc: /^([0-9a-f]{16})\.lrc$/.test(String(t.lrc || '')) ? t.lrc : '',
      added: validDay(t.added || '') ? t.added : ''
    };
  }

  function normalizeGame(raw) {
    const g = raw && typeof raw === 'object' ? raw : {};
    const title = lineText(g.title, 200);
    if (!title || !HASH_RE.test(g.hash || '')) return null;
    return {
      hash: g.hash, title: title,
      minutes: clampInt(g.minutes, 0, 9999999, 0),
      last: validDay(g.last || '') ? g.last : '',
      added: validDay(g.added || '') ? g.added : ''
    };
  }

  function normalizeHistory(raw) {
    const h = raw && typeof raw === 'object' ? raw : {};
    const t = lineText(h.t, 60);
    if (!t) return null;
    return { t: t, d: validDay(h.d || '') ? h.d : '' };
  }

  function normalizeFav(raw) {
    const f = raw && typeof raw === 'object' ? raw : {};
    const w = lineText(f.w, 60);
    if (!w) return null;
    return { w: w, r: lineText(f.r, 60), d: validDay(f.d || '') ? f.d : '' };
  }

  // 卡片 id：word|reading；先按行内规则清洗，' · ' 换成 '·'，写盘 → 读回无损。
  function cardId(word, reading) {
    return lineText(word, 60) + '|' + lineText(reading, 60);
  }

  // SM-2 卡片：ef/reps/iv/due 与 lang-record 同口径；语境句 / 译文 / 来源 / 牌组随行保存。
  function normalizeCard(raw) {
    const c = raw && typeof raw === 'object' ? raw : {};
    const ef = Number(c.ef); const reps = Number(c.reps);
    const iv = Number(c.iv); const due = String(c.due || '');
    if (!Number.isFinite(ef) || ef < 1.3 || ef > 3) return null;
    if (!Number.isInteger(reps) || reps < 0 || reps > 999) return null;
    if (!Number.isInteger(iv) || iv < 0 || iv > 36500) return null;
    if (!validDay(due)) return null;
    return {
      ef: Math.round(ef * 100) / 100, reps: reps, iv: iv, due: due,
      s: lineText(c.s, 300), tr: lineText(c.tr, 300),
      src: lineText(c.src, 120),
      deck: lineText(c.deck, 60) || 'Default',
      added: validDay(c.added || '') ? c.added : ''
    };
  }

  function normalizeMark(raw) {
    const m = raw && typeof raw === 'object' ? raw : {};
    const cfi = String(m.cfi || '');
    if (!HASH_RE.test(m.book || '') || !cfi || cfi.length > 400 ||
        cfi.indexOf('epubcfi(') !== 0 || cfi.indexOf(' · ') >= 0) return null;
    return {
      book: m.book, cfi: cfi,
      text: lineText(m.text, 300), note: lineText(m.note, 200),
      added: validDay(m.added || '') ? m.added : ''
    };
  }

  function uniqueBy(list, keyFn, normalize) {
    const byKey = new Map();
    (Array.isArray(list) ? list : []).forEach(function (raw) {
      const item = normalize(raw);
      if (!item) return;
      const key = keyFn(item);
      const hit = byKey.get(key);
      if (!hit) { byKey.set(key, item); return; }
      // 同键合并：保留更完整的一条（字段空缺互补）。
      Object.keys(item).forEach(function (field) {
        if (!hit[field] && item[field]) hit[field] = item[field];
      });
    });
    return Array.from(byKey.values());
  }

  function normalizeData(raw) {
    const data = emptyData();
    if (!raw || typeof raw !== 'object') return data;
    data.prefs = normalizePrefs(raw.prefs);
    if (raw.days && typeof raw.days === 'object') {
      Object.keys(raw.days).forEach(function (day) {
        if (!validDay(day)) return;
        const rec = raw.days[day] || {};
        const n = clampInt(rec.n, 0, 99999, 0);
        const r = clampInt(rec.r, 0, 99999, 0);
        const l = clampInt(rec.l, 0, 99999, 0);
        const m = clampInt(rec.m, 0, 1440, 0);
        const w = clampInt(rec.w, 0, 1440, 0);
        if (n || r || l || m || w) data.days[day] = { n: n, r: r, l: l, m: m, w: w };
      });
    }
    data.dicts = uniqueBy(raw.dicts, function (d) { return d.hash; }, normalizeDict);
    data.videos = uniqueBy(raw.videos, function (v) { return v.hash; }, normalizeVideo);
    data.audio = uniqueBy(raw.audio, function (a) { return a.hash; }, normalizeAudio);
    data.manga = uniqueBy(raw.manga, function (m) { return m.hash; }, normalizeManga);
    data.music = uniqueBy(raw.music, function (t) { return t.hash; }, normalizeTrack);
    data.games = uniqueBy(raw.games, function (g) { return g.hash; }, normalizeGame);
    data.history = uniqueBy(raw.history, function (h) { return h.t; }, normalizeHistory).slice(0, 200);
    data.favs = uniqueBy(raw.favs, function (f) { return f.w + '|' + f.r; }, normalizeFav).slice(0, 500);
    data.marks = uniqueBy(raw.marks, function (m) { return m.book + '|' + m.cfi; }, normalizeMark)
      .slice(0, 5000);
    if (raw.cards && typeof raw.cards === 'object') {
      const ids = Object.keys(raw.cards).slice(0, 20000);
      ids.forEach(function (id) {
        if (!id || id.length > 120 || id.indexOf(' · ') >= 0) return;
        const sep = id.indexOf('|');
        if (sep <= 0) return;
        const card = normalizeCard(raw.cards[id]);
        if (card) data.cards[id] = card;
      });
    }
    return data;
  }

  /* ---------------- 生成 ---------------- */

  function buildFushiLines(data) {
    const norm = normalizeData(data);
    const parts = [];
    const p = norm.prefs;
    const prefBits = [
      'font=' + p.font, 'mode=' + p.mode, 'writing=' + p.writing,
      'daily=' + p.daily, 'tts=' + (p.tts ? 1 : 0), 'pause=' + (p.pause ? 1 : 0),
      'layout=' + p.layout, 'rail=' + (p.rail ? 1 : 0)
    ];
    if (p.anki) prefBits.push('anki=' + p.anki);
    if (p.deck !== DEFAULT_PREFS.deck) prefBits.push('deck=' + p.deck);
    if (p.model !== DEFAULT_PREFS.model) prefBits.push('model=' + p.model);
    parts.push('- 设置：' + prefBits.join(' · '));
    Object.keys(norm.days).sort().forEach(function (day) {
      const rec = norm.days[day];
      let line = '- 打卡：' + day + ' · 新' + rec.n + ' 复' + rec.r + ' 查' + rec.l;
      if (rec.m) line += ' 读' + rec.m;
      if (rec.w) line += ' 看' + rec.w;
      parts.push(line);
    });
    if (norm.dicts.length) {
      parts.push('', '### 词典', '');
      norm.dicts.forEach(function (d) {
        parts.push('- ' + d.name + ' · hash=' + d.hash + ' · entries=' + d.entries +
          (d.added ? ' · ' + d.added : ''));
      });
    }
    if (norm.videos.length) {
      parts.push('', '### 视频', '');
      norm.videos.forEach(function (v) {
        const bits = ['- ' + v.title, 'hash=' + v.hash, '格式=' + v.ext, '大小=' + v.size];
        if (v.sub) bits.push('字幕=' + v.sub);
        if (v.series) bits.push('系列=' + v.series);
        if (v.offset) bits.push('偏移=' + v.offset);
        if (v.progress) bits.push('进度=' + v.progress);
        if (v.added) bits.push(v.added);
        parts.push(bits.join(' · '));
      });
    }
    if (norm.audio.length) {
      parts.push('', '### 有声', '');
      norm.audio.forEach(function (a) {
        const bits = ['- ' + a.title, 'hash=' + a.hash, '格式=' + a.ext];
        if (a.book) bits.push('book=' + a.book);
        if (a.added) bits.push(a.added);
        parts.push(bits.join(' · '));
        if (a.cues.length) {
          parts.push('- 同步：' + a.hash + ' · ' + JSON.stringify(a.cues));
        }
      });
    }
    if (norm.manga.length) {
      parts.push('', '### 漫画', '');
      norm.manga.forEach(function (m) {
        const bits = ['- ' + m.title, 'hash=' + m.hash, '格式=' + m.ext, '页数=' + m.pages];
        if (m.progress) bits.push('进度=' + m.progress);
        if (m.added) bits.push(m.added);
        parts.push(bits.join(' · '));
      });
    }
    if (norm.music.length) {
      parts.push('', '### 音乐', '');
      norm.music.forEach(function (t) {
        const bits = ['- ' + t.title, 'hash=' + t.hash, '格式=' + t.ext];
        if (t.artist) bits.push('歌手=' + t.artist);
        if (t.album) bits.push('专辑=' + t.album);
        if (t.lrc) bits.push('歌词=' + t.lrc);
        if (t.added) bits.push(t.added);
        parts.push(bits.join(' · '));
      });
    }
    if (norm.games.length) {
      parts.push('', '### 游戏', '');
      norm.games.forEach(function (g) {
        const bits = ['- ' + g.title, 'hash=' + g.hash, '时长=' + g.minutes];
        if (g.last) bits.push('最近=' + g.last);
        if (g.added) bits.push(g.added);
        parts.push(bits.join(' · '));
      });
    }
    if (norm.history.length) {
      parts.push('', '### 历史', '');
      norm.history.forEach(function (h) {
        parts.push('- ' + h.t + (h.d ? ' · ' + h.d : ''));
      });
    }
    if (norm.favs.length) {
      parts.push('', '### 收藏', '');
      norm.favs.forEach(function (f) {
        parts.push('- ' + [f.w, f.r, f.d].join(' · '));
      });
    }
    const cardIds = Object.keys(norm.cards).sort();
    if (cardIds.length) {
      parts.push('', '### 卡片', '');
      cardIds.forEach(function (id) {
        const c = norm.cards[id];
        const sep = id.indexOf('|');
        const word = id.slice(0, sep);
        const reading = id.slice(sep + 1);
        parts.push('- ' + [word, reading, c.ef.toFixed(2), c.reps, c.iv, c.due,
          c.s, c.tr, c.src, c.added, c.deck].join(' · '));
      });
    }
    if (norm.marks.length) {
      parts.push('', '### 划线', '');
      norm.marks.forEach(function (m) {
        parts.push('- ' + [m.book, m.cfi, m.text, m.note, m.added].join(' · '));
      });
    }
    return parts;
  }

  /* ---------------- 解析 ---------------- */

  function parsePrefsLine(text) {
    const prefs = {};
    text.split('·').forEach(function (bit) {
      const match = /^\s*(font|mode|writing|daily|tts|pause|layout|rail|anki|deck|model)\s*=\s*(.+?)\s*$/.exec(bit);
      if (!match) return;
      const key = match[1]; const value = match[2];
      if (key === 'tts' || key === 'pause' || key === 'rail') prefs[key] = value === '1';
      else if (key === 'font' || key === 'daily') prefs[key] = Number(value);
      else prefs[key] = value;
    });
    return prefs;
  }

  function parseMediaLine(text, exts) {
    const parts = text.split(/\s+·\s+/).map(function (part) { return part.trim(); });
    const item = { title: '', hash: '', ext: '', size: 0, sub: '', offset: 0, progress: 0, book: '', added: '', series: '', pages: 0, artist: '', album: '', lrc: '', minutes: 0, last: '' };
    parts.forEach(function (part, index) {
      const tagged = /^(hash|格式|大小|字幕|偏移|进度|book|系列|页数|歌手|专辑|歌词|时长|最近)=(.+)$/.exec(part);
      if (tagged) {
        const value = tagged[2];
        const key = tagged[1];
        if (key === 'hash') item.hash = value.toLowerCase();
        else if (key === '格式') item.ext = value.toLowerCase();
        else if (key === '大小') item.size = Number(value);
        else if (key === '字幕') item.sub = value;
        else if (key === '偏移') item.offset = Number(value);
        else if (key === '进度') item.progress = Number(value);
        else if (key === 'book') item.book = value.toLowerCase();
        else if (key === '系列') item.series = value;
        else if (key === '页数') item.pages = Number(value);
        else if (key === '歌手') item.artist = value;
        else if (key === '专辑') item.album = value;
        else if (key === '歌词') item.lrc = value;
        else if (key === '时长') item.minutes = Number(value);
        else if (key === '最近') item.last = value;
        return;
      }
      if (validDay(part)) { item.added = part; return; }
      if (index === 0 && !item.title) item.title = part;
    });
    if (exts.indexOf(item.ext) < 0) return null;
    return item;
  }

  function parseFushi(lines) {
    const data = emptyData();
    const pendingCues = {}; // 同步行可能先于条目行到达：先挂临时表，条目行解析后合并。
    let section = null;
    const seenCards = {};
    (lines || []).forEach(function (line) {
      const first = line.charCodeAt(0);
      if (first === 35) {
        const match = /^###\s*(词典|视频|有声|漫画|音乐|游戏|历史|收藏|卡片|划线)\s*$/.exec(line);
        section = match ? match[1] : null;
        return;
      }
      if (first !== 45) return;
      // 行尾空字段（卡片/划线）依赖尾部 ' · ' 分隔符：只去行首空白，不 trim 尾部。
      const rawText = line.slice(1).replace(/^\s+/, '');
      const text = rawText.trim();
      if (!text) return;
      if (text.indexOf('设置：') === 0) {
        data.prefs = normalizePrefs(parsePrefsLine(text.slice(3)));
        return;
      }
      if (text.indexOf('打卡：') === 0) {
        const match = /^打卡：\s*(\d{4}-\d{2}-\d{2})\s*·\s*新(\d{1,5})\s*复(\d{1,5})\s*查(\d{1,5})(?:\s*读(\d{1,4}))?(?:\s*看(\d{1,4}))?\s*$/.exec(text);
        if (match && validDay(match[1])) {
          const n = Number(match[2]); const r = Number(match[3]); const l = Number(match[4]);
          const m = Number(match[5] || 0); const w = Number(match[6] || 0);
          if (n || r || l || m || w) data.days[match[1]] = { n: n, r: r, l: l, m: m, w: w };
        }
        return;
      }
      if (text.indexOf('同步：') === 0) {
        const sep = text.indexOf(' · ');
        if (sep < 0) return;
        const hash = text.slice(3, sep).trim();
        if (!HASH_RE.test(hash)) return;
        let cues = null;
        try { cues = JSON.parse(text.slice(sep + 3)); } catch (err) { return; }
        const hit = data.audio.filter(function (a) { return a.hash === hash; })[0];
        if (hit) hit.cues = normalizeCues(cues);
        else pendingCues[hash] = normalizeCues(cues);
        return;
      }
      if (section === '词典') {
        const parts = text.split(/\s+·\s+/);
        const item = { name: parts[0] || '', hash: '', entries: 0, added: '' };
        parts.forEach(function (part) {
          const tagged = /^(hash|entries)=(.+)$/.exec(part);
          if (tagged) {
            if (tagged[1] === 'hash') item.hash = tagged[2].toLowerCase();
            else item.entries = Number(tagged[2]);
          } else if (validDay(part)) item.added = part;
        });
        const clean = normalizeDict(item);
        if (clean) data.dicts.push(clean);
        return;
      }
      if (section === '视频') {
        const item = parseMediaLine(text, VIDEO_EXTS);
        const clean = item && normalizeVideo(item);
        if (clean) data.videos.push(clean);
        return;
      }
      if (section === '有声') {
        const item = parseMediaLine(text, AUDIO_EXTS);
        const clean = item && normalizeAudio(item);
        if (clean) {
          if (pendingCues[clean.hash]) {
            clean.cues = pendingCues[clean.hash];
            delete pendingCues[clean.hash];
          }
          data.audio.push(clean);
        }
        return;
      }
      if (section === '漫画') {
        const item = parseMediaLine(text, MANGA_EXTS);
        const clean = item && normalizeManga(item);
        if (clean) data.manga.push(clean);
        return;
      }
      if (section === '音乐') {
        const item = parseMediaLine(text, AUDIO_EXTS);
        const clean = item && normalizeTrack(item);
        if (clean) data.music.push(clean);
        return;
      }
      if (section === '游戏') {
        const item = parseMediaLine(text, ['game']);
        // 游戏行无格式字段：parseMediaLine 要求 ext 命中，这里单独解析。
        const parts = text.split(/\s+·\s+/);
        const g = { title: parts[0] || '', hash: '', minutes: 0, last: '', added: '' };
        parts.forEach(function (part) {
          const tagged = /^(hash|时长|最近)=(.+)$/.exec(part);
          if (tagged) {
            if (tagged[1] === 'hash') g.hash = tagged[2].toLowerCase();
            else if (tagged[1] === '时长') g.minutes = Number(tagged[2]);
            else g.last = tagged[2];
          } else if (validDay(part)) g.added = part;
        });
        const cleanG = normalizeGame(g);
        if (cleanG) data.games.push(cleanG);
        void item;
        return;
      }
      if (section === '历史') {
        const parts = text.split(/\s+·\s+/);
        const clean = normalizeHistory({ t: parts[0] || '', d: parts[1] || '' });
        if (clean) data.history.push(clean);
        return;
      }
      if (section === '收藏') {
        const bits = rawText.split(' · ');
        if (bits.length !== 3) return;
        const clean = normalizeFav({ w: bits[0], r: bits[1], d: bits[2] });
        if (clean) data.favs.push(clean);
        return;
      }
      if (section === '卡片') {
        const bits = rawText.split(' · ');
        // 旧版 10 字段（无牌组）兼容：补 Default。
        if (bits.length !== 10 && bits.length !== 11) return;
        const word = bits[0]; const reading = bits[1];
        if (!word || word.length > 60 || reading.length > 60) return;
        const id = cardId(word, reading);
        if (id.length > 120 || seenCards[id]) return;
        const card = normalizeCard({
          ef: Number(bits[2]), reps: Number(bits[3]), iv: Number(bits[4]), due: bits[5],
          s: bits[6], tr: bits[7], src: bits[8], added: bits[9],
          deck: bits.length === 11 ? bits[10] : 'Default'
        });
        if (!card) return;
        seenCards[id] = true;
        data.cards[id] = card;
        return;
      }
      if (section === '划线') {
        const bits = rawText.split(' · ');
        if (bits.length !== 5) return;
        const mark = normalizeMark({ book: bits[0], cfi: bits[1], text: bits[2], note: bits[3], added: bits[4] });
        if (mark) data.marks.push(mark);
      }
    });
    return normalizeData(data);
  }

  function hasContent(data) {
    if (!data) return false;
    if (Object.keys(data.cards || {}).length) return true;
    if (Object.keys(data.days || {}).length) return true;
    if ((data.videos || []).length || (data.audio || []).length ||
        (data.manga || []).length || (data.music || []).length ||
        (data.games || []).length || (data.history || []).length ||
        (data.favs || []).length ||
        (data.marks || []).length || (data.dicts || []).length) return true;
    const p = data.prefs || {};
    const d = DEFAULT_PREFS;
    return Object.keys(d).some(function (key) { return p[key] !== d[key]; });
  }

  function dueCount(cards, todayKey, deck) {
    let count = 0;
    Object.keys(cards || {}).forEach(function (id) {
      const c = cards[id];
      if (deck && (c.deck || 'Default') !== deck) return;
      if (c.due <= todayKey) count += 1;
    });
    return count;
  }

  return {
    VIDEO_EXTS: VIDEO_EXTS,
    AUDIO_EXTS: AUDIO_EXTS,
    SUB_EXTS: SUB_EXTS,
    MANGA_EXTS: MANGA_EXTS,
    DEFAULT_PREFS: DEFAULT_PREFS,
    dayKey: dayKey,
    validDay: validDay,
    lineText: lineText,
    cardId: cardId,
    emptyData: emptyData,
    normalizePrefs: normalizePrefs,
    normalizeData: normalizeData,
    normalizeCard: normalizeCard,
    normalizeCues: normalizeCues,
    buildFushiLines: buildFushiLines,
    parseFushi: parseFushi,
    hasContent: hasContent,
    dueCount: dueCount
  };
});
