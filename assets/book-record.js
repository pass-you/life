/* 读书模块：书架书目 + 书源的 Markdown 行格式（解析 / 生成），纯函数、node 可测。
 *
 * 「## 书架」每书一行：
 *   - 书名 · 作者 · hash=0123456789abcdef · 格式=epub · 大小=123456 · 进度=35% · 2026-12-11 · 封面=0123456789abcdef.jpg · 状态=读过 · 来源=https://…
 * hash 是文件内容 SHA-256 前 16 位，也是 <MD名>.ebooks/ 里的文件名（去重、跨设备认同）。
 * 「来源」是直链下载用过的 URL：换设备缺文件时凭它重新下载，链接失效不删行。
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
      source: httpUrl(raw.source)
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
      added: fallbackDate || '', cover: '', status: '', source: ''
    };
    // 带标签字段从后往前剥离；书名 / 作者里不会出现「xxx=」形态。
    for (let index = parts.length - 1; index >= 0; index -= 1) {
      const tagged = /^(hash|格式|大小|进度|封面|状态|来源)=(.+)$/.exec(parts[index]);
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
    ['author', 'cover', 'source'].forEach(function (field) {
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
    bookSourceLine: bookSourceLine
  };
});
