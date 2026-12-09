/* 电影身份判定：把「同一部片」的多个记录认成一条。
 *
 * 同一部片可能有两个片源的记录：
 *   TMDB     → 数字 id、中文展示名、英文原名 originalTitle
 *   Cinemeta → IMDb id（tt…）、英文片名
 * 收藏里也可能留着旧版导入的畸形行（片名、年份、评分粘在一起）。
 * 这里集中处理「认片 / 合并 / 唯一化 / 旧标题拆分」，纯函数，可单独测试。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.FilmIdentity = api;
})(typeof window !== 'undefined' ? window : null, function () {
  'use strict';

  function filmIdOf(item) {
    if (!item) return '';
    if (item.imdbId) return String(item.imdbId);
    const id = String(item.id || '');
    return /^tt\d{3,}$/.test(id) ? id : '';
  }

  // NFKD 归一化是热路径（去重 / 计数 O(n²) 次比较同一批字符串），按原串缓存结果，
  // 与 music-record.js 的 textKey 同一套做法。
  const titleKeyCache = new Map();
  function filmTitleKey(value) {
    const raw = String(value || '');
    const hit = titleKeyCache.get(raw);
    if (hit !== undefined) return hit;
    const key = raw
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (titleKeyCache.size >= 50000) titleKeyCache.clear();
    titleKeyCache.set(raw, key);
    return key;
  }

  function filmTitleOf(item) {
    if (!item) return '';
    return filmTitleKey(item.originalTitle || item.title);
  }

  // 跨片源认片用的稳定键：片名（原名优先）+ 年份。
  function filmKeyOf(item) {
    if (!item) return '';
    const title = filmTitleOf(item);
    if (title) return title + '|' + String(item.year || '');
    const imdb = filmIdOf(item);
    if (imdb) return imdb;
    return '';
  }

  function filmTmdbOf(item) {
    if (!item) return '';
    if (/^\d{1,9}$/.test(String(item.tmdbId || ''))) return String(item.tmdbId);
    const id = String(item.id || '');
    return /^\d{1,9}$/.test(id) ? id : '';
  }

  function filmTitleKeys(item) {
    const keys = [];
    if (!item) return keys;
    [item.originalTitle, item.title].forEach(function (value) {
      const key = filmTitleKey(value);
      if (key && keys.indexOf(key) < 0) keys.push(key);
    });
    return keys;
  }

  function shareTitleAlias(a, b) {
    const aKeys = filmTitleKeys(a);
    const bKeys = filmTitleKeys(b);
    return aKeys.some(function (key) { return bKeys.indexOf(key) >= 0; });
  }

  function sameFilm(a, b) {
    if (!a || !b) return false;
    const aImdb = filmIdOf(a);
    const bImdb = filmIdOf(b);
    // 两边都有 IMDb id 时这是最强证据：不同就是不同的片。
    if (aImdb && bImdb) return aImdb === bImdb;
    const aTmdb = filmTmdbOf(a);
    const bTmdb = filmTmdbOf(b);
    if (aTmdb && bTmdb && aTmdb === bTmdb) return true;
    if (a.id && b.id && String(a.id) === String(b.id)) return true;
    if (!shareTitleAlias(a, b)) return false;
    const aYear = String(a.year || '');
    const bYear = String(b.year || '');
    // 年份都不缺时必须一致；缺年份时只能在标题完全一致的前提下认作同一部。
    return !aYear || !bYear || aYear === bYear;
  }

  // 合并同一部片的两条记录：保留更完整的一条，另一条只用来补空缺。
  function mergeFilm(target, source) {
    if (!target || !source) return;
    ['imdbId', 'tmdbId', 'originalTitle'].forEach(function (field) {
      if (!target[field] && source[field]) target[field] = source[field];
    });
    if (!target.year && source.year) target.year = source.year;
    if (!target.title && source.title) target.title = source.title;
    // 两个片源的记录合并时优先显示中文名，英文名留在原名里供搜索与认片。
    if (source.title && /[\u3400-\u9fff]/.test(source.title) &&
        !/[\u3400-\u9fff]/.test(target.title || '')) {
      target.originalTitle = target.originalTitle || target.title;
      target.title = source.title;
    }
    if (!target.rating && source.rating) target.rating = source.rating;
    if (!target.cover && source.cover) target.cover = source.cover;
    if (!target.id && source.id) target.id = source.id;
    if (!(target.genres || []).length && (source.genres || []).length) {
      target.genres = source.genres.slice(0, 4);
    }
    if (!(target.regions || []).length && (source.regions || []).length) {
      target.regions = source.regions.slice(0, 3);
    }
    // 收藏日期保留更早的那次。
    if (source.added && (!target.added || source.added < target.added)) {
      target.added = source.added;
    }
  }

  // 同一部片的索引查找表：id（imdb / tmdb / 原始 id）与标题别名两路收窄，
  // 候选再逐条 sameFilm 精确判定。uniqueFilms / dedupeFilmsInPlace / 跨清单
  // 合并共用；逐对 sameFilm 的 O(n²) 比较在几千条清单上会卡住主线程数秒。
  function buildFilmIndex() {
    const byId = new Map();
    const byAlias = new Map();
    function register(kept) {
      [filmIdOf(kept), filmTmdbOf(kept), kept.id ? String(kept.id) : ''].forEach(function (id) {
        if (id && !byId.has(id)) byId.set(id, kept);
      });
      filmTitleKeys(kept).forEach(function (key) {
        if (!byAlias.has(key)) byAlias.set(key, []);
        const bucket = byAlias.get(key);
        if (bucket.indexOf(kept) < 0) bucket.push(kept);
      });
    }
    function find(entry, exclude) {
      if (!entry) return null;
      const ids = [filmIdOf(entry), filmTmdbOf(entry), entry.id ? String(entry.id) : ''];
      for (let i = 0; i < ids.length; i += 1) {
        const kept = ids[i] ? byId.get(ids[i]) : null;
        if (kept && kept !== entry && kept !== exclude && sameFilm(kept, entry)) return kept;
      }
      const keys = filmTitleKeys(entry);
      const seen = new Set();
      for (let i = 0; i < keys.length; i += 1) {
        const bucket = byAlias.get(keys[i]) || [];
        for (let j = 0; j < bucket.length; j += 1) {
          const kept = bucket[j];
          if (kept === entry || kept === exclude || seen.has(kept)) continue;
          seen.add(kept);
          if (sameFilm(kept, entry)) return kept;
        }
      }
      return null;
    }
    return { register: register, find: find };
  }

  // 同一部片在一份清单里只保留第一条；重复项按 mergeFilm 规则补齐字段。
  // 用于计数和渲染，保证「同一部片不重复统计」。
  // 合并会补齐 id，可能让原本认不出的第三条也能认出来，所以要反复收敛到不再变化。
  function uniqueFilms(list) {
    let out = (Array.isArray(list) ? list : []).filter(Boolean).map(function (entry) {
      return Object.assign({}, entry);
    });
    let merged = true;
    while (merged) {
      merged = false;
      const next = [];
      const index = buildFilmIndex();
      out.forEach(function (entry) {
        const hit = index.find(entry);
        if (hit) {
          mergeFilm(hit, entry);
          merged = true;
          // 合并可能给 hit 补出新 id / 新标题别名：重挂索引（下一趟也会全量重建）。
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

  // 就地合并一份清单里的重复条目：直接改传入数组、不复制条目对象，
  // 渲染层持有的条目引用保持有效。收敛语义与 uniqueFilms 相同。
  function dedupeFilmsInPlace(list) {
    if (!Array.isArray(list) || list.length < 2) return 0;
    let removed = 0;
    let pass = true;
    while (pass) {
      pass = false;
      const index = buildFilmIndex();
      const kept = [];
      for (let i = 0; i < list.length; i += 1) {
        const entry = list[i];
        if (!entry) continue;
        const hit = index.find(entry);
        if (hit) {
          mergeFilm(hit, entry);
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

  // 跨清单合并（看过 / 听过优先）：把 source 里与 target 同一部的条目
  // 就地合并进 target 并从 source 删除。target 建一次索引，整体近似 O(n+m)。
  function absorbFilms(target, source) {
    if (!Array.isArray(target) || !Array.isArray(source) || !source.length) return 0;
    const index = buildFilmIndex();
    target.forEach(function (entry) { if (entry) index.register(entry); });
    let removed = 0;
    const kept = [];
    for (let i = 0; i < source.length; i += 1) {
      const entry = source[i];
      const hit = entry ? index.find(entry) : null;
      if (hit) {
        mergeFilm(hit, entry);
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

  // 旧版导入行会把「片名 + 年份 + 评分（+ 评分人数）」粘成一个字段，
  // 例如「杀死比尔20038.0」「幽灵公主19978.3128」。
  const LEGACY_TITLE = /^(.+?)((?:19|20)\d{2})(\d{1,2}(?:\.\d)?)(\d{2,})?$/;

  function splitLegacyTitle(title) {
    const text = String(title || '').replace(/\s+/g, ' ').trim();
    const hit = LEGACY_TITLE.exec(text);
    if (!hit) return { title: text };
    const rating = Number(hit[3]);
    if (!(rating > 0 && rating <= 10)) return { title: text };
    return { title: hit[1].trim(), year: hit[2], rating: rating };
  }

  return {
    filmIdOf: filmIdOf,
    filmTitleKey: filmTitleKey,
    filmTitleOf: filmTitleOf,
    filmKeyOf: filmKeyOf,
    filmTmdbOf: filmTmdbOf,
    filmTitleKeys: filmTitleKeys,
    shareTitleAlias: shareTitleAlias,
    sameFilm: sameFilm,
    mergeFilm: mergeFilm,
    uniqueFilms: uniqueFilms,
    dedupeFilmsInPlace: dedupeFilmsInPlace,
    absorbFilms: absorbFilms,
    splitLegacyTitle: splitLegacyTitle
  };
});
