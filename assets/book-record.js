/* 读书模块：书架书目 + 想读/读过清单 + 书源的 Markdown 行格式（解析 / 生成），纯函数、node 可测。
 *
 * 「## 书架」每书一行：
 *   - 书名 · 作者 · hash=0123456789abcdef · 格式=epub · 大小=123456 · 进度=35% · 2026-12-11 · 封面=0123456789abcdef.jpg · 状态=读过 · 来源=https://…
 * hash 是文件内容 SHA-256 前 16 位，也是 <MD名>.ebooks/ 里的文件名（去重、跨设备认同）。
 * 「来源」是直链下载用过的 URL：换设备缺文件时凭它重新下载，链接失效不删行。
 * 可选 键=WR695233 / 键=OL82563W：与在线清单（想读/读过）认出同一本书。
 *
 * 「## 想读的书」「## 读过的书」每书一行（在线书目，与本地文件无关，仿电影清单）：
 *   - 书名 · 作者 · 键=WR695233 · 年份=1997 · 评分=9.3 · 2026-12-15 · 封面=https://… · 分类=科幻/小说 · 链接=https://…
 * 键 = 书源条目 id（WR=微信读书 bookId，OL=Open Library work id），跨设备认同；
 * 封面允许远程 URL（书架的「封面」只认本地哈希文件名，两者互不影响）。
 *
 * 「## 书源」每源一行（长期订阅，支持删源 / 清空，空时整章不写）：
 *   - 名称 · https://… · 类型=opds
 * 类型 opds（OPDS 目录订阅）或 直链（单本书下载地址）。同 URL 不重复入列。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.BookRecord = api;
})(typeof window !== 'undefined' ? window : null, function () {
  'use strict';

  const HASH_RE = /^[0-9a-f]{16}$/;
  const BOOK_EXTS = ['epub', 'pdf', 'mobi', 'azw3', 'fb2', 'cbz', 'txt', 'md'];
  const COVER_RE = /^[0-9a-f]{16}\.(jpg|png|webp)$/;
  const SOURCE_TYPES = ['opds', 'url'];
  const URL_MAX = 2048;
  // 在线书目键：WR + 微信读书数字 bookId，或 OL + Open Library work id。
  const KEY_RE = /^(?:WR\d{1,12}|OL[0-9A-Za-z]{1,20})$/;

  function cleanText(value) {
    return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  }

  // 写入 MD 前把「·」换成空格：分隔符不被内容打断，往返逐字稳定（电影同款口径）。
  function lineText(value) {
    return cleanText(value).replace(/\s*·\s*/g, ' ').replace(/\s+/g, ' ').trim();
  }

  function httpUrl(value) {
    const text = typeof value === 'string' ? value.trim() : '';
    if (!text || text.length > URL_MAX) return '';
    if (!/^https?:\/\/\S+$/i.test(text)) return '';
    return text;
  }

  function normalizeBookItem(item) {
    const raw = item && typeof item === 'object' ? item : {};
    const ext = String(raw.ext || '').toLowerCase();
    const cover = String(raw.cover || '');
    const progress = Number(raw.progress);
    const key = String(raw.key || '').trim();
    return {
      hash: HASH_RE.test(raw.hash || '') ? raw.hash : '',
      ext: BOOK_EXTS.indexOf(ext) >= 0 ? ext : '',
      title: cleanText(raw.title),
      author: cleanText(raw.author),
      size: Number.isFinite(raw.size) && raw.size > 0 ? Math.round(raw.size) : 0,
      // 粗进度 0-100 整数百分比；精确位置按设备存 localStorage，不进 MD。
      progress: Number.isFinite(progress) ? Math.max(0, Math.min(100, Math.round(progress))) : 0,
      added: /^\d{4}-\d{2}-\d{2}$/.test(raw.added || '') ? raw.added : '',
      cover: COVER_RE.test(cover) ? cover : '',
      status: raw.status === 'wish' || raw.status === 'read' ? raw.status : '',
      source: httpUrl(raw.source),
      key: KEY_RE.test(key) ? key : ''
    };
  }

  function bookFileName(item) {
    return item && item.hash && item.ext ? item.hash + '.' + item.ext : '';
  }

  function parseBookLine(line, fallbackDate) {
    const text = String(line || '').replace(/^\s*-\s*/, '').replace(/\s+$/, '');
    if (!text) return null;
    const parts = text.split(/\s+·\s+/).map(function (part) { return part.trim(); });
    const item = {
      hash: '', ext: '', title: '', author: '', size: 0, progress: 0,
      added: fallbackDate || '', cover: '', status: '', source: '', key: ''
    };
    // 带标签字段从后往前剥离；书名 / 作者里不会出现「xxx=」形态。
    for (let index = parts.length - 1; index >= 0; index -= 1) {
      const tagged = /^(hash|格式|大小|进度|封面|状态|来源|键)=(.+)$/.exec(parts[index]);
      if (!tagged) continue;
      const value = tagged[2].trim();
      if (tagged[1] === 'hash') item.hash = value.toLowerCase();
      else if (tagged[1] === '格式') item.ext = value.toLowerCase();
      else if (tagged[1] === '大小') item.size = Number(value) || 0;
      else if (tagged[1] === '进度') {
        const pct = /^(\d{1,3})%$/.exec(value);
        if (pct) item.progress = Number(pct[1]);
      } else if (tagged[1] === '封面') item.cover = value;
      else if (tagged[1] === '状态') {
        if (value === '想读') item.status = 'wish';
        else if (value === '读过') item.status = 'read';
      } else if (tagged[1] === '来源') item.source = value;
      else if (tagged[1] === '键') item.key = value;
      parts.splice(index, 1);
    }
    if (parts.length > 1 && /^\d{4}-\d{2}-\d{2}$/.test(parts[parts.length - 1])) item.added = parts.pop();
    // 剩两段以上时最后一段是作者（写入约定：作者可省略，书名不带「·」）。
    if (parts.length > 1) item.author = parts.pop();
    item.title = parts.join(' · ').trim();
    const clean = normalizeBookItem(item);
    // 缺 hash / 格式的行无法定位文件，属于坏行：跳过不崩，也不固化回 MD。
    if (!clean.title || !clean.hash || !clean.ext) return null;
    return clean;
  }

  // 同 hash 合并：保留更完整的一条，另一条只补空缺；进度取更大、日期取更早。
  function mergeBook(target, source) {
    if (!target || !source) return target;
    ['author', 'cover', 'source', 'key'].forEach(function (field) {
      if (!target[field] && source[field]) target[field] = source[field];
    });
    if (!target.size && source.size) target.size = source.size;
    if (source.progress > target.progress) target.progress = source.progress;
    if (source.status === 'read' || (!target.status && source.status)) target.status = source.status;
    if (source.added && (!target.added || source.added < target.added)) target.added = source.added;
    return target;
  }

  function uniqueBooks(list) {
    const out = [];
    const byHash = new Map();
    (Array.isArray(list) ? list : []).forEach(function (raw) {
      const item = normalizeBookItem(raw);
      if (!item.title || !item.hash || !item.ext) return;
      const hit = byHash.get(item.hash);
      if (hit) { mergeBook(hit, item); return; }
      byHash.set(item.hash, item);
      out.push(item);
    });
    return out;
  }

  function parseBookLines(value) {
    const items = [];
    String(value || '').split('\n').forEach(function (line) {
      if (!/^\s*-/.test(line)) return;
      const item = parseBookLine(line, '');
      if (item) items.push(item);
    });
    return uniqueBooks(items);
  }

  function bookRecordLine(item) {
    const clean = normalizeBookItem(item);
    const bits = [lineText(clean.title)];
    if (clean.author) bits.push(lineText(clean.author));
    bits.push('hash=' + clean.hash);
    bits.push('格式=' + clean.ext);
    if (clean.key) bits.push('键=' + clean.key);
    if (clean.size) bits.push('大小=' + clean.size);
    if (clean.progress) bits.push('进度=' + clean.progress + '%');
    if (clean.added) bits.push(clean.added);
    if (clean.cover) bits.push('封面=' + clean.cover);
    if (clean.status) bits.push('状态=' + (clean.status === 'wish' ? '想读' : '读过'));
    if (clean.source) bits.push('来源=' + clean.source);
    return '- ' + bits.join(' · ');
  }

  /* ---- 书源（长期保存，支持删除 / 清空） ---- */

  function normalizeBookSource(item) {
    const raw = item && typeof item === 'object' ? item : {};
    const type = String(raw.type || '').toLowerCase();
    return {
      name: cleanText(raw.name),
      url: httpUrl(raw.url),
      type: SOURCE_TYPES.indexOf(type) >= 0 ? type : 'opds'
    };
  }

  function parseSourceLine(line) {
    const text = String(line || '').replace(/^\s*-\s*/, '').replace(/\s+$/, '');
    if (!text) return null;
    const parts = text.split(/\s+·\s+/).map(function (part) { return part.trim(); });
    const item = { name: '', url: '', type: 'opds' };
    for (let index = parts.length - 1; index >= 0; index -= 1) {
      const tagged = /^类型=(.+)$/.exec(parts[index]);
      if (tagged) {
        const value = tagged[1].trim();
        if (value === 'opds') item.type = 'opds';
        else if (value === '直链') item.type = 'url';
        parts.splice(index, 1);
        continue;
      }
      // 行内第一个合法 http(s) URL 就是书源地址（名称可省略）。
      if (!item.url && /^https?:\/\/\S+$/i.test(parts[index])) {
        item.url = parts[index];
        parts.splice(index, 1);
      }
    }
    item.name = parts.join(' · ').trim();
    const clean = normalizeBookSource(item);
    if (!clean.url) return null;
    if (!clean.name) clean.name = clean.url;
    return clean;
  }

  // 去重按 URL；非法 URL、重复行、空行剔除——导入脏文件不会把垃圾固化回 MD。
  function uniqueSources(list) {
    const out = [];
    const seen = new Set();
    (Array.isArray(list) ? list : []).forEach(function (raw) {
      const item = normalizeBookSource(raw);
      if (!item.url || seen.has(item.url)) return;
      seen.add(item.url);
      if (!item.name) item.name = item.url;
      out.push(item);
    });
    return out;
  }

  function parseSourceLines(value) {
    const items = [];
    String(value || '').split('\n').forEach(function (line) {
      if (!/^\s*-/.test(line)) return;
      const item = parseSourceLine(line);
      if (item) items.push(item);
    });
    return uniqueSources(items);
  }

  function bookSourceLine(item) {
    const clean = normalizeBookSource(item);
    const bits = [];
    if (clean.name && clean.name !== clean.url) bits.push(lineText(clean.name));
    bits.push(clean.url);
    bits.push('类型=' + (clean.type === 'url' ? '直链' : 'opds'));
    return '- ' + bits.join(' · ');
  }

  /* ---- 想读 / 读过清单（在线书目，键必填；仿 film-record 口径） ---- */

  function normalizeBookMark(item) {
    const raw = item && typeof item === 'object' ? item : {};
    const id = String(raw.id || '').trim();
    const rating = Number(raw.rating);
    const genres = (Array.isArray(raw.genres) ? raw.genres : [])
      .map(function (value) { return cleanText(String(value == null ? '' : value)); })
      .filter(Boolean)
      .filter(function (value, index, list) { return list.indexOf(value) === index; })
      .slice(0, 4);
    return {
      id: KEY_RE.test(id) ? id : '',
      title: cleanText(raw.title),
      author: cleanText(raw.author),
      year: /^\d{4}$/.test(raw.year || '') ? String(raw.year) : '',
      rating: Number.isFinite(rating) && rating > 0 ? Math.round(rating * 10) / 10 : 0,
      cover: httpUrl(raw.cover),
      added: /^\d{4}-\d{2}-\d{2}$/.test(raw.added || '') ? raw.added : '',
      genres: genres,
      url: httpUrl(raw.url)
    };
  }

  function parseBookMarkLine(line, fallbackDate) {
    const text = String(line || '').replace(/^\s*-\s*/, '').replace(/\s+$/, '');
    if (!text) return null;
    const parts = text.split(/\s+·\s+/).map(function (part) { return part.trim(); });
    const item = { id: '', title: '', author: '', year: '', rating: 0, cover: '',
      added: fallbackDate || '', genres: [], url: '' };
    for (let index = parts.length - 1; index >= 0; index -= 1) {
      const tagged = /^(键|年份|评分|封面|分类|链接)=(.+)$/.exec(parts[index]);
      if (!tagged) continue;
      const value = tagged[2].trim();
      if (tagged[1] === '键') item.id = value;
      else if (tagged[1] === '年份') item.year = value;
      else if (tagged[1] === '评分') item.rating = Number(value) || 0;
      else if (tagged[1] === '封面') item.cover = value;
      else if (tagged[1] === '分类') item.genres = value.split('/');
      else if (tagged[1] === '链接') item.url = value;
      parts.splice(index, 1);
    }
    if (parts.length > 1 && /^\d{4}-\d{2}-\d{2}$/.test(parts[parts.length - 1])) item.added = parts.pop();
    if (parts.length > 1) item.author = parts.pop();
    item.title = parts.join(' · ').trim();
    const clean = normalizeBookMark(item);
    // 缺书名 / 键的行无法跨设备认同，属于坏行：跳过不崩，也不固化回 MD。
    if (!clean.title || !clean.id) return null;
    return clean;
  }

  // 同键合并：保留更完整的一条，另一条只补空缺；日期取更早。
  function mergeBookMark(target, source) {
    if (!target || !source) return target;
    ['author', 'year', 'cover', 'url'].forEach(function (field) {
      if (!target[field] && source[field]) target[field] = source[field];
    });
    if (!target.rating && source.rating) target.rating = source.rating;
    if (!(target.genres || []).length && (source.genres || []).length) target.genres = source.genres;
    if (source.added && (!target.added || source.added < target.added)) target.added = source.added;
    return target;
  }

  // 跨源同书宽松键：书名 + 作者都相同才认作同一本（作者缺失不做宽松合并，防误并）。
  function bookMarkTitleKey(item) {
    const title = cleanText(item.title).toLowerCase();
    const author = cleanText(item.author).toLowerCase();
    return title && author ? title + '\u0001' + author : '';
  }

  function uniqueBookMarks(list) {
    const out = [];
    const byId = new Map();
    const byTitle = new Map();
    (Array.isArray(list) ? list : []).forEach(function (raw) {
      const item = normalizeBookMark(raw);
      if (!item.title || !item.id) return;
      const hit = byId.get(item.id);
      if (hit) { mergeBookMark(hit, item); return; }
      const loose = bookMarkTitleKey(item);
      const twin = loose ? byTitle.get(loose) : null;
      if (twin) { mergeBookMark(twin, item); return; }
      byId.set(item.id, item);
      if (loose) byTitle.set(loose, item);
      out.push(item);
    });
    return out;
  }

  // 读过优先：把「想读」里与「读过」同一本（同键或书名+作者）的条目吸收掉。
  function absorbBookMarks(readList, wishList) {
    const ids = new Set();
    const titles = new Set();
    (Array.isArray(readList) ? readList : []).forEach(function (item) {
      if (item.id) ids.add(item.id);
      const loose = bookMarkTitleKey(item);
      if (loose) titles.add(loose);
    });
    let removed = 0;
    for (let index = wishList.length - 1; index >= 0; index -= 1) {
      const item = wishList[index];
      if (ids.has(item.id) || titles.has(bookMarkTitleKey(item))) {
        wishList.splice(index, 1);
        removed += 1;
      }
    }
    return removed;
  }

  function parseBookMarkLines(value) {
    const items = [];
    String(value || '').split('\n').forEach(function (line) {
      if (!/^\s*-/.test(line)) return;
      const item = parseBookMarkLine(line, '');
      if (item) items.push(item);
    });
    return uniqueBookMarks(items);
  }

  function bookMarkLine(item) {
    const clean = normalizeBookMark(item);
    const bits = [lineText(clean.title)];
    if (clean.author) bits.push(lineText(clean.author));
    bits.push('键=' + clean.id);
    if (clean.year) bits.push('年份=' + clean.year);
    if (clean.rating) bits.push('评分=' + clean.rating.toFixed(1));
    if (clean.added) bits.push(clean.added);
    if (clean.cover) bits.push('封面=' + clean.cover);
    if (clean.genres.length) bits.push('分类=' + clean.genres.map(lineText).join('/'));
    if (clean.url) bits.push('链接=' + clean.url);
    return '- ' + bits.join(' · ');
  }

  return {
    BOOK_EXTS: BOOK_EXTS,
    httpUrl: httpUrl,
    normalizeBookItem: normalizeBookItem,
    bookFileName: bookFileName,
    mergeBook: mergeBook,
    uniqueBooks: uniqueBooks,
    parseBookLine: parseBookLine,
    parseBookLines: parseBookLines,
    bookRecordLine: bookRecordLine,
    normalizeBookSource: normalizeBookSource,
    uniqueSources: uniqueSources,
    parseSourceLine: parseSourceLine,
    parseSourceLines: parseSourceLines,
    bookSourceLine: bookSourceLine,
    normalizeBookMark: normalizeBookMark,
    mergeBookMark: mergeBookMark,
    uniqueBookMarks: uniqueBookMarks,
    absorbBookMarks: absorbBookMarks,
    bookMarkTitleKey: bookMarkTitleKey,
    parseBookMarkLine: parseBookMarkLine,
    parseBookMarkLines: parseBookMarkLines,
    bookMarkLine: bookMarkLine
  };
});
