/* 音乐曲库客户端：Apple Music / iTunes 公开接口（免 Key、免注册）。
 *
 * 为什么选它：itunes.apple.com 国内可直连、返回 CORS 头（Access-Control-Allow-Origin: *），
 * 搜索 / 流派池 / 条目详情 / 专辑曲目全都免 Key；封面走 mzstatic CDN，
 * 每首歌还带 30 秒官方试听（previewUrl）。Deezer 国内连不通，豆瓣音乐接口已废弃，
 * MusicBrainz 没有封面和试听，都不如这一条完整。
 *
 * 商店（storefront）决定曲库和展示语言：US 欧美英文、TW 华语中文、HK 粤语、JP 日文。
 * 韩国商店不开放公开搜索，韩流走 US 商店的 K-Pop 流派池。
 * 同一首歌在不同商店是不同数字 id，所以条目 id 统一写成「商店:数字」（TW:1445928299）。
 *
 * 接口没有评分字段：卡片角标显示时长，详情页给 30 秒试听，代替电影的评分环。
 * 请求只包含筛选条件或关键词，不包含日记内容。
 */
window.MusicSource = (function () {
  'use strict';

  const API = 'https://itunes.apple.com/';
  const PAGE = 40;
  const POOL_LIMIT = 200; // 接口单次上限；offset 参数实测被忽略，翻页只能本地切片
  const MAX_PAGE = POOL_LIMIT / PAGE;
  const MEMO_TTL = 5 * 60 * 1000;

  const STORES = {
    US: '欧美', TW: '华语', HK: '粤语', JP: '日本'
  };

  // 中文类型 → 各商店的流派检索词（attribute=genreTerm）。
  // 接口按关键词匹配流派，回来的条目再按 match 关键词本地过滤一遍，保证纯度。
  const GENRES = [
    { label: '流行', terms: { US: 'Pop', TW: 'Mandopop', HK: 'Cantopop', JP: 'J-Pop' },
      match: ['pop', '流行'] },
    { label: '摇滚', terms: { US: 'Rock', TW: 'Rock', HK: 'Rock', JP: 'Rock' },
      match: ['rock', '搖滾', '摇滚', 'ロック'] },
    { label: '嘻哈', terms: { US: 'Hip-Hop/Rap', TW: 'Hip-Hop/Rap', HK: 'Hip-Hop/Rap', JP: 'Hip-Hop/Rap' },
      match: ['hip-hop', 'hip hop', 'rap', '嘻哈', '饒舌', '说唱', 'ヒップホップ'] },
    { label: 'R&B', terms: { US: 'R&B/Soul', TW: 'R&B/Soul', HK: 'R&B/Soul', JP: 'R&B/Soul' },
      match: ['r&b', 'soul', '節奏', '节奏', '靈魂', '灵魂', 'ソウル'] },
    { label: '电子', terms: { US: 'Electronic', TW: 'Electronic', HK: 'Electronic', JP: 'Electronic' },
      match: ['electronic', 'electronica', '電子', '电子', 'techno', 'house', 'trance', 'エレクトロ'] },
    { label: '舞曲', terms: { US: 'Dance', TW: 'Dance', HK: 'Dance', JP: 'Dance' },
      match: ['dance', '舞曲', 'ダンス'] },
    { label: '另类', terms: { US: 'Alternative', TW: 'Alternative', HK: 'Alternative', JP: 'Alternative' },
      match: ['alternative', '另類', '另类', 'indie', 'オルタナティブ', 'インディ'] },
    { label: '民谣', terms: { US: 'Singer/Songwriter', TW: 'Folk', HK: 'Folk', JP: 'Folk' },
      match: ['folk', 'singer/songwriter', '民謠', '民谣', '唱作', 'フォーク'] },
    { label: '爵士', terms: { US: 'Jazz', TW: 'Jazz', HK: 'Jazz', JP: 'Jazz' },
      match: ['jazz', '爵士', 'ジャズ'] },
    { label: '蓝调', terms: { US: 'Blues', TW: 'Blues', HK: 'Blues', JP: 'Blues' },
      match: ['blues', '藍調', '蓝调', 'ブルース'] },
    { label: '乡村', terms: { US: 'Country', TW: 'Country', HK: 'Country', JP: 'Country' },
      match: ['country', '鄉村', '乡村', 'カントリー'] },
    { label: '古典', terms: { US: 'Classical', TW: 'Classical', HK: 'Classical', JP: 'Classical' },
      match: ['classical', '古典', 'orchestra', 'opera', 'クラシック'] },
    { label: '金属', terms: { US: 'Metal', TW: 'Metal', HK: 'Metal', JP: 'Metal' },
      match: ['metal', '金屬', '金属', 'メタル'] },
    { label: '原声', terms: { US: 'Soundtrack', TW: 'Soundtrack', HK: 'Soundtrack', JP: 'Anime' },
      match: ['soundtrack', '原聲', '原声', '配樂', '配乐', 'anime', '動畫', '动漫', 'サウンドトラック', 'アニメ'] }
  ];

  // 地区 → 商店。韩流没有开放商店，固定走 US 的 K-Pop 池。
  const REGION_STORE = { '欧美': 'US', '华语': 'TW', '粤语': 'HK', '日本': 'JP' };
  const KPOP = { store: 'US', term: 'K-Pop' };

  // 「全部」类型时每个商店可随机取的流派池。
  const STORE_POOLS = {
    US: ['Pop', 'Rock', 'Hip-Hop/Rap', 'R&B/Soul', 'Electronic', 'Dance', 'Alternative',
      'Jazz', 'Blues', 'Country', 'Folk', 'Classical', 'Metal', 'Singer/Songwriter',
      'Soundtrack', 'K-Pop'],
    TW: ['Mandopop', 'C-Pop', 'Pop', 'Rock', 'Hip-Hop/Rap', 'Electronic', 'Folk', 'Soundtrack'],
    HK: ['Cantopop', 'Pop', 'Rock', 'Hip-Hop/Rap', 'Electronic', 'Soundtrack'],
    JP: ['J-Pop', 'Anime', 'Rock', 'Electronic', 'Jazz', 'Classical', 'Hip-Hop/Rap']
  };

  let probing = null;
  let healthy = null;
  let lastError = '';

  function isTrackId(id) {
    return /^(US|TW|JP|HK):\d{1,12}$/i.test(String(id || ''));
  }

  function splitId(id) {
    const match = /^(US|TW|JP|HK):(\d{1,12})$/i.exec(String(id || ''));
    if (match) return { store: match[1].toUpperCase(), num: match[2] };
    if (/^\d{1,12}$/.test(String(id || ''))) return { store: 'US', num: String(id) };
    return null;
  }

  function request(url) {
    return fetch(url, { headers: { Accept: 'application/json' }, cache: 'no-store' })
      .then(function (response) {
        return response.json().catch(function () { return null; }).then(function (payload) {
          if (!response.ok) {
            healthy = false;
            lastError = response.status === 403 || response.status === 429
              ? '曲库请求过于频繁，稍等几秒再试'
              : '曲库返回 HTTP ' + response.status;
            throw new Error(lastError);
          }
          healthy = true;
          lastError = '';
          return payload;
        });
      }).catch(function (error) {
        if (!healthy) lastError = error.message || '网络异常';
        throw error;
      });
  }

  function searchUrl(params) {
    const query = new URLSearchParams({ media: 'music', entity: 'song' });
    Object.keys(params).forEach(function (name) {
      const value = params[name];
      if (value === undefined || value === null || value === '') return;
      query.set(name, String(value));
    });
    return API + 'search?' + query.toString();
  }

  // 封面地址按卡片宽度换尺寸：接口给 100x100bb，可替换成任意 NxNbb。
  function artwork(url, size) {
    if (!url) return '';
    return String(url).replace(/\/\d+x\d+bb\.(jpg|png)/, '/' + (size || 300) + 'x' + (size || 300) + 'bb.$1');
  }

  function yearOf(date) {
    return typeof date === 'string' && /^\d{4}/.test(date) ? date.slice(0, 4) : '';
  }

  function normalizeTrack(raw, store) {
    if (!raw || !raw.trackId || !raw.trackName) return null;
    const home = String(store || 'US').toUpperCase();
    return {
      id: home + ':' + raw.trackId,
      title: String(raw.trackName || ''),
      artist: String(raw.artistName || ''),
      album: String(raw.collectionName || ''),
      albumId: raw.collectionId ? home + ':' + raw.collectionId : '',
      year: yearOf(raw.releaseDate),
      releaseDate: String(raw.releaseDate || '').slice(0, 10),
      duration: Math.round((Number(raw.trackTimeMillis) || 0) / 1000),
      cover: artwork(raw.artworkUrl100, 300),
      preview: String(raw.previewUrl || ''),
      genres: raw.primaryGenreName ? [String(raw.primaryGenreName)] : [],
      regions: STORES[home] ? [STORES[home]] : [],
      external: String(raw.trackViewUrl || '')
    };
  }

  function genreOf(label) {
    return GENRES.filter(function (item) { return item.label === label; })[0] || null;
  }

  // 条目自带的流派名（各商店语言不同）是否属于某个中文类型。
  function genreMatches(item, label) {
    if (!label || label === '全部') return true;
    const genre = genreOf(label);
    if (!genre) return true;
    const names = (item && item.genres) || [];
    if (!names.length) return true; // 缺流派资料时不要误杀
    return names.some(function (name) {
      const text = String(name).toLowerCase();
      return genre.match.some(function (word) { return text.indexOf(word) >= 0; });
    });
  }

  function yearMatches(item, opts) {
    const year = Number(item.year) || 0;
    if (opts.from && year && year < opts.from) return false;
    if (opts.to && year && year > opts.to) return false;
    return true;
  }

  function durationMatches(item, seconds) {
    if (!seconds) return true;
    const min = Number(seconds.min) || 0;
    const max = Number(seconds.max) || Infinity;
    const value = Number(item.duration) || 0;
    if (!value) return true;
    return value >= min && value < max;
  }

  // 随机取一个流派池：地区定商店，类型定检索词；都选「全部」时全库随机。
  // 池子在一次推荐流里保持不变（offset 翻页才有意义），换一批 / 改筛选时重取。
  function pickPool(genre, region) {
    if (region === '韩国') {
      return { store: KPOP.store, term: KPOP.term };
    }
    const stores = REGION_STORE[region] ? [REGION_STORE[region]] : Object.keys(STORES);
    const store = stores[Math.floor(Math.random() * stores.length)];
    const picked = genreOf(genre);
    const term = picked
      ? (picked.terms[store] || picked.terms.US)
      : STORE_POOLS[store][Math.floor(Math.random() * STORE_POOLS[store].length)];
    return { store: store, term: term };
  }

  function clampPage(page) {
    const number = Math.floor(Number(page) || 1);
    return Math.min(MAX_PAGE, Math.max(1, number));
  }

  function filterItems(items, opts) {
    return items.filter(function (item) {
      return item && yearMatches(item, opts) &&
        durationMatches(item, opts.duration) && genreMatches(item, opts.genre);
    });
  }

  // 接口的 offset 参数实测被忽略（任何 offset 都返回同一批结果），所以一个
  // 流派池一次取满 200 条（接口上限），本地切成 5 页 × 40 条。随机深页按池深
  // 取模映射进池内；「换一批」换池子，多样性由 商店 × 流派 的池组合保证。
  const poolMemo = new Map();

  function poolItems(pool) {
    const cacheKey = pool.store + '|' + pool.term;
    const hit = poolMemo.get(cacheKey);
    if (hit && Date.now() - hit.at < MEMO_TTL) return hit.promise;
    const promise = request(searchUrl({
      term: pool.term, attribute: 'genreTerm', country: pool.store, limit: POOL_LIMIT
    })).then(function (payload) {
      const raw = payload && Array.isArray(payload.results) ? payload.results : [];
      return raw.map(function (entry) { return normalizeTrack(entry, pool.store); })
        .filter(Boolean);
    });
    poolMemo.set(cacheKey, { at: Date.now(), promise: promise });
    promise.catch(function () { poolMemo.delete(cacheKey); });
    return promise;
  }

  // 年代 / 时长 / 类型纯度在本地过滤（接口只认流派词）；
  // 整页被滤空就继续取下一页（与电影的 Cinemeta 路径同一套做法）。
  function discover(opts, tries) {
    const pool = opts.pool || pickPool(opts.genre, opts.region);
    return poolItems(pool).then(function (all) {
      const depth = Math.max(1, Math.ceil(all.length / PAGE));
      const page = ((clampPage(opts.page) - 1) % depth) + 1;
      const slice = all.slice((page - 1) * PAGE, page * PAGE);
      const visible = filterItems(slice, opts);
      const hasMore = page < depth;
      if (!visible.length && hasMore && tries > 1) {
        return discover(Object.assign({}, opts, { page: page + 1, pool: pool }), tries - 1);
      }
      return {
        items: visible,
        page: page,
        totalPages: depth,
        hasMore: hasMore,
        pool: pool
      };
    });
  }

  // 搜索商店：选了地区就用对应商店；否则按关键词文字猜——CJK 用 TW（简体也认），
  // 假名用 JP，其余用 US。TW 商店的英文检索词同样有效（Mandopop 等）。
  function searchStore(keyword, region) {
    if (region === '韩国') return 'US';
    if (REGION_STORE[region]) return REGION_STORE[region];
    if (/[\u3040-\u30ff]/.test(keyword)) return 'JP';
    if (/[\u3400-\u9fff]/.test(keyword)) return 'TW';
    return 'US';
  }

  function search(opts) {
    const keyword = String(opts.q || '').trim();
    const store = searchStore(keyword, opts.region);
    // 搜索同样一次取满 200 条、本地切页：offset 被接口忽略。
    const cacheKey = 'kw|' + store + '|' + keyword;
    const hit = poolMemo.get(cacheKey);
    const promise = hit && Date.now() - hit.at < MEMO_TTL ? hit.promise
      : request(searchUrl({ term: keyword, country: store, limit: POOL_LIMIT }))
        .then(function (payload) {
          const raw = payload && Array.isArray(payload.results) ? payload.results : [];
          return raw.map(function (entry) { return normalizeTrack(entry, store); })
            .filter(Boolean);
        });
    if (!hit || Date.now() - hit.at >= MEMO_TTL) {
      poolMemo.set(cacheKey, { at: Date.now(), promise: promise });
      promise.catch(function () { poolMemo.delete(cacheKey); });
    }
    return promise.then(function (all) {
      const depth = Math.max(1, Math.ceil(all.length / PAGE));
      const page = Math.min(clampPage(opts.page), depth);
      const slice = all.slice((page - 1) * PAGE, page * PAGE);
      return {
        items: filterItems(slice, opts),
        page: page,
        totalPages: depth,
        hasMore: page < depth
      };
    });
  }

  // 详情：条目本身 + 所在专辑的曲目表（代替电影的演职员表）。
  function detail(id) {
    const parts = splitId(id);
    if (!parts) return Promise.reject(new Error('缺少歌曲 id'));
    const home = parts.store;
    return request(API + 'lookup?id=' + parts.num + '&country=' + home)
      .then(function (payload) {
        const raw = payload && Array.isArray(payload.results) ? payload.results[0] : null;
        if (!raw || !raw.trackId) throw new Error('这首歌没有资料');
        const track = normalizeTrack(raw, home);
        track.cover = artwork(raw.artworkUrl100, 600);
        track.backdrop = track.cover;
        track.trackNumber = Number(raw.trackNumber) || 0;
        track.discNumber = Number(raw.discNumber) || 1;
        track.trackCount = Number(raw.trackCount) || 0;
        track.price = Number(raw.collectionPrice) > 0 ? Number(raw.collectionPrice) : 0;
        track.currency = String(raw.currency || '');
        track.explicit = raw.trackExplicitness === 'explicit';
        track.provider = 'itunes';
        if (!raw.collectionId) return track;
        return request(API + 'lookup?id=' + raw.collectionId + '&country=' + home +
          '&entity=song&limit=200').then(function (albumPayload) {
          const rows = albumPayload && Array.isArray(albumPayload.results)
            ? albumPayload.results : [];
          const album = rows.filter(function (row) { return row.wrapperType === 'collection'; })[0];
          if (album) {
            track.trackCount = Number(album.trackCount) || track.trackCount;
            if (!track.releaseDate) track.releaseDate = String(album.releaseDate || '').slice(0, 10);
            if (!track.year) track.year = yearOf(album.releaseDate);
          }
          track.tracks = rows.filter(function (row) {
            return row.wrapperType === 'track' && row.trackId;
          }).map(function (row) {
            return {
              id: home + ':' + row.trackId,
              title: String(row.trackName || ''),
              number: Number(row.trackNumber) || 0,
              disc: Number(row.discNumber) || 1,
              duration: Math.round((Number(row.trackTimeMillis) || 0) / 1000),
              preview: String(row.previewUrl || '')
            };
          });
          return track;
        }).catch(function () { return track; }); // 曲目表拉不到不影响详情主体
      });
  }

  // 按歌名 + 歌手回查（修复缺封面 / 缺资料的收藏条目）。
  function lookup(title, artist, year) {
    const name = String(title || '').trim();
    if (!name) return Promise.resolve(null);
    const keyword = (name + ' ' + String(artist || '')).trim();
    const store = searchStore(keyword, '');
    return request(searchUrl({ term: keyword, country: store, limit: 10 }))
      .then(function (payload) {
        const raw = payload && Array.isArray(payload.results) ? payload.results : [];
        const items = raw.map(function (entry) { return normalizeTrack(entry, store); })
          .filter(Boolean);
        const wantTitle = name.toLowerCase();
        const wantArtist = String(artist || '').toLowerCase();
        const scored = items.map(function (item) {
          let score = 0;
          const t = item.title.toLowerCase();
          const a = item.artist.toLowerCase();
          if (t === wantTitle) score += 6;
          else if (t.indexOf(wantTitle) >= 0 || wantTitle.indexOf(t) >= 0) score += 3;
          if (wantArtist && (a === wantArtist || a.indexOf(wantArtist) >= 0 ||
              wantArtist.indexOf(a) >= 0)) score += 4;
          if (year && item.year === String(year)) score += 2;
          return { item: item, score: score };
        }).sort(function (a, b) { return b.score - a.score; });
        return scored.length && scored[0].score >= 6 ? scored[0].item : null;
      });
  }

  /* ---------------- 统一入口（带 5 分钟缓存） ---------------- */

  const memo = new Map();

  function memoJSON(cacheKey, run) {
    const hit = memo.get(cacheKey);
    if (hit && Date.now() - hit.at < MEMO_TTL) return hit.promise;
    const promise = run();
    memo.set(cacheKey, { at: Date.now(), promise: promise });
    promise.catch(function () { memo.delete(cacheKey); });
    return promise;
  }

  function discoverCached(options) {
    const opts = options || {};
    const pool = opts.pool || pickPool(opts.genre, opts.region);
    const cacheKey = ['discover', pool.store, pool.term, opts.genre, opts.from, opts.to,
      opts.duration && opts.duration.min, opts.duration && opts.duration.max, opts.page].join('|');
    return memoJSON(cacheKey, function () {
      return discover(Object.assign({}, opts, { pool: pool }), 3);
    });
  }

  function searchCached(options) {
    const opts = options || {};
    const keyword = String(opts.q || '').trim();
    if (!keyword) return discoverCached(opts);
    const cacheKey = ['search', keyword, opts.region, opts.genre, opts.from, opts.to,
      opts.duration && opts.duration.min, opts.duration && opts.duration.max, opts.page].join('|');
    return memoJSON(cacheKey, function () { return search(opts); });
  }

  function detailCached(id) {
    if (!splitId(id)) return Promise.reject(new Error('缺少歌曲 id'));
    return memoJSON('detail|' + String(id).toUpperCase(), function () { return detail(id); });
  }

  function online() {
    if (probing) return probing;
    probing = request(searchUrl({ term: 'music', country: 'US', limit: 1 }))
      .then(function () { return true; })
      .catch(function () { return false; });
    return probing;
  }

  function retry() {
    probing = null;
    healthy = null;
    memo.clear();
    return online();
  }

  function warm(pool, page) {
    return online().then(function (ok) {
      if (!ok) return false;
      return discoverCached({ pool: pool, page: clampPage(page || 1) })
        .then(function () { return true; })
        .catch(function () { return false; });
    });
  }

  const preloaded = {};
  function preload(id) {
    if (!id || preloaded[id]) return;
    preloaded[id] = true;
    detailCached(id).catch(function () { delete preloaded[id]; });
  }

  function pageUrl(id) {
    const parts = splitId(id);
    if (!parts) return 'https://music.apple.com/';
    return 'https://music.apple.com/' + parts.store.toLowerCase() + '/song/' + parts.num;
  }

  function state() {
    return {
      source: 'Apple Music 曲库（免 Key）',
      healthy: healthy,
      error: lastError
    };
  }

  return {
    GENRES: GENRES,
    STORES: STORES,
    MAX_PAGE: MAX_PAGE,
    maxPage: function () { return MAX_PAGE; },
    isTrackId: isTrackId,
    genreMatches: genreMatches,
    pickPool: pickPool,
    online: online,
    retry: retry,
    warm: warm,
    discover: discoverCached,
    search: searchCached,
    detail: detailCached,
    lookup: lookup,
    preload: preload,
    pageUrl: pageUrl,
    poster: function (value) { return artwork(value, 300); },
    state: state
  };
})();
