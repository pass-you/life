/* 世界模块：仿百度地图的世界地图 + 国家详情页。
 *
 * 底图直接使用百度地图公开瓦片（BD09 墨卡托投影，z3–z20，与百度官网同级精度），
 * 因此内置 WGS84 → GCJ02 → BD09ll → BD09MC 坐标换算，国家标签/定位与底图严格对齐。
 * 渲染采用「整数级瓦片网格 + 容器 transform 连续缩放」：拖动/捏合/滚轮每帧只改
 * 一个 transform，瓦片按 256px 网格缓存复用，缩放动画结束后切换到最近整数级锐化，
 * 与百度地图的手感和清晰度一致。国家标签是独立屏幕层，每帧重投影 + 碰撞去重。
 *
 * 数据：window.WorldData（assets/world-data.js，250 个国家/地区）；
 * 国旗：assets/vendor/flags/{code}-40.png（地图）/ -160.png（详情页），全部本地。
 */
(function (root) {
  'use strict';

  /* ---------- 坐标换算（与百度官方 JS 算法一致，已用真实瓦片核对） ---------- */

  var LLBAND = [75, 60, 45, 30, 15, 0];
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

  function convert(x, y, table) {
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

  function lngLatToMc(lng, lat) {
    lat = Math.max(-74, Math.min(74, lat));
    return convert(lng, lat, LL2MC);
  }

  function mcToLngLat(x, y) {
    return convert(x, y, MC2LL);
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

  function gcjToBd(lng, lat) {
    var z = Math.sqrt(lng * lng + lat * lat) + 0.00002 * Math.sin(lat * X_PI);
    var theta = Math.atan2(lat, lng) + 0.000003 * Math.cos(lng * X_PI);
    return [z * Math.cos(theta) + 0.0065, z * Math.sin(theta) + 0.006];
  }

  // WGS84 经纬度 → 百度墨卡托米坐标（世界像素 = 米坐标 / 2^(18-z)）。
  function project(lat, lng) {
    var g = wgsToGcj(lng, lat);
    var b = gcjToBd(g[0], g[1]);
    var m = lngLatToMc(b[0], b[1]);
    return { x: m[0], y: m[1] };
  }


  /* ---------- 常量与工具 ---------- */

  var MIN_Z = 3, MAX_Z = 20;           // 百度瓦片有效级别：z21 起为空白
  var WORLD_LIMIT = 20037508.34 * 1.02; // 百度墨卡托 x 边界（约 ±2e7）
  var Y_LIMIT = 16500000;               // 纬度 ±74 对应的 y 截断
  var TILE_CACHE_MAX = 220;
  var UDT = '20250101';

  function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }
  function easeInOut(t) { return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2; }

  function tileUrl(layer, x, y, z) {
    var host = 'https://maponline' + (Math.abs(x + y) % 4) + '.bdimg.com';
    if (layer === 'sate') {
      return host + '/starpic/?qt=satepc&u=x=' + x + ';y=' + y + ';z=' + z +
        ';v=009;type=sate&fm=46&udt=' + UDT;
    }
    return host + '/tile/?qt=vtile&x=' + x + '&y=' + y + '&z=' + z +
      '&styles=' + (layer === 'road' ? 'sl' : 'pl') + '&scaler=1&udt=' + UDT;
  }

  function fmtArea(km2) {
    if (!km2) return '—';
    if (km2 >= 10000) return (km2 / 10000).toFixed(km2 >= 1000000 ? 0 : 1) + ' 万 km²';
    return km2.toLocaleString('zh-CN') + ' km²';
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
      '<div class="world-copy">© 百度地图 · 数据仅供参考</div>' +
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
    var tileCache = new Map(); // key → {img, used}
    var tileRangeKey = '';
    var renderQueued = false;
    var zoomAnim = null;   // {from,to,start,dur,ax,ay,sx,sy}
    var flyAnim = null;    // {fromCx,fromCy,fromZ,toCx,toCy,toZ,start,dur}
    var inertia = null;    // {vx,vy,last}
    var pointers = new Map();
    var pinchBase = null;
    var dragMoved = 0;
    var lastMoves = [];
    // setPointerCapture 会把 click 重定向到 mapEl（捕获目标），labelsEl 的 click
    // 监听永远收不到国旗按钮——在 pointerdown 时记下按住的标签，pointerup 原位抬起即打开。
    var pressFlag = null;  // {el,x,y}
    var closed = false;

    function scaleOf(z) { return Math.pow(2, z - 18); }

    function measure() {
      W = mapEl.clientWidth;
      H = mapEl.clientHeight;
    }

    function clampView() {
      view.z = clamp(view.z, MIN_Z, MAX_Z);
      var s = scaleOf(view.z);
      var halfW = W / 2 / s, halfH = H / 2 / s;
      view.cx = clamp(view.cx, -WORLD_LIMIT + Math.min(halfW, WORLD_LIMIT), WORLD_LIMIT - Math.min(halfW, WORLD_LIMIT));
      view.cy = clamp(view.cy, -Y_LIMIT + Math.min(halfH, Y_LIMIT), Y_LIMIT - Math.min(halfH, Y_LIMIT));
    }

    /* ----- 瓦片层：整数级网格 + pane transform ----- */

    function ensureTile(key, url, tx, ty, zi, zIndex) {
      var entry = tileCache.get(key);
      if (!entry) {
        var img = document.createElement('img');
        img.className = 'world-tile';
        img.alt = '';
        img.draggable = false;
        img.decoding = 'async';
        img.addEventListener('error', function () { img.style.visibility = 'hidden'; });
        img.src = url;
        tilesEl.appendChild(img);
        entry = { img: img, used: 0 };
        tileCache.set(key, entry);
      }
      entry.used = performance.now();
      var px = tx * 256, py = -ty * 256 - 256; // 百度 y 向上，屏幕 y 向下
      if (entry.px !== px || entry.py !== py) {
        entry.px = px; entry.py = py;
        entry.img.style.left = px + 'px';
        entry.img.style.top = py + 'px';
      }
      entry.img.style.zIndex = zIndex;
      return entry;
    }

    function pruneTiles(keep) {
      if (tileCache.size <= TILE_CACHE_MAX) return;
      var old = [];
      tileCache.forEach(function (entry, key) {
        if (!keep.has(key)) old.push([key, entry.used]);
      });
      old.sort(function (a, b) { return a[1] - b[1]; });
      var remove = tileCache.size - TILE_CACHE_MAX + 20;
      for (var i = 0; i < old.length && i < remove; i += 1) {
        var e = tileCache.get(old[i][0]);
        if (e) e.img.remove();
        tileCache.delete(old[i][0]);
      }
    }

    var paneZi = null;

    function renderTiles() {
      var zi = clamp(Math.round(view.z), MIN_Z, MAX_Z);
      var s = scaleOf(view.z);
      var paneScale = Math.pow(2, view.z - zi);
      var offX = W / 2 - view.cx * s;
      var offY = H / 2 + view.cy * s;
      tilesEl.style.transform = 'translate(' + offX + 'px,' + offY + 'px) scale(' + paneScale + ')';
      if (zi !== paneZi) { paneZi = zi; tileRangeKey = ''; }

      var span = 256 * Math.pow(2, 18 - zi); // 每瓦片米数
      var x0 = Math.floor((view.cx - W / 2 / s) / span) - 1;
      var x1 = Math.floor((view.cx + W / 2 / s) / span) + 1;
      var y0 = Math.floor((view.cy - H / 2 / s) / span) - 1;
      var y1 = Math.floor((view.cy + H / 2 / s) / span) + 1;
      var rangeKey = layer + '/' + zi + '/' + x0 + '/' + x1 + '/' + y0 + '/' + y1;
      if (rangeKey === tileRangeKey) return;
      tileRangeKey = rangeKey;

      var keep = new Set();
      var maxTile = Math.pow(2, zi - 1); // 世界范围 ±2^(zi-1) 瓦
      for (var tx = x0; tx <= x1; tx += 1) {
        if (tx < -maxTile || tx >= maxTile) continue;
        for (var ty = y0; ty <= y1; ty += 1) {
          if (ty < -maxTile || ty >= maxTile) continue;
          if (layer === 'sate') {
            var ks = 'sate/' + zi + '/' + tx + '/' + ty;
            keep.add(ks);
            ensureTile(ks, tileUrl('sate', tx, ty, zi), tx, ty, zi, 1);
            if (zi <= 18) {
              var kr = 'road/' + zi + '/' + tx + '/' + ty;
              keep.add(kr);
              ensureTile(kr, tileUrl('road', tx, ty, zi), tx, ty, zi, 2);
            }
          } else {
            var kn = 'pl/' + zi + '/' + tx + '/' + ty;
            keep.add(kn);
            ensureTile(kn, tileUrl('normal', tx, ty, zi), tx, ty, zi, 1);
          }
        }
      }
      // 不在当前范围的瓦片立即隐藏；未加载完的直接取消请求，
      // 避免连续缩放时过期瓦片排队占满连接，拖慢当前视野的加载。
      tileCache.forEach(function (entry, key) {
        if (keep.has(key)) { entry.img.style.display = ''; return; }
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
      var ll = mcToLngLat(view.cx, view.cy);
      var metersPerPx = Math.pow(2, 18 - view.z) * Math.cos(ll[1] * Math.PI / 180);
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
        view.z = zoomAnim.from + (zoomAnim.to - zoomAnim.from) * easeInOut(tz);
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
        from: view.z, to: target, start: performance.now(), dur: dur || 240,
        ax: view.cx + (sx - W / 2) / s, ay: view.cy - (sy - H / 2) / s,
        sx: sx, sy: sy
      };
      flyAnim = null;
      inertia = null;
      requestRender();
    }

    function flyTo(mx, my, z, offsetX) {
      stopAnims();
      var s = scaleOf(z);
      flyAnim = {
        fromCx: view.cx, fromCy: view.cy, fromZ: view.z,
        toCx: mx + (offsetX || 0) / s, toCy: my, toZ: clamp(z, MIN_Z, MAX_Z),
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
      var downFlag = ev.target.closest ? ev.target.closest('.world-flag') : null;
      pressFlag = downFlag ? { el: downFlag, x: ev.clientX, y: ev.clientY } : null;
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
        if (dragMoved <= 8 && lifted <= 8 && pf.el.isConnected && pf.el.style.display !== 'none') {
          openCountry(pf.el.dataset.code);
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
      var step = clamp(-ev.deltaY, -180, 180) * 0.006;
      var base = zoomAnim ? zoomAnim.to : view.z;
      var target = clamp(Math.round((base + step) * 2) / 2, MIN_Z, MAX_Z);
      zoomTo(target, ev.clientX - rect.left, ev.clientY - rect.top, 200);
    }, { passive: false });

    mapEl.addEventListener('dblclick', function (ev) {
      if (ev.target.closest('.world-topbar, .world-ctrl, .world-layer-btn, .world-home-btn')) return;
      ev.preventDefault();
      var rect = mapEl.getBoundingClientRect();
      zoomTo(Math.round(view.z) + 1, ev.clientX - rect.left, ev.clientY - rect.top, 280);
    });

    labelsEl.addEventListener('click', function (ev) {
      var flag = ev.target.closest('.world-flag');
      if (!flag || dragMoved > 8) return;
      openCountry(flag.dataset.code);
    });

    overlay.querySelector('[data-zoom="1"]').addEventListener('click', function () {
      zoomTo(Math.round(view.z) + 1, W / 2, H / 2, 260);
    });
    overlay.querySelector('[data-zoom="-1"]').addEventListener('click', function () {
      zoomTo(Math.round(view.z) - 1, W / 2, H / 2, 260);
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

    function openCountry(code) {
      var c = byCode[code];
      if (!c) return;
      var d = c.data;
      var lc = code.toLowerCase();
      countryEl.innerHTML =
        '<div class="world-country-scroll">' +
        '<div class="world-country-head">' +
        '<img class="world-country-flag" src="assets/vendor/flags/' + lc + '-160.png" alt="' + esc(d.name) + '国旗">' +
        '<div><h2>' + esc(d.name) + '</h2><p class="world-country-en">' + esc(d.en) + '</p></div>' +
        '<button type="button" class="world-country-close" aria-label="关闭国家详情">×</button>' +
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
        '<div class="world-req"><h4>可行性</h4><p>' + esc(d.studyFeasibility) + '</p></div>' +
        '<div class="world-req"><h4>留学成本</h4><p>' + esc(d.studyCost) + '</p></div>' +
        '<h4 class="world-req-title">申请条件</h4>' + studyReqHtml(d.studyReq) +
        '</section>' +
        '<section class="world-sec"><h3>生活成本</h3><p>' + esc(d.livingCost) + '</p></section>' +
        '<p class="world-note">以上为 2025–2026 年参考信息，费用为估算区间；申请前请以院校官网与使领馆最新要求为准。</p>' +
        '</div>';
      countryEl.hidden = false;
      countryEl.querySelector('.world-country-close').addEventListener('click', closeCountry);
      var panelW = countryEl.offsetWidth;
      var offsetX = W > 720 ? panelW / 2 : 0;
      flyTo(c.mx, c.my, Math.max(countryZoom(c), Math.min(view.z, 8)), offsetX);
    }

    function closeCountry() {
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
