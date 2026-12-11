/* 音乐收藏：同一首歌的认定 + Markdown 行格式（解析 / 生成）。
 *
 * 曲库只有一个（Apple Music / iTunes），但同一首歌在不同商店（US / TW / JP / HK）
 * 是不同数字 id，所以 id 统一写成「商店:数字」（如 TW:1445928299）。
 * 跨商店认同一首歌靠「歌名 + 歌手」（年份两边都有时必须一致）。
 *
 * 一行示例：
 *   - 晴天 · 周杰倫 · 2003 · itunes=TW:1445928299 · 2026-12-07 · https://… · 类型=华语流行 · 专辑=葉惠美
 * 尾部可选字段从后往前剥离，歌名里带「·」在写入时会被替换成空格。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.MusicRecord = api;
})(typeof window !== 'undefined' ? window : null, function () {
  'use strict';

  const ID_RE = /^(US|TW|JP|HK):\d{1,12}$/i;

  // NFKD 归一化是导入热路径（去重 O(n²) 次调用同一批字符串），按原串缓存结果。
  const textKeyCache = new Map();
  function textKey(value) {
    const raw = String(value || '');
    const hit = textKeyCache.get(raw);
    if (hit !== undefined) return hit;
    const key = raw
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (textKeyCache.size >= 50000) textKeyCache.clear();
    textKeyCache.set(raw, key);
    return key;
  }

  function trackIdOf(item) {
    if (!item) return '';
    const id = String(item.id || '').trim();
    if (ID_RE.test(id)) return id.toUpperCase();
    if (/^\d{1,12}$/.test(id)) return 'US:' + id;
    return '';
  }

  function trackKeyOf(item) {
    if (!item) return '';
    const title = textKey(item.title);
    const artist = textKey(item.artist);
    if (title && artist) return title + '|' + artist;
    return trackIdOf(item);
  }

  function sameTrack(a, b) {
    if (!a || !b) return false;
    const aId = trackIdOf(a);
    const bId = trackIdOf(b);
    if (aId && bId && aId === bId) return true;
    const aTitle = textKey(a.title);
    const bTitle = textKey(b.title);
    const aArtist = textKey(a.artist);
    const bArtist = textKey(b.artist);
    if (!aTitle || !bTitle || !aArtist || !bArtist) return false;
    if (aTitle !== bTitle || aArtist !== bArtist) return false;
    const aYear = String(a.year || '');
    const bYear = String(b.year || '');
    return !aYear || !bYear || aYear === bYear;
  }

  // 合并同一首歌的两条记录：保留更完整的一条，另一条只用来补空缺。
  function mergeTrack(target, source) {
    if (!target || !source) return;
    ['album', 'preview'].forEach(function (field) {
      if (!target[field] && source[field]) target[field] = source[field];
    });
    if (!target.year && source.year) target.year = source.year;
    if (!target.duration && source.duration) target.duration = source.duration;
    if (!target.cover && source.cover) target.cover = source.cover;
    if (!target.id && source.id) target.id = source.id;
    // 中文商店的歌名 / 歌手名优先展示（与电影清单同一口径）。
    if (source.title && /[\u3400-\u9fff]/.test(source.title) &&
        !/[\u3400-\u9fff]/.test(target.title || '')) {
      target.title = source.title;
      if (source.artist) target.artist = source.artist;
    }
    if (!target.artist && source.artist) target.artist = source.artist;
    if (!(target.genres || []).length && (source.genres || []).length) {
      target.genres = source.genres.slice(0, 2);
    }
    if (!(target.regions || []).length && (source.regions || []).length) {
      target.regions = source.regions.slice(0, 2);
    }
    if (source.added && (!target.added || source.added < target.added)) {
      target.added = source.added;
    }
  }

  // 同一首歌的索引查找表：id 与归一化歌名两路收窄（歌手 / 年份在候选内
  // 用 sameTrack 精确判定）。uniqueTracks / dedupeTracksInPlace / absorbTracks
  // 共用；逐对 sameTrack 的 O(n²) 比较在几千条清单上会卡住主线程。
  function buildTrackIndex() {
    const byId = new Map();
    const byTitle = new Map();
    function register(kept) {
      const id = trackIdOf(kept);
      if (id && !byId.has(id)) byId.set(id, kept);
      const title = textKey(kept.title);
      if (title) {
        if (!byTitle.has(title)) byTitle.set(title, []);
        const bucket = byTitle.get(title);
        if (bucket.indexOf(kept) < 0) bucket.push(kept);
      }
    }
    function find(entry, exclude) {
      if (!entry) return null;
      const idHit = byId.get(trackIdOf(entry));
      if (idHit && idHit !== entry && idHit !== exclude) return idHit;
      const bucket = byTitle.get(textKey(entry.title)) || [];
      for (let j = 0; j < bucket.length; j += 1) {
        const kept = bucket[j];
        if (kept === entry || kept === exclude) continue;
        if (sameTrack(kept, entry)) return kept;
      }
      return null;
    }
    return { register: register, find: find };
  }

  // 同一首歌只保留第一条（副本版，供计数 / 渲染），合并收敛到不再变化。
  function uniqueTracks(list) {
    let out = (Array.isArray(list) ? list : []).filter(Boolean).map(function (entry) {
      return Object.assign({}, entry);
    });
    let merged = true;
    while (merged) {
      merged = false;
      const next = [];
      const index = buildTrackIndex();
      out.forEach(function (entry) {
        const hit = index.find(entry);
        if (hit) {
          mergeTrack(hit, entry);
          merged = true;
          index.register(hit);
          return;
        }
        next.push(entry);
        index.register(entry);
      });
      out = next;
    }
    return out;
  }

  // 就地合并一份清单里的重复条目：直接改传入数组、不复制条目对象。
  function dedupeTracksInPlace(list) {
    if (!Array.isArray(list) || list.length < 2) return 0;
    let removed = 0;
    let pass = true;
    while (pass) {
      pass = false;
      const index = buildTrackIndex();
      const kept = [];
      for (let i = 0; i < list.length; i += 1) {
        const entry = list[i];
        if (!entry) continue;
        const hit = index.find(entry);
        if (hit) {
          mergeTrack(hit, entry);
          index.register(hit);
          removed += 1;
          pass = true;
        } else {
          kept.push(entry);
          index.register(entry);
        }
      }
      if (pass) {
        list.length = 0;
        for (let i = 0; i < kept.length; i += 1) list.push(kept[i]);
      }
    }
    return removed;
  }

  // 跨清单合并（听过优先）：source 里与 target 同曲的条目就地合并并从 source 删除。
  function absorbTracks(target, source) {
    if (!Array.isArray(target) || !Array.isArray(source) || !source.length) return 0;
    const index = buildTrackIndex();
    target.forEach(function (entry) { if (entry) index.register(entry); });
    let removed = 0;
    const kept = [];
    for (let i = 0; i < source.length; i += 1) {
      const entry = source[i];
      const hit = entry ? index.find(entry) : null;
      if (hit) {
        mergeTrack(hit, entry);
        index.register(hit);
        removed += 1;
      } else if (entry) {
        kept.push(entry);
      }
    }
    if (removed) {
      source.length = 0;
      for (let i = 0; i < kept.length; i += 1) source.push(kept[i]);
    }
    return removed;
  }

  function normalizeTagList(value, limit) {
    const list = Array.isArray(value) ? value : (typeof value === 'string' ? value.split(/[\/、,]/) : []);
    const out = [];
    list.forEach(function (entry) {
      const text = typeof entry === 'string' ? entry.replace(/\s+/g, ' ').trim() : '';
      if (text && out.indexOf(text) < 0 && out.length < limit) out.push(text);
    });
    return out;
  }

  function durationText(seconds) {
    const total = Math.max(0, Math.round(Number(seconds) || 0));
    if (!total) return '';
    return Math.floor(total / 60) + ':' + String(total % 60).padStart(2, '0');
  }

  function parseDuration(value) {
    const match = /^(\d{1,3}):([0-5]\d)$/.exec(String(value || '').trim());
    return match ? Number(match[1]) * 60 + Number(match[2]) : 0;
  }

  function normalizeTrackItem(item) {
    const raw = item && typeof item === 'object' ? item : {};
    const clean = function (value) {
      return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
    };
    const url = function (value) {
      return typeof value === 'string' && /^https?:\/\//.test(value) ? value : '';
    };
    return {
      id: trackIdOf(raw),
      title: clean(raw.title),
      artist: clean(raw.artist),
      album: clean(raw.album),
      year: /^\d{4}$/.test(raw.year || '') ? String(raw.year) : '',
      duration: Number.isFinite(raw.duration) && raw.duration > 0 ? Math.round(raw.duration) : 0,
      cover: url(raw.cover),
      preview: url(raw.preview),
      added: /^\d{4}-\d{2}-\d{2}$/.test(raw.added || '') ? raw.added : '',
      genres: normalizeTagList(raw.genres, 2),
      regions: normalizeTagList(raw.regions, 2)
    };
  }

  function parseMusicLine(line, fallbackDate) {
    const text = String(line || '').replace(/^\s*-\s*/, '').replace(/\s+$/, '');
    if (!text) return null;
    let parts = text.split(/\s+·\s+/).map(function (part) { return part.trim(); });
    const item = {
      title: '', artist: '', album: '', year: '', duration: 0,
      cover: '', added: fallbackDate || '', genres: [], regions: []
    };
    // 带标签的字段写在行尾，从后往前剥离；歌名 / 歌手名里不会有「xxx=」形态。
    for (let index = parts.length - 1; index >= 0; index -= 1) {
      const tagged = /^(itunes|类型|地区|专辑|时长)=(.+)$/.exec(parts[index]);
      if (!tagged) continue;
      if (tagged[1] === 'itunes') {
        const id = trackIdOf({ id: tagged[2].trim() });
        if (id) item.id = id;
      } else if (tagged[1] === '类型') {
        item.genres = normalizeTagList(tagged[2], 2);
      } else if (tagged[1] === '地区') {
        item.regions = normalizeTagList(tagged[2], 2);
      } else if (tagged[1] === '专辑') {
        item.album = tagged[2].trim();
      } else if (tagged[1] === '时长') {
        item.duration = parseDuration(tagged[2]);
      }
      parts.splice(index, 1);
    }
    if (parts.length > 1 && /^https?:\/\/\S+$/.test(parts[parts.length - 1])) item.cover = parts.pop();
    if (parts.length > 1 && /^\d{4}-\d{2}-\d{2}$/.test(parts[parts.length - 1])) item.added = parts.pop();
    if (parts.length > 1 && /^\d{4}$/.test(parts[parts.length - 1])) item.year = parts.pop();
    if (parts.length > 1) item.artist = parts.pop();
    item.title = parts.join(' · ').trim();
    if (!item.title) return null;
    return normalizeTrackItem(item);
  }

  function parseMusicLines(value) {
    const items = [];
    String(value || '').split('\n').forEach(function (line) {
      if (!/^\s*-/.test(line)) return;
      const item = parseMusicLine(line, '');
      if (item) items.push(item);
    });
    return items;
  }

  function musicRecordLine(item) {
    const clean = function (value) {
      return String(value || '').replace(/\s*·\s*/g, ' ').replace(/\s+/g, ' ').trim();
    };
    const bits = [clean(item.title)];
    if (item.artist) bits.push(clean(item.artist));
    if (item.year) bits.push(item.year);
    const id = trackIdOf(item);
    if (id) bits.push('itunes=' + id);
    if (item.duration) bits.push('时长=' + durationText(item.duration));
    if (item.added) bits.push(item.added);
    if (item.cover) bits.push(item.cover);
    if (item.genres && item.genres.length) bits.push('类型=' + item.genres.join('/'));
    if (item.regions && item.regions.length) bits.push('地区=' + item.regions.join('/'));
    if (item.album) bits.push('专辑=' + clean(item.album));
    return '- ' + bits.join(' · ');
  }

  /* ---- 本地音乐（用户导入的音频文件） ----
   * 元数据全进 MD，音频本体存各设备 <MD名>.music/ 文件夹（永不进 git）。
   * 行示例（v18 起可带 Apple 曲库匹配字段，旧文件无这些字段照常读取）：
   *   - 晴天 · 周杰伦 · 2003 · hash=0123456789abcdef · 格式=mp3 · itunes=TW:1445928299 · 时长=4:29 · 2026-12-07 · 专辑=叶惠美 · 封面=0123456789abcdef.jpg · 封面url=https://… · 类型=华语流行 · 地区=华语 · 大小=8388608
   */
  const LOCAL_HASH_RE = /^[0-9a-f]{16}$/;
  const LOCAL_EXTS = ['mp3', 'm4a', 'aac', 'flac', 'ogg', 'opus', 'wav', 'webm'];

  function normalizeLocalItem(item) {
    const raw = item && typeof item === 'object' ? item : {};
    const clean = function (value) {
      return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
    };
    const ext = String(raw.ext || '').toLowerCase();
    const cover = String(raw.cover || '');
    return {
      hash: LOCAL_HASH_RE.test(raw.hash || '') ? raw.hash : '',
      ext: LOCAL_EXTS.indexOf(ext) >= 0 ? ext : '',
      title: clean(raw.title),
      artist: clean(raw.artist),
      album: clean(raw.album),
      year: /^\d{4}$/.test(raw.year || '') ? String(raw.year) : '',
      duration: Number.isFinite(raw.duration) && raw.duration > 0 ? Math.round(raw.duration) : 0,
      size: Number.isFinite(raw.size) && raw.size > 0 ? Math.round(raw.size) : 0,
      added: /^\d{4}-\d{2}-\d{2}$/.test(raw.added || '') ? raw.added : '',
      cover: /^[0-9a-f]{16}\.(jpg|png|webp)$/.test(cover) ? cover : '',
      // Apple 曲库匹配：itunes id + 在线封面 + 流派/地区（详情页与封面兜底用）。
      itunes: trackIdOf({ id: raw.itunes || raw.id }),
      // 收紧到无空白/引号/括号/尖角：coverUrl 会进 DOM 渲染，宽校验可被恶意 MD 注入属性。
      coverUrl: typeof raw.coverUrl === 'string' && /^https:\/\/[^\s"'()<>]+$/.test(raw.coverUrl) ? raw.coverUrl : '',
      genres: normalizeTagList(raw.genres, 2),
      regions: normalizeTagList(raw.regions, 2)
    };
  }

  function localTrackId(item) {
    return item && item.hash ? 'local:' + item.hash : '';
  }

  function localFileName(item) {
    return item && item.hash && item.ext ? item.hash + '.' + item.ext : '';
  }

  function parseLocalLine(line, fallbackDate) {
    const text = String(line || '').replace(/^\s*-\s*/, '').replace(/\s+$/, '');
    if (!text) return null;
    const parts = text.split(/\s+·\s+/).map(function (part) { return part.trim(); });
    const item = {
      hash: '', ext: '', title: '', artist: '', album: '', year: '',
      duration: 0, size: 0, cover: '', added: fallbackDate || '',
      itunes: '', coverUrl: '', genres: [], regions: []
    };
    for (let index = parts.length - 1; index >= 0; index -= 1) {
      const tagged = /^(hash|格式|时长|专辑|封面|大小|itunes|封面url|类型|地区)=(.+)$/.exec(parts[index]);
      if (!tagged) continue;
      const value = tagged[2].trim();
      if (tagged[1] === 'hash') item.hash = value.toLowerCase();
      else if (tagged[1] === '格式') item.ext = value.toLowerCase();
      else if (tagged[1] === '时长') item.duration = parseDuration(value);
      else if (tagged[1] === '专辑') item.album = value;
      else if (tagged[1] === '封面') item.cover = value;
      else if (tagged[1] === '大小') item.size = Number(value) || 0;
      else if (tagged[1] === 'itunes') item.itunes = value;
      else if (tagged[1] === '封面url') item.coverUrl = value;
      else if (tagged[1] === '类型') item.genres = normalizeTagList(value, 2);
      else if (tagged[1] === '地区') item.regions = normalizeTagList(value, 2);
      parts.splice(index, 1);
    }
    if (parts.length > 1 && /^\d{4}-\d{2}-\d{2}$/.test(parts[parts.length - 1])) item.added = parts.pop();
    if (parts.length > 1 && /^\d{4}$/.test(parts[parts.length - 1])) item.year = parts.pop();
    if (parts.length > 1) item.artist = parts.pop();
    item.title = parts.join(' · ').trim();
    const clean = normalizeLocalItem(item);
    if (!clean.title || !clean.hash || !clean.ext) return null;
    return clean;
  }

  function parseLocalLines(value) {
    const items = [];
    const seen = {};
    String(value || '').split('\n').forEach(function (line) {
      if (!/^\s*-/.test(line)) return;
      const item = parseLocalLine(line, '');
      if (!item || seen[item.hash]) return;
      seen[item.hash] = true;
      items.push(item);
    });
    return items;
  }

  function localRecordLine(item) {
    const clean = function (value) {
      return String(value || '').replace(/\s*·\s*/g, ' ').replace(/\s+/g, ' ').trim();
    };
    const bits = [clean(item.title)];
    if (item.artist) bits.push(clean(item.artist));
    if (item.year) bits.push(item.year);
    bits.push('hash=' + item.hash);
    bits.push('格式=' + item.ext);
    if (item.itunes) bits.push('itunes=' + trackIdOf({ id: item.itunes }));
    if (item.duration) bits.push('时长=' + durationText(item.duration));
    if (item.added) bits.push(item.added);
    if (item.album) bits.push('专辑=' + clean(item.album));
    if (item.cover) bits.push('封面=' + item.cover);
    if (item.coverUrl) bits.push('封面url=' + item.coverUrl);
    if (item.genres && item.genres.length) bits.push('类型=' + item.genres.join('/'));
    if (item.regions && item.regions.length) bits.push('地区=' + item.regions.join('/'));
    if (item.size) bits.push('大小=' + item.size);
    return '- ' + bits.join(' · ');
  }

  return {
    trackIdOf: trackIdOf,
    trackKeyOf: trackKeyOf,
    textKey: textKey,
    sameTrack: sameTrack,
    mergeTrack: mergeTrack,
    uniqueTracks: uniqueTracks,
    dedupeTracksInPlace: dedupeTracksInPlace,
    absorbTracks: absorbTracks,
    normalizeTrackItem: normalizeTrackItem,
    parseMusicLine: parseMusicLine,
    parseMusicLines: parseMusicLines,
    musicRecordLine: musicRecordLine,
    durationText: durationText,
    normalizeLocalItem: normalizeLocalItem,
    localTrackId: localTrackId,
    localFileName: localFileName,
    parseLocalLine: parseLocalLine,
    parseLocalLines: parseLocalLines,
    localRecordLine: localRecordLine
  };
});
