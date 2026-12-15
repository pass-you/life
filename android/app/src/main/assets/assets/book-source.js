/* 在线书源客户端：双源（仿 movie-source.js 结构）。
 *
 * 1) 微信读书（主源）——免登录的公开网页接口：搜索 search/global（maxIdx 翻页）、
 *    榜单/分类页内嵌 __INITIAL_STATE__（总榜与 13 个分类，各 20 本起）。
 *    中文覆盖全、带评分（newRating/100）与在读人数。接口不返回 CORS 头，
 *    浏览器直连会被拦，传输按环境自动选路：
 *      桌面/安卓壳 → 原生桥 fetch_url（与 OPDS 书源同一管线）；
 *      本机 serve.py → /api/weread 白名单代理（只放行固定路径，不做通用代理）；
 *      纯静态部署（无桥无服务）→ 微信读书不可用，自动退到 Open Library。
 *    只取公开元数据（书名/作者/封面/简介/评分），不调需登录接口、不碰付费正文。
 * 2) Open Library（兜底）——免费免 Key、带 CORS，国际书目与英文书；
 *    国内连通性不稳定，探测失败时状态区提示 + 重新检测，不反复弹提示。
 *
 * 条目 id 跨设备认同：WR + 微信读书 bookId / OL + Open Library work id，
 * 与 book-record.js 的「想读的书 / 读过的书」键字段同一口径。
 * 请求只在用户操作时发出，结果做会话内缓存；失败静默降级，不做定时轮询。
 */
window.BookSource = (function () {
  'use strict';

  const WR_SEARCH = 'https://weread.qq.com/web/search/global';
  const WR_CATEGORY = 'https://weread.qq.com/web/category/';
  const OL_SEARCH = 'https://openlibrary.org/search.json';
  const OL_WORKS = 'https://openlibrary.org/works/';
  const OL_COVER = 'https://covers.openlibrary.org/b/id/';
  const MEMO_TTL = 5 * 60 * 1000;
  const WR_MAX_PAGE = 20;   // 深页推荐轮数上限（每轮随机 maxIdx，池子数千本）
  const WR_DEEP_CAP = 400;  // 搜索深翻的 maxIdx 上限：再深相关性骤降
  const OL_MAX_PAGE = 50;
  const PAGE_SIZE = 20;

  // 微信读书分类（/web/category/all 的 categoryInfo.category，联网后刷新）。
  let WR_CATEGORIES = [
    { id: '100000', label: '精品小说' },
    { id: '300000', label: '文学' },
    { id: '200000', label: '历史' },
    { id: '2400000', label: '漫画' },
    { id: '500000', label: '人物传记' },
    { id: '1000000', label: '个人成长' },
    { id: '1300000', label: '童书' },
    { id: '800000', label: '心理' },
    { id: '900000', label: '社会文化' },
    { id: '1200000', label: '政治军事' },
    { id: '1100000', label: '经济理财' },
    { id: '600000', label: '哲学宗教' },
    { id: '1500000', label: '科学技术' }
  ];
  // 「全部」推荐的随机关键词池：分类名之外再补常见题材，避免整批同质。
  const WR_POOL = ['小说', '文学', '历史', '科幻', '悬疑', '心理', '成长', '传记',
    '社会', '经济', '哲学', '科学', '漫画', '童书', '爱情', '武侠', '科普', '随笔'];

  // Open Library 的 subject 分类（英文条目，中文覆盖一般，如实只做兜底）。
  const OL_SUBJECTS = [
    { label: '小说', subject: 'Fiction' },
    { label: '科幻', subject: 'Science Fiction' },
    { label: '奇幻', subject: 'Fantasy' },
    { label: '历史', subject: 'History' },
    { label: '传记', subject: 'Biography' },
    { label: '心理', subject: 'Psychology' },
    { label: '哲学', subject: 'Philosophy' },
    { label: '科学', subject: 'Science' },
    { label: '童书', subject: 'Juvenile Fiction' },
    { label: '诗歌', subject: 'Poetry' },
    { label: '商业', subject: 'Business' },
    { label: '漫画', subject: 'Comics' }
  ];

  let provider = '';        // 'weread' | 'openlibrary' | ''
  let healthy = null;
  let lastError = '';
  let probing = null;
  let serveReady = null;    // 本机 serve.py 白名单代理是否可用
  const known = {};         // id -> 完整条目（详情免网络）
  const memo = new Map();

  /* ---------------- 传输层 ---------------- */

  function bridgeOn() {
    return !!(window.LifeBridgeClient && LifeBridgeClient.platform());
  }

  async function probeServe() {
    if (serveReady !== null) return serveReady;
    try {
      const resp = await fetch('/api/weread/probe', { cache: 'no-store' });
      const data = await resp.json();
      serveReady = !!(data && data.ok);
    } catch (err) { serveReady = false; }
    return serveReady;
  }

  // 原生桥 GET（绕 CORS）：与 OPDS 书源同一管线，返回文本。
  async function bridgeText(url) {
    const res = await LifeBridgeClient.call('fetch_url', { url: url, maxBytes: 8 * 1024 * 1024 });
    if (res && res.ok && res.dataUrl) return await (await fetch(res.dataUrl)).text();
    throw new Error((res && res.error) || '原生桥请求失败');
  }

  async function directText(url, timeoutMs) {
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(function () { ctrl.abort(); }, timeoutMs || 12000) : 0;
    try {
      const resp = await fetch(url, { cache: 'no-store', signal: ctrl ? ctrl.signal : undefined });
      if (!resp.ok) throw new Error('书源返回 HTTP ' + resp.status);
      return await resp.text();
    } finally {
      clearTimeout(timer);
    }
  }

  // 微信读书请求：桥 → serve.py 白名单代理。两者都没有时如实报错（静态部署限制）。
  async function wrText(directUrl, proxyUrl) {
    if (bridgeOn()) return bridgeText(directUrl);
    if (await probeServe()) return directText(proxyUrl, 20000);
    throw new Error('微信读书接口不支持网页直连（CORS）。桌面版 / 安卓版 / 本机 serve.py 可用；纯静态部署请用 Open Library 源');
  }

  function wrSearchUrl(keyword, maxIdx, count) {
    return WR_SEARCH + '?keyword=' + encodeURIComponent(keyword) +
      '&maxIdx=' + maxIdx + '&fragmentSize=120&count=' + count;
  }

  function wrSearchProxy(keyword, maxIdx, count) {
    return '/api/weread/search?keyword=' + encodeURIComponent(keyword) +
      '&maxIdx=' + maxIdx + '&count=' + count;
  }

  /* ---------------- 微信读书 ---------------- */

  function wrYear(value) {
    return typeof value === 'string' && /^\d{4}/.test(value) ? value.slice(0, 4) : '';
  }

  function wrGenres(raw) {
    const list = Array.isArray(raw) ? raw : [];
    const out = [];
    list.forEach(function (entry) {
      const title = entry && typeof entry.title === 'string' ? entry.title : '';
      // 「精品小说-科幻小说」大类与子分类都保留：推荐流按大类筛，清单也要能命中。
      title.split('-').forEach(function (part) {
        const label = part.trim();
        if (label && out.indexOf(label) < 0) out.push(label);
      });
    });
    return out.slice(0, 4);
  }

  // 接口默认给 s_ 缩略图（约 70×100），拉到卡片大小必糊；
  // 同路径 t6/t7/t9 是官方大图（250/285/428 宽），统一升到 t9。
  function wrCover(url) {
    return typeof url === 'string' ? url.replace(/\/s_([^/]+)$/, '/t9_$1') : '';
  }

  function normalizeWr(entry) {
    const info = entry && entry.bookInfo;
    if (!info || !info.bookId || !info.title) return null;
    const rating = Number(info.newRating);
    const item = {
      id: 'WR' + String(info.bookId),
      title: String(info.title).replace(/\s+/g, ' ').trim(),
      author: String(info.author || '').replace(/\s+/g, ' ').trim(),
      year: wrYear(info.publishTime),
      rating: Number.isFinite(rating) && rating > 0 ? Math.round(rating) / 100 : 0,
      votes: Number(info.newRatingCount) || 0,
      ratingTitle: info.newRatingDetail && info.newRatingDetail.title ? String(info.newRatingDetail.title) : '',
      cover: wrCover(info.cover),
      genres: wrGenres(info.categories),
      overview: typeof info.intro === 'string' ? info.intro.trim() : '',
      readingCount: Number(entry.readingCount) || 0,
      publisher: typeof info.publisher === 'string' ? info.publisher : '',
      url: typeof info.deepLink === 'string' ? info.deepLink : '',
      provider: 'weread'
    };
    known[item.id] = item;
    return item;
  }

  function wrParseSearch(text) {
    let payload;
    try { payload = JSON.parse(text); } catch (err) { throw new Error('微信读书返回的不是有效 JSON'); }
    const books = Array.isArray(payload.books) ? payload.books : [];
    return {
      items: books.map(normalizeWr).filter(Boolean),
      totalCount: Number(payload.totalCount) || 0,
      hasMore: payload.hasMore === 1 && books.length > 0
    };
  }

  // 分类页内嵌 window.__INITIAL_STATE__={...}：用 raw_decode 同款括号配对提取。
  function extractInitialState(html) {
    const marker = 'window.__INITIAL_STATE__=';
    const start = html.indexOf(marker);
    if (start < 0) return null;
    const text = html.slice(start + marker.length);
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (!depth) {
          try { return JSON.parse(text.slice(0, i + 1)); } catch (err) { return null; }
        }
      }
    }
    return null;
  }

  function wrCategoryItems(state) {
    const store = state && state.categoryStoreModule;
    const list = store && Array.isArray(store.categoryBookList) ? store.categoryBookList : [];
    return list.map(normalizeWr).filter(Boolean);
  }

  function wrRefreshCategories(state) {
    const store = state && state.categoryStoreModule;
    const info = store && store.categoryInfo;
    const list = info && Array.isArray(info.category) ? info.category : [];
    const next = [];
    list.forEach(function (entry) {
      if (entry && entry.CategoryId != null && entry.title) {
        next.push({ id: String(entry.CategoryId), label: String(entry.title) });
      }
    });
    if (next.length) WR_CATEGORIES = next;
  }

  function wrFilterSort(items, opts) {
    let list = items;
    if (opts.minRating) {
      list = list.filter(function (item) { return (item.rating || 0) >= opts.minRating; });
    }
    if (opts.sort === 'rating') {
      list = list.slice().sort(function (a, b) {
        return (b.rating || 0) - (a.rating || 0) || (b.votes || 0) - (a.votes || 0);
      });
    } else if (opts.sort === 'hot') {
      list = list.slice().sort(function (a, b) {
        return (b.readingCount || 0) - (a.readingCount || 0);
      });
    }
    return list;
  }

  // 推荐流：第 1 页走榜单/分类页（编辑精选质量高），深页走搜索随机 maxIdx
  //（与找电影的随机深页同思路：不重复、池子深、无「限流」代价）。
  function wrDiscover(opts) {
    const page = Math.max(1, Math.floor(Number(opts.page) || 1));
    const cat = WR_CATEGORIES.filter(function (entry) { return entry.label === opts.category; })[0];
    if (page === 1) {
      const id = cat ? cat.id : 'all';
      const direct = WR_CATEGORY + id;
      const proxy = '/api/weread/category?id=' + encodeURIComponent(id);
      return wrText(direct, proxy).then(function (html) {
        const state = extractInitialState(html);
        if (!state) throw new Error('微信读书分类页解析失败（页面可能改版）');
        wrRefreshCategories(state);
        const items = wrFilterSort(wrCategoryItems(state), opts);
        return { provider: 'weread', items: items, hasMore: true, nextIdx: 2 };
      });
    }
    const keyword = cat ? cat.label : WR_POOL[Math.floor(Math.random() * WR_POOL.length)];
    const maxIdx = Math.floor(Math.random() * WR_DEEP_CAP);
    return wrText(wrSearchUrl(keyword, maxIdx, PAGE_SIZE), wrSearchProxy(keyword, maxIdx, PAGE_SIZE))
      .then(function (text) {
        const res = wrParseSearch(text);
        const cap = Math.min(WR_DEEP_CAP, res.totalCount || WR_DEEP_CAP);
        return {
          provider: 'weread',
          items: wrFilterSort(res.items, opts),
          hasMore: page < WR_MAX_PAGE && res.totalCount > PAGE_SIZE,
          nextIdx: page + 1,
          note: cap <= PAGE_SIZE ? '这个题材的书源条目不多，换一批试试别的分类。' : ''
        };
      });
  }

  function wrSearch(opts) {
    const keyword = String(opts.q || '').trim();
    const maxIdx = Math.max(0, Math.floor(Number(opts.idx) || 0));
    return wrText(wrSearchUrl(keyword, maxIdx, PAGE_SIZE), wrSearchProxy(keyword, maxIdx, PAGE_SIZE))
      .then(function (text) {
        const res = wrParseSearch(text);
        return {
          provider: 'weread',
          items: wrFilterSort(res.items, opts),
          hasMore: res.hasMore && maxIdx + PAGE_SIZE < Math.min(res.totalCount, 2000),
          nextIdx: maxIdx + PAGE_SIZE
        };
      });
  }

  /* ---------------- Open Library ---------------- */

  const OL_FIELDS = 'key,title,author_name,first_publish_year,ratings_average,ratings_count,cover_i,subject,language';

  function normalizeOl(doc) {
    if (!doc || !doc.key || !doc.title) return null;
    const id = 'OL' + String(doc.key).replace(/^\/works\//, '');
    const rating = Number(doc.ratings_average);
    const item = {
      id: id,
      title: String(doc.title).replace(/\s+/g, ' ').trim(),
      author: Array.isArray(doc.author_name) ? doc.author_name.slice(0, 3).join(' / ') : '',
      year: /^\d{4}$/.test(String(doc.first_publish_year || '')) ? String(doc.first_publish_year) : '',
      rating: Number.isFinite(rating) && rating > 0 ? Math.round(rating * 10) / 10 : 0,
      votes: Number(doc.ratings_count) || 0,
      ratingTitle: '',
      cover: doc.cover_i ? OL_COVER + doc.cover_i + '-L.jpg' : '',
      genres: (Array.isArray(doc.subject) ? doc.subject : []).slice(0, 4),
      overview: '',
      readingCount: 0,
      publisher: '',
      url: 'https://openlibrary.org' + doc.key,
      provider: 'openlibrary'
    };
    known[item.id] = item;
    return item;
  }

  function olQuery(opts) {
    const parts = [];
    const cat = OL_SUBJECTS.filter(function (entry) { return entry.label === opts.category; })[0];
    if (cat) parts.push('subject:"' + cat.subject + '"');
    if (opts.from || opts.to) {
      parts.push('first_publish_year:[' + (opts.from || 1000) + ' TO ' + (opts.to || 2100) + ']');
    }
    if (opts.minRating) parts.push('ratings_average:[' + opts.minRating + ' TO 10]');
    return parts.join(' AND ');
  }

  function olSort(opts) {
    if (opts.sort === 'rating') return 'rating';
    if (opts.sort === 'new') return 'new';
    return 'readinglog';
  }

  function olFetch(params) {
    const url = OL_SEARCH + '?' + params.toString();
    return directText(url, 12000).then(function (text) {
      let payload;
      try { payload = JSON.parse(text); } catch (err) { throw new Error('Open Library 返回的不是有效 JSON'); }
      const docs = Array.isArray(payload.docs) ? payload.docs : [];
      return {
        items: docs.map(normalizeOl).filter(Boolean),
        numFound: Number(payload.numFound) || 0
      };
    });
  }

  function olDiscover(opts) {
    const page = Math.max(1, Math.floor(Number(opts.page) || 1));
    const params = new URLSearchParams({
      limit: String(PAGE_SIZE), page: String(page), fields: OL_FIELDS, sort: olSort(opts)
    });
    const q = olQuery(opts);
    if (q) params.set('q', q);
    else params.set('q', 'subject:Fiction');
    return olFetch(params).then(function (res) {
      return {
        provider: 'openlibrary',
        items: res.items,
        hasMore: page * PAGE_SIZE < Math.min(res.numFound, OL_MAX_PAGE * PAGE_SIZE),
        nextIdx: page + 1
      };
    });
  }

  function olSearch(opts) {
    const page = Math.max(1, Math.floor(Number(opts.page) || 1));
    const params = new URLSearchParams({
      q: String(opts.q || '').trim(), limit: String(PAGE_SIZE), page: String(page),
      fields: OL_FIELDS, sort: olSort(opts)
    });
    return olFetch(params).then(function (res) {
      return {
        provider: 'openlibrary',
        items: res.items,
        hasMore: page * PAGE_SIZE < Math.min(res.numFound, OL_MAX_PAGE * PAGE_SIZE),
        nextIdx: page + 1
      };
    });
  }

  function olDetail(id, title) {
    const workId = String(id).replace(/^OL/, '');
    return directText(OL_WORKS + encodeURIComponent(workId) + '.json', 12000).then(function (text) {
      let raw;
      try { raw = JSON.parse(text); } catch (err) { throw new Error('Open Library 返回的不是有效 JSON'); }
      const base = known[id] || { id: id, title: title || raw.title || '', provider: 'openlibrary' };
      const description = typeof raw.description === 'string' ? raw.description
        : raw.description && typeof raw.description.value === 'string' ? raw.description.value : '';
      const item = Object.assign({}, base, {
        overview: description.trim() || base.overview || '',
        genres: (Array.isArray(raw.subjects) ? raw.subjects : []).slice(0, 4).length
          ? raw.subjects.slice(0, 4) : base.genres || [],
        url: 'https://openlibrary.org/works/' + workId
      });
      known[id] = item;
      return item;
    });
  }

  /* ---------------- 统一入口 ---------------- */

  function memoJSON(cacheKey, run) {
    const hit = memo.get(cacheKey);
    if (hit && Date.now() - hit.at < MEMO_TTL) return hit.promise;
    const promise = run();
    memo.set(cacheKey, { at: Date.now(), promise: promise });
    promise.catch(function () { memo.delete(cacheKey); });
    return promise;
  }

  function discover(options) {
    const opts = options || {};
    const cacheKey = [provider, 'discover', opts.category, opts.minRating, opts.sort,
      opts.from, opts.to, opts.page].join('|');
    return memoJSON(cacheKey, function () {
      return provider === 'weread' ? wrDiscover(opts) : olDiscover(opts);
    });
  }

  function search(options) {
    const opts = options || {};
    const keyword = String(opts.q || '').trim();
    if (!keyword) return discover(opts);
    if (provider === 'weread') {
      // 搜索翻页不缓存（maxIdx 连续变化），只缓存同一页的重复请求。
      const cacheKey = ['weread', 'search', keyword, opts.idx, opts.minRating, opts.sort].join('|');
      return memoJSON(cacheKey, function () { return wrSearch(opts); });
    }
    const cacheKey = ['openlibrary', 'search', keyword, opts.page, opts.minRating, opts.sort].join('|');
    return memoJSON(cacheKey, function () { return olSearch(opts); });
  }

  // 详情：缓存命中直接返回；微信读书没有免登录的 bookId 详情接口，
  // 按书名搜索一次对齐 id（搜索/榜单自带简介评分，不需要 book/info）。
  function detail(id, title) {
    if (!id) return Promise.reject(new Error('缺少书目 id'));
    if (known[id] && known[id].overview) return Promise.resolve(known[id]);
    if (String(id).indexOf('OL') === 0) {
      return memoJSON('detail|' + id, function () { return olDetail(id, title); });
    }
    const name = String(title || (known[id] && known[id].title) || '').trim();
    if (!name) return Promise.reject(new Error('这本书没有书名，无法回查资料'));
    return memoJSON('detail|' + id, function () {
      return wrSearch({ q: name, idx: 0 }).then(function (res) {
        const hit = res.items.filter(function (item) { return item.id === id; })[0];
        if (hit) return hit;
        if (known[id]) return known[id];
        throw new Error('微信读书没有回查到这本书的资料');
      });
    });
  }

  function categories() {
    return provider === 'openlibrary'
      ? OL_SUBJECTS.map(function (entry) { return entry.label; })
      : WR_CATEGORIES.map(function (entry) { return entry.label; });
  }

  function maxPage() {
    return provider === 'openlibrary' ? OL_MAX_PAGE : WR_MAX_PAGE;
  }

  // 探测：有桥/代理先试微信读书（小请求），失败退 Open Library；
  // 纯静态部署直接试 Open Library。都失败返回 false，由状态区给一次重试。
  function online() {
    if (probing) return probing;
    probing = (async function () {
      const wrPossible = bridgeOn() || (await probeServe());
      if (wrPossible) {
        try {
          const text = await wrText(wrSearchUrl('三体', 0, 1), wrSearchProxy('三体', 0, 1));
          wrParseSearch(text);
          provider = 'weread';
          healthy = true;
          lastError = '';
          return true;
        } catch (err) {
          lastError = err && err.message ? err.message : '微信读书连接失败';
        }
      }
      try {
        await olFetch(new URLSearchParams({ q: 'harry potter', limit: '1', fields: 'key,title' }));
        provider = 'openlibrary';
        healthy = true;
        if (wrPossible) lastError = '微信读书连接失败，已回退 Open Library（国际书目）';
        else lastError = '';
        return true;
      } catch (err) {
        healthy = false;
        lastError = (lastError ? lastError + '；' : '') +
          'Open Library 连接失败：' + (err && err.message ? err.message : '网络异常');
        return false;
      }
    })();
    return probing;
  }

  function retry() {
    probing = null;
    healthy = null;
    lastError = '';
    memo.clear();
    return online();
  }

  function state() {
    return {
      provider: provider,
      source: provider === 'weread' ? '微信读书' : provider === 'openlibrary' ? 'Open Library（国际书目）' : '',
      healthy: healthy,
      error: lastError,
      transport: bridgeOn() ? 'bridge' : serveReady ? 'serve' : 'direct'
    };
  }

  function pageUrl(item) {
    if (item && item.url) return item.url;
    if (item && String(item.id).indexOf('OL') === 0) {
      return OL_WORKS + String(item.id).replace(/^OL/, '');
    }
    return 'https://weread.qq.com/';
  }

  return {
    online: online,
    retry: retry,
    state: state,
    categories: categories,
    maxPage: maxPage,
    discover: discover,
    search: search,
    detail: detail,
    known: function (id) { return known[id] || null; },
    remember: function (item) { if (item && item.id) known[item.id] = item; },
    pageUrl: pageUrl,
    // 渲染端统一入口：旧记录里存的 s_ 缩略图 / OL -M 小图升级为大图。
    poster: function (value) {
      if (typeof value !== 'string' || !/^https?:\/\//.test(value)) return '';
      if (value.indexOf('cdn.weread.qq.com') >= 0) return wrCover(value);
      return value.replace(/(covers\.openlibrary\.org\/b\/id\/\d+)-M\.jpg$/, '$1-L.jpg');
    }
  };
})();