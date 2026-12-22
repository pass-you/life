/* 世界模块：世界地图 + 国家详情页。
 *
 * 底图为「全球单源」：每个图源独立覆盖全球（不再按中国/海外拼接，消除坐标系
 * 接缝），用户可在「图源」面板切换，选择记忆在本地：
 *   - 百度地图（默认）：BD09 墨卡托，全球中文注记，最高 z19；内置
 *     WGS84→GCJ02→BD09ll→BD09MC 换算，国旗标签与底图严格对齐；瓦片带当日
 *     udt 版本参数，加载即取服务端最新版本。
 *   - Google 地图：全球中文注记（hl=zh-CN），最高 z20；中国街道瓦片内容为
 *     GCJ02，按瓦片中心偏移量逐瓦片纠偏与 WGS84 标签对齐；卫星为 WGS84。
 *   - Esri 世界图：全球覆盖（英文注记），街道 z18 / 影像 z19；影像层通过官方
 *     identify 接口查询当前视野中心的真实采集年月与分辨率并展示。
 * 所有源均为在线实时瓦片，无本地快照；「强制刷新」绕过缓存取最新。
 * 空白占位瓦片自动检测隐藏，露出父级垫底，任何级别都不白屏。
 *
 * 渲染：整数级瓦片网格 + 容器 transform 连续缩放。拖动/捏合/滚轮每帧只改
 * 一个 transform；保留父级（z-1、z-2）已加载瓦片垫底，切换图层/图源时旧瓦片
 * 留作垫底、新瓦片就绪后才撤下，全程不闪白；新瓦片淡入。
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

  /* ---------- 百度 BD09 墨卡托换算（系数表与百度官方一致） ---------- */

  var LL2MC = [
    [-0.0015702102444, 111320.7020616939, 1704480524535203, -10338987376042340, 26112667856603880, -35149669176653700, 26595700718403920, -10725012454188240, 1800819912950474, 82.5],
    [0.0008277824516172526, 111320.7020463578, 647795574.6671607, -4082003173.641316, 10774905663.51142, -15171875531.51559, 12053065338.62167, -5124939663.577472, 913311935.9512032, 67.5],
    [0.00337398766765, 111320.7020202162, 4481351.045890365, -23393751.19931662, 79682215.47186455, -115964993.2797253, 97236711.15602145, -43661946.33752821, 8477230.501135234, 52.5],
    [0.00220636496208, 111320.7020209128, 51751.86112841131, 3796838.990840637, 992013.7397791013, -1221952.21711287, 1340652.697009075, -620943.6990984312, 144416.9293806241, 37.5],
    [-0.0003441963504368392, 111320.7020576856, 278.2353980772752, 2485758.690035394, 6070.750963243378, 54821.18345352118, 9540.606633304236, -2710.55326746645, 1405.483844121726, 22.5],
    [-0.0003218135878613132, 111320.7020701615, 0.00369383431289, 823725.6402795718, 0.46104986909093, 2351.343141331292, 1.58060784298199, 8.77738589078284, 0.37238884252424, 7.45]
  ];
  var MC2LL = [
    [1.410526172116255e-8, 0.00000898305509648872, -1.9939833816331, 200.9824383106796, -187.2403703815547, 91.6087516669843, -23.38765649603339, 2.57121317296198, -0.03801003308653, 17337981.2],
    [-7.435856389565537e-9, 0.000008983055097726239, -0.78625201886289, 96.32687599759846, -1.85204757529826, -59.36935905485877, 47.40033549296737, -16.50741931063887, 2.28786674699375, 10260144.86],
    [-3.030883460898826e-8, 0.000008983055099835726, 0.30071316287616, 59.74293618442277, 7.357984074871, -25.38371002664745, 13.45380521110908, -3.29883767235584, 0.32710905363475, 6856817.37],
    [-1.981981304930552e-8, 0.000008983055099779535, 0.03278182852591, 40.31678527705744, 0.65659298677277, -4.44255534477492, 0.85341911805263, 0.12923347998204, -0.04625736007561, 4482777.06],
    [3.09191371068437e-9, 0.000008983055096812155, 0.00006995724062, 23.10934304144901, -0.00023663490511, -0.6321817810242, -0.00663494467042, 0.03430082397953, -0.00466043876332, 2555164.4],
    [2.890871144776878e-9, 0.000008983055095805407, -3.068298e-8, 7.47137025468032, -0.00000353937994, -0.02145144861037, -0.00001234426596, 0.00010322952773, -0.00000323890364, 826088.5]
  ];

  function mcConvert(x, y, table) {
    var f = null;
    for (var i = 0; i < table.length; i += 1) {
      if (Math.abs(y) >= table[i][9]) { f = table[i]; break; }
    }
    if (!f) f = table[table.length - 1];
    var d = Math.abs(y) / f[9];
    var v = f[2] + f[3] * d + f[4] * d * d + f[5] * d * d * d + f[6] * Math.pow(d, 4) +
      f[7] * Math.pow(d, 5) + f[8] * Math.pow(d, 6);
    return [
      (f[0] + f[1] * Math.abs(x)) * (x < 0 ? -1 : 1),
      v * (y < 0 ? -1 : 1)
    ];
  }

  var X_PI = Math.PI * 3000 / 180;

  function wgsToGcj(lng, lat) {
    if (!(lng > 72.004 && lng < 137.8347 && lat > 0.8293 && lat < 55.8271)) return [lng, lat];
    var a = 6378245.0, ee = 0.00669342162296594323;
    function tLat(x, y) {
      var r = -100 + 2 * x + 3 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
      r += (20 * Math.sin(6 * x * Math.PI) + 20 * Math.sin(2 * x * Math.PI)) * 2 / 3;
      r += (20 * Math.sin(y * Math.PI) + 40 * Math.sin(y / 3 * Math.PI)) * 2 / 3;
      r += (160 * Math.sin(y / 12 * Math.PI) + 320 * Math.sin(y * Math.PI / 30)) * 2 / 3;
      return r;
    }
    function tLng(x, y) {
      var r = 300 + x + 2 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
      r += (20 * Math.sin(6 * x * Math.PI) + 20 * Math.sin(2 * x * Math.PI)) * 2 / 3;
      r += (20 * Math.sin(x * Math.PI) + 40 * Math.sin(x / 3 * Math.PI)) * 2 / 3;
      r += (150 * Math.sin(x / 12 * Math.PI) + 300 * Math.sin(x / 30 * Math.PI)) * 2 / 3;
      return r;
    }
    var dLat = tLat(lng - 105, lat - 35);
    var dLng = tLng(lng - 105, lat - 35);
    var rad = lat / 180 * Math.PI;
    var magic = 1 - ee * Math.sin(rad) * Math.sin(rad);
    var sq = Math.sqrt(magic);
    dLat = (dLat * 180) / ((a * (1 - ee)) / (magic * sq) * Math.PI);
    dLng = (dLng * 180) / (a / sq * Math.cos(rad) * Math.PI);
    return [lng + dLng, lat + dLat];
  }

  function gcjToWgs(lng, lat) {
    var w = [lng, lat];
    for (var i = 0; i < 3; i += 1) {
      var g = wgsToGcj(w[0], w[1]);
      w = [w[0] + lng - g[0], w[1] + lat - g[1]];
    }
    return w;
  }

  function gcjToBd(lng, lat) {
    var z = Math.sqrt(lng * lng + lat * lat) + 0.00002 * Math.sin(lat * X_PI);
    var theta = Math.atan2(lat, lng) + 0.000003 * Math.cos(lng * X_PI);
    return [z * Math.cos(theta) + 0.0065, z * Math.sin(theta) + 0.006];
  }

  function bdToGcj(lng, lat) {
    var x = lng - 0.0065, y = lat - 0.006;
    var z = Math.sqrt(x * x + y * y) - 0.00002 * Math.sin(y * X_PI);
    var theta = Math.atan2(y, x) - 0.000003 * Math.cos(x * X_PI);
    return [z * Math.cos(theta), z * Math.sin(theta)];
  }

  // WGS84 经纬度 → 百度墨卡托米坐标（世界像素 = 米坐标 × 2^(z-18)）。
  function bdProject(lat, lng) {
    var g = wgsToGcj(lng, lat);
    var b = gcjToBd(g[0], g[1]);
    var m = mcConvert(b[0], Math.max(-74, Math.min(74, b[1])), LL2MC);
    return { x: m[0], y: m[1] };
  }

  function bdToWgs(x, y) {
    var ll = mcConvert(x, y, MC2LL);
    var g = bdToGcj(ll[0], ll[1]);
    return gcjToWgs(g[0], g[1]);
  }

  /* ---------- 常量与工具 ---------- */

  var MIN_Z = 3;
  var TILE_CACHE_MAX = 420;
  var FALLBACK_LEVELS = 2;     // 垫底父级层数：z-1、z-2
  var UDT = (function () {     // 百度瓦片版本参数：当日，加载即取最新版本
    var d = new Date();
    return '' + d.getFullYear() + ('0' + (d.getMonth() + 1)).slice(-2) + ('0' + d.getDate()).slice(-2);
  })();

  function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }
  function easeInOut(t) { return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2; }
  function easeOut(t) { return 1 - Math.pow(1 - t, 3); }

  // WGS 网格瓦片中心的经纬度（Google 街道图中国纠偏用）。
  function tileCenter(x, y, z) {
    var n = Math.pow(2, z);
    var lng = (x + 0.5) / n * 360 - 180;
    var t = Math.PI * (1 - 2 * (y + 0.5) / n);
    return [lng, Math.atan(Math.sinh(t)) * 180 / Math.PI];
  }

  function wgsScaleOf(z) { return Math.pow(2, z) * 256 / (2 * HALF); }
  function wgsMetersPerPx(z, lat) { return Math.cos(lat * Math.PI / 180) / wgsScaleOf(z); }
  function wgsWorldOf(cx, cy) { return [cx + HALF, HALF - cy]; }
  function wgsSpanOf(L) { return 2 * HALF / Math.pow(2, L); }
  function wgsTileTop(ty, size) { return ty * size; }

  /* ---------- 全球单源图源注册表 ----------
   * 每个源独立覆盖全球：grid 决定瓦片网格与坐标换算；layer 为
   * normal（街道）| sate（卫星）| road（卫星注记叠加，部分源有）。 */
  var SOURCES = {
    baidu: {
      id: 'baidu', name: '百度地图', grid: 'bd',
      brief: '全球中文注记 · 最高 z19',
      fresh: '在线实时数据 · 每次加载取当日最新版本',
      bounds: { x: 20037508.34 * 1.02, y: 16500000 },
      maxZ: function () { return 19; },
      scaleOf: function (z) { return Math.pow(2, z - 18); },
      metersPerPx: function (z, lat) { return Math.pow(2, 18 - z) * Math.cos(lat * Math.PI / 180); },
      fromWgs: function (lng, lat) { return bdProject(lat, lng); },
      toWgs: function (x, y) { return bdToWgs(x, y); },
      worldOf: function (cx, cy) { return [cx, -cy]; }, // pane 坐标 y 向下，与 tileTop 一致
      spanOf: function (L) { return 256 * Math.pow(2, 18 - L); },
      tileTop: function (ty, size) { return -ty * size - size; }, // 百度 y 向上
      tileLo: function (L) { return -Math.pow(2, L - 1); },
      tileHi: function (L) { return Math.pow(2, L - 1); },
      satOverlayMax: 18,
      tileUrl: function (layer, x, y, z) {
        var host = 'https://maponline' + (Math.abs(x + y) % 4) + '.bdimg.com';
        if (layer === 'sate') {
          return host + '/starpic/?qt=satepc&u=x=' + x + ';y=' + y + ';z=' + z +
            ';v=009;type=sate&fm=46&udt=' + UDT;
        }
        return host + '/tile/?qt=vtile&x=' + x + '&y=' + y + '&z=' + z +
          '&styles=' + (layer === 'road' ? 'sl' : 'pl') + '&scaler=1&udt=' + UDT;
      }
    },
    google: {
      id: 'google', name: 'Google 地图', grid: 'wgs',
      brief: '全球中文注记 · 最高 z20',
      fresh: '在线实时数据 · 部分网络可能无法访问',
      bounds: { x: HALF, y: Y_LIMIT },
      maxZ: function () { return 20; },
      scaleOf: wgsScaleOf, metersPerPx: wgsMetersPerPx,
      fromWgs: function (lng, lat) { return project(lat, lng); },
      toWgs: function (x, y) { return unproject(x, y); },
      worldOf: wgsWorldOf, spanOf: wgsSpanOf, tileTop: wgsTileTop,
      tileLo: function () { return 0; },
      tileHi: function (L) { return Math.pow(2, L); },
      satOverlayMax: 0,
      gcjShift: true, // 中国街道瓦片内容为 GCJ02，逐瓦片平移纠偏（见 gcjShift）
      tileUrl: function (layer, x, y, z) {
        var n = Math.abs(x + y) % 4;
        return 'https://mt' + n + '.google.com/vt/lyrs=' + (layer === 'sate' ? 's' : 'm') +
          '&hl=zh-CN&x=' + x + '&y=' + y + '&z=' + z;
      },
      // 失败自愈备用主机（同一 Google 瓦片服务，仅域名不同）：主域名被
      // 网络屏蔽/污染时逐瓦片切换重试。
      retryUrl: function (url) { return url.replace('://mt', '://mts'); }
    },
    esri: {
      id: 'esri', name: 'Esri 世界图', grid: 'wgs',
      brief: '全球覆盖（英文注记）· 街道 z18 / 影像 z19',
      fresh: '在线实时数据 · 卫星层显示视野中心影像的真实采集年月',
      bounds: { x: HALF, y: Y_LIMIT },
      maxZ: function (layer) { return layer === 'normal' ? 18 : 19; },
      scaleOf: wgsScaleOf, metersPerPx: wgsMetersPerPx,
      fromWgs: function (lng, lat) { return project(lat, lng); },
      toWgs: function (x, y) { return unproject(x, y); },
      worldOf: wgsWorldOf, spanOf: wgsSpanOf, tileTop: wgsTileTop,
      tileLo: function () { return 0; },
      tileHi: function (L) { return Math.pow(2, L); },
      satOverlayMax: 18,
      tileUrl: function (layer, x, y, z) {
        var svc = layer === 'sate' ? 'World_Imagery'
          : layer === 'road' ? 'Reference/World_Boundaries_and_Places'
          : 'World_Street_Map';
        return 'https://server.arcgisonline.com/ArcGIS/rest/services/' + svc + '/MapServer/tile/' + z + '/' + y + '/' + x;
      }
    }
  };
  var SOURCE_ORDER = ['baidu', 'google', 'esri'];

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
      // 百度高级别无数据占位：高亮度低饱和浅底（含淡字）。纯色海洋（高饱和）
      // 与雪原（sat>15）不命中，真实瓦片不误杀。
      if (sat <= 15 && mean >= 238 && mn >= 210 && range <= 40) return true;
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
    // 空结果只缓存 2 分钟（rss2json 偶发返回 ok+空列表），有内容缓存 30 分钟
    var ttl = c && c.items.length ? 30 * 60 * 1000 : 2 * 60 * 1000;
    if (!force && c && Date.now() - c.at < ttl) return Promise.resolve(c);
    if (newsPending[d.code]) return newsPending[d.code];

    function grab(query) {
      var rss = 'https://www.bing.com/news/search?q=' + encodeURIComponent(query) + '&format=rss';
      var url = 'https://api.rss2json.com/v1/api.json?rss_url=' + encodeURIComponent(rss);
      return fetch(url, { cache: 'no-store' })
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
          return items.slice(0, 8);
        });
    }

    // 主检索词为空时换更宽的词再试一次（不同 rss_url 绕开 rss2json 的空结果缓存）
    var p = grab(d.name + ' 留学 政策')
      .then(function (items) { return items.length ? items : grab(d.name + ' 留学'); })
      .catch(function () { return grab(d.name + ' 留学'); })
      .then(function (items) {
        var entry = { items: items, at: Date.now() };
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

  /* ---------- 地址搜索（Photon / OpenStreetMap 地理编码） ----------
   * 免 Key、CORS 全开（Access-Control-Allow-Origin: *），GitHub Pages /
   * 本机 / file:// 均可直连，国内外实测 ~1s。百度/高德/腾讯的网页搜索
   * 接口有反爬或授权墙，Nominatim / Esri 地理编码国内网络不可达。
   * 中文「城市+地点」整词召回为空时，拆出城市前缀取其行政范围做
   * bbox 偏置再搜剩余词（如「北京小米汽车工厂」→ 北京 bbox + 小米汽车工厂）。 */

  var geoCache = {};                 // query → { items, at }
  var GEO_TTL = 10 * 60 * 1000;

  function photonFetch(params, signal) {
    // lang=default 返回本地语言名（中文地区为中文）；缺省会按请求方语言
    // 返回英文名（如 Beijing），导致城市前缀匹配失败。
    params.lang = 'default';
    var parts = [];
    Object.keys(params).forEach(function (k) {
      parts.push(k + '=' + encodeURIComponent(params[k]));
    });
    var url = 'https://photon.komoot.io/api/?' + parts.join('&');
    // 公共实例偶发限流（429/503）：退避 800ms 重试一次，兜底链
    // 串行多请求时尤其需要；其余错误直接抛出走搜索失败提示。
    function attempt(retry) {
      return fetch(url, { signal: signal }).then(function (r) {
        if ((r.status === 429 || r.status === 503) && retry) {
          return new Promise(function (res) { setTimeout(res, 800); })
            .then(function () { return attempt(false); });
        }
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      });
    }
    return attempt(true)
      .then(function (j) {
        var out = [];
        (j && j.features || []).forEach(function (f) {
          var p = f.properties || {};
          var g = f.geometry && f.geometry.coordinates;
          if (!g || !isFinite(g[0]) || !isFinite(g[1])) return;
          var name = p.name || p.street || p.city || p.state || p.country || '';
          if (!name) return;
          var sub = [], seen = {};
          seen[name] = 1;
          [p.state, p.city, p.district, p.street, p.country].forEach(function (v) {
            if (!v || seen[v] || v === name) return;
            seen[v] = 1;
            sub.push(v);
          });
          out.push({
            name: name, sub: sub.slice(0, 3).join(' · '),
            lng: g[0], lat: g[1],
            type: p.type || '', extent: p.extent || null
          });
        });
        return out;
      });
  }

  /* 可选兜底：Photon 全链无结果时走高德地理编码（默认关闭，Key 由
   * 用户在图源面板自行填写；未开启或未填 Key 时行为与原链完全一致）。
   * 高德返回 GCJ02 坐标，须换算回 WGS84 再交给各图源统一投影，
   * 保证切图源后图钉仍落在同一真实地点。 */
  function amapFetch(q, key, signal) {
    var url = 'https://restapi.amap.com/v3/geocode/geo?output=json&address=' +
      encodeURIComponent(q) + '&key=' + encodeURIComponent(key);
    return fetch(url, { signal: signal }).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }).then(function (j) {
      if (!j || j.status !== '1' || !Array.isArray(j.geocodes)) return [];
      function txt(v) { return typeof v === 'string' ? v : ''; } // 空字段可能返回 []
      var out = [];
      j.geocodes.forEach(function (g) {
        var loc = String(g.location || '').split(',');
        var lng = +loc[0], lat = +loc[1];
        if (!isFinite(lng) || !isFinite(lat)) return;
        var w = gcjToWgs(lng, lat);
        var name = txt(g.formatted_address) || txt(g.district) || txt(g.city) || txt(g.province) || q;
        var sub = [], seen = {};
        seen[name] = 1;
        [g.province, g.city, g.district].forEach(function (v) {
          v = txt(v);
          if (!v || seen[v] || v === name) return;
          seen[v] = 1;
          sub.push(v);
        });
        var level = txt(g.level);
        var type = level === '省' ? 'state' : level === '市' ? 'city' :
          level === '区县' ? 'district' : '';
        out.push({
          name: name, sub: sub.slice(0, 3).join(' · '),
          lng: w[0], lat: w[1], type: type, extent: null
        });
      });
      return out.slice(0, 6);
    });
  }

  function amapFallback(q, signal) {
    if (prefGet('life.world.amap', '0') !== '1') return Promise.resolve([]);
    var key = prefGet('life.world.amapKey', '').trim();
    if (!key) return Promise.resolve([]);
    // 高德失败（Key 无效/限流/网络）静默回到「无结果」，不新增报错路径
    return amapFetch(q, key, signal).catch(function () { return []; });
  }

  function geoSearch(q, signal) {
    // 剥「中国」前缀后按行政后缀切段，供下面两类兜底使用
    var body = q.replace(/^(?:中华人民共和国|中国)/, '');
    var re = /[一-鿿]{2,7}?(?:省|自治区|自治州|地区|市|县|区|盟|旗)/g;
    var segs = [], end = 0, m;
    while ((m = re.exec(body)) !== null && m.index === end) {
      segs.push(m[0]);
      end = re.lastIndex;
    }
    var last = segs.length ? segs[segs.length - 1] : '';
    var rest = body.slice(end);
    var ADMIN = /^(city|state|county|district)$/;
    function bboxOf(c) { // [西, 北, 东, 南] → bbox=西,南,东,北
      var b = c.extent;
      return [b[0], b[3], b[2], b[1]].join(',');
    }
    function pickAdmin(r) {
      for (var i = 0; i < r.length; i += 1) {
        if (r[i].name === last && ADMIN.test(r[i].type)) return [r[i]];
      }
      return null;
    }
    // 纯行政链（如「北京市朝阳区」）：整词可能命中以其开头的无关
    // POI（军训基地），优先用上一级 bbox 偏置解析出行政区本身，
    // 防同名区抢位（长春朝阳区 vs 北京朝阳区）。
    function adminLookup() {
      var bias = segs.length > 1 ? segs[segs.length - 2] : '';
      function plain() { return photonFetch({ q: last, limit: 6 }, signal).then(pickAdmin); }
      if (!bias) return plain();
      return photonFetch({ q: bias, limit: 1 }, signal).then(function (hits) {
        var c = hits[0];
        if (!c || !c.extent || c.name !== bias || !ADMIN.test(c.type)) return plain();
        return photonFetch({ q: last, limit: 6, bbox: bboxOf(c) }, signal).then(function (r) {
          return pickAdmin(r) || plain();
        });
      });
    }
    // Photon 全链无结果时再试高德兜底（未配置则原样返回空）
    return photonChain().then(function (items) {
      if (items.length) return items;
      return amapFallback(q, signal);
    });

    function photonChain() {
      return photonFetch({ q: q, limit: 6 }, signal).then(function (items) {
        if (segs.length && !rest) {
          return adminLookup().then(function (a) { return a || items; });
        }
        if (items.length) return items;
        // 兜底 1：剥行政前缀。Photon 对「中国江西省九江市大洞乡」这类
        // 长地址整词无召回，但末段「大洞乡」单独可命中。取末级行政
        // 区的 bbox 偏置搜剩余地点词；偏置无果再撤 bbox。
        if (last && rest.length >= 2) {
          return photonFetch({ q: last, limit: 1 }, signal).then(function (hits) {
            var c = hits[0];
            // 偏置词必须真是同名行政区划才可信；否则「万科城市花园」这
            // 类 POI 名会被误拆成「万科城市」+「花园」，返回无关结果。
            if (!c || !c.extent || c.name !== last || !ADMIN.test(c.type)) return [];
            return photonFetch({ q: rest, limit: 6, bbox: bboxOf(c) }, signal).then(function (r) {
              // bbox 只是偏置不是过滤；偏置无果撤掉再试一次
              return r.length ? r : photonFetch({ q: rest, limit: 6 }, signal);
            });
          });
        }
        // 兜底 2：无行政后缀的地址按 2 字、3 字前缀试拆城市（北京/
        // 石家庄…），命中行政区划且有范围时用 bbox 偏置重搜剩余词。
        function prefixSplit() {
          if (!/^[一-鿿]{5,}$/.test(q)) return Promise.resolve([]);
          function tryPrefix(len) {
            if (q.length <= len + 1) return Promise.resolve([]);
            var prefix = q.slice(0, len), rest2 = q.slice(len);
            return photonFetch({ q: prefix, limit: 1 }, signal).then(function (hits) {
              var c = hits[0];
              if (!c || !c.extent || c.name.indexOf(prefix) !== 0 || !ADMIN.test(c.type)) {
                return len === 2 ? tryPrefix(3) : [];
              }
              return photonFetch({ q: rest2, limit: 6, bbox: bboxOf(c) }, signal);
            });
          }
          return tryPrefix(2);
        }
        return prefixSplit();
      });
    }
  }

  function geoCached(q) {
    var c = geoCache[q];
    return c && Date.now() - c.at < GEO_TTL ? c.items : null;
  }

  function geoStore(q, items) {
    var keys = Object.keys(geoCache);
    if (keys.length > 40) delete geoCache[keys[0]];
    geoCache[q] = { items: items, at: Date.now() };
  }

  // 高德配置指纹：开关/Key 变更后作废旧搜索缓存，避免命中未配置时的空结果
  function amapKeySig() {
    return prefGet('life.world.amap', '0') + '|' + prefGet('life.world.amapKey', '');
  }

  // 按地点行政级别选择落点缩放：POI/门牌 → 街区级，城市 → 全城可见
  function placeZoom(item) {
    if (item.type === 'country') return 5;
    if (item.type === 'state') return 8;
    if (item.type === 'city' || item.type === 'county') return 11;
    if (item.type === 'district') return 13;
    return 17;
  }

  var PLACE_PIN = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2a7 7 0 0 0-7 7c0 5.25 7 13 7 13s7-7.75 7-13a7 7 0 0 0-7-7zm0 9.5a2.5 2.5 0 1 1 0-5 2.5 2.5 0 0 1 0 5z"/></svg>';

  /* ---------- 地图 ---------- */

  var session = null; // 当前打开的地图实例（单例）

  function prefGet(key, fallback) {
    try { return localStorage.getItem(key) || fallback; } catch (err) { return fallback; }
  }
  function prefSet(key, value) {
    try { localStorage.setItem(key, value); } catch (err) { /* 隐私模式：本次会话内有效 */ }
  }

  /* 高德配置随日历 MD 文件走（与 TMDB Key 同一套语义）：
   * getAmap 供 buildMarkdown 读当前值；restoreAmap 供导入时回填
   * （文件里有就覆盖本机，没有则不调用、保留本机）。UI 变更通过
   * life:amap-change 事件通知 app.js 置脏，随既有通道落盘/云同步。 */
  function getAmap() {
    return {
      key: prefGet('life.world.amapKey', '').trim(),
      on: prefGet('life.world.amap', '0') === '1'
    };
  }

  function restoreAmap(cfg) {
    var key = String(cfg && cfg.key || '').trim();
    if (!/^[A-Fa-f0-9]{16,64}$/.test(key)) return false;
    var on = cfg.on ? '1' : '0';
    if (key === prefGet('life.world.amapKey', '') && on === prefGet('life.world.amap', '0')) return false;
    prefSet('life.world.amapKey', key);
    prefSet('life.world.amap', on);
    geoCache = {}; // 配置变了，旧结果（含空结果）作废
    return true;
  }

  function amapNotify() {
    window.dispatchEvent(new CustomEvent('life:amap-change'));
  }

  /* 数据按需加载：world-data.js（约 480KB）与 world-study.js（约 260KB）
   * 不再随页面启动同步下载解析，首次点击世界入口才加载，日历各页零额外
   * 开销。加载失败可重试；study 失败不阻塞地图（详情页回退基础三段，
   * 联网时还有远端热更新兜底）。 */
  var dataPending = null;
  var loadingTip = null;

  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      var settled = false;
      function done(ok) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (ok) resolve();
        else { s.remove(); reject(new Error('load failed: ' + src)); }
      }
      // 弱网/请求悬挂时 onerror 可能迟迟不来：15 秒兜底进入失败提示，可重试
      var timer = setTimeout(function () { done(false); }, 15000);
      s.onload = function () { done(true); };
      s.onerror = function () { done(false); };
      s.src = src;
      document.head.appendChild(s);
    });
  }

  function ensureData() {
    if (root.WorldData && root.WorldData.length) return Promise.resolve();
    if (!dataPending) {
      dataPending = Promise.all([
        loadScript('assets/world-data.js'),
        loadScript('assets/world-study.js').catch(function () { /* 详情页回退基础资料 */ })
      ]).then(function () {
        if (!root.WorldData || !root.WorldData.length) throw new Error('bad data');
      });
      dataPending.catch(function () { dataPending = null; });
    }
    return dataPending;
  }

  function open() {
    if (session) { session.stage.focus(); return; }
    if (root.WorldData && root.WorldData.length) { openMap(); return; }
    if (loadingTip) return;
    var cancelled = false;
    var tip = document.createElement('div');
    loadingTip = tip;
    tip.setAttribute('role', 'status');
    tip.style.cssText = 'position:fixed;inset:0;z-index:1000;display:flex;flex-direction:column;gap:14px;' +
      'align-items:center;justify-content:center;background:var(--bg);color:var(--muted);font-size:14px;';
    var msg = document.createElement('p');
    msg.style.margin = '0';
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.style.cssText = 'padding:7px 18px;border:1px solid var(--line);border-radius:999px;' +
      'background:var(--surface);color:var(--text);font-size:13px;cursor:pointer;';
    tip.appendChild(msg);
    tip.appendChild(btn);
    document.body.appendChild(tip);
    function dismiss() { tip.remove(); loadingTip = null; }
    btn.addEventListener('click', function () {
      if (btn.dataset.mode === 'retry') start();
      else { cancelled = true; dismiss(); }
    });
    function start() {
      msg.textContent = '正在加载世界地图…';
      btn.textContent = '取消';
      btn.dataset.mode = '';
      ensureData().then(function () {
        if (cancelled) return;
        dismiss();
        openMap();
      }, function () {
        if (cancelled) return;
        msg.textContent = '世界地图数据加载失败，请检查网络';
        btn.textContent = '重试';
        btn.dataset.mode = 'retry';
      });
    }
    start();
  }

  function openMap() {
    if (session) { session.stage.focus(); return; }
    if (!root.WorldData || !root.WorldData.length) return;

    var sourceId = prefGet('life.world.source', 'baidu');
    if (!SOURCES[sourceId]) sourceId = 'baidu';
    var source = SOURCES[sourceId];
    var layer = prefGet('life.world.layer', 'normal') === 'sate' ? 'sate' : 'normal';
    var cacheBust = 0; // 「强制刷新」后追加到瓦片 URL，绕过浏览器缓存

    var overlay = document.createElement('div');
    overlay.className = 'expense-modal world-modal';
    overlay.__hkClose = close;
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
      '<input type="search" class="world-search-input" placeholder="搜索国家 / 地点 / 地址…" aria-label="搜索国家、地点或地址" autocomplete="off" enterkeyhint="search">' +
      '<div class="world-search-list" hidden></div>' +
      '</div></div>' +
      '<div class="world-tools">' +
      '<div class="world-ctrl">' +
      '<button type="button" class="world-zoom-btn" data-zoom="1" aria-label="放大">＋</button>' +
      '<span class="world-zoom-level" aria-hidden="true"></span>' +
      '<button type="button" class="world-zoom-btn" data-zoom="-1" aria-label="缩小">－</button>' +
      '</div>' +
      '<div class="world-layer-toggle" role="group" aria-label="底图类型">' +
      '<button type="button" data-layer="normal" aria-pressed="false">地图</button>' +
      '<button type="button" data-layer="sate" aria-pressed="false">卫星</button>' +
      '</div>' +
      '</div>' +
      '<button type="button" class="world-home-btn" data-home aria-label="回到世界视图" title="回到世界视图">⌂</button>' +
      '<div class="world-scale"><span class="world-scale-bar"></span><span class="world-scale-text"></span></div>' +
      '<div class="world-copy"></div>' +
      '<div class="world-tile-alert" hidden><span></span><button type="button" data-tile-retry>重试</button></div>' +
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
    var copyEl = overlay.querySelector('.world-copy');
    var layerBtns = overlay.querySelectorAll('[data-layer]');
    var searchInput = overlay.querySelector('.world-search-input');
    var searchList = overlay.querySelector('.world-search-list');
    var tileAlert = overlay.querySelector('.world-tile-alert');
    var tileAlertText = tileAlert.querySelector('span');
    var tileWatchTimer = null;

    var countries = root.WorldData.map(function (c) {
      var p = source.fromWgs(c.lng, c.lat);
      return { data: c, mx: p.x, my: p.y, el: null };
    });
    var byCode = {};
    countries.forEach(function (c) { byCode[c.data.code] = c; });

    var home = source.fromWgs(12, 28);
    var view = { cx: home.x, cy: home.y, z: MIN_Z };
    var W = 0, H = 0;
    var tileCache = new Map(); // key → {img, used, level, failed, blank, done, cur}
    var underlay = [];         // 切换图层/图源时留作垫底的旧瓦片
    var underlayDeadline = 0;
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
    var placeMark = null;   // {lng,lat,name,sub,mx,my} 搜索选中的地点标记
    var placeEl = null;
    var geoAbort = null;    // 地址搜索请求（输入防抖后发起，新输入即中止旧请求）
    var geoTimer = 0;
    var geoItems = [];      // 当前下拉中的地址结果
    var geoState = '';      // '' | 'loading' | 'empty' | 'error'

    function maxZ() { return source.maxZ(layer); }
    function scaleOf(z) { return source.scaleOf(z); }

    function measure() {
      W = mapEl.clientWidth;
      H = mapEl.clientHeight;
    }

    function clampView() {
      view.z = clamp(view.z, MIN_Z, maxZ());
      var s = scaleOf(view.z);
      var halfW = W / 2 / s, halfH = H / 2 / s;
      var bx = source.bounds.x, by = source.bounds.y;
      view.cx = clamp(view.cx, -bx + Math.min(halfW, bx), bx - Math.min(halfW, bx));
      view.cy = clamp(view.cy, -by + Math.min(halfH, by), by - Math.min(halfH, by));
    }

    /* ----- 瓦片层：整数级网格 + 父级垫底 + pane transform ----- */

    function bustUrl(url) {
      if (!cacheBust) return url;
      return url + (url.indexOf('?') >= 0 ? '&' : '?') + '_=' + cacheBust;
    }

    // Google 街道图中国内容为 GCJ02：按瓦片中心的偏移量把整块瓦片平移回
    // WGS84 位置。偏移场在百公里尺度上缓变，相邻瓦片平移差在高缩放级不足
    // 1px，接缝不可见；境外 wgsToGcj 原样返回，平移为 0。
    function tileShift(tx, ty, L, zi) {
      var c = tileCenter(tx, ty, L);
      var g = wgsToGcj(c[0], c[1]);
      if (g[0] === c[0] && g[1] === c[1]) return null;
      var si = scaleOf(zi);
      return [
        (c[0] - g[0]) / 360 * 256 * Math.pow(2, zi),
        (project(g[1], c[0]).y - project(c[1], c[0]).y) * si
      ];
    }

    function ensureTile(key, url, tx, ty, level, zi, zIndex, isCur, shift) {
      var entry = tileCache.get(key);
      if (!entry) {
        var img = document.createElement('img');
        img.className = 'world-tile';
        img.alt = '';
        img.draggable = false;
        img.decoding = 'async';
        img.crossOrigin = 'anonymous'; // 空白检测要读像素，各源均带 CORS 头
        entry = { img: img, used: 0, level: level, failed: false, blank: false, done: false, cur: false,
                  tries: 0, url: url, retryTimer: null };
        img.addEventListener('load', function () {
          entry.done = true;
          if (isBlankTile(img)) {
            entry.blank = true;
            img.classList.remove('is-ready');
            img.style.display = 'none';
          } else {
            img.classList.add('is-ready');
            // 重试成功的瓦片可能仍带着失败时的 display:none，且视野静止
            // 不再有渲染帧恢复它：加载成功即自行显形。
            if (entry.cur) img.style.display = '';
          }
          maybeDropUnderlay();
        });
        img.addEventListener('error', function () {
          entry.done = true;
          entry.failed = true;
          img.style.display = 'none';
          maybeDropUnderlay();
          retryTile(entry); // 失败自愈：换主机/延迟重试，网络恢复后自动补图
        });
        tileCache.set(key, entry);
        img.src = url;
        tilesEl.appendChild(img);
      }
      var el = entry.img;
      entry.used = performance.now();
      entry.cur = isCur;
      entry.tx = tx; entry.ty = ty; entry.shifted = !!shift;
      var factor = Math.pow(2, zi - level); // 父级瓦片在 pane 里放大铺满
      var size = 256 * factor;
      var px = tx * size - baseX + (shift ? shift[0] : 0);
      var py = source.tileTop(ty, size) - baseY + (shift ? shift[1] : 0);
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

    /* ----- 瓦片失败自愈 -----
     * 某图源整体加载失败（如 Google 被网络屏蔽）时不再静默留白：
     * 当前视野失败占比过半即弹提示条，可一键重试或切图源；
     * 失败瓦片按 3s/8s 退避重试，第 2 次起换备用主机（若该源有）。 */
    function retryTile(entry) {
      if (closed || entry.tries >= 2) return;
      var delay = entry.tries === 0 ? 3000 : 8000;
      entry.tries += 1;
      clearTimeout(entry.retryTimer);
      entry.retryTimer = setTimeout(function () {
        if (closed || !entry.cur || !entry.failed) return; // 已离开视野或已成功
        entry.done = false;
        entry.failed = false;
        var url = entry.url;
        if (entry.tries >= 2 && source.retryUrl) url = source.retryUrl(url);
        entry.img.src = bustUrl(url);
        scheduleTileWatch(); // 重试结束后重新评估失败占比，恢复即收起提示条
      }, delay);
    }

    function clearTileRetry(entry) {
      if (entry.retryTimer) { clearTimeout(entry.retryTimer); entry.retryTimer = null; }
    }

    // 视野静止后检查当前级瓦片失败占比；全部源都失败才提示网络问题。
    function scheduleTileWatch() {
      clearTimeout(tileWatchTimer);
      tileWatchTimer = setTimeout(function () {
        if (closed) return;
        var cur = 0, failed = 0;
        tileCache.forEach(function (e) {
          if (e.cur) { cur += 1; if (e.failed) failed += 1; }
        });
        if (cur >= 4 && failed > cur / 2) {
          tileAlertText.textContent = '「' + source.name + '」瓦片加载失败（' + failed + '/' + cur + '），可能被当前网络屏蔽';
          tileAlert.hidden = false;
        } else {
          tileAlert.hidden = true;
        }
      }, 1500);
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

    function dropUnderlay() {
      underlay.forEach(function (e) { e.img.removeAttribute('src'); e.img.remove(); });
      underlay = [];
    }

    // 旧瓦片垫底撤除条件：当前级新瓦片全部就绪（含空白/失败判定），或超时兜底。
    function maybeDropUnderlay() {
      if (!underlay.length) return;
      if (performance.now() > underlayDeadline) { dropUnderlay(); return; }
      var pending = false, hasCur = false;
      tileCache.forEach(function (e) {
        if (e.cur) { hasCur = true; if (!e.done) pending = true; }
      });
      if (hasCur && !pending) dropUnderlay();
    }

    // 切换图层/同源强刷：已加载瓦片留作垫底（zIndex 压到最底），
    // 新瓦片就绪后再撤下，画面全程有图不闪白。
    function stashUnderlay() {
      var oldSrc = source; // 必须在切换 source 之前调用：按旧网格计算瓦片经纬度范围
      tileCache.forEach(function (e) {
        if (e.done && !e.failed && !e.blank) {
          e.img.style.zIndex = 1;
          // 记录瓦片覆盖的 WGS84 经纬度范围：跨图源（不同网格/坐标系）切换时
          // 也能把旧图重投影到新 pane 垫底，过渡全程有图。
          var span = oldSrc.spanOf(e.level);
          if (oldSrc.grid === 'bd') {
            e.nw = oldSrc.toWgs(e.tx * span, (e.ty + 1) * span);
            e.se = oldSrc.toWgs((e.tx + 1) * span, e.ty * span);
          } else {
            var n = Math.pow(2, e.level);
            e.nw = [e.tx / n * 360 - 180, Math.atan(Math.sinh(Math.PI * (1 - 2 * e.ty / n))) * 180 / Math.PI];
            e.se = [(e.tx + 1) / n * 360 - 180, Math.atan(Math.sinh(Math.PI * (1 - 2 * (e.ty + 1) / n))) * 180 / Math.PI];
            if (e.shifted) {
              // GCJ 纠偏过的瓦片：把平移量折进经纬度范围，垫底重投影不再二次纠偏
              var c = tileCenter(e.tx, e.ty, e.level);
              var g = wgsToGcj(c[0], c[1]);
              var dLng = c[0] - g[0], dLat = c[1] - g[1];
              e.nw = [e.nw[0] + dLng, e.nw[1] + dLat];
              e.se = [e.se[0] + dLng, e.se[1] + dLat];
            }
          }
          underlay.push(e);
        } else {
          clearTileRetry(e);
          e.img.removeAttribute('src'); // 中止在途下载：旧网格瓦片已不需要，不占带宽
          e.img.remove();
        }
      });
      tileCache.clear();
      underlayDeadline = performance.now() + 4000;
      tileRangeKey = '';
      paneZi = null;
      tileAlert.hidden = true;
    }

    var paneZi = null;
    // 视野锚点（pane 坐标原点，单位：当前整数级世界像素）。Chromium 合成层
    // 坐标上限约 ±2^25 px，z18 全球像素达千万级，直接用世界坐标做 translate
    // 会被钳制导致整屏空白；改为相对锚点的小坐标，换级/漂移过大时重锚。
    var baseX = 0, baseY = 0;

    function renderTiles() {
      var zi = clamp(Math.round(view.z), MIN_Z, maxZ());
      var s = scaleOf(view.z);
      var paneScale = Math.pow(2, view.z - zi);
      var si = scaleOf(zi);
      var w = source.worldOf(view.cx, view.cy);
      // 百度瓦片行号 y 向上：行范围用回 y 向上米坐标，pane/锚点用 y 向下
      var rowY = source.grid === 'bd' ? -w[1] : w[1];
      var vcx = w[0] * si, vcy = w[1] * si;
      // 先重锚再算 pane 位移：飞行结束帧跨整数级时若先用旧锚点算 translate，
      // 高缩放级会留下千万像素级偏移且动画结束后无后续帧纠正，整屏瓦片飞出
      // 视口（合成层还会钳制超大坐标），只剩图钉没有底图。
      if (zi !== paneZi || Math.abs(vcx - baseX) > 16384 || Math.abs(vcy - baseY) > 16384) {
        paneZi = zi;
        baseX = Math.round(vcx);
        baseY = Math.round(vcy);
        tileRangeKey = '';
        // 垫底旧瓦片按新锚点/新级别/新图源网格重投影，避免重锚或换源后旧图错位
        underlay.forEach(function (e) {
          var p1 = source.fromWgs(e.nw[0], e.nw[1]);
          var p2 = source.fromWgs(e.se[0], e.se[1]);
          var w1 = source.worldOf(p1.x, p1.y), w2 = source.worldOf(p2.x, p2.y);
          e.px = w1[0] * si - baseX;
          e.py = w1[1] * si - baseY;
          var wpx = (w2[0] - w1[0]) * si, hpx = (w2[1] - w1[1]) * si;
          e.size = wpx;
          e.img.style.left = e.px + 'px';
          e.img.style.top = e.py + 'px';
          e.img.style.width = wpx + 'px';
          e.img.style.height = hpx + 'px';
        });
      }
      var offX = W / 2 - (vcx - baseX) * paneScale;
      var offY = H / 2 - (vcy - baseY) * paneScale;
      tilesEl.style.transform = 'translate(' + offX + 'px,' + offY + 'px) scale(' + paneScale + ')';

      var span0 = source.spanOf(zi);
      var rangeKey = sourceId + '/' + layer + '/' + zi + '/' +
        Math.floor((rowY - H / 2 / s) / span0) + '/' + Math.floor((rowY + H / 2 / s) / span0) + '/' +
        Math.floor((w[0] - W / 2 / s) / span0) + '/' + Math.floor((w[0] + W / 2 / s) / span0);
      if (rangeKey === tileRangeKey) { maybeDropUnderlay(); return; }
      tileRangeKey = rangeKey;

      var keep = new Set();
      // 当前级在最上，父级 z-1 / z-2 垫底：新瓦片没加载完时视野仍有图，不闪白。
      for (var back = 0; back <= FALLBACK_LEVELS; back += 1) {
        var L = zi - back;
        if (L < MIN_Z) break;
        var span = source.spanOf(L); // 每瓦片米数
        var x0 = Math.floor((w[0] - W / 2 / s) / span) - 1;
        var x1 = Math.floor((w[0] + W / 2 / s) / span) + 1;
        var y0 = Math.floor((rowY - H / 2 / s) / span) - 1;
        var y1 = Math.floor((rowY + H / 2 / s) / span) + 1;
        var lo = source.tileLo(L), hi = source.tileHi(L);
        var base = 30 - back * 10;
        for (var tx = x0; tx <= x1; tx += 1) {
          if (tx < lo || tx >= hi) continue;
          for (var ty = y0; ty <= y1; ty += 1) {
            if (ty < lo || ty >= hi) continue;
            if (layer === 'sate') {
              var ks = sourceId + '/sate/' + L + '/' + tx + '/' + ty;
              keep.add(ks);
              ensureTile(ks, bustUrl(source.tileUrl('sate', tx, ty, L)), tx, ty, L, zi, base, back === 0, null);
              if (source.satOverlayMax && L <= source.satOverlayMax) {
                var kr = sourceId + '/road/' + L + '/' + tx + '/' + ty;
                keep.add(kr);
                ensureTile(kr, bustUrl(source.tileUrl('road', tx, ty, L)), tx, ty, L, zi, base + 1, back === 0, null);
              }
            } else {
              var kn = sourceId + '/pl/' + L + '/' + tx + '/' + ty;
              keep.add(kn);
              var shift = source.gcjShift ? tileShift(tx, ty, L, zi) : null;
              ensureTile(kn, bustUrl(source.tileUrl('normal', tx, ty, L)), tx, ty, L, zi, base, back === 0, shift);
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
          clearTileRetry(entry);
          entry.img.src = '';
          entry.img.remove();
          tileCache.delete(key);
        } else {
          entry.img.style.display = 'none';
        }
      });
      pruneTiles(keep);
      maybeDropUnderlay();
      scheduleTileWatch();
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
      renderPlace(s);
    }

    /* ----- 搜索地点标记 ----- */

    function renderPlace(s) {
      if (!placeMark) { if (placeEl) placeEl.style.display = 'none'; return; }
      if (!placeEl) {
        placeEl = document.createElement('div');
        placeEl.className = 'world-place';
        labelsEl.appendChild(placeEl);
      }
      if (placeEl.dataset.name !== placeMark.name) {
        placeEl.dataset.name = placeMark.name;
        placeEl.innerHTML = PLACE_PIN + '<span>' + esc(placeMark.name) + '</span>';
        placeEl.title = placeMark.sub ? placeMark.name + ' · ' + placeMark.sub : placeMark.name;
      }
      var sx = (placeMark.mx - view.cx) * s + W / 2;
      var sy = H / 2 - (placeMark.my - view.cy) * s;
      if (sx < -140 || sx > W + 140 || sy < -60 || sy > H + 60) { placeEl.style.display = 'none'; return; }
      placeEl.style.display = '';
      placeEl.style.transform = 'translate(' + sx + 'px,' + sy + 'px) translate(-50%,-100%)';
    }

    function selectPlace(it) {
      closeCountry();
      var p = source.fromWgs(it.lng, it.lat);
      placeMark = { lng: it.lng, lat: it.lat, name: it.name, sub: it.sub, mx: p.x, my: p.y };
      flyTo(p.x, p.y, placeZoom(it), 0, -40);
    }

    function clearPlace() {
      placeMark = null;
      if (placeEl) placeEl.style.display = 'none';
    }

    /* ----- 比例尺与级别 ----- */

    // 拖动/飞行的多数帧里级别与比例尺文本不变：值变了才写 DOM，
    // 避免每帧无效样式失效与布局计算。
    var hudZ = '', hudPx = -1, hudText = '';
    function renderHud() {
      var zt = 'z' + Math.round(view.z);
      if (zt !== hudZ) { hudZ = zt; zoomLabel.textContent = zt; }
      var ll = source.toWgs(view.cx, view.cy);
      var metersPerPx = source.metersPerPx(view.z, ll[1]);
      var target = 90 * metersPerPx;
      var pow = Math.pow(10, Math.floor(Math.log10(target)));
      var nice = target / pow >= 5 ? 5 * pow : target / pow >= 2 ? 2 * pow : pow;
      var px = nice / metersPerPx;
      if (px !== hudPx) { hudPx = px; scaleBar.style.width = px + 'px'; }
      var st = nice >= 1000 ? (nice / 1000) + ' 公里' : nice + ' 米';
      if (st !== hudText) { hudText = st; scaleText.textContent = st; }
    }

    function render() {
      renderQueued = false;
      if (closed) return;
      // 诊断打点 #8：既有 rAF 回调首尾差值 = 单帧渲染耗时（重渲染面之一）。
      var diagOn = !!(window.LifeDiag && window.LifeDiag.enabled());
      var diagT0 = diagOn ? performance.now() : 0;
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
      scheduleIdentify();
      if (diagOn) window.LifeDiag.mark('map.frame', performance.now() - diagT0);
    }

    function requestRender() {
      if (renderQueued || closed) return;
      renderQueued = true;
      requestAnimationFrame(render);
    }

    /* ----- 动画辅助 ----- */

    function stopAnims() { zoomAnim = null; flyAnim = null; inertia = null; }

    function zoomTo(target, sx, sy, dur) {
      target = clamp(target, MIN_Z, maxZ());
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
        toCx: mx + (offsetX || 0) / s, toCy: my - (offsetY || 0) / s, toZ: clamp(z, MIN_Z, maxZ()),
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
      if (ev.target.closest('.world-topbar, .world-tools, .world-home-btn')) return;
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
        view.z = clamp(pinchBase.z + Math.log2(dist / Math.max(1, pinchBase.dist)), MIN_Z, maxZ());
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
      if (ev.target.closest('.world-topbar, .world-tools, .world-home-btn')) return;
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
      clearPlace();
      flyTo(home.x, home.y, MIN_Z, 0);
    });

    /* ----- 图层切换 / 图源面板 / 数据新鲜度 ----- */

    var esriDateText = '';   // Esri 影像层当前视野的采集信息
    var idCache = new Map(); // 2km 网格 → 采集信息文本
    var idAbort = null;
    var idTimer = 0;

    function updateCopy() {
      var txt = '© ' + source.name + ' · ';
      if (layer === 'sate') {
        if (sourceId === 'esri') txt += esriDateText || '影像采集日期查询中…';
        else txt += '卫星影像在线实时 · 采集日期未公开';
      } else {
        txt += '街道数据在线实时 · 持续更新';
      }
      copyEl.textContent = txt;
    }

    // Esri 官方 identify：返回当前视野中心影像的真实采集日期与分辨率。
    function runIdentify() {
      if (closed || sourceId !== 'esri' || layer !== 'sate') return;
      var key = Math.round(view.cx / 2000) + ':' + Math.round(view.cy / 2000);
      if (idCache.has(key)) { esriDateText = idCache.get(key); updateCopy(); return; }
      if (idAbort) idAbort.abort();
      var ctl = new AbortController();
      idAbort = ctl;
      var geom = JSON.stringify({ x: view.cx, y: view.cy, spatialReference: { wkid: 102100 } });
      var ext = JSON.stringify({
        xmin: view.cx - 500, ymin: view.cy - 500, xmax: view.cx + 500, ymax: view.cy + 500,
        spatialReference: { wkid: 102100 }
      });
      var url = 'https://server.arcgisonline.com/arcgis/rest/services/World_Imagery/MapServer/identify' +
        '?geometry=' + encodeURIComponent(geom) + '&geometryType=esriGeometryPoint&sr=102100' +
        '&tolerance=5&mapExtent=' + encodeURIComponent(ext) +
        '&imageDisplay=800,600,96&returnGeometry=false&f=json';
      fetch(url, { signal: ctl.signal })
        .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
        .then(function (j) {
          var a = j && j.results && j.results[0] && j.results[0].attributes;
          var txt = '影像采集日期未公开';
          if (a) {
            var d = String(a['DATE (YYYYMMDD)'] || '');
            if (/^\d{8}$/.test(d)) {
              txt = '影像采集 ' + d.slice(0, 4) + '-' + d.slice(4, 6) + '（视野中心）';
              var res = parseFloat(a['RESOLUTION (M)']);
              if (isFinite(res) && res > 0) txt += ' · 分辨率 ' + res + ' m';
            } else {
              var d2 = String(a.SRC_DATE2 || '').trim();
              // 部分区域接口返回字面 "Null"/空值，不能当日期展示
              if (d2 && !/^null$/i.test(d2) && /\d/.test(d2)) {
                txt = '影像采集 ' + d2 + '（视野中心）';
              }
            }
          }
          idCache.set(key, txt);
          if (!closed && sourceId === 'esri' && layer === 'sate' &&
              Math.round(view.cx / 2000) + ':' + Math.round(view.cy / 2000) === key) {
            esriDateText = txt;
            updateCopy();
          }
        })
        .catch(function () { /* 查询失败保留上次信息，不打扰用户 */ });
    }

    function scheduleIdentify() {
      if (sourceId !== 'esri' || layer !== 'sate') return;
      clearTimeout(idTimer);
      idTimer = setTimeout(runIdentify, 600);
    }

    function syncLayerBtns() {
      layerBtns.forEach(function (b) {
        var on = b.dataset.layer === layer;
        b.classList.toggle('is-on', on);
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
    }


    function applySource(id) {
      if (!SOURCES[id] || id === sourceId) return;
      var ll = source.toWgs(view.cx, view.cy); // 视野中心保持同一真实地点
      stashUnderlay(); // 先用旧源网格记录旧瓦片范围，再切换图源
      sourceId = id;
      source = SOURCES[id];
      prefSet('life.world.source', id);
      countries.forEach(function (c) {
        var p = source.fromWgs(c.data.lng, c.data.lat);
        c.mx = p.x; c.my = p.y;
      });
      if (placeMark) {
        var pm = source.fromWgs(placeMark.lng, placeMark.lat);
        placeMark.mx = pm.x; placeMark.my = pm.y;
      }
      home = source.fromWgs(12, 28);
      var p = source.fromWgs(ll[0], ll[1]);
      view.cx = p.x; view.cy = p.y;
      view.z = clamp(view.z, MIN_Z, maxZ());
      stopAnims();
      esriDateText = '';
      updateCopy();
      scheduleIdentify();
      requestRender();
    }

    function setLayer(next) {
      if (next === layer) return;
      layer = next;
      prefSet('life.world.layer', layer);
      view.z = clamp(view.z, MIN_Z, maxZ());
      stashUnderlay(); // 旧图层留作垫底，新瓦片就绪后撤下，不闪白
      esriDateText = '';
      syncLayerBtns();
      updateCopy();
      scheduleIdentify();
      requestRender();
    }

    layerBtns.forEach(function (b) {
      b.addEventListener('click', function () { setLayer(b.dataset.layer); });
    });


    tileAlert.querySelector('[data-tile-retry]').addEventListener('click', function () {
      tileAlert.hidden = true;
      cacheBust = Date.now();
      stashUnderlay(); // 失败瓦片全部作废重取，成功瓦片垫底不闪白
      requestRender();
    });

    syncLayerBtns();
    updateCopy();
    scheduleIdentify();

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
      // 精确命中（中文名/英文名/代码全等）排最前，避免「美国」被
      // 「美国本土外小岛屿」这类前缀相同的地区抢先；其余按包含匹配补足。
      var exact = [], partial = [];
      for (var i = 0; i < countries.length; i += 1) {
        var d = countries[i].data;
        var name = d.name.toLowerCase(), en = d.en.toLowerCase();
        if (name === q || en === q || d.code.toLowerCase() === q) exact.push(countries[i]);
        else if (name.indexOf(q) >= 0 || en.indexOf(q) >= 0) partial.push(countries[i]);
      }
      return exact.concat(partial).slice(0, 8);
    }

    function renderSearch() {
      var q = searchInput.value.trim();
      var matches = searchMatches(q);
      var html = matches.map(function (c) {
        return '<button type="button" class="world-search-item" data-code="' + c.data.code + '">' +
          '<img src="assets/vendor/flags/' + c.data.code.toLowerCase() + '-40.png" alt="">' +
          '<span>' + esc(c.data.name) + '</span><em>' + esc(c.data.en) + '</em></button>';
      }).join('');
      if (q.length >= 2) {
        if (geoState === 'loading') html += '<p class="world-search-status">正在搜索地点…</p>';
        else if (geoState === 'error') html += '<p class="world-search-status">地点搜索失败：请检查网络后重新输入</p>';
        else if (geoItems.length) {
          html += geoItems.map(function (it, i) {
            return '<button type="button" class="world-search-item world-search-place" data-place="' + i + '">' +
              PLACE_PIN + '<span>' + esc(it.name) + '</span><em>' + esc(it.sub) + '</em></button>';
          }).join('');
        } else if (!matches.length && geoState === 'empty') {
          html += '<p class="world-search-status">没有找到相关国家或地点</p>';
        }
      }
      if (!html) { searchList.hidden = true; searchList.innerHTML = ''; return; }
      searchList.innerHTML = html;
      searchList.hidden = false;
    }

    function runGeoSearch() {
      var q = searchInput.value.trim();
      if (q.length < 2) return;
      var ctl = new AbortController();
      geoAbort = ctl;
      geoState = 'loading';
      renderSearch();
      var timer = setTimeout(function () { ctl.abort(); }, 10000);
      geoSearch(q, ctl.signal).then(function (items) {
        clearTimeout(timer);
        if (closed || ctl !== geoAbort) return;
        geoStore(q, items);
        geoItems = items;
        geoState = items.length ? '' : 'empty';
        renderSearch();
      }, function () {
        clearTimeout(timer);
        if (closed || ctl !== geoAbort) return;
        geoItems = [];
        geoState = 'error';
        renderSearch();
      });
    }

    searchInput.addEventListener('input', function () {
      geoItems = [];
      geoState = '';
      renderSearch();
      clearTimeout(geoTimer);
      if (geoAbort) { geoAbort.abort(); geoAbort = null; }
      var q = searchInput.value.trim();
      if (q.length < 2) return;
      var cached = geoCached(q);
      if (cached) {
        geoItems = cached;
        geoState = cached.length ? '' : 'empty';
        renderSearch();
        return;
      }
      geoTimer = setTimeout(runGeoSearch, 350);
    });

    function pickSearchItem(item) {
      if (item.dataset.code) openCountry(item.dataset.code);
      else if (item.dataset.place != null && geoItems[+item.dataset.place]) selectPlace(geoItems[+item.dataset.place]);
      else return;
      searchList.hidden = true;
      searchInput.blur();
    }

    searchInput.addEventListener('keydown', function (ev) {
      if (ev.key === 'Enter') {
        // IME 确认候选的 Enter 不算提交（英文联想输入法同样走组合态）。
        if (ev.isComposing || ev.keyCode === 229) return;
        var first = searchList.querySelector('.world-search-item');
        if (first) pickSearchItem(first);
      } else if (ev.key === 'Escape') {
        searchList.hidden = true;
        searchInput.blur();
        ev.stopPropagation();
      }
    });
    searchList.addEventListener('click', function (ev) {
      var item = ev.target.closest('.world-search-item');
      if (item) pickSearchItem(item);
    });
    function onDocPointerDown(ev) {
      // × 自己按层级退（click 里处理），不在 pointerdown 抢先收搜索列表，避免一次点击塌两层。
      if (ev.target.closest('.world-close')) return;
      if (!overlay.contains(ev.target) || !ev.target.closest('.world-search')) searchList.hidden = true;
    }
    var onDocPointerDownGuarded = LifeOutside.guard(onDocPointerDown);
    document.addEventListener('pointerdown', onDocPointerDownGuarded);

    /* ----- 国家详情页 ----- */

    // 区块折叠状态：默认只展开「国家简介」，会话内切换国家时保留用户的展开选择
    var secOpen = { intro: true };

    function secHtml(id, title, inner, extraCls) {
      return '<details class="world-sec' + (extraCls ? ' ' + extraCls : '') + '" data-sec="' + id + '"' +
        (secOpen[id] ? ' open' : '') + '><summary><h3>' + esc(title) + '</h3></summary>' +
        '<div class="world-sec-body">' + inner + '</div></details>';
    }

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
        return secHtml('fx', '汇率换算', '<p>本国流通货币即人民币，无需换算。</p>');
      }
      return secHtml('fx', '汇率换算',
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
        '</div>');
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
      return secHtml('news', '留学动态', '<div class="world-news">' +
        '<div class="world-news-status">正在获取最新留学动态…</div>' +
        '<ul class="world-news-list" hidden></ul>' +
        '<div class="world-news-foot"><span class="world-news-date"></span>' +
        '<button type="button" class="world-news-refresh">刷新动态</button></div>' +
        '</div>');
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
        secHtml('intro', '国家简介', '<p>' + esc(d.intro) + '</p>') +
        secHtml('lang', '语言',
          '<div class="world-req"><h4>官方语言</h4><p>' + esc(d.langOfficial) + '</p></div>' +
          '<div class="world-req"><h4>民间使用</h4><p>' + esc(d.langFolk) + '</p></div>') +
        secHtml('study', '留学', studyDetailInner(d), 'world-study-detail') +
        studyNewsHtml() +
        secHtml('living', '生活成本', '<p>' + esc(d.livingCost) + '</p>') +
        fxSectionHtml(d) +
        '<p class="world-note">费用为估算区间，申请前请以院校官网与使领馆最新要求为准；留学动态来自公开新闻检索，仅供参考。</p>' +
        '</div></div>';
      countryEl.hidden = false;
      overlay.classList.add('has-country');
      countryEl.querySelector('.world-country-close').addEventListener('click', closeCountry);
      countryEl.querySelector('.world-country-scroll').scrollTop = 0;
      wireFx();
      wireStudyNews(d);
      countryEl.querySelectorAll('details[data-sec]').forEach(function (sec) {
        sec.addEventListener('toggle', function () { secOpen[sec.dataset.sec] = sec.open; });
      });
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
      clearTimeout(idTimer);
      clearTimeout(geoTimer);
      if (geoAbort) geoAbort.abort();
      if (idAbort) idAbort.abort();
      clearTimeout(tileWatchTimer);
      dropUnderlay();
      window.removeEventListener('hashchange', close);
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onDocPointerDownGuarded);
      resizeObserver.disconnect();
      overlay.remove();
      document.body.classList.remove('modal-open');
      tileCache.forEach(function (e) { clearTileRetry(e); e.img.removeAttribute('src'); }); // 中止在途瓦片下载，关闭后不占带宽
      tileCache.clear();
      session = null;
    }

    function onKey(ev) {
      if (ev.key !== 'Escape') return;
      if (!searchList.hidden) { searchList.hidden = true; ev.stopPropagation(); }
      else if (!countryEl.hidden) { closeCountry(); ev.stopPropagation(); }
      else close();
    }

    // × 与 Esc / 返回同层级：搜索结果 → 国家详情 → 关闭地图。
    overlay.querySelector('.world-close').addEventListener('click', function () {
      if (!searchList.hidden) { searchList.hidden = true; return; }
      if (!countryEl.hidden) { closeCountry(); return; }
      close();
    });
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

    session = {
      stage: overlay.querySelector('.world-stage'),
      close: close,
      applySource: applySource,
      getSource: function () { return sourceId; },
      forceRefresh: function () {
        cacheBust = Date.now();
        stashUnderlay();
        requestRender();
        tileAlert.hidden = true;
      }
    };
    measure();
    requestRender();
    mapEl.focus({ preventScroll: true });
  }

  /* ---------------- 设置（渲染进全站设置页「世界地图」栏目） ---------------- */

  function renderSettingsPanel(container) {
    var currentId = session ? session.getSource() : prefGet('life.world.source', 'baidu');
    if (!SOURCES[currentId]) currentId = 'baidu';
    container.innerHTML =
      '<section class="settings-section">' +
      '<h3>图源（全球同一来源）</h3>' +
      '<div class="world-source-list">' +
      SOURCE_ORDER.map(function (id) {
        var s = SOURCES[id];
        return '<button type="button" class="world-source-item' + (id === currentId ? ' is-on' : '') +
          '" data-source="' + id + '" aria-pressed="' + (id === currentId ? 'true' : 'false') + '">' +
          '<strong>' + esc(s.name) + (id === currentId ? ' ✓' : '') + '</strong>' +
          '<span>' + esc(s.brief) + '</span><em>' + esc(s.fresh) + '</em></button>';
      }).join('') +
      '</div>' +
      '<div class="settings-actions">' +
      '<button type="button" class="btn btn-sm" data-refresh>强制刷新地图（绕过缓存取最新）</button>' +
      '</div>' +
      '<p class="settings-hint">图源选择记忆在本机；地图打开时切换立即生效，视野中心保持同一真实地点。</p>' +
      '</section>' +
      '<section class="settings-section">' +
      '<h3>高德地理编码兜底</h3>' +
      '<label class="np-set-row"><span><b>Photon 无结果时用高德地理编码</b><small>默认关闭 · 未开启或未填 Key 时仍走 Photon</small></span>' +
      '<input type="checkbox" data-amap-on' +
      (prefGet('life.world.amap', '0') === '1' ? ' checked' : '') + '></label>' +
      '<div class="movie-keyrow">' +
      '<input type="password" class="world-amap-key" data-amap-key placeholder="高德 Web 服务 Key（自行申请填写）" aria-label="高德 Web 服务 Key" autocomplete="off" value="' +
      esc(prefGet('life.world.amapKey', '')) + '">' +
      '<button type="button" class="btn btn-sm" data-amap-clear' +
      (prefGet('life.world.amapKey', '') ? '' : ' hidden') + '>清除</button>' +
      '</div>' +
      '<p class="settings-hint">默认关闭；未开启或未填 Key 时仍走 Photon 兜底。Key 与开关会随日历 MD 文件一起保存（明文），换设备导入即恢复；分享或公开文件前请先清除。</p>' +
      '</section>';

    container.addEventListener('click', function (ev) {
      var item = ev.target.closest('[data-source]');
      if (item) {
        var id = item.dataset.source;
        if (session) session.applySource(id);
        else prefSet('life.world.source', id);
        container.querySelectorAll('[data-source]').forEach(function (b) {
          var on = b.dataset.source === id;
          b.classList.toggle('is-on', on);
          b.setAttribute('aria-pressed', String(on));
          var strong = b.querySelector('strong');
          strong.textContent = SOURCES[b.dataset.source].name + (on ? ' ✓' : '');
        });
        return;
      }
      if (ev.target.closest('[data-refresh]')) {
        if (session) session.forceRefresh();
        return;
      }
      if (ev.target.closest('[data-amap-clear]')) {
        // 清除链路：本机 Key 与开关一并移除，置脏后下一次落盘/推送
        // 会删掉 MD 头部的「高德 Key / 高德地理编码」两行。
        prefSet('life.world.amapKey', '');
        prefSet('life.world.amap', '0');
        geoCache = {};
        amapNotify();
        container.querySelector('[data-amap-key]').value = '';
        container.querySelector('[data-amap-on]').checked = false;
        container.querySelector('[data-amap-clear]').hidden = true;
      }
    });
    container.addEventListener('change', function (ev) {
      if (!ev.target.matches('[data-amap-on]')) return;
      prefSet('life.world.amap', ev.target.checked ? '1' : '0');
      geoCache = {};
      amapNotify();
    });
    container.addEventListener('input', function (ev) {
      if (!ev.target.matches('[data-amap-key]')) return;
      prefSet('life.world.amapKey', ev.target.value.trim());
      geoCache = {}; // 配置变更后旧结果（含空结果）作废，重输即按新配置搜索
      container.querySelector('[data-amap-clear]').hidden = !prefGet('life.world.amapKey', '');
      amapNotify();
    });
    return null;
  }

  root.WorldMap = {
    open: open,
    getAmap: getAmap,
    restoreAmap: restoreAmap,
    renderSettingsPanel: renderSettingsPanel
  };
})(typeof window !== 'undefined' ? window : this);