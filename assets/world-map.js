/* 世界模块：世界地图 + 国家详情页。
 *
 * 底图双源：中国境内与海外低级别（z3–z8）用高德公开瓦片（中文注记），
 * 海外 z9–z18 用 Esri 街道图、卫星层全球用 Esri 影像 + 边界注记叠加
 * （标准 Web Mercator；百度/高德海外高级别均为空白占位图，故弃用）。
 * 空白占位瓦片自动检测隐藏，露出父级垫底，任何级别都不白屏。
 *
 * 渲染：整数级瓦片网格 + 容器 transform 连续缩放。拖动/捏合/滚轮每帧只改
 * 一个 transform；同时保留父级（z-1、z-2）已加载瓦片垫底，新级别瓦片加载
 * 完成前视野始终有图，缩放不闪白；新瓦片淡入，避免生硬跳变。
 * 国家标签是独立屏幕层，每帧重投影 + 碰撞去重；按下时记录国家代码，
 * 抬起原位即打开国家页（标签池复用不会吞掉点击）。
 *
 * 数据：window.WorldData（assets/world-data.js，250 个国家/地区）；
 * 国旗：assets/vendor/flags/{code}-40.png（地图）/ -160.png（详情页），全部本地。
 */
(function (root) {
  'use strict';

  /* ---------- 标准 Web Mercator 投影 ---------- */

  var R = 6378137;
  var HALF = Math.PI * R;                 // 世界半宽（米）
  var Y_LIMIT = R * Math.log(Math.tan(Math.PI / 4 + 85 * Math.PI / 360)); // ±85°

  function project(lat, lng) {
    lat = Math.max(-85, Math.min(85, lat));
    return {
      x: lng * Math.PI / 180 * R,
      y: R * Math.log(Math.tan(Math.PI / 4 + lat * Math.PI / 360))
    };
  }

  function unproject(x, y) {
    return [
      x / R * 180 / Math.PI,
      (2 * Math.atan(Math.exp(y / R)) - Math.PI / 2) * 180 / Math.PI
    ];
  }

  /* ---------- 常量与工具 ---------- */

  var MIN_Z = 3, MAX_Z = 18;   // 双源栅格瓦片有效级别（z19 起为空白占位图）
  var TILE_CACHE_MAX = 420;
  var FALLBACK_LEVELS = 2;     // 垫底父级层数：z-1、z-2

  function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }
  function easeInOut(t) { return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2; }
  function easeOut(t) { return 1 - Math.pow(1 - t, 3); }

  // 瓦片源路由：中国境内用高德（中文注记、街道细节），海外低级别用高德
  // 中文世界图，海外 z9+ 用 Esri 街道图（高德海外 z9 起为空白占位图）；
  // 卫星层全球用 Esri 影像 + 边界注记叠加（高德卫星海外同样空白）。
  var CN_BBOX = { w: 73, e: 135, s: 17, n: 54 };
  function tileCenter(x, y, z) {
    var n = Math.pow(2, z);
    var lng = (x + 0.5) / n * 360 - 180;
    var t = Math.PI * (1 - 2 * (y + 0.5) / n);
    return [lng, Math.atan(Math.sinh(t)) * 180 / Math.PI];
  }
  function inChina(x, y, z) {
    var c = tileCenter(x, y, z);
    return c[0] >= CN_BBOX.w && c[0] <= CN_BBOX.e && c[1] >= CN_BBOX.s && c[1] <= CN_BBOX.n;
  }
  // layer: normal（路网）| sate（卫星）| road（卫星注记叠加）
  function tileUrl(layer, x, y, z) {
    if (layer === 'sate') {
      return 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/' + z + '/' + y + '/' + x;
    }
    if (layer === 'road') {
      return 'https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/' + z + '/' + y + '/' + x;
    }
    if (z <= 8 || inChina(x, y, z)) {
      var n = (Math.abs(x + y) % 4) + 1;
      return 'https://webrd0' + n + '.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=8&x=' + x + '&y=' + y + '&z=' + z;
    }
    return 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/' + z + '/' + y + '/' + x;
  }

  // 空白瓦片检测（加载后读 16×16 缩样像素）：高德空白占位＝近纯白均匀；
  // Esri「Map data not yet available」＝低饱和灰底白字；全透明注记瓦片＝无内容。
  // 命中即隐藏，露出父级垫底图，避免占位图盖住真实地图。
  var blankCanvas = null;
  function isBlankTile(img) {
    try {
      if (!blankCanvas) {
        blankCanvas = document.createElement('canvas');
        blankCanvas.width = 16;
        blankCanvas.height = 16;
      }
      var cx = blankCanvas.getContext('2d', { willReadFrequently: true });
      cx.clearRect(0, 0, 16, 16);
      cx.drawImage(img, 0, 0, 16, 16);
      var d = cx.getImageData(0, 0, 16, 16).data;
      var sat = 0, aMax = 0, mn = 255, mx = 0, sum = 0;
      for (var i = 0; i < d.length; i += 4) {
        var r = d[i], g = d[i + 1], b = d[i + 2];
        var s = Math.max(r, g, b) - Math.min(r, g, b);
        if (s > sat) sat = s;
        if (d[i + 3] > aMax) aMax = d[i + 3];
        var lum = (r + g + b) / 3;
        sum += lum;
        if (lum < mn) mn = lum;
        if (lum > mx) mx = lum;
      }
      var mean = sum / 256, range = mx - mn;
      if (aMax === 0) return true;
      if (range <= 1 && mean >= 245 && sat <= 12) return true;
      if (sat <= 3 && range <= 20 && mean >= 150 && mean <= 230) return true;
      return false;
    } catch (err) { return false; } // 读像素异常时宁可显示，不吞真实瓦片
  }

  function fmtArea(km2) {
    if (!km2) return '—';
    if (km2 >= 10000) return (km2 / 10000).toFixed(km2 >= 1000000 ? 0 : 1) + ' 万 km²';
    return km2.toLocaleString('zh-CN') + ' km²';
  }

  /* ---------- 实时汇率（对人民币） ---------- */

  // 货币中文名 → ISO 4217。与锚定币 1:1 挂钩的货币直接映射锚定币
  // （基里巴斯元/图瓦卢元=澳元、库克群岛元=新西兰元、法罗克朗=丹麦克朗、
  //  根西镑/马恩镑/泽西镑=英镑等），汇率即锚定币汇率。
  var FX_CODES = {
    '欧元': 'EUR', '阿联酋迪拉姆': 'AED', '阿富汗尼': 'AFN', '东加勒比元': 'XCD',
    '阿尔巴尼亚列克': 'ALL', '亚美尼亚德拉姆': 'AMD', '安哥拉宽扎': 'AOA', '阿根廷比索': 'ARS',
    '美元': 'USD', '澳元': 'AUD', '阿鲁巴弗罗林': 'AWG', '阿塞拜疆马纳特': 'AZN',
    '波黑可兑换马克': 'BAM', '巴巴多斯元': 'BBD', '孟加拉塔卡': 'BDT', '西非法郎': 'XOF',
    '巴林第纳尔': 'BHD', '布隆迪法郎': 'BIF', '百慕大元': 'BMD', '文莱元': 'BND',
    '新加坡元': 'SGD', '玻利维亚诺': 'BOB', '巴西雷亚尔': 'BRL', '巴哈马元': 'BSD',
    '不丹努尔特鲁姆': 'BTN', '印度卢比': 'INR', '博茨瓦纳普拉': 'BWP', '白俄罗斯卢布': 'BYN',
    '伯利兹元': 'BZD', '加元': 'CAD', '刚果法郎': 'CDF', '中非法郎': 'XAF',
    '瑞士法郎': 'CHF', '库克群岛元': 'NZD', '新西兰元': 'NZD', '智利比索': 'CLP',
    '人民币': 'CNY', '哥伦比亚比索': 'COP', '哥斯达黎加科朗': 'CRC', '古巴比索': 'CUP',
    '佛得角埃斯库多': 'CVE', '加勒比盾': 'XCG', '捷克克朗': 'CZK', '吉布提法郎': 'DJF',
    '丹麦克朗': 'DKK', '多米尼加比索': 'DOP', '阿尔及利亚第纳尔': 'DZD', '埃及镑': 'EGP',
    '摩洛哥迪拉姆': 'MAD', '毛里塔尼亚乌吉亚': 'MRU', '厄立特里亚纳克法': 'ERN', '埃塞俄比亚比尔': 'ETB',
    '斐济元': 'FJD', '福克兰群岛镑': 'FKP', '法罗克朗': 'DKK', '英镑': 'GBP',
    '格鲁吉亚拉里': 'GEL', '根西镑': 'GBP', '加纳塞地': 'GHS', '直布罗陀镑': 'GIP',
    '冈比亚达拉西': 'GMD', '几内亚法郎': 'GNF', '圣赫勒拿镑': 'SHP', '危地马拉格查尔': 'GTQ',
    '圭亚那元': 'GYD', '港元': 'HKD', '洪都拉斯伦皮拉': 'HNL', '海地古德': 'HTG',
    '匈牙利福林': 'HUF', '印尼盾': 'IDR', '以色列新谢克尔': 'ILS', '马恩镑': 'GBP',
    '伊拉克第纳尔': 'IQD', '伊朗里亚尔': 'IRR', '冰岛克朗': 'ISK', '泽西镑': 'GBP',
    '牙买加元': 'JMD', '约旦第纳尔': 'JOD', '日元': 'JPY', '肯尼亚先令': 'KES',
    '吉尔吉斯斯坦索姆': 'KGS', '柬埔寨瑞尔': 'KHR', '基里巴斯元': 'AUD', '科摩罗法郎': 'KMF',
    '朝鲜圆': 'KPW', '韩元': 'KRW', '科威特第纳尔': 'KWD', '开曼群岛元': 'KYD',
    '哈萨克斯坦坚戈': 'KZT', '老挝基普': 'LAK', '黎巴嫩镑': 'LBP', '斯里兰卡卢比': 'LKR',
    '利比里亚元': 'LRD', '莱索托洛蒂': 'LSL', '南非兰特': 'ZAR', '利比亚第纳尔': 'LYD',
    '摩尔多瓦列伊': 'MDL', '马达加斯加阿里亚里': 'MGA', '马其顿代纳尔': 'MKD', '缅甸元': 'MMK',
    '蒙古图格里克': 'MNT', '澳门元': 'MOP', '毛里求斯卢比': 'MUR', '马尔代夫拉菲亚': 'MVR',
    '马拉维克瓦查': 'MWK', '墨西哥比索': 'MXN', '马来西亚林吉特': 'MYR', '莫桑比克梅蒂卡尔': 'MZN',
    '纳米比亚元': 'NAD', '太平洋法郎': 'XPF', '尼日利亚奈拉': 'NGN', '尼加拉瓜科多巴': 'NIO',
    '挪威克朗': 'NOK', '尼泊尔卢比': 'NPR', '阿曼里亚尔': 'OMR', '巴拿马巴波亚': 'PAB',
    '秘鲁索尔': 'PEN', '巴布亚新几内亚基那': 'PGK', '菲律宾比索': 'PHP', '巴基斯坦卢比': 'PKR',
    '波兰兹罗提': 'PLN', '巴拉圭瓜拉尼': 'PYG', '卡塔尔里亚尔': 'QAR', '罗马尼亚列伊': 'RON',
    '塞尔维亚第纳尔': 'RSD', '俄罗斯卢布': 'RUB', '卢旺达法郎': 'RWF', '沙特里亚尔': 'SAR',
    '所罗门群岛元': 'SBD', '塞舌尔卢比': 'SCR', '苏丹镑': 'SDG', '瑞典克朗': 'SEK',
    '塞拉利昂利昂': 'SLE', '索马里先令': 'SOS', '苏里南元': 'SRD', '南苏丹镑': 'SSP',
    '圣多美和普林西比多布拉': 'STN', '叙利亚镑': 'SYP', '斯威士兰里兰吉尼': 'SZL', '泰铢': 'THB',
    '塔吉克斯坦索莫尼': 'TJS', '土库曼斯坦马纳特': 'TMT', '突尼斯第纳尔': 'TND', '汤加潘加': 'TOP',
    '土耳其里拉': 'TRY', '特立尼达和多巴哥元': 'TTD', '图瓦卢元': 'AUD', '新台币': 'TWD',
    '坦桑尼亚先令': 'TZS', '乌克兰格里夫纳': 'UAH', '乌干达先令': 'UGX', '乌拉圭比索': 'UYU',
    '乌兹别克斯坦苏姆': 'UZS', '委内瑞拉玻利瓦尔': 'VES', '越南盾': 'VND', '瓦努阿图瓦图': 'VUV',
    '萨摩亚塔拉': 'WST', '也门里亚尔': 'YER', '赞比亚克瓦查': 'ZMW', '津巴布韦金': 'ZWG'
  };

  // 汇率以 CNY 为基准（1 人民币 = rates[X] 外币），模块级缓存 12 小时，
  // 切换国家不重复请求；「刷新汇率」强制回源。主源 open.er-api.com（每日更新，
  // CORS *），失败时回退 fawazahmed0 currency-api（Cloudflare Pages 镜像）。
  var fxCache = null;   // { rates: {USD:…}, date: '07 Dec 2026', at: ts }
  var fxPending = null;

  function loadFx(force) {
    if (!force && fxCache && Date.now() - fxCache.at < 12 * 3600 * 1000) return Promise.resolve(fxCache);
    if (fxPending) return fxPending;
    fxPending = fetch('https://open.er-api.com/v6/latest/CNY', { cache: 'no-store' })
      .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then(function (j) {
        if (!j || j.result !== 'success' || !j.rates || !j.rates.USD) throw new Error('bad payload');
        fxCache = { rates: j.rates, date: String(j.time_last_update_utc || '').slice(5, 16), at: Date.now() };
        return fxCache;
      })
      .catch(function () {
        return fetch('https://latest.currency-api.pages.dev/v1/currencies/cny.json', { cache: 'no-store' })
          .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
          .then(function (j) {
            if (!j || !j.cny || !j.cny.usd) throw new Error('bad payload');
            var rates = { CNY: 1 };
            Object.keys(j.cny).forEach(function (k) { rates[k.toUpperCase()] = j.cny[k]; });
            fxCache = { rates: rates, date: String(j.date || ''), at: Date.now() };
            return fxCache;
          });
      })
      .then(function (c) { fxPending = null; return c; },
            function (e) { fxPending = null; throw e; });
    return fxPending;
  }

  function fxNum(s) {
    var v = parseFloat(String(s).replace(/[,，\s]/g, ''));
    return isFinite(v) && v >= 0 ? v : NaN;
  }

  function fxFmt(v) {
    if (!isFinite(v)) return '';
    var a = Math.abs(v);
    var d = a >= 100 ? 2 : a >= 1 ? 3 : a >= 0.01 ? 4 : 6;
    return v.toLocaleString('zh-CN', { maximumFractionDigits: d });
  }

  /* ---------- 留学详细资料与实时更新 ---------- */

  // 详细留学资料：本地打包 assets/world-study.js（window.WorldStudy），
  // 打开地图时从 GitHub Pages 拉取同名文件热更新（CORS *），远端更新无需发版。
  // 远端结果缓存 sessionStorage 24 小时；失败静默回退本地资料。
  var STUDY_REMOTE_URL = 'https://pass-you.github.io/life/assets/world-study.js';
  var studyRemote = null;
  var studyRemotePending = null;

  function parseStudyJs(text) {
    var m = /window\.WorldStudy\s*=\s*(\{[\s\S]*\})\s*;?\s*$/.exec(String(text));
    if (!m) throw new Error('bad payload');
    var obj = JSON.parse(m[1]);
    if (!obj || typeof obj !== 'object') throw new Error('bad payload');
    return obj;
  }

  function loadStudyRemote(force) {
    if (!force && studyRemote) return Promise.resolve(studyRemote);
    if (studyRemotePending) return studyRemotePending;
    if (!force) {
      try {
        var saved = JSON.parse(sessionStorage.getItem('world-study-remote') || 'null');
        if (saved && saved.data && Date.now() - saved.at < 24 * 3600 * 1000) {
          studyRemote = saved.data;
          return Promise.resolve(studyRemote);
        }
      } catch (e) { /* 存储不可用则直接走网络 */ }
    }
    studyRemotePending = fetch(STUDY_REMOTE_URL, { cache: 'no-store' })
      .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.text(); })
      .then(function (t) {
        studyRemote = parseStudyJs(t);
        try {
          sessionStorage.setItem('world-study-remote', JSON.stringify({ at: Date.now(), data: studyRemote }));
        } catch (e) { /* 忽略存储失败 */ }
        return studyRemote;
      })
      .then(function (d) { studyRemotePending = null; return d; },
            function (e) { studyRemotePending = null; throw e; });
    return studyRemotePending;
  }

  function studyOf(code) {
    if (studyRemote && studyRemote[code]) return studyRemote[code];
    return (root.WorldStudy && root.WorldStudy[code]) || null;
  }

  // 留学动态：必应新闻 RSS 经 rss2json 转 JSON（CORS 反射任意 Origin，
  // GitHub Pages / 本机 / file:// 均可直连），按国家名检索留学政策新闻。
  // 模块级缓存 30 分钟，「刷新」强制回源；失败保留旧结果并提示。
  var newsCache = {};    // code → { items, at }
  var newsPending = {};  // code → Promise

  function fetchStudyNews(d, force) {
    var c = newsCache[d.code];
    if (!force && c && Date.now() - c.at < 30 * 60 * 1000) return Promise.resolve(c);
    if (newsPending[d.code]) return newsPending[d.code];
    var rss = 'https://www.bing.com/news/search?q=' + encodeURIComponent(d.name + ' 留学 政策') + '&format=rss';
    var url = 'https://api.rss2json.com/v1/api.json?rss_url=' + encodeURIComponent(rss);
    var p = fetch(url, { cache: 'no-store' })
      .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then(function (j) {
        if (!j || j.status !== 'ok' || !Array.isArray(j.items)) throw new Error('bad payload');
        var seen = {}, items = [];
        j.items.forEach(function (it) {
          var title = String(it.title || '').trim();
          var link = String(it.link || '');
          if (!title || !/^https?:\/\//i.test(link)) return;
          var key = title.replace(/\s+/g, '');
          if (seen[key]) return;
          seen[key] = 1;
          var t = Date.parse(String(it.pubDate || '').replace(' ', 'T'));
          items.push({ title: title, link: link, ts: isFinite(t) ? t : 0 });
        });
        items.sort(function (a, b) { return b.ts - a.ts; });
        var entry = { items: items.slice(0, 8), at: Date.now() };
        newsCache[d.code] = entry;
        return entry;
      })
      .then(function (e) { delete newsPending[d.code]; return e; },
            function (e) { delete newsPending[d.code]; throw e; });
    newsPending[d.code] = p;
    return p;
  }

  function newsDate(ts) {
    if (!ts) return '';
    var dt = new Date(ts);
    return dt.getFullYear() + '-' + String(dt.getMonth() + 1).padStart(2, '0') + '-' + String(dt.getDate()).padStart(2, '0');
  }

  /* ---------- 地图 ---------- */

  var session = null; // 当前打开的地图实例（单例）

  function open() {
    if (session) { session.stage.focus(); return; }
    if (!root.WorldData || !root.WorldData.length) return;

    var overlay = document.createElement('div');
    overlay.className = 'expense-modal world-modal';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', '世界地图');
    overlay.innerHTML =
      '<div class="world-stage" tabindex="-1">' +
      '<div class="world-map">' +
      '<div class="world-tiles"></div>' +
      '<div class="world-labels"></div>' +
      '<div class="world-topbar">' +
      '<button type="button" class="world-close" aria-label="关闭世界地图">×</button>' +
      '<div class="world-search">' +
      '<input type="search" class="world-search-input" placeholder="搜索国家 / 地区…" aria-label="搜索国家或地区" autocomplete="off">' +
      '<div class="world-search-list" hidden></div>' +
      '</div></div>' +
      '<div class="world-ctrl">' +
      '<button type="button" class="world-zoom-btn" data-zoom="1" aria-label="放大">＋</button>' +
      '<span class="world-zoom-level" aria-hidden="true"></span>' +
      '<button type="button" class="world-zoom-btn" data-zoom="-1" aria-label="缩小">－</button>' +
      '</div>' +
      '<button type="button" class="world-layer-btn" data-layer aria-label="切换卫星图">卫星</button>' +
      '<button type="button" class="world-home-btn" data-home aria-label="回到世界视图" title="回到世界视图">⌂</button>' +
      '<div class="world-scale"><span class="world-scale-bar"></span><span class="world-scale-text"></span></div>' +
      '<div class="world-copy">© 高德地图 / Esri · 数据仅供参考</div>' +
      '</div>' +
      '<aside class="world-country" hidden></aside>' +
      '</div>';
    document.body.appendChild(overlay);
    document.body.classList.add('modal-open');

    var mapEl = overlay.querySelector('.world-map');
    var tilesEl = overlay.querySelector('.world-tiles');
    var labelsEl = overlay.querySelector('.world-labels');
    var countryEl = overlay.querySelector('.world-country');
    var zoomLabel = overlay.querySelector('.world-zoom-level');
    var scaleBar = overlay.querySelector('.world-scale-bar');
    var scaleText = overlay.querySelector('.world-scale-text');
    var layerBtn = overlay.querySelector('[data-layer]');
    var searchInput = overlay.querySelector('.world-search-input');
    var searchList = overlay.querySelector('.world-search-list');

    var countries = root.WorldData.map(function (c) {
      var p = project(c.lat, c.lng);
      return { data: c, mx: p.x, my: p.y, el: null };
    });
    var byCode = {};
    countries.forEach(function (c) { byCode[c.data.code] = c; });

    var home = project(28, 12);
    var view = { cx: home.x, cy: home.y, z: MIN_Z };
    var layer = 'normal'; // normal | sate
    var W = 0, H = 0;
    var tileCache = new Map(); // key → {img, used, level, failed}
    var tileRangeKey = '';
    var renderQueued = false;
    var zoomAnim = null;   // {from,to,start,dur,ax,ay,sx,sy}
    var flyAnim = null;    // {fromCx,fromCy,fromZ,toCx,toCy,toZ,start,dur}
    var inertia = null;    // {vx,vy,last}
    var pointers = new Map();
    var pinchBase = null;
    var dragMoved = 0;
    var lastMoves = [];
    // setPointerCapture 会把 click 重定向到 mapEl，labelsEl 收不到国旗按钮的 click；
    // 且标签池每帧复用按钮，按住期间按钮可能改派给别国或被碰撞隐藏。
    // 因此 pointerdown 时记下国家代码，pointerup 原位抬起即按代码打开。
    var pressFlag = null;  // {code,x,y}
    var openCode = null;      // 当前打开详情的国家代码；再点同一国旗即关闭
    var flagTapHandled = false; // pointerup 已处理点按时抑制随后的 click，避免双触发
    var closed = false;

    function scaleOf(z) { return Math.pow(2, z) * 256 / (2 * HALF); } // px / 米

    function measure() {
      W = mapEl.clientWidth;
      H = mapEl.clientHeight;
    }

    function clampView() {
      view.z = clamp(view.z, MIN_Z, MAX_Z);
      var s = scaleOf(view.z);
      var halfW = W / 2 / s, halfH = H / 2 / s;
      view.cx = clamp(view.cx, -HALF + Math.min(halfW, HALF), HALF - Math.min(halfW, HALF));
      view.cy = clamp(view.cy, -Y_LIMIT + Math.min(halfH, Y_LIMIT), Y_LIMIT - Math.min(halfH, Y_LIMIT));
    }

    /* ----- 瓦片层：整数级网格 + 父级垫底 + pane transform ----- */

    function ensureTile(key, url, tx, ty, level, zi, zIndex) {
      var entry = tileCache.get(key);
      if (!entry) {
        var img = document.createElement('img');
        img.className = 'world-tile';
        img.alt = '';
        img.draggable = false;
        img.decoding = 'async';
        img.crossOrigin = 'anonymous'; // 空白检测要读像素，两源均带 CORS 头
        entry = { img: img, used: 0, level: level, failed: false, blank: false };
        img.addEventListener('load', function () {
          if (isBlankTile(img)) {
            entry.blank = true;
            img.classList.remove('is-ready');
            img.style.display = 'none';
          } else {
            img.classList.add('is-ready');
          }
        });
        img.addEventListener('error', function () {
          entry.failed = true;
          img.style.display = 'none';
        });
        tileCache.set(key, entry);
        img.src = url;
        tilesEl.appendChild(img);
      }
      var el = entry.img;
      entry.used = performance.now();
      var factor = Math.pow(2, zi - level); // 父级瓦片在 pane 里放大铺满
      var px = tx * 256 * factor - baseX, py = ty * 256 * factor - baseY;
      var size = 256 * factor;
      if (entry.px !== px || entry.py !== py || entry.size !== size) {
        entry.px = px; entry.py = py; entry.size = size;
        el.style.left = px + 'px';
        el.style.top = py + 'px';
        el.style.width = size + 'px';
        el.style.height = size + 'px';
      }
      el.style.zIndex = zIndex;
      return entry;
    }

    function pruneTiles(keep) {
      if (tileCache.size <= TILE_CACHE_MAX) return;
      var old = [];
      tileCache.forEach(function (entry, key) {
        if (!keep.has(key)) old.push([key, entry.used]);
      });
      old.sort(function (a, b) { return a[1] - b[1]; });
      var remove = tileCache.size - TILE_CACHE_MAX + 30;
      for (var i = 0; i < old.length && i < remove; i += 1) {
        var e = tileCache.get(old[i][0]);
        if (e) e.img.remove();
        tileCache.delete(old[i][0]);
      }
    }

    var paneZi = null;
    // 视野锚点（pane 坐标原点，单位：当前整数级世界像素）。Chromium 合成层
    // 坐标上限约 ±2^25 px，z18 全球像素达千万级，直接用世界坐标做 translate
    // 会被钳制导致整屏空白；改为相对锚点的小坐标，换级/漂移过大时重锚。
    var baseX = 0, baseY = 0;

    function renderTiles() {
      var zi = clamp(Math.round(view.z), MIN_Z, MAX_Z);
      var s = scaleOf(view.z);
      var paneScale = Math.pow(2, view.z - zi);
      var si = scaleOf(zi);
      var vcx = (view.cx + HALF) * si, vcy = (HALF - view.cy) * si;
      var offX = W / 2 - (vcx - baseX) * paneScale;
      var offY = H / 2 - (vcy - baseY) * paneScale;
      tilesEl.style.transform = 'translate(' + offX + 'px,' + offY + 'px) scale(' + paneScale + ')';
      if (zi !== paneZi || Math.abs(vcx - baseX) > 16384 || Math.abs(vcy - baseY) > 16384) {
        paneZi = zi;
        baseX = Math.round(vcx);
        baseY = Math.round(vcy);
        tileRangeKey = '';
      }

      var span0 = 2 * HALF / Math.pow(2, zi);
      var rangeKey = layer + '/' + zi + '/' +
        Math.floor((view.cx + HALF - W / 2 / s) / span0) + '/' + Math.floor((view.cx + HALF + W / 2 / s) / span0) + '/' +
        Math.floor((HALF - view.cy - H / 2 / s) / span0) + '/' + Math.floor((HALF - view.cy + H / 2 / s) / span0);
      if (rangeKey === tileRangeKey) return;
      tileRangeKey = rangeKey;

      var keep = new Set();
      // 当前级在最上，父级 z-1 / z-2 垫底：新瓦片没加载完时视野仍有图，不闪白。
      for (var back = 0; back <= FALLBACK_LEVELS; back += 1) {
        var L = zi - back;
        if (L < MIN_Z) break;
        var span = 2 * HALF / Math.pow(2, L); // 每瓦片米数
        var x0 = Math.floor((view.cx + HALF - W / 2 / s) / span) - 1;
        var x1 = Math.floor((view.cx + HALF + W / 2 / s) / span) + 1;
        var y0 = Math.floor((HALF - view.cy - H / 2 / s) / span) - 1;
        var y1 = Math.floor((HALF - view.cy + H / 2 / s) / span) + 1;
        var maxTile = Math.pow(2, L);
        var base = 30 - back * 10;
        for (var tx = x0; tx <= x1; tx += 1) {
          if (tx < 0 || tx >= maxTile) continue;
          for (var ty = y0; ty <= y1; ty += 1) {
            if (ty < 0 || ty >= maxTile) continue;
            if (layer === 'sate') {
              var ks = 'sate/' + L + '/' + tx + '/' + ty;
              keep.add(ks);
              ensureTile(ks, tileUrl('sate', tx, ty, L), tx, ty, L, zi, base);
              var kr = 'road/' + L + '/' + tx + '/' + ty;
              keep.add(kr);
              ensureTile(kr, tileUrl('road', tx, ty, L), tx, ty, L, zi, base + 1);
            } else {
              var kn = 'pl/' + L + '/' + tx + '/' + ty;
              keep.add(kn);
              ensureTile(kn, tileUrl('normal', tx, ty, L), tx, ty, L, zi, base);
            }
          }
        }
      }
      // 不在当前范围的瓦片隐藏；未加载完的取消请求，避免过期瓦片占满连接。
      tileCache.forEach(function (entry, key) {
        if (keep.has(key)) {
          if (!entry.failed && !entry.blank) entry.img.style.display = '';
          return;
        }
        if (!entry.img.complete) {
          entry.img.src = '';
          entry.img.remove();
          tileCache.delete(key);
        } else {
          entry.img.style.display = 'none';
        }
      });
      pruneTiles(keep);
    }

    /* ----- 国家标签层 ----- */

    var labelPool = [];
    function labelEl(i) {
      while (labelPool.length <= i) {
        var el = document.createElement('button');
        el.type = 'button';
        el.className = 'world-flag';
        labelsEl.appendChild(el);
        labelPool.push(el);
      }
      return labelPool[i];
    }

    function minAreaFor(z) {
      if (z < 4.5) return 700000;
      if (z < 5.5) return 180000;
      if (z < 7) return 40000;
      if (z < 9) return 4000;
      if (z < 11) return 300;
      return 0;
    }

    var sortedCountries = countries.slice().sort(function (a, b) {
      return a.data.tier - b.data.tier || b.data.area - a.data.area;
    });

    function renderLabels() {
      var s = scaleOf(view.z);
      var minArea = minAreaFor(view.z);
      var placed = [];
      var used = 0;
      for (var i = 0; i < sortedCountries.length; i += 1) {
        var c = sortedCountries[i];
        var d = c.data;
        if (d.tier > 1 && d.area < minArea) continue;
        var sx = (c.mx - view.cx) * s + W / 2;
        var sy = H / 2 - (c.my - view.cy) * s;
        if (sx < -80 || sx > W + 80 || sy < -30 || sy > H + 30) continue;
        var w = d.name.length * 13 + 30;
        var box = { l: sx - w / 2, r: sx + w / 2, t: sy - 13, b: sy + 13 };
        var hit = false;
        for (var j = 0; j < placed.length; j += 1) {
          var p = placed[j];
          if (box.l < p.r && box.r > p.l && box.t < p.b && box.b > p.t) { hit = true; break; }
        }
        if (hit) continue;
        placed.push(box);
        var el = labelEl(used);
        used += 1;
        if (el.dataset.code !== d.code) {
          el.dataset.code = d.code;
          el.innerHTML = '<img src="assets/vendor/flags/' + d.code.toLowerCase() +
            '-40.png" alt="" draggable="false"><span>' + esc(d.name) + '</span>';
          el.setAttribute('aria-label', '查看' + d.name);
        }
        el.style.transform = 'translate(' + sx + 'px,' + sy + 'px) translate(-50%,-50%)';
        el.style.display = '';
        el.style.zIndex = 10 + (3 - d.tier);
      }
      for (var k = used; k < labelPool.length; k += 1) labelPool[k].style.display = 'none';
    }

    /* ----- 比例尺与级别 ----- */

    function renderHud() {
      zoomLabel.textContent = 'z' + Math.round(view.z);
      var ll = unproject(view.cx, view.cy);
      var metersPerPx = Math.cos(ll[1] * Math.PI / 180) / scaleOf(view.z);
      var target = 90 * metersPerPx;
      var pow = Math.pow(10, Math.floor(Math.log10(target)));
      var nice = target / pow >= 5 ? 5 * pow : target / pow >= 2 ? 2 * pow : pow;
      var px = nice / metersPerPx;
      scaleBar.style.width = px + 'px';
      scaleText.textContent = nice >= 1000 ? (nice / 1000) + ' 公里' : nice + ' 米';
    }

    function render() {
      renderQueued = false;
      if (closed) return;
      var now = performance.now();
      if (flyAnim) {
        var t = clamp((now - flyAnim.start) / flyAnim.dur, 0, 1);
        var e = easeInOut(t);
        view.cx = flyAnim.fromCx + (flyAnim.toCx - flyAnim.fromCx) * e;
        view.cy = flyAnim.fromCy + (flyAnim.toCy - flyAnim.fromCy) * e;
        view.z = flyAnim.fromZ + (flyAnim.toZ - flyAnim.fromZ) * e;
        if (t >= 1) flyAnim = null; else requestRender();
      }
      if (zoomAnim) {
        var tz = clamp((now - zoomAnim.start) / zoomAnim.dur, 0, 1);
        view.z = zoomAnim.from + (zoomAnim.to - zoomAnim.from) * easeOut(tz);
        var sc = scaleOf(view.z);
        view.cx = zoomAnim.ax - (zoomAnim.sx - W / 2) / sc;
        view.cy = zoomAnim.ay + (zoomAnim.sy - H / 2) / sc;
        if (tz >= 1) zoomAnim = null; else requestRender();
      }
      if (inertia) {
        var dt = now - inertia.last;
        inertia.last = now;
        var sc2 = scaleOf(view.z);
        view.cx -= inertia.vx * dt / sc2;
        view.cy += inertia.vy * dt / sc2;
        var decay = Math.pow(0.92, dt / 16.7);
        inertia.vx *= decay;
        inertia.vy *= decay;
        if (Math.abs(inertia.vx) < 0.015 && Math.abs(inertia.vy) < 0.015) inertia = null;
        else requestRender();
      }
      clampView();
      renderTiles();
      renderLabels();
      renderHud();
    }

    function requestRender() {
      if (renderQueued || closed) return;
      renderQueued = true;
      requestAnimationFrame(render);
    }

    /* ----- 动画辅助 ----- */

    function stopAnims() { zoomAnim = null; flyAnim = null; inertia = null; }

    function zoomTo(target, sx, sy, dur) {
      target = clamp(target, MIN_Z, MAX_Z);
      var s = scaleOf(view.z);
      zoomAnim = {
        from: view.z, to: target, start: performance.now(), dur: dur || 200,
        ax: view.cx + (sx - W / 2) / s, ay: view.cy - (sy - H / 2) / s,
        sx: sx, sy: sy
      };
      flyAnim = null;
      inertia = null;
      requestRender();
    }

    function flyTo(mx, my, z, offsetX, offsetY) {
      stopAnims();
      var s = scaleOf(z);
      flyAnim = {
        fromCx: view.cx, fromCy: view.cy, fromZ: view.z,
        toCx: mx + (offsetX || 0) / s, toCy: my - (offsetY || 0) / s, toZ: clamp(z, MIN_Z, MAX_Z),
        start: performance.now(), dur: 620
      };
      requestRender();
    }

    function countryZoom(c) {
      var a = c.data.area;
      if (a > 3000000) return 4.6;
      if (a > 800000) return 5.4;
      if (a > 150000) return 6.2;
      if (a > 20000) return 7.2;
      if (a > 2000) return 8.6;
      return 10;
    }

    /* ----- 交互 ----- */

    mapEl.addEventListener('pointerdown', function (ev) {
      if (ev.target.closest('.world-topbar, .world-ctrl, .world-layer-btn, .world-home-btn')) return;
      try { mapEl.setPointerCapture(ev.pointerId); } catch (err) { /* 合成事件无活动指针 */ }
      pointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
      stopAnims();
      dragMoved = 0;
      lastMoves = [];
      flagTapHandled = false;
      var downFlag = ev.target.closest ? ev.target.closest('.world-flag') : null;
      pressFlag = downFlag ? { code: downFlag.dataset.code, x: ev.clientX, y: ev.clientY } : null;
      if (pointers.size === 2) {
        var pts = Array.from(pointers.values());
        pinchBase = {
          dist: Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y),
          z: view.z,
          midX: (pts[0].x + pts[1].x) / 2, midY: (pts[0].y + pts[1].y) / 2
        };
        var rect = mapEl.getBoundingClientRect();
        var s = scaleOf(view.z);
        pinchBase.ax = view.cx + (pinchBase.midX - rect.left - W / 2) / s;
        pinchBase.ay = view.cy - (pinchBase.midY - rect.top - H / 2) / s;
        pressFlag = null;
      } else {
        pinchBase = null;
      }
    });

    mapEl.addEventListener('pointermove', function (ev) {
      var pt = pointers.get(ev.pointerId);
      if (!pt) return;
      var dx = ev.clientX - pt.x, dy = ev.clientY - pt.y;
      pt.x = ev.clientX; pt.y = ev.clientY;
      dragMoved += Math.abs(dx) + Math.abs(dy);
      if (pointers.size === 1) {
        var s = scaleOf(view.z);
        view.cx -= dx / s;
        view.cy += dy / s;
        lastMoves.push({ t: performance.now(), dx: dx, dy: dy });
        if (lastMoves.length > 6) lastMoves.shift();
        requestRender();
      } else if (pointers.size === 2 && pinchBase) {
        var pts = Array.from(pointers.values());
        var dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
        var midX = (pts[0].x + pts[1].x) / 2, midY = (pts[0].y + pts[1].y) / 2;
        var rect = mapEl.getBoundingClientRect();
        view.z = clamp(pinchBase.z + Math.log2(dist / Math.max(1, pinchBase.dist)), MIN_Z, MAX_Z);
        var s2 = scaleOf(view.z);
        view.cx = pinchBase.ax - (midX - rect.left - W / 2) / s2;
        view.cy = pinchBase.ay + (midY - rect.top - H / 2) / s2;
        requestRender();
      }
    });

    function endPointer(ev) {
      if (!pointers.has(ev.pointerId)) return;
      pointers.delete(ev.pointerId);
      if (pointers.size < 2) pinchBase = null;
      if (pressFlag && pointers.size === 0) {
        var pf = pressFlag;
        pressFlag = null;
        var lifted = Math.abs(ev.clientX - pf.x) + Math.abs(ev.clientY - pf.y);
        if (dragMoved <= 8 && lifted <= 8 && byCode[pf.code]) {
          flagTapHandled = true;
          setTimeout(function () { flagTapHandled = false; }, 0);
          openCountry(pf.code);
          return;
        }
      }
      pressFlag = null;
      if (pointers.size === 0 && dragMoved > 8 && lastMoves.length >= 2) {
        var now = performance.now();
        var recent = lastMoves.filter(function (m) { return now - m.t < 90; });
        if (recent.length >= 2) {
          var span = now - recent[0].t;
          var sx = 0, sy = 0;
          recent.forEach(function (m) { sx += m.dx; sy += m.dy; });
          if (span > 0) inertia = { vx: sx / span, vy: sy / span, last: now };
          requestRender();
        }
      }
    }
    mapEl.addEventListener('pointerup', endPointer);
    mapEl.addEventListener('pointercancel', endPointer);

    mapEl.addEventListener('wheel', function (ev) {
      ev.preventDefault();
      var rect = mapEl.getBoundingClientRect();
      var step = clamp(-ev.deltaY, -240, 240) * 0.0045;
      var base = zoomAnim ? zoomAnim.to : view.z;
      zoomTo(base + step, ev.clientX - rect.left, ev.clientY - rect.top, 180);
    }, { passive: false });

    mapEl.addEventListener('dblclick', function (ev) {
      if (ev.target.closest('.world-topbar, .world-ctrl, .world-layer-btn, .world-home-btn')) return;
      ev.preventDefault();
      var rect = mapEl.getBoundingClientRect();
      zoomTo(Math.round(view.z) + 1, ev.clientX - rect.left, ev.clientY - rect.top, 260);
    });

    labelsEl.addEventListener('click', function (ev) {
      var flag = ev.target.closest('.world-flag');
      if (flagTapHandled) { flagTapHandled = false; return; }
      if (!flag || dragMoved > 8) return;
      openCountry(flag.dataset.code);
    });

    overlay.querySelector('[data-zoom="1"]').addEventListener('click', function () {
      zoomTo(Math.round(view.z) + 1, W / 2, H / 2, 240);
    });
    overlay.querySelector('[data-zoom="-1"]').addEventListener('click', function () {
      zoomTo(Math.round(view.z) - 1, W / 2, H / 2, 240);
    });
    overlay.querySelector('[data-home]').addEventListener('click', function () {
      closeCountry();
      flyTo(home.x, home.y, MIN_Z, 0);
    });

    layerBtn.addEventListener('click', function () {
      layer = layer === 'normal' ? 'sate' : 'normal';
      layerBtn.textContent = layer === 'normal' ? '卫星' : '地图';
      layerBtn.classList.toggle('is-sate', layer === 'sate');
      layerBtn.setAttribute('aria-label', layer === 'normal' ? '切换卫星图' : '切换普通地图');
      tileCache.forEach(function (entry) { entry.img.remove(); });
      tileCache.clear();
      tileRangeKey = '';
      paneZi = null;
      requestRender();
    });

    mapEl.addEventListener('keydown', function (ev) {
      var s = scaleOf(view.z);
      var step = 120 / s;
      if (ev.key === 'ArrowLeft') { view.cx -= step; }
      else if (ev.key === 'ArrowRight') { view.cx += step; }
      else if (ev.key === 'ArrowUp') { view.cy += step; }
      else if (ev.key === 'ArrowDown') { view.cy -= step; }
      else if (ev.key === '+' || ev.key === '=') { zoomTo(Math.round(view.z) + 1, W / 2, H / 2, 240); }
      else if (ev.key === '-' || ev.key === '_') { zoomTo(Math.round(view.z) - 1, W / 2, H / 2, 240); }
      else return;
      ev.preventDefault();
      requestRender();
    });

    /* ----- 搜索 ----- */

    function searchMatches(q) {
      q = q.trim().toLowerCase();
      if (!q) return [];
      var out = [];
      for (var i = 0; i < countries.length; i += 1) {
        var d = countries[i].data;
        if (d.name.toLowerCase().indexOf(q) >= 0 || d.en.toLowerCase().indexOf(q) >= 0 ||
            d.code.toLowerCase() === q) out.push(countries[i]);
        if (out.length >= 8) break;
      }
      return out;
    }

    function renderSearch() {
      var matches = searchMatches(searchInput.value);
      if (!matches.length) { searchList.hidden = true; searchList.innerHTML = ''; return; }
      searchList.innerHTML = matches.map(function (c) {
        return '<button type="button" class="world-search-item" data-code="' + c.data.code + '">' +
          '<img src="assets/vendor/flags/' + c.data.code.toLowerCase() + '-40.png" alt="">' +
          '<span>' + esc(c.data.name) + '</span><em>' + esc(c.data.en) + '</em></button>';
      }).join('');
      searchList.hidden = false;
    }

    searchInput.addEventListener('input', renderSearch);
    searchInput.addEventListener('keydown', function (ev) {
      if (ev.key === 'Enter') {
        var first = searchList.querySelector('.world-search-item');
        if (first) { openCountry(first.dataset.code); searchList.hidden = true; searchInput.blur(); }
      } else if (ev.key === 'Escape') {
        searchList.hidden = true;
        searchInput.blur();
        ev.stopPropagation();
      }
    });
    searchList.addEventListener('click', function (ev) {
      var item = ev.target.closest('.world-search-item');
      if (!item) return;
      openCountry(item.dataset.code);
      searchList.hidden = true;
    });
    document.addEventListener('pointerdown', function (ev) {
      if (!overlay.contains(ev.target) || !ev.target.closest('.world-search')) searchList.hidden = true;
    });

    /* ----- 国家详情页 ----- */

    function studyReqHtml(text) {
      var m = /^([\s\S]*?)研究生[：:]\s*([\s\S]*)$/.exec(text);
      if (m && /本科[：:]/.test(m[1])) {
        var bachelor = m[1].replace(/^本科[：:]\s*/, '').replace(/[；;。\s]+$/, '');
        return '<div class="world-req"><h4>本科</h4><p>' + esc(bachelor) + '</p></div>' +
          '<div class="world-req"><h4>研究生</h4><p>' + esc(m[2].trim()) + '</p></div>';
      }
      return '<p>' + esc(text) + '</p>';
    }

    function fxSectionHtml(d) {
      var seen = {}, opts = [];
      d.currencies.forEach(function (n) {
        var code = FX_CODES[n];
        if (!code || code === 'CNY' || seen[code]) return;
        seen[code] = 1;
        opts.push({ code: code, name: n });
      });
      if (!opts.length) {
        return '<section class="world-sec"><h3>汇率换算</h3><p>本国流通货币即人民币，无需换算。</p></section>';
      }
      return '<section class="world-sec"><h3>汇率换算</h3>' +
        '<div class="world-fx" data-code="' + opts[0].code + '" data-name="' + esc(opts[0].name) + '">' +
        (opts.length > 1 ? '<select class="world-fx-select" aria-label="选择货币">' + opts.map(function (o) {
          return '<option value="' + o.code + '" data-name="' + esc(o.name) + '">' + esc(o.name) + ' ' + o.code + '</option>';
        }).join('') + '</select>' : '') +
        '<div class="world-fx-status">正在获取实时汇率…</div>' +
        '<div class="world-fx-body" hidden>' +
        '<div class="world-fx-row"><input class="world-fx-input" data-fx="cny" inputmode="decimal" autocomplete="off" value="100" aria-label="人民币金额"><span class="world-fx-unit">人民币 CNY</span></div>' +
        '<div class="world-fx-row"><input class="world-fx-input" data-fx="local" inputmode="decimal" autocomplete="off" aria-label="当地货币金额"><span class="world-fx-unit world-fx-local-label"></span></div>' +
        '<div class="world-fx-rate"></div>' +
        '</div>' +
        '<div class="world-fx-foot"><span class="world-fx-date"></span><button type="button" class="world-fx-refresh">刷新汇率</button></div>' +
        '</div></section>';
    }

    function wireFx() {
      var box = countryEl.querySelector('.world-fx');
      if (!box) return;
      var sel = box.querySelector('.world-fx-select');
      var status = box.querySelector('.world-fx-status');
      var body = box.querySelector('.world-fx-body');
      var cnyIn = box.querySelector('[data-fx="cny"]');
      var locIn = box.querySelector('[data-fx="local"]');
      var rateEl = box.querySelector('.world-fx-rate');
      var dateEl = box.querySelector('.world-fx-date');
      var refreshBtn = box.querySelector('.world-fx-refresh');
      var label = box.querySelector('.world-fx-local-label');
      var rate = NaN;

      function code() { return sel ? sel.value : box.dataset.code; }
      function name() { return sel ? sel.selectedOptions[0].dataset.name : box.dataset.name; }

      function calc(fromCny) {
        if (!isFinite(rate)) return;
        if (fromCny) {
          var v = fxNum(cnyIn.value);
          locIn.value = isFinite(v) ? fxFmt(v * rate) : '';
        } else {
          var w = fxNum(locIn.value);
          cnyIn.value = isFinite(w) ? fxFmt(w / rate) : '';
        }
      }

      function apply(c) {
        var r = c.rates[code()];
        if (!r) {
          rate = NaN;
          body.hidden = true;
          status.hidden = false;
          status.textContent = name() + '暂无公开实时汇率（国际汇率源未收录）。';
          dateEl.textContent = '';
          return;
        }
        rate = r;
        status.hidden = true;
        body.hidden = false;
        label.textContent = name() + ' ' + code();
        rateEl.textContent = '1 人民币 ≈ ' + fxFmt(r) + ' ' + name() + ' · 1 ' + name() + ' ≈ ' + fxFmt(1 / r) + ' 人民币';
        dateEl.textContent = '汇率更新于 ' + c.date + ' · 每日更新，仅供参考';
        calc(true);
      }

      function load(force) {
        status.hidden = false;
        status.textContent = '正在获取实时汇率…';
        body.hidden = true;
        refreshBtn.disabled = true;
        loadFx(force).then(function (c) {
          if (!box.isConnected) return;   // 面板已切换/关闭，丢弃过期结果
          refreshBtn.disabled = false;
          apply(c);
        }, function () {
          if (!box.isConnected) return;
          refreshBtn.disabled = false;
          status.textContent = '汇率获取失败：请检查网络后点「刷新汇率」重试。';
        });
      }

      cnyIn.addEventListener('input', function () { calc(true); });
      locIn.addEventListener('input', function () { calc(false); });
      if (sel) sel.addEventListener('change', function () { if (fxCache) apply(fxCache); });
      refreshBtn.addEventListener('click', function () { load(true); });
      load(false);
    }

    /* 留学详细资料（有打包/热更新数据时展开为完整攻略，否则回退基础三段） */
    function studyDetailInner(d) {
      var s = studyOf(d.code);
      var reqHtml = '<h4 class="world-req-title">申请条件</h4>' + studyReqHtml(d.studyReq);
      if (!s) {
        return '<div class="world-req"><h4>可行性</h4><p>' + esc(d.studyFeasibility) + '</p></div>' +
          '<div class="world-req"><h4>留学成本</h4><p>' + esc(d.studyCost) + '</p></div>' + reqHtml;
      }
      var h = '';
      if (s.overview) h += '<div class="world-req"><h4>总览</h4><p>' + esc(s.overview) + '</p></div>';
      if (s.system) h += '<div class="world-req"><h4>教育体系与学制</h4><p>' + esc(s.system) + '</p></div>';
      if (Array.isArray(s.unis) && s.unis.length) {
        h += '<h4 class="world-req-title">代表院校（QS 世界排名）</h4>' +
          '<div class="world-table-wrap"><table class="world-table"><thead><tr>' +
          '<th>院校</th><th>QS</th><th>城市</th><th>优势专业</th></tr></thead><tbody>' +
          s.unis.map(function (u) {
            return '<tr><td><strong>' + esc(u.name) + '</strong><span class="world-table-en">' + esc(u.en || '') + '</span></td>' +
              '<td class="world-table-num">' + (u.qs ? esc(String(u.qs)) : '—') + '</td>' +
              '<td>' + esc(u.city || '') + '</td><td>' + esc(u.strengths || '') + '</td></tr>';
          }).join('') + '</tbody></table></div>';
      }
      if (Array.isArray(s.costs) && s.costs.length) {
        h += '<h4 class="world-req-title">费用明细（参考区间）</h4>' +
          '<div class="world-table-wrap"><table class="world-table"><thead><tr>' +
          '<th>项目</th><th>当地货币</th><th>约合人民币</th></tr></thead><tbody>' +
          s.costs.map(function (r) {
            return '<tr><td>' + esc(r.item) + '</td><td>' + esc(r.local) + '</td><td>' + esc(r.cny) + '</td></tr>';
          }).join('') + '</tbody></table></div>';
      }
      if (s.lang) h += '<div class="world-req"><h4>语言与标化考试</h4><p>' + esc(s.lang) + '</p></div>';
      if (Array.isArray(s.timeline) && s.timeline.length) {
        h += '<h4 class="world-req-title">申请时间线</h4><ol class="world-timeline">' +
          s.timeline.map(function (t) {
            return '<li><span class="world-timeline-when">' + esc(t.when) + '</span><span>' + esc(t.todo) + '</span></li>';
          }).join('') + '</ol>';
      }
      if (s.visa) h += '<div class="world-req"><h4>学生签证</h4><p>' + esc(s.visa) + '</p></div>';
      if (s.scholarship) h += '<div class="world-req"><h4>奖学金</h4><p>' + esc(s.scholarship) + '</p></div>';
      if (s.work) h += '<div class="world-req"><h4>打工与毕业去向</h4><p>' + esc(s.work) + '</p></div>';
      if (s.tips) h += '<div class="world-req"><h4>实用建议</h4><p>' + esc(s.tips) + '</p></div>';
      h += reqHtml;
      if (s.updated) h += '<p class="world-study-updated">资料整理于 ' + esc(s.updated) + ' · 联网时自动获取最新版</p>';
      return h;
    }

    function studyNewsHtml() {
      return '<section class="world-sec"><h3>留学动态</h3>' +
        '<div class="world-news">' +
        '<div class="world-news-status">正在获取最新留学动态…</div>' +
        '<ul class="world-news-list" hidden></ul>' +
        '<div class="world-news-foot"><span class="world-news-date"></span>' +
        '<button type="button" class="world-news-refresh">刷新动态</button></div>' +
        '</div></section>';
    }

    function wireStudyNews(d) {
      var box = countryEl.querySelector('.world-news');
      if (!box) return;
      var status = box.querySelector('.world-news-status');
      var list = box.querySelector('.world-news-list');
      var dateEl = box.querySelector('.world-news-date');
      var btn = box.querySelector('.world-news-refresh');

      function render(entry, staleNote) {
        if (!entry.items.length) {
          list.hidden = true;
          status.hidden = false;
          status.textContent = '暂时没有检索到近期留学新闻，可稍后点「刷新动态」重试。';
        } else {
          status.hidden = !staleNote;
          if (staleNote) status.textContent = staleNote;
          list.hidden = false;
          list.innerHTML = entry.items.map(function (it) {
            return '<li><a href="' + esc(it.link) + '" target="_blank" rel="noopener noreferrer">' +
              esc(it.title) + '</a>' + (it.ts ? '<time>' + newsDate(it.ts) + '</time>' : '') + '</li>';
          }).join('');
        }
        var dt = new Date(entry.at);
        dateEl.textContent = '动态抓取于 ' + String(dt.getHours()).padStart(2, '0') + ':' + String(dt.getMinutes()).padStart(2, '0') +
          ' · 来源：必应新闻 · 点击标题查看原文';
      }

      function load(force) {
        status.hidden = false;
        status.textContent = '正在获取最新留学动态…';
        list.hidden = true;
        btn.disabled = true;
        fetchStudyNews(d, force).then(function (entry) {
          if (!box.isConnected) return;
          btn.disabled = false;
          render(entry);
        }, function () {
          if (!box.isConnected) return;
          btn.disabled = false;
          var old = newsCache[d.code];
          if (old) render(old, '最新获取失败，显示的是之前抓取的动态；可点「刷新动态」重试。');
          else {
            status.textContent = '留学动态获取失败：请检查网络后点「刷新动态」重试。';
            dateEl.textContent = '';
          }
        });
      }

      btn.addEventListener('click', function () { load(true); });
      load(false);
    }

    function openCountry(code) {
      var c = byCode[code];
      if (!c) return;
      if (openCode === code && !countryEl.hidden) { closeCountry(); return; }
      openCode = code;
      var d = c.data;
      var lc = code.toLowerCase();
      countryEl.innerHTML =
        '<div class="world-country-scroll">' +
        '<div class="world-country-inner">' +
        '<div class="world-country-head">' +
        '<img class="world-country-flag" src="assets/vendor/flags/' + lc + '-160.png" alt="' + esc(d.name) + '国旗">' +
        '<div><h2>' + esc(d.name) + '</h2><p class="world-country-en">' + esc(d.en) + '</p></div>' +
        '<button type="button" class="world-country-close" aria-label="返回地图">× 返回地图</button>' +
        '</div>' +
        '<dl class="world-meta">' +
        (d.capital ? '<div><dt>首都</dt><dd>' + esc(d.capital) + '</dd></div>' : '') +
        '<div><dt>地区</dt><dd>' + esc(d.region + (d.subregion ? ' · ' + d.subregion : '')) + '</dd></div>' +
        (d.area ? '<div><dt>面积</dt><dd>' + fmtArea(d.area) + '</dd></div>' : '') +
        (d.langs.length ? '<div><dt>语言</dt><dd>' + esc(d.langs.join('、')) + '</dd></div>' : '') +
        (d.currencies.length ? '<div><dt>货币</dt><dd>' + esc(d.currencies.join('、')) + '</dd></div>' : '') +
        '</dl>' +
        '<section class="world-sec"><h3>国家简介</h3><p>' + esc(d.intro) + '</p></section>' +
        '<section class="world-sec"><h3>语言</h3>' +
        '<div class="world-req"><h4>官方语言</h4><p>' + esc(d.langOfficial) + '</p></div>' +
        '<div class="world-req"><h4>民间使用</h4><p>' + esc(d.langFolk) + '</p></div>' +
        '</section>' +
        '<section class="world-sec"><h3>留学</h3>' +
        '<div class="world-study-detail">' + studyDetailInner(d) + '</div>' +
        '</section>' +
        studyNewsHtml() +
        '<section class="world-sec"><h3>生活成本</h3><p>' + esc(d.livingCost) + '</p></section>' +
        fxSectionHtml(d) +
        '<p class="world-note">费用为估算区间，申请前请以院校官网与使领馆最新要求为准；留学动态来自公开新闻检索，仅供参考。</p>' +
        '</div></div>';
      countryEl.hidden = false;
      overlay.classList.add('has-country');
      countryEl.querySelector('.world-country-close').addEventListener('click', closeCountry);
      countryEl.querySelector('.world-country-scroll').scrollTop = 0;
      wireFx();
      wireStudyNews(d);
      // 全屏详情盖住地图；先把视野飞到该国，关闭详情回到地图时即为该国视角
      flyTo(c.mx, c.my, Math.max(countryZoom(c), Math.min(view.z, 8)), 0, 0);
    }

    function closeCountry() {
      openCode = null;
      overlay.classList.remove('has-country');
      countryEl.hidden = true;
      countryEl.innerHTML = '';
    }

    /* ----- 关闭与生命周期 ----- */

    function close() {
      if (closed) return;
      closed = true;
      stopAnims();
      window.removeEventListener('hashchange', close);
      document.removeEventListener('keydown', onKey);
      resizeObserver.disconnect();
      overlay.remove();
      document.body.classList.remove('modal-open');
      tileCache.clear();
      session = null;
    }

    function onKey(ev) {
      if (ev.key !== 'Escape') return;
      if (!countryEl.hidden) { closeCountry(); ev.stopPropagation(); }
      else close();
    }

    overlay.querySelector('.world-close').addEventListener('click', close);
    document.addEventListener('keydown', onKey);
    window.addEventListener('hashchange', close);

    // 打开地图即静默检查远端留学资料更新；有新数据且详情页开着时原位刷新留学区块
    loadStudyRemote(false).then(function (remote) {
      if (closed || !remote || countryEl.hidden || !openCode) return;
      var box = countryEl.querySelector('.world-study-detail');
      var c = byCode[openCode];
      if (box && c) box.innerHTML = studyDetailInner(c.data);
    }, function () { /* 离线/远端不可达：静默用本地打包资料 */ });

    var resizeObserver = new ResizeObserver(function () {
      measure();
      tileRangeKey = '';
      requestRender();
    });
    resizeObserver.observe(mapEl);

    session = { stage: overlay.querySelector('.world-stage'), close: close };
    measure();
    requestRender();
    mapEl.focus({ preventScroll: true });
  }

  root.WorldMap = { open: open };
})(typeof window !== 'undefined' ? window : this);