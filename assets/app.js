/* 人生日历 — 日 / 月 / 年 三级日历，数据通过 Markdown 文件导入 / 导出。 */
(function () {
  'use strict';

  // 日历范围跟随生日：出生年起，算到刚好 100 岁的那一年；未设置生日时沿用 2006–2105。
  const DEFAULT_MIN_YEAR = 2006;
  const YEAR_SPAN = 100;
  const DEFAULT_COLOR = '#e26a8d';

  // 界面字体预设（设置 →「界面字体」）：全部是系统自带字体栈，零下载、离线可用；
  // id 随 MD 头部「界面字体」行导出 / 导入恢复，默认不写行（与旧版文件逐字节一致）。
  // sans 覆盖正文，serif 覆盖标题 / 数字等装饰字体，设备缺字体时按栈逐级回退。
  const FONT_FALLBACK = 'system-ui, -apple-system, "Segoe UI Variable Text", "Segoe UI", "PingFang SC", "HarmonyOS Sans SC", "MiSans", "Microsoft YaHei UI", "Microsoft YaHei", sans-serif';
  const FONT_PRESETS = [
    { id: 'default', name: '默认', sans: '', serif: '' },
    { id: 'hei', name: '黑体',
      sans: '"PingFang SC", "HarmonyOS Sans SC", "MiSans", "Microsoft YaHei UI", "Microsoft YaHei", "Noto Sans CJK SC", system-ui, sans-serif',
      serif: '"PingFang SC", "HarmonyOS Sans SC", "MiSans", "Microsoft YaHei UI", "Microsoft YaHei", "Noto Sans CJK SC", system-ui, sans-serif' },
    { id: 'round', name: '圆润',
      sans: '"Yuanti SC", YouYuan, "Hiragino Maru Gothic ProN", "PingFang SC", "HarmonyOS Sans SC", "Microsoft YaHei UI", "Segoe UI", sans-serif',
      serif: '"Yuanti SC", YouYuan, "Hiragino Maru Gothic ProN", "PingFang SC", "HarmonyOS Sans SC", "Microsoft YaHei UI", "Segoe UI", sans-serif' },
    { id: 'serif', name: '衬线',
      sans: '"Iowan Old Style", "Palatino Linotype", "Book Antiqua", Palatino, "Songti SC", "Noto Serif CJK SC", "Source Han Serif SC", Georgia, serif',
      serif: '"Iowan Old Style", "Palatino Linotype", "Book Antiqua", Palatino, "Songti SC", "Noto Serif CJK SC", "Source Han Serif SC", Georgia, serif' },
    { id: 'hand', name: '手写',
      sans: '"Kaiti SC", STKaiti, KaiTi, "Segoe Print", "Bradley Hand", "PingFang SC", "Microsoft YaHei", cursive',
      serif: '"Kaiti SC", STKaiti, KaiTi, "Segoe Print", "Bradley Hand", "PingFang SC", "Microsoft YaHei", cursive' }
  ];

  // 旧版预设 id（song/kai/fangsong/yuan）导入时映射到风格最接近的新预设，
  // 应用后随下次落盘写成新 id；旧文件不会因预设改名丢掉字体选择。
  const FONT_ALIASES = { song: 'serif', kai: 'hand', fangsong: 'serif', yuan: 'round', modern: 'hei' };
  function fontPreset(id) {
    const target = FONT_ALIASES[id] || id;
    for (let i = 0; i < FONT_PRESETS.length; i += 1) {
      if (FONT_PRESETS[i].id === target) return FONT_PRESETS[i];
    }
    return FONT_PRESETS[0];
  }

  // 自定义导入字体：二进制只存本机 IndexedDB（不进 MD，避免文件臃肿），
  // 元数据（id + 显示名）存 localStorage；id / 名称随 MD 头部导出，
  // 换设备导入字体文件后自动接回文件里的选择。id 只用小写字母，兼容头部行格式。
  const CUSTOM_FONT_KEY = 'life.font.custom';
  const CUSTOM_FONT_ID_RE = /^u[a-z]{8}$/;
  const FONT_FILE_MAX = 50 * 1024 * 1024;
  let customFonts = []; // [{ id, name }]
  const registeredFonts = new Map(); // id -> FontFace
  const loadingFonts = new Set();
  let fontGroupRefresh = null; // 设置面板打开时指向字体选项刷新函数

  function loadCustomFontMeta() {
    try {
      const raw = JSON.parse(localStorage.getItem(CUSTOM_FONT_KEY) || '[]');
      if (Array.isArray(raw)) {
        customFonts = raw.filter(function (rec) {
          return rec && CUSTOM_FONT_ID_RE.test(rec.id) && typeof rec.name === 'string' && rec.name;
        }).map(function (rec) { return { id: rec.id, name: rec.name.slice(0, 40) }; });
      }
    } catch (err) { customFonts = []; }
  }
  function saveCustomFontMeta() {
    try { localStorage.setItem(CUSTOM_FONT_KEY, JSON.stringify(customFonts)); } catch (err) { /* 本次会话仍生效 */ }
  }
  function customFontById(id) {
    for (let i = 0; i < customFonts.length; i += 1) {
      if (customFonts[i].id === id) return customFonts[i];
    }
    return null;
  }
  function fontFamilyName(id) { return 'life-user-' + id; }
  function newFontId() {
    const bytes = new Uint8Array(8);
    crypto.getRandomValues(bytes);
    let id = 'u';
    for (let i = 0; i < 8; i += 1) id += String.fromCharCode(97 + (bytes[i] % 26));
    return id;
  }
  const PRESETS = [
    { name: '樱粉', color: '#e26a8d' },
    { name: '杏橙', color: '#dd8a55' },
    { name: '雾紫', color: '#8d7cc9' },
    { name: '湖蓝', color: '#4f8fc4' },
    { name: '青瓷', color: '#4aa38c' },
    { name: '麦金', color: '#b4912f' }
  ];
  // 中国日历习惯：周日排在第一列。
  const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'];
  const MOODS = ['很好', '不错', '一般', '有点累', '低落'];
  // 类型 / 地区 / 排序都是 TMDB 的官方口径，找电影直接按这些参数查全库。
  const MOVIE_GENRES = ['全部', '动作', '冒险', '动画', '喜剧', '犯罪', '纪录', '剧情',
    '家庭', '奇幻', '历史', '恐怖', '音乐', '悬疑', '爱情', '科幻', '惊悚', '战争', '西部'];
  const MOVIE_REGIONS = ['全部', '华语', '中国大陆', '中国香港', '中国台湾', '美国', '日本',
    '韩国', '英国', '法国', '德国', '意大利', '西班牙', '印度', '泰国', '俄罗斯', '加拿大',
    '澳大利亚', '欧美'];
  const MOVIE_DECADES = [
    { label: '全部' },
    { label: '2020年代', from: 2020, to: 2029 },
    { label: '2010年代', from: 2010, to: 2019 },
    { label: '2000年代', from: 2000, to: 2009 },
    { label: '1990年代', from: 1990, to: 1999 },
    { label: '1980年代', from: 1980, to: 1989 },
    { label: '1970年代', from: 1970, to: 1979 },
    { label: '1960年代', from: 1960, to: 1969 },
    { label: '1950年代', from: 1950, to: 1959 },
    { label: '更早', from: 1900, to: 1949 }
  ];
  const MOVIE_SORTS = [
    { value: 'popularity.desc', label: '综合排序' },
    { value: 'vote_average.desc', label: '评分最高' },
    { value: 'vote_count.desc', label: '评价人数' },
    { value: 'primary_release_date.desc', label: '最新上映' }
  ];
  // 评分门槛：TMDB 用 vote_average.gte 服务端筛，Cinemeta / 搜索接口拿回后本地筛。
  const MOVIE_RATINGS = ['全部', '9分以上', '8分以上', '7.5分以上', '7分以上', '6分以上'];
  const RATING_MIN = {
    '9分以上': 9, '8分以上': 8, '7.5分以上': 7.5, '7分以上': 7, '6分以上': 6
  };
  // 「想看的电影」「看过的电影」在本地排序。
  const LIBRARY_SORTS = [
    { value: 'added', label: '收藏时间' },
    { value: 'rating', label: '评分最高' },
    { value: 'year', label: '上映年份' },
    { value: 'title', label: '片名' }
  ];
  // 清单里的地区筛选用条目自带的地区字段，「华语」「欧美」按同一口径展开。
  const REGION_GROUPS = {
    '华语': ['中国大陆', '中国香港', '中国台湾', '香港', '台湾', '澳门', '中国', 'China',
      'Hong Kong', 'Taiwan'],
    '欧美': ['美国', '英国', '法国', '德国', '意大利', '西班牙', '加拿大', '澳大利亚',
      '爱尔兰', '瑞典', '丹麦', '荷兰', '俄罗斯', '波兰', '奥地利', '比利时',
      'United States of America', 'United States', 'USA', 'United Kingdom', 'UK', 'England',
      'France', 'Germany', 'Italy', 'Spain', 'Canada', 'Australia', 'Ireland', 'Sweden',
      'Denmark', 'Netherlands', 'Russia']
  };

  const WEATHERS = [
    { label: '晴', icon: 'sun' },
    { label: '多云', icon: 'partly' },
    { label: '阴', icon: 'cloud' },
    { label: '小雨', icon: 'rain' },
    { label: '大雨', icon: 'heavyRain' },
    { label: '雷雨', icon: 'storm' },
    { label: '雪', icon: 'snow' },
    { label: '雾', icon: 'fog' }
  ];

  const WEATHER_ICONS = {
    sun: '<circle cx="12" cy="12" r="3.6"/><path d="M12 2.6v2.2M12 19.2v2.2M2.6 12h2.2M19.2 12h2.2M5.4 5.4l1.6 1.6M17 17l1.6 1.6M18.6 5.4 17 7M7 17l-1.6 1.6"/>',
    partly: '<circle cx="8.2" cy="8.4" r="2.7"/><path d="M8.2 3.2v1.4M3 8.4h1.4M4.5 4.7l1 1M11.9 4.7l-1 1"/><path d="M9.4 18h8.2a3 3 0 0 0 .4-6 4.4 4.4 0 0 0-8.3-.6 3.3 3.3 0 0 0-.3 6.6Z"/>',
    cloud: '<path d="M6.4 17.8h10.4a3.6 3.6 0 0 0 .4-7.2 5.2 5.2 0 0 0-9.8-.3 4 4 0 0 0-1 7.5Z"/>',
    rain: '<path d="M6.4 15.8h10.4a3.6 3.6 0 0 0 .4-7.2 5.2 5.2 0 0 0-9.8-.3 4 4 0 0 0-1 7.5Z"/><path d="M8.6 19v2M12 19v2.6M15.4 19v2"/>',
    heavyRain: '<path d="M6.4 15.8h10.4a3.6 3.6 0 0 0 .4-7.2 5.2 5.2 0 0 0-9.8-.3 4 4 0 0 0-1 7.5Z"/><path d="M7.6 18.6l-.8 3M11.6 18.6l-.8 3M15.6 18.6l-.8 3M19.2 18.6l-.8 3"/>',
    storm: '<path d="M6.4 15.4h10.4a3.6 3.6 0 0 0 .4-7.2 5.2 5.2 0 0 0-9.8-.3 4 4 0 0 0-1 7.5Z"/><path d="M12.8 17.2l-2 3.2h2.6l-1.4 2.4"/>',
    snow: '<path d="M12 3v18M4.2 7.5l15.6 9M4.2 16.5l15.6-9"/><path d="M9.9 4.9 12 7l2.1-2.1M9.9 19.1 12 17l2.1 2.1"/><path d="m4.8 10.4 2.9-.8-.8-2.9M19.2 13.6l-2.9.8.8 2.9M4.8 13.6l2.9.8-.8 2.9M19.2 10.4l-2.9-.8.8-2.9"/><circle cx="12" cy="12" r="1.1"/>',
    fog: '<path d="M6.4 14.4h10.4a3.6 3.6 0 0 0 .4-7.2 5.2 5.2 0 0 0-9.8-.3 4 4 0 0 0-1 7.5Z"/><path d="M5 17.4h14M7 20.4h10"/>'
  };

  function weatherIcon(name) {
    return '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">' +
      (WEATHER_ICONS[name] || WEATHER_ICONS.cloud) + '</svg>';
  }

  function weatherByLabel(label) {
    for (let i = 0; i < WEATHERS.length; i += 1) {
      if (WEATHERS[i].label === label) return WEATHERS[i];
    }
    return null;
  }

  function sceneParticles(count, type) {
    let out = '';
    for (let i = 0; i < count; i += 1) {
      const storm = type.indexOf('storm') === 0;
      const near = type === 'nearRain' || type === 'stormNear';
      const width = near ? (storm ? 2.2 + Math.random() * 1.4 : 1.5 + Math.random() * 1.1)
        : (storm ? 0.9 + Math.random() * 0.5 : 0.7 + Math.random() * 0.4);
      const height = near ? (storm ? 30 + Math.random() * 22 : 22 + Math.random() * 16)
        : (storm ? 14 + Math.random() * 8 : 10 + Math.random() * 6);
      const duration = near ? (storm ? 0.34 + Math.random() * 0.2 : 0.5 + Math.random() * 0.3)
        : (storm ? 1 + Math.random() * 0.4 : 1.4 + Math.random() * 0.5);
      const wind = near ? (storm ? 110 + Math.random() * 50 : 60 + Math.random() * 30)
        : (storm ? 70 + Math.random() * 40 : 40 + Math.random() * 30);
      const style = '--x:' + (Math.random() * 100).toFixed(1) + '%;' +
        '--delay:-' + (Math.random() * 8).toFixed(2) + 's;' +
        '--dur:' + duration.toFixed(2) + 's;' +
        '--w:' + width.toFixed(1) + 'px;' +
        '--h:' + height.toFixed(1) + 'px;' +
        '--wind:' + wind.toFixed(0) + 'px;' +
        '--o:' + (near ? 0.6 + Math.random() * 0.3 : 0.28 + Math.random() * 0.22).toFixed(2) + ';';
      out += '<span style="' + style + '"></span>';
    }
    return out;
  }

  function sceneClouds(count) {
    let out = '<div class="scene-clouds">';
    for (let i = 1; i <= count; i += 1) {
      out += '<div class="scene-cloud c' + i + '">' +
        '<i class="puff p1"></i><i class="puff p2"></i>' +
        '<i class="puff p3"></i><i class="puff p4"></i>' +
        '<i class="shade"></i><i class="sheen"></i></div>';
    }
    return out + '</div>';
  }

  function sceneSplashes(count, heavy) {
    let out = '<div class="scene-splashes">';
    for (let i = 0; i < count; i += 1) {
      const size = heavy ? 8 + Math.random() * 7 : 6 + Math.random() * 5;
      out += '<span style="--x:' + (Math.random() * 100).toFixed(1) + '%;' +
        '--delay:-' + (Math.random() * 2.5).toFixed(2) + 's;' +
        '--size:' + size.toFixed(1) + 'px"></span>';
    }
    return out + '</div>';
  }

  let stormTimer = 0;

  function stopStormEffects() {
    clearTimeout(stormTimer);
    stormTimer = 0;
    const overlay = document.getElementById('weather-overlay');
    if (overlay) overlay.classList.remove('is-striking');
  }

  function scheduleStormStrike(first) {
    clearTimeout(stormTimer);
    stormTimer = setTimeout(function () {
      const overlay = document.getElementById('weather-overlay');
      if (!overlay || overlay.hidden || overlay.dataset.weather !== 'storm') return;
      // 每次击中换个位置与角度，避免闪电重复出现在同一点。
      overlay.style.setProperty('--bolt-x', (18 + Math.random() * 64).toFixed(1) + '%');
      overlay.style.setProperty('--bolt-rot', (-16 + Math.random() * 32).toFixed(1) + 'deg');
      overlay.classList.add('is-striking');
      window.setTimeout(function () { overlay.classList.remove('is-striking'); }, 900);
      scheduleStormStrike(false);
    }, first ? 1600 + Math.random() * 1400 : 2600 + Math.random() * 2400);
  }

  /* ---------------- 雪：Canvas 三层景深 ----------------
   * 每片雪花各自是一个带位移/自转/模糊的 DOM 元素时，数百个合成层会把合成器压满
   * （实测 240 片只有 40fps）。改成一张 canvas 逐帧绘制预渲染的雪花精灵后，
   * 雪片可以更大更密，帧率反而更稳。 */

  // ratio 占比，r 半径，dur 落满整屏的秒数，sway 左右摆幅，spin 自转角速度（rad/s）
  const SNOW_LAYERS = [
    { ratio: 0.34, rMin: 2.4, rMax: 4.2, durMin: 10, durMax: 14.5,
      swayMin: 8, swayMax: 18, alphaMin: 0.55, alphaMax: 0.8, spinMin: 0.1, spinMax: 0.3 },
    { ratio: 0.46, rMin: 4.6, rMax: 7.6, durMin: 7, durMax: 11,
      swayMin: 16, swayMax: 32, alphaMin: 0.85, alphaMax: 1, spinMin: 0.2, spinMax: 0.5 },
    { ratio: 0.2, rMin: 9, rMax: 17, durMin: 4.6, durMax: 8,
      swayMin: 28, swayMax: 50, alphaMin: 0.52, alphaMax: 0.8, spinMin: 0.15, spinMax: 0.45 }
  ];

  // 预渲染一张六角雪花精灵：中心高光 + 六条带分枝的冷蓝雪臂，浅米白底上仍看得清。
  function makeFlakeSprite(layer, variant) {
    const size = 128;
    const sprite = document.createElement('canvas');
    sprite.width = size;
    sprite.height = size;
    const g = sprite.getContext('2d');
    if (!g) return sprite;
    const c = size / 2;

    if (layer === 2) {
      // 近景大雪片自带柔光与虚化（烘焙进精灵，运行时不再套 filter）。
      if ('filter' in g) g.filter = 'blur(' + (variant ? 2.4 : 1.4) + 'px)';
      const halo = g.createRadialGradient(c, c, 0, c, c, c);
      halo.addColorStop(0, 'rgba(255,255,255,0.6)');
      halo.addColorStop(0.42, 'rgba(234,244,253,0.3)');
      halo.addColorStop(1, 'rgba(234,244,253,0)');
      g.fillStyle = halo;
      g.beginPath();
      g.arc(c, c, c, 0, Math.PI * 2);
      g.fill();
    }

    const core = g.createRadialGradient(c, c, 0, c, c, size * 0.22);
    core.addColorStop(0, 'rgba(255,255,255,1)');
    core.addColorStop(0.5, 'rgba(242,249,255,0.92)');
    core.addColorStop(1, 'rgba(214,232,248,0)');
    g.fillStyle = core;
    g.beginPath();
    g.arc(c, c, size * 0.22, 0, Math.PI * 2);
    g.fill();

    g.strokeStyle = layer === 0 ? 'rgba(170,200,228,0.9)' : 'rgba(182,210,236,0.96)';
    g.lineWidth = layer === 2 ? 3 : 3.4;
    g.lineCap = 'round';

    const out = size * (0.44 + variant * 0.025);
    const inner = size * 0.06;
    for (let i = 0; i < 6; i += 1) {
      const a = (Math.PI / 3) * i - Math.PI / 2;
      const cos = Math.cos(a);
      const sin = Math.sin(a);
      g.beginPath();
      g.moveTo(c + cos * inner, c + sin * inner);
      g.lineTo(c + cos * out, c + sin * out);
      g.stroke();
      if (layer === 0) continue; // 远层最小，分枝在 3px 内看不出来，省掉绘制。
      const marks = [0.55, 0.78];
      for (let m = 0; m < marks.length; m += 1) {
        const bx = c + cos * out * marks[m];
        const by = c + sin * out * marks[m];
        const len = size * 0.075;
        for (let s = -1; s <= 1; s += 2) {
          const ba = a + s * 0.62;
          g.beginPath();
          g.moveTo(bx, by);
          g.lineTo(bx + Math.cos(ba) * len, by + Math.sin(ba) * len);
          g.stroke();
        }
      }
    }
    return sprite;
  }

  let flakeSpriteCache = null;
  function flakeSprites() {
    if (!flakeSpriteCache) {
      flakeSpriteCache = SNOW_LAYERS.map(function (_, layer) {
        return [makeFlakeSprite(layer, 0), makeFlakeSprite(layer, 1)];
      });
    }
    return flakeSpriteCache;
  }

  let snowState = null;
  let snowRaf = 0;

  function stopSnow() {
    if (snowRaf) {
      window.cancelAnimationFrame(snowRaf);
      snowRaf = 0;
    }
    if (snowState && snowState.ro) snowState.ro.disconnect();
    snowState = null;
  }

  function makeFlake(spec, layer, width, height) {
    const r = spec.rMin + Math.random() * (spec.rMax - spec.rMin);
    const dur = spec.durMin + Math.random() * (spec.durMax - spec.durMin);
    return {
      layer: layer,
      sprite: Math.random() < 0.5 ? 0 : 1,
      r: r,
      x: Math.random() * width,
      // 初始就铺满整屏，切到雪天不出现"从顶上排队落下"的空档。
      y: Math.random() * (height + r * 2) - r * 2,
      dur: dur,
      vy: height / dur,
      wind: -(4 + Math.random() * 10),
      sway: spec.swayMin + Math.random() * (spec.swayMax - spec.swayMin),
      swaySpeed: 0.18 + Math.random() * 0.22,
      phase: Math.random() * Math.PI * 2,
      rot: Math.random() * Math.PI * 2,
      spin: spec.spinMin + Math.random() * (spec.spinMax - spec.spinMin),
      alpha: spec.alphaMin + Math.random() * (spec.alphaMax - spec.alphaMin)
    };
  }

  function seedSnow(state) {
    const width = state.w;
    const height = state.h;
    // 密度按覆盖面积给：屏幕再大也不至于挤成一片，375px 上也不会稀疏。
    const total = Math.round(Math.min(520, Math.max(90, (width * height) / 1500)));
    const particles = [];
    for (let layer = 0; layer < SNOW_LAYERS.length; layer += 1) {
      const spec = SNOW_LAYERS[layer];
      const n = Math.round(total * spec.ratio);
      for (let i = 0; i < n; i += 1) {
        particles.push(makeFlake(spec, layer, width, height));
      }
    }
    // 另外三片格外醒目的六角大雪片，慢悠悠地飘过。
    for (let i = 0; i < 3; i += 1) {
      const big = makeFlake(SNOW_LAYERS[2], 2, width, height);
      big.r = 20 + Math.random() * 12;
      big.dur = 22 + Math.random() * 8;
      big.vy = height / big.dur;
      big.sway = 28 + Math.random() * 24;
      big.alpha = 0.82 + Math.random() * 0.14;
      big.spin = 0.15 + Math.random() * 0.2;
      big.sprite = 1;
      particles.push(big);
    }
    state.particles = particles;
  }

  function paintSnow(state, ts) {
    const ctx = state.ctx;
    if (state.w < 2 || state.h < 2) state.fit();
    const width = state.w;
    const height = state.h;
    const dpr = state.dpr;
    const dt = state.last ? Math.min(0.05, (ts - state.last) / 1000) : 0;
    state.last = ts;

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, state.canvas.width, state.canvas.height);

    const sprites = state.sprites;
    const list = state.particles;
    for (let i = 0; i < list.length; i += 1) {
      const p = list[i];
      p.y += p.vy * dt;
      p.x += p.wind * dt;
      p.phase += p.swaySpeed * dt;
      p.rot += p.spin * dt;
      if (p.y > height + p.r * 2) {
        p.y = -p.r * 2 - Math.random() * height * 0.25;
        p.x = Math.random() * width;
      }
      if (p.x < -p.r * 3) p.x = width + p.r * 3;
      else if (p.x > width + p.r * 3) p.x = -p.r * 3;

      const x = p.x + Math.sin(p.phase) * p.sway;
      const fade = Math.min(1, (p.y + p.r * 2) / 36, Math.max(0, (height - p.y) / 40));
      const alpha = p.alpha * fade;
      if (alpha <= 0.01) continue;

      const cos = Math.cos(p.rot) * dpr;
      const sin = Math.sin(p.rot) * dpr;
      ctx.setTransform(cos, sin, -sin, cos, x * dpr, p.y * dpr);
      ctx.globalAlpha = alpha;
      ctx.drawImage(sprites[p.layer][p.sprite], -p.r, -p.r, p.r * 2, p.r * 2);
    }
    ctx.globalAlpha = 1;
    snowRaf = window.requestAnimationFrame(function (next) { paintSnow(state, next); });
  }

  function startSnow(canvas) {
    stopSnow();
    if (!canvas) return;
    if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const state = {
      canvas: canvas,
      ctx: ctx,
      w: 0,
      h: 0,
      dpr: 1,
      last: 0,
      particles: [],
      sprites: flakeSprites(),
      ro: null
    };
    snowState = state;

    state.fit = function () {
      const rect = canvas.getBoundingClientRect();
      const width = Math.round(rect.width);
      const height = Math.round(rect.height);
      if (width < 2 || height < 2) return;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      if (width === state.w && height === state.h && dpr === state.dpr && state.particles.length) return;
      const reshuffle = !state.particles.length ||
        Math.abs(width - state.w) > 8 || Math.abs(height - state.h) > 8;
      state.w = width;
      state.h = height;
      state.dpr = dpr;
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      if (reshuffle) seedSnow(state);
      else {
        for (let i = 0; i < state.particles.length; i += 1) {
          state.particles[i].vy = height / state.particles[i].dur;
        }
      }
    };

    state.fit();
    if (window.ResizeObserver) {
      state.ro = new ResizeObserver(function () { state.fit(); });
      state.ro.observe(canvas);
    }
    snowRaf = window.requestAnimationFrame(function (ts) { paintSnow(state, ts); });
  }

  // 雨雪粒子按视口宽度降级：手机屏幕上 200 多个独立动画元素会明显拖慢合成，
  // 而小屏本身也放不下那么多雨丝。桌面保持满量。
  function sceneCount(value) {
    const width = window.innerWidth || 1024;
    if (width <= 480) return Math.max(4, Math.round(value * 0.5));
    if (width <= 860) return Math.max(6, Math.round(value * 0.72));
    return value;
  }

  function weatherSceneMarkup(item) {
    const key = item.icon;
    const sun = '<div class="scene-sun" aria-hidden="true"></div>';

    let html = '';

    if (key === 'sun') {
      html += sun;
    } else if (key === 'partly') {
      html += sun + sceneClouds(2);
    } else if (key === 'cloud') {
      html += sceneClouds(3);
    } else if (key === 'rain') {
      html += sceneClouds(2) +
        '<div class="scene-rain">' +
        '<div class="rain-far">' + sceneParticles(sceneCount(40), 'farRain') + '</div>' +
        '<div class="rain-near">' + sceneParticles(sceneCount(16), 'nearRain') + '</div>' +
        '</div>' + sceneSplashes(sceneCount(10), false);
    } else if (key === 'heavyRain') {
      html += sceneClouds(3) +
        '<div class="scene-rain">' +
        '<div class="rain-far">' + sceneParticles(sceneCount(96), 'farRain') + '</div>' +
        '<div class="rain-near">' + sceneParticles(sceneCount(64), 'nearRain') + '</div>' +
        '</div>' + sceneSplashes(sceneCount(30), true);
    } else if (key === 'storm') {
      html += sceneClouds(3) +
        '<div class="scene-rain">' +
        '<div class="rain-far">' + sceneParticles(sceneCount(150), 'stormFar') + '</div>' +
        '<div class="rain-near">' + sceneParticles(sceneCount(100), 'stormNear') + '</div>' +
        '</div>' + sceneSplashes(sceneCount(40), true) +
        '<svg class="scene-lightning" viewBox="0 0 40 60" aria-hidden="true">' +
        '<path d="M22 4 10 31h8l-3 22 13-27h-7l1-22"/></svg>' +
        '<div class="scene-flash"></div>';
    } else if (key === 'snow') {
      html += sceneClouds(3) +
        '<div class="scene-snow"><canvas class="snow-canvas" aria-hidden="true"></canvas></div>';
    } else if (key === 'fog') {
      html += sceneClouds(1) +
        '<div class="scene-fog"><span></span><span></span><span></span></div>';
    }

    return html;
  }

  function updateWeatherOverlaySize() {
    const overlay = document.getElementById('weather-overlay');
    if (!overlay) return;
    if (overlay.hidden) {
      overlay.style.height = '0px';
      overlay.style.setProperty('--fall', '0px');
      return;
    }
    const meta = app.querySelector('.day-meta');
    if (!meta) {
      overlay.style.height = '0px';
      overlay.style.setProperty('--fall', '0px');
      return;
    }
    const bottom = Math.max(0, Math.round(meta.getBoundingClientRect().top + window.scrollY));
    overlay.style.height = bottom + 'px';
    overlay.style.setProperty('--fall', bottom + 'px');
  }

  // resize 期间每帧最多测量一次，避免拖动窗口时反复触发布局。
  let weatherSizeFrame = 0;
  function scheduleWeatherOverlaySize() {
    if (weatherSizeFrame) return;
    weatherSizeFrame = window.requestAnimationFrame(function () {
      weatherSizeFrame = 0;
      updateWeatherOverlaySize();
    });
  }

  function hideWeatherOverlay() {
    stopStormEffects();
    stopSnow();
    const overlay = document.getElementById('weather-overlay');
    if (!overlay) return;
    overlay.hidden = true;
    overlay.removeAttribute('data-weather');
    overlay.innerHTML = '';
    overlay.style.height = '0px';
  }

  function renderWeatherScene(label) {
    const scene = document.getElementById('weather-overlay');
    if (!scene) return;
    stopStormEffects();
    stopSnow();
    const item = weatherByLabel(label);
    if (!item) {
      hideWeatherOverlay();
      return;
    }
    scene.hidden = false;
    scene.dataset.weather = item.icon;
    scene.innerHTML = weatherSceneMarkup(item);
    updateWeatherOverlaySize();
    if (item.icon === 'snow') {
      // 高度先落定再启动，canvas 首次测量就能拿到真实尺寸。
      startSnow(scene.querySelector('.snow-canvas'));
    }
    if (item.icon === 'storm') {
      scheduleStormStrike(true);
    }
  }

  const app = document.getElementById('app');
  const crumbsEl = document.getElementById('crumbs');
  const swatchEl = document.getElementById('swatches');
  const colorInput = document.getElementById('colorInput');
  const colorWheelBtn = document.getElementById('colorWheelBtn');
  const colorPanel = document.getElementById('colorPanel');
  const todayHint = document.getElementById('todayHint');
  const fileStatus = document.getElementById('fileStatus');
  const cloudStatus = document.getElementById('cloudStatus');
  const statusToast = document.getElementById('statusToast');
  const settingsBtn = document.getElementById('settingsBtn');
  const fileInput = document.getElementById('fileInput');
  const updateBadge = document.getElementById('updateBadge');
  const updateBadgeBtn = document.getElementById('updateBadgeBtn');
  const updateBadgeTitle = document.getElementById('updateBadgeTitle');
  const updateBadgeAction = document.getElementById('updateBadgeAction');

  /* ---------------- 日期工具 ---------------- */

  function daysInMonth(year, month) {
    return new Date(year, month, 0).getDate();
  }

  function isLeapYear(year) {
    return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  }

  // 周日为 0，周六为 6（中国日历周日开头）
  function firstWeekdayIndex(year, month) {
    return new Date(year, month - 1, 1).getDay();
  }

  function weekdayName(year, month, day) {
    return WEEKDAYS[new Date(year, month - 1, day).getDay()];
  }

  function shiftMonth(year, month, delta) {
    const index = year * 12 + (month - 1) + delta;
    const nextYear = Math.floor(index / 12);
    const nextMonth = (index % 12 + 12) % 12 + 1;
    if (!monthAllowed(nextYear, nextMonth)) return null;
    return { y: nextYear, m: nextMonth };
  }

  function shiftDay(year, month, day, delta) {
    const date = new Date(year, month - 1, day + delta);
    if (!dayAllowed(date.getFullYear(), date.getMonth() + 1, date.getDate())) return null;
    return { y: date.getFullYear(), m: date.getMonth() + 1, d: date.getDate() };
  }

  /* ---------------- 数据模型 ---------------- */

  const state = {
    color: DEFAULT_COLOR,
    // 自定义颜色圈：「+」选定的颜色自动收进颜色圈（数量不限，全部保留），
    // 随 MD 头部「自定义颜色」行导出 / 导入恢复；展开面板后右键 / 长按删除。
    customColors: [],
    // 记账分类：自定义分类进入下拉与月/年统计；删除的分类记进 expenseCatsRemoved
    // （内置分类也可删）。两者随 MD 头部「记账分类」「记账分类删除」行导出 / 导入。
    expenseCats: [],
    expenseCatsRemoved: [],
    // 界面字体：'default' 即 CSS 默认字体栈；其余 id 见 FONT_PRESETS。
    font: 'default',
    fontName: '', // 自定义导入字体的显示名（随 MD「界面字体名」行导出 / 恢复）
    // 编辑框偏好（设置 →「编辑」）：打字机 / 专注模式与编辑框配色，随 MD「编辑偏好」行同步；
    // 自定义背景图只存本机（与自定义字体同策略），不随 MD 走。
    editorPrefs: { typewriter: false, focus: false, bg: '', text: '', opacity: 30 },
    birthday: null, // { y, m, d }；null 表示尚未设置，沿用默认范围
    birthdayType: 'solar', // 'solar' 阳历 | 'lunar' 阴历（农历月日）
    years: {},
    library: { wish: [], watched: [] },
    musicLibrary: { wish: [], listened: [] },
    // 本地音乐库：元数据随 MD 走，音频本体存各设备 <MD名>.music/ 文件夹（永不进 git）。
    localMusic: [],
    // 食谱收藏：想做 / 做过，随 MD 一起保存（TheMealDB，免 Key）。
    mealLibrary: { wish: [], cooked: [] },
    // 我的食谱：用户自建食谱（完整内容随 MD 保存，照片走附件外置）。
    myRecipes: [],
    // 电影笔记：用户对一部电影的想法（每部片一块，随 MD 保存与同步）。
    filmNotes: [],
    // 书架：导入/下载的书籍元数据随 MD 走，书本体存各设备 <MD名>.ebooks/（永不进 git）。
    books: [],
    // 想读 / 读过的在线书目清单（微信读书 / Open Library，键=WR…/OL…），随 MD 保存。
    bookLibrary: { wish: [], read: [] },
    // 书源：长期订阅（OPDS 目录 / 直链），随 MD「书源」章节保存，支持删源/清空。
    bookSources: [],
    // 计划：全局列表（时间段可跨月/跨年），每项 { text, start, end, progress, children }
    plans: [],
    // 语言学习：SM-2 卡片进度 + 每日新词配额 + 打卡记录（lang-record.js 编解码）。
    lang: (window.LangRecord ? LangRecord.emptyData() : { daily: {}, days: {}, cards: {} }),
    // 花笺：便签 + 分类 + 回收站 + 偏好（notepaper-record.js 编解码，Floral Notepaper 移植）。
    notepaper: (window.NotepaperRecord ? NotepaperRecord.emptyData() : { cats: [], notes: [], trash: [], prefs: {} }),
    // Fushi 沉浸学习：媒体清单 + 查词制卡 SM-2 + 划线 + 打卡 + 偏好（fushi-record.js 编解码）。
    fushi: (window.FushiRecord ? FushiRecord.emptyData() : { prefs: {}, days: {}, dicts: [], videos: [], audio: [], cards: {}, marks: [] }),
    // 未识别的二级章节（未来功能 / 新版数据）：原样保留并写回，绝不能在导入时丢弃。
    passthrough: []
  };

  /* ---------------- 生日与日历范围 ---------------- */

  function minYear() {
    const b = birthSolar();
    return b ? b.y : DEFAULT_MIN_YEAR;
  }

  function maxYear() {
    // 有生日时算到刚好 100 岁的那一年（含 100 岁生日）；无生日时保持整 100 年。
    return state.birthday ? minYear() + YEAR_SPAN : minYear() + YEAR_SPAN - 1;
  }

  const LUNAR_MONTH_CN = ['正', '二', '三', '四', '五', '六', '七', '八', '九', '十', '冬', '腊'];
  const LUNAR_DAY_CN = ['初一', '初二', '初三', '初四', '初五', '初六', '初七', '初八', '初九', '初十',
    '十一', '十二', '十三', '十四', '十五', '十六', '十七', '十八', '十九', '二十',
    '廿一', '廿二', '廿三', '廿四', '廿五', '廿六', '廿七', '廿八', '廿九', '三十'];

  function lunarReady() {
    return typeof window.Lunar === 'function' || typeof window.Lunar === 'object';
  }

  function lunarMonthDays(year, month) {
    return window.LunarMonth.fromYm(year, month).getDayCount();
  }

  function validBirthday(y, m, d, type) {
    if (!Number.isInteger(y) || y < 1900 || y > 2200 ||
        !Number.isInteger(m) || m < 1 || m > 12 || !Number.isInteger(d) || d < 1) return false;
    if ((type || state.birthdayType) === 'lunar' && lunarReady()) {
      return d <= lunarMonthDays(y, m);
    }
    return d <= daysInMonth(y, m);
  }

  // 生日对应的阳历出生日期：阴历生日先换算成阳历，范围裁剪都以它为准。
  // 腊月出生的阴历生日可能落在阳历次年年初，日历年从实际出生的阳历年开始。
  let birthSolarCacheKey = '';
  let birthSolarCacheVal = null;
  function birthSolar() {
    const b = state.birthday;
    if (!b) return null;
    const key = state.birthdayType + ':' + b.y + '-' + b.m + '-' + b.d;
    if (key === birthSolarCacheKey) return birthSolarCacheVal;
    let result = { y: b.y, m: b.m, d: b.d };
    if (state.birthdayType === 'lunar' && lunarReady()) {
      const s = window.Lunar.fromYmd(b.y, b.m, Math.min(b.d, lunarMonthDays(b.y, b.m))).getSolar();
      result = { y: s.getYear(), m: s.getMonth(), d: s.getDay() };
    }
    birthSolarCacheKey = key;
    birthSolarCacheVal = result;
    return result;
  }

  // 出生年只开放生日当月及之后；其余年份整年开放。
  // 范围外但存有旧记录的年份同样开放（改生日不丢数据）。
  function monthAllowed(year, month) {
    if (month < 1 || month > 12 || !yearReachable(year)) return false;
    const b = birthSolar();
    return !b || year !== minYear() || month >= b.m;
  }

  function dayAllowed(year, month, day) {
    if (!monthAllowed(year, month)) return false;
    if (day < 1 || day > daysInMonth(year, month)) return false;
    const b = birthSolar();
    return !b || year !== minYear() || month > b.m || day >= b.d;
  }

  // 某一年生日当天的周岁；出生当年为 0，出生前的年份不显示年龄。
  function ageAt(year) {
    if (!state.birthday || year < minYear()) return null;
    return year - minYear();
  }

  // 每个阳历年份的生日落点（阳历月日），按年缓存。
  // 阳历生日：2/29 平年落 2/28；阴历生日：换算农历月日，三十不存在的年份落当月最后一天，
  // 腊月出生可能落在阳历次年年初，取落在本阳历年内的那一次。
  const birthdayInCache = new Map();
  function birthdayIn(year) {
    const b = state.birthday;
    if (!b) return null;
    const key = state.birthdayType + ':' + b.y + '-' + b.m + '-' + b.d + ':' + year;
    if (birthdayInCache.has(key)) return birthdayInCache.get(key);
    let result = null;
    if (state.birthdayType === 'lunar' && lunarReady()) {
      for (const ly of [year, year - 1]) {
        const days = lunarMonthDays(ly, b.m);
        const s = window.Lunar.fromYmd(ly, b.m, Math.min(b.d, days)).getSolar();
        if (s.getYear() === year) {
          result = { m: s.getMonth(), d: s.getDay() };
          break;
        }
      }
    } else {
      result = { m: b.m, d: Math.min(b.d, daysInMonth(year, b.m)) };
    }
    birthdayInCache.set(key, result);
    return result;
  }

  function isBirthdayDate(year, month, day) {
    if (!state.birthday || year < minYear() || year > maxYear()) return false;
    const b = birthdayIn(year);
    return !!b && month === b.m && day === b.d;
  }

  // 范围内年份都可达；范围外但存有旧记录的年份也可达（改生日不丢数据）。
  function yearReachable(year) {
    return (year >= minYear() && year <= maxYear()) ||
      (year >= 1900 && year <= 2200 && yearHasContent(yearNode(year)));
  }

  function birthdayLabel() {
    const b = state.birthday;
    if (!b) return '';
    if (state.birthdayType === 'lunar') {
      return b.y + ' 年 农历' + LUNAR_MONTH_CN[b.m - 1] + '月' + LUNAR_DAY_CN[b.d - 1];
    }
    return b.y + ' 年 ' + b.m + ' 月 ' + b.d + ' 日';
  }

  function rangeLabel() {
    return state.birthday
      ? minYear() + ' 至 ' + maxYear() + ' · 从出生到 100 岁'
      : minYear() + ' 至 ' + maxYear() + '，共 ' + YEAR_SPAN + ' 年';
  }

  /* ---------------- 农历 / 节假日 ---------------- */

  // 单个阳历日期的农历信息：月日、节日、节气、法定休班。
  function lunarDayInfo(year, month, day) {
    if (!lunarReady()) return null;
    const solar = window.Solar.fromYmd(year, month, day);
    const lunar = solar.getLunar();
    const lunarMonth = lunar.getMonth();
    const festivals = lunar.getFestivals();
    const solarFestivals = solar.getFestivals();
    const jieqi = lunar.getJieQi();
    const holiday = window.HolidayUtil.getHoliday(solar.toYmd());
    // 展示优先级：农历节日 > 公历节日 > 节气 > 农历月日（初一显示月名）。
    let label;
    let isSpecial = true;
    if (festivals.length) {
      label = festivals[0];
    } else if (solarFestivals.length) {
      label = solarFestivals[0];
    } else if (jieqi) {
      label = jieqi;
    } else {
      isSpecial = false;
      label = lunar.getDay() === 1
        ? (lunarMonth < 0 ? '闰' : '') + lunar.getMonthInChinese() + '月'
        : lunar.getDayInChinese();
    }
    if (label.length > 4) label = label.slice(0, 4);
    return {
      label: label,
      isSpecial: isSpecial,
      monthCn: (lunarMonth < 0 ? '闰' : '') + lunar.getMonthInChinese() + '月',
      dayCn: lunar.getDayInChinese(),
      ganzhi: lunar.getYearInGanZhi(),
      shengxiao: lunar.getYearShengXiao(),
      work: holiday ? !!holiday.isWork() : null // true 调休上班 / false 法定休 / null 无安排
    };
  }

  function yearNode(year, create) {
    const key = String(year);
    if (!Object.prototype.hasOwnProperty.call(state.years, key) || !state.years[key]) {
      if (!create) return null;
      state.years[key] = { plan: '', months: {} };
    }
    const node = state.years[key];
    if (typeof node !== 'object' || Array.isArray(node)) {
      if (!create) return null;
      state.years[key] = { plan: '', months: {} };
      return state.years[key];
    }
    if (typeof node.plan !== 'string') node.plan = '';
    if (!node.months || typeof node.months !== 'object' || Array.isArray(node.months)) {
      node.months = {};
    }
    return node;
  }

  function monthNode(year, month, create) {
    const yNode = yearNode(year, create);
    if (!yNode) return null;
    const key = String(month);
    if (!Object.prototype.hasOwnProperty.call(yNode.months, key) || !yNode.months[key]) {
      if (!create) return null;
      yNode.months[key] = { plan: '', income: 0, days: {} };
    }
    const node = yNode.months[key];
    if (typeof node !== 'object' || Array.isArray(node)) {
      if (!create) return null;
      yNode.months[key] = { plan: '', income: 0, days: {} };
      return yNode.months[key];
    }
    if (typeof node.plan !== 'string') node.plan = '';
    if (typeof node.income !== 'number' || !Number.isFinite(node.income)) node.income = 0;
    node.income = Math.max(0, Math.round(node.income));
    if (!node.days || typeof node.days !== 'object' || Array.isArray(node.days)) {
      node.days = {};
    }
    return node;
  }

  // 已规范化过的日节点：编辑时每次 input 都会取一次 dayNode，
  // 不缓存的话每次都要重建支出数组，输入越长越卡。
  const normalizedDays = new WeakSet();

  function dayNode(year, month, day, create) {
    const mNode = monthNode(year, month, create);
    if (!mNode) return null;
    const key = String(day);
    if (!Object.prototype.hasOwnProperty.call(mNode.days, key) || !mNode.days[key]) {
      if (!create) return null;
      mNode.days[key] = { mood: '', weather: '', journal: '', highlights: '', next: '', expenses: [] };
    }
    const node = mNode.days[key];
    if (typeof node !== 'object' || Array.isArray(node)) {
      if (!create) return null;
      mNode.days[key] = { mood: '', weather: '', journal: '', highlights: '', next: '', expenses: [] };
      return mNode.days[key];
    }
    if (normalizedDays.has(node)) return node;
    // 兼容旧文件：work 字段迁移到 journal。
    if (typeof node.work === 'string') {
      if (typeof node.journal !== 'string' || !node.journal) {
        node.journal = node.work;
      }
      delete node.work;
    }
    if (typeof node.mood !== 'string') node.mood = '';
    if (typeof node.weather !== 'string') node.weather = '';
    if (typeof node.journal !== 'string') node.journal = '';
    if (typeof node.highlights !== 'string') node.highlights = '';
    if (typeof node.next !== 'string') node.next = '';
    if (!Array.isArray(node.expenses)) node.expenses = [];
    node.expenses = normalizeExpenseList(node.expenses);
    normalizedDays.add(node);
    return node;
  }

  /* 电影收藏：想看 / 看过，各为一份独立列表，随 MD 一起保存。 */

  const COLLECTIONS = ['wish', 'watched'];

  function collectionList(kind) {
    if (!state.library || typeof state.library !== 'object') {
      state.library = { wish: [], watched: [] };
    }
    if (!Array.isArray(state.library[kind])) state.library[kind] = [];
    return state.library[kind];
  }

  // 电影行解析 / 生成见 film-record.js。

  // 认片 / 合并 / 唯一化的纯函数集中在 film-identity.js：页面与 node 测试共用一份实现。
  const {
    filmTitleKey, filmKeyOf, filmTitleKeys, sameFilm, mergeFilm, uniqueFilms,
    dedupeFilmsInPlace, absorbFilms
  } = window.FilmIdentity;
  // MD 行格式（解析 / 生成）集中在 film-record.js，导入导出与测试共用同一份实现。
  const {
    normalizeTagList, normalizeCollectionItem, parseMovieLine, parseMovieLines, movieRecordLine,
    normalizeFilmNote, parseFilmNotes, buildFilmNoteLines
  } = window.FilmRecord;

  // 日 / 月 / 年页面共用的胶片图标。
  const FILM_ICON =
    '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">' +
    '<rect x="3" y="5.5" width="18" height="13" rx="2.4"/>' +
    '<path d="M7.6 5.5v13M16.4 5.5v13M3.6 9h4M3.6 15h4M16.4 9h4M16.4 15h4"/>' +
    '</svg>';

  // 日页面「找电影」入口的计数：导入 MD 后也要立刻反映去重后的唯一片数。
  let movieLibraryRefresh = null;

  function refreshMovieEntry() {
    const entry = app.querySelector('[data-movies-open]');
    if (!entry) return;
    const scope = entry.dataset.movieScope || '';
    if (scope) {
      // 月 / 年入口显示的是该期间标记「看过」的片数，不是全库计数，
      // 否则导入或标记后会被改写成日页面的文案。
      const route = parseRoute();
      const count = route.y
        ? watchedArchive(route.y, scope === 'month' ? route.m : 0).length : 0;
      const label = scope === 'month' ? '本月看过的电影' : '本年看过的电影';
      entry.classList.toggle('has-movies', count > 0);
      entry.title = label + ' · ' + count + ' 部 · 打开找电影';
      entry.setAttribute('aria-label', label + '，' + count + ' 部，打开找电影');
      return;
    }
    const counts = libraryCounts();
    entry.classList.toggle('has-movies', counts.wish + counts.watched > 0);
    entry.title = '找电影 · 想看 ' + counts.wish + ' 部 · 看过 ' + counts.watched + ' 部';
    entry.setAttribute('aria-label', '找电影，想看 ' + counts.wish + ' 部，看过 ' +
      counts.watched + ' 部');
  }

  // 收藏里一条是 TMDB 中文条目、一条是 Cinemeta 英文条目时，两条只差
  // 「TMDB id ↔ IMDb id」的映射。Cinemeta 条目页两个 id 都有，用它把缺的一边补上，
  // 补完立刻合并——不需要 TMDB Key，也不会再出现「杀死比尔」和「Kill Bill」各算一部。
  const idBridge = {};

  function collectionEntryByImdb(imdb) {
    if (!imdb) return null;
    const lists = collectionList('wish').concat(collectionList('watched'));
    return lists.filter(function (entry) {
      return entry && (entry.imdbId === imdb || entry.id === imdb);
    })[0] || null;
  }

  function bridgeLibraryIds(size) {
    const pending = collectionList('wish').concat(collectionList('watched'))
      .filter(function (entry) {
        return entry && entry.imdbId && !entry.tmdbId && !idBridge[entry.imdbId];
      });
    pending.slice(0, size || 4).forEach(function (entry) {
      const imdb = entry.imdbId;
      idBridge[imdb] = true;
      MovieSource.detail(imdb).then(function (data) {
        const tmdb = data && /^\d{1,9}$/.test(String(data.tmdbId || ''))
          ? String(data.tmdbId) : '';
        if (!tmdb) return;
        const target = collectionEntryByImdb(imdb);
        if (!target || target.tmdbId) return;
        target.tmdbId = tmdb;
        if (!target.originalTitle && data.originalTitle) {
          target.originalTitle = data.originalTitle;
        }
        dedupeLibrary();
        markDirty();
        refreshMovieEntry();
        if (movieLibraryRefresh) movieLibraryRefresh();
      }).catch(function () { /* 下次打开再试 */ });
    });
    if (pending.length > (size || 4)) {
      setTimeout(function () { bridgeLibraryIds(size); }, 400);
    }
  }

  // 合并「想看」与「看过」里的同一部片：看过优先，重复的记录直接删掉。
  // 打开找电影、导入 MD 后都会跑一次，用户不需要手工清理。
  function dedupeLibrary() {
    // 跨清单「看过优先」+ 清单内合并都走索引（近似 O(n)）：
    // 旧版逐对 sameFilm 的 O(n²) 扫描在几百条清单上就要数百毫秒，
    // 导入 / 打开找电影 / 每次推送计数都会跑到，是手机端卡顿的主因之一。
    let total = absorbFilms(collectionList('watched'), collectionList('wish'));
    COLLECTIONS.forEach(function (kind) {
      total += dedupeFilmsInPlace(collectionList(kind));
    });
    return total;
  }

  function findSameFilm(item) {
    const lists = COLLECTIONS.map(collectionList);
    for (let index = 0; index < lists.length; index += 1) {
      const found = lists[index].filter(function (entry) { return sameFilm(entry, item); })[0];
      if (found) return found;
    }
    return null;
  }

  // 取消收藏、换清单或去重时，把两个片源里的同一部片一起清掉，避免残留数字 id 的副本。
  function removeFilm(item) {
    COLLECTIONS.forEach(function (kind) {
      const list = collectionList(kind);
      for (let index = list.length - 1; index >= 0; index -= 1) {
        if (sameFilm(list[index], item)) list.splice(index, 1);
      }
    });
  }

  function findInCollection(kind, id) {
    if (!id) return null;
    return collectionList(kind).filter(function (item) { return item.id === id; })[0] || null;
  }

  function removeFromCollection(kind, id) {
    const list = collectionList(kind);
    for (let index = list.length - 1; index >= 0; index -= 1) {
      if (list[index].id === id) list.splice(index, 1);
    }
  }

  function addToCollection(kind, item) {
    const next = normalizeCollectionItem(item);
    if (!next.title) return false;
    const previous = findSameFilm(next);
    if (previous) {
      if (previous.added && !next.added) next.added = previous.added;
      if (!next.originalTitle && previous.originalTitle) next.originalTitle = previous.originalTitle;
      if (!next.imdbId && previous.imdbId) next.imdbId = previous.imdbId;
      if (!next.tmdbId && previous.tmdbId) next.tmdbId = previous.tmdbId;
    }
    removeFilm(next);
    if (!next.added) next.added = dayStamp();
    collectionList(kind).push(next);
    return true;
  }

  // 计数按「同一部片只算一次」：清单里因两个片源留下重名条目时，
  // 列表和计数都不能把它算两部。看过优先，与 dedupeLibrary 的口径一致。
  function libraryCounts() {
    // 入口计数在收藏 / 取消收藏、同步等多处高频调用：按片身份键去重计数，
    // 不做 uniqueFilms 的对象复制与多趟合并（那是渲染清单时才需要的）。
    // 键口径与 sameFilm 一致：imdb > tmdb > 原始 id > 片名+年份；无键条目各自算一部。
    const filmCountKey = function (item) {
      const imdb = String(item.imdbId || '') || (/^tt\d{3,}$/.test(String(item.id || '')) ? String(item.id) : '');
      if (imdb) return 'i:' + imdb;
      const tmdb = /^\d{1,9}$/.test(String(item.tmdbId || '')) ? String(item.tmdbId)
        : (/^\d{1,9}$/.test(String(item.id || '')) ? String(item.id) : '');
      if (tmdb) return 't:' + tmdb;
      if (item.id) return 'r:' + String(item.id);
      return filmKeyOf(item);
    };
    const watchedKeys = new Set();
    let watched = 0;
    collectionList('watched').forEach(function (item) {
      const key = filmCountKey(item);
      if (!key) { watched += 1; return; }
      if (!watchedKeys.has(key)) { watchedKeys.add(key); watched += 1; }
    });
    const wishKeys = new Set();
    let wish = 0;
    collectionList('wish').forEach(function (item) {
      const key = filmCountKey(item);
      if (!key) { wish += 1; return; }
      if (watchedKeys.has(key) || wishKeys.has(key)) return;
      wishKeys.add(key);
      wish += 1;
    });
    return { wish: wish, watched: watched };
  }

  // 想看 / 看过的判定、互斥切换与按钮：日页面的找电影、月 / 年归档、影片详情共用。
  function isIn(kind, movie) {
    if (!movie || (!movie.id && !movie.title)) return false;
    return collectionList(kind).some(function (entry) { return sameFilm(entry, movie); });
  }

  // 想看 / 看过 互斥切换：再点一次同一状态即取消收藏。
  // 同一部片在另一个片源里已有记录时，直接沿用那条记录的身份字段，不再存第二份。
  function toggleCollection(kind, movie) {
    if (!movie || !movie.id) return false;
    if (isIn(kind, movie)) {
      removeFilm(movie);
      return false;
    }
    addToCollection(kind, {
      id: movie.id,
      title: movie.title || '',
      originalTitle: movie.originalTitle || '',
      imdbId: movie.imdbId || (/^tt\d{3,}$/.test(movie.id) ? movie.id : ''),
      tmdbId: movie.tmdbId || (/^\d{1,9}$/.test(movie.id) ? movie.id : ''),
      year: movie.year || '',
      rating: movie.rating || 0,
      cover: movie.cover || '',
      added: dayStamp()
    });
    return true;
  }

  function markButton(kind, movie, label) {
    const on = isIn(kind, movie);
    const id = movie && movie.id ? movie.id : '';
    return '<button type="button" class="movie-mark' + (on ? ' is-on' : '') +
      '" data-mark="' + kind + '" data-id="' + esc(id) +
      '" data-title="' + esc(movie && movie.title || '') +
      '" data-original="' + esc(movie && movie.originalTitle || '') +
      '" data-year="' + esc(movie && movie.year || '') +
      '" aria-pressed="' + on + '">' +
      (on ? '✓' : '＋') + ' ' + label + '</button>';
  }

  /* 电影笔记：每部片一条想法，身份判定与收藏清单同一套（sameFilm）。 */

  function filmNoteList() {
    if (!Array.isArray(state.filmNotes)) state.filmNotes = [];
    return state.filmNotes;
  }

  function findFilmNote(movie) {
    if (!movie || (!movie.id && !movie.title)) return null;
    return filmNoteList().filter(function (note) { return sameFilm(note, movie); })[0] || null;
  }

  function upsertFilmNote(movie, text) {
    const list = filmNoteList();
    const existing = findFilmNote(movie);
    const saved = normalizeFilmNote({
      id: movie.id,
      imdbId: movie.imdbId || (/^tt\d{3,}$/.test(movie.id) ? movie.id : ''),
      tmdbId: movie.tmdbId || (/^\d{1,9}$/.test(movie.id) ? movie.id : ''),
      title: movie.title || '',
      originalTitle: movie.originalTitle || '',
      year: movie.year || '',
      added: existing ? existing.added : dayStamp(),
      updated: nowStamp(),
      text: text
    });
    if (existing) list[list.indexOf(existing)] = saved;
    else list.push(saved);
    return saved;
  }

  // 详情页的「记录」入口：打开电影笔记页写下关于这部片的想法。
  function filmNoteButton(movie) {
    const has = !!findFilmNote(movie);
    return '<button type="button" class="movie-mark film-note-mark' + (has ? ' is-on' : '') +
      '" data-note-open="' + esc(movie && movie.id || '') +
      '" data-title="' + esc(movie && movie.title || '') +
      '" aria-haspopup="dialog">' + (has ? '✓' : '✎') + ' 记录</button>';
  }

  // 电影笔记页：详情页内部的全屏层（与「我的食谱」编辑器同一套弹层语义）。
  // 纯文本多行输入，保存进 state.filmNotes，随下一次落盘写进 MD 的「## 电影笔记」。
  function openFilmNotePage(ui, movie) {
    if (!movie || !movie.id) return;
    const detail = ui.detail;
    let page = detail.querySelector('.film-note-page');
    if (!page) {
      page = document.createElement('div');
      page.className = 'film-note-page';
      detail.appendChild(page);
    }
    const existing = findFilmNote(movie);
    const meta = metaLine([movie.year,
      movie.originalTitle && movie.originalTitle !== movie.title ? movie.originalTitle : '']);
    page.innerHTML =
      '<div class="detail-bar"><button type="button" class="detail-back" data-note-close>← 返回详情</button></div>' +
      '<div class="film-note-scroll"><div class="film-note-sheet">' +
      '<p class="eyebrow">电影笔记</p>' +
      '<h2 class="film-note-title">《' + esc(movie.title || movie.id) + '》</h2>' +
      (meta ? '<p class="film-note-meta">' + esc(meta) + '</p>' : '') +
      '<textarea id="film-note-text" aria-label="我对这部电影的想法" ' +
      'placeholder="写下你对这部电影的想法：观感、难忘的场景、台词、和谁一起看的…"></textarea>' +
      '<p class="film-note-hint">笔记保存在日历 MD 文件的「电影笔记」章节，随文件同步与导出；' +
      '同一部片在 TMDB / Cinemeta 两个片源之间自动认作同一条。</p>' +
      '<div class="film-note-foot">' +
      '<span class="film-note-stamp" role="status">' +
      (existing && existing.updated ? '上次更新 ' + esc(existing.updated) : '') + '</span>' +
      (existing ? '<button type="button" class="btn btn-danger" data-note-delete>删除笔记</button>' : '') +
      '<button type="button" class="btn btn-solid" data-note-save>保存笔记</button>' +
      '</div></div></div>';
    page.hidden = false;
    const area = page.querySelector('#film-note-text');
    area.value = existing ? existing.text : '';
    let initial = area.value;

    function refreshMark() {
      const button = ui.detailBody.querySelector('[data-note-open]');
      if (!button) return;
      const has = !!findFilmNote(movie);
      button.classList.toggle('is-on', has);
      button.textContent = (has ? '✓' : '✎') + ' 记录';
    }

    function closePage() {
      if (area.value !== initial && !window.confirm('放弃未保存的想法？')) return;
      page.hidden = true;
      page.innerHTML = '';
      const back = ui.overlay.querySelector('.detail-back');
      if (back) back.focus();
    }

    page.querySelector('[data-note-close]').addEventListener('click', closePage);
    page.querySelector('[data-note-save]').addEventListener('click', function () {
      const text = area.value.replace(/\r\n?/g, '\n').trim();
      if (!text) {
        setNotice('先写点什么再保存', true);
        area.focus();
        return;
      }
      upsertFilmNote(movie, text);
      markDirty();
      refreshMark();
      initial = area.value;
      closePage();
      setNotice('电影笔记已保存', false);
    });
    const del = page.querySelector('[data-note-delete]');
    if (del) del.addEventListener('click', function () {
      if (!window.confirm('删除《' + (movie.title || movie.id) + '》的笔记？内容会从 MD 移除。')) return;
      const list = filmNoteList();
      const hit = findFilmNote(movie);
      if (hit) list.splice(list.indexOf(hit), 1);
      markDirty();
      refreshMark();
      initial = area.value;
      closePage();
      setNotice('电影笔记已删除', false);
    });
    area.focus();
  }

  // Esc / 安卓返回：笔记页开着时先退笔记页（带未保存确认），再退详情。
  function closeFilmNoteIfOpen(detail) {
    const page = detail && detail.querySelector('.film-note-page');
    if (page && !page.hidden) {
      const back = page.querySelector('[data-note-close]');
      if (back) { back.click(); return true; }
    }
    return false;
  }

  // 旧版豆瓣片源存下来的海报（doubanio）现在会被对方站点按外链 403，
  // 豆瓣 id 新的两套片源也都用不了，需要按片名回查一次替换掉。
  const LEGACY_POSTER = /(^|\/\/)[^/]*douban(?:io)?\.com\//i;

  // 影片详情：日页面的「找电影」与月 / 年「看过」归档共用同一套排版与跳转。
  const DETAIL_SHELL =
    '<div class="movie-detail" id="movie-detail" hidden>' +
    '<div class="detail-bar"><button type="button" class="detail-back" data-detail-close>← 返回</button>' +
    '<a class="detail-source" href="https://www.themoviedb.org/" target="_blank" rel="noopener noreferrer" ' +
    'aria-label="在片源网站打开这个条目"></a></div>' +
    '<div class="detail-body" id="movie-detail-body"></div>' +
    '</div>';

  function metaLine(parts) {
    return parts.filter(Boolean).join(' · ');
  }

  // 详情改成用片源 JSON 直接渲染：不再内嵌第三方页面，点开就是本地排版，
  // 断网、被墙、对方改版都不会白屏。
  // 右上角条目跳转跟随当前条目所属片源：IMDb 条目给 IMDb 徽标，TMDB 条目给 TMDB 徽标。
  function renderDetailBadge(detailEl, id, title) {
    const link = detailEl.querySelector('.detail-source');
    if (!link) return;
    const isImdb = /^tt\d{3,}$/.test(String(id || ''));
    const name = title || id;
    link.href = MovieSource.pageUrl(id);
    link.setAttribute('aria-label', '在 ' + (isImdb ? 'IMDb' : 'TMDB') +
      ' 打开《' + name + '》的条目页');
    link.innerHTML = isImdb
      ? '<svg viewBox="0 0 24 24" aria-hidden="true">' +
        '<rect width="24" height="24" rx="6" fill="#f5c518"/>' +
        '<text x="12" y="16.2" text-anchor="middle" font-size="7.6" font-weight="700" ' +
        'fill="#111" font-family="PingFang SC,Microsoft YaHei,sans-serif">IMDb</text></svg>'
      : '<svg viewBox="0 0 24 24" aria-hidden="true">' +
        '<rect width="24" height="24" rx="6" fill="#01b4e4"/>' +
        '<text x="12" y="16.6" text-anchor="middle" font-size="9" fill="#fff" ' +
        'font-family="PingFang SC,Microsoft YaHei,sans-serif">TMDB</text></svg>';
  }

  // ui = { overlay, detail, detailBody, remember(movie) }：
  // remember 把读到的条目存进调用方自己的缓存，标记时能拿回完整字段。
  function openDetailFiche(ui, id, title) {
    if (!id) return;
    const detail = ui.detail;
    const detailBody = ui.detailBody;
    detail.hidden = false;
    // 重新打开详情时重置笔记层：不带上一次打开的笔记页。
    const notePage = detail.querySelector('.film-note-page');
    if (notePage) { notePage.hidden = true; notePage.innerHTML = ''; }
    detailBody.innerHTML = '<div class="detail-loading">' +
      '<span class="detail-spinner"></span><span>正在读取影片资料…</span></div>';
    const back = ui.overlay.querySelector('.detail-back');
    if (back) back.focus();
    renderDetailBadge(detail, id, title);
    MovieSource.detail(id).then(function (movie) {
      if (!movie || detail.hidden) return;
      renderDetailBadge(detail, movie.id, movie.title);
      if (ui.remember) ui.remember(movie);
      const runtime = movie.runtime ? Math.round(movie.runtime) + ' 分钟' : '';
      const score = movie.rating ? movie.rating.toFixed(1) : '';
      const votes = movie.votes ? movie.votes.toLocaleString('zh-CN') + ' 人评分' : '';
      const genres = movie.genres || [];
      const backdrop = movie.backdrop || movie.cover || '';
      const release = String(movie.releaseDate || '').slice(0, 10);
      const releaseLabel = /^\d{4}-\d{2}-\d{2}$/.test(release)
        ? (function () {
          const parts = release.split('-');
          return Number(parts[0]) + ' 年 ' + Number(parts[1]) + ' 月 ' + Number(parts[2]) + ' 日';
        })()
        : '';
      const money = function (value) {
        const amount = Number(value) || 0;
        if (amount >= 1e8) return '$' + (amount / 1e8).toFixed(2).replace(/\.?0+$/, '') + ' 亿';
        if (amount >= 1e4) return '$' + (amount / 1e4).toFixed(1).replace(/\.0$/, '') + ' 万';
        return amount ? '$' + amount.toLocaleString('en-US') : '';
      };
      // 评分环按 10 分制折算，弧长与 dashoffset 在 JS 里算好，避免 CSS calc 的兼容问题。
      const ringCirc = 2 * Math.PI * 20.5;
      const ringOffset = (ringCirc * (1 - Math.min(10, Math.max(0, movie.rating || 0)) / 10))
        .toFixed(2);
      const fact = function (label, valueHtml) {
        return valueHtml
          ? '<div class="fact-row"><dt>' + esc(label) + '</dt><dd>' + valueHtml + '</dd></div>'
          : '';
      };
      const facts =
        fact('上映日期', esc(releaseLabel || movie.year || '')) +
        fact('片长', esc(runtime)) +
        fact('语言', esc((movie.languages || []).join(' / '))) +
        fact('制片国家', esc(movie.region || '')) +
        fact('导演', esc((movie.directors || []).join(' / '))) +
        fact('编剧', esc((movie.crewWriters || []).join(' / '))) +
        fact('状态', esc(movie.status || '')) +
        fact('制作公司', esc((movie.companies || []).join(' / '))) +
        fact('预算', esc(money(movie.budget))) +
        fact('票房', esc(money(movie.revenue))) +
        fact('获奖', esc(movie.awards || ''));
      const people = (movie.castDetails && movie.castDetails.length
        ? movie.castDetails
        : (movie.cast || []).map(function (name) {
          return { name: name, character: '', profile: '' };
        })).filter(function (person) { return person && person.name; });
      const castCards = people.map(function (person) {
        return '<li class="cast-card">' +
          (person.profile
            ? '<img class="cast-avatar" src="' + esc(person.profile) + '" alt="" loading="lazy" decoding="async">'
            : '<span class="cast-avatar cast-avatar--plain" aria-hidden="true">' +
              esc(person.name.slice(0, 1)) + '</span>') +
          '<span class="cast-name">' + esc(person.name) + '</span>' +
          (person.character
            ? '<span class="cast-role">饰 ' + esc(person.character) + '</span>' : '') +
          '</li>';
      }).join('');
      detailBody.innerHTML =
        '<article class="movie-fiche">' +
        '<header class="fiche-hero' + (backdrop ? '' : ' is-plain') + '">' +
        (backdrop
          ? '<div class="fiche-shot-wrap" aria-hidden="true"><div class="fiche-shot-fill" style="background-image:url(' +
            esc(backdrop) + ')"></div><div class="fiche-shot" style="background-image:url(' +
            esc(backdrop) + ')"></div></div>'
          : '') +
        '<div class="fiche-veil" aria-hidden="true"></div>' +
        '<div class="fiche-hero-inner">' +
        '<div class="fiche-posterbox">' +
        (movie.cover
          ? '<img class="fiche-poster" src="' + esc(movie.cover) + '" alt="《' +
            esc(movie.title) + '》海报" decoding="async">'
          : '<div class="fiche-poster is-plain">' + esc(movie.title.slice(0, 4)) + '</div>') +
        '</div>' +
        '<div class="fiche-info">' +
        '<p class="fiche-kicker">' + (movie.provider === 'cinemeta' ? 'Cinemeta 片库' : 'TMDB 片库') +
        (movie.year ? ' · ' + esc(movie.year) : '') + '</p>' +
        '<h2 class="fiche-title">' + esc(movie.title) + '</h2>' +
        (movie.originalTitle && movie.originalTitle !== movie.title
          ? '<p class="fiche-original">' + esc(movie.originalTitle) + '</p>' : '') +
        '<p class="fiche-meta">' +
        esc(metaLine([movie.year, releaseLabel, runtime, movie.region])) + '</p>' +
        (genres.length
          ? '<div class="fiche-tags">' + genres.map(function (name) {
            return '<span class="fiche-tag">' + esc(name) + '</span>';
          }).join('') + '</div>'
          : '') +
        '<div class="fiche-foot">' +
        (score
          ? '<div class="fiche-score">' +
            '<span class="score-ring" role="img" aria-label="评分 ' + esc(score) + ' 分，满分 10 分">' +
            '<svg viewBox="0 0 48 48" aria-hidden="true">' +
            '<circle class="ring-track" cx="24" cy="24" r="20.5"/>' +
            '<circle class="ring-fill" cx="24" cy="24" r="20.5" stroke-dasharray="' +
            ringCirc.toFixed(2) + '" stroke-dashoffset="' + ringOffset + '"/>' +
            '</svg><b>' + esc(score) + '<small>/10</small></b></span>' +
            '<span class="fiche-score-copy"><em>用户评分</em>' +
            (votes ? '<small>' + esc(votes) + '</small>' : '') +
            '</span>' +
            '</div>'
          : '') +
        '<div class="movie-marks fiche-marks">' + markButton('wish', movie, '想看') +
        markButton('watched', movie, '看过') + filmNoteButton(movie) + '</div>' +
        '</div></div></div></header>' +
        '<div class="fiche-body">' +
        '<div class="fiche-main">' +
        (movie.tagline
          ? '<p class="fiche-tagline">“' + esc(movie.tagline) + '”</p>' : '') +
        '<section class="fiche-section">' +
        '<h3 class="fiche-label">剧情简介</h3>' +
        '<p class="fiche-overview">' +
        esc(movie.overview || '这部片暂时没有简介。') + '</p></section>' +
        (castCards
          ? '<section class="fiche-section">' +
            '<h3 class="fiche-label">主要演职员</h3>' +
            '<ul class="cast-strip">' + castCards + '</ul></section>'
          : '') +
        '</div>' +
        '<aside class="fiche-side">' +
        (facts
          ? '<section class="fact-card"><h3 class="fact-title">影片资料</h3>' +
            '<dl class="fact-list">' + facts + '</dl></section>'
          : '') +
        '<div class="fiche-links">' +
        '<a class="btn btn-primary fiche-link" href="' +
        esc(movie.external || MovieSource.pageUrl(movie.id)) +
        '" target="_blank" rel="noopener noreferrer">' +
        (movie.provider === 'cinemeta' ? '在 IMDb 查看条目 ↗' : '在 TMDB 查看条目 ↗') + '</a>' +
        (movie.homepage
          ? '<a class="btn fiche-link" href="' + esc(movie.homepage) +
            '" target="_blank" rel="noopener noreferrer">官方网站 ↗</a>' : '') +
        '</div></aside></div></article>';
    }).catch(function (error) {
      if (detail.hidden) return;
      detailBody.innerHTML = '<div class="detail-loading"><span>' +
        esc(error && error.message ? error.message : '影片资料读取失败') +
        '</span></div>';
    });
  }

  const yearPlanOf = function (year) {
    const node = yearNode(year);
    return node ? node.plan : '';
  };

  const monthPlanOf = function (year, month) {
    const node = monthNode(year, month);
    return node ? node.plan : '';
  };

  function hasDayContent(node) {
    if (!node) return false;
    if (['mood', 'weather', 'journal', 'highlights', 'next'].some(function (field) {
      return !!(node[field] || '').trim();
    })) return true;
    return Array.isArray(node.expenses) && node.expenses.some(function (item) {
      return item && (item.name || item.price);
    });
  }

  function amountToCents(value) {
    const text = String(value == null ? '' : value).replace(/,/g, '').trim();
    const match = text.match(/(-?)(\d+)(?:\.(\d+))?/);
    if (!match) return 0;
    // 按十进制字符串进位到分：Number(x)*100 对 1.005/0.615 这类半值有浮点偏差。
    const frac = (match[3] || '').padEnd(3, '0');
    let cents = Number(match[2]) * 100 + Number(frac.slice(0, 2));
    if (Number(frac[2]) >= 5) cents += 1;
    return Number.isFinite(cents) ? (match[1] === '-' ? -cents : cents) : 0;
  }

  function centsToYuan(cents) {
    return (Math.max(0, Math.round(cents || 0)) / 100).toFixed(2);
  }

  function formatCents(cents) {
    const value = Math.round(cents || 0);
    return (value < 0 ? '-¥' : '¥') + (Math.abs(value) / 100).toFixed(2);
  }

  // 支出分类：内置 7 类 + 用户自定义 − 用户删除（state.expenseCats / expenseCatsRemoved，
  // 随 MD 头部「记账分类」「记账分类删除」行同步）。日/月/年三处共用同一份列表，
  // 任一页面增删分类，其余页面即时同步。
  const EXPENSE_CATS = ['早饭', '午饭', '晚饭', '买菜', '零食', '水果', '生活用品'];
  // 旧版固定分类：读旧文件时自动注册为自定义分类，历史统计不丢；「其他」并入未分类。
  const LEGACY_EXPENSE_CATS = ['衣服', '话费', '牛奶', '其他'];

  // 自定义分类名：1–12 个中英文或数字（不含分隔符，MD 行与尾段正则安全）；
  // 「其他」是未分类归集桶、「未分类」是空选项文案，均为保留名。
  function validExpenseCatName(name) {
    return typeof name === 'string' && /^[A-Za-z0-9\u4e00-\u9fa5]{1,12}$/.test(name) &&
      name !== '其他' && name !== '未分类';
  }

  function registerExpenseCat(name) {
    if (!validExpenseCatName(name)) return false;
    // 重新添加已删除的内置分类：从删除清单移除即恢复。
    const removedAt = state.expenseCatsRemoved.indexOf(name);
    if (removedAt >= 0) state.expenseCatsRemoved.splice(removedAt, 1);
    if (EXPENSE_CATS.indexOf(name) < 0 && state.expenseCats.indexOf(name) < 0) {
      state.expenseCats.push(name);
    }
    return true;
  }

  function isExpenseCat(cat) {
    if (state.expenseCatsRemoved.indexOf(cat) >= 0) return false;
    return EXPENSE_CATS.indexOf(cat) >= 0 || state.expenseCats.indexOf(cat) >= 0;
  }

  function allExpenseCats() {
    return EXPENSE_CATS.concat(state.expenseCats).filter(function (cat) {
      return state.expenseCatsRemoved.indexOf(cat) < 0;
    });
  }

  // 删除分类（内置与自定义均可）：从列表移除并记入删除清单（随 MD 同步，防止旧文件复活）。
  // 存量记账行的 cat 原样保留，统计时归「其他」；重新添加同名分类后归属自动恢复。
  function removeExpenseCat(cat) {
    const customAt = state.expenseCats.indexOf(cat);
    if (customAt >= 0) state.expenseCats.splice(customAt, 1);
    if (state.expenseCatsRemoved.indexOf(cat) < 0) state.expenseCatsRemoved.push(cat);
  }

  // 统计类型 = 可选分类 + 「其他」（未分类归集，不作为下拉选项）。
  function statsCats() {
    return allExpenseCats().concat('其他');
  }

  // 三处（运行时 / 导入 / 弹窗关闭）共用的规范化；cat 只认已注册分类。
  function normalizeExpenseItem(item) {
    return {
      name: item && typeof item.name === 'string' ? item.name : '',
      price: item && Number.isFinite(item.price) ? Math.max(0, Math.round(item.price)) : 0,
      // 'in' 表示进账（退款、报销等），其余一律按支出处理（兼容旧文件）。
      type: item && item.type === 'in' ? 'in' : 'out',
      // cat 原样保留（含已删除分类）：显示/统计按 isExpenseCat 过滤，
      // 落盘只写已注册名；重新添加同名分类后历史归属自动恢复。
      cat: item && item.cat !== '其他' && validExpenseCatName(item.cat) ? item.cat : ''
    };
  }

  // 日节点读取与导入共用的收尾：规范化 + 去空行。
  function normalizeExpenseList(list) {
    return (Array.isArray(list) ? list : []).map(normalizeExpenseItem).filter(function (item) {
      return !!(item.name || item.price);
    });
  }

  // 分类推断（下拉显示与统计共用）：显式分类优先，其次物品名恰为分类名；
  // 不做关键词猜测，不改写存量数据。
  function inferExpenseCat(item) {
    if (item && isExpenseCat(item.cat)) return item.cat;
    const name = item ? String(item.name || '').trim() : '';
    return isExpenseCat(name) ? name : '';
  }

  // 实时类别识别（记账弹窗输入物品名即自动填分类，✦ 标记，点分类可手动改）：
  // 优先级 = 历史同名（用户教过）> 内置关键词 > 历史包含匹配（投票）。
  // 只推断不改写存量数据；手动选择（catAuto===false）永不被自动覆盖。
  const EXPENSE_CAT_KEYWORDS = [
    ['早饭', ['早餐', '早饭', '早点', '包子', '豆浆', '油条', '煎饼', '灌饼', '手抓饼', '茶叶蛋', '粥', '馄饨', '烧麦', '肠粉']],
    ['午饭', ['午饭', '午餐', '中饭', '外卖', '便当', '盖饭', '盖浇饭', '快餐', '食堂', '工作餐', '盒饭']],
    ['晚饭', ['晚饭', '晚餐', '夜宵', '烧烤', '火锅', '聚餐', '下馆子', '大排档', '撸串']],
    ['零食', ['零食', '薯片', '饼干', '巧克力', '糖果', '奶茶', '咖啡', '可乐', '饮料', '冰淇淋', '雪糕', '蛋糕', '甜点', '甜品', '面包', '瓜子', '坚果', '辣条', '酸奶']],
    ['牛奶', ['牛奶', '纯牛奶']],
    ['水果', ['水果', '苹果', '香蕉', '橙子', '橘子', '桔子', '西瓜', '葡萄', '草莓', '蓝莓', '芒果', '榴莲', '车厘子', '樱桃', '桃子', '油桃', '水蜜桃', '梨', '柚子', '哈密瓜', '菠萝', '凤梨', '猕猴桃', '火龙果', '荔枝', '龙眼', '山竹', '石榴', '椰子', '柠檬', '果切']],
    ['买菜', ['买菜', '蔬菜', '青菜', '白菜', '菠菜', '生菜', '土豆', '番茄', '西红柿', '黄瓜', '鸡蛋', '猪肉', '牛肉', '羊肉', '鸡肉', '排骨', '五花', '里脊', '鱼', '虾', '蟹', '豆腐', '菜场', '菜市场', '生鲜', '大米', '粮油', '食用油']],
    ['话费', ['话费', '电话费', '流量包', '宽带费']],
    ['衣服', ['衣服', '裤子', '鞋子', '袜子', '外套', 't恤', '毛衣', '羽绒服', '裙子', '内衣']],
    ['生活用品', ['纸巾', '卷纸', '抽纸', '卫生纸', '洗衣液', '洗衣粉', '洗发水', '沐浴露', '牙膏', '牙刷', '香皂', '肥皂', '毛巾', '拖鞋', '垃圾袋', '电池', '灯泡', '洗洁精', '洗手液', '消毒液', '拖把', '扫把', '衣架', '保鲜膜', '卫生巾', '剃须刀', '梳子', '指甲刀', '雨伞', '插座', '数据线', '充电器']]
  ];

  // 历史学习：扫全部显式分类的支出行（排除正在编辑的本行与进账行）。
  // 同名精确直接采纳；双向包含（双方 ≥2 字）按分类投票取最多。
  function learnExpenseCat(item, key) {
    let exact = '';
    const votes = {};
    Object.keys(state.years).forEach(function (y) {
      const yNode = state.years[y];
      if (!yNode || !yNode.months) return;
      Object.keys(yNode.months).forEach(function (m) {
        const mNode = yNode.months[m];
        if (!mNode || !mNode.days) return;
        Object.keys(mNode.days).forEach(function (d) {
          const dNode = mNode.days[d];
          (dNode && Array.isArray(dNode.expenses) ? dNode.expenses : []).forEach(function (it) {
            if (!it || it === item || it.type === 'in' || !isExpenseCat(it.cat)) return;
            const n = String(it.name || '').trim().toLowerCase();
            if (n.length < 2) return;
            if (n === key) exact = it.cat;
            else if (n.indexOf(key) >= 0 || key.indexOf(n) >= 0) {
              votes[it.cat] = (votes[it.cat] || 0) + 1;
            }
          });
        });
      });
    });
    if (exact) return { exact: exact, fuzzy: '' };
    let fuzzy = '', bestN = 0;
    Object.keys(votes).forEach(function (cat) {
      if (votes[cat] > bestN) { fuzzy = cat; bestN = votes[cat]; }
    });
    return { exact: '', fuzzy: fuzzy };
  }

  function autoExpenseCat(item) {
    const raw = String(item && item.name || '').trim();
    if (raw.length < 2) return '';
    const key = raw.toLowerCase();
    const learned = learnExpenseCat(item, key);
    // 历史同名优先：用户教过「苹果手机→数码」就不被关键词「苹果→水果」盖掉。
    if (learned.exact) return learned.exact;
    for (let i = 0; i < EXPENSE_CAT_KEYWORDS.length; i++) {
      const cat = EXPENSE_CAT_KEYWORDS[i][0];
      if (!isExpenseCat(cat)) continue; // 已删除 / 未注册（旧版）分类不参与
      const words = EXPENSE_CAT_KEYWORDS[i][1];
      for (let j = 0; j < words.length; j++) {
        if (key.indexOf(words[j]) >= 0) return cat;
      }
    }
    return learned.fuzzy;
  }

  // 统计口径：未分类归「其他」。
  function expenseCatOf(item) {
    return inferExpenseCat(item) || '其他';
  }

  function parseExpenseLines(value) {
    const items = [];
    // 尾段认内置 + 旧版分类 + 自定义；旧分类读到时注册为自定义，统计不丢。
    // 被删分类的尾段仍剥离（cat 保留但不复活注册），物品名不被尾段污染。
    const tailRe = new RegExp('(?:^|\\s*[·:：]\\s*)分类=(' +
      EXPENSE_CATS.concat(LEGACY_EXPENSE_CATS, state.expenseCats, state.expenseCatsRemoved)
        .join('|') + ')\\s*$');
    String(value || '').split('\n').forEach(function (line) {
      // 行首 + 表示进账（退款、报销等），无符号或 - 均为支出。
      // 小数位不设限：手写 3 位以上小数按分四舍五入，不再整行静默丢弃。
      const match = /^\s*-\s*([+-]?)(\d+(?:\.\d+)?)\s*元(?:\s*[·:：]\s*(.*))?\s*$/.exec(line);
      if (!match) return;
      let name = (match[3] || '').trim();
      let cat = '';
      const tail = tailRe.exec(name);
      if (tail) {
        cat = tail[1];
        name = name.slice(0, tail.index).trim();
        if (cat === '其他') cat = ''; // 「其他”即未分类归集桶，不落显式分类
        else if (EXPENSE_CATS.indexOf(cat) < 0 &&
          state.expenseCatsRemoved.indexOf(cat) < 0) registerExpenseCat(cat);
      }
      const price = Math.max(0, amountToCents(match[2]));
      const type = match[1] === '+' ? 'in' : 'out';
      if (name || price) items.push({ name: name, price: price, type: type, cat: cat });
    });
    return items;
  }

  // 月度分类合计（毛支出，进账不冲抵）；年口径由 12 个月累加。
  function catTotalsOfMonth(mNode) {
    const totals = {};
    statsCats().forEach(function (cat) { totals[cat] = 0; });
    if (!mNode || !mNode.days) return totals;
    Object.keys(mNode.days).forEach(function (key) {
      const dNode = mNode.days[key];
      (dNode && Array.isArray(dNode.expenses) ? dNode.expenses : []).forEach(function (item) {
        if (!item || item.type === 'in' || !Number.isFinite(item.price)) return;
        totals[expenseCatOf(item)] += item.price;
      });
    });
    return totals;
  }

  // 电影行解析见 film-record.js（与 node 测试共用）。

  // 旧版「今日电影 / 今日片单」章节迁移到「看过的电影」。
  function migrateDayMovies(list, date) {
    (list || []).forEach(function (item) {
      if (!item || !item.title) return;
      if (!item.added) item.added = date;
      // 直接收集进「看过」，解析收尾的统一去重负责合并与看过优先：
      // 逐条 addToCollection 的全清单扫描在旧版大文件上是 O(n²) 阻塞。
      collectionList('watched').push(item);
    });
  }

  // 单日进账（退款、报销等）合计。
  function dayInCents(node) {
    if (!node || !Array.isArray(node.expenses)) return 0;
    return node.expenses.reduce(function (sum, item) {
      return sum + (item && item.type === 'in' && Number.isFinite(item.price) ? item.price : 0);
    }, 0);
  }

  // 单日净支出：支出 - 进账，可能为负（当天进账多于支出）。
  function dayExpenseCents(node) {
    if (!node || !Array.isArray(node.expenses)) return 0;
    return node.expenses.reduce(function (sum, item) {
      if (!item || !Number.isFinite(item.price)) return sum;
      return sum + (item.type === 'in' ? -item.price : item.price);
    }, 0);
  }

  function hasExpenseItems(node) {
    return !!(node && Array.isArray(node.expenses) && node.expenses.some(function (item) {
      return item && (item.name || item.price);
    }));
  }

  function monthExpenseCents(node) {
    if (!node || !node.days) return 0;
    return Object.keys(node.days).reduce(function (sum, key) {
      return sum + dayExpenseCents(node.days[key]);
    }, 0);
  }

  function monthIncomeCents(node) {
    return node && Number.isFinite(node.income) ? node.income : 0;
  }

  function countDays(node) {
    if (!node || !node.days) return 0;
    return Object.keys(node.days).filter(function (key) {
      return hasDayContent(node.days[key]);
    }).length;
  }

  function monthHasContent(node) {
    if (!node) return false;
    if ((node.plan || '').trim()) return true;
    if (monthIncomeCents(node) > 0) return true;
    if (!node.days) return false;
    return Object.keys(node.days).some(function (key) {
      return hasDayContent(node.days[key]);
    });
  }

  function yearHasContent(node) {
    if (!node) return false;
    if ((node.plan || '').trim()) return true;
    if (!node.months) return false;
    return Object.keys(node.months).some(function (key) {
      return monthHasContent(node.months[key]);
    });
  }

  function recordedDaysInYear(year) {
    const node = yearNode(year);
    if (!node) return 0;
    let total = 0;
    for (let m = 1; m <= 12; m += 1) {
      total += countDays(node.months[String(m)]);
    }
    return total;
  }

  /* ---------------- 文件连接与自动同步 ---------------- */

  let dirty = false;
  let fileName = '';
  let fileHandle = null;
  let pendingHandle = null;
  // 最近一次从文件载入内容的摘要：页面内容仍等于它且记录数少于云端基线时，
  // 视为疑似旧文件回退，推送/拉取都交给冲突确认，绝不当作「本地新改动」直推。
  let fileLoadedDigest = '';
  let noticeText = '';
  let noticeIsError = false;
  let syncState = 'idle'; // idle | saving | error
  let syncError = '';
  let syncTimer = 0;
  let syncInFlight = false;
  let syncQueued = false;
  let editRevision = 0;

  const CLOUD_PUSH_IDLE = 8000;
  const CLOUD_PUSH_MAX = 45000;

  // 云端同步与本地文件同步是两条独立失败域：断网时本地照常写盘。
  const CLOUD = {
    cfg: null,
    sha: null,
    knownDigest: '',
    status: 'off', // off | idle | pulling | pushing | offline | conflict | auth | error
    lastSync: 0,
    lastError: '',
    timer: 0,
    maxTimer: 0,
    inflight: false,
    pushRunning: false,
    queued: false,
    queuedForce: false,
    queuedManual: false,
    retryDelay: 0,
    offlineNoticeAt: 0,
    conflictSeenSha: null,
    conflictSha: null,
    lastPullAt: 0,
    knownUnits: 0,
    autoPush: true,
    autoPull: true
  };

  const supportsFsa = typeof window.showOpenFilePicker === 'function' &&
    typeof window.showSaveFilePicker === 'function';

  /* 桌面 / 安卓壳内，fileHandle 是 {bridge: true, name} 的伪句柄，
   * 读写全部转发给原生桥（LifeBridgeClient），其余状态机与浏览器一致。 */
  function bridgeFile() {
    return fileHandle && fileHandle.bridge ? fileHandle : null;
  }

  function bridgeReady() {
    return !!(window.LifeBridgeClient && LifeBridgeClient.platform());
  }

  async function bridgeCallChecked(fn) {
    try {
      return await fn();
    } catch (err) {
      return { ok: false, error: describeFileError(err) };
    }
  }

  function countData() {
    let years = 0;
    let days = 0;
    let entries = 0;
    Object.keys(state.years).forEach(function (key) {
      const node = state.years[key];
      if (!node || typeof node !== 'object') return;
      if ((node.plan || '').trim()) entries += 1;
      if (yearHasContent(node)) years += 1;
      const months = node.months && typeof node.months === 'object' ? node.months : {};
      Object.keys(months).forEach(function (monthKey) {
        const month = months[monthKey];
        if (!month || typeof month !== 'object') return;
        if ((month.plan || '').trim()) entries += 1;
        if (monthIncomeCents(month) > 0) entries += 1;
        const daysMap = month.days && typeof month.days === 'object' ? month.days : {};
        Object.keys(daysMap).forEach(function (dayKey) {
          if (hasDayContent(daysMap[dayKey])) {
            days += 1;
            entries += 1;
          }
        });
      });
    });
    return { years: years, days: days, entries: entries };
  }

  function describeFileError(err) {
    if (!err) return '未知错误';
    if (err.name === 'NotAllowedError') return '文件权限已失效，请重新选择保存位置';
    if (err.name === 'NotFoundError') return '文件已被移动或删除';
    if (err.name === 'QuotaExceededError') return '存储空间不足';
    return err.message || '写入失败，请重试';
  }

  function openHandleDb() {
    return new Promise(function (resolve, reject) {
      if (!('indexedDB' in window)) {
        reject(new Error('IndexedDB unavailable'));
        return;
      }
      const request = indexedDB.open('life-calendar', 2);
      request.onupgradeneeded = function () {
        if (!request.result.objectStoreNames.contains('handles')) {
          request.result.createObjectStore('handles');
        }
        if (!request.result.objectStoreNames.contains('fonts')) {
          request.result.createObjectStore('fonts');
        }
      };
      request.onsuccess = function () { resolve(request.result); };
      request.onerror = function () { reject(request.error); };
    });
  }

  // 只保存文件句柄，不保存日历内容；用于下次打开页面时恢复连接。
  async function storeHandle(handle) {
    try {
      const db = await openHandleDb();
      await new Promise(function (resolve, reject) {
        const tx = db.transaction('handles', 'readwrite');
        tx.objectStore('handles').put(handle, 'calendar');
        tx.oncomplete = function () { resolve(); };
        tx.onerror = function () { reject(tx.error); };
        tx.onabort = function () { reject(tx.error); };
      });
      db.close();
    } catch (err) {
      /* 句柄保存失败不影响当前会话的自动同步 */
    }
  }

  async function loadStoredHandle() {
    try {
      const db = await openHandleDb();
      const handle = await new Promise(function (resolve, reject) {
        const tx = db.transaction('handles', 'readonly');
        const request = tx.objectStore('handles').get('calendar');
        request.onsuccess = function () { resolve(request.result || null); };
        request.onerror = function () { reject(request.error); };
      });
      db.close();
      return handle;
    } catch (err) {
      return null;
    }
  }

  async function clearStoredHandle() {
    try {
      const db = await openHandleDb();
      await new Promise(function (resolve, reject) {
        const tx = db.transaction('handles', 'readwrite');
        tx.objectStore('handles').delete('calendar');
        tx.oncomplete = function () { resolve(); };
        tx.onerror = function () { reject(tx.error); };
        tx.onabort = function () { reject(tx.error); };
      });
      db.close();
    } catch (err) {
      /* 忽略 */
    }
  }

  // 自定义字体二进制存取：键为字体 id，值为 ArrayBuffer；只存本机。
  async function putFontData(id, buffer) {
    const db = await openHandleDb();
    await new Promise(function (resolve, reject) {
      const tx = db.transaction('fonts', 'readwrite');
      tx.objectStore('fonts').put(buffer, id);
      tx.oncomplete = function () { resolve(); };
      tx.onerror = function () { reject(tx.error); };
      tx.onabort = function () { reject(tx.error); };
    });
    db.close();
  }

  async function getFontData(id) {
    try {
      const db = await openHandleDb();
      const buffer = await new Promise(function (resolve, reject) {
        const tx = db.transaction('fonts', 'readonly');
        const request = tx.objectStore('fonts').get(id);
        request.onsuccess = function () { resolve(request.result || null); };
        request.onerror = function () { reject(request.error); };
      });
      db.close();
      return buffer;
    } catch (err) {
      return null;
    }
  }

  async function deleteFontData(id) {
    const db = await openHandleDb();
    await new Promise(function (resolve, reject) {
      const tx = db.transaction('fonts', 'readwrite');
      tx.objectStore('fonts').delete(id);
      tx.oncomplete = function () { resolve(); };
      tx.onerror = function () { reject(tx.error); };
      tx.onabort = function () { reject(tx.error); };
    });
    db.close();
  }

  async function writeHandle(handle, text) {
    if (handle.bridge) {
      const res = await LifeBridgeClient.writeFile(text);
      if (!res.ok) throw new Error(res.error || '写入失败');
      return;
    }
    const writable = await handle.createWritable();
    try {
      await writable.write(text);
      await writable.close();
    } catch (err) {
      try { await writable.abort(); } catch (ignored) { /* 忽略 */ }
      throw err;
    }
  }

  let fileBaseText = '';
  function refreshStatus() {
    const hasError = noticeIsError || (!noticeText && syncState === 'error');
    fileStatus.classList.toggle('is-error', hasError);
    fileStatus.classList.toggle('is-dirty', !hasError && dirty);

    if (!supportsFsa && !bridgeReady()) {
      fileBaseText = '当前浏览器不支持自动同步 · 请用「导出副本」保存';
    } else if (fileHandle) {
      if (syncState === 'saving') {
        fileBaseText = '正在同步到 ' + fileName + '…';
      } else if (syncState === 'error') {
        fileBaseText = '同步失败：' + syncError;
      } else {
        fileBaseText = fileName + (dirty ? ' · 待同步' : ' · 已同步');
      }
    } else if (pendingHandle) {
      fileBaseText = '上次的 ' + pendingHandle.name + ' 待恢复 · 点击「恢复同步」';
    } else {
      fileBaseText = dirty
        ? '未连接文件 · 修改尚未保存，请选择保存位置'
        : '未连接文件 · 选择保存位置后自动同步';
    }
    // 提示条显示瞬时通知；设置栏目始终显示文件本身的状态。
    fileStatus.textContent = noticeText || fileBaseText;
    refreshCloudStatus();
    updateStatusToast();
  }

  // 状态平时收进「设置」对应栏目；只有通知或异常时浮出提示条，普通通知几秒后自动收起。
  let noticeTimer = 0;
  function updateStatusToast() {
    // 离线是常态不是异常：不常驻提示条（首次转离线时一次性通知），
    // 状态留在「设置 · 云端同步」，网络恢复后自动补同步。
    const cloudAlert = !!CLOUD.cfg && (
      (CLOUD.status === 'conflict' && CLOUD.conflictSeenSha !== CLOUD.conflictSha) ||
      CLOUD.status === 'auth' ||
      // 可重试的临时失败（5xx/未知错误）不当异常横幅：静默退避，状态收进设置。
      (CLOUD.status === 'error' && !CLOUD.retryDelay));
    const fileAlert = !!noticeText || syncState === 'error' ||
      (!fileHandle && !bridgeFile() && dirty);
    fileStatus.hidden = !fileAlert;
    cloudStatus.hidden = !cloudAlert;
    statusToast.hidden = !(fileAlert || cloudAlert);
    syncToastClear();
    clearTimeout(noticeTimer);
    if (noticeText && !noticeIsError && syncState !== 'error' && !cloudAlert) {
      noticeTimer = setTimeout(function () {
        noticeText = '';
        refreshStatus();
      }, 4000);
    }
  }

  // 提示条可见时量取其实际底边（rect 已含 safe-area 与折行高度）供花笺顶部让位；
  // 隐藏时置 0。ResizeObserver 跟随折行/高度变化，animationend 校正入场位移。
  function syncToastClear() {
    const clear = statusToast.hidden ? 0
      : Math.ceil(statusToast.getBoundingClientRect().bottom) + 8;
    document.documentElement.style.setProperty('--toast-clear', clear + 'px');
  }
  if (typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(syncToastClear).observe(statusToast);
  }
  statusToast.addEventListener('animationend', syncToastClear);
  window.addEventListener('resize', syncToastClear);

  function setNotice(message, isError) {
    noticeText = message;
    noticeIsError = !!isError;
    refreshStatus();
  }

  // md-quick.js 普通输入框的提示走应用状态栏（与其余通知一致）。
  window.LifeQuickNotice = setNotice;

  // 语言学习模块：进度读写走 state.lang，变更即触发与其他记录一致的落盘/云同步。
  if (window.LangStudy) {
    window.LangStudy.init({
      getData: function () { return state.lang; },
      onChange: markDirty
    });
  }

  // 花笺模块：便签读写走 state.notepaper；渲染 / 图片入库 / 提示复用宿主链路。
  if (window.LifeNotepaper && window.NotepaperRecord) {
    window.LifeNotepaper.init({
      getData: function () { return state.notepaper; },
      onChange: markDirty,
      hooks: {
        renderMd: renderMarkdown,
        decorate: decorateMarkdown,
        ingestImage: ingestImageBlob,
        notice: setNotice,
        // 花笺编辑器与日记 / 记录框共用同一套 Vditor IR 即时渲染链路。
        bindEditor: bindVditorField,
        releaseEditor: releaseVditorEditor,
        flushEditors: flushVditorEditors
      }
    });
  }

  // Fushi 沉浸学习模块：媒体 / 卡片 / 划线走 state.fushi；书架与读书模块共享 state.books。
  // 模块脚本按需注入（首次点入口或打开设置栏目才加载），这里只准备初始化钩子。
  function fushiInitOptions() {
    return {
      getData: function () { return state.fushi; },
      getBooks: bookList,
      addBook: function (item) { addBookItem(item); refreshBookEntry(); },
      onChange: markDirty,
      notice: setNotice,
      hash: sha256Hex,
      onClose: function () { refreshBookEntry(); },
      openSettings: function () {
        // Fushi 模块内「设置」导航 → 全站设置页 Fushi 栏目（全站只有三个设置入口）。
        openSettings();
        const btn = document.querySelector('.settings-modal [data-tab="fushi"]');
        if (btn) btn.click();
      }
    };
  }

  function updateReconnectButton() {
    const btn = document.getElementById('settings-reconnect');
    if (btn) btn.hidden = !pendingHandle;
  }

  function markDirty() {
    dirty = true;
    editRevision += 1;
    noticeText = '';
    noticeIsError = false;
    if (syncState === 'error') {
      syncState = 'idle';
      syncError = '';
    }
    if (fileHandle) {
      scheduleSync();
    } else {
      refreshStatus();
    }
    scheduleCloudPush();
  }

  function scheduleSync() {
    if (!fileHandle) {
      refreshStatus();
      return;
    }
    clearTimeout(syncTimer);
    syncTimer = setTimeout(function () { syncToFile(); }, 450);
    refreshStatus();
  }

  async function syncToFile() {
    if (!fileHandle) return;
    if (flushVditorEditors()) {
      dirty = true;
      editRevision += 1;
    }
    if (syncInFlight) {
      syncQueued = true;
      return;
    }
    clearTimeout(syncTimer);
    // 数据安全闸（本地文件半边）：页面没有任何记录时绝不覆写磁盘上已有完整记录的文件。
    // 云端推送已有同样的闸（pushCloud），但空页面 → 本地文件的自动同步是 2026-12-07
    // 16:06 本地 md 被清空的通道：先回读文件，有完整记录就恢复页面而不是写空。
    if (!hasLocalContent()) {
      let diskText = '';
      let readOk = true;
      try {
        if (fileHandle.bridge) {
          const res = await LifeBridgeClient.restoreSavedFile();
          if (res.ok && typeof res.text === 'string') diskText = res.text;
          else if (!res.ok && !res.none) readOk = false;
        } else {
          const diskFile = await fileHandle.getFile();
          if (diskFile.size > MD_MAX_BYTES) readOk = false;
          else if (diskFile.size > 0) diskText = await diskFile.text();
        }
      } catch (err) { readOk = false; }
      if (!readOk) {
        // 回读失败/文件超限：磁盘内容未确认，绝不在空页面下写入——
        // 此前 catch 置空后继续执行，正是空文件覆写事故的同一通道。
        syncState = 'error';
        syncError = '无法回读文件确认内容，已暂停自动保存';
        refreshStatus();
        return;
      }
      if (cloudTextHasContent(diskText)) {
        applyParsedContent(await parseMarkdownAsync(diskText));
        fileLoadedDigest = LifeGithubSync.digest(await buildMarkdownAsync());
        currentKey = '';
        dirty = false;
        syncQueued = false;
        syncState = 'idle';
        syncError = '';
        render();
        refreshMovieEntry();
        refreshMusicEntry();
        refreshRecipeEntry();
        refreshBookEntry();
        setNotice('页面为空 · 已从文件恢复完整记录，未写入空内容', false);
        return;
      }
    }
    syncInFlight = true;
    syncQueued = false;
    const revision = editRevision;
    syncState = 'saving';
    syncError = '';
    refreshStatus();

    try {
      const text = await buildMarkdownAsync();
      await writeHandle(fileHandle, text);
      if (editRevision === revision) {
        dirty = false;
      } else {
        syncQueued = true;
      }
      syncState = 'idle';
    } catch (err) {
      syncState = 'error';
      syncError = describeFileError(err);
    } finally {
      syncInFlight = false;
      refreshStatus();
      if (syncQueued) {
        syncQueued = false;
        if (syncState !== 'error') syncToFile();
        else {
          // 写盘失败时排队中的编辑不能静默丢弃：退避重试，直到成功或用户再编辑。
          clearTimeout(syncTimer);
          syncTimer = setTimeout(function () { syncToFile(); }, 3000);
        }
      }
    }
  }

  // 旧版「兜底快照」已按用户要求移除：主存储链路是 md 文件 + GitHub 同步。
  // 启动时清掉历史遗留的本机快照库，浏览器本地不再留任何正文副本。
  try { if ('indexedDB' in window) indexedDB.deleteDatabase('life-calendar-backup'); } catch (err) { /* 忽略 */ }

  /* ---------------- 云端同步（GitHub 私有仓库 · PAT） ---------------- */

  function hasLocalContent() {
    return localRecordUnits() > 0;
  }

  // 记录单元计数（与 hasLocalContent 同源）：空文件推送闸用它判断
  // 「这次推送会不会删掉已有记录」；纯新增不会触发闸。
  // 花笺 / Fushi / 书架同样算记录：只剩这些模块时页面绝不是「空」。
  function localRecordUnits() {
    const stats = countData();
    const counts = libraryCounts();
    const music = musicCounts();
    const meals = mealCounts();
    const np = state.notepaper || {};
    const fu = state.fushi || {};
    const fushiUnits = Object.keys(fu.cards || {}).length +
      ['dicts', 'videos', 'audio', 'manga', 'music', 'games', 'history', 'favs', 'marks']
        .reduce(function (sum, key) { return sum + (fu[key] || []).length; }, 0);
    const bookUnits = (state.books ? state.books.length : 0) +
      ((state.bookLibrary || {}).wish || []).length +
      ((state.bookLibrary || {}).read || []).length;
    return stats.entries + counts.wish + counts.watched + music.wish + music.listened +
      meals.wish + meals.cooked + myRecipeList().length + filmNoteList().length + localMusicList().length +
      (state.plans ? state.plans.length : 0) + (state.passthrough ? state.passthrough.length : 0) +
      (window.LangRecord && state.lang ? LangRecord.cardCount(state.lang) : 0) +
      (np.notes || []).length + (np.trash || []).length + fushiUnits + bookUnits;
  }

  // 云端自动同步开关：只存本机（localStorage），不写进 MD、不随文件跨设备同步；
  // 每台设备独立决定是否自动推/拉，手动按钮始终可用。
  const CLOUD_AUTO_PUSH_KEY = 'life.cloud.autoPush';
  const CLOUD_AUTO_PULL_KEY = 'life.cloud.autoPull';
  function loadCloudAutoPrefs() {
    try {
      CLOUD.autoPush = localStorage.getItem(CLOUD_AUTO_PUSH_KEY) !== '0';
      CLOUD.autoPull = localStorage.getItem(CLOUD_AUTO_PULL_KEY) !== '0';
    } catch (err) { /* 隐私模式：保持默认（都开） */ }
  }
  // 脚本初始化即读取（同步 localStorage）：开关不依赖异步启动链路，
  // 启动期任何延迟都不会让自动推/拉短暂回到默认值。
  loadCloudAutoPrefs();
  function saveCloudAutoPref(key, on) {
    try { localStorage.setItem(key, on ? '1' : '0'); } catch (err) { /* 本次会话仍生效 */ }
  }

  function cloudRepoLabel() {
    return CLOUD.cfg ? CLOUD.cfg.owner + '/' + CLOUD.cfg.repo : '';
  }

  function cloudTimeLabel(timestamp) {
    if (!timestamp) return '尚未同步';
    const minutes = Math.floor(Math.max(0, Date.now() - timestamp) / 60000);
    if (minutes < 1) return '刚刚';
    if (minutes < 60) return minutes + ' 分钟前';
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return hours + ' 小时前';
    return Math.floor(hours / 24) + ' 天前';
  }

  function cloudIsError() {
    return CLOUD.status === 'offline' || CLOUD.status === 'error' || CLOUD.status === 'auth';
  }

  function refreshCloudStatus() {
    const connected = !!CLOUD.cfg;

    if (!connected && CLOUD.status !== 'auth') {
      cloudStatus.textContent = '';
      cloudStatus.className = 'cloud-status';
      refreshSettingsStatus();
      updateStatusToast();
      return;
    }
    let text = '';
    if (CLOUD.status === 'pulling') {
      text = '正在读取云端…';
    } else if (CLOUD.status === 'pushing') {
      text = '正在同步到云端…';
    } else if (CLOUD.status === 'conflict') {
      text = '检测到冲突 · 点此处理';
    } else if (CLOUD.status === 'offline') {
      text = '离线 · 云端待推送，点此重试';
    } else if (CLOUD.status === 'auth') {
      text = 'token 已失效 · 点此重新连接';
    } else if (CLOUD.status === 'error') {
      text = '云端同步失败 · 点此重试';
    } else {
      text = cloudRepoLabel() + (CLOUD.lastSync
        ? ' · 已同步 · ' + cloudTimeLabel(CLOUD.lastSync)
        : ' · 已连接 · 尚未同步');
    }
    cloudStatus.textContent = text;
    cloudStatus.className = 'cloud-status' +
      (cloudIsError() ? ' is-error' : '') +
      (CLOUD.status === 'conflict' ? ' is-warn' : '');
    refreshSettingsStatus();
    updateStatusToast();
  }

  function scheduleCloudPush() {
    if (!CLOUD.cfg || !CLOUD.autoPush) return;
    if (!CLOUD.maxTimer) {
      CLOUD.maxTimer = setTimeout(function () {
        CLOUD.maxTimer = 0;
        pushCloud();
      }, CLOUD_PUSH_MAX);
    }
    clearTimeout(CLOUD.timer);
    CLOUD.timer = setTimeout(function () {
      CLOUD.timer = 0;
      clearTimeout(CLOUD.maxTimer);
      CLOUD.maxTimer = 0;
      pushCloud();
    }, CLOUD_PUSH_IDLE);
  }

  function retryCloudPush() {
    if (!CLOUD.cfg || !CLOUD.autoPush) return;
    CLOUD.retryDelay = CLOUD.retryDelay
      ? Math.min(CLOUD.retryDelay * 2, 300000)
      : 30000;
    clearTimeout(CLOUD.timer);
    CLOUD.timer = setTimeout(function () {
      CLOUD.timer = 0;
      // 仍然断网：不发请求（避免弱网悬挂 25s），继续退避等 online 事件。
      if (navigator.onLine === false) { retryCloudPush(); return; }
      pushCloud();
    }, CLOUD.retryDelay);
  }

  function markCloudFailure(res) {
    CLOUD.lastError = LifeGithubSync.describe(res);
    if (res.auth) CLOUD.status = 'auth';
    else if (res.offline || res.rateLimit) CLOUD.status = 'offline';
    else CLOUD.status = 'error';
    // 离线/弱网是常态不是异常：只在「长时间未提示过」时通知一次（最多每 10 分钟一次），
    // 弱网下成功→失败反复翻转不再连环弹条；状态收进「设置 · 云端同步」，
    // 网络恢复由 online 事件与退避重试自动补同步。
    if (CLOUD.status === 'offline' && Date.now() - CLOUD.offlineNoticeAt > 600000) {
      CLOUD.offlineNoticeAt = Date.now();
      setNotice('云端暂不可达 · 更改已保存在本地，网络恢复后自动同步', false);
    }
    refreshCloudStatus();
  }

  async function pullRemoteSafe(cfg) {
    try {
      return await LifeGithubSync.pull(cfg);
    } catch (err) {
      return { ok: false, error: err && err.message ? err.message : '读取失败' };
    }
  }

  // 重入闸：buildMarkdownAsync 让出主线程期间可能有新的推送触发（自动定时器 /
  // 手动按钮），并发实例会交错写 CLOUD 状态。同一时刻只跑一个推送实例，
  // 期间的触发记入 queued，由本次结束后补推。
  async function pushCloud(force, manual) {
    if (CLOUD.pushRunning) {
      CLOUD.queued = true;
      // 排队期间来了手动 / 强制覆盖请求：补推必须保留该意图，不能被自动语义吞掉。
      CLOUD.queuedForce = CLOUD.queuedForce || !!force;
      CLOUD.queuedManual = CLOUD.queuedManual || !!manual;
      return;
    }
    CLOUD.pushRunning = true;
    try {
      await pushCloudInner(force, manual);
    } finally {
      CLOUD.pushRunning = false;
      if (CLOUD.queued && CLOUD.status === 'idle') {
        const qForce = CLOUD.queuedForce, qManual = CLOUD.queuedManual;
        CLOUD.queued = false;
        CLOUD.queuedForce = false;
        CLOUD.queuedManual = false;
        setTimeout(function () { pushCloud(qForce, qManual); }, 0);
      }
    }
  }

  async function pushCloudInner(force, manual) {
    const cfg = CLOUD.cfg;
    if (!cfg) return;
    // 自动推送开关关闭时，只有明确的手动操作（面板按钮 / 冲突选择）才推送。
    if (!manual && !force && !CLOUD.autoPush) return;
    if (CLOUD.inflight) {
      // 正在拉取时先记账，等这次网络往返结束再推，避免改动被静默丢掉。
      CLOUD.queued = true;
      clearTimeout(CLOUD.timer);
      CLOUD.timer = setTimeout(function () {
        CLOUD.timer = 0;
        pushCloud(force, manual);
      }, 2000);
      return;
    }
    clearTimeout(CLOUD.timer);
    CLOUD.timer = 0;
    // 断网快速路径：不 buildMarkdown、不发请求，直接记离线并退避。
    if (navigator.onLine === false) {
      markCloudFailure({ offline: true, error: '网络不可用' });
      retryCloudPush();
      return;
    }
    if (flushVditorEditors()) {
      dirty = true;
      editRevision += 1;
    }
    const text = await buildMarkdownAsync();
    const digest = LifeGithubSync.digest(text);
    if (CLOUD.sha && digest === CLOUD.knownDigest) {
      if (CLOUD.status !== 'idle') {
        CLOUD.status = 'idle';
        refreshCloudStatus();
      }
      if (manual) setNotice('云端与本地一致，无需推送', false);
      // 正文没变但上次有附件没推上去（断网等）：补推。
      pushCloudAssets(text);
      return;
    }

    // 数据安全闸（2026-12-07 空文件覆盖事故）：
    // 1) 本地没有任何记录时绝不把空文件推上云端；云端有记录就恢复本地。
    // 2) 本地记录数远少于上次同步的版本（疑似未加载完 / 误清空）时不自动覆盖，
    //    回读云端并交给冲突二选一。
    // 只有冲突弹窗里明确选择「保留本地并覆盖云端」(force) 才允许清空。
    const localUnits = localRecordUnits();
    if (!force && localUnits === 0) {
      if (!CLOUD.sha) {
        if (manual) setNotice('本地还没有任何记录，无需推送', false);
        return;
      }
      CLOUD.inflight = true;
      CLOUD.status = 'pulling';
      refreshCloudStatus();
      const remote = await pullRemoteSafe(cfg);
      CLOUD.inflight = false;
      if (!remote.ok) {
        markCloudFailure(remote);
        if (!remote.auth && !remote.forbidden && !remote.notFound) retryCloudPush();
        return;
      }
      if (remote.exists && cloudTextHasContent(remote.text)) {
        await applyCloudContent(remote.text, remote.sha);
        setNotice('本地为空 · 已自动恢复云端记录，未推送空文件', false);
      } else if (manual) {
        setNotice('本地与云端都没有记录，无需推送', false);
      }
      return;
    }
    // 回退闸：页面内容仍等于刚从文件载入的版本（未编辑）、与云端基线不同、
    // 且记录数不多于基线——疑似旧文件回退，不直推。文件领先云端（记录更多）
    // 属正常多设备场景，放行直推；基线计数缺失时无法判方向，按回退处理。
    const staleFileLoad = !!fileLoadedDigest && digest === fileLoadedDigest &&
      digest !== CLOUD.knownDigest &&
      (CLOUD.knownUnits === 0 || localUnits < CLOUD.knownUnits);
    if (!force && CLOUD.sha &&
        (staleFileLoad || (CLOUD.knownUnits > 0 && localUnits < CLOUD.knownUnits * 0.5))) {
      CLOUD.inflight = true;
      CLOUD.status = 'pulling';
      refreshCloudStatus();
      const remote = await pullRemoteSafe(cfg);
      CLOUD.inflight = false;
      if (!remote.ok) {
        markCloudFailure(remote);
        if (!remote.auth && !remote.forbidden && !remote.notFound) retryCloudPush();
        return;
      }
      if (remote.exists && cloudTextHasContent(remote.text)) {
        CLOUD.status = 'conflict';
        CLOUD.lastError = '本地记录明显少于云端，请确认后再覆盖';
        refreshCloudStatus();
        openCloudConflict(remote.text, remote.sha);
        return;
      }
    }

    CLOUD.inflight = true;
    CLOUD.status = 'pushing';
    refreshCloudStatus();
    let res;
    try {
      res = await LifeGithubSync.push(cfg, text, CLOUD.sha, { allowEmpty: !!force });
    } catch (err) {
      res = { ok: false, error: err && err.message ? err.message : '推送失败' };
    }
    CLOUD.inflight = false;

    if (res.ok) {
      CLOUD.sha = res.sha || CLOUD.sha;
      CLOUD.knownDigest = digest;
      CLOUD.knownUnits = localUnits;
      CLOUD.status = 'idle';
      CLOUD.lastSync = Date.now();
      CLOUD.lastError = '';
      CLOUD.retryDelay = 0;
      CLOUD.conflictSha = null;
      LifeGithubSync.saveMeta({ sha: CLOUD.sha, digest: digest, units: localUnits });
      refreshCloudStatus();
      pushCloudAssets(text);
    } else if (res.conflict) {
      // sha 过期但云端正文与本次推送一致（另一设备推了相同内容）：不是冲突，
      // 直接吸收云端 sha 收敛，绝不弹窗。
      if (res.remoteSha && LifeGithubSync.digest(res.remoteText || '') === digest) {
        CLOUD.sha = res.remoteSha;
        CLOUD.knownDigest = digest;
        CLOUD.knownUnits = localUnits;
        CLOUD.status = 'idle';
        CLOUD.lastSync = Date.now();
        CLOUD.lastError = '';
        CLOUD.retryDelay = 0;
        LifeGithubSync.saveMeta({ sha: CLOUD.sha, digest: digest, units: localUnits });
        refreshCloudStatus();
        pushCloudAssets(text);
      } else if (!res.remote || res.remote.ok === false) {
        // 冲突后回读云端失败（断网等）：不能拿空内容弹「二选一」，按网络失败重试。
        markCloudFailure({ offline: true, error: '云端文件已被改动，回读失败，稍后重试' });
        retryCloudPush();
      } else {
        CLOUD.status = 'conflict';
        CLOUD.lastError = LifeGithubSync.describe(res);
        refreshCloudStatus();
        openCloudConflict(res.remoteText, res.remoteSha);
      }
    } else if (res.empty) {
      // 模块级空文件闸兜底：不重试（重试也还是空），状态收进设置。
      markCloudFailure(res);
    } else {
      markCloudFailure(res);
      // 未知错误（非鉴权/权限/不存在）同样静默退避，避免弱网下永久挂着错误横幅。
      if (!res.auth && !res.forbidden && !res.notFound) retryCloudPush();
    }

  }

  /* ---- 云端附件同步 ----
   * 正文推送成功后，把 MD 引用到、云端还没有的附件补传（哈希命名天然增量）；
   * 拉取应用云端正文后，把本地缺失的附件补下载，离线也能显示。 */
  const cloudAssetConfirmed = new Set();
  let cloudAssetsInflight = false;

  async function pushCloudAssets(text) {
    if (!CLOUD.cfg || cloudAssetsInflight || navigator.onLine === false ||
        CLOUD.status === 'offline' || !window.LifeGithubSync || !LifeGithubSync.pushAssets) return;
    const refs = collectAssetRefs(text).filter(function (ref) {
      return !cloudAssetConfirmed.has(ref);
    });
    if (!refs.length) return;
    cloudAssetsInflight = true;
    try {
      const files = [];
      for (let i = 0; i < refs.length; i += 1) {
        const ref = refs[i];
        const exists = await LifeGithubSync.assetExists(CLOUD.cfg, ref);
        if (!exists.ok) return; // 网络/权限问题：留在待推清单，下次推送再补
        if (exists.exists) {
          cloudAssetConfirmed.add(ref);
          continue;
        }
        const local = await readLocalAssetBytes(ref);
        if (!local || !local.bytes || !local.bytes.length) continue; // 空字节绝不上传
        files.push({ path: ref, base64: await blobToBase64(new Blob([local.bytes])) });
      }
      if (!files.length) return;
      const res = await LifeGithubSync.pushAssets(CLOUD.cfg, files);
      if (res && res.ok) {
        files.forEach(function (file) { cloudAssetConfirmed.add(file.path); });
      }
    } finally {
      cloudAssetsInflight = false;
    }
  }

  async function hydrateCloudAssets(text) {
    if (!CLOUD.cfg) return;
    const refs = collectAssetRefs(text);
    for (let i = 0; i < refs.length; i += 1) {
      const ref = refs[i];
      if (imageSrcCache.has(ref)) continue;
      const local = await readLocalAssetBytes(ref);
      if (local) continue;
      const remote = await fetchCloudAssetBytes(ref);
      if (!remote) continue;
      cloudAssetConfirmed.add(ref);
      const name = ref.slice(ref.lastIndexOf('/') + 1);
      await writeAssetBytes(name, remote.bytes, remote.mime, false);
    }
  }

  function summarizeMarkdown(text) {
    const source = String(text || '');
    return {
      days: (source.match(/^#### 日期 · /gm) || []).length,
      chars: source.replace(/\s+/g, '').length
    };
  }

  // 判定 md 是否含真实记录：文件头与元信息（主题色/生日/token）不算。
  // 所有记录章节都是二级标题；被清空的事故文件只剩 "# 人生日历" 与元信息。
  function cloudTextHasContent(text) {
    return /^## /m.test(String(text || ''));
  }

  async function applyCloudContent(text, sha) {
    const parsed = await parseMarkdownAsync(text);
    applyParsedContent(parsed);
    // 内容来自云端而非文件：清掉文件载入摘要，后续编辑按正常改动推送。
    fileLoadedDigest = '';
    // 云端文件缺生日而本机已设置：下一次推送补进文件。
    if (birthdayPending) {
      birthdayPending = false;
      scheduleCloudPush();
    }
    CLOUD.sha = sha || null;
    CLOUD.knownDigest = LifeGithubSync.digest(text);
    CLOUD.knownUnits = localRecordUnits();
    CLOUD.status = 'idle';
    CLOUD.lastSync = Date.now();
    CLOUD.lastError = '';
    CLOUD.retryDelay = 0;
    CLOUD.conflictSha = null;
    LifeGithubSync.saveMeta({ sha: CLOUD.sha, digest: CLOUD.knownDigest, units: CLOUD.knownUnits });
    currentKey = '';
    dirty = false;
    render();
    refreshMovieEntry();
    refreshMusicEntry();
    refreshRecipeEntry();
    refreshBookEntry();
    if (fileHandle) syncToFile();
    refreshCloudStatus();
    // 云端正文引用到的附件本地缺失时补下载（无手势流程），补完刷新当前页显示。
    hydrateCloudAssets(text).then(function () {
      currentKey = '';
      render();
    }).catch(function () { /* 忽略 */ });
    const stats = countData();
    setNotice('已读取云端内容 · ' + stats.years + ' 年 · ' + stats.days + ' 天记录', false);
  }

  async function pullCloud(manual) {
    if (!CLOUD.cfg) {
      if (manual) openCloudPanel();
      return;
    }
    // 后台拉取在断网/离线态直接跳过，不发请求；手动重试仍实测网络。
    if (!manual && (!CLOUD.autoPull || navigator.onLine === false || CLOUD.status === 'offline')) {
      if (navigator.onLine === false) markCloudFailure({ offline: true, error: '网络不可用' });
      return;
    }
    // 前后台切换/弱网重试可能高频触发：后台拉取节流，60 秒内最多一次。
    if (!manual && Date.now() - CLOUD.lastPullAt < 60000) return;
    CLOUD.lastPullAt = Date.now();
    if (CLOUD.inflight) {
      if (manual) setNotice('同步正在进行，请稍候', false);
      return;
    }
    CLOUD.inflight = true;
    CLOUD.status = 'pulling';
    refreshCloudStatus();
    if (flushVditorEditors()) {
      dirty = true;
      editRevision += 1;
    }
    let res;
    const startRevision = editRevision;
    try {
      res = await LifeGithubSync.pull(CLOUD.cfg);
    } catch (err) {
      res = { ok: false, error: err && err.message ? err.message : '读取失败' };
    }
    CLOUD.inflight = false;

    if (!res.ok) {
      markCloudFailure(res);
      if (manual) setNotice('读取云端失败：' + CLOUD.lastError, true);
      return;
    }

    if (!res.exists) {
      CLOUD.sha = null;
      CLOUD.knownDigest = '';
      CLOUD.status = 'idle';
      refreshCloudStatus();
      if (hasLocalContent()) {
        if (manual) {
          setNotice('云端还没有文件，正在上传本地内容', false);
          pushCloud(false, true);
        } else {
          scheduleCloudPush();
        }
      } else if (manual) {
        setNotice('云端还没有 ' + CLOUD.cfg.path + '，记录内容后会自动上传', false);
      }
      return;
    }

    const remoteDigest = LifeGithubSync.digest(res.text);
    const localDigest = LifeGithubSync.digest(await buildMarkdownAsync());
    if (remoteDigest === localDigest) {
      CLOUD.sha = res.sha;
      CLOUD.knownDigest = remoteDigest;
      CLOUD.knownUnits = localRecordUnits();
      CLOUD.status = 'idle';
      CLOUD.lastSync = Date.now();
      CLOUD.retryDelay = 0;
      LifeGithubSync.saveMeta({ sha: CLOUD.sha, digest: remoteDigest, units: CLOUD.knownUnits });
      refreshCloudStatus();
      if (manual) setNotice('云端与本地一致', false);
      return;
    }

    // 云端仍是上次同步的版本，只有本地改过：直接推送，不算冲突。
    // 必须先于 revision 检查——编辑器后台渲染也会推进 revision，
    // 云端没变时绝不能因此弹「发现冲突」。
    if (CLOUD.knownDigest && remoteDigest === CLOUD.knownDigest) {
      // 本地为空而云端有完整记录：恢复而不是把空内容推上去（数据安全闸）。
      if (!hasLocalContent() && cloudTextHasContent(res.text)) {
        await applyCloudContent(res.text, res.sha);
        setNotice('本地为空 · 已恢复云端完整记录，未推送空内容', false);
        return;
      }
      // 回退闸：页面内容仍是刚载入的文件版本（未编辑）、与云端基线不同且
      // 记录数不多于基线——疑似旧文件回退，绝不能拿有效 sha 静默覆写云端。
      if (cloudTextHasContent(res.text) && fileLoadedDigest && localDigest === fileLoadedDigest &&
          (CLOUD.knownUnits === 0 || localRecordUnits() < CLOUD.knownUnits)) {
        CLOUD.status = 'conflict';
        CLOUD.lastError = '本地文件与云端上次同步的版本不同，疑似旧版本，请确认后再覆盖';
        refreshCloudStatus();
        openCloudConflict(res.text, res.sha, manual);
        return;
      }
      CLOUD.sha = res.sha;
      CLOUD.status = 'idle';
      LifeGithubSync.saveMeta({ sha: CLOUD.sha, digest: CLOUD.knownDigest, units: CLOUD.knownUnits });
      refreshCloudStatus();
      if (manual) {
        pushCloud(false, true);
        setNotice('云端没有新改动，正在推送本地内容', false);
      } else {
        scheduleCloudPush();
      }
      return;
    }

    // 本地没改过（与上次同步一致）：快进到云端。
    if (CLOUD.knownDigest && localDigest === CLOUD.knownDigest) {
      await applyCloudContent(res.text, res.sha);
      return;
    }

    // 云端确有新内容、本地也有未同步改动，且拉取期间用户还在输入：
    // 不能用云端结果直接覆盖，交给二选一。
    if (startRevision !== editRevision) {
      CLOUD.status = 'conflict';
      CLOUD.lastError = '拉取期间本地有新的改动';
      refreshCloudStatus();
      openCloudConflict(res.text, res.sha, manual);
      return;
    }

    // 本地还没有任何内容（新浏览器、刚刷新、文件权限丢失）：云端就是完整副本。
    if (!hasLocalContent()) {
      await applyCloudContent(res.text, res.sha);
      return;
    }

    CLOUD.status = 'conflict';
    CLOUD.lastError = '本地和云端都有改动';
    refreshCloudStatus();
    openCloudConflict(res.text, res.sha, manual);
  }

  async function restoreCloudSync() {
    const cfg = await LifeGithubSync.load();
    if (!cfg) {
      CLOUD.status = 'off';
      refreshCloudStatus();
      return;
    }
    CLOUD.cfg = cfg;
    CLOUD.status = 'idle';
    const meta = await LifeGithubSync.loadMeta();
    if (meta) {
      CLOUD.sha = meta.sha;
      CLOUD.knownDigest = meta.digest;
      CLOUD.knownUnits = meta.units || 0;
      CLOUD.lastSync = meta.at || 0;
    }
    refreshCloudStatus();
    await pullCloud(false);
  }

  function closeCloudModal(overlay) {
    if (!overlay || !overlay.isConnected) return;
    overlay.remove();
    if (!document.querySelector('.expense-modal')) {
      document.body.classList.remove('modal-open');
    }
  }

  function openCloudConflict(remoteText, remoteSha, force) {
    if (document.querySelector('.cloud-conflict')) return;
    if (!CLOUD.cfg) return;
    CLOUD.conflictSha = remoteSha || null;
    // 同一云端版本的冲突只自动弹一次：用户关闭后不再反复弹，
    // 状态保留在「设置 · 云端同步」，点状态行或云端出现新版本时才重新打开。
    if (!force && remoteSha && CLOUD.conflictSeenSha === remoteSha) return;

    const localText = buildMarkdown();
    const localStats = summarizeMarkdown(localText);
    const remoteStats = summarizeMarkdown(remoteText || '');

    const overlay = document.createElement('div');
    overlay.className = 'expense-modal cloud-conflict';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'cloud-conflict-title');
    overlay.innerHTML =
      '<div class="expense-sheet cloud-sheet">' +
      '<div class="expense-head"><div>' +
      '<p class="eyebrow">云端同步</p>' +
      '<h2 id="cloud-conflict-title">发现冲突</h2>' +
      '<p class="sub">' + esc(cloudRepoLabel()) + ' 的云端文件与本机都有改动</p>' +
      '</div><button type="button" class="expense-close" aria-label="关闭冲突提示">×</button></div>' +
      '<div class="cloud-compare">' +
      '<div class="cloud-side"><span>本机</span>' +
      '<strong>' + localStats.days + ' 天记录</strong>' +
      '<p>' + localStats.chars + ' 字</p></div>' +
      '<div class="cloud-side"><span>云端</span>' +
      '<strong>' + remoteStats.days + ' 天记录</strong>' +
      '<p>' + remoteStats.chars + ' 字</p></div>' +
      '</div>' +
      '<p class="cloud-warn">二选一：保留本地会用本机内容覆盖云端；使用云端会丢弃本机尚未同步的改动。</p>' +
      '<div class="cloud-conflict-actions">' +
      '<button type="button" class="btn btn-solid" data-cloud-keep="local">保留本地并覆盖云端</button>' +
      '<button type="button" class="btn btn-danger" data-cloud-keep="remote">使用云端并覆盖本地</button>' +
      '</div>' +
      '<p class="cloud-hint">需要逐字段合并请等待后续版本的冲突处理；当前版本只支持整体二选一。</p>' +
      '</div>';
    document.body.appendChild(overlay);
    document.body.classList.add('modal-open');

    function onKey(event) {
      if (event.key === 'Escape') close();
    }

    function close() {
      closeCloudModal(overlay);
      document.removeEventListener('keydown', onKey);
      // 记住已看过的云端版本：同一版本不再自动重弹，冲突状态本身保留。
      CLOUD.conflictSeenSha = remoteSha || null;
      refreshCloudStatus();
    }

    overlay.querySelector('.expense-close').addEventListener('click', close);
    overlay.addEventListener('click', function (event) {
      if (event.target === overlay) close();
    });
    document.addEventListener('keydown', onKey);

    overlay.querySelector('[data-cloud-keep="local"]').addEventListener('click', function () {
      // 本机为空而云端有完整记录：这正是 2026-12-07 清空事故的路径，必须显式确认。
      if (!hasLocalContent() && cloudTextHasContent(remoteText || '') &&
          !window.confirm('本机当前没有任何记录，保留本地会清空云端的全部记录。确定继续吗？')) return;
      closeCloudModal(overlay);
      document.removeEventListener('keydown', onKey);
      CLOUD.sha = remoteSha || null;
      CLOUD.conflictSeenSha = remoteSha || null;
      CLOUD.status = 'idle';
      CLOUD.knownDigest = '';
      refreshCloudStatus();
      setNotice('正在用本地内容覆盖云端…', false);
      pushCloud(true);
    });

    overlay.querySelector('[data-cloud-keep="remote"]').addEventListener('click', async function () {
      if (!cloudTextHasContent(remoteText || '') && hasLocalContent() &&
          !window.confirm('云端文件没有任何记录，使用云端会清空本机全部记录。确定继续吗？')) return;
      closeCloudModal(overlay);
      document.removeEventListener('keydown', onKey);
      await applyCloudContent(remoteText || '', remoteSha || null);
    });
  }

  function openCloudPanel() {
    if (document.querySelector('.cloud-panel')) return;
    const cfg = CLOUD.cfg || {};
    const tokenSaved = !!cfg.token;

    const overlay = document.createElement('div');
    overlay.className = 'expense-modal cloud-panel';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'cloud-panel-title');
    overlay.innerHTML =
      '<div class="expense-sheet cloud-sheet">' +
      '<div class="expense-head"><div>' +
      '<p class="eyebrow">云端同步</p>' +
      '<h2 id="cloud-panel-title">GitHub 私有仓库</h2>' +
      '<p class="sub">日历写进你自己的私有仓库，换设备打开就能继续写</p>' +
      '</div><button type="button" class="expense-close" aria-label="关闭同步设置">×</button></div>' +
      '<div class="cloud-form">' +
      '<label class="cloud-field"><span>仓库</span>' +
      '<input id="cloud-repo" type="text" autocomplete="off" spellcheck="false" ' +
      'value="' + esc(cfg.owner && cfg.repo ? cfg.owner + '/' + cfg.repo : '') + '" ' +
      'placeholder="pass-you/life-data（也可粘贴仓库链接）"></label>' +
      '<div class="cloud-row">' +
      '<label class="cloud-field"><span>分支</span>' +
      '<input id="cloud-branch" type="text" autocomplete="off" spellcheck="false" ' +
      'value="' + esc(cfg.branch || 'main') + '" placeholder="main"></label>' +
      '<label class="cloud-field"><span>文件路径</span>' +
      '<input id="cloud-path" type="text" autocomplete="off" spellcheck="false" ' +
      'value="' + esc(cfg.path || LifeGithubSync.DEFAULT_PATH) + '" placeholder="人生日历.md"></label>' +
      '</div>' +
      '<label class="cloud-field"><span>Personal Access Token</span>' +
      '<input id="cloud-token" type="password" autocomplete="off" spellcheck="false" ' +
      'placeholder="' + (tokenSaved ? '已保存，留空继续使用' : 'github_pat_… 或 ghp_…') + '"></label>' +
      '</div>' +
      '<p class="cloud-hint">token 会随日历 md 文件一起保存（明文），换浏览器或换设备导入同一个文件即可自动恢复，不会经过任何第三方服务器；' +
      '分享或公开该文件前，请先点「断开」清除 token，并在「设置」对应栏目清除 TMDB Key（找电影）、高德 Key（世界地图）与天行 Key（食谱）。' +
      '建议在 GitHub → Settings → Developer settings → Fine-grained tokens 生成：' +
      '只勾这个仓库，权限只给 <b>Contents: Read and write</b>。' +
      '<a href="https://github.com/settings/tokens?type=fine-grained" target="_blank" rel="noopener">创建 token</a>' +
      ' · <a href="https://github.com/settings/tokens" target="_blank" rel="noopener">撤销 token</a></p>' +
      '<p class="cloud-panel-status" id="cloud-panel-status" role="status" aria-live="polite"></p>' +
      '<div class="cloud-actions">' +
      '<button type="button" class="btn btn-sm" id="cloud-test">测试连接</button>' +
      '<button type="button" class="btn btn-sm btn-solid" id="cloud-save">保存并同步</button>' +
      (CLOUD.cfg ? '<button type="button" class="btn btn-sm" id="cloud-pull">立即拉取</button>' +
        '<button type="button" class="btn btn-sm" id="cloud-push">立即推送</button>' +
        '<button type="button" class="btn btn-sm cloud-danger" id="cloud-disconnect">断开</button>' : '') +
      '</div>' +
      '</div>';
    document.body.appendChild(overlay);
    document.body.classList.add('modal-open');

    const statusEl = overlay.querySelector('#cloud-panel-status');
    const tokenInput = overlay.querySelector('#cloud-token');
    const repoInput = overlay.querySelector('#cloud-repo');
    const branchInput = overlay.querySelector('#cloud-branch');
    const pathInput = overlay.querySelector('#cloud-path');

    function setStatus(text, isError) {
      statusEl.textContent = text;
      statusEl.classList.toggle('is-error', !!isError);
    }

    function readForm() {
      const typed = tokenInput.value.trim();
      return LifeGithubSync.normalize({
        token: typed || (cfg.token || ''),
        owner: repoInput.value,
        repo: '',
        branch: branchInput.value,
        path: pathInput.value
      });
    }

    function close() {
      closeCloudModal(overlay);
      document.removeEventListener('keydown', onKey);
    }

    function onKey(event) {
      if (event.key === 'Escape') close();
    }

    overlay.querySelector('.expense-close').addEventListener('click', close);
    overlay.addEventListener('click', function (event) {
      if (event.target === overlay) close();
    });
    document.addEventListener('keydown', onKey);

    async function testConnection() {
      const testBtn = overlay.querySelector('#cloud-test');
      const form = readForm();
      if (!LifeGithubSync.valid(form)) {
        setStatus('请先填写仓库和 token', true);
        return;
      }
      setStatus('正在连接 GitHub…', false);
      testBtn.disabled = true;
      testBtn.setAttribute('aria-busy', 'true');
      let res;
      try {
        res = await LifeGithubSync.probe(form);
      } finally {
        testBtn.disabled = false;
        testBtn.removeAttribute('aria-busy');
      }
      if (!res.ok) {
        setStatus('连接失败：' + LifeGithubSync.describe(res), true);
        return;
      }
      const size = res.exists ? (res.size > 1024 ? Math.round(res.size / 1024) + ' KB' : res.size + ' B') : '0';
      setStatus('连接正常 · ' + res.repo + ' · ' +
        (res.private ? '私有仓库' : '⚠ 公开仓库，内容会公开') + ' · ' +
        (res.exists ? '云端文件 ' + size : '云端还没有该文件'), !res.private);
    }

    overlay.querySelector('#cloud-test').addEventListener('click', testConnection);

    overlay.querySelector('#cloud-save').addEventListener('click', async function () {
      const form = readForm();
      if (!LifeGithubSync.valid(form)) {
        setStatus('请先填写仓库和 token', true);
        return;
      }
      setStatus('正在验证仓库…', false);
      const probe = await LifeGithubSync.probe(form);
      if (!probe.ok) {
        setStatus('保存失败：' + LifeGithubSync.describe(probe), true);
        return;
      }
      if (!probe.private) {
        const first = window.confirm('这个仓库是公开的，日历内容（包含日记、电影清单、TMDB Key、高德 Key、天行 Key）会被所有人看到。继续吗？');
        if (!first) {
          setStatus('已取消：请换一个私有仓库', true);
          return;
        }
        const second = window.confirm('再次确认：确实要把私人日历写进公开仓库？');
        if (!second) {
          setStatus('已取消：请换一个私有仓库', true);
          return;
        }
      }
      try {
        await LifeGithubSync.save(form);
      } catch (err) {
        setStatus('token 保存失败：' + (err && err.message ? err.message : '浏览器存储不可用'), true);
        return;
      }
      CLOUD.cfg = form;
      CLOUD.sha = probe.sha;
      CLOUD.knownDigest = '';
      CLOUD.status = 'idle';
      CLOUD.retryDelay = 0;
      refreshCloudStatus();
      // token 是文件内容的一部分：让本地 md 头部行跟着更新，
      // 换浏览器导入同一个文件即可恢复，不用重填。
      markDirty();
      setStatus('已保存 · 正在同步…', false);
      close();
      pullCloud(true);
    });

    if (CLOUD.cfg) {
      overlay.querySelector('#cloud-pull').addEventListener('click', function () {
        close();
        pullCloud(true);
      });
      overlay.querySelector('#cloud-push').addEventListener('click', function () {
        close();
        setNotice('正在推送本地内容到云端…', false);
        pushCloud(false, true);
      });
      overlay.querySelector('#cloud-disconnect').addEventListener('click', async function () {
        if (!window.confirm('断开后云端文件不会删除，本机与 md 文件里的 token 都会移除。继续吗？')) return;
        await LifeGithubSync.clear();
        CLOUD.cfg = null;
        CLOUD.sha = null;
        CLOUD.knownDigest = '';
        CLOUD.status = 'off';
        CLOUD.lastError = '';
        clearTimeout(CLOUD.timer);
        CLOUD.timer = 0;
        clearTimeout(CLOUD.maxTimer);
        CLOUD.maxTimer = 0;
        refreshCloudStatus();
        // 头部的 GitHub 行随下一次保存从 md 文件里去掉。
        markDirty();
        setNotice('已断开云端同步', false);
        close();
      });
    }

    setTimeout(function () { tokenInput.focus(); }, 30);
  }

  /* ---------------- 设置面板 ---------------- */

  // 设置弹窗开着时，把顶栏状态镜像进去；关着时全部是 null，开销可忽略。
  function refreshSettingsStatus() {
    const fileEl = document.getElementById('settings-file-status');
    if (fileEl) {
      fileEl.textContent = fileBaseText;
      fileEl.classList.toggle('is-error', fileStatus.classList.contains('is-error'));
    }
    const cloudEl = document.getElementById('settings-cloud-status');
    if (cloudEl) {
      cloudEl.textContent = cloudStatus.textContent ||
        '未连接 · 日历可写进你自己的 GitHub 私有仓库';
      cloudEl.classList.toggle('is-error', cloudStatus.classList.contains('is-error'));
      cloudEl.classList.toggle('is-warn', cloudStatus.classList.contains('is-warn'));
    }
    const cloudEntry = document.getElementById('settings-cloud');
    if (cloudEntry) cloudEntry.textContent = CLOUD.cfg ? '管理云端同步' : '连接云端同步';
    const cloudPushBtn = document.getElementById('settings-cloud-push');
    const cloudPullBtn = document.getElementById('settings-cloud-pull');
    if (cloudPushBtn) cloudPushBtn.disabled = !CLOUD.cfg;
    if (cloudPullBtn) cloudPullBtn.disabled = !CLOUD.cfg;
    const autoPushBox = document.getElementById('settings-auto-push');
    const autoPullBox = document.getElementById('settings-auto-pull');
    if (autoPushBox) autoPushBox.checked = CLOUD.autoPush;
    if (autoPullBox) autoPullBox.checked = CLOUD.autoPull;
    const reconnect = document.getElementById('settings-reconnect');
    if (reconnect) reconnect.hidden = !pendingHandle;
    const birthEl = document.getElementById('settings-birthday-status');
    if (birthEl) {
      birthEl.textContent = state.birthday
        ? (state.birthdayType === 'lunar' ? '阴历生日 ' : '阳历生日 ') + birthdayLabel() +
          ' · 日历范围 ' + rangeLabel()
        : '未设置 · 默认范围 ' + rangeLabel();
    }
    const updEl = document.getElementById('settings-update-status');
    if (updEl) {
      updEl.classList.remove('is-error', 'is-warn');
      const isAndroid = LifeBridgeClient.platform() === 'android';
      if (UPDATE.busy) {
        updEl.textContent = '正在下载 v' + UPDATE.latest + '…';
      } else if (UPDATE.checking) {
        updEl.textContent = '正在检查更新…';
      } else if (UPDATE.lastError) {
        updEl.textContent = UPDATE.lastError;
        updEl.classList.add('is-error');
      } else if (UPDATE.doneVersion) {
        updEl.textContent = 'v' + UPDATE.doneVersion + ' 已就绪 · ' +
          (isAndroid ? '请在系统弹窗中确认安装' : '应用即将自动重启');
      } else if (UPDATE.latest) {
        updEl.textContent = '发现新版本 v' + UPDATE.latest + ' · 当前 v' + LifeBridgeClient.version();
        updEl.classList.add('is-warn');
      } else {
        updEl.textContent = '当前 v' + LifeBridgeClient.version() +
          (UPDATE.lastCheck ? ' · 已是最新版本' : '');
      }
    }
    const updApply = document.getElementById('settings-update-apply');
    if (updApply) {
      updApply.hidden = !UPDATE.latest || UPDATE.busy;
      updApply.textContent = UPDATE.doneVersion
        ? '重新安装 v' + UPDATE.latest
        : '更新到 v' + UPDATE.latest;
    }
    const updCheck = document.getElementById('settings-update-check');
    if (updCheck) updCheck.disabled = UPDATE.checking || UPDATE.busy;
  }

  /* ---------------- 设置面板（全站唯一入口：日/月/年顶栏齿轮） ----------------
   * 二级栏目分类：通用 / 外观 + 每个模块一个栏目。模块栏目内容由各模块的
   * renderSettingsPanel(container) 渲染（返回清理函数），模块内部不再有设置页。 */

  const SETTINGS_TABS = [
    { id: 'general', label: '通用', group: '应用', desc: '数据、同步与更新' },
    { id: 'appearance', label: '外观', group: '应用', desc: '主题色与界面字体' },
    { id: 'hotkeys', label: '快捷键', group: '应用', desc: '导航与模块唤起' },
    { id: 'editor', label: '编辑', group: '应用', desc: '打字机 · 专注 · 编辑框配色' },
    { id: 'diag', label: '诊断', group: '应用', desc: '卡顿采集与脱敏报告' },
    { id: 'notepaper', label: '花笺', group: '模块', desc: '便签与随手记' },
    { id: 'translate', label: '翻译', group: '模块', desc: '悬浮翻译与快捷键' },
    { id: 'lang', label: '语言学习', group: '模块', desc: '雅思与日语 N2' },
    { id: 'movie', label: '找电影', group: '模块', desc: '片源与 API Key' },
    { id: 'meal', label: '食谱', group: '模块', desc: '中餐源与 API Key' },
    { id: 'world', label: '世界地图', group: '模块', desc: '图源与地理编码' },
    { id: 'book', label: '读书', group: '模块', desc: '字号与翻页模式' },
    { id: 'fushi', label: 'Fushi', group: '模块', desc: '沉浸学习 · 读查记复习' },
    { id: 'cast', label: '互联', group: '模块', desc: '遥控与自定义按钮' }
  ];

  // 设置页导航图标：与顶栏模块入口同一套线描（stroke 随主题色）。
  function settingsIcon(path) {
    return '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">' + path + '</svg>';
  }
  const SETTINGS_ICONS = {
    general: settingsIcon('<path d="M4 7.5h8M17.5 7.5H20M4 16.5h2.5M12 16.5h8"/><circle cx="14.8" cy="7.5" r="2.2"/><circle cx="9.2" cy="16.5" r="2.2"/>'),
    appearance: settingsIcon('<path d="M12 3.5a8.5 8.5 0 1 0 0 17c1.4 0 2.2-.9 2.2-2 0-1.5-1.3-1.9-1.3-3.1 0-1.1.9-1.9 2.1-1.9h1.7c2.2 0 3.8-1.7 3.8-3.9C20.5 6 16.6 3.5 12 3.5Z"/><circle cx="7.6" cy="10.2" r="1.1"/><circle cx="11.2" cy="7.3" r="1.1"/><circle cx="15.6" cy="8.4" r="1.1"/>'),
    hotkeys: settingsIcon('<rect x="3" y="7" width="18" height="11" rx="2"/><path d="M6 10.5h1M9.5 10.5h1M13 10.5h1M16.5 10.5h1M7 14.5h10"/>'),
    editor: settingsIcon('<path d="M4 20l1-4L16.5 4.5a2.1 2.1 0 0 1 3 3L8 19l-4 1Z"/><path d="M13.5 6.5l3 3"/>'),
    diag: settingsIcon('<path d="M3.5 12.5h4l2-5.5 3 10 2.5-7 1.5 2.5h4"/>'),
    notepaper: settingsIcon('<circle cx="12" cy="12" r="2.1"/><path d="M12 9.9C10.4 8.4 10.4 5.2 12 3.6C13.6 5.2 13.6 8.4 12 9.9Z"/><path d="M12 9.9C10.4 8.4 10.4 5.2 12 3.6C13.6 5.2 13.6 8.4 12 9.9Z" transform="rotate(72 12 12)"/><path d="M12 9.9C10.4 8.4 10.4 5.2 12 3.6C13.6 5.2 13.6 8.4 12 9.9Z" transform="rotate(144 12 12)"/><path d="M12 9.9C10.4 8.4 10.4 5.2 12 3.6C13.6 5.2 13.6 8.4 12 9.9Z" transform="rotate(216 12 12)"/><path d="M12 9.9C10.4 8.4 10.4 5.2 12 3.6C13.6 5.2 13.6 8.4 12 9.9Z" transform="rotate(288 12 12)"/>'),
    translate: settingsIcon('<path d="M4 5.5h8M8 3.5v2M6.3 5.5c.8 3.4 3.1 6.2 6.2 8"/><path d="M10.8 5.5c-.9 3.7-3.5 6.9-7.3 8.7"/><path d="M13.5 20.5l4-9.5 4 9.5M14.9 17.2h5.2"/>'),
    lang: settingsIcon('<path d="M12 5.6C10.2 4.3 7.6 3.8 4.5 4.2v14.2c3.1-.4 5.7.1 7.5 1.4 1.8-1.3 4.4-1.8 7.5-1.4V4.2c-3.1-.4-5.7.1-7.5 1.4Z"/><path d="M12 5.6v14.2"/>'),
    movie: settingsIcon('<rect x="3" y="5.5" width="18" height="13" rx="2.4"/><path d="M7.6 5.5v13M16.4 5.5v13M3.6 9h4M3.6 15h4M16.4 9h4M16.4 15h4"/>'),
    meal: settingsIcon('<path d="M4 11h16v2.6a6 6 0 0 1-6 6h-4a6 6 0 0 1-6-6z"/><path d="M2.5 11h19"/><path d="M9.2 8c0-1.3 1-1.5 1-2.8M13.8 8c0-1.3 1-1.5 1-2.8"/>'),
    world: settingsIcon('<circle cx="12" cy="12" r="8.6"/><path d="M3.4 12h17.2M12 3.4c2.6 2.3 3.9 5.2 3.9 8.6s-1.3 6.3-3.9 8.6c-2.6-2.3-3.9-5.2-3.9-8.6s1.3-6.3 3.9-8.6Z"/>'),
    book: settingsIcon('<path d="M5 4.5h6a2 2 0 0 1 2 2v13a2.4 2.4 0 0 0-2.4-2.4H5z"/><path d="M19 4.5h-4a2 2 0 0 0-2 2v13a2.4 2.4 0 0 1 2.4-2.4H19z"/>'),
    cast: settingsIcon('<rect x="3" y="5" width="18" height="12" rx="2"/><path d="M8 21h8M12 17v4"/><path d="M6.5 14.5a4.5 4.5 0 0 1 4.5 4.5M6.5 11.5a7.5 7.5 0 0 1 7.5 7.5" opacity="0.55"/>'),
    fushi: settingsIcon('<path d="M4 6.5c2.7-1.2 5.3-1.2 8 0s5.3 1.2 8 0"/><path d="M5.5 6.8V19M18.5 6.8V19M4.8 10.5h14.4"/>')
  };

  // 找电影栏目：片源切换 + TMDB Key（原电影面板内的 Key 面板迁到这里）。
  function renderMovieSettings(box) {
    box.innerHTML =
      '<section class="settings-section">' +
      '<h3>片源</h3>' +
      '<div class="np-set-row"><span><b>Cinemeta 英文片库</b><small>免 Key · 英文片名、简介与类型</small></span>' +
      '<button type="button" class="btn btn-sm settings-choice" data-mprovider="cinemeta">使用</button></div>' +
      '<div class="np-set-row"><span><b>TMDB 中文片库</b><small>需 API Key · 中文片名、简介与类型，筛选更精确</small></span>' +
      '<button type="button" class="btn btn-sm settings-choice" data-mprovider="tmdb">使用</button></div>' +
      '<p class="settings-status" id="movie-set-status" role="status" aria-live="polite"></p>' +
      '</section>' +
      '<section class="settings-section">' +
      '<h3>TMDB API Key</h3>' +
      '<div class="movie-keyrow">' +
      '<input id="movie-set-key" type="text" spellcheck="false" autocomplete="off" enterkeyhint="go" ' +
      'aria-label="TMDB API Key" placeholder="粘贴 TMDB API Key">' +
      '<button type="button" class="btn btn-sm btn-primary" id="movie-set-save">保存并切换</button>' +
      '<button type="button" class="btn btn-sm" id="movie-set-clear" hidden>清除 Key</button>' +
      '<a class="btn btn-sm" href="https://www.themoviedb.org/settings/api" target="_blank" ' +
      'rel="noopener noreferrer">去申请 Key</a>' +
      '</div>' +
      '<p class="settings-hint">Key 会随日历 MD 文件一起保存，换浏览器导入同一个文件即可恢复；分享文件前请先清除。</p>' +
      '</section>';
    const status = box.querySelector('#movie-set-status');
    const keyInput = box.querySelector('#movie-set-key');
    const clearBtn = box.querySelector('#movie-set-clear');
    function refresh() {
      const st = MovieSource.state();
      Array.prototype.forEach.call(box.querySelectorAll('[data-mprovider]'), function (btn) {
        btn.setAttribute('aria-pressed', String(btn.dataset.mprovider === st.provider));
      });
      clearBtn.hidden = !st.hasKey;
      keyInput.placeholder = st.hasKey
        ? '已保存（末尾 ' + st.keyTail + '），粘贴新 Key 可替换'
        : '粘贴 TMDB API Key（API Key (v3 auth)）';
      status.textContent = '当前片源：' + st.source +
        (st.hasKey ? '（Key 末 ' + st.keyTail + '）' : '') +
        (st.error ? ' · ' + st.error : '');
    }
    function saveKey() {
      const value = keyInput.value.trim();
      if (!value) { status.textContent = '先把 Key 粘进来。'; keyInput.focus(); return; }
      MovieSource.setKey(value);
      markDirty();
      window.dispatchEvent(new Event('life:movie-source-change'));
      keyInput.value = '';
      status.textContent = '正在验证…';
      refresh();
      MovieSource.online().then(function (ok) {
        if (!box.isConnected) return;
        refresh();
        status.textContent = ok && MovieSource.provider() === 'tmdb'
          ? 'Key 有效，已切到 TMDB 中文片库。'
          : ok
            ? 'Key 没通过验证：' + (MovieSource.state().error || '网络异常') +
              '。已继续使用 Cinemeta 英文片库，确认复制的是「API Key (v3 auth)」那一串。'
            : '片源没连上：' + (MovieSource.state().error || '网络异常') + '。检查网络后再试。';
      });
    }
    box.querySelector('#movie-set-save').addEventListener('click', saveKey);
    keyInput.addEventListener('keydown', function (event) {
      if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      saveKey();
    });
    clearBtn.addEventListener('click', function () {
      MovieSource.setKey('');
      markDirty();
      window.dispatchEvent(new Event('life:movie-source-change'));
      refresh();
      status.textContent = '已清除 Key，回到 Cinemeta 英文片库。';
    });
    Array.prototype.forEach.call(box.querySelectorAll('[data-mprovider]'), function (btn) {
      btn.addEventListener('click', function () {
        if (btn.dataset.mprovider === 'tmdb' && !MovieSource.hasKey()) {
          status.textContent = 'TMDB 中文片库需要 API Key：先在下栏填写并保存。';
          keyInput.focus();
          return;
        }
        MovieSource.setProvider(btn.dataset.mprovider);
        refresh();
        window.dispatchEvent(new Event('life:movie-source-change'));
      });
    });
    refresh();
    return null;
  }

  // 食谱栏目：天聚中餐源开关 + Key（原食谱面板内的「中餐源」面板迁到这里）。
  function renderMealSettings(box) {
    box.innerHTML =
      '<section class="settings-section">' +
      '<h3>天聚数行中餐源</h3>' +
      '<label class="np-set-row"><span><b>启用中餐源</b><small>「中国」筛选 / 中文搜索改用天聚中餐源</small></span>' +
      '<input type="checkbox" id="meal-set-on"></label>' +
      '<div class="movie-keyrow">' +
      '<input id="meal-set-key" type="password" spellcheck="false" autocomplete="off" ' +
      'aria-label="天聚数行 API Key" placeholder="粘贴天聚数行 API Key（填完点别处或回车生效）">' +
      '<button type="button" class="btn btn-sm" id="meal-set-clear" hidden>清除</button>' +
      '<a class="btn btn-sm" href="https://www.tianapi.com/apiview/23" target="_blank" ' +
      'rel="noopener noreferrer">去申请 Key</a>' +
      '</div>' +
      '<p class="settings-status" id="meal-set-status" role="status" aria-live="polite"></p>' +
      '<p class="settings-hint">默认关闭——TheMealDB 国际库免 Key，中餐条目较少。开启并填入天聚数行' +
      '「菜谱查询」接口的 Key 后，「中国」筛选与中文搜索改用中餐源：菜名、食材用量、做法、小贴士全中文' +
      '（官方接口无成品图，卡片用文字占位）。免费 100 次/天，额度用尽或 Key 失效时自动回落 TheMealDB。' +
      'Key 与开关随日历 MD 文件一起保存（明文），换设备导入即恢复；分享或公开文件前请先清除。</p>' +
      '</section>';
    const onInput = box.querySelector('#meal-set-on');
    const keyInput = box.querySelector('#meal-set-key');
    const clearBtn = box.querySelector('#meal-set-clear');
    const status = box.querySelector('#meal-set-status');
    function refresh() {
      const cfg = MealSource.getTian();
      onInput.checked = cfg.on;
      if (keyInput.value !== cfg.key) keyInput.value = cfg.key;
      clearBtn.hidden = !cfg.key;
      const st = MealSource.state().tian;
      status.textContent = st.blocked
        ? '中餐源暂不可用：' + st.blocked + '（已回落 TheMealDB）'
        : cfg.on && st.configured
          ? '中餐源已启用：「中国」筛选与中文搜索走天聚中餐源。'
          : cfg.on && cfg.key
            ? 'Key 格式不对：应为 16–64 位十六进制字符，请核对后重填。'
            : '';
    }
    // Key 输入在 change（失焦 / 回车）时才提交：避免半截 Key 就发请求白耗额度。
    function apply() {
      const changed = MealSource.setTian({ key: keyInput.value.trim(), on: onInput.checked });
      refresh();
      if (changed) {
        markDirty();
        window.dispatchEvent(new Event('life:meal-source-change'));
      }
    }
    onInput.addEventListener('change', apply);
    keyInput.addEventListener('change', apply);
    clearBtn.addEventListener('click', function () {
      keyInput.value = '';
      onInput.checked = false;
      apply();
    });
    refresh();
    return null;
  }

  // 诊断栏目：采集开关（默认关）/ 详细采样 / 导出脱敏报告 / 清除本机数据。
  function renderDiagSettings(box) {
    const D = window.LifeDiag;
    if (!D) {
      box.innerHTML = '<p class="settings-hint">诊断模块未加载。</p>';
      return null;
    }
    box.innerHTML =
      '<section class="settings-section">' +
      '<h3>卡顿诊断采集</h3>' +
      '<div class="settings-auto">' +
      '<label class="settings-toggle"><input type="checkbox" role="switch" id="diag-set-on"><span>采集性能指标</span></label>' +
      '<label class="settings-toggle"><input type="checkbox" role="switch" id="diag-set-detail"><span>详细采样（记录逐条事件，上限 2000 条）</span></label>' +
      '</div>' +
      '<p class="settings-status" id="diag-set-status" role="status" aria-live="polite"></p>' +
      '<div class="settings-actions">' +
      '<button type="button" class="btn btn-sm btn-primary" id="diag-set-export">导出诊断报告</button>' +
      '<button type="button" class="btn btn-sm" id="diag-set-clear">清除诊断数据</button>' +
      '</div>' +
      '<p class="settings-hint">默认关闭，关闭态零开销。开启后只在已有路径顺手采样（让出延迟、长任务、掉帧、导入 / 播放 / 同步耗时等），' +
      '聚合指标只存本机，绝不自动上传。报告按白名单脱敏：不含日记正文、文件名、路径、URL、Key 与异常原文，可直接贴给 AI 或 issue 定位卡顿。</p>' +
      '</section>';
    const onInput = box.querySelector('#diag-set-on');
    const detailInput = box.querySelector('#diag-set-detail');
    const status = box.querySelector('#diag-set-status');
    function refresh() {
      const st = D.stats();
      onInput.checked = st.enabled;
      detailInput.checked = st.detail;
      status.textContent = st.enabled
        ? '采集中 · 本次会话 ' + st.durationMin + ' 分钟 · ' + st.marks + ' 项指标' +
          (st.detail ? ' · 明细 ' + st.events + ' 条' : '')
        : '未开启 · 不注册探针，打点为空操作';
    }
    onInput.addEventListener('change', function () {
      D.setEnabled(onInput.checked);
      if (bridgeReady()) LifeBridgeClient.call('diag_set', { on: D.enabled() });
      refresh();
    });
    detailInput.addEventListener('change', function () {
      D.setDetail(detailInput.checked);
      refresh();
    });
    box.querySelector('#diag-set-clear').addEventListener('click', function () {
      D.clear();
      refresh();
      status.textContent = '已清除本机全部诊断数据。';
    });
    box.querySelector('#diag-set-export').addEventListener('click', function () {
      const text = JSON.stringify(D.export(), null, 2);
      const name = '人生日历-诊断-' + dayStamp() + '.json';
      if (bridgeReady() && LifeBridgeClient.platform() === 'android') {
        LifeBridgeClient.exportCopy(name, text).then(function (res) {
          if (!box.isConnected) return;
          status.textContent = res && res.ok ? '已导出 ' + name
            : res && res.canceled ? '已取消导出'
              : '导出失败：' + ((res && res.error) || '未知错误');
        });
        return;
      }
      const blob = new Blob([text], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = name;
      link.style.display = 'none';
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 2000);
      status.textContent = '已导出 ' + name + '（脱敏 JSON）';
    });
    refresh();
    const timer = setInterval(function () {
      if (!box.isConnected) { clearInterval(timer); return; }
      if (D.enabled()) refresh();
    }, 2000);
    return function () { clearInterval(timer); };
  }

  /* ---------------- 快捷键（设置 →「快捷键」） ----------------
   * 导航 / 设置 / 模块唤起 / 昨天 / 明天 的全局快捷键。录制规范与花笺 / 翻译一致：
   * 必须 Ctrl / Alt / ⌘ 组合或 F1–F12，避免裸键打断输入；三方互相查重。
   * 绑定随 MD 头部「快捷键」行导出 / 导入恢复，默认全空（不写行）。 */

  const HOTKEYS_KEY = 'life.hotkeys';
  const HOTKEY_ACTIONS = [
    { id: 'back', label: '返回 / 退出当前页面', hint: '与 Esc / 安卓返回键一致，逐层退出', group: '导航' },
    { id: 'settings', label: '打开 / 关闭设置', hint: '全站设置页（日 / 月 / 年顶栏齿轮）', group: '导航' },
    { id: 'fullscreen', label: '全屏编辑模式', hint: '光标所在编辑框全屏打开，再按退出；光标不在编辑框时无反应', group: '导航' },
    { id: 'prevDay', label: '昨天', hint: '跳到前一天；不在日页面时从今天起算', group: '导航' },
    { id: 'nextDay', label: '明天', hint: '跳到后一天；不在日页面时从今天起算', group: '导航' },
    { id: 'movie', label: '打开 / 关闭找电影', hint: '找电影面板', group: '模块' },
    { id: 'music', label: '打开 / 关闭音乐', hint: '音乐面板', group: '模块' },
    { id: 'meal', label: '打开 / 关闭食谱', hint: '食谱面板', group: '模块' },
    { id: 'book', label: '打开 / 关闭读书', hint: '书架', group: '模块' },
    { id: 'expense', label: '打开 / 关闭记账', hint: '记账面板', group: '模块' },
    { id: 'plan', label: '打开 / 关闭计划', hint: '计划面板', group: '模块' },
    { id: 'world', label: '打开 / 关闭世界地图', hint: '世界地图与留学指南', group: '模块' },
    { id: 'cast', label: '打开 / 关闭互联', hint: '投屏互控与局域网枢纽', group: '模块' },
    { id: 'translate', label: '打开 / 关闭翻译', hint: '在线互译面板', group: '模块' },
    { id: 'lang', label: '打开 / 关闭语言学习', hint: '雅思词汇与日语 N2', group: '模块' },
    { id: 'notepaper', label: '打开 / 关闭花笺', hint: '便签与随手记', group: '模块' },
    { id: 'fushi', label: '打开 / 关闭 Fushi', hint: '沉浸学习 · 读查记复习', group: '模块' }
  ];
  const HOTKEY_ENTRY_SELECTORS = {
    movie: '[data-movies-open]', music: '[data-music-open]', meal: '[data-meals-open]',
    book: '[data-books-open]', expense: '[data-expense-open]', plan: '[data-plan-open]',
    world: '[data-world-open]', cast: '[data-cast-open]', translate: '[data-translate-open]',
    lang: '[data-lang-open]', notepaper: '[data-notepaper-open]', fushi: '[data-fushi-open]'
  };
  // 应用自身固定占用的组合：录制时直接拒绝，避免静默覆盖既有功能。
  const HK_RESERVED = { 'Ctrl+S': '保存文件', 'Meta+S': '保存文件' };

  // 标点键存语义名（Comma 等）：避开 MD「快捷键」行的 , 与 + 分隔符。
  const HK_PUNCT_KEYS = {
    Comma: ',', Period: '.', Slash: '/', Backslash: '\\', Semicolon: ';', Quote: "'",
    BracketLeft: '[', BracketRight: ']', Backquote: '`', Minus: '-', Equal: '='
  };
  const HK_NAMED_CODE = /^(F([1-9]|1[0-2])|Arrow(Left|Right|Up|Down)|Space|Home|End|PageUp|PageDown|Comma|Period|Slash|Backslash|Semicolon|Quote|BracketLeft|BracketRight|Backquote|Minus|Equal)$/;

  // 事件 → 规范键名：key 优先（布局语义），标点映射语义名；
  // 输入法吞键（key=Process/Dead）或 Alt 改写成组合字符时回退物理键位 code。
  function hkEventKey(event) {
    let key = event.key === ' ' ? 'Space' : (event.key || '');
    if (key.length === 1) key = key.toUpperCase();
    const code = event.code || '';
    if (/^[A-Z0-9]$/.test(key)) return key;
    if (key.length === 1) {
      for (const name in HK_PUNCT_KEYS) if (HK_PUNCT_KEYS[name] === key) return name;
    } else if (HK_NAMED_CODE.test(key)) return key;
    if (/^Key[A-Z]$/.test(code)) return code.slice(3);
    if (/^Digit[0-9]$/.test(code)) return code.slice(5);
    if (HK_NAMED_CODE.test(code)) return code;
    return key;
  }

  function hkParse(str) {
    const parts = String(str || '').split('+');
    const key = parts[parts.length - 1];
    if (!key) return null;
    return {
      ctrl: parts.indexOf('Ctrl') !== -1,
      alt: parts.indexOf('Alt') !== -1,
      shift: parts.indexOf('Shift') !== -1,
      meta: parts.indexOf('Meta') !== -1,
      key: key.length === 1 ? key.toUpperCase() : key
    };
  }

  function hkNormalize(str) {
    const hk = hkParse(str);
    if (!hk) return '';
    const isF = /^F([1-9]|1[0-2])$/.test(hk.key);
    if (!hk.ctrl && !hk.alt && !hk.meta && !isF) return '';
    if (!/^([A-Z0-9]|F([1-9]|1[0-2])|Arrow(Left|Right|Up|Down)|Space|Home|End|PageUp|PageDown|Comma|Period|Slash|Backslash|Semicolon|Quote|BracketLeft|BracketRight|Backquote|Minus|Equal)$/.test(hk.key)) return '';
    const parts = [];
    if (hk.ctrl) parts.push('Ctrl');
    if (hk.alt) parts.push('Alt');
    if (hk.shift) parts.push('Shift');
    if (hk.meta) parts.push('Meta');
    parts.push(hk.key);
    return parts.join('+');
  }

  function hkLabel(str) {
    return String(str || '').split('+').map(function (part) {
      if (part === 'Meta') return '⌘';
      return HK_PUNCT_KEYS[part] || part;
    }).join(' + ');
  }

  function hkMatch(event, hk) {
    return hkEventKey(event) === hk.key && !!event.ctrlKey === hk.ctrl && !!event.altKey === hk.alt &&
      !!event.shiftKey === hk.shift && !!event.metaKey === hk.meta;
  }

  let hotkeyMap = {};
  try {
    const stored = JSON.parse(localStorage.getItem(HOTKEYS_KEY) || '{}');
    if (stored && typeof stored === 'object') {
      HOTKEY_ACTIONS.forEach(function (a) {
        const combo = hkNormalize(stored[a.id]);
        if (combo) hotkeyMap[a.id] = combo;
      });
    }
  } catch (err) { /* 隐私模式沿用空绑定 */ }

  function persistHotkeys() {
    try { localStorage.setItem(HOTKEYS_KEY, JSON.stringify(hotkeyMap)); } catch (err) { /* 本次会话仍生效 */ }
  }

  function serializeHotkeys() {
    return HOTKEY_ACTIONS.filter(function (a) { return hotkeyMap[a.id]; })
      .map(function (a) { return a.id + '=' + hotkeyMap[a.id]; }).join(',');
  }

  function parseHotkeysLine(line) {
    const map = {};
    const used = {};
    let any = false;
    String(line || '').split(',').forEach(function (pair) {
      const eq = pair.indexOf('=');
      if (eq <= 0) return;
      const id = pair.slice(0, eq);
      const combo = hkNormalize(pair.slice(eq + 1));
      const known = HOTKEY_ACTIONS.some(function (a) { return a.id === id; });
      if (!known || !combo || used[combo]) return;
      map[id] = combo;
      used[combo] = true;
      any = true;
    });
    return any ? map : null;
  }

  // MD 导入恢复：只改本机，不置脏（避免导入后立即产生一次无意义推送）。
  function restoreHotkeys(map) {
    hotkeyMap = map || {};
    persistHotkeys();
  }

  // 冲突返回占用方名称，供本栏目与花笺 / 翻译录制共用。
  function hotkeyConflict(combo, exceptId) {
    for (let i = 0; i < HOTKEY_ACTIONS.length; i += 1) {
      const a = HOTKEY_ACTIONS[i];
      if (a.id !== exceptId && hotkeyMap[a.id] === combo) return '快捷键「' + a.label + '」';
    }
    if (window.LifeNotepaper && LifeNotepaper.getHotkey && LifeNotepaper.getHotkey() === combo) return '花笺悬浮卡片快捷键';
    if (window.LifeTranslate && LifeTranslate.getHotkey && LifeTranslate.getHotkey() === combo) return '翻译悬浮卡片快捷键';
    return '';
  }
  window.__lifeHotkeyOwner = function (combo) { return hotkeyConflict(combo, null); };

  function setHotkeyBinding(id, combo) {
    if (combo) {
      if (HK_RESERVED[combo]) return '该组合已用于' + HK_RESERVED[combo] + '，请换一个。';
      const owner = hotkeyConflict(combo, id);
      if (owner) return '与' + owner + '冲突，请换一个组合。';
      hotkeyMap[id] = combo;
    } else {
      delete hotkeyMap[id];
    }
    persistHotkeys();
    markDirty();
    return '';
  }

  function hotkeyBaseDay() {
    const route = parseRoute();
    if (route.level === 'day') return { y: route.y, m: route.m, d: route.d };
    const t = new Date();
    return { y: t.getFullYear(), m: t.getMonth() + 1, d: t.getDate() };
  }

  // 模块面板识别：记账日 / 月 / 年面板是裸 expense-modal（无附加类）。
  const HOTKEY_MODAL_SELECTORS = {
    movie: '.movie-modal:not(.music-modal):not(.book-modal):not(.meal-modal)',
    music: '.music-modal', meal: '.meal-modal', book: '.book-modal', plan: '.plan-modal:not(.graph-modal)',
    world: '.world-modal', cast: '.cast-modal', translate: '.tr-modal',
    lang: '.lang-modal', notepaper: '.np-modal', fushi: '.fushi-modal'
  };
  function hotkeyModalFor(id) {
    if (id === 'expense') {
      const all = document.querySelectorAll('.expense-modal');
      for (let i = 0; i < all.length; i += 1) if (all[i].classList.length === 1) return all[i];
      return null;
    }
    const sel = HOTKEY_MODAL_SELECTORS[id];
    return sel ? document.querySelector(sel) : null;
  }

  // 真实关闭一个面板：优先模块自挂的 __hkClose（与 × 同一套落盘 / 确认），
  // 兜底点关闭按钮；返回 false 表示用户在确认框里取消，面板仍在。
  function hkDismiss(el) {
    if (typeof el.__hkClose === 'function') el.__hkClose();
    else {
      const btn = el.querySelector('.expense-close');
      if (btn) btn.click();
    }
    return !el.isConnected;
  }

  // 从最上层往下逐个真实关闭全部浮层；任一确认被取消即停止（不强关、不丢草稿）。
  function hkClearBlockers() {
    if (window.LifeTranslate && LifeTranslate.dismissCard()) { /* 悬浮翻译卡先收 */ }
    const npFloat = document.querySelector('.np-card-float');
    if (npFloat) {
      const npFloatClose = npFloat.querySelector('[data-card-close]');
      if (npFloatClose) npFloatClose.click();
    }
    const syncPanel = document.querySelector('.local-sync-overlay');
    if (syncPanel) {
      const syncClose = syncPanel.querySelector('[data-sync-close]');
      if (syncClose) syncClose.click();
    }
    if (window.MusicPlayerUI && MusicPlayerUI.isPlayerOpen()) MusicPlayerUI.closePlayer();
    const lightbox = document.querySelector('.img-lightbox');
    if (lightbox) {
      const lbClose = lightbox.querySelector('.img-lightbox-close');
      if (lbClose) lbClose.click();
    }
    for (let guard = 0; guard < 8; guard += 1) {
      const modals = document.querySelectorAll('.expense-modal');
      if (!modals.length) return true;
      const top = modals[modals.length - 1];
      // 图谱自挂真实关闭（含落盘），避免兜底点到逐层 back。
      if (top.classList.contains('graph-modal') && top.__graphClose) top.__graphClose();
      else if (!hkDismiss(top)) return false;
      if (top.isConnected) return false;
    }
    return !document.querySelector('.expense-modal');
  }

  function runHotkeyAction(id) {
    if (id === 'back') { window.__lifeBack(); return; }
    if (id === 'settings') {
      const sm = document.querySelector('.settings-modal');
      if (sm) { const c = sm.querySelector('.expense-close'); if (c) c.click(); }
      else openSettings();
      return;
    }
    if (id === 'fullscreen') { toggleFullscreenEdit(); return; }
    if (id === 'prevDay' || id === 'nextDay') {
      const base = hotkeyBaseDay();
      const next = shiftDay(base.y, base.m, base.d, id === 'prevDay' ? -1 : 1);
      if (next) location.hash = '#/' + next.y + '/' + next.m + '/' + next.d;
      return;
    }
    // 模块开关：已打开 → 真实关闭退出（草稿落盘 / 未保存确认与点 × 一致）；
    // 被其它面板占屏 → 先逐个真实关闭（用户取消放弃草稿则中止），再打开目标。
    if (hotkeyModalFor(id)) { hkClearBlockers(); return; }
    if (document.querySelector('.expense-modal') && !hkClearBlockers()) return;
    // 优先点当前页面的入口按钮：日 / 月 / 年各自的入口语义（清单范围等）保持一致。
    const sel = HOTKEY_ENTRY_SELECTORS[id];
    const btn = sel ? app.querySelector(sel) : null;
    if (btn) { btn.click(); return; }
    const base = hotkeyBaseDay();
    if (id === 'movie') openMovieModal(base.y, base.m, base.d, '');
    else if (id === 'music') openMusicModal(base.y, base.m, base.d, '');
    else if (id === 'meal') openRecipeModal(base.y, base.m, base.d, '');
    else if (id === 'expense') openExpenseModal(base.y, base.m, base.d);
    else if (id === 'book') openBookModal('');
    else if (id === 'plan') openPlanModal();
    else if (id === 'world' && window.WorldMap) WorldMap.open();
    else if (id === 'cast' && window.Cast) Cast.open();
    else if (id === 'translate' && window.LifeTranslate) LifeTranslate.open();
    else if (id === 'lang' && window.LangStudy) LangStudy.open();
    else if (id === 'notepaper' && window.LifeNotepaper) LifeNotepaper.open();
    else if (id === 'fushi') {
      ensureFushiLoaded().then(function () {
        window.LifeFushi.open();
      }).catch(function (err) { setNotice(err.message || 'Fushi 模块加载失败', true); });
    }
  }

  function onGlobalHotkey(event) {
    if (event.isComposing || event.repeat || event.defaultPrevented) return;
    // 录制中（本栏目 / 花笺 / 翻译 / 互联）：按键归录制方，不触发动作。
    if (document.querySelector('.is-recording')) return;
    const act = document.activeElement;
    if (act && act.classList && act.classList.contains('cast-custom-rec')) return;
    for (let i = 0; i < HOTKEY_ACTIONS.length; i += 1) {
      const combo = hotkeyMap[HOTKEY_ACTIONS[i].id];
      if (!combo) continue;
      const hk = hkParse(combo);
      if (hk && hkMatch(event, hk)) {
        event.preventDefault();
        event.stopImmediatePropagation();
        runHotkeyAction(HOTKEY_ACTIONS[i].id);
        return;
      }
    }
  }

  function renderHotkeySettings(box) {
    box.innerHTML = '<p class="settings-status" id="hk-set-status" role="status" aria-live="polite"></p>' +
      ['导航', '模块'].map(function (group) {
      return '<section class="settings-section">' +
        '<h3>' + (group === '导航' ? '导航与页面' : '模块入口') + '</h3>' +
        HOTKEY_ACTIONS.filter(function (a) { return a.group === group; }).map(function (a) {
          return '<div class="np-set-row"><span><b>' + a.label + '</b><small>' + a.hint + '</small></span>' +
            '<span class="hk-row"><kbd class="hk-label" data-hk-label="' + a.id + '"></kbd>' +
            '<button type="button" class="btn btn-sm np-hotkey" data-hk-record="' + a.id + '">录制</button>' +
            '<button type="button" class="btn btn-sm" data-hk-clear="' + a.id + '" hidden>清除</button></span></div>';
        }).join('') + '</section>';
    }).join('') +
      '<p class="settings-hint">模块快捷键是开关：按一下打开，再按一下退出（草稿自动保存，与点 × 一致）。' +
      '点「录制」后按下新组合键（Esc 取消）：须带 Ctrl / Alt / ⌘，或用 F1–F12，' +
      '支持字母、数字、标点（, . / ; - = [ ] 等）、方向键与 Space / Home / End / PageUp / PageDown；与花笺 / 翻译快捷键自动查重。' +
      'Ctrl+S 保留给保存文件；浏览器自身保留的组合（如 Ctrl+W / Ctrl+T）无法被网页接管。' +
      '绑定随日历 MD 文件保存并同步，换设备导入即恢复。</p>';
    const status = box.querySelector('#hk-set-status');
    function setStatus(msg, isError) {
      status.textContent = msg;
      status.classList.toggle('is-error', !!isError);
    }
    let recordingId = null;
    let recordBtn = null;
    function refresh() {
      HOTKEY_ACTIONS.forEach(function (a) {
        const combo = hotkeyMap[a.id] || '';
        box.querySelector('[data-hk-label="' + a.id + '"]').textContent = combo ? hkLabel(combo) : '未设置';
        box.querySelector('[data-hk-clear="' + a.id + '"]').hidden = !combo;
      });
    }
    function stopRecord() {
      if (recordBtn) { recordBtn.classList.remove('is-recording'); recordBtn.textContent = '录制'; }
      recordingId = null;
      recordBtn = null;
      document.removeEventListener('keydown', onRecordKey, true);
    }
    function onRecordKey(event) {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.key === 'Escape') { stopRecord(); setStatus('已取消录制。'); return; }
      if (/^(Control|Alt|Shift|Meta)$/.test(event.key)) return;
      if (/^(Control|Alt|Shift|Meta)(Left|Right)?$/.test(event.code || '')) return;
      const parts = [];
      if (event.ctrlKey) parts.push('Ctrl');
      if (event.altKey) parts.push('Alt');
      if (event.shiftKey) parts.push('Shift');
      if (event.metaKey) parts.push('Meta');
      parts.push(hkEventKey(event));
      const combo = hkNormalize(parts.join('+'));
      if (!combo) {
        setStatus('请用 Ctrl / Alt / ⌘ 组合键，或 F1–F12 功能键，避免打断正常输入。', true);
        return;
      }
      const err = setHotkeyBinding(recordingId, combo);
      if (err) { setStatus(err, true); return; }
      stopRecord();
      refresh();
      setStatus('已绑定 ' + hkLabel(combo) + '。');
    }
    Array.prototype.forEach.call(box.querySelectorAll('[data-hk-record]'), function (btn) {
      btn.addEventListener('click', function () {
        if (recordingId === btn.dataset.hkRecord) { stopRecord(); setStatus(''); return; }
        stopRecord();
        recordingId = btn.dataset.hkRecord;
        recordBtn = btn;
        btn.classList.add('is-recording');
        btn.textContent = '按下新快捷键…';
        setStatus('按下新的组合键（Esc 取消）。');
        document.addEventListener('keydown', onRecordKey, true);
      });
    });
    Array.prototype.forEach.call(box.querySelectorAll('[data-hk-clear]'), function (btn) {
      btn.addEventListener('click', function () {
        stopRecord();
        setHotkeyBinding(btn.dataset.hkClear, '');
        refresh();
        setStatus('已清除。');
      });
    });
    refresh();
    return stopRecord;
  }

  /* ---------------- 编辑框偏好（设置 →「编辑」） ----------------
   * 打字机模式：光标所在块滚动到编辑框垂直中部（Typora 语义）；
   * 专注模式：当前段落以外的块淡化，失焦恢复。作用于全站 Vditor IR 编辑框
   * （日 / 月 / 年记录、全屏记录、计划、花笺）与兜底 textarea。
   * 底色 / 字色 / 透明度随 MD「编辑偏好」行同步；背景图只存本机。 */

  const EDITOR_BG_KEY = 'life.editor.bg';
  let editorBgImage = '';

  function loadEditorBg() {
    try { editorBgImage = localStorage.getItem(EDITOR_BG_KEY) || ''; } catch (err) { /* 隐私模式 */ }
  }

  function editorPrefsSig() {
    const p = state.editorPrefs;
    const parts = [];
    if (p.typewriter) parts.push('typewriter=1');
    if (p.focus) parts.push('focus=1');
    if (p.bg) parts.push('bg=' + p.bg);
    if (p.text) parts.push('text=' + p.text);
    if (p.opacity !== 30) parts.push('opacity=' + p.opacity);
    return parts.join(',');
  }

  function parseEditorPrefsLine(line) {
    const prefs = { typewriter: false, focus: false, bg: '', text: '', opacity: 30 };
    let any = false;
    String(line || '').split(',').forEach(function (pair) {
      const eq = pair.indexOf('=');
      if (eq <= 0) return;
      const k = pair.slice(0, eq);
      const v = pair.slice(eq + 1);
      if (k === 'typewriter' && v === '1') { prefs.typewriter = true; any = true; }
      else if (k === 'focus' && v === '1') { prefs.focus = true; any = true; }
      else if ((k === 'bg' || k === 'text') && /^#[0-9a-f]{6}$/.test(v)) { prefs[k] = v; any = true; }
      else if (k === 'opacity' && /^\d{1,3}$/.test(v) && Number(v) <= 100) { prefs.opacity = Number(v); any = true; }
    });
    return any ? prefs : null;
  }

  function initEditorModes(host) {
    const pre = host.querySelector('.vditor-ir pre.vditor-reset');
    if (!pre) return;
    if (state.editorPrefs.typewriter) {
      // 底部补半个视口的滚动余量：最后一行也能停在中部。
      pre.style.setProperty('padding-bottom', Math.max(0, Math.round(pre.clientHeight / 2)) + 'px', 'important');
    } else {
      pre.style.removeProperty('padding-bottom');
    }
  }

  function editorCaretBlock(pre) {
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount) return null;
    let n = sel.getRangeAt(0).startContainer;
    if (!pre.contains(n)) return null;
    while (n && n.parentElement !== pre) n = n.parentElement;
    return n && n.nodeType === 1 ? n : null;
  }

  function clearEditorFocus(host) {
    const pre = host.querySelector('.vditor-ir pre.vditor-reset');
    if (!pre) return;
    pre.classList.remove('ed-focus');
    const cur = pre.querySelector('.ed-focus-cur');
    if (cur) cur.classList.remove('ed-focus-cur');
  }

  function updateEditorModes(host) {
    const pre = host.querySelector('.vditor-ir pre.vditor-reset');
    if (!pre) return;
    const p = state.editorPrefs;
    const block = editorCaretBlock(pre);
    if (p.focus && block) {
      pre.classList.add('ed-focus');
      Array.prototype.forEach.call(pre.children, function (child) {
        child.classList.toggle('ed-focus-cur', child === block);
      });
    } else {
      clearEditorFocus(host);
    }
    if (p.typewriter && block && pre.scrollHeight > pre.clientHeight + 4) {
      const top = block.getBoundingClientRect().top - pre.getBoundingClientRect().top + pre.scrollTop;
      const target = Math.max(0, top - (pre.clientHeight - block.offsetHeight) / 2);
      if (Math.abs(pre.scrollTop - target) > 2) pre.scrollTop = target;
    }
  }

  function applyEditorPrefs() {
    const p = state.editorPrefs;
    const root = document.documentElement;
    root.classList.toggle('ed-custom', !!(p.bg || editorBgImage));
    root.classList.toggle('ed-custom-text', !!p.text);
    root.style.setProperty('--ed-bg', p.bg || 'transparent');
    root.style.setProperty('--ed-text', p.text || 'inherit');
    root.style.setProperty('--ed-bg-image', editorBgImage ? 'url("' + editorBgImage + '")' : 'none');
    root.style.setProperty('--ed-bg-opacity', String(p.opacity / 100));
    Array.prototype.forEach.call(document.querySelectorAll('.vditor-host'), function (host) {
      initEditorModes(host);
      if (!p.focus) clearEditorFocus(host);
    });
  }

  function renderEditorSettings(box) {
    box.innerHTML =
      '<section class="settings-section">' +
      '<h3>编辑模式</h3>' +
      '<div class="settings-auto">' +
      '<label class="settings-toggle"><input type="checkbox" role="switch" id="ed-set-typewriter"><span>打字机模式（光标行始终滚动到编辑框中部）</span></label>' +
      '<label class="settings-toggle"><input type="checkbox" role="switch" id="ed-set-focus"><span>专注模式（淡化当前段落以外的内容，失焦恢复）</span></label>' +
      '</div>' +
      '<p class="settings-hint">作用于全站 Markdown 编辑框：日 / 月 / 年记录、全屏记录、计划与花笺正文。</p>' +
      '</section>' +
      '<section class="settings-section">' +
      '<h3>编辑框配色</h3>' +
      '<div class="np-set-row"><span><b>背景颜色</b><small>纯色背景；「跟随主题」恢复默认纸面</small></span>' +
      '<span class="hk-row"><input type="color" id="ed-set-bg" aria-label="编辑框背景颜色">' +
      '<button type="button" class="btn btn-sm" id="ed-set-bg-reset">跟随主题</button></span></div>' +
      '<div class="np-set-row"><span><b>字体颜色</b><small>编辑正文颜色；「跟随主题」恢复默认墨色</small></span>' +
      '<span class="hk-row"><input type="color" id="ed-set-text" aria-label="编辑框字体颜色">' +
      '<button type="button" class="btn btn-sm" id="ed-set-text-reset">跟随主题</button></span></div>' +
      '</section>' +
      '<section class="settings-section">' +
      '<h3>自定义背景图</h3>' +
      '<div class="settings-actions">' +
      '<button type="button" class="btn btn-sm" id="ed-set-img">选择背景图片</button>' +
      '<input type="file" id="ed-set-img-file" accept="image/*" hidden>' +
      '<button type="button" class="btn btn-sm" id="ed-set-img-clear" hidden>移除图片</button>' +
      '</div>' +
      '<div class="np-set-row"><span><b>背景图透明度</b><small>越低越淡，文字越清晰</small></span>' +
      '<span class="np-set-font"><input type="range" min="0" max="100" step="5" id="ed-set-opacity" aria-label="背景图透明度">' +
      '<output id="ed-set-opacity-out"></output></span></div>' +
      '<p class="settings-status" id="ed-set-status" role="status" aria-live="polite"></p>' +
      '<p class="settings-hint">图片自动压缩后只存本机（与自定义字体同策略），不随 MD 同步，换设备需重新选择；' +
      '模式开关、颜色与透明度随日历 MD 文件保存并同步。背景图衬在文字下方，建议透明度 20–40%。</p>' +
      '</section>';
    const tw = box.querySelector('#ed-set-typewriter');
    const fc = box.querySelector('#ed-set-focus');
    const bgInput = box.querySelector('#ed-set-bg');
    const textInput = box.querySelector('#ed-set-text');
    const opacity = box.querySelector('#ed-set-opacity');
    const opacityOut = box.querySelector('#ed-set-opacity-out');
    const imgBtn = box.querySelector('#ed-set-img');
    const imgFile = box.querySelector('#ed-set-img-file');
    const imgClear = box.querySelector('#ed-set-img-clear');
    const status = box.querySelector('#ed-set-status');
    function refresh() {
      const p = state.editorPrefs;
      tw.checked = p.typewriter;
      fc.checked = p.focus;
      bgInput.value = p.bg || '#ffffff';
      textInput.value = p.text || '#333333';
      opacity.value = String(p.opacity);
      opacity.disabled = !editorBgImage;
      opacityOut.textContent = p.opacity + '%';
      imgClear.hidden = !editorBgImage;
    }
    tw.addEventListener('change', function () {
      state.editorPrefs.typewriter = tw.checked;
      applyEditorPrefs();
      markDirty();
    });
    fc.addEventListener('change', function () {
      state.editorPrefs.focus = fc.checked;
      applyEditorPrefs();
      markDirty();
    });
    // 拖动取色实时预览（不置脏），选定 / 关闭时落盘——与主题色取色器同节奏。
    bgInput.addEventListener('input', function () {
      state.editorPrefs.bg = bgInput.value;
      applyEditorPrefs();
    });
    bgInput.addEventListener('change', function () {
      state.editorPrefs.bg = bgInput.value;
      applyEditorPrefs();
      markDirty();
    });
    textInput.addEventListener('input', function () {
      state.editorPrefs.text = textInput.value;
      applyEditorPrefs();
    });
    textInput.addEventListener('change', function () {
      state.editorPrefs.text = textInput.value;
      applyEditorPrefs();
      markDirty();
    });
    box.querySelector('#ed-set-bg-reset').addEventListener('click', function () {
      state.editorPrefs.bg = '';
      applyEditorPrefs();
      markDirty();
      refresh();
    });
    box.querySelector('#ed-set-text-reset').addEventListener('click', function () {
      state.editorPrefs.text = '';
      applyEditorPrefs();
      markDirty();
      refresh();
    });
    opacity.addEventListener('input', function () {
      state.editorPrefs.opacity = Number(opacity.value);
      opacityOut.textContent = opacity.value + '%';
      applyEditorPrefs();
    });
    opacity.addEventListener('change', function () {
      state.editorPrefs.opacity = Number(opacity.value);
      applyEditorPrefs();
      markDirty();
    });
    imgBtn.addEventListener('click', function () { imgFile.click(); });
    imgFile.addEventListener('change', function () {
      const file = imgFile.files && imgFile.files[0];
      imgFile.value = '';
      if (!file) return;
      status.textContent = '正在压缩图片…';
      compressImageBlob(file).then(function (blob) {
        if (!box.isConnected) return;
        if (blob.size > 2 * 1024 * 1024) {
          status.textContent = '图片压缩后仍超过 2MB，请换一张小一点的。';
          return;
        }
        const reader = new FileReader();
        reader.onload = function () {
          if (!box.isConnected) return;
          const dataUrl = String(reader.result || '');
          try {
            localStorage.setItem(EDITOR_BG_KEY, dataUrl);
          } catch (err) {
            status.textContent = '本机存储空间不足，背景图未保存；请换一张更小的图片。';
            return;
          }
          editorBgImage = dataUrl;
          applyEditorPrefs();
          refresh();
          status.textContent = '背景图已设置（只存本机）。';
        };
        reader.onerror = function () {
          if (box.isConnected) status.textContent = '图片读取失败，请重试。';
        };
        reader.readAsDataURL(blob);
      }).catch(function () {
        if (box.isConnected) status.textContent = '图片处理失败，请换一张试试。';
      });
    });
    imgClear.addEventListener('click', function () {
      editorBgImage = '';
      try { localStorage.removeItem(EDITOR_BG_KEY); } catch (err) { /* 隐私模式 */ }
      applyEditorPrefs();
      refresh();
      status.textContent = '已移除背景图。';
    });
    refresh();
    status.textContent = editorBgImage ? '已设置背景图（本机）。' : '未设置背景图。';
    return null;
  }

  // 行式日志（仿 Velopack 共享日志）：只推慢事件 / 失败，经桥写本机 diag.log（1MB 轮转）。
  function diagLogLine(rec) {
    const d = new Date();
    const stamp = pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
    let line = '[' + stamp + '] [mark] ' + rec.name + ' ' + Math.round(rec.ms) + 'ms';
    if (rec.extra) {
      Object.keys(rec.extra).forEach(function (key) { line += ' ' + key + '=' + rec.extra[key]; });
    }
    return line;
  }

  function openSettings() {
    if (document.querySelector('.settings-modal')) return;
    const overlay = document.createElement('div');
    overlay.className = 'expense-modal settings-modal';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'settings-title');
    overlay.innerHTML =
      '<div class="expense-sheet settings-sheet">' +
      '<div class="settings-top">' +
      '<h2 id="settings-title">设置</h2>' +
      '<button type="button" class="expense-close" aria-label="关闭设置">×</button>' +
      '</div>' +
      '<div class="settings-body">' +
      '<nav class="settings-nav" role="tablist" aria-label="设置分类">' +
      ['应用', '模块'].map(function (group) {
        return '<p class="settings-nav-group">' + group + '</p>' +
          SETTINGS_TABS.filter(function (tab) { return tab.group === group; }).map(function (tab) {
            return '<button type="button" class="settings-nav-item" role="tab" id="settings-tab-' + tab.id +
              '" data-tab="' + tab.id + '" aria-selected="' + (tab.id === 'general') +
              '" aria-controls="settings-panel-' + tab.id + '">' +
              '<span class="settings-nav-icon">' + SETTINGS_ICONS[tab.id] + '</span>' +
              '<span class="settings-nav-text"><b>' + tab.label + '</b><small>' + tab.desc + '</small></span>' +
              '</button>';
          }).join('');
      }).join('') +
      '</nav>' +
      '<div class="settings-content">' +
      '<div class="settings-page-head">' +
      '<button type="button" class="settings-back" aria-label="返回设置分类">‹</button>' +
      '<h3 id="settings-page-title">通用</h3>' +
      '</div>' +
      '<div class="settings-tabpanel" role="tabpanel" id="settings-panel-general" data-tabpanel="general" aria-labelledby="settings-tab-general">' +
      '<section class="settings-section">' +
      '<h3>数据文件</h3>' +
      '<p class="settings-status" id="settings-file-status" role="status" aria-live="polite"></p>' +
      '<div class="settings-actions">' +
      '<button type="button" class="btn btn-sm btn-primary" id="settings-saveas"' +
      (supportsFsa || bridgeReady() ? '' : ' hidden') + '>选择保存位置</button>' +
      '<button type="button" class="btn btn-sm" id="settings-open">打开 MD</button>' +
      '<button type="button" class="btn btn-sm" id="settings-export">导出副本</button>' +
      '<button type="button" class="btn btn-sm" id="settings-reconnect" hidden>恢复同步</button>' +
      '</div>' +
      '<p class="settings-hint">选好保存位置后，编辑会自动写入该 MD 文件；也可以把 .md 文件直接拖进页面导入。</p>' +
      '</section>' +
      '<section class="settings-section">' +
      '<h3>图片附件</h3>' +
      '<p class="settings-status" id="settings-assets-status"></p>' +
      '<div class="settings-actions">' +
      '<button type="button" class="btn btn-sm" id="settings-assets-migrate">外置内嵌图片</button>' +
      '</div>' +
      '<p class="settings-hint">新插入的图片自动压缩后存进「' + esc(assetsDirName()) + '」附件文件夹，MD 里只留引用；旧文件里的大内嵌图可一键外置瘦身。导出副本仍是自包含单文件。</p>' +
      '</section>' +
      '<section class="settings-section">' +
      '<h3>生日与日历范围</h3>' +
      '<p class="settings-status" id="settings-birthday-status"></p>' +
      '<div class="settings-actions">' +
      '<button type="button" class="btn btn-sm" id="settings-birthday">' +
      (state.birthday ? '修改生日' : '设置生日') + '</button>' +
      '</div>' +
      '<p class="settings-hint">支持阳历 / 阴历生日，日历从生日那天开始，到 100 岁生日那年；每年的生日与年龄自动换算标注，修改生日不会改动已写下的记录。</p>' +
      '</section>' +
      '<section class="settings-section">' +
      '<h3>云端同步</h3>' +
      '<p class="settings-status" id="settings-cloud-status"></p>' +
      '<div class="settings-actions">' +
      '<button type="button" class="btn btn-sm" id="settings-cloud">连接云端同步</button>' +
      '<button type="button" class="btn btn-sm" id="settings-cloud-push">立即推送到云端</button>' +
      '<button type="button" class="btn btn-sm" id="settings-cloud-pull">立即从云端拉取</button>' +
      '</div>' +
      '<div class="settings-auto">' +
      '<label class="settings-toggle"><input type="checkbox" role="switch" id="settings-auto-push"><span>自动推送到云端</span></label>' +
      '<label class="settings-toggle"><input type="checkbox" role="switch" id="settings-auto-pull"><span>自动从云端拉取</span></label>' +
      '</div>' +
      '<p class="settings-hint">日历同时写进你自己的 GitHub 私有仓库。自动推送：编辑停止约 8 秒后推送；自动拉取：打开页面 / 切回标签页时拉取。关闭后改为全手动，随时用上面两个按钮同步。开关只保存在本机，不随文件同步。</p>' +
      '</section>' +
      (bridgeReady() ?
        '<section class="settings-section">' +
        '<h3>软件更新</h3>' +
        '<p class="settings-status" id="settings-update-status" role="status" aria-live="polite"></p>' +
        '<div class="settings-actions">' +
        '<button type="button" class="btn btn-sm" id="settings-update-check">检查更新</button>' +
        '<button type="button" class="btn btn-sm btn-primary" id="settings-update-apply" hidden>更新到最新版</button>' +
        '</div>' +
        '<p class="settings-hint">运行期间会自动检查新版本，无需重启；发现后可立即更新，也可以稍后在这里更新。</p>' +
        '</section>' : '') +
      '</div>' +
      '<div class="settings-tabpanel" role="tabpanel" id="settings-panel-appearance" data-tabpanel="appearance" aria-labelledby="settings-tab-appearance" hidden>' +
      '<section class="settings-section">' +
      '<h3>主题色</h3>' +
      '<div id="settings-theme-mount"></div>' +
      '<p class="settings-hint">点色块即全站换色；「+」取色器选任意颜色，自动收进颜色圈（右键 / 长按删除）。主题色与自定义色板随日历 MD 文件保存并同步。</p>' +
      '</section>' +
      '<section class="settings-section">' +
      '<h3>界面字体</h3>' +
      '<div class="settings-actions font-options" role="group" aria-label="选择界面字体">' +
      fontOptionsHtml() +
      '</div>' +
      '<div class="settings-actions">' +
      '<button type="button" class="btn btn-sm" id="settings-font-import">导入字体文件</button>' +
      '<input type="file" id="settings-font-file" accept=".ttf,.otf,.woff,.woff2" multiple hidden>' +
      '</div>' +
      '<p class="settings-status" id="settings-font-status" hidden></p>' +
      '<p class="settings-hint">整站正文与标题跟随所选字体，按钮文字即实际效果。内置字体全部系统自带，零下载零联网；也可以导入自己的 ttf / otf / woff / woff2 字体文件（只存本机，点字体右侧 × 删除）。选择随 MD 文件保存；自定义字体的文件本身不随 MD 同步，换设备需重新导入字体文件。</p>' +
      '</section>' +
      '</div>' +
      SETTINGS_TABS.slice(2).map(function (tab) {
        return '<div class="settings-tabpanel" role="tabpanel" id="settings-panel-' + tab.id +
          '" data-tabpanel="' + tab.id + '" aria-labelledby="settings-tab-' + tab.id + '" hidden>' +
          '<div class="settings-module" data-module="' + tab.id + '"></div></div>';
      }).join('') +
      '</div>' +
      '</div>' +
      '</div>';
    document.body.appendChild(overlay);
    document.body.classList.add('modal-open');
    refreshSettingsStatus();
    const pageTitle = overlay.querySelector('#settings-page-title');
    const content = overlay.querySelector('.settings-content');

    // 模块栏目渲染器：返回清理函数（切栏目 / 关设置时调用，收尾录制等全局监听）。
    const moduleRenderers = {
      notepaper: function (box) { return window.LifeNotepaper ? LifeNotepaper.renderSettingsPanel(box) : null; },
      translate: function (box) { return window.LifeTranslate ? LifeTranslate.renderSettingsPanel(box) : null; },
      lang: function (box) { return window.LangStudy ? LangStudy.renderSettingsPanel(box) : null; },
      movie: renderMovieSettings,
      meal: renderMealSettings,
      world: function (box) { return window.WorldMap ? WorldMap.renderSettingsPanel(box) : null; },
      book: function (box) { return window.BookReader ? BookReader.renderSettingsPanel(box) : null; },
      cast: function (box) { return window.Cast ? Cast.renderSettingsPanel(box) : null; },
      fushi: function (box) {
        // Fushi 模块懒加载：栏目首次打开时注入脚本再渲染；切走时作废未完成的加载。
        let cancelled = false;
        let cleanup = null;
        box.innerHTML = '<p class="settings-hint">正在加载 Fushi 设置…</p>';
        ensureFushiLoaded().then(function () {
          if (cancelled) return;
          cleanup = window.LifeFushi.renderSettingsPanel(box) || null;
        }).catch(function () {
          if (!cancelled) box.innerHTML = '<p class="settings-hint">Fushi 设置加载失败，请重新打开本栏目重试。</p>';
        });
        return function () { cancelled = true; if (cleanup) cleanup(); };
      },
      diag: renderDiagSettings,
      hotkeys: renderHotkeySettings,
      editor: renderEditorSettings
    };
    const themePark = document.getElementById('themePark');
    const themeNode = themePark.querySelector('.theme');
    const themeMount = overlay.querySelector('#settings-theme-mount');
    let moduleCleanup = null;

    function showTab(id) {
      if (moduleCleanup) { moduleCleanup(); moduleCleanup = null; }
      Array.prototype.forEach.call(overlay.querySelectorAll('[data-tab]'), function (btn) {
        const on = btn.dataset.tab === id;
        btn.setAttribute('aria-selected', String(on));
        btn.tabIndex = on ? 0 : -1;
      });
      Array.prototype.forEach.call(overlay.querySelectorAll('[data-tabpanel]'), function (panel) {
        panel.hidden = panel.dataset.tabpanel !== id;
      });
      const tab = SETTINGS_TABS.find(function (t) { return t.id === id; });
      pageTitle.textContent = tab ? tab.label : '';
      overlay.classList.add('is-detail');
      content.scrollTop = 0;
      // 主题色控件整体挂进「外观」栏目（事件绑定不变）；离开时收回停靠区。
      if (id === 'appearance') {
        themeMount.appendChild(themeNode);
      } else if (themeNode.parentNode === themeMount) {
        closeColorPanel();
        themePark.appendChild(themeNode);
      }
      const renderer = moduleRenderers[id];
      if (renderer) {
        const box = overlay.querySelector('[data-module="' + id + '"]');
        box.innerHTML = '';
        moduleCleanup = renderer(box) || null;
      }
      refreshSettingsStatus();
    }

    // 手机：打开即进「通用」详情（列表⇄详情单页切换）；桌面双栏常驻。
    showTab('general');

    function close() {
      if (!overlay.isConnected) return;
      if (moduleCleanup) { moduleCleanup(); moduleCleanup = null; }
      if (themeNode.parentNode === themeMount) {
        closeColorPanel();
        themePark.appendChild(themeNode);
      }
      overlay.remove();
      fontGroupRefresh = null;
      if (!document.querySelector('.expense-modal')) {
        document.body.classList.remove('modal-open');
      }
      document.removeEventListener('keydown', onKey, true);
      window.removeEventListener('hashchange', close);
    }

    function onKey(event) {
      if (event.key !== 'Escape') return;
      // 模块快捷键录制中（花笺 / 翻译）：Esc 只取消录制，不关设置页。
      // 本监听先于模块录制监听注册，须放行让录制方收尾。
      if (overlay.querySelector('.is-recording')) return;
      // capture 抢在全局返回键之前：颜色面板开着先收面板，否则关设置。
      event.preventDefault();
      event.stopPropagation();
      if (!colorPanel.hidden) { closeColorPanel(); return; }
      if (mobileDetail()) { showList(); return; }
      close();
    }

    // 手机窄屏：详情态先退回分类列表，再按一次 Esc 才关设置。
    function mobileDetail() {
      return overlay.classList.contains('is-detail') &&
        window.matchMedia('(max-width: 720px)').matches;
    }

    overlay.querySelector('.expense-close').addEventListener('click', close);
    overlay.addEventListener('click', function (event) {
      if (event.target === overlay) close();
    });
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('hashchange', close);
    function showList() {
      overlay.classList.remove('is-detail');
    }
    overlay.querySelector('.settings-back').addEventListener('click', showList);

    const tabButtons = Array.prototype.slice.call(overlay.querySelectorAll('[data-tab]'));
    tabButtons.forEach(function (btn, index) {
      btn.tabIndex = btn.dataset.tab === 'general' ? 0 : -1;
      btn.addEventListener('click', function () { showTab(btn.dataset.tab); });
      btn.addEventListener('keydown', function (event) {
        let next = null;
        if (event.key === 'ArrowDown' || event.key === 'ArrowRight') next = (index + 1) % tabButtons.length;
        else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') next = (index - 1 + tabButtons.length) % tabButtons.length;
        else if (event.key === 'Home') next = 0;
        else if (event.key === 'End') next = tabButtons.length - 1;
        if (next === null) return;
        event.preventDefault();
        tabButtons[next].focus();
        showTab(tabButtons[next].dataset.tab);
      });
    });

    // 文件操作会弹系统对话框 / 触发下载：先关设置，结果提示显示在顶栏状态行。
    function run(action) {
      close();
      action();
    }
    overlay.querySelector('#settings-saveas').addEventListener('click', function () { run(chooseSaveLocation); });
    overlay.querySelector('#settings-open').addEventListener('click', function () { run(openCalendarFile); });
    overlay.querySelector('#settings-export').addEventListener('click', function () { run(exportMarkdown); });
    overlay.querySelector('#settings-assets-migrate').addEventListener('click', function () { run(migrateInlineImages); });
    const assetsStatus = overlay.querySelector('#settings-assets-status');
    if (assetsStatus) {
      inlineImageStatsAsync().then(function (info) {
        if (!assetsStatus.isConnected) return;
        assetsStatus.textContent = info.count
          ? 'MD 里有 ' + info.count + ' 张大内嵌图片（约 ' + Math.max(1, Math.round(info.chars / 1024)) + ' KB 文本），可外置瘦身'
          : '图片均以外置附件保存 · MD 本体只有纯文本';
      }).catch(function () { /* 统计失败不影响面板 */ });
    }
    overlay.querySelector('#settings-reconnect').addEventListener('click', function () { run(reconnectHandle); });
    overlay.querySelector('#settings-cloud').addEventListener('click', function () { run(openCloudPanel); });
    overlay.querySelector('#settings-cloud-push').addEventListener('click', function () {
      if (!CLOUD.cfg) { run(openCloudPanel); return; }
      run(function () {
        setNotice('正在推送本地内容到云端…', false);
        pushCloud(false, true);
      });
    });
    overlay.querySelector('#settings-cloud-pull').addEventListener('click', function () {
      if (!CLOUD.cfg) { run(openCloudPanel); return; }
      run(function () { pullCloud(true); });
    });
    const autoPushInput = overlay.querySelector('#settings-auto-push');
    const autoPullInput = overlay.querySelector('#settings-auto-pull');
    autoPushInput.checked = CLOUD.autoPush;
    autoPullInput.checked = CLOUD.autoPull;
    autoPushInput.addEventListener('change', function () {
      CLOUD.autoPush = autoPushInput.checked;
      saveCloudAutoPref(CLOUD_AUTO_PUSH_KEY, CLOUD.autoPush);
      if (CLOUD.autoPush && dirty) scheduleCloudPush();
      refreshSettingsStatus();
    });
    autoPullInput.addEventListener('change', function () {
      CLOUD.autoPull = autoPullInput.checked;
      saveCloudAutoPref(CLOUD_AUTO_PULL_KEY, CLOUD.autoPull);
      if (CLOUD.autoPull && CLOUD.cfg) pullCloud(false);
      refreshSettingsStatus();
    });
    overlay.querySelector('#settings-birthday').addEventListener('click', function () {
      run(function () { openBirthdayModal(false); });
    });
    const fontGroup = overlay.querySelector('.font-options');
    const fontStatus = overlay.querySelector('#settings-font-status');
    function refreshFontGroup() {
      fontGroup.innerHTML = fontOptionsHtml();
      customFonts.forEach(function (rec) { ensureCustomFont(rec.id); });
      if (fontStatus) {
        const missing = CUSTOM_FONT_ID_RE.test(state.font) && !customFontById(state.font);
        fontStatus.textContent = missing
          ? '文件里选择的自定义字体「' + (state.fontName || '未命名') + '」尚未在本机导入，当前按默认字体显示；导入字体文件后自动恢复。'
          : '';
        fontStatus.hidden = !missing;
      }
    }
    fontGroupRefresh = refreshFontGroup;
    refreshFontGroup();
    fontGroup.addEventListener('click', function (event) {
      const rm = event.target.closest('.font-remove');
      if (rm) { removeCustomFont(rm.dataset.remove); return; }
      const btn = event.target.closest('.font-option');
      if (!btn || btn.dataset.font === state.font) return;
      applyFont(btn.dataset.font);
      refreshFontGroup();
      markDirty();
    });
    fontGroup.addEventListener('keydown', function (event) {
      if ((event.key === 'Enter' || event.key === ' ') &&
          event.target.classList && event.target.classList.contains('font-remove')) {
        event.preventDefault();
        removeCustomFont(event.target.dataset.remove);
      }
    });
    const fontFileInput = overlay.querySelector('#settings-font-file');
    overlay.querySelector('#settings-font-import').addEventListener('click', function () {
      fontFileInput.click();
    });
    fontFileInput.addEventListener('change', function () {
      const files = Array.prototype.slice.call(fontFileInput.files || []);
      fontFileInput.value = '';
      if (files.length) importFontFiles(files);
    });
    const updCheckBtn = overlay.querySelector('#settings-update-check');
    if (updCheckBtn) updCheckBtn.addEventListener('click', function () { checkForUpdate(true); });
    const updApplyBtn = overlay.querySelector('#settings-update-apply');
    if (updApplyBtn) updApplyBtn.addEventListener('click', function () { run(startUpdate); });
  }

  function flushCloudOnHide() {
    if (!CLOUD.cfg) return;
    // 离线或退避中不强推：弱网下每次切后台都发请求只会堆积悬挂连接。
    if (navigator.onLine === false || CLOUD.retryDelay) return;
    if (CLOUD.timer || CLOUD.maxTimer) {
      clearTimeout(CLOUD.timer);
      CLOUD.timer = 0;
      clearTimeout(CLOUD.maxTimer);
      CLOUD.maxTimer = 0;
      pushCloud();
    }
  }

  // GitHub 同步配置随文件走：换浏览器导入同一个 MD 就能直接继续同步。
  // 与 TMDB Key 同一套语义——文件里有就覆盖本机，文件里没有就保留本机。
  function restoreCloudFromMarkdown(github) {
    if (!github || !github.token || !github.full || !window.LifeGithubSync) return;
    const cfg = LifeGithubSync.normalize({
      owner: github.full,
      repo: '',
      branch: github.branch,
      path: github.path,
      token: github.token
    });
    if (!LifeGithubSync.valid(cfg)) return;
    const prev = CLOUD.cfg;
    const changed = !prev || prev.token !== cfg.token || prev.owner !== cfg.owner ||
      prev.repo !== cfg.repo || prev.branch !== cfg.branch || prev.path !== cfg.path;
    LifeGithubSync.save(cfg).then(function () {
      CLOUD.cfg = cfg;
      if (changed) {
        // 仓库或 token 变了：旧的 sha 与正文摘要不再适用，重新探测后再推送。
        CLOUD.sha = null;
        CLOUD.knownDigest = '';
        LifeGithubSync.saveMeta({ sha: null, digest: '' });
      }
      if (CLOUD.status === 'off' || CLOUD.status === 'auth') CLOUD.status = 'idle';
      CLOUD.lastError = '';
      refreshCloudStatus();
      // 配置没变时不再补一次拉取：applyCloudContent / 导入链路自己负责
      // 推送或拉取，这里再 pull 会在编辑器重建期间误判「拉取期间有改动」。
      if (changed) pullCloud(false);
    }).catch(function () {
      /* 浏览器存储不可用时，本会话仍可用这份配置继续同步 */
      CLOUD.cfg = cfg;
      refreshCloudStatus();
    });
  }

  // 文件里没有生日但本机已设置时，置位待写标记：下一次落盘把生日补进头部。
  let birthdayPending = false;
  let birthdayPromptShown = false;

  function applyParsedContent(parsed) {
    // 换文件即换图片世界：释放旧会话的 blob 替身与解析缓存（调用方随后 render）。
    resetImageCaches();
    state.years = parsed.years;
    // 电影清单同样是文件内容的一部分，恢复文件时必须一起读回来，
    // 否则重开页面后清单为空，下一次写入会把文件里的收藏覆盖掉。
    state.library = parsed.library || { wish: [], watched: [] };
    // 音乐清单同理：想听 / 听过随文件恢复，下一次写入不会覆盖文件里的收藏。
    state.musicLibrary = parsed.musicLibrary || { wish: [], listened: [] };
    // 食谱清单同理：想做 / 做过随文件恢复，下一次写入不会覆盖文件里的收藏。
    state.mealLibrary = parsed.mealLibrary || { wish: [], cooked: [] };
    // 我的食谱同理随文件恢复，下一次写入不会覆盖文件里的自建食谱。
    state.myRecipes = parsed.myRecipes || [];
    // 电影笔记同理随文件恢复，下一次写入不会覆盖文件里的想法。
    state.filmNotes = parsed.filmNotes || [];
    // 本地音乐库同理随文件恢复；播放队列里已被移除的歌同步剔除。
    state.localMusic = parsed.localMusic || [];
    // 书架与书源同理随文件恢复：导入含书源章节的 MD 即覆盖本机书源列表；
    // 文件里没有书源章节时保留本机列表，随下次落盘补写（与字体/Key 同语义）。
    state.books = window.BookRecord ? BookRecord.uniqueBooks(parsed.books) : (parsed.books || []);
    // 想读 / 读过清单同理随文件恢复：在线书目与本地书架互不覆盖。
    state.bookLibrary = window.BookRecord ? {
      wish: BookRecord.uniqueBookMarks((parsed.bookLibrary || {}).wish),
      read: BookRecord.uniqueBookMarks((parsed.bookLibrary || {}).read)
    } : (parsed.bookLibrary || { wish: [], read: [] });
    if (parsed.bookSources && window.BookRecord) {
      state.bookSources = BookRecord.uniqueSources(parsed.bookSources);
    }
    if (window.MusicLocal) {
      MusicLocal.pruneQueue(new Set(state.localMusic.map(function (item) { return item.hash; })));
      // 会话记忆：刷新 / 重开后回到上次听到的歌与进度（暂停态，点播放续播）。
      MusicLocal.restoreSession(state.localMusic);
    }
    // 计划随文件走：导入即恢复总计划与阶段子计划（含时间与完成度）。
    state.plans = parsed.plans || [];
    // 语言学习进度随文件走：导入即恢复卡片间隔、每日配额与打卡记录。
    state.lang = window.LangRecord ? LangRecord.normalizeData(parsed.lang) : state.lang;
    // 花笺随文件走：导入即恢复便签 / 分类 / 回收站 / 偏好；文件里没有章节则保留本机。
    if (window.NotepaperRecord) {
      state.notepaper = NotepaperRecord.normalizeData(parsed.notepaper || state.notepaper);
      if (parsed.notepaperHotkey && window.LifeNotepaper) LifeNotepaper.restoreHotkey(parsed.notepaperHotkey);
      if (window.LifeNotepaper) LifeNotepaper.refresh();
    }
    // Fushi 随文件走：导入即恢复媒体清单 / 卡片进度 / 划线 / 打卡 / 偏好。
    if (window.FushiRecord) {
      state.fushi = FushiRecord.normalizeData(parsed.fushi || state.fushi);
      if (window.LifeFushi) LifeFushi.refresh();
    }
    // 未识别章节同样随文件走：读回即保留，写回不丢。
    state.passthrough = parsed.passthrough || [];
    if (parsed.color) state.color = parsed.color;
    // 自定义色板随文件走：文件里有就用文件的；没有则保留本机色板并随下次落盘补写。
    if (parsed.customColors) {
      state.customColors = parsed.customColors;
      buildSwatches();
    }
    // 记账分类与删除清单随文件走：文件里有就用文件的；没有则保留本机并随下次落盘补写。
    if (parsed.expenseCats) state.expenseCats = parsed.expenseCats;
    if (parsed.expenseCatsRemoved) state.expenseCatsRemoved = parsed.expenseCatsRemoved;
    // 界面字体随文件走：文件里有就用文件的；没有则保留本机选择并随下次落盘补写。
    // 自定义字体 id 也接受：本机没有字体文件时先按默认显示，导入后自动接回。
    if (parsed.font) {
      state.font = parsed.font;
      if (CUSTOM_FONT_ID_RE.test(parsed.font)) {
        if (parsed.fontName) state.fontName = parsed.fontName;
      } else {
        state.fontName = '';
      }
    }
    // 翻译快捷键随文件走：文件里有就用文件的；没有则保留本机选择并随下次落盘补写。
    if (parsed.translateHotkey && window.LifeTranslate) LifeTranslate.restoreHotkey(parsed.translateHotkey);
    // 全局快捷键与编辑框偏好随文件走：文件里有就用文件的；没有则保留本机并随下次落盘补写。
    if (parsed.hotkeys) restoreHotkeys(parsed.hotkeys);
    if (parsed.editorPrefs) state.editorPrefs = parsed.editorPrefs;
    // 生日随文件走：文件里有就用文件的；没有则保留本机设置并补写进文件。
    if (parsed.birthday) {
      const type = parsed.birthdayType || 'solar';
      if (validBirthday(parsed.birthday.y, parsed.birthday.m, parsed.birthday.d, type)) {
        state.birthday = parsed.birthday;
        state.birthdayType = type;
      }
    } else if (state.birthday) {
      birthdayPending = true;
    }
    // Key 是文件内容的一部分：换浏览器打开同一个 MD 就能直接找电影。
    if (parsed.tmdbKey && window.MovieSource) MovieSource.restoreKey(parsed.tmdbKey);
    // GitHub token 同理：导入后自动恢复云端同步配置。
    if (parsed.github) restoreCloudFromMarkdown(parsed.github);
    // 高德 Key 与开关同理：随文件恢复，换设备不用重填；文件里没有则保留本机配置。
    if (parsed.amap && window.WorldMap) WorldMap.restoreAmap(parsed.amap);
    // 天聚中餐源 Key 与开关同理：文件里有就覆盖本机，没有则保留本机配置。
    if (parsed.tian && window.MealSource) MealSource.restoreTian(parsed.tian);
    applyTheme(state.color);
    applyFont(state.font);
    applyEditorPrefs();
    maybeAskBirthday();
  }

  // 第一次使用（导入的文件里没有生日、本机也没设置过）时询问生日；
  // 跳过后沿用默认范围，之后可随时在「设置」里补填。
  function maybeAskBirthday() {
    if (state.birthday || birthdayPromptShown) return;
    birthdayPromptShown = true;
    openBirthdayModal(true);
  }

  function openBirthdayModal(firstUse) {
    if (document.querySelector('.birthday-modal')) return;
    const now = new Date();
    const current = state.birthday || { y: now.getFullYear(), m: now.getMonth() + 1, d: now.getDate() };
    let type = state.birthdayType;
    const overlay = document.createElement('div');
    overlay.className = 'expense-modal settings-modal birthday-modal';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'birthday-title');

    let yearOptions = '';
    for (let y = 2200; y >= 1900; y -= 1) {
      yearOptions += '<option value="' + y + '"' + (y === current.y ? ' selected' : '') + '>' + y + ' 年</option>';
    }

    overlay.innerHTML =
      '<div class="expense-sheet settings-sheet">' +
      '<div class="expense-head"><div>' +
      '<p class="eyebrow">人生日历</p>' +
      '<h2 id="birthday-title">' + (firstUse ? '你的生日是哪一天？' : '修改生日') + '</h2>' +
      '<p class="sub">日历从生日那天开始，到 100 岁生日那年；已写下的记录不会受影响</p>' +
      '</div><button type="button" class="expense-close" aria-label="关闭">×</button></div>' +
      '<div class="birthday-type" role="group" aria-label="生日历法">' +
      '<button type="button" class="btn btn-sm" data-btype="solar">阳历生日</button>' +
      '<button type="button" class="btn btn-sm" data-btype="lunar">阴历生日</button>' +
      '</div>' +
      '<div class="birthday-form">' +
      '<label>年<select id="birthday-year" aria-label="出生年份">' + yearOptions + '</select></label>' +
      '<label>月<select id="birthday-month" aria-label="出生月份"></select></label>' +
      '<label>日<select id="birthday-day" aria-label="出生日期"></select></label>' +
      '</div>' +
      '<p class="settings-hint" id="birthday-range-hint"></p>' +
      '<div class="settings-actions">' +
      '<button type="button" class="btn btn-sm btn-primary" id="birthday-save">确定</button>' +
      (firstUse ? '<button type="button" class="btn btn-sm" id="birthday-skip">暂不设置</button>' : '') +
      '</div>' +
      '</div>';
    document.body.appendChild(overlay);
    document.body.classList.add('modal-open');

    const yearSel = overlay.querySelector('#birthday-year');
    const monthSel = overlay.querySelector('#birthday-month');
    const daySel = overlay.querySelector('#birthday-day');
    const hint = overlay.querySelector('#birthday-range-hint');
    const typeButtons = overlay.querySelectorAll('[data-btype]');

    function refreshMonths(keepMonth) {
      let options = '';
      for (let m = 1; m <= 12; m += 1) {
        const label = type === 'lunar' ? LUNAR_MONTH_CN[m - 1] + '月' : m + ' 月';
        options += '<option value="' + m + '"' + (m === keepMonth ? ' selected' : '') + '>' + label + '</option>';
      }
      monthSel.innerHTML = options;
    }

    function refreshDays() {
      const y = Number(yearSel.value);
      const m = Number(monthSel.value);
      const lunar = type === 'lunar' && lunarReady();
      const total = lunar ? lunarMonthDays(y, m) : daysInMonth(y, m);
      const keep = Math.min(Number(daySel.value) || current.d, total);
      let options = '';
      for (let d = 1; d <= total; d += 1) {
        const label = lunar ? LUNAR_DAY_CN[d - 1] : d + ' 日';
        options += '<option value="' + d + '"' + (d === keep ? ' selected' : '') + '>' + label + '</option>';
      }
      daySel.innerHTML = options;
      // 范围提示统一换算成阳历：阴历腊月生日可能落在阳历次年。
      const d = Number(daySel.value);
      let sy = y, sm = m, sd = d;
      if (lunar) {
        const s = window.Lunar.fromYmd(y, m, d).getSolar();
        sy = s.getYear(); sm = s.getMonth(); sd = s.getDay();
      }
      hint.textContent = (lunar ? '阳历 ' + sy + ' 年 ' + sm + ' 月 ' + sd + ' 日 · ' : '') +
        '日历范围：' + sy + ' 至 ' + (sy + YEAR_SPAN) + ' 年（到 100 岁生日）';
    }

    function applyType(next) {
      if (next === type) return;
      // 切换历法时换算同一天，生日不变，只换记法。
      const y = Number(yearSel.value);
      const m = Number(monthSel.value);
      const d = Math.min(Number(daySel.value) || 1,
        type === 'lunar' && lunarReady() ? lunarMonthDays(y, m) : daysInMonth(y, m));
      if (type && lunarReady()) {
        if (next === 'lunar') {
          const l = window.Solar.fromYmd(y, m, d).getLunar();
          yearSel.value = String(l.getYear());
          type = next;
          refreshMonths(Math.abs(l.getMonth()));
          daySel.innerHTML = '<option value="' + l.getDay() + '"></option>';
        } else {
          const s = window.Lunar.fromYmd(y, m, d).getSolar();
          yearSel.value = String(s.getYear());
          type = next;
          refreshMonths(s.getMonth());
          daySel.innerHTML = '<option value="' + s.getDay() + '"></option>';
        }
      } else {
        type = next;
        refreshMonths(m);
      }
      typeButtons.forEach(function (btn) {
        const active = btn.getAttribute('data-btype') === type;
        btn.classList.toggle('btn-primary', active);
        btn.setAttribute('aria-pressed', String(active));
      });
      refreshDays();
    }

    typeButtons.forEach(function (btn) {
      btn.addEventListener('click', function () { applyType(btn.getAttribute('data-btype')); });
    });
    refreshMonths(current.m);
    daySel.innerHTML = '<option value="' + current.d + '">' + current.d + '</option>';
    type = '';
    applyType(state.birthdayType);
    yearSel.addEventListener('change', refreshDays);
    monthSel.addEventListener('change', refreshDays);
    daySel.addEventListener('change', refreshDays);

    function close() {
      if (!overlay.isConnected) return;
      overlay.remove();
      if (!document.querySelector('.expense-modal')) {
        document.body.classList.remove('modal-open');
      }
      document.removeEventListener('keydown', onKey);
    }
    function onKey(event) {
      if (event.key === 'Escape') close();
    }
    overlay.querySelector('.expense-close').addEventListener('click', close);
    overlay.addEventListener('click', function (event) {
      if (event.target === overlay) close();
    });
    document.addEventListener('keydown', onKey);
    const skip = overlay.querySelector('#birthday-skip');
    if (skip) skip.addEventListener('click', close);

    overlay.querySelector('#birthday-save').addEventListener('click', function () {
      const y = Number(yearSel.value);
      const m = Number(monthSel.value);
      const d = Number(daySel.value);
      if (!validBirthday(y, m, d, type)) return;
      const changed = !state.birthday || state.birthday.y !== y ||
        state.birthday.m !== m || state.birthday.d !== d || state.birthdayType !== type;
      state.birthday = { y: y, m: m, d: d };
      state.birthdayType = type;
      close();
      if (changed) {
        // 只调整范围与展示，state.years 里的记录原样保留。
        markDirty();
        currentKey = '';
        render();
        setNotice('生日已更新', false);
      }
    });
    yearSel.focus();
  }

  async function attachHandle(handle, loadContent, preloadedText) {
    let parsed = null;
    let needsSync = false;
    let keepLocal = false;
    let text = '';

    if (loadContent) {
      if (handle.bridge) {
        if (typeof preloadedText === 'string') {
          // 启动恢复已读过全文：直接复用，MB 级文件不再经桥双倍传输+解析。
          text = preloadedText;
        } else {
          const res = await LifeBridgeClient.restoreSavedFile();
          if (res.ok && typeof res.text === 'string') text = res.text;
          else if (!res.ok && !res.none) {
            // 读取失败绝不当作「文件为空」：否则 needsSync 会用本机内容覆写磁盘。
            throw new Error('读取文件失败：' + (res.error || '未知错误'));
          }
        }
      } else {
        const file = await handle.getFile();
        if (file.size > MD_MAX_BYTES) {
          throw new Error('文件超过 20 MB，无法打开');
        }
        text = await file.text();
      }
      if (text.trim()) {
        // 数据安全闸（恢复同步半边）：页面已有记录且与文件内容不同时，
        // 绝不静默用文件替换页面——2026-12-21「恢复同步」读入磁盘旧文件，
        // 覆盖刚从云端恢复的新记录、再推回云端，正是这条通道。
        if (hasLocalContent() && cloudTextHasContent(text) && window.LifeGithubSync) {
          if (flushVditorEditors()) {
            dirty = true;
            editRevision += 1;
          }
          const localText = await buildMarkdownAsync();
          if (LifeGithubSync.digest(text) !== LifeGithubSync.digest(localText)) {
            const fileStats = summarizeMarkdown(text);
            const localStats = summarizeMarkdown(localText);
            if (!window.confirm(
              '页面已有 ' + localStats.days + ' 天记录 / ' + localStats.chars + ' 字，文件里有 ' +
              fileStats.days + ' 天记录 / ' + fileStats.chars + ' 字，两者内容不同。\n\n' +
              '确定：用文件内容覆盖页面（页面未同步的改动会丢失）；\n' +
              '取消：保留页面内容并写入文件。')) {
              keepLocal = true;
              needsSync = true;
            }
          }
        }
        if (!keepLocal) parsed = await parseMarkdownAsync(text);
      } else {
        // 与数据安全闸同源：我的食谱 / 本地音乐 / 计划都算记录，绝不因口径漏算被覆盖。
        needsSync = hasLocalContent();
      }
    }

    if (parsed) {
      applyParsedContent(parsed);
      if (birthdayPending) {
        needsSync = true;
        birthdayPending = false;
      }
    }
    // 摘要必须用重建后的 Markdown（与推送/拉取同口径）：原始文件文本经
    // 解析→重建有规范化差异，拿原文摘要比对永远不相等，闸会形同虚设。
    fileLoadedDigest = parsed ? LifeGithubSync.digest(await buildMarkdownAsync()) : '';

    fileHandle = handle;
    fileName = handle.name;
    pendingHandle = null;
    noticeText = '';
    noticeIsError = false;
    syncState = 'idle';
    syncError = '';
    dirty = needsSync;
    if (needsSync) editRevision += 1;
    updateReconnectButton();
    currentKey = '';
    render();
    if (!handle.bridge) await storeHandle(handle);

    const stats = countData();
    setNotice(keepLocal
      ? '已连接 ' + fileName + ' · 保留页面内容，正在写入文件'
      : (loadContent ? '已打开 ' : '已连接 ') + fileName + ' · ' +
        stats.years + ' 年 · ' + stats.days + ' 天记录', false);
    if (needsSync) scheduleSync();
    if (CLOUD.cfg && needsSync) scheduleCloudPush();
    // 载入的文件与云端上次同步基线不同：立即对账（手动口径，绕过后台拉取
    // 60 秒节流——启动拉取刚发生过，后台口径会被吞掉）。云端没变而文件是
    // 旧版本时，回退闸交给冲突二选一，绝不直推。
    if (parsed && CLOUD.cfg && CLOUD.knownDigest && fileLoadedDigest &&
        fileLoadedDigest !== CLOUD.knownDigest) {
      pullCloud(true);
    }
  }

  async function attachBridgeFile(name, loadContent, preloadedText) {
    await attachHandle({ bridge: true, name: name || '人生日历.md' }, loadContent, preloadedText);
  }

  async function chooseSaveLocationViaBridge() {
    setNotice('正在打开保存位置选择器…', false);
    const res = await bridgeCallChecked(function () {
      return LifeBridgeClient.pickSaveLocation(fileName || '人生日历.md');
    });
    if (res.canceled) {
      setNotice('已取消选择保存位置', false);
      return;
    }
    if (!res.ok) {
      setNotice('无法选择保存位置：' + (res.error || '未知错误'), true);
      return;
    }
    // 所选位置已有完整记录而本页为空：直接打开该文件，绝不覆盖（数据安全闸）。
    const existing = await bridgeCallChecked(function () {
      return LifeBridgeClient.restoreSavedFile();
    });
    const existingText = existing && existing.ok && typeof existing.text === 'string' ? existing.text : '';
    if (cloudTextHasContent(existingText)) {
      if (!hasLocalContent()) {
        await attachBridgeFile(res.name, true);
        setNotice('所选文件已有完整记录 · 已直接打开并继续同步，未覆盖', false);
        return;
      }
      const same = window.LifeGithubSync &&
        LifeGithubSync.digest(existingText) === LifeGithubSync.digest(await buildMarkdownAsync());
      if (!same && !window.confirm('所选文件里已有另一份日历记录，继续会用当前页面内容覆盖它。确定覆盖吗？')) {
        setNotice('已取消连接 · 文件未被改动', false);
        return;
      }
    }
    const connectText = await buildMarkdownAsync();
    const write = await bridgeCallChecked(function () {
      return LifeBridgeClient.writeFile(connectText);
    });
    if (!write.ok) {
      setNotice('无法写入文件：' + (write.error || '未知错误'), true);
      return;
    }
    await attachBridgeFile(res.name, false);
  }

  async function chooseSaveLocation() {
    if (bridgeReady()) {
      await chooseSaveLocationViaBridge();
      return;
    }
    if (!supportsFsa) {
      setNotice('当前浏览器不支持自动同步，请使用「导出副本」', true);
      return;
    }
    setNotice('正在打开保存位置选择器…', false);
    // 部分环境里 showSaveFilePicker 既不弹窗也不报错；给一个带条件的提示，
    // 不打断仍在挑选文件的人（对话框通常会让窗口失焦）。
    let hinted = false;
    const hintTimer = setTimeout(function () {
      hinted = true;
      if (document.hasFocus() && !fileHandle) {
        setNotice('如果没看到保存对话框：当前浏览器无法自动同步，请用「导出副本」保存文件', true);
      }
    }, 2500);
    let handle;
    try {
      handle = await window.showSaveFilePicker({
        suggestedName: fileName || '人生日历.md',
        types: [{
          description: 'Markdown',
          accept: { 'text/markdown': ['.md', '.markdown'] }
        }]
      });
    } catch (err) {
      clearTimeout(hintTimer);
      if (err && err.name === 'AbortError') {
        if (!hinted) setNotice('已取消选择保存位置 ·修改可用「导出副本」保存', false);
        return;
      }
      setNotice('无法选择保存位置：' + describeFileError(err) + ' ·可改用「导出副本」', true);
      return;
    }
    clearTimeout(hintTimer);
    // 所选文件已有完整记录而本页为空：直接打开，绝不覆盖（数据安全闸）。
    let existingText = '';
    try {
      const existingFile = await handle.getFile();
      if (existingFile.size > 0 && existingFile.size <= MD_MAX_BYTES) {
        existingText = await existingFile.text();
      }
    } catch (err) { existingText = ''; }
    if (cloudTextHasContent(existingText)) {
      if (!hasLocalContent()) {
        await attachHandle(handle, true);
        setNotice('所选文件已有完整记录 · 已直接打开并继续同步，未覆盖', false);
        return;
      }
      const same = window.LifeGithubSync &&
        LifeGithubSync.digest(existingText) === LifeGithubSync.digest(await buildMarkdownAsync());
      if (!same && !window.confirm('所选文件里已有另一份日历记录，继续会用当前页面内容覆盖它。确定覆盖吗？')) {
        setNotice('已取消连接 · 文件未被改动', false);
        return;
      }
    }
    try {
      await writeHandle(handle, await buildMarkdownAsync());
    } catch (err) {
      setNotice('无法写入文件：' + describeFileError(err), true);
      return;
    }
    await attachHandle(handle, false);
  }

  // 打开文件统一走 <input type="file">：所有浏览器、HTTPS 静态托管
  // （GitHub Pages）和 file:// 下都能用；showOpenFilePicker 在部分环境
  // 不弹窗也不报错，用户看到的就是「点了没反应」。
  let inputNoticeTimer = 0;

  function pickWithInput(message) {
    if (dirty && !window.confirm('导入会替换当前未同步的内容，继续吗？')) return;
    if (message) setNotice(message, false);
    fileInput.value = '';
    try {
      fileInput.click();
    } catch (err) {
      setNotice('无法打开文件选择：' + describeFileError(err), true);
      return;
    }
    clearTimeout(inputNoticeTimer);
    inputNoticeTimer = setTimeout(function () {
      setNotice('如果没看到文件选择框：可以把 .md 文件直接拖进页面，或改用 Chrome / Edge 打开', false);
    }, 8000);
  }

  async function openCalendarFile() {
    if (bridgeReady()) {
      if (dirty && !window.confirm('打开会替换当前未同步的内容，继续吗？')) return;
      setNotice('请选择要打开的 Markdown 文件…', false);
      const res = await bridgeCallChecked(function () {
        return LifeBridgeClient.openFile();
      });
      if (res.canceled) { setNotice('已取消打开文件', false); return; }
      if (!res.ok) {
        setNotice('打开文件失败：' + (res.error || '未知错误'), true);
        return;
      }
      let parsed;
      try {
        parsed = await parseMarkdownAsync(res.text || '');
      } catch (err) {
        // 空文件/非日历文件解析抛错：如实提示，不再静默停在「请选择…」。
        setNotice('打开失败：' + (err && err.message ? err.message : '不是有效的人生日历文件'), true);
        return;
      }
      if (parsed.warnings) {
        setNotice('跳过 ' + parsed.warnings + ' 处异常日期', false);
      }
      applyParsedContent(parsed);
      fileLoadedDigest = LifeGithubSync.digest(await buildMarkdownAsync());
      fileHandle = { bridge: true, name: res.name };
      fileName = res.name;
      pendingHandle = null;
      dirty = true;
      editRevision += 1;
      updateReconnectButton();
      currentKey = '';
      render();
      refreshMovieEntry();
      refreshMusicEntry();
      refreshRecipeEntry();
      refreshBookEntry();
      bridgeLibraryIds(4);
      const stats = countData();
      setNotice('已打开 ' + res.name + ' · ' + stats.years + ' 年 · ' + stats.days + ' 天记录', false);
      syncToFile();
      return;
    }
    pickWithInput('请选择要打开的 Markdown 文件…');
  }

  async function reconnectHandle() {
    if (!pendingHandle) return;
    const handle = pendingHandle;
    let permission = 'granted';
    try {
      if (typeof handle.requestPermission === 'function') {
        permission = await handle.requestPermission({ mode: 'readwrite' });
      }
    } catch (err) {
      permission = 'denied';
    }
    if (permission !== 'granted') {
      pendingHandle = null;
      updateReconnectButton();
      await clearStoredHandle();
      setNotice('未获得文件权限，请重新选择文件', true);
      return;
    }
    try {
      await attachHandle(handle, true);
    } catch (err) {
      pendingHandle = null;
      updateReconnectButton();
      await clearStoredHandle();
      setNotice(err.message || '恢复文件失败，请重新选择', true);
    }
  }

  async function restoreStoredHandle() {
    if (bridgeReady()) {
      const res = await bridgeCallChecked(function () {
        return LifeBridgeClient.restoreSavedFile();
      });
      if (res.ok && res.name) {
        await attachBridgeFile(res.name, true, typeof res.text === 'string' ? res.text : undefined);
      }
      return;
    }
    if (!supportsFsa) return;
    const handle = await loadStoredHandle();
    if (!handle) return;

    let permission = 'prompt';
    try {
      if (typeof handle.queryPermission === 'function') {
        permission = await handle.queryPermission({ mode: 'readwrite' });
      }
    } catch (err) {
      permission = 'prompt';
    }

    if (permission === 'granted') {
      try {
        await attachHandle(handle, true);
      } catch (err) {
        await clearStoredHandle();
        setNotice(err.message || '恢复文件失败，请重新选择', true);
      }
      return;
    }
    if (permission === 'prompt') {
      pendingHandle = handle;
      updateReconnectButton();
      refreshStatus();
      return;
    }
    await clearStoredHandle();
  }

  window.addEventListener('beforeunload', function (event) {
    if (flushVditorEditors()) dirty = true;
    if (!dirty) return;
    event.preventDefault();
    event.returnValue = '';
  });

  document.addEventListener('visibilitychange', function () {
    if (document.hidden && dirty && fileHandle) {
      syncToFile();
    }
  });

  /* ---------------- 主题色 ---------------- */

  function hexToRgb(hex) {
    const value = hex.replace('#', '');
    return [
      parseInt(value.slice(0, 2), 16),
      parseInt(value.slice(2, 4), 16),
      parseInt(value.slice(4, 6), 16)
    ];
  }

  function rgbToHex(rgb) {
    return '#' + rgb.map(function (v) {
      const clamped = Math.min(255, Math.max(0, Math.round(v)));
      return clamped.toString(16).padStart(2, '0');
    }).join('');
  }

  function mix(hexA, hexB, amount) {
    const a = hexToRgb(hexA);
    const b = hexToRgb(hexB);
    return rgbToHex(a.map(function (v, i) {
      return v + (b[i] - v) * amount;
    }));
  }

  function channelLuminance(value) {
    const s = value / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  }

  function luminance(hex) {
    const rgb = hexToRgb(hex);
    return 0.2126 * channelLuminance(rgb[0]) + 0.7152 * channelLuminance(rgb[1]) + 0.0722 * channelLuminance(rgb[2]);
  }

  // 保证强调色文字在白底上可读（对比度 >= 4.5）
  function inkFor(hex) {
    let color = hex;
    for (let i = 0; i < 16 && 1.05 / (luminance(color) + 0.05) < 4.5; i += 1) {
      color = mix(color, '#000000', 0.1);
    }
    return color;
  }

  function applyTheme(hex) {
    const root = document.documentElement;
    const rgb = hexToRgb(hex);
    root.style.setProperty('--accent', hex);
    root.style.setProperty('--accent-ink', inkFor(hex));
    root.style.setProperty('--accent-soft', mix(hex, '#ffffff', 0.9));
    root.style.setProperty('--accent-ghost', mix(hex, '#ffffff', 0.95));
    root.style.setProperty('--accent-line', mix(hex, '#ffffff', 0.55));
    root.style.setProperty('--accent-glow', 'rgba(' + rgb.join(', ') + ', 0.16)');
    root.style.setProperty('--accent-glow-soft', 'rgba(' + rgb.join(', ') + ', 0.07)');

    colorInput.value = hex;
    Array.prototype.forEach.call(swatchEl.children, function (btn) {
      btn.setAttribute('aria-pressed', String(btn.dataset.color === hex));
    });
    colorWheelBtn.setAttribute('aria-pressed', String(state.customColors.indexOf(hex) !== -1));

    state.color = hex;
    // 阅读器等打开中的组件监听此事件重算注入样式：切主题（含自定义色）即时变色。
    window.dispatchEvent(new CustomEvent('life:theme-change'));
  }

  // 应用界面字体：改 :root 的两个字体变量即可全站生效（正文 --font-sans、
  // 标题/数字 --font-serif）；默认预设移除内联覆盖，回到样式表里的默认栈。
  // 自定义字体：本机已导入就用注册的 FontFace；文件里带来但本机没有的 id
  // 先按默认显示（保留 id / 名称），导入字体文件后自动恢复。
  function applyFont(id) {
    const root = document.documentElement;
    let sans = '';
    let serif = '';
    if (CUSTOM_FONT_ID_RE.test(id)) {
      state.font = id;
      const rec = customFontById(id);
      if (rec) {
        state.fontName = rec.name;
        sans = '"' + fontFamilyName(id) + '", ' + FONT_FALLBACK;
        serif = sans;
        ensureCustomFont(id);
      }
    } else {
      const preset = fontPreset(id);
      state.font = preset.id;
      state.fontName = '';
      sans = preset.sans;
      serif = preset.serif;
    }
    if (sans) {
      root.style.setProperty('--font-sans', sans);
      root.style.setProperty('--font-serif', serif);
    } else {
      root.style.removeProperty('--font-sans');
      root.style.removeProperty('--font-serif');
    }
  }

  // 按需注册自定义字体：从 IndexedDB 取二进制 → FontFace.load() → 加入 document.fonts。
  // 只在选中 / 打开设置面板时加载，启动时不读任何字体二进制，不拖慢首屏。
  function ensureCustomFont(id) {
    if (registeredFonts.has(id)) return Promise.resolve(registeredFonts.get(id));
    if (loadingFonts.has(id) || !customFontById(id)) return Promise.resolve(null);
    loadingFonts.add(id);
    return getFontData(id).then(function (buffer) {
      loadingFonts.delete(id);
      if (!buffer || !customFontById(id)) return null;
      const face = new FontFace(fontFamilyName(id), buffer);
      return face.load().then(function () {
        document.fonts.add(face);
        registeredFonts.set(id, face);
        if (state.font === id) applyFont(id);
        return face;
      });
    }).catch(function () {
      loadingFonts.delete(id);
      return null;
    });
  }

  function fontOptionsHtml() {
    const presets = FONT_PRESETS.map(function (preset) {
      return '<button type="button" class="btn btn-sm font-option" data-font="' + preset.id +
        '" aria-pressed="' + String(preset.id === state.font) + '"' +
        (preset.sans ? ' style="font-family:' + preset.sans.replace(/"/g, '&quot;') + '"' : '') +
        '>' + preset.name + '</button>';
    }).join('');
    const customs = customFonts.map(function (rec) {
      return '<button type="button" class="btn btn-sm font-option font-custom" data-font="' + rec.id +
        '" aria-pressed="' + String(rec.id === state.font) +
        '" style="font-family:' + fontFamilyName(rec.id) + ', sans-serif">' + esc(rec.name) +
        '<span class="font-remove" data-remove="' + rec.id + '" role="button" tabindex="0" aria-label="删除字体 ' +
        esc(rec.name) + '" title="删除该字体">×</span></button>';
    }).join('');
    return presets + customs;
  }

  async function importFontFiles(files) {
    for (let i = 0; i < files.length; i += 1) {
      const file = files[i];
      const name = String(file.name || '').replace(/\.(ttf|otf|woff2?)$/i, '')
        .replace(/[\r\n]+/g, ' ').trim().slice(0, 40) || '导入字体';
      if (!/\.(ttf|otf|woff2?)$/i.test(file.name || '')) {
        setNotice('「' + name + '」不是支持的字体文件（ttf / otf / woff / woff2）', true);
        continue;
      }
      if (file.size > FONT_FILE_MAX) {
        setNotice('「' + name + '」超过 50MB，未导入', true);
        continue;
      }
      try {
        const buffer = await file.arrayBuffer();
        // 同名视为更新同一字体；文件里带来的未导入 id 优先接回，恢复跨设备选择。
        const sameName = customFonts.find(function (rec) { return rec.name === name; });
        let id;
        if (sameName) id = sameName.id;
        else if (CUSTOM_FONT_ID_RE.test(state.font) && !customFontById(state.font)) id = state.font;
        else id = newFontId();
        const face = new FontFace(fontFamilyName(id), buffer);
        await face.load(); // 解析失败在这里抛出，不会写入任何存储
        const old = registeredFonts.get(id);
        if (old) { document.fonts.delete(old); registeredFonts.delete(id); }
        await putFontData(id, buffer);
        document.fonts.add(face);
        registeredFonts.set(id, face);
        if (!sameName) customFonts.push({ id: id, name: name });
        saveCustomFontMeta();
        applyFont(id);
        markDirty();
        if (fontGroupRefresh) fontGroupRefresh();
        setNotice('已导入字体「' + name + '」并应用', false);
      } catch (err) {
        setNotice('「' + name + '」导入失败：' + (err && err.message ? err.message : '不是有效的字体文件'), true);
      }
    }
  }

  function removeCustomFont(id) {
    const rec = customFontById(id);
    if (!rec) return;
    customFonts = customFonts.filter(function (item) { return item.id !== id; });
    saveCustomFontMeta();
    const face = registeredFonts.get(id);
    if (face) { document.fonts.delete(face); registeredFonts.delete(id); }
    deleteFontData(id).catch(function () { /* 本机存储清理失败不影响使用 */ });
    if (state.font === id) applyFont('default');
    markDirty();
    if (fontGroupRefresh) fontGroupRefresh();
    setNotice('已删除字体「' + rec.name + '」', false);
  }

  function isPresetColor(hex) {
    return PRESETS.some(function (preset) { return preset.color === hex; });
  }

  function buildSwatches() {
    swatchEl.innerHTML = PRESETS.map(function (preset) {
      return '<button type="button" class="swatch" aria-pressed="' +
        String(preset.color === state.color) + '" aria-label="主题色：' +
        preset.name + '" title="' + preset.name + '" data-color="' + preset.color +
        '" style="--sw:' + preset.color + '"></button>';
    }).join('');
    buildColorWheel();
  }

  // 颜色圈：按色相把各自定义色排到色环对应角度，相邻颜色平滑过渡（无硬边扇形），
  // 按亮度掺白柔化避免深黑色块，中心叠珠光高光；越多颜色圈越丰富。
  function hueOf(hex) {
    const rgb = hexToRgb(hex).map(function (v) { return v / 255; });
    const max = Math.max(rgb[0], rgb[1], rgb[2]);
    const min = Math.min(rgb[0], rgb[1], rgb[2]);
    const delta = max - min;
    if (delta === 0) return 0;
    let h;
    if (max === rgb[0]) h = ((rgb[1] - rgb[2]) / delta) % 6;
    else if (max === rgb[1]) h = (rgb[2] - rgb[0]) / delta + 2;
    else h = (rgb[0] - rgb[1]) / delta + 4;
    return ((h * 60) + 360) % 360;
  }

  function buildColorWheel() {
    const colors = state.customColors;
    const count = colors.length;
    colorWheelBtn.classList.toggle('is-empty', count === 0);
    if (count === 0) {
      colorWheelBtn.style.removeProperty('--sw');
      colorWheelBtn.style.background = '';
    } else {
      const entries = colors.map(function (hex, i) {
        const rgb = hexToRgb(hex);
        return { hex: hex, hue: hueOf(hex), gray: rgb[0] === rgb[1] && rgb[1] === rgb[2], order: i, angle: 0 };
      });
      const chromatic = entries.filter(function (e) { return !e.gray; })
        .sort(function (a, b) { return a.hue - b.hue || a.order - b.order; });
      chromatic.forEach(function (e) { e.angle = e.hue; });
      // 无彩色（黑白灰）没有色相：均分插进相邻彩色之间最大的几个色相空隙
      const grays = entries.filter(function (e) { return e.gray; });
      if (grays.length) {
        const gaps = chromatic.length
          ? chromatic.map(function (e, i) {
              const next = chromatic[(i + 1) % chromatic.length];
              let span = next.hue - e.hue;
              if (span <= 0) span += 360;
              return { start: e.hue, span: span };
            }).sort(function (a, b) { return b.span - a.span; })
          : [{ start: 0, span: 360 }];
        grays.forEach(function (e, i) {
          const gap = gaps[i % gaps.length];
          const slot = Math.floor(i / gaps.length) + 1;
          const slots = Math.floor((grays.length - 1 - (i % gaps.length)) / gaps.length) + 2;
          e.angle = (gap.start + gap.span * slot / slots) % 360;
        });
      }
      entries.sort(function (a, b) { return a.angle - b.angle || a.order - b.order; });
      // 每色一个 stop，相邻 stop 之间由浏览器平滑插值；深色多掺白、浅色少掺，
      // 整圈亮度均匀，不再出现生硬色块；首尾同色闭合保证 0°/360° 无缝。
      const stops = entries.map(function (e) {
        const soft = mix(e.hex, '#ffffff', Math.min(0.5, 0.18 + (1 - luminance(e.hex)) * 0.35));
        return soft + ' ' + e.angle.toFixed(1) + 'deg';
      });
      stops.push(stops[0].replace(/ [\d.]+deg$/, ' 360deg'));
      colorWheelBtn.style.background =
        'radial-gradient(circle at 32% 28%, rgba(255,255,255,0.85), rgba(255,255,255,0.25) 36%, rgba(255,255,255,0) 62%), ' +
        'conic-gradient(' + stops.join(', ') + ')';
    }
    colorWheelBtn.setAttribute('aria-pressed', String(colors.indexOf(state.color) !== -1));
    colorWheelBtn.setAttribute('aria-label', count
      ? '自定义颜色圈（' + count + ' 个颜色，点击展开）'
      : '自定义颜色圈（暂无自定义颜色）');
    colorWheelBtn.title = count ? '自定义颜色 · ' + count + ' 个' : '自定义颜色圈';
    if (!colorPanel.hidden) renderColorPanel();
  }

  function renderColorPanel() {
    const parts = ['<p class="color-panel-title">自定义颜色 · 点击应用，右键/长按删除</p>'];
    if (state.customColors.length) {
      parts.push('<div class="color-panel-grid" role="group" aria-label="自定义颜色列表">' +
        state.customColors.map(function (hex) {
          return '<button type="button" class="swatch swatch-custom" aria-pressed="' +
            String(hex === state.color) + '" aria-label="自定义主题色 ' + hex +
            '（右键或长按删除）" title="' + hex + ' · 右键/长按删除" data-color="' + hex +
            '" style="--sw:' + hex + '"></button>';
        }).join('') + '</div>');
    } else {
      parts.push('<p class="color-panel-empty">还没有自定义颜色，点右侧「+」取色后会自动收进颜色圈。</p>');
    }
    colorPanel.innerHTML = parts.join('');
  }

  function closeColorPanel() {
    colorPanel.hidden = true;
    colorWheelBtn.setAttribute('aria-expanded', 'false');
  }

  // 「+」选定颜色后自动收进颜色圈：与预设重复或已收藏的不重复占位。
  function rememberCustomColor(hex) {
    if (isPresetColor(hex) || state.customColors.indexOf(hex) !== -1) return;
    state.customColors.push(hex);
    buildColorWheel();
  }

  function removeCustomColor(hex) {
    const index = state.customColors.indexOf(hex);
    if (index === -1) return;
    if (!window.confirm('删除自定义颜色 ' + hex + '？当前主题色不受影响。')) return;
    state.customColors.splice(index, 1);
    buildColorWheel();
    markDirty();
  }

  /* ---------------- 渲染工具 ---------------- */

  const ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

  function esc(value) {
    return String(value).replace(/[&<>"']/g, function (ch) {
      return ESC_MAP[ch];
    });
  }

  // 层级是日 → 月 → 年：parts 由细到粗，[0] 为当前页，
  // 末尾自动补上「全部年份」入口，年份选择不再是首页。
  function setCrumbs(parts) {
    const items = parts && parts.length
      ? parts.concat([{ label: '全部年份', href: '#/years' }])
      : [{ label: '全部年份', href: null }];
    crumbsEl.innerHTML = items.map(function (item, index) {
      const sep = index ? '<span class="sep" aria-hidden="true">/</span>' : '';
      if (index === 0) {
        return '<span class="current" aria-current="page">' + esc(item.label) + '</span>';
      }
      return sep + '<a href="' + item.href + '">' + esc(item.label) + '</a>';
    }).join('');
  }

  function safeLink(url) {
    const value = String(url || '').trim();
    if (!/^(https?:\/\/|mailto:)/i.test(value)) return '';
    return value;
  }

  function renderInlineMarkdown(raw) {
    const codes = [];
    const links = [];
    const images = [];
    let source = String(raw);

    source = source.replace(/`([^`\n]+)`/g, function (match, code) {
      codes.push(code);
      return '\u0000C' + (codes.length - 1) + '\u0000';
    });
    source = source.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)/g, function (match, alt, url, title) {
      images.push({ alt: alt, url: url, title: title || '' });
      return '\u0000I' + (images.length - 1) + '\u0000';
    });
    source = source.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, function (match, label, url) {
      links.push({ label: label, url: url });
      return '\u0000L' + (links.length - 1) + '\u0000';
    });

    let text = esc(source);
    text = text.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    text = text.replace(/__([^_\n]+)__/g, '<strong>$1</strong>');
    text = text.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
    text = text.replace(/(^|[^_])_([^_\n]+)_/g, '$1<em>$2</em>');
    text = text.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
    text = text.replace(/==([^=\n]+)==/g, '<mark>$1</mark>');

    text = text.replace(/\u0000C(\d+)\u0000/g, function (match, index) {
      return '<code>' + esc(codes[Number(index)]) + '</code>';
    });
    text = text.replace(/\u0000I(\d+)\u0000/g, function (match, index) {
      const image = images[Number(index)];
      const url = String(image.url || '');
      const safe = /^(https?:\/\/|data:image\/|blob:)/i.test(url) ? url : '';
      // 相对路径与本机绝对路径保留原 src，decorateMarkdown 再解析显示。
      const src = safe || localAbsImagePath(url) ||
        (!/^[a-z][a-z0-9+.-]*:/i.test(unquoteImageSrc(url)) ? unquoteImageSrc(url) : '');
      if (!src) return esc(image.alt || '');
      return '<img src="' + esc(src) + '" alt="' + esc(image.alt) + '"' +
        (image.title ? ' title="' + esc(image.title) + '"' : '') + '>';
    });
    text = text.replace(/\u0000L(\d+)\u0000/g, function (match, index) {
      const link = links[Number(index)];
      const url = safeLink(link.url);
      if (!url) return esc(link.label);
      return '<a href="' + esc(url) + '" target="_blank" rel="noopener noreferrer">' +
        esc(link.label) + '</a>';
    });
    return text;
  }

  /* ---- Markdown 输入容错 ----
   * GFM 任务列表严格要求 `- [ ] 任务`（bullet 后、括号内、括号后各有空格），
   * 手写常见 `-[]任务`、`-[x]任务`、`- [ ]任务` 等写法都解析不出复选框。
   * 解析前统一规范化为标准写法；围栏代码块与缩进代码块内不动。 */
  function normalizeTaskLists(source) {
    const lines = String(source || '').replace(/\r\n?/g, '\n').split('\n');
    let fenceChar = '';
    let inList = false;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
      if (fenceMatch) {
        const ch = fenceMatch[1].charAt(0);
        if (!fenceChar) fenceChar = ch;
        else if (ch === fenceChar) fenceChar = '';
        continue;
      }
      if (fenceChar || !line.trim()) continue;
      // bullet 后可直接跟 `[`（如 `-[]任务`），这类不规范写法也要进规范化分支。
      // 标记前后容忍不可见字符（全角空格 \u3000、不换行空格 \u00a0、零宽空格 \u200b、
      // BOM \ufeff 等，微信/网页复制粘贴常混入）：不清理会绕过容错正则，
      // 任务行渲染成字面 [X] 并随写回永久污染 md。
      const isListLine = /^\s*(?:>[ \t]?)*\s*(?:[-*+]|\d+[.)])(?:[\s​]|$|[［【\[])/.test(line);
      const indent = (line.match(/^[ \t]*/)[0] || '').replace(/\t/g, '    ').length;
      if (isListLine && (indent < 4 || inList)) {
        inList = true;
        lines[i] = line.replace(
          /^(\s*(?:>[ \t]?)*\s*)([-*+]|\d+[.)])([\s​]*)[［【\[]\s*([xXｘＸ]?)\s*[］】\]](?!\()(?:[\s​]*)(.*)$/,
          function (match, prefix, bullet, gap, mark, rest) {
            return prefix + bullet + ' [' + (/^[xｘ]$/i.test(mark) ? 'x' : ' ') + '] ' +
              rest.replace(/[ \t]+$/, '');
          });
      } else if (!isListLine) {
        inList = false;
      }
    }
    return lines.join('\n');
  }

  /* ---- 不可见字符清理 ----
   * 飞书/网页复制粘贴常混入水印级不可见字符（U+2060 词连接符、U+FEFF BOM、
   * U+202A–202E 双向控制符）：它们不显示却随 md 落盘，还会让链接/任务正则
   * 失配。只剥这三类；U+200B 是软换行护尾与光标辅助、U+200C/200D 是 emoji
   * 组合序列（👨‍👩‍👧）的必需字符，绝不能动。DOM spin 输入不调用本函数。 */
  function stripInvisibleNoise(text) {
    return String(text || '').replace(/[⁠﻿‪-‮]/g, '');
  }

  /* ---- setext 标题陷阱治理 ----
   * GFM 把「文字行 + 下一行纯 -/= 横线」解析成 setext 标题：任务行下敲一行
   * 分隔横线，整项被吞成 h2、[x] 变字面文本（用户截图的「乱码」根因），
   * 编辑器往返还会把结构写坏。两层治理：
   * - 导入/渲染（convertHeadings=true）：列表项内容行、缩进横线、多行段落
   *   后的横线一律转义成字面文本（\-）；干净的单行段落 setext 是合法标题，
   *   转成本应用统一的 ATX 形态（# / ##），语义不变。
   * - 导出（convertHeadings=false）：全部转义。导入已把合法 setext 转成
   *   ATX，导出再出现的「文字+横线」只能是软换行敲横线的产物，保留字面。
   * 围栏代码块与缩进代码块内不动；转义形态（\-）幂等，重复规范化稳定。 */
  function normalizeSetextLines(source, convertHeadings) {
    const lines = String(source || '').replace(/\r\n?/g, '\n').split('\n');
    const out = [];
    let fenceChar = '';
    const indentOf = function (l) {
      return (l.match(/^[ \t]*/)[0] || '').replace(/\t/g, '    ').length;
    };
    const isListItem = function (l) { return /^\s*(?:[-*+]|\d+[.)])(?:\s|$)/.test(l); };
    const isHr = function (l) { return /^\s{0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/.test(l); };
    const isAtx = function (l) { return /^\s{0,3}#{1,6}(?:\s|$)/.test(l); };
    const isBlockEdge = function (l) {
      return /^\s*[>|]/.test(l) || /^\s*(?:`{3,}|~{3,})/.test(l);
    };
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      // 廉价门槛：围栏行必以 ` / ~ 开头，setext 横线行必以 - / = 开头
      //（缩进按空格 / Tab 跳过）。其余 JS \s 空白（NBSP、全角空格等）开头
      // 的行仍进围栏正则通道，判定语义与旧版 \s* 完全一致；横线正则只认
      // [ \t] 缩进，稀有空白行必不匹配。正文行两条正则都不必跑——MB 级
      // 文件这里曾是最大热点。
      let c0 = 0; let ci = 0;
      while (ci < line.length && ((c0 = line.charCodeAt(ci)) === 32 || c0 === 9)) ci += 1;
      const maybeFence = c0 === 96 || c0 === 126 ||
        (c0 >= 10 && c0 <= 13) || c0 === 0xa0 || c0 === 0x1680 ||
        (c0 >= 0x2000 && c0 <= 0x200a) || c0 === 0x2028 || c0 === 0x2029 ||
        c0 === 0x202f || c0 === 0x205f || c0 === 0x3000 || c0 === 0xfeff;
      const maybeRule = c0 === 45 || c0 === 61;
      if (!maybeFence && !maybeRule) { out.push(line); continue; }
      const fenceMatch = maybeFence ? /^\s*(`{3,}|~{3,})/.exec(line) : null;
      if (fenceMatch) {
        const ch = fenceMatch[1].charAt(0);
        if (!fenceChar) fenceChar = ch;
        else if (ch === fenceChar) fenceChar = '';
        out.push(line);
        continue;
      }
      if (fenceChar) { out.push(line); continue; }
      const u = maybeRule ? /^([ \t]*)(-+|=+)[ \t]*$/.exec(line) : null;
      const prev = out.length ? out[out.length - 1] : '';
      if (!u || !prev.trim()) { out.push(line); continue; }
      const indent = indentOf(line);
      if (indent >= 4) {
        // 4+ 缩进默认是缩进代码块；仅当上一行是列表项且横线落在其内容
        // 续行范围（内容缩进 +3 以内）时才按列表内 setext 陷阱处理。
        const pm = /^([ \t]*)([-*+]|\d+[.)])([ \t]+)/.exec(prev);
        const contentIndent = pm ? indentOf(prev) + (pm[2] + pm[3]).replace(/\t/g, '    ').length : -1;
        if (contentIndent < 0 || indent >= contentIndent + 4) { out.push(line); continue; }
      }
      if (isHr(prev) || isAtx(prev) || isBlockEdge(prev)) { out.push(line); continue; }
      const escapeLine = function () {
        out.push(u[1] + '\\' + line.slice(u[1].length));
      };
      if (!convertHeadings || isListItem(prev) || indent >= 1 || indentOf(prev) !== 0) {
        escapeLine();
        continue;
      }
      // 导入态：0 缩进纯段落 + 0 缩进横线 = 合法 setext，转 ATX。
      // 向上收集同段落文本行（软换行按空格连接，渲染语义一致）；
      // 段落前若是列表项/缩进续行（lazy continuation），仍按陷阱转义。
      let start = out.length - 1;
      while (start > 0) {
        const p = out[start - 1];
        if (!p.trim() || isListItem(p) || isHr(p) || isAtx(p) || isBlockEdge(p) || indentOf(p) !== 0) break;
        start -= 1;
      }
      const before = start > 0 ? out[start - 1] : '';
      if (before.trim() && (isListItem(before) || indentOf(before) >= 1)) {
        escapeLine();
        continue;
      }
      const para = out.slice(start).join(' ').trim();
      out.splice(start, out.length - start, (u[2].charAt(0) === '=' ? '# ' : '## ') + para);
    }
    return out.join('\n');
  }
  function escapeSetextUnderlines(source) {
    return normalizeSetextLines(source, false);
  }

  /* 定义列表（Markdown 扩展语法）：`术语` + `: 定义` 行渲染成 <dl>。
   * 只在渲染层转换，编辑器与 md 文件保持源码原文，往返无损。 */
  function normalizeDefLists(source) {
    const lines = String(source || '').replace(/\r\n?/g, '\n').split('\n');
    const out = [];
    let i = 0;
    let fenceChar = '';
    let blockStart = true;
    while (i < lines.length) {
      const line = lines[i];
      const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
      if (fenceMatch) {
        const ch = fenceMatch[1].charAt(0);
        if (!fenceChar) fenceChar = ch;
        else if (ch === fenceChar) fenceChar = '';
        out.push(line);
        i += 1;
        blockStart = true;
        continue;
      }
      if (fenceChar) {
        out.push(line);
        i += 1;
        continue;
      }
      const term = line.trim();
      const nextIsDef = i + 1 < lines.length && /^:[ \t]+\S/.test(lines[i + 1]);
      // 术语必须是新块首行：段落中间的 `: ` 行是普通文本，不能误转定义列表。
      const isTerm = term && nextIsDef && blockStart &&
        !/^([-*+]|\d+[.)])(\s|$)/.test(term) &&
        !/^[>#:|<]/.test(term) &&
        !/^(-{3,}|\*{3,}|_{3,})$/.test(term);
      if (!isTerm) {
        out.push(line);
        i += 1;
        blockStart = !term;
        continue;
      }
      const dds = [];
      i += 1;
      while (i < lines.length && /^:[ \t]+\S/.test(lines[i])) {
        dds.push('<dd>' + renderInlineMarkdown(lines[i].replace(/^:[ \t]+/, '')) + '</dd>');
        i += 1;
      }
      out.push('<dl><dt>' + renderInlineMarkdown(term) + '</dt>' + dds.join('') + '</dl>');
      blockStart = true;
    }
    return out.join('\n');
  }

  /* Lute 的 HTML2Md 反推 li.vditor-task + input 时有序序号会写成 0 加 NUL 控制字符，
   * 直接污染 md 文件。取值前把复选框预转为 [ ] / [x] 文本标记并摘掉任务类，
   * 走普通 li 序列化路径，序号正确、GFM 语义不变。
   * 复选框可能是 li 的直接子元素（紧凑列表），也可能包在 <p> 里（空行松散列表），
   * 两种形态都要预转；<p>/<wbr> 前导标签原样保留，闭合标签仍在后面。 */
  function fixTaskListHtml(html) {
    return String(html || '').replace(
      /<li(\s[^>]*)?>((?:\s*<(?:wbr\s*\/?|p[^>]*)>)*)\s*<input\b([^>]*\btype=["']?checkbox["']?[^>]*)>(\s*)/gi,
      function (match, attrs, lead, inputAttrs, gap2) {
        const checked = /\bchecked\b/i.test(inputAttrs);
        let a = attrs || '';
        a = a.replace(/\sclass="([^"]*)"/, function (m, cls) {
          const kept = cls.split(/\s+/).filter(function (n) {
            return n && !/^vditor-task/.test(n);
          }).join(' ');
          return kept ? ' class="' + kept + '"' : '';
        });
        return '<li' + a + '>' + lead + (checked ? '[x] ' : '[ ] ');
      });
  }

  /* 空任务项 `- [ ]`（无内容）Lute 不认为是任务，Md2VditorIRDOM/spin 输出
   * 字面 `[ ]` 文本的普通 li：导入含空待办的 md 会渲染成 bullet + 字面括号。
   * 输出侧统一过 normalizeTaskListHtml 把 li 起始的 [ ]/[x] 还原成复选框；
   * 该函数对已是任务 li、[链接](url)、行中 [文本] 均不动，幂等安全。 */

  /* 勾选只翻转 input.checked（IDL 属性），innerHTML 序列化只输出 HTML 特性，
   * Lute DOM→md 反推与 fixTaskListHtml 读的都是特性：不同步则写回变 [ ]，
   * spin 重建后勾选消失。取值前把特性与属性同步，勾选状态才能往返无损。 */
  function syncTaskCheckboxState(root) {
    const boxes = root.querySelectorAll('.vditor-task input[type="checkbox"]');
    for (let i = 0; i < boxes.length; i += 1) {
      const box = boxes[i];
      if (box.checked) box.setAttribute('checked', '');
      else box.removeAttribute('checked');
    }
  }

  /* ---- 列表输入竞态自愈 ----
   * 快速/IME 输入时 spin 在两次按键之间重建 DOM，会留下两种卡死形态：
   * 1) 光标标记夹进方括号：`[<wbr>]` / `[ <wbr>]` / `[x<wbr>]`——任务正则
   *    匹配不上，且行首 `[` 被 PUA 保护层冻结成字面文本，永远变不成复选框；
   *    把 wbr 挪到括号外（光标落在复选框后）。只处理 li 行首（含 <p>/<wbr>
   *    前导）的括号：行中 `[<wbr>]` 是用户正在敲的字面文本，绝不能动，
   *    否则改写文本节点会把光标甩到项尾（删除漂移）。
   * 2) li 里残留与列表标记相同的字面前缀（`- []买菜`、`- AAA`）：
   *    IME 的 spin 把 "- " 留成文本，后续 [] 转不成任务，导出还写成 \- 污染
   *    md。仅当 li 自己的 data-marker 与字面前缀一致且后跟空格才剥掉
   *    （重复标记），用户手写的其他文本不动。 */
  function healTaskCaretHtml(html) {
    return String(html || '').replace(
      /(<li(?:\s[^>]*)?>(?:\s*<(?:wbr\s*\/?|p[^>]*)>)*)[［【\[]([^\[\]［］【】]*?(?:<wbr\s*\/?>)[^\[\]［］【】]*?)[］】\]](?!\()/g,
      function (match, lead, inner) {
        const wbrs = inner.match(/<wbr\s*\/?>/g);
        if (!wbrs) return match;
        const rest = inner.replace(/<wbr\s*\/?>/g, '').replace(/[\s​]/g, '');
        if (rest !== '' && !/^[xｘ]$/i.test(rest)) return match;
        return lead + '[' + (rest ? 'x' : ' ') + ']' + wbrs.join('');
      });
  }
  function healLiMarkerHtml(html) {
    const markerOf = function (attrs) {
      const m = /\bdata-marker="([^"]*)"/.exec(attrs || '');
      return m ? m[1] : '';
    };
    const lead = '((?:\\s*<(?:wbr\\s*\\/?|p[^>]*)>)*)';
    // 重复标记 + 空格：剥掉字面前缀（后跟任务括号或普通文本都算），
    // 任务括号交给 normalizeTaskListHtml 转复选框。
    return String(html || '').replace(
      new RegExp('<li(\\s[^>]*)?>' + lead + '[\\s​]*([-*+]|\\d+[.)])([ \\t​]+)', 'g'),
      function (match, attrs, leadTags, bullet) {
        return markerOf(attrs) === bullet ? '<li' + (attrs || '') + '>' + leadTags : match;
      });
  }
  function healListTypingHtml(html) {
    return healLiMarkerHtml(healTaskCaretHtml(html));
  }

  /* spin 重建 <img> 时内联宽度样式会丢（尺寸存在 title marker 里），
   * 靠防抖回调补回会让每次按键都闪一次原尺寸（忽大忽小）。在 spin/IR
   * 渲染输出 HTML 上按相邻 title marker 同步注入 width，图片一出生就是
   * 正确尺寸；取值链路 HTML2Md 忽略 style，md 不受影响。 */
  function injectImageSizeStyle(html) {
    return String(html || '').replace(
      /(<span[^>]*\bdata-type="img"[^>]*>)([\s\S]*?)(<img\b)([^>]*?)(\/?>)/g,
      function (match, open, body, imgHead, attrs, close) {
        const t = /vditor-ir__marker--title[^>]*>"?w=(\d{1,3})%"?</.exec(body);
        if (!t) return match;
        const n = Number(t[1]);
        if (!(n >= 10 && n <= 100)) return match;
        if (/\bstyle\s*=/.test(attrs)) {
          attrs = attrs.replace(/\bstyle\s*=\s*"([^"]*)"/, function (m, css) {
            const kept = css.replace(/(^|;)\s*width\s*:[^;]*;?/g, '$1').replace(/^[\s;]+|[\s;]+$/g, '');
            return ' style="width: ' + n + '%;' + (kept ? ' ' + kept + ';' : '') + '"';
          });
        } else {
          attrs += ' style="width: ' + n + '%;"';
        }
        return open + body + imgHead + attrs + close;
      });
  }
  /* Vditor IR 的 spin 链路（SpinVditorIRDOM/SpinVditorDOM）输入是 DOM 片段
   * （<li>[]任务</li>），不是 Markdown 行文本，normalizeTaskLists 管不到 li 内文本，
   * 手敲 - []任务 在编辑器里只渲染成普通 bullet。这里把 li 起始处的
   * [] / [ ] / [x] 文本标记改写成任务 li（vditor-task + checkbox）再交给 Lute；
   * 已是任务 li 的原样保留，[链接](url) 与行中 [文本] 不受影响。 */
  function normalizeTaskListHtml(html) {
    return String(html || '').replace(
      // 中文输入法（搜狗/百度/Gboard 中文模式）打出的是全角［］/【】与全角ｘ，
      // 一并认作任务标记；括号内容仅限空/x，【重要】这类正常文本不受影响。
      // 可选的重复列表标记前缀（spin 竞态残留的 "- ［ ］"）仅在与 li 自身
      // data-marker 一致时剥掉，用户手写的其他字面前缀不动。
      /<li(\s[^>]*)?>((?:\s*<(?:wbr\s*\/?|p[^>]*)>)*)[\s​]*(?:​)?((?:[-*+]|\d+[.)])[ \t​]+)?[\s​]*[［【\[]\s*([xXｘＸ]?)\s*[］】\]](?!\()(?:[\s​]*)/gi,
      function (match, attrs, lead, dup, mark) {
        const a = attrs || '';
        if (a.indexOf('vditor-task') !== -1) return match;
        if (dup) {
          const m = /\bdata-marker="([^"]*)"/.exec(a);
          if (!m || m[1] !== dup.trim()) return match;
        }
        const checked = /^[xｘ]$/i.test(mark);
        let out = a;
        if (/\sclass=["'][^"']*["']/.test(out)) {
          out = out.replace(/\sclass=["']([^"']*)["']/, function (m, cls) {
            return ' class="' + cls + ' vditor-task"';
          });
        } else {
          out += ' class="vditor-task"';
        }
        return '<li' + out + '>' + lead +
          '<input type="checkbox"' + (checked ? ' checked' : '') + ' />';
      });
  }

  /* ---- 任务/列表文本的块级标记保护 ----
   * Lute 的 spin 是 HTML→md→解析 的往返：li 内容文本若以块级标记开头
   * （- 、1. 、> 、#、``` 等），会被重新解析成嵌套列表/引用——任务结构
   * 被打碎、文本丢失、wbr 光标标记丢失，表现为输入倒序、删除时光标漂移。
   * 解析前在标记前顶一个哨兵字符 U+E000 挡住块级解析，输出侧统一摘掉，
   * 对用户完全不可见；导出 md 时改用反斜杠转义，GitHub 渲染语义一致。
   * 段落块（不在 li 里的 <p>）不保护：Vditor 打字时正靠这个把 "- " 转成列表。 */
  const PUA = '';
  const BLOCK_START = /^(?:[-*+]|\d+[.)]|>|#|~{3,}|`{3,}|-{3,}|\*{3,}|_{3,}|\||\[)/;
  const MD_ESCAPE_START = /^(?:[-*+]|\d+[.)]|>|#|~{3,}|`{3,}|-{3,}|\*{3,}|_{3,}|\|)/;
  const HTML_PART_RE = /<[^>]*>|[^<]+/g;
  const LINE_START_TAGS = { li: true, wbr: true, br: true, p: true, input: true };

  function protectTextRun(text) {
    const m = /^(\s*)/.exec(text);
    const head = m[1];
    const rest = text.slice(head.length);
    return BLOCK_START.test(rest) ? head + PUA + rest : text;
  }

  /* 对 HTML 里 li 内容行首的文本块运行 fn：行首 = <li>/<wbr>/<br>/<p>/<input>
   * 之后紧跟的文本；li 嵌套与行内节点（<strong> 等）后的内容不处理。 */
  function mapLiLineStartText(html, fn) {
    const parts = String(html || '').match(HTML_PART_RE);
    if (!parts) return String(html || '');
    let liDepth = 0;
    let lastTag = '';
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i];
      if (part.charAt(0) === '<') {
        const m = /^<\/?([a-zA-Z][a-zA-Z0-9-]*)/.exec(part);
        if (m) {
          if (m[1].toLowerCase() === 'li') liDepth += part.charAt(1) === '/' ? -1 : 1;
          lastTag = part.charAt(1) === '/' ? '' : m[1].toLowerCase();
        } else {
          lastTag = '';
        }
        continue;
      }
      if (liDepth > 0 && LINE_START_TAGS[lastTag]) parts[i] = fn(part);
    }
    return parts.join('');
  }

  /* 软换行后敲横线/等号行（li 与 p 内文本 `\n---`）：Lute spin 的 HTML→md→解析
   * 往返会把它认成 setext 下划线，整段文字被吞成标题（输入期「乱码」根因）。
   * 与 protectTextRun 同机制：横线前顶 PUA 哨兵挡住块级解析，输出侧 stripPua
   * 摘掉，用户看到的始终是字面横线；导出时 escapeSetextUnderlines 补 \- 转义。
   * 光标 <wbr> 常夹在换行与横线之间（`文字\n<wbr>---`），须跨标签追踪
   * 「上一行已换行」状态；单个 -/= 也是 setext 下划线，同样保护。
   * 只保护软换行后的横线行：块首的 --- 仍走正常 hr/列表输入链路。 */
  function protectSoftBreakUnderlines(html) {
    const parts = String(html || '').match(HTML_PART_RE);
    if (!parts) return String(html || '');
    let depth = 0;
    // 当前文本行是否由软换行开启（li/p 内）；遇到块级标签或行内换行重置。
    let afterBreak = false;
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i];
      if (part.charAt(0) === '<') {
        const m = /^<\/?([a-zA-Z][a-zA-Z0-9-]*)/.exec(part);
        if (m) {
          const tag = m[1].toLowerCase();
          const closing = part.charAt(1) === '/';
          if (tag === 'li' || tag === 'p') {
            depth += closing ? -1 : 1;
            afterBreak = false;
          } else if (tag === 'br' && !closing) {
            afterBreak = depth > 0;
          } else if (tag !== 'wbr' && tag !== 'input' && tag !== 'img' && tag !== 'span') {
            // 其余元素（strong/em/code…）开新行内上下文，保守取消保护。
            afterBreak = false;
          }
        }
        continue;
      }
      if (depth <= 0) { afterBreak = false; continue; }
      // 文本段可能含多行：逐行处理，段尾状态传给下一段（wbr 不重置）。
      const segs = part.split('\n');
      for (let s = 0; s < segs.length; s += 1) {
        if (s > 0) afterBreak = true;
        if (afterBreak && /^[ \t​]*[-=]+[ \t​]*$/.test(segs[s]) && segs[s].trim()) {
          segs[s] = segs[s].replace(/([-=]+)/, PUA + '$1');
        }
        // 行内有其他实义字符则该行不再是纯横线行；空段保持状态。
        if (segs[s].trim()) afterBreak = false;
      }
      parts[i] = segs.join('\n');
    }
    return parts.join('');
  }

  /* md 源码侧的同类保护：列表行的内容以块级标记开头就顶哨兵；
   * 以 \- 转义形式开头的（导出产物）摘掉反斜杠还原成纯文本，
   * 用户在 md 里手写的 \- 与本工具导出的往返一致。围栏代码块内不动。 */
  function protectMdTaskContent(source) {
    const lines = String(source || '').replace(/\r\n?/g, '\n').split('\n');
    let fenceChar = '';
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
      if (fenceMatch) {
        const ch = fenceMatch[1].charAt(0);
        if (!fenceChar) fenceChar = ch;
        else if (ch === fenceChar) fenceChar = '';
        continue;
      }
      if (fenceChar) continue;
      const m = /^(\s*(?:>[ \t]?)*\s*)([-*+]|\d+[.)])([ \t]+)(\[[ xX]\][ \t]+)?([\s\S]*)$/.exec(line);
      if (!m) continue;
      const content = m[5];
      const esc = /^\\([-*+>#|`]|\d+[.)]|-{3,}|\*{3,}|_{3,}|~{3,}|`{3,})/.exec(content);
      if (esc) {
        lines[i] = line.slice(0, line.length - content.length) + PUA + content.slice(1);
      } else if (BLOCK_START.test(content)) {
        lines[i] = line.slice(0, line.length - content.length) + PUA + content;
      }
    }
    return lines.join('\n');
  }

  function stripPua(text) {
    return String(text || '').split(PUA).join('');
  }

  /* 导出 md：列表行内容以块级标记开头的补反斜杠转义（md 字符串层，
   * 不能在 HTML 文本里加——html2md 会把反斜杠再转义成 \\ 双重污染）。
   * GitHub 按 GFM 渲染 \- 为字面 "-"，与编辑器内文本一致；导入侧
   * protectMdTaskContent 的 \- 还原路径把反斜杠摘掉，往返无损。 */
  function escapeMdTaskContent(source) {
    const lines = String(source || '').replace(/\r\n?/g, '\n').split('\n');
    let fenceChar = '';
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
      if (fenceMatch) {
        const ch = fenceMatch[1].charAt(0);
        if (!fenceChar) fenceChar = ch;
        else if (ch === fenceChar) fenceChar = '';
        continue;
      }
      if (fenceChar) continue;
      const m = /^(\s*(?:>[ \t]?)*\s*)([-*+]|\d+[.)])([ \t]+)(\[[ xX]\][ \t]+)?([\s\S]*)$/.exec(line);
      if (!m) continue;
      const content = m[5];
      if (MD_ESCAPE_START.test(content)) {
        lines[i] = line.slice(0, line.length - content.length) + '\\' + content;
      }
    }
    return lines.join('\n');
  }

  /* 任务项勾选框与文字之间用 CSS margin 留白，不用文本空格：
   * 空格会被完成态的删除线划出一截线头。Lute 渲染任务标记会在
   * <input> 后补一个空格（[ ] 标记的分隔空格），这里在 spin/Md2HTML 的
   * 输出 HTML 上剪掉紧随复选框的这一个空格。
   * 绝不能在 DOM 上做（MutationObserver 里改 textContent 会拖动光标：
   * 逐字输入变倒序、删除文字时输入位置漂移），只能在 HTML 字符串层修。
   * 只删复选框后紧跟的一个空格；用户文本的前导空格、<wbr> 光标标记不动。 */
  function trimTaskMarkerSpace(html) {
    return String(html || '').replace(
      /(<input\b[^>]*\btype=["']?checkbox["']?[^>]*>)[ \t]/gi, '$1');
  }

  /* 软换行护尾：Chrome contenteditable 把块尾孤立 \n 当 filler，下次键入直接
   * 替换掉（Shift+Enter 的换行因此丢失）。spin 会剥掉文本里的零宽空格，故在
   * spin 输出侧给「有实际内容的 p/li 块尾换行」补回 ZWSP 护尾：非空文本挡住
   * filler 判定，光标落在 ZWSP 之后续敲。ZWSP 不可见，且 Lute 反推/导出自动
   * 剥离（实测 md 干净）；空块（<p>\n</p> 占位）不补，避免破坏空编辑器判定。 */
  function guardSoftBreakTail(html) {
    return String(html || '').replace(
      /(<(?:p|li)\b[^>]*>)([\s\S]*?)\n((?:<wbr>)?<\/(?:p|li)>)/g,
      function (match, open, body, tail) {
        return /\S/.test(body) ? open + body + '\n​' + tail : match;
      });
  }

  /* 编辑器 IR 的实时渲染走 Lute 的 spin/Md2HTML，统一包一层任务列表容错，
   * 手写不规范的任务列表在编辑器里也能渲染出复选框。
   * Md2HTML/Md2VditorIRDOM 收 Markdown 源码，代码围栏内可能有字面 <li>，
   * 只做行级规范化；SpinVditorIRDOM/SpinVditorDOM 收 DOM 片段（代码块内容
   * 已转义成 &lt;li&gt;，不会误中），做 HTML 级改写。 */
  const DOM_SPIN_METHODS = { SpinVditorIRDOM: true, SpinVditorDOM: true };
  function wrapLuteInstance(lute) {
    if (!lute || lute.__taskLenient) return lute;
    ['Md2HTML', 'SpinVditorIRDOM', 'SpinVditorDOM', 'Md2VditorIRDOM'].forEach(function (name) {
      const orig = lute[name];
      if (typeof orig !== 'function') return;
      try {
        lute[name] = function (text) {
          const isDom = DOM_SPIN_METHODS[name];
          let input = isDom ? normalizeTaskListHtml(healListTypingHtml(text)) : text;
          input = normalizeTaskLists(isDom ? input : stripInvisibleNoise(input));
          if (!isDom) input = normalizeSetextLines(input, true);
          input = isDom ? protectSoftBreakUnderlines(mapLiLineStartText(input, protectTextRun))
                        : protectMdTaskContent(input);
          // 自愈必须在摘 PUA 之前：用户手写的字面 "\- " 受哨兵保护，
          // 正则匹配不上；竞态产生的重复标记没有哨兵，才会被剥掉。
          let out = trimTaskMarkerSpace(normalizeTaskListHtml(stripPua(healListTypingHtml(orig.call(lute, input)))));
          if (isDom || name === 'Md2VditorIRDOM') out = injectImageSizeStyle(out);
          if (isDom) out = guardSoftBreakTail(out);
          return out;
        };
      } catch (err) { /* 只读方法跳过 */ }
    });
    // HTML2Md 反推是写 md 文件的取值来源，须绕开有序任务序号的 NUL 污染；
    // 导出后在 md 字符串层给 li 内容行首的块级标记补反斜杠转义，
    // GitHub 渲染语义一致，protectMdTaskContent 的 \- 还原路径再完美读回。
    const origHtml2Md = lute.HTML2Md;
    if (typeof origHtml2Md === 'function') {
      try {
        lute.HTML2Md = function (html) {
          return escapeSetextUnderlines(escapeMdTaskContent(stripPua(origHtml2Md.call(lute, fixTaskListHtml(html)))));
        };
      } catch (err) { /* 只读方法跳过 */ }
    }
    // IR 编辑器的真实取值链路是 VditorIRDOM2Md（getValue），同样过 setext
    // 出口转义与块级标记转义，软换行敲出的横线行写回 md 是字面文本。
    const origIr2Md = lute.VditorIRDOM2Md;
    if (typeof origIr2Md === 'function') {
      try {
        lute.VditorIRDOM2Md = function (html) {
          return escapeSetextUnderlines(escapeMdTaskContent(stripPua(origIr2Md.call(lute, fixTaskListHtml(html)))));
        };
      } catch (err) { /* 只读方法跳过 */ }
    }
    // 标题 ID（### 标题 {#id}）是扩展语法，Lute 默认关；编辑器与预览统一开启。
    try { if (typeof lute.SetHeadingID === 'function') lute.SetHeadingID(true); } catch (err) { /* 跳过 */ }
    // 高亮（==文本==）与编辑器 preview.markdown.mark 配置保持一致。
    try { if (typeof lute.SetMark === 'function') lute.SetMark(true); } catch (err) { /* 跳过 */ }
    try { lute.__taskLenient = true; } catch (err) { /* 不可扩展对象跳过 */ }
    return lute;
  }

  function hookLenientLute() {
    const lute = window.Lute;
    if (!lute || typeof lute.New !== 'function' || lute.__taskLenient) return;
    const origNew = lute.New;
    lute.New = function () {
      return wrapLuteInstance(origNew.apply(lute, arguments));
    };
    try { lute.__taskLenient = true; } catch (err) { /* 跳过 */ }
  }
  /* lute.min.js 由 Vditor 在创建编辑器时才异步注入，顶层 hook 会错过赋值，
   * 拦截 window.Lute 的 setter 保证脚本一落地就完成包装。 */
  (function installLuteHook() {
    hookLenientLute();
    let luteValue = window.Lute;
    try {
      Object.defineProperty(window, 'Lute', {
        configurable: true,
        get: function () { return luteValue; },
        set: function (value) { luteValue = value; hookLenientLute(); }
      });
    } catch (err) { /* 定义失败时依赖各调用点补 hook */ }
  })();

  async function renderMarkdown(source) {
    const text = normalizeDefLists(await swapDataUrisForRenderFast(normalizeImageLinks(
      normalizeSetextLines(normalizeTaskLists(stripInvisibleNoise(source)), true))));
    // 首选 Vditor 自带的 Lute：高亮、公式、mermaid、任务列表、脚注与编辑器同一套解析。
    if (window.Lute && typeof window.Lute.New === 'function') {
      try {
        if (!previewLute) previewLute = window.Lute.New();
        if (previewLute.SetMark) previewLute.SetMark(true);
        // sub/sup 与编辑器保持一致关闭：Vditor IR 粘贴链路对 ~x~/^x^ 的往返
        // 会写坏源码（保真优先，且 Typora 默认也不开启这两个扩展）。
        if (previewLute.SetSanitize) previewLute.SetSanitize(true);
        if (previewLute.SetGFMAutoLink) previewLute.SetGFMAutoLink(true);
        const html = previewLute.Md2HTML(text);
        return window.DOMPurify
          ? window.DOMPurify.sanitize(html, {
            USE_PROFILES: { html: true },
            FORBID_TAGS: ['style', 'iframe', 'form', 'object', 'embed'],
            FORBID_ATTR: ['style'],
            // blob: 仅限本页面自建的会话图片替身（长 base64 的显示短地址）。
            ALLOWED_URI_REGEXP: /^(?:(?:(?:f|ht)tps?|mailto|tel|callto|sms|cid|xmpp|blob):|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i
          })
          : html;
      } catch (err) {
        /* fall through */
      }
    }
    if (window.marked && typeof window.marked.parse === 'function' && window.DOMPurify) {
      try {
        ensureMarkedExtensions();
        const html = window.marked.parse(text, { gfm: true, breaks: true });
        return window.DOMPurify.sanitize(html, {
          USE_PROFILES: { html: true },
          FORBID_TAGS: ['style', 'iframe', 'form', 'object', 'embed'],
          FORBID_ATTR: ['style'],
          ALLOWED_URI_REGEXP: /^(?:(?:(?:f|ht)tps?|mailto|tel|callto|sms|cid|xmpp|blob):|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i
        });
      } catch (err) {
        /* fall through to the local renderer */
      }
    }
    return renderMarkdownFallback(text);
  }

  let previewLute = null;
  let markedExtended = false;

  function ensureMarkedExtensions() {
    if (markedExtended || !window.marked || typeof window.marked.use !== 'function') return;
    markedExtended = true;
    // Typora 扩展语法：==高亮==（marked 默认不认）。sub/sup 不开，与编辑器一致。
    window.marked.use({ extensions: [
      {
        name: 'mdMark', level: 'inline',
        start: function (src) { return src.indexOf('=='); },
        tokenizer: function (src) {
          const m = /^==([^=\n]+)==/.exec(src);
          if (m) return { type: 'mdMark', raw: m[0], text: m[1] };
        },
        renderer: function (token) { return '<mark>' + this.parser.parseInline(token.text) + '</mark>'; }
      }
    ] });
  }

  function decorateMarkdown(root) {
    if (!root) return;
    root.querySelectorAll('a').forEach(function (link) {
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
    });
    root.querySelectorAll('img').forEach(function (img) {
      img.loading = 'lazy';
      img.decoding = 'async';
      upgradeImageSrc(img);
      watchImage(img);
      applyImageSize(img, imageSizePercent(img.getAttribute('title')));
      bindImageZoom(img);
    });
    renderPreviewExtras(root);
  }

  // Lute 输出里公式/图表是待渲染的占位；用 Vditor 的静态渲染器补齐（资源已内置本地）。
  function renderPreviewExtras(root) {
    if (!window.Vditor) return;
    const opts = { cdn: 'assets/vendor/vditor', math: { engine: 'KaTeX' } };
    try {
      if (root.querySelector('.language-math') && window.Vditor.mathRender) {
        window.Vditor.mathRender(root, opts);
      }
      if (root.querySelector('.language-mermaid') && window.Vditor.mermaidRender) {
        window.Vditor.mermaidRender(root, 'assets/vendor/vditor', 'classic');
      }
      if (root.querySelector('pre code') && window.Vditor.highlightRender) {
        window.Vditor.highlightRender({ enable: true, style: 'github', lineNumber: false },
          root, 'assets/vendor/vditor');
      }
    } catch (err) { /* 渲染扩展失败不影响正文 */ }
  }

  function renderMarkdownFallback(source) {
    const text = String(source || '').replace(/\r\n?/g, '\n');
    const lines = text.split('\n');
    const out = [];
    let i = 0;

    function isBlockStart(line) {
      return /^(#{1,6}\s|```|~~~|>\s?|\s*(?:[-*+]|\d+\.)\s+|(?:\*\s*){3,}$|(?:-\s*){3,}$|(?:_\s*){3,}$)/.test(line);
    }

    while (i < lines.length) {
      const line = lines[i];
      if (!line.trim()) {
        i += 1;
        continue;
      }

      let match = /^\s*(```|~~~)\s*([^\s`]*)\s*$/.exec(line);
      if (match) {
        const fence = match[1];
        const lang = match[2];
        i += 1;
        const code = [];
        while (i < lines.length && !lines[i].trim().startsWith(fence)) {
          code.push(lines[i]);
          i += 1;
        }
        if (i < lines.length) i += 1;
        out.push('<pre><code' + (lang ? ' class="language-' + esc(lang) + '"' : '') + '>' +
          esc(code.join('\n')) + '</code></pre>');
        continue;
      }

      match = /^(#{1,6})\s+(.*)$/.exec(line);
      if (match) {
        const level = match[1].length;
        out.push('<h' + level + '>' + renderInlineMarkdown(match[2]) + '</h' + level + '>');
        i += 1;
        continue;
      }

      if (/^\s*(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/.test(line)) {
        out.push('<hr>');
        i += 1;
        continue;
      }

      if (/^\s*>/.test(line)) {
        const quote = [];
        while (i < lines.length && /^\s*>/.test(lines[i])) {
          quote.push(lines[i].replace(/^\s*>\s?/, ''));
          i += 1;
        }
        out.push('<blockquote>' + renderMarkdownFallback(quote.join('\n')) + '</blockquote>');
        continue;
      }

      match = /^(\s*)([-*+]|\d+\.)\s+(.*)$/.exec(line);
      if (match) {
        const ordered = /\d+\./.test(match[2]);
        const items = [];
        while (i < lines.length) {
          const item = /^(\s*)([-*+]|\d+\.)\s+(.*)$/.exec(lines[i]);
          if (!item || /\d+\./.test(item[2]) !== ordered) break;
          let content = item[3];
          const task = /^\[([ xX]?)\]\s*(.*)$/.exec(content);
          let prefix = '';
          if (task) {
            prefix = '<span class="md-task" aria-hidden="true">' +
              (task[1].toLowerCase() === 'x' ? '✓' : '○') + '</span> ';
            content = task[2];
          }
          items.push('<li>' + prefix + renderInlineMarkdown(content) + '</li>');
          i += 1;
        }
        const tag = ordered ? 'ol' : 'ul';
        out.push('<' + tag + '>' + items.join('') + '</' + tag + '>');
        continue;
      }

      const paragraph = [];
      while (i < lines.length && lines[i].trim() && !isBlockStart(lines[i])) {
        paragraph.push(lines[i]);
        i += 1;
      }
      out.push('<p>' + renderInlineMarkdown(paragraph.join('\n')).replace(/\n/g, '<br>') + '</p>');
    }

    return out.join('');
  }

  /* ---- 图片显示：本地路径解析 / 粘贴 blob 内嵌 / 失效占位 ----
   * 编辑器里只改 img.src 与节点 class/data 属性（不动 marker 文本），
   * getValue 仍返回用户原始 Markdown；blob 与本机绝对路径内嵌是改写源码的场景。 */
  const IMG_EXT_RE = /\.(png|jpe?g|gif|webp|bmp|svg|avif|ico)(\?|#|$)/i;
  const imageSrcCache = new Map();

  function isInlineOrRemoteSrc(src) {
    return /^(data:|https?:|blob:)/i.test(src || '');
  }

  // 长 base64 只留在 MD 源码与折叠闭包里：DOM 显示与 Lute 解析一律用会话级 blob 短地址。
  // 否则 MB 级字符串进 innerHTML / spin / Md2HTML，每次按键与每次预览都重解析卡秒级。
  const dataUriBlobCache = new Map();
  const blobUriCache = new Map();
  // 同一张图（data URI / blob 地址）并发入库只跑一次：压缩、哈希、写盘共享结果。
  const imageIngestTasks = new Map();
  // data URI → blob 替身的转换任务单飞：并发折叠共享一次原生解码。
  const dataUriFoldTasks = new Map();

  async function dataUriToBlobUrlFast(uri) {
    if (!/^data:image\//i.test(uri)) return '';
    const hit = dataUriBlobCache.get(uri);
    if (hit) return hit;
    const running = dataUriFoldTasks.get(uri);
    if (running) return running;
    const task = (async function () {
      const blob = await blobFromUri(uri);
      if (!blob) return '';
      const url = URL.createObjectURL(blob);
      dataUriBlobCache.set(uri, url);
      blobUriCache.set(url, uri);
      return url;
    })();
    dataUriFoldTasks.set(uri, task);
    try {
      return await task;
    } finally {
      dataUriFoldTasks.delete(uri);
    }
  }

  // 换文件 / 导入新内容时释放旧会话的图片替身：base64 双份驻留与 blob 句柄
  // 若不回收，长会话内存无界增长。调用后必须紧接着 render() 重建显示。
  function resetImageCaches() {
    blobUriCache.forEach(function (uri, url) {
      try { URL.revokeObjectURL(url); } catch (err) { /* 忽略 */ }
    });
    blobUriCache.clear();
    dataUriBlobCache.clear();
    imageSrcCache.clear();
    imageIngestTasks.clear();
    dataUriFoldTasks.clear();
  }

  // fetch 原生解码 data:/blob: 地址，避免 MB 级 base64 在主线程逐字符转字节。
  async function blobFromUri(uri) {
    try {
      const resp = await fetch(uri);
      if (resp.ok) return await resp.blob();
    } catch (err) { /* 忽略 */ }
    return null;
  }

  // 渲染/折叠前把长 data URI 换成 blob 短地址：原生解码逐张让出主线程。
  async function swapDataUrisForRenderFast(source) {
    const text = String(source || '');
    // 无 data URI 直接返回：MB 级纯文本跑回溯型正则既慢又可能栈溢出。
    if (text.indexOf('data:image/') < 0) return text;
    const uris = [];
    const seen = new Set();
    let m;
    LONG_DATA_URI_RE.lastIndex = 0;
    while ((m = LONG_DATA_URI_RE.exec(text)) !== null) {
      if (!seen.has(m[2])) { seen.add(m[2]); uris.push(m[2]); }
    }
    if (!uris.length) return text;
    const swaps = new Map();
    for (let i = 0; i < uris.length; i += 1) {
      const url = await dataUriToBlobUrlFast(uris[i]);
      if (url) swaps.set(uris[i], url);
    }
    if (!swaps.size) return text;
    return text.replace(LONG_DATA_URI_RE, function (match, head, uri) {
      return head + (swaps.get(uri) || uri);
    });
  }

  // 飞书等粘贴产物会把图片写成 [无法显示](data:image/…) 链接形态：
  // 编辑器铺出整段 base64 原文、点击也不显示图。统一修回图片语法。
  function normalizeImageLinks(source) {
    return String(source || '').replace(/(^|[^!\\])\[([^\]\n]*)\]\((data:image\/[^)\s]+)\)/g,
      function (match, head, label, uri) { return head + '![' + label + '](' + uri + ')'; });
  }

  const LONG_DATA_URI_RE = /(!\[[^\]\n]*\]\()(data:image\/[^\s)"'<>]{4096,})/g;
  function unquoteImageSrc(src) {
    let value = String(src || '').trim();
    // Lute 渲染会把地址整体百分号编码（%22C:%5C…%22），先还原再剥引号。
    if (/%[0-9a-f]{2}/i.test(value)) {
      try { value = decodeURIComponent(value); } catch (err) { /* 保留原样 */ }
    }
    return /^"[^"]*"$/.test(value) || /^'[^']*'$/.test(value) ? value.slice(1, -1) : value;
  }

  // 本机绝对路径（C:\…、C:/…、\\server\…、file:///…），可带成对引号。
  function localAbsImagePath(src) {
    let value = unquoteImageSrc(src);
    if (/^file:\/\/\//i.test(value)) {
      try { value = decodeURIComponent(value.replace(/^file:\/\/\//i, '')); }
      catch (err) { return ''; }
    }
    value = value.replace(/\\/g, '/');
    return /^[a-z]:\//i.test(value) || /^\/\//.test(value) ? value : '';
  }

  function blobToDataUrl(blob) {
    return new Promise(function (resolve, reject) {
      const reader = new FileReader();
      reader.onload = function () { resolve(String(reader.result)); };
      reader.onerror = function () { reject(reader.error || new Error('读取失败')); };
      reader.readAsDataURL(blob);
    });
  }

  /* ---- 图片外置附件 ----
   * MD 里只存相对路径 ![alt](<base>.assets/<sha256前16位>.<ext>)，字节写进 MD 同目录
   * 的附件文件夹：内容哈希命名天然去重，插入时压缩，MD 本体永远只有纯文本。
   * 写入通道按环境选择：桌面/安卓原生桥 → 浏览器目录句柄 → 本机服务 /api/asset
   * → 云端仓库（静态托管）；都不可用时回退压缩内嵌，图片绝不丢。 */
  const ASSET_MAX_BYTES = 8 * 1024 * 1024;
  const ASSET_EXT_MIME = {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
    webp: 'image/webp', bmp: 'image/bmp', svg: 'image/svg+xml',
    avif: 'image/avif', ico: 'image/x-icon'
  };
  const ASSET_MIME_EXT = {
    'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp',
    'image/bmp': 'bmp', 'image/svg+xml': 'svg', 'image/avif': 'avif', 'image/x-icon': 'ico'
  };
  const ASSET_REF_PATH_RE = /^[^/\\]+\.assets\/[0-9a-f]{16}\.(?:png|jpe?g|gif|webp|bmp|svg|avif|ico)$/i;
  // 目录段排除 Markdown 图片语法字符（![]() 等），避免把 ![](xx.assets/… 整段吞进路径。
  const ASSET_SCAN_RE = /[^\s()"'<>\[\]!\\]+\.assets\/[0-9a-f]{16}\.(?:png|jpe?g|gif|webp|bmp|svg|avif|ico)/gi;
  const INLINE_MIGRATE_MIN = 100 * 1024;

  function assetsDirName() {
    return (fileName || '人生日历.md').replace(/\.(md|markdown)$/i, '') + '.assets';
  }

  function isAssetRef(src) {
    return ASSET_REF_PATH_RE.test(unquoteImageSrc(src));
  }

  function collectAssetRefs(text) {
    // 旧版整篇跑 [^\s…]+\.assets/… 正则：中文正文没有空格，字符类在长行上
    // 逐位回溯，MB 级文本一次扫描数百毫秒（每次推送/拉取/导出都跑）。
    // 改为按「排除字符分隔的连续段」线性切分：每段内找最后一个合法
    // .assets/<16位哈希>.<扩展名>，从段首吞到该尾部——与旧正则的贪婪语义
    // 逐字节一致，整体 O(n)。
    const source = String(text || '');
    const out = [];
    const seen = new Set();
    const sep = /[\s()"'<>\[\]!\\]+/g;
    const inner = /\.assets\//gi;
    const tailRe = /^[0-9a-f]{16}\.(?:png|jpe?g|gif|webp|bmp|svg|avif|ico)/i;
    const handleRun = function (start, end) {
      if (end - start < 29) return; // 最短合法引用：1 字符目录 + .assets/ + 16 哈希 + .png
      const run = source.slice(start, end);
      inner.lastIndex = 0;
      let lastEnd = -1;
      let hit;
      while ((hit = inner.exec(run))) {
        if (hit.index === 0) continue; // 目录段至少一个字符
        const tail = tailRe.exec(run.slice(hit.index + 8));
        if (tail) lastEnd = hit.index + 8 + tail[0].length;
      }
      if (lastEnd > 0) {
        const ref = run.slice(0, lastEnd);
        if (!seen.has(ref)) { seen.add(ref); out.push(ref); }
      }
    };
    let runStart = 0;
    let m;
    while ((m = sep.exec(source))) {
      handleRun(runStart, m.index);
      runStart = m.index + m[0].length;
    }
    handleRun(runStart, source.length);
    return out;
  }

  function localServerAvailable() {
    return /^https?:$/.test(location.protocol) &&
      /^(127\.0\.0\.1|localhost|\[::1\])$/i.test(location.hostname);
  }

  function dataUrlMime(uri) {
    const comma = uri.indexOf(',');
    return comma > 5 ? uri.slice(5, comma).replace(/;base64$/i, '') : 'image/png';
  }

  // FileReader 异步编码：MB 级字节 → base64 不占主线程逐块拼串。
  function blobToBase64(blob) {
    return new Promise(function (resolve, reject) {
      const reader = new FileReader();
      reader.onload = function () {
        const uri = String(reader.result);
        resolve(uri.slice(uri.indexOf(',') + 1));
      };
      reader.onerror = function () { reject(reader.error || new Error('编码失败')); };
      reader.readAsDataURL(blob);
    });
  }

  async function bytesToDataUrlFast(bytes, mime) {
    return await blobToDataUrl(new Blob([bytes], { type: mime || 'image/png' }));
  }

  // crypto.subtle 在非安全上下文（局域网 http）不可用：备一份纯 JS SHA-256。
  async function sha256HexSync(bytes) {
    const K = [
      0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
      0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
      0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
      0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
      0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
      0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
      0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
      0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
    ];
    const H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
    const len = bytes.length;
    const padded = new Uint8Array(((len + 8) >> 6 << 6) + 64);
    padded.set(bytes);
    padded[len] = 0x80;
    const view = new DataView(padded.buffer);
    view.setUint32(padded.length - 4, len << 3, false);
    view.setUint32(padded.length - 8, Math.floor(len / 536870912), false);
    const w = new Uint32Array(64);
    for (let off = 0; off < padded.length; off += 64) {
      // 每 256KB 让出一次主线程：几 MB 图片的纯 JS 哈希不再一次性卡死页面，
      // 也不至于每 64 字节一个宏任务把哈希拖成分钟级。
      if ((off & 0x3FFFF) === 0 && off > 0) {
        await yieldToMain();
      }
      for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(off + i * 4, false);
      for (let i = 16; i < 64; i += 1) {
        const a = w[i - 15]; const b = w[i - 2];
        const s0 = ((a >>> 7) | (a << 25)) ^ ((a >>> 18) | (a << 14)) ^ (a >>> 3);
        const s1 = ((b >>> 17) | (b << 15)) ^ ((b >>> 19) | (b << 13)) ^ (b >>> 10);
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
      }
      let a = H[0]; let b = H[1]; let c = H[2]; let d = H[3];
      let e = H[4]; let f = H[5]; let g = H[6]; let h = H[7];
      for (let i = 0; i < 64; i += 1) {
        const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
        const ch = (e & f) ^ (~e & g);
        const t1 = (h + S1 + ch + K[i] + w[i]) >>> 0;
        const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
        const maj = (a & b) ^ (a & c) ^ (b & c);
        const t2 = (S0 + maj) >>> 0;
        h = g; g = f; f = e; e = (d + t1) >>> 0;
        d = c; c = b; b = a; a = (t1 + t2) >>> 0;
      }
      H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0; H[2] = (H[2] + c) >>> 0; H[3] = (H[3] + d) >>> 0;
      H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0; H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + h) >>> 0;
    }
    return H.map(function (n) { return n.toString(16).padStart(8, '0'); }).join('');
  }

  async function sha256Hex(bytes) {
    const diagOn = !!(window.LifeDiag && LifeDiag.enabled());
    const diagT0 = diagOn ? performance.now() : 0;
    const diagSize = diagOn ? LifeDiag.sizeBucket(bytes.length || bytes.byteLength || 0) : '';
    if (window.crypto && window.crypto.subtle && window.crypto.subtle.digest) {
      try {
        const digest = await window.crypto.subtle.digest('SHA-256', bytes);
        if (diagOn) LifeDiag.mark('hash', performance.now() - diagT0, { channel: 'subtle', size: diagSize });
        return Array.prototype.map.call(new Uint8Array(digest), function (b) {
          return b.toString(16).padStart(2, '0');
        }).join('');
      } catch (err) { /* 落到纯 JS 实现 */ }
    }
    const out = await sha256HexSync(bytes);
    if (diagOn) LifeDiag.mark('hash', performance.now() - diagT0, { channel: 'main', size: diagSize });
    return out;
  }

  // 插入时压缩：最长边 1600px、WebP 质量 0.8；动图（GIF / 动画 WebP / APNG）与
  // SVG 原样保留，压缩结果不比原图小也保留原图。小图（≤64KB）不动，保住截图文字清晰度。
  const compressedBlobs = new WeakMap();
  async function compressImageBlob(blob) {
    if (compressedBlobs.has(blob)) return blob;
    const out = await compressImageBlobImpl(blob);
    compressedBlobs.set(blob, true);
    compressedBlobs.set(out, true);
    return out;
  }
  async function compressImageBlobImpl(blob) {
    const type = (blob.type || '').toLowerCase();
    if (/^image\/(gif|svg\+xml|avif)$/.test(type) || blob.size <= 64 * 1024) return blob;
    const head = new Uint8Array(await blob.slice(0, 1024).arrayBuffer());
    const headText = Array.prototype.map.call(head, function (b) {
      return b >= 32 && b < 127 ? String.fromCharCode(b) : '.';
    }).join('');
    if (type === 'image/webp' && headText.indexOf('ANIM') >= 0) return blob;
    if (type === 'image/png' && headText.indexOf('acTL') >= 0) return blob;
    let source = null;
    let width = 0;
    let height = 0;
    let objectUrl = '';
    try {
      if (typeof createImageBitmap === 'function') {
        source = await createImageBitmap(blob);
        width = source.width;
        height = source.height;
      }
    } catch (err) {
      source = null;
    }
    if (!source) {
      try {
        objectUrl = URL.createObjectURL(blob);
        source = await new Promise(function (resolve, reject) {
          const image = new Image();
          image.onload = function () { resolve(image); };
          image.onerror = function () { reject(new Error('decode')); };
          image.src = objectUrl;
        });
        width = source.naturalWidth;
        height = source.naturalHeight;
      } catch (err) {
        if (objectUrl) URL.revokeObjectURL(objectUrl);
        return blob;
      }
    }
    try {
      if (!width || !height) return blob;
      const scale = Math.min(1, 1600 / Math.max(width, height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(width * scale));
      canvas.height = Math.max(1, Math.round(height * scale));
      const ctx = canvas.getContext('2d');
      if (!ctx) return blob;
      ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
      const encoded = await new Promise(function (resolve) {
        canvas.toBlob(function (result) { resolve(result); }, 'image/webp', 0.8);
      });
      if (encoded && encoded.size > 0 && encoded.size < blob.size) return encoded;
      return blob;
    } finally {
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      if (source && typeof source.close === 'function') source.close();
    }
  }

  /* 浏览器目录句柄：FSA 文件句柄拿不到父目录，首次外置时请用户选一次
   * 「日历文件所在文件夹」，校验里面确有该 MD 后持久化，之后不再询问。 */
  let assetsDirHandle = null;
  let assetsDirFor = '';
  // 同一会话只问一次目录：用户取消后不再反复弹选择器（设置里主动外置时重置）。
  let assetsDirPromptTask = null;
  let assetsDirDeclined = false;

  async function storeAssetsDir(handle) {
    try {
      const db = await openHandleDb();
      await new Promise(function (resolve, reject) {
        const tx = db.transaction('handles', 'readwrite');
        tx.objectStore('handles').put({ name: fileName, handle: handle }, 'assetsDir');
        tx.oncomplete = function () { resolve(); };
        tx.onerror = function () { reject(tx.error); };
        tx.onabort = function () { reject(tx.error); };
      });
      db.close();
    } catch (err) { /* 存不下只是下次再选一次 */ }
  }

  async function loadStoredAssetsDir() {
    try {
      const db = await openHandleDb();
      const value = await new Promise(function (resolve, reject) {
        const tx = db.transaction('handles', 'readonly');
        const request = tx.objectStore('handles').get('assetsDir');
        request.onsuccess = function () { resolve(request.result || null); };
        request.onerror = function () { reject(request.error); };
      });
      db.close();
      return value && value.handle ? value : null;
    } catch (err) {
      return null;
    }
  }

  async function dirPermission(handle, allowPrompt) {
    try {
      if (typeof handle.queryPermission !== 'function') return 'granted';
      let permission = await handle.queryPermission({ mode: 'readwrite' });
      if (permission !== 'granted' && allowPrompt && typeof handle.requestPermission === 'function') {
        permission = await handle.requestPermission({ mode: 'readwrite' });
      }
      return permission;
    } catch (err) {
      return 'denied';
    }
  }

  async function ensureAssetsDirHandle(allowPrompt) {
    if (!supportsFsa || typeof window.showDirectoryPicker !== 'function') return null;
    if (assetsDirHandle && assetsDirFor === fileName) {
      if (await dirPermission(assetsDirHandle, allowPrompt) === 'granted') return assetsDirHandle;
    }
    const stored = await loadStoredAssetsDir();
    if (stored && stored.name === fileName) {
      assetsDirHandle = stored.handle;
      assetsDirFor = fileName;
      if (await dirPermission(assetsDirHandle, allowPrompt) === 'granted') return assetsDirHandle;
    }
    if (!allowPrompt || assetsDirDeclined) return null;
    // 已有选择器在等用户：不再叠第二个对话框；本次图片先走其余通道。
    if (assetsDirPromptTask) return null;
    assetsDirPromptTask = (async function () {
      setNotice('图片将存进日历旁边的「' + assetsDirName() + '」附件文件夹，请选择日历文件所在文件夹（只需一次）', false);
      let picked;
      try {
        picked = await window.showDirectoryPicker({ mode: 'readwrite', id: 'life-assets' });
      } catch (err) {
        assetsDirDeclined = true;
        return null;
      }
      if (fileName) {
        try {
          await picked.getFileHandle(fileName);
        } catch (err) {
          setNotice('所选文件夹里没有 ' + fileName + '，图片先压缩内嵌保存；可在设置里「外置内嵌图片」重选文件夹', true);
          return null;
        }
      }
      assetsDirHandle = picked;
      assetsDirFor = fileName;
      await storeAssetsDir(picked);
      return picked;
    })();
    try {
      return await assetsDirPromptTask;
    } finally {
      assetsDirPromptTask = null;
    }
  }

  async function writeAssetViaDir(dirHandle, name, bytes) {
    const folder = await dirHandle.getDirectoryHandle(assetsDirName(), { create: true });
    let existing = null;
    try { existing = await folder.getFileHandle(name); } catch (err) { existing = null; }
    if (existing) {
      const file = await existing.getFile();
      if (file.size === bytes.length) return true;
    }
    const handle = await folder.getFileHandle(name, { create: true });
    const writable = await handle.createWritable();
    try {
      await writable.write(bytes);
      await writable.close();
    } catch (err) {
      try { await writable.abort(); } catch (ignored) { /* 忽略 */ }
      throw err;
    }
    return true;
  }

  let inlineFallbackNoticed = false;
  function noticeInlineFallback() {
    if (inlineFallbackNoticed) return;
    inlineFallbackNoticed = true;
    setNotice('当前环境无法写入附件文件夹，图片已压缩内嵌进 MD（连接保存位置或云端后可外置）', false);
  }

  // 写入一张附件。allowPrompt=false 用于无用户手势的自动流程（云端拉取补图）。
  // 通道优先级：原生桥 → 已授权目录句柄 → 本机服务（未连接 FSA 文件时）→
  // 目录选择（有手势时问一次）→ 云端仓库；都不行由调用方回退压缩内嵌。
  async function writeAssetBytes(name, bytes, mime, allowPrompt) {
    if (!bytes || !bytes.length || bytes.length > ASSET_MAX_BYTES) return false;
    const dir = assetsDirName();
    if (bridgeFile()) {
      const dataUrl = await bytesToDataUrlFast(bytes, mime);
      let res = await bridgeCallChecked(function () {
        return LifeBridgeClient.saveAsset(dir, name, dataUrl);
      });
      if (res && res.needTree && allowPrompt && !assetsDirDeclined) {
        const pick = await bridgeCallChecked(function () {
          return LifeBridgeClient.pickAssetsDir();
        });
        if (pick && pick.ok) {
          res = await bridgeCallChecked(function () {
            return LifeBridgeClient.saveAsset(dir, name, dataUrl);
          });
        } else if (pick && pick.canceled) {
          // 用户取消授权：图片回退内嵌保存，本会话不再反复弹目录选择。
          assetsDirDeclined = true;
          noticeInlineFallback();
        }
      }
      return !!(res && res.ok);
    }
    const hasDirPicker = supportsFsa && typeof window.showDirectoryPicker === 'function';
    if (hasDirPicker) {
      const dirHandle = await ensureAssetsDirHandle(false);
      if (dirHandle) {
        try {
          return await writeAssetViaDir(dirHandle, name, bytes);
        } catch (err) { /* 落到其余通道 */ }
      }
    }
    // 本机服务页且未用文件选择器连接别的文件：附件就写服务目录（MD 默认所在地）。
    if (localServerAvailable() && !fileHandle) {
      try {
        const resp = await fetch('/api/asset', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ dir: dir, name: name, dataUrl: await bytesToDataUrlFast(bytes, mime) })
        });
        const data = await resp.json();
        if (data && data.ok) return true;
      } catch (err) { /* 落到其余通道 */ }
    }
    if (hasDirPicker && allowPrompt) {
      const dirHandle = await ensureAssetsDirHandle(true);
      if (dirHandle) {
        try {
          return await writeAssetViaDir(dirHandle, name, bytes);
        } catch (err) { /* 落到云端 */ }
      }
    }
    if (CLOUD.cfg && window.LifeGithubSync && LifeGithubSync.pushAssets) {
      // 静态托管（GitHub Pages 等）：附件直接进云端仓库，任何设备按引用拉取显示。
      const path = dir + '/' + name;
      const exists = await LifeGithubSync.assetExists(CLOUD.cfg, path);
      if (!exists.ok) return false;
      if (exists.exists) {
        cloudAssetConfirmed.add(path);
        return true;
      }
      const pushed = await LifeGithubSync.pushAssets(CLOUD.cfg, [{ path: path, base64: await blobToBase64(new Blob([bytes], { type: mime })) }]);
      if (pushed && pushed.ok) cloudAssetConfirmed.add(path);
      return !!(pushed && pushed.ok);
    }
    return false;
  }

  // 只探本地通道（桥 / 目录句柄 / 同源），不回源云端：云端补图与推送判重要用。
  async function readLocalAssetBytes(ref) {
    if (bridgeReady() && window.LifeBridgeClient) {
      const res = await bridgeCallChecked(function () {
        return LifeBridgeClient.readImage(ref);
      });
      if (res && res.ok && res.dataUrl) {
        const blob = await blobFromUri(res.dataUrl);
        if (blob) {
          return { bytes: new Uint8Array(await blob.arrayBuffer()), mime: dataUrlMime(res.dataUrl) };
        }
      }
    }
    if (assetsDirHandle && assetsDirFor === fileName &&
        await dirPermission(assetsDirHandle, false) === 'granted') {
      try {
        const parts = ref.split('/');
        const folder = await assetsDirHandle.getDirectoryHandle(parts[0]);
        const handle = await folder.getFileHandle(parts[1]);
        const file = await handle.getFile();
        if (file.size <= ASSET_MAX_BYTES) {
          return { bytes: new Uint8Array(await file.arrayBuffer()), mime: file.type || '' };
        }
      } catch (err) { /* 本地没有，继续 */ }
    }
    if (/^https?:$/.test(location.protocol)) {
      try {
        const url = new URL(ref, document.baseURI);
        const resp = await fetch(url.href);
        if (resp.ok) {
          const type = resp.headers.get('content-type') || '';
          if (type.indexOf('image/') === 0 || ASSET_REF_PATH_RE.test(ref)) {
            const blob = await resp.blob();
            if (blob.size <= ASSET_MAX_BYTES) {
              const headerMime = type.split(';')[0];
              return {
                bytes: new Uint8Array(await blob.arrayBuffer()),
                mime: headerMime.indexOf('image/') === 0 ? headerMime
                  : (blob.type.indexOf('image/') === 0 ? blob.type : mimeForAssetRef(ref))
              };
            }
          }
        }
      } catch (err) { /* 继续 */ }
    }
    return null;
  }

  async function fetchCloudAssetBytes(ref) {
    if (!CLOUD.cfg || navigator.onLine === false || CLOUD.status === 'offline' ||
        !window.LifeGithubSync || !LifeGithubSync.fetchAsset) return null;
    const res = await LifeGithubSync.fetchAsset(CLOUD.cfg, ref);
    if (res && res.ok && res.exists && res.bytes) {
      const ext = ref.slice(ref.lastIndexOf('.') + 1).toLowerCase();
      return { bytes: res.bytes, mime: ASSET_EXT_MIME[ext] || 'image/png' };
    }
    return null;
  }

  // 新图入库：压缩 → 哈希命名 → 尝试外置；外置不成回退压缩内嵌。
  async function ingestImageBlob(blob, allowPrompt) {
    const prepared = await compressImageBlob(blob);
    const bytes = new Uint8Array(await prepared.arrayBuffer());
    const mime = prepared.type || blob.type || 'image/png';
    const dataUrl = await bytesToDataUrlFast(bytes, mime);
    if (bytes.length > ASSET_MAX_BYTES) return { dataUrl: dataUrl };
    const hash = await sha256Hex(bytes);
    const ext = ASSET_MIME_EXT[mime.toLowerCase()] || 'png';
    const name = hash.slice(0, 16) + '.' + ext;
    const ok = await writeAssetBytes(name, bytes, mime, allowPrompt !== false);
    if (ok) return { ref: assetsDirName() + '/' + name, dataUrl: dataUrl };
    return { dataUrl: dataUrl };
  }

  // 同一张图的入库任务单飞：并发粘贴/重扫共享一次压缩、哈希与写盘，不重复弹授权。
  // 未成功的结果不长期缓存：用户稍后选好目录/授权后，重扫可以再次尝试外置。
  function ingestImageOnce(key, blob, allowPrompt) {
    const hit = imageIngestTasks.get(key);
    if (hit) return hit;
    const task = ingestImageBlob(blob, allowPrompt).then(function (result) {
      if (!result.ref) imageIngestTasks.delete(key);
      return result;
    }, function (err) {
      imageIngestTasks.delete(key);
      throw err;
    });
    imageIngestTasks.set(key, task);
    return task;
  }

  function mimeForAssetRef(ref) {
    const ext = ref.slice(ref.lastIndexOf('.') + 1).toLowerCase();
    return ASSET_EXT_MIME[ext] || 'image/png';
  }

  // 图片解析：本机绝对路径走原生桥/本机服务；相对路径桌面/安卓按 MD 目录、浏览器按同源。
  // 附件引用（<base>.assets/哈希.ext）本地缺失时回源云端仓库，取回后顺手写回本地。
  function resolveLocalImage(src) {
    const abs = localAbsImagePath(src);
    const key = abs || unquoteImageSrc(src);
    if (imageSrcCache.has(key)) return imageSrcCache.get(key);
    const task = (async function () {
      if (abs) {
        if (bridgeReady() && window.LifeBridgeClient) {
          try {
            const res = await window.LifeBridgeClient.readImage(abs);
            if (res && res.ok && res.dataUrl) return res.dataUrl;
          } catch (err) { /* 落到本机服务 */ }
        }
        // 网页版由本机服务按绝对路径读图（仅回环地址页面可用，接口也只认本机）。
        if (localServerAvailable()) {
          try {
            const resp = await fetch('/api/image?path=' + encodeURIComponent(abs));
            if (!resp.ok) return null;
            const type = resp.headers.get('content-type') || '';
            if (type.indexOf('image/') !== 0) return null;
            return await blobToDataUrl(await resp.blob());
          } catch (err) {
            return null;
          }
        }
        return null;
      }
      const local = await readLocalAssetBytes(key);
      if (local) return await bytesToDataUrlFast(local.bytes, local.mime || mimeForAssetRef(key));
      if (isAssetRef(key)) {
        const remote = await fetchCloudAssetBytes(key);
        if (remote) {
          // 云端取回的附件写回本地（无手势流程，不弹目录选择），下次离线也能显示。
          const name = key.slice(key.lastIndexOf('/') + 1);
          writeAssetBytes(name, remote.bytes, remote.mime, false).catch(function () { /* 忽略 */ });
          return await bytesToDataUrlFast(remote.bytes, remote.mime);
        }
      }
      return null;
    })();
    imageSrcCache.set(key, task);
    // 失败结果保留 30 秒：编辑器每次按键 spin 重建 DOM 时，缺失附件不再
    // 立刻回源云端（弱网下每个请求悬挂 25s，越打字堆积越多拖慢页面）；
    // 30 秒后自动失效，云端补上附件 / 用户连接目录后可再解析。
    task.then(function (value) {
      if (!value && imageSrcCache.get(key) === task) {
        setTimeout(function () {
          if (imageSrcCache.get(key) === task) imageSrcCache.delete(key);
        }, 30000);
      }
    });
    return task;
  }

  function imageLabel(img, src) {
    const alt = (img.getAttribute('alt') || '').trim();
    const short = String(src || '').replace(/^data:[^,]+,/, '内嵌图片');
    return alt || (short.length > 48 ? short.slice(0, 48) + '…' : short);
  }

  function markImageBroken(img, src, hint) {
    const node = img.closest('.vditor-ir__node');
    if (node) {
      // 编辑器内：伪元素占位，不往 DOM 塞文本，避免污染 getValue。
      node.classList.add('md-img-broken');
      node.setAttribute('data-img-label', imageLabel(img, src) + (hint ? ' · ' + hint : ''));
      return;
    }
    if (img.dataset.brokenHandled) return;
    img.dataset.brokenHandled = '1';
    const badge = document.createElement('span');
    badge.className = 'md-img-missing';
    badge.textContent = '🖼 ' + imageLabel(img, src) + (hint ? ' · ' + hint : '');
    img.replaceWith(badge);
  }

  function watchImage(img) {
    if (img.dataset.imgWatched) return;
    img.dataset.imgWatched = '1';
    img.addEventListener('error', function () {
      if (img.dataset.imgResolving) return;
      markImageBroken(img, img.getAttribute('src') || '', '图片无法加载');
    });
    img.addEventListener('load', function () {
      const node = img.closest('.vditor-ir__node');
      if (node) node.classList.remove('md-img-broken');
    });
    if (img.complete && img.naturalWidth === 0 && img.getAttribute('src') &&
        !img.dataset.imgResolving) {
      markImageBroken(img, img.getAttribute('src'), '图片无法加载');
    }
  }

  // IR 对带引号/反斜杠的地址会把 img.src 解析坏（变空或吞成杂属性）；
  // marker 文本才是源码里的真实地址，以它为准修正显示 src。
  function editorImageSrc(img) {
    const node = img.closest('.vditor-ir__node');
    const marker = node && node.querySelector('.vditor-ir__marker--link');
    const raw = marker ? marker.textContent.trim() : (img.getAttribute('src') || '');
    return unquoteImageSrc(raw);
  }

  // 相对路径只改显示 src，Markdown 源码保持相对路径（文件可携带迁移）。
  function upgradeImageSrc(img, forcedSrc) {
    const src = forcedSrc || img.getAttribute('src') || '';
    if (!src || isInlineOrRemoteSrc(src) || img.dataset.srcUpgraded) return;
    img.dataset.srcUpgraded = '1';
    // 解析期间 error 事件不算失效，避免先裂图/占位再也换不回来。
    img.dataset.imgResolving = '1';
    resolveLocalImage(src).then(async function (dataUrl) {
      delete img.dataset.imgResolving;
      if (!img.isConnected) return;
      if (dataUrl) {
        if (img.getAttribute('src') !== dataUrl) {
          // 显示用会话 blob 短地址：MB 级 data URI 留在 DOM 属性里会拖慢每次取值。
          img.src = dataUrl.length >= IMG_FOLD_MIN
            ? ((await dataUriToBlobUrlFast(dataUrl)) || dataUrl) : dataUrl;
        }
      } else {
        markImageBroken(img, src, localAbsImagePath(src) ? '找不到本地图片文件'
          : bridgeReady() ? '找不到图片文件' : '需与网页同目录或改用外链');
      }
    });
  }

  // 新图入库（粘贴 / 本机绝对路径 / 大内嵌图）：压缩 + 哈希去重后外置成附件引用；
  // 没有可写通道时回退压缩内嵌，图片数据绝不丢。只改 marker 源码，显示走 blob 短地址。
  function persistEditorImage(img, src, notify) {
    if (img.dataset.persistHandled) return;
    const isAbs = !!localAbsImagePath(src);
    const isData = /^data:image\//i.test(src);
    const isBlob = src.indexOf('blob:') === 0 && !blobUriCache.has(src);
    if (!isAbs && !isBlob && !(isData && src.length > INLINE_MIGRATE_MIN)) return;
    img.dataset.persistHandled = '1';
    const ready = (async function () {
      if (isAbs) {
        const dataUrl = await resolveLocalImage(src);
        if (!dataUrl) return null;
        return await blobFromUri(dataUrl);
      }
      if (isData) {
        // fetch 原生解码 data URI：不在主线程逐字符转 MB 级 base64。
        return await blobFromUri(src);
      }
      try {
        const resp = await fetch(src);
        if (!resp.ok) throw new Error('blob 失效');
        return await resp.blob();
      } catch (err) {
        // 跨文档失效的 blob 已在粘贴接管时用同次位图文件顶替；这里读不到即真失效。
        return null;
      }
    })();
    ready.then(async function (blob) {
      if (!img.isConnected) return;
      if (!blob) {
        if (isBlob) markImageBroken(img, src, '粘贴的图片已失效，请重新粘贴截图');
        return;
      }
      let result;
      try {
        result = await ingestImageOnce(src, blob, true);
      } catch (err) {
        return;
      }
      if (!img.isConnected) return;
      const node = img.closest('.vditor-ir__node');
      const marker = node && node.querySelector('.vditor-ir__marker--link');
      if (!marker) return;
      const value = result.ref || result.dataUrl;
      if (value === src) return;
      if (result.ref) {
        marker.textContent = value;
        img.src = (await dataUriToBlobUrlFast(result.dataUrl)) || result.dataUrl;
        delete img.dataset.srcUpgraded;
      } else {
        // 回退内嵌：marker 直接写 blob 短地址（取值时 expand 还原完整 data URI）。
        // 若先铺 MB 级原文再等折叠，Vditor 的 spin 会抢先用大文本重建 DOM，页面卡秒级。
        const short = value.length >= IMG_FOLD_MIN
          ? ((await dataUriToBlobUrlFast(value)) || value) : value;
        marker.textContent = short;
        img.src = short;
        if (!isData) noticeInlineFallback();
      }
      notify();
    });
  }

  // 粘贴富文本带来的 blob: 图片：会话内能读就转成 data URI 写回源码（持久化）。
  async function upgradeEditorImages(pre, notify, folding) {
    if (folding) await folding.fold(pre);
    // 内嵌/粘贴回写 marker 后先折叠再取值，避免 MB 级文本进 getValue 重解析。
    const notifyFolded = async function () {
      if (folding) await folding.fold(pre);
      notify();
    };
    // 飞书等富文本粘贴会把图片落成 [无法显示](data:image/…) 链接节点：
    // 编辑器铺 base64 原文、点击也不出图。fold 已把 marker 折成 token，
    // 这里用 Lute 按图片语法重建节点（token 形态 spin，毫秒级），源码随取值一起修正。
    let linkFixed = false;
    if (window.Lute) {
      const brokenLinks = Array.prototype.slice.call(
        pre.querySelectorAll('.vditor-ir__node[data-type="a"]'));
      for (let i = 0; i < brokenLinks.length; i += 1) {
        const node = brokenLinks[i];
        const marker = node.querySelector('.vditor-ir__marker--link');
        const dest = marker ? marker.textContent : '';
        if (dest.indexOf('data:image/') !== 0 && !blobUriCache.has(dest)) continue;
        // 长 data URI 先换成 blob 短地址再进 Lute，避免同步解析 MB 级文本。
        const short = dest.indexOf('data:image/') === 0
          ? ((await dataUriToBlobUrlFast(dest)) || dest) : dest;
        const label = node.querySelector('.vditor-ir__link');
        const alt = (label ? label.textContent : '').replace(/[\[\]\n]/g, '');
        try {
          const tmp = document.createElement('div');
          tmp.innerHTML = window.Lute.New().SpinVditorIRDOM('![' + alt + '](' + short + ')');
          const imgNode = tmp.querySelector('.vditor-ir__node[data-type="img"]');
          if (!imgNode) continue;
          node.replaceWith(imgNode);
          linkFixed = true;
        } catch (err) { /* 重建失败保持原样 */ }
      }
    }
    if (linkFixed) await notifyFolded();
    const imgs = Array.prototype.slice.call(pre.querySelectorAll('img'));
    for (let i = 0; i < imgs.length; i += 1) {
      const img = imgs[i];
      const raw = editorImageSrc(img);
      const src = folding ? folding.expandToken(raw) : raw;
      // spin 重建后 img.src 可能还是占位 token：显示一律换成 blob 短地址。
      // img.src 若直接铺 MB 级 data URI，getValue 的 innerHTML 序列化每次都要重扫大字符串。
      if (/^data:image\//i.test(src)) {
        const want = src.length >= IMG_FOLD_MIN ? ((await dataUriToBlobUrlFast(src)) || src) : src;
        if (img.getAttribute('src') !== want) img.src = want;
      }
      applyEditorImageSize(img);
      watchImage(img);
      if (src.indexOf('blob:') === 0 && blobUriCache.has(src)) continue;
      upgradeImageSrc(img, src);
      persistEditorImage(img, src, notifyFolded);
    }
    // 行内 HTML <img>：IR 只展示源码，这里补一张真实渲染图（不动源码文本）。
    pre.querySelectorAll('[data-type="html-inline"], [data-type="html-block"]').forEach(function (node) {
      if (node.querySelector('img.md-html-img')) return;
      const code = node.querySelector('code');
      const text = code ? code.textContent : '';
      const m = /<img\s[^>]*>/i.exec(text);
      if (!m) return;
      const tmp = document.createElement('div');
      tmp.innerHTML = m[0];
      const img = tmp.querySelector('img');
      if (!img) return;
      img.className = 'md-html-img';
      img.setAttribute('contenteditable', 'false');
      node.appendChild(img);
      watchImage(img);
      upgradeImageSrc(img);
    });
  }

  /* ---- 大图占位折叠 ----
   * IR 是 contenteditable：MB 级 base64 直接铺进文本会让每次 spin 重解析、
   * 每次选区布局都卡秒级。源码里的长 data URI 一律换成会话 blob 短地址
   * （marker 与 img.src 都是它，合法可加载、不发网络请求），真实 URI 只留在
   * blobUriCache；getValue 时还原，Markdown 源码与落盘文件始终完整。 */
  const IMG_FOLD_MIN = 4096;

  function createImageFolding() {
    return {
      fold: async function (pre) {
        const markers = Array.prototype.slice.call(pre.querySelectorAll('.vditor-ir__marker--link'));
        for (let i = 0; i < markers.length; i += 1) {
          const marker = markers[i];
          if (!marker.isConnected) continue;
          const uri = marker.textContent;
          if (blobUriCache.has(uri)) {
            marker.setAttribute('contenteditable', 'false');
            continue;
          }
          if (uri.length >= IMG_FOLD_MIN && uri.indexOf('data:image/') === 0) {
            const url = await dataUriToBlobUrlFast(uri);
            if (!url || !marker.isConnected) continue;
            marker.textContent = url;
            // 占位地址不可编辑：防止光标进入后删掉半截地址丢失图片数据；
            // 删除整个图片节点仍由 Vditor 正常处理。
            marker.setAttribute('contenteditable', 'false');
            continue;
          }
          // blob 地址被光标编辑坏了：img.src 属性里还留着有效地址，据此恢复。
          if (uri.indexOf('blob:') !== 0) continue;
          const node = marker.closest('.vditor-ir__node');
          if (!node || node.getAttribute('data-type') !== 'img') continue;
          const img = node.querySelector('img');
          const shown = img && img.getAttribute('src') || '';
          if (!blobUriCache.has(shown)) continue;
          marker.textContent = shown;
          marker.setAttribute('contenteditable', 'false');
        }
      },
      // 初始值也先折叠：Vditor 首次 spin 不必同步解析 MB 级 base64，
      // 且 img.src 一开始就是可加载的 blob，没有裂图闪烁。
      foldSource: function (text) {
        return swapDataUrisForRenderFast(normalizeImageLinks(normalizeSetextLines(
          normalizeTaskLists(stripInvisibleNoise(text)), true)));
      },
      expandToken: function (value) {
        const text = String(value || '');
        return blobUriCache.get(text) || text;
      },
      expand: function (value) {
        const text = String(value || '');
        if (text.indexOf('blob:') < 0) return text;
        return text.replace(/blob:[^\s)"'<>]+/g, function (url) {
          return blobUriCache.get(url) || url;
        });
      }
    };
  }

  /* ---- 图片显示尺寸：Markdown title 语法 ![alt](src "w=50%") ----
   * 尺寸随源码进 MD 文件，导入后编辑器与预览一起还原。 */
  function imageSizePercent(title) {
    const m = /^w=(\d{1,3})%$/.exec(unquoteImageSrc(title || ''));
    if (!m) return 0;
    const n = Number(m[1]);
    return n >= 10 && n <= 100 ? n : 0;
  }

  function applyImageSize(img, pct) {
    if (pct) img.style.width = pct + '%';
    else img.style.removeProperty('width');
  }

  function editorImageTitle(node) {
    const marker = node && node.querySelector('.vditor-ir__marker--title');
    return marker ? marker.textContent : '';
  }

  function applyEditorImageSize(img) {
    const node = img.closest('.vditor-ir__node');
    if (node) applyImageSize(img, imageSizePercent(editorImageTitle(node)));
  }

  // 尺寸写回 IR 源码的 title marker，getValue 即得标准 Markdown。
  function setEditorImageSize(node, img, pct, notify) {
    const titleText = '"w=' + pct + '%"';
    let marker = node.querySelector('.vditor-ir__marker--title');
    if (marker) {
      marker.textContent = titleText;
    } else {
      const link = node.querySelector('.vditor-ir__marker--link');
      const parens = node.querySelectorAll('.vditor-ir__marker--paren');
      const close = parens[parens.length - 1];
      if (!link || !close) return;
      marker = document.createElement('span');
      marker.className = 'vditor-ir__marker vditor-ir__marker--title';
      marker.textContent = titleText;
      close.before(document.createTextNode(' '), marker);
    }
    applyImageSize(img, pct);
    if (notify) notify();
  }

  /* ---- 点击图片放大查看 ---- */
  function openImageLightbox(src, alt, onClosed) {
    if (!src || document.querySelector('.img-lightbox')) return;
    const overlay = document.createElement('div');
    overlay.className = 'img-lightbox';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', alt || '图片放大查看');
    overlay.innerHTML =
      '<img alt="" title="点击图片切换原尺寸 / 适应窗口">' +
      '<button type="button" class="img-lightbox-close" aria-label="关闭放大查看">×</button>';
    const img = overlay.querySelector('img');
    img.src = src;
    img.alt = alt || '';
    document.body.appendChild(overlay);
    document.body.classList.add('modal-open');
    function close() {
      if (!overlay.isConnected) return;
      overlay.remove();
      if (!document.querySelector('.expense-modal')) {
        document.body.classList.remove('modal-open');
      }
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('hashchange', close);
      // 关闭灯箱的这次点击不能顺带杀掉尺寸浮条：关完再弹。
      if (onClosed) setTimeout(onClosed, 0);
    }
    function onKey(event) {
      if (event.key === 'Escape') close();
    }
    img.addEventListener('click', function (event) {
      event.stopPropagation();
      overlay.classList.toggle('is-actual');
    });
    overlay.addEventListener('click', close);
    document.addEventListener('keydown', onKey);
    window.addEventListener('hashchange', close);
    overlay.querySelector('.img-lightbox-close').focus();
  }

  function bindImageZoom(img) {
    if (img.dataset.zoomBound) return;
    img.dataset.zoomBound = '1';
    img.classList.add('md-zoomable');
    img.addEventListener('click', function () {
      openImageLightbox(img.currentSrc || img.getAttribute('src') || '',
        img.getAttribute('alt') || '');
    });
  }

  /* ---- 尺寸调节浮条（仅编辑器内，悬停图片即出现） ---- */
  let imageSizeBar = null;
  let sizeBarCloseTimer = 0;
  function cancelSizeBarClose() {
    clearTimeout(sizeBarCloseTimer);
    sizeBarCloseTimer = 0;
  }
  function scheduleSizeBarClose() {
    cancelSizeBarClose();
    sizeBarCloseTimer = setTimeout(function () {
      if (imageSizeBar && imageSizeBar.__dragging) return;
      closeImageSizeBar();
    }, 180);
  }
  function onSizeBarDocClick(event) {
    if (imageSizeBar && !imageSizeBar.contains(event.target)) closeImageSizeBar();
  }
  function closeImageSizeBar() {
    cancelSizeBarClose();
    if (!imageSizeBar) return;
    // 拖动滑杆期间图片缩放可能触发布局滚动，不能把浮条连带拖拽一起杀掉。
    if (imageSizeBar.__dragging) return;
    imageSizeBar.remove();
    imageSizeBar = null;
    document.removeEventListener('click', onSizeBarDocClick, true);
    window.removeEventListener('scroll', closeImageSizeBar, true);
    window.removeEventListener('resize', closeImageSizeBar);
  }
  function showImageSizeBar(img, pct, onChange, onCommit) {
    closeImageSizeBar();
    const current = pct || 100;
    const bar = document.createElement('div');
    bar.className = 'img-size-bar';
    bar.setAttribute('role', 'group');
    bar.setAttribute('aria-label', '调整图片显示大小');
    bar.innerHTML =
      '<span class="img-size-label">显示大小</span>' +
      [25, 50, 75, 100].map(function (p) {
        return '<button type="button" data-w="' + p + '"' +
          (p === current ? ' class="is-on" aria-pressed="true"' : ' aria-pressed="false"') +
          '>' + p + '%</button>';
      }).join('') +
      '<input type="range" min="10" max="100" step="1" value="' + current +
      '" aria-label="图片显示大小百分比">' +
      '<output>' + current + '%</output>';
    document.body.appendChild(bar);
    imageSizeBar = bar;
    bar.__forImg = img;
    bar.addEventListener('mouseenter', cancelSizeBarClose);
    bar.addEventListener('mouseleave', scheduleSizeBarClose);
    const rect = img.getBoundingClientRect();
    const barRect = bar.getBoundingClientRect();
    let top = rect.bottom + 8;
    if (top + barRect.height > window.innerHeight - 8) {
      top = rect.top - barRect.height - 8;
    }
    // 图片可能在视口外：最终位置必须完整落在视口内。
    top = Math.max(8, Math.min(top, window.innerHeight - barRect.height - 8));
    bar.style.top = top + 'px';
    bar.style.left = Math.max(8, Math.min(rect.left, window.innerWidth - barRect.width - 8)) + 'px';
    const range = bar.querySelector('input');
    const out = bar.querySelector('output');
    bar.__committed = current;
    // 拖动中只做轻量更新（改 title marker + 图片宽度），实时连续预览；
    // 松手才 getValue 全量反推 + 写回模型，避免每 1% 重解析整篇文档造成卡顿跳变。
    function commit(p, persist) {
      out.textContent = p + '%';
      range.value = String(p);
      bar.querySelectorAll('button').forEach(function (btn) {
        const on = Number(btn.dataset.w) === p;
        btn.classList.toggle('is-on', on);
        btn.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
      onChange(p);
      if (persist && p !== bar.__committed) {
        bar.__committed = p;
        if (onCommit) onCommit(p);
      }
    }
    bar.addEventListener('click', function (event) {
      const btn = event.target.closest('button[data-w]');
      if (btn) commit(Number(btn.dataset.w), true);
    });
    range.addEventListener('pointerdown', function () {
      bar.__dragging = true;
      // 松手可能发生在滑杆外（甚至窗口外）：在 window 上收尾，浮条不会卡死在拖拽态。
      const end = function () {
        window.removeEventListener('pointerup', end, true);
        window.removeEventListener('pointercancel', end, true);
        bar.__dragging = false;
        if (imageSizeBar === bar && !bar.matches(':hover')) scheduleSizeBarClose();
      };
      window.addEventListener('pointerup', end, true);
      window.addEventListener('pointercancel', end, true);
    });
    range.addEventListener('input', function () { commit(Number(range.value), false); });
    range.addEventListener('change', function () {
      bar.__dragging = false;
      commit(Number(range.value), true);
      if (!bar.matches(':hover')) scheduleSizeBarClose();
    });
    // 延后一拍再挂外部点击关闭，避免吞掉打开浮条的这次点击。
    setTimeout(function () {
      if (imageSizeBar !== bar) return;
      document.addEventListener('click', onSizeBarDocClick, true);
      window.addEventListener('scroll', closeImageSizeBar, true);
      window.addEventListener('resize', closeImageSizeBar);
    }, 0);
  }

  /* ---- 粘贴/拖入图片自动比例 ----
   * 新图默认显示宽度约 480px：比这宽的大图按编辑器宽度折算成 w=NN%，
   * 小图保持原始尺寸。比例以 Markdown title 语法随源码保存。 */
  const PASTE_IMG_TARGET_PX = 480;
  function autoSizeTitle(width, containerWidth) {
    if (!width || !containerWidth || width <= PASTE_IMG_TARGET_PX) return '';
    let pct = Math.round(PASTE_IMG_TARGET_PX / containerWidth * 100 / 5) * 5;
    pct = Math.max(10, Math.min(100, pct));
    return pct >= 100 ? '' : ' "w=' + pct + '%"';
  }
  async function imageNaturalWidth(blob) {
    if (!blob) return 0;
    try {
      if (typeof createImageBitmap === 'function') {
        const bmp = await createImageBitmap(blob);
        const width = bmp.width;
        bmp.close();
        return width;
      }
    } catch (err) { /* 落到 Image 解码 */ }
    return await new Promise(function (resolve) {
      const url = URL.createObjectURL(blob);
      const image = new Image();
      image.onload = function () { URL.revokeObjectURL(url); resolve(image.naturalWidth); };
      image.onerror = function () { URL.revokeObjectURL(url); resolve(0); };
      image.src = url;
    });
  }

  let vditorInstances = [];
  let vditorFields = [];

  function destroyVditorEditors() {
    closeImageSizeBar();
    vditorInstances.forEach(function (editor) {
      if (editor.__imgObserver) {
        try { editor.__imgObserver.disconnect(); } catch (err) { /* 忽略 */ }
        editor.__imgObserver = null;
      }
      try { editor.destroy(); } catch (err) { /* 忽略 */ }
    });
    vditorInstances = [];
    vditorFields = [];
    // 切页 / 导入时把图片灯箱与全屏记录浮层一并关掉，避免残留浮层。
    const zoomClose = document.querySelector('.img-lightbox .img-lightbox-close');
    if (zoomClose) zoomClose.click();
    const noteClose = document.querySelector('.note-modal .note-close');
    if (noteClose) noteClose.click();
    if (!document.querySelector('.expense-modal') && !document.querySelector('.img-lightbox')) {
      document.body.classList.remove('modal-open');
    }
  }

  // 只销毁指定编辑器（全屏浮层关闭时用），页面上的内嵌编辑器保留。
  function releaseVditorEditor(editor) {
    if (!editor) return;
    if (editor.__imgObserver) {
      try { editor.__imgObserver.disconnect(); } catch (err) { /* 忽略 */ }
      editor.__imgObserver = null;
    }
    try { editor.destroy(); } catch (err) { /* 忽略 */ }
    vditorInstances = vditorInstances.filter(function (item) { return item !== editor; });
    vditorFields = vditorFields.filter(function (item) { return item.editor !== editor; });
    closeImageSizeBar();
  }

  // Vditor 的 input 回调有延迟；导出、同步、切换页面前主动读一次，
  // 避免最后几个字还没写回数据模型就落盘。
  function flushVditorEditors() {
    let changed = false;
    vditorFields.forEach(function (entry) {
      if (!entry.isReady()) return;
      if (entry.isComposing && entry.isComposing()) return;
      if (entry.sync) entry.sync();
      let value;
      try { value = entry.editor.getValue(); } catch (err) { return; }
      if (typeof value !== 'string') return;
      value = entry.expand ? entry.expand(value) : value;
      if (value === entry.lastValue) return;
      entry.lastValue = value;
      entry.setValue(value);
      changed = true;
    });
    return changed;
  }


  function bindVditorField(host, getValue, setValue, height, placeholder) {
    if (!host) return null;
    const initial = getValue() || '';

    function fallback() {
      host.innerHTML = '';
      const textarea = document.createElement('textarea');
      textarea.className = 'plan-input';
      textarea.rows = 8;
      textarea.placeholder = placeholder || '';
      textarea.value = initial;
      textarea.style.minHeight = height + 'px';
      host.appendChild(textarea);
      textarea.addEventListener('input', function () {
        setValue(escapeSetextUnderlines(normalizeTaskLists(textarea.value)));
        markDirty();
      });
    }

    if (!window.Vditor) {
      fallback();
      return null;
    }

    let ready = false;
    // spin 渲染是异步的：input 后稍等再补图片显示，避免每次都全量扫。
    let upgradeTimer = 0;
    /* IME 组合期（拼音未上屏）DOM 里是 xi'tong 这类中间态：此刻取值会把
     * 拼音写进数据模型并随 450ms 自动落盘进 md 文件（用户实测「测试自动化
     * xi'ton」）。compositionstart/end 记标记，所有取值通道组合期一律跳过，
     * compositionend 后 Vditor 自己派发 input 补写回，不丢字。 */
    let composing = false;
    host.addEventListener('compositionstart', function () { composing = true; }, true);
    host.addEventListener('compositionend', function () { composing = false; }, true);
    const folding = createImageFolding();
    function currentMarkdown() {
      if (composing) return null;
      // 先把 checked 属性（IDL）同步到 HTML 特性，否则反推丢勾选状态。
      syncTaskCheckboxState(host);
      let value;
      try { value = editor.getValue(); } catch (err) { return null; }
      if (typeof value !== 'string') return null;
      // 出口幂等规范化：IR 反推会产生 "[ ]  任务"（双空格）、"[X]"（大写）等
      // 脏形态，统一规整，保证写回 md 文件的文本干净、可移植。
      return escapeSetextUnderlines(normalizeTaskLists(folding.expand(value)));
    }
    function scheduleImageUpgrade() {
      clearTimeout(upgradeTimer);
      upgradeTimer = setTimeout(function () {
        const pre = host.querySelector('.vditor-ir .vditor-reset');
        if (!pre || composing) return;
        // 图片内嵌改写源码后直接取值写回：不派发 input 事件，
        // 编辑器无焦点/无选区时 Vditor 的事件处理会 getRangeAt 抛错。
        upgradeEditorImages(pre, function () {
          if (!ready || composing) return;
          const value = currentMarkdown();
          if (value === null) return;
          setValue(value);
          markDirty();
        }, folding).catch(function () { /* 折叠失败不影响编辑 */ });
      }, 120);
    }
    // 含 MB 级内嵌图时先建空编辑器，异步折叠后再填值：首次 spin 不同步解析大 base64。
    // 用 indexOf 判定而不是整串正则 test：MB 级无匹配文本会让回溯型量词栈溢出。
    const normalizedInitial = normalizeImageLinks(normalizeSetextLines(
      normalizeTaskLists(stripInvisibleNoise(initial)), true));
    const seedAsync = normalizedInitial.indexOf('](data:image/') >= 0;
    let seeding = seedAsync;
    // 折叠完成与 Vditor 初始化（after）先后不定：先到的等后到的。
    // 否则 setValue 写进的内容会被初始化渲染覆盖（浮层带图打开成空白）。
    // editor 必须先 let 声明再赋值：Vditor 的 after 在构造器内同步触发，
    // 此刻 const 绑定还在暂时性死区，applySeed 引用会抛 ReferenceError
    // 且被 catch 吞掉——编辑器留空，下一次 flush 把空值写回模型（丢图根因）。
    let editor = null;
    let seedFolded = null;
    function applySeed() {
      if (!ready || !editor || seedFolded === null) return;
      try { editor.setValue(seedFolded); } catch (err) { /* 忽略 */ }
      seedFolded = null;
      seeding = false;
      scheduleImageUpgrade();
    }
    try {
      editor = new window.Vditor(host, {
        mode: 'ir',
        value: seedAsync ? '' : normalizedInitial,
        height: height,
        placeholder: placeholder,
        cdn: 'assets/vendor/vditor',
        lang: 'zh_CN',
        icon: 'ant',
        theme: 'classic',
        cache: { enable: false },
        toolbar: [],
        counter: { enable: false },
        outline: { enable: false },
        resize: { enable: false },
        preview: {
          hljs: { enable: true, style: 'github', lineNumber: false },
          markdown: { mark: true },
          math: { engine: 'KaTeX' }
        },
        input: function (value) {
          if (!ready || seeding || composing) return;
          setValue(escapeSetextUnderlines(normalizeTaskLists(folding.expand(value))));
          markDirty();
          scheduleImageUpgrade();
          updateEditorModes(host);
        },
        after: function () {
          ready = true;
          attachImgObserver();
          applySeed();
          scheduleImageUpgrade();
          initEditorModes(host);
        }
      });
      if (seedAsync) {
        folding.foldSource(initial).then(function (folded) {
          seedFolded = folded;
          applySeed();
        }).catch(function () { seeding = false; });
      }
      /* 粘贴/拖入图片一律在捕获阶段接管：Vditor 原生粘贴会把整段 MB 级
       * base64 execCommand 进 contenteditable 再同步 spin，大图直接卡死页面。
       * 这里先换成会话 blob 短地址（真实 data URI 只留在折叠缓存，取值时还原），
       * 插入后走正常的压缩 + 外置入库链路。 */
      function editorContainerWidth() {
        const pre = host.querySelector('.vditor-ir .vditor-reset');
        return (pre ? pre.clientWidth : host.clientWidth) || 600;
      }
      function insertMarkdownAtCaret(md) {
        try {
          editor.insertMD(md);
        } catch (err) {
          // 无选区时追加到末尾，内容绝不丢。
          const value = currentMarkdown() || '';
          editor.setValue((value ? value.replace(/\n+$/, '') + '\n\n' : '') + md);
        }
        if (!ready) return;
        const value = currentMarkdown();
        if (value !== null) {
          setValue(value);
          markDirty();
          scheduleImageUpgrade();
          return;
        }
        // 取值被跳过（IME 组合期 / 反推异常）：稍后重试提交。否则图片只在
        // 编辑器 DOM 里，数据模型仍是旧值——打开全屏浮层空白、关闭时旧值
        // 还会把内嵌编辑器刚插的图刷掉（内容丢失）。
        let attempts = 0;
        const retryCommit = function () {
          attempts += 1;
          if (!ready) return;
          const v = currentMarkdown();
          if (v !== null) {
            setValue(v);
            markDirty();
            scheduleImageUpgrade();
            return;
          }
          if (attempts < 10) setTimeout(retryCommit, 150);
        };
        setTimeout(retryCommit, 150);
      }
      // 快捷选项框：包裹语法（加粗 / 斜体 / 高亮 / 删除线 / 行内代码 / 链接 / 公式）。
      // 有选区：flanking 修复后整体 insertMD(before+选区+after)，Vditor 先删选区再插入。
      //   修复两类「点了没反应」：① 选区首尾空白被卷进标记（** 文字 **）；
      //   ② 中文引号等标点紧贴标记（**「文字」**）不满足 CommonMark flanking，
      //   在标记外侧补一个空格使其可解析。跨空行的多段选区逐段包裹，不被拆散。
      // 空选区：插一对标记 + 占位文本并选中占位，首次键入即替换——等效
      // 「光标停在标记中间等待输入」，且避免 **** / ==== 被解析成分隔线。
      function wrapAtCaret(before, after, placeholder) {
        const s = window.getSelection();
        let sel = '';
        let prev = '';
        let next = '';
        if (s && s.rangeCount && !s.isCollapsed && host.contains(s.anchorNode)) {
          const range = s.getRangeAt(0);
          sel = s.toString().replace(/[​﻿]/g, '');
          const sn = range.startContainer;
          const en = range.endContainer;
          if (sn.nodeType === 3 && range.startOffset > 0) prev = sn.textContent.charAt(range.startOffset - 1);
          if (en.nodeType === 3 && range.endOffset < en.textContent.length) next = en.textContent.charAt(range.endOffset);
        }
        if (sel && sel.trim()) {
          const flank = window.MdQuick && window.MdQuick.flankWrap;
          const parts = sel.split(/\n{2,}/);
          const wrapped = parts.map(function (p) {
            return flank ? flank(p, before, after, parts.length > 1 ? '' : prev, parts.length > 1 ? '' : next)
                         : before + p + after;
          }).join('\n\n');
          // 单段且 flanking 修复带了首尾空格时走 insertText：Vditor insertMD
          // 对单段内容会 trim 首尾空白，空格被剥掉后标点紧贴标记仍解析失败；
          // insertText 原样保留空格，spin 解析成行内节点（与键入同链路）。
          if (parts.length === 1 && /^\s|\s$/.test(wrapped)) {
            document.execCommand('insertText', false, wrapped);
          } else {
            insertMarkdownAtCaret(wrapped);
          }
          return;
        }
        const ph = placeholder || '文字';
        insertMarkdownAtCaret(before + ph + after);
        setTimeout(function () {
          const pre = host.querySelector('.vditor-ir pre.vditor-reset');
          if (!pre) return;
          const walker = document.createTreeWalker(pre, NodeFilter.SHOW_TEXT);
          let node;
          let last = null;
          while ((node = walker.nextNode())) {
            if (node.textContent.indexOf(ph) >= 0) last = node;
          }
          if (!last) return;
          const idx = last.textContent.lastIndexOf(ph);
          const r = document.createRange();
          r.setStart(last, idx);
          r.setEnd(last, idx + ph.length);
          const s2 = window.getSelection();
          s2.removeAllRanges();
          s2.addRange(r);
        }, 0);
      }
      // 快捷选项框：行首前缀（标题 / 无序 / 有序 / 任务 / 引用）。
      // 在 IR DOM 上定位光标 / 选区覆盖的块，取其 Markdown 经 transformLines
      // 改写后重新渲染替换，再走与 Tab 缩进相同的取值写回链路。
      // 列表按 li 粒度处理：只改选中项，嵌套子列表原样保留；有序 / 无序 /
      // 任务互转由 Lute 拆成相邻列表容器，序号正确。
      function irPre() { return host.querySelector('.vditor-ir pre.vditor-reset'); }
      function topBlock(node, pre) {
        let el = node && node.nodeType === 1 ? node : node && node.parentElement;
        while (el && el.parentElement !== pre) el = el.parentElement;
        return el;
      }
      function caretToEnd(el) {
        if (!el) return;
        // 列表容器：光标落在最后一个 li 自身文字末尾（子列表之前），
        // 放在容器末尾会落在 li 之外，下次行级操作判定不到受影响项。
        if (el.tagName === 'UL' || el.tagName === 'OL') {
          const lis = el.querySelectorAll(':scope > li');
          el = lis[lis.length - 1] || el;
        }
        // 表格容器：光标落在表头第一格并选中内容（与纯文本端插入表格一致），
        // 放在 table 末尾会落在单元格之外，表格按钮 / Tab 跳格判定不到。
        if (el.tagName === 'TABLE') {
          const cell = el.querySelector('th,td');
          if (cell) {
            const selT = window.getSelection();
            const rT = document.createRange();
            rT.selectNodeContents(cell);
            selT.removeAllRanges();
            selT.addRange(rT);
            return;
          }
        }
        const sel = window.getSelection();
        const r = document.createRange();
        const ownSub = el.querySelector ? el.querySelector(':scope > ul, :scope > ol') : null;
        if (ownSub) {
          r.setStart(el, 0);
          r.setEndBefore(ownSub);
        } else {
          r.selectNodeContents(el);
        }
        r.collapse(false);
        sel.removeAllRanges();
        sel.addRange(r);
      }
      function commitAfterDomEdit() {
        if (!ready) return;
        const value = currentMarkdown();
        if (value === null) return;
        setValue(value);
        markDirty();
        scheduleImageUpgrade();
      }
      let quickLute = null;
      function lineAtCaret(prefix, opts) {
        const pre = irPre();
        if (!pre) { insertMarkdownAtCaret(prefix); return; }
        const sel = window.getSelection();
        const lute = quickLute || (window.Lute && window.Lute.New ? (quickLute = window.Lute.New()) : null);
        const transform = window.MdQuick && window.MdQuick.transformLines;
        if (!sel || !sel.rangeCount || !host.contains(sel.anchorNode) || !lute || !transform) {
          insertMarkdownAtCaret(prefix);
          return;
        }
        const range = sel.getRangeAt(0);
        // 收集受影响的顶层块；折叠光标只取所在块，避免误伤相邻块。
        let blocks;
        if (range.collapsed) {
          const b = topBlock(range.startContainer, pre);
          blocks = b ? [b] : [];
        } else {
          blocks = Array.prototype.filter.call(pre.children, function (b) {
            try { return range.intersectsNode(b); } catch (err) { return false; }
          });
        }
        if (!blocks.length) { insertMarkdownAtCaret(prefix); return; }
        let firstNew = null;
        blocks.forEach(function (block) {
          // 结构块（表格 / 代码块 / 公式块 / mermaid 等）不做行前缀变换：
          // 它们的 md 是多行结构，逐行加前缀会把表格拆成列表、代码块拆成标题。
          const tag = block.tagName;
          if (!/^(P|H[1-6]|UL|OL|BLOCKQUOTE)$/.test(tag)) return;
          let newNodes;
          if (block.tagName === 'UL' || block.tagName === 'OL') {
            const lis = Array.prototype.filter.call(block.children, function (c) { return c.tagName === 'LI'; });
            const affected = lis.filter(function (li) {
              try { return range.collapsed ? li.contains(range.startContainer) : range.intersectsNode(li); }
              catch (err) { return false; }
            });
            if (!affected.length) return;
            const md = lute.VditorIRDOM2Md(block.outerHTML).replace(/\n+$/, '');
            const lines = md.split('\n');
            // 把每个顶层 li 映射到它的标记行（嵌套 / 续行归属前一个 li）。
            let liIdx = -1;
            const owner = lines.map(function (line) {
              if (/^(?:[-*+]|\d+[.)])\s/.test(line)) liIdx += 1;
              return liIdx;
            });
            const affectedSet = new Set(affected.map(function (li) { return lis.indexOf(li); }));
            const targetIdx = [];
            lines.forEach(function (line, i) {
              if (owner[i] >= 0 && affectedSet.has(owner[i]) && /^(?:[-*+]|\d+[.)])\s/.test(line)) targetIdx.push(i);
            });
            const changed = transform(targetIdx.map(function (i) { return lines[i]; }), prefix, opts);
            targetIdx.forEach(function (i, k) { lines[i] = changed[k]; });
            newNodes = lute.Md2VditorIRDOM(lines.join('\n'));
          } else {
            let md = lute.VditorIRDOM2Md(block.outerHTML).replace(/\n+$/, '');
            // 引用块转标题 / 列表：先剥掉 "> " 前缀再变换，避免 "# > 文字"。
            if (block.tagName === 'BLOCKQUOTE' && prefix !== '> ') {
              md = md.split('\n').map(function (l) { return l.replace(/^>\s?/, ''); }).join('\n');
            }
            const changed = transform(md.split('\n'), prefix, opts).join('\n');
            if (changed === md) return;
            newNodes = lute.Md2VditorIRDOM(changed);
          }
          if (!newNodes) return;
          const tmp = document.createElement('div');
          tmp.innerHTML = newNodes;
          const frag = document.createDocumentFragment();
          while (tmp.firstChild) frag.appendChild(tmp.firstChild);
          const first = frag.firstElementChild;
          block.parentElement.replaceChild(frag, block);
          if (!firstNew) firstNew = first;
        });
        caretToEnd(firstNew);
        commitAfterDomEdit();
      }
      // 快捷选项框：块级模板（表格 / 代码块 / 公式 / 分割线 / 脚注 / 流程图 / 定义列表）。
      // 不走 insertMD：它对「渲染成单个 <p>」的模板（定义列表等）会拆成行内
      // 插进当前段落。这里渲染成 IR DOM 后整体插到当前块之后，恒独立成块。
      function blockAtCaret(md) {
        const pre = irPre();
        const lute = quickLute || (window.Lute && window.Lute.New ? (quickLute = window.Lute.New()) : null);
        if (!pre || !lute) { insertMarkdownAtCaret(md); return; }
        const tmp = document.createElement('div');
        tmp.innerHTML = lute.Md2VditorIRDOM(md);
        if (!tmp.firstElementChild) { insertMarkdownAtCaret(md); return; }
        const sel = window.getSelection();
        const anchor = sel && sel.rangeCount && host.contains(sel.anchorNode)
          ? topBlock(sel.getRangeAt(0).startContainer, pre) : null;
        const frag = document.createDocumentFragment();
        const first = tmp.firstElementChild;
        while (tmp.firstChild) frag.appendChild(tmp.firstChild);
        if (anchor) anchor.parentElement.insertBefore(frag, anchor.nextSibling);
        else pre.appendChild(frag);
        caretToEnd(pre.contains(first) ? first : null);
        commitAfterDomEdit();
      }
      // 快捷选项框：原地插入文本（转义反斜杠），走原生 insertText 触发 spin 写回。
      function textAtCaret(text) {
        const sel = window.getSelection();
        if (!sel || !sel.rangeCount || !host.contains(sel.anchorNode)) {
          insertMarkdownAtCaret(text);
          return;
        }
        document.execCommand('insertText', false, text);
      }
      // 快捷选项框：表格行列增删（MarkText tableBarTools 同款）。光标所在
      // table 块反推成 md，走 MdQuick 共用表格模型（与纯文本框同一套解析 /
      // 操作 / 序列化），重新渲染替换后走正常取值写回链路。
      function caretCell() {
        const sel = window.getSelection();
        if (!sel || !sel.rangeCount || !host.contains(sel.anchorNode)) return null;
        let el = sel.anchorNode.nodeType === 1 ? sel.anchorNode : sel.anchorNode.parentElement;
        const cell = el && el.closest ? el.closest('td,th') : null;
        return cell && host.contains(cell) ? cell : null;
      }
      function tableLute() {
        return quickLute || (window.Lute && window.Lute.New ? (quickLute = window.Lute.New()) : null);
      }
      // 用新表格模型替换 IR 里的 table 块，光标落 (row, col) 格（row -1 = 表头）。
      function replaceTableModel(block, t, row, col) {
        const lute = tableLute();
        const mq = window.MdQuick;
        if (!lute || !mq || !mq.serializeTable) return false;
        const tmp = document.createElement('div');
        tmp.innerHTML = lute.Md2VditorIRDOM(mq.serializeTable(t));
        const fresh = tmp.firstElementChild;
        if (!fresh || !block.parentElement) return false;
        block.parentElement.replaceChild(fresh, block);
        const trs = fresh.querySelectorAll('tr');
        // DOM tr 不含分隔行：表头 trs[0]，数据行 r → trs[r+1]。
        const tr = trs[row < 0 ? 0 : row + 1];
        caretToEnd((tr && tr.children[col]) || fresh);
        commitAfterDomEdit();
        return true;
      }
      function tableOpAtCaret(op) {
        const cell = caretCell();
        const lute = tableLute();
        const mq = window.MdQuick;
        if (!cell || !lute || !mq || !mq.parseTable) return false;
        const block = topBlock(cell.closest('table'), irPre());
        if (!block) return false;
        const md = lute.VditorIRDOM2Md(block.outerHTML).replace(/\n+$/, '');
        const t = mq.parseTable(md.split('\n'));
        if (!t) return false;
        // HTMLTableElement.rowIndex：表头 0 → 模型 -1；数据行 n → n-1。
        const row = cell.parentElement.rowIndex === 0 ? -1 : cell.parentElement.rowIndex - 1;
        const res = mq.tableOp(t, op, row, cell.cellIndex);
        if (!res) { setNotice('表头行与最后一列不能删除', false); return false; }
        return replaceTableModel(block, res.table, res.row, res.col);
      }
      // 表格内 Tab / Shift+Tab：跳下一格 / 上一格（选中格内容，键入即替换），
      // 末格 Tab 追加空行并落新行首格（MarkText 行为）。
      function tableTabAtCaret(back) {
        const cell = caretCell();
        const lute = tableLute();
        const mq = window.MdQuick;
        if (!cell || !lute || !mq || !mq.parseTable) return;
        const tableEl = cell.closest('table');
        const block = topBlock(tableEl, irPre());
        if (!block) return;
        const trs = Array.prototype.slice.call(tableEl.querySelectorAll('tr'));
        const cols = trs[0].children.length;
        const total = trs.length * cols;
        const cur = cell.parentElement.rowIndex * cols + cell.cellIndex;
        let next = back ? cur - 1 : cur + 1;
        if (!back && next >= total) {
          const md = lute.VditorIRDOM2Md(block.outerHTML).replace(/\n+$/, '');
          const t = mq.parseTable(md.split('\n'));
          if (!t || !t.rows.length) return;
          const res = mq.tableOp(t, 'insertRowBelow', t.rows.length - 1, 0);
          if (res) replaceTableModel(block, res.table, res.table.rows.length - 1, 0);
          return;
        }
        if (next < 0) next = total - 1;
        const tr = trs[Math.floor(next / cols)];
        const target = tr && tr.children[next % cols];
        if (!target) return;
        const range = document.createRange();
        range.selectNodeContents(target);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
      }
      async function imageMarkdown(token, containerWidth) {
        const width = await imageNaturalWidth(token.blob);
        return '![粘贴图片](' + token.url + autoSizeTitle(width, containerWidth) + ')';
      }
      async function handleImagePaste(files, html, plain) {
        const tokens = [];
        for (let i = 0; i < files.length; i += 1) {
          try {
            const dataUrl = await blobToDataUrl(files[i]);
            tokens.push({ blob: files[i], url: (await dataUriToBlobUrlFast(dataUrl)) || dataUrl });
          } catch (err) { /* 忽略读不出的文件 */ }
        }
        const containerWidth = editorContainerWidth();
        let md = '';
        if (html) {
          const box = document.createElement('div');
          box.innerHTML = html;
          // 剪贴板 HTML 不可信：去掉脚本类节点与内联事件，防 onerror 之类在解析时执行。
          box.querySelectorAll('script,style,iframe,object,embed,link,meta').forEach(function (n) { n.remove(); });
          box.querySelectorAll('*').forEach(function (el) {
            Array.prototype.slice.call(el.attributes).forEach(function (attr) {
              if (/^on/i.test(attr.name)) el.removeAttribute(attr.name);
            });
          });
          // 飞书等把图片写成 [无法显示](data:image/…) 链接：先修回 <img>。
          box.querySelectorAll('a[href^="data:image/"]').forEach(function (a) {
            const img = document.createElement('img');
            img.alt = a.textContent || '';
            img.src = a.getAttribute('href');
            a.replaceWith(img);
          });
          let next = 0;
          const imgs = Array.prototype.slice.call(box.querySelectorAll('img'));
          for (let i = 0; i < imgs.length; i += 1) {
            const img = imgs[i];
            const src = img.getAttribute('src') || '';
            let token = null;
            if (/^data:image\//i.test(src)) {
              token = { blob: null, url: (await dataUriToBlobUrlFast(src)) || src, dataUrl: src };
            } else if ((src.indexOf('blob:') === 0 && !blobUriCache.has(src)) ||
                       /^file:\/\//i.test(src)) {
              // 跨文档失效的 blob / 本机 file:// 地址：用同次粘贴携带的位图文件顶替。
              token = tokens[next] || null;
              next += 1;
              if (!token) continue;
            }
            if (token) img.setAttribute('src', token.url);
            if (token && !img.getAttribute('title')) {
              let blob = token.blob;
              if (!blob && token.dataUrl) {
                blob = await blobFromUri(token.dataUrl);
              }
              const title = autoSizeTitle(await imageNaturalWidth(blob), containerWidth);
              // HTML title 属性值不带引号；带引号会被 HTML2Md 再包一层成 ""w=45%""。
              if (title) img.setAttribute('title', title.trim().replace(/^"|"$/g, ''));
            }
          }
          md = window.Lute ? normalizeImageLinks(window.Lute.New().HTML2Md(box.innerHTML)) : '';
          // 富文本已带图时，剪贴板附带的位图文件是同一张图的另一种形态，不再重复追加；
          // 只有富文本完全没有 <img>（如截图工具只给文件+空壳 HTML）才补插文件图。
          if (!imgs.length) {
            for (let i = 0; i < tokens.length; i += 1) {
              md += (md ? '\n' : '') + await imageMarkdown(tokens[i], containerWidth);
            }
          }
        } else if (tokens.length) {
          for (let i = 0; i < tokens.length; i += 1) {
            md += (md ? '\n' : '') + await imageMarkdown(tokens[i], containerWidth);
          }
        } else if (plain) {
          md = await swapDataUrisForRenderFast(normalizeImageLinks(plain));
        }
        if (md) insertMarkdownAtCaret(md);
      }
      function interceptImageTransfer(event, data) {
        if (!data) return;
        const files = Array.prototype.filter.call(data.files || [], function (f) {
          return f && f.type.indexOf('image/') === 0;
        });
        const html = data.getData('text/html') || '';
        const plain = data.getData('text/plain') || '';
        const risky = files.length || /(?:src|href)\s*=\s*["']?(?:data:image\/|blob:)/i.test(html) ||
          /data:image\/[^\s)"']{4096,}/.test(plain);
        if (!risky) return;
        event.preventDefault();
        event.stopPropagation();
        handleImagePaste(files, html, plain).catch(function () {
          setNotice('粘贴图片失败，请重试', true);
        });
      }
      host.addEventListener('paste', function (event) {
        interceptImageTransfer(event, event.clipboardData);
      }, true);
      host.addEventListener('drop', function (event) {
        interceptImageTransfer(event, event.dataTransfer);
      }, true);
      // 尺寸浮条：鼠标悬停图片即出现（移开稍作停留后收起）；
      // 点击图片仍是全屏放大，触屏没有悬停，关闭灯箱后补出浮条。
      function openEditorSizeBar(img) {
        const node = img.closest('.vditor-ir__node');
        if (!node || !img.isConnected) return;
        showImageSizeBar(img, imageSizePercent(editorImageTitle(node)), function (pct) {
          setEditorImageSize(node, img, pct);
        }, function () {
          if (!ready) return;
          const value = currentMarkdown();
          if (value === null) return;
          setValue(value);
          markDirty();
        });
      }
      host.addEventListener('mouseover', function (event) {
        if (document.querySelector('.img-lightbox')) return;
        const img = event.target.closest ? event.target.closest('img') : null;
        if (img && host.contains(img) && img.closest('.vditor-ir__node')) {
          cancelSizeBarClose();
          if (imageSizeBar && imageSizeBar.__forImg === img) return;
          openEditorSizeBar(img);
        } else if (imageSizeBar) {
          scheduleSizeBarClose();
        }
      });
      host.addEventListener('mouseout', function (event) {
        const img = event.target.closest ? event.target.closest('img') : null;
        if (img && imageSizeBar && imageSizeBar.__forImg === img) scheduleSizeBarClose();
      });
      // 点击图片 = 放大查看，不让 IR 展开节点：
      // MB 级 base64 进 contenteditable 后每次按键重解析都会卡秒级。
      // 列表缩进：Vditor IR 模式禁用了内置 indent/outdent，Tab/Shift+Tab 自行
      // 操作 li 结构（移入/移出前一兄弟的子列表），取值走正常反推链路写回。
      function listIndentAt() {
        const sel = window.getSelection();
        if (!sel || !sel.rangeCount) return null;
        let node = sel.getRangeAt(0).startContainer;
        if (node.nodeType !== 1) node = node.parentElement;
        const li = node && node.closest ? node.closest('li') : null;
        return li && host.contains(li) ? li : null;
      }
      // 任务项退格误合并：trimTaskMarkerSpace 摘掉了复选框后的分隔空格，
      // Vditor 仍按「文本节点 offset=1 = 内容起点」判定（原设计 offset 1 是
      // 空格之后）。现在 offset=1 落在首个实义字符之后：删单字/首字时
      // Vditor 误把整项并进上一项（用户看到的删除漂移）。捕获阶段接管：
      // 仅当 offset=1 且首字符是实义字符（非空白/ZWSP）时按普通退格删前一
      // 字符；真正的内容起点（首字符空白/ZWSP 或 offset=0）仍交给 Vditor
      // 走正常的「删空项合并」链路。
      host.addEventListener('keydown', function (event) {
        if (event.key !== 'Backspace' || event.isComposing || event.ctrlKey ||
            event.metaKey || event.altKey || event.shiftKey) return;
        const sel = window.getSelection();
        if (!sel || !sel.rangeCount || !sel.isCollapsed) return;
        const range = sel.getRangeAt(0);
        const node = range.startContainer;
        if (node.nodeType !== 3 || range.startOffset !== 1) return;
        const prev = node.previousSibling;
        if (!prev || prev.nodeType !== 1 || prev.tagName !== 'INPUT' ||
            prev.getAttribute('type') !== 'checkbox') return;
        const li = node.parentElement && node.parentElement.closest('li.vditor-task');
        if (!li || !host.contains(li)) return;
        if (/[\s​﻿]/.test(node.textContent.charAt(0))) return;
        event.preventDefault();
        event.stopPropagation();
        const del = document.createRange();
        del.setStart(node, 0);
        del.setEnd(node, 1);
        del.deleteContents();
        const after = document.createRange();
        after.setStart(node, 0);
        after.collapse(true);
        sel.removeAllRanges();
        sel.addRange(after);
        const ir = host.querySelector('.vditor-ir .vditor-reset');
        if (ir) ir.dispatchEvent(new Event('input', { bubbles: true }));
      }, true);
      // 列表标记前回车（光标在列表项内容最前，含复选框左侧）：Vditor 按
      // 「offset=1 = 内容起点」判定（原设计 offset 1 是标记后空格之后），
      // trimTaskMarkerSpace 摘掉空格后 offset=0 才是内容起点，原生不识别：
      // 任务项走「光标处分裂」把空新项插到当前项之后且光标留在原行，普通
      // 列表插了上方空项但光标同样留在原行，光标在复选框左侧（li 元素
      // offset=0）时更是只挪光标不换行——用户看到「按 Enter 不换行」，
      // 续敲字还会并进原项开头。捕获阶段接管：在当前项之前插入同型空项
      // （Typora 行为），光标移到新项；空项回车退出列表仍走原生链路。
      // 松散列表（li>p）光标在 p 内文本起点，同样属于「内容最前」：用
      // 「li 起点到光标之间无实义文本」统一判定，紧凑/松散/加粗等前置
      // 行内元素都覆盖；新项统一用紧凑形态（与下方松散回车清理同构）。
      host.addEventListener('keydown', function (event) {
        if (event.key !== 'Enter' || event.isComposing || event.shiftKey ||
            event.ctrlKey || event.metaKey || event.altKey) return;
        const sel = window.getSelection();
        if (!sel || !sel.rangeCount || !sel.isCollapsed) return;
        const range = sel.getRangeAt(0);
        const node = range.startContainer;
        const startEl = node.nodeType === 1 ? node : node.parentElement;
        const li = startEl && startEl.closest ? startEl.closest('li') : null;
        if (!li || !host.contains(li)) return;
        const parent = li.parentElement;
        if (!parent || (parent.tagName !== 'UL' && parent.tagName !== 'OL')) return;
        // 空项回车 = 退出列表，交给 Vditor 原生链路。
        if (!li.textContent.replace(/[\s​﻿]/g, '')) return;
        const before = document.createRange();
        before.selectNodeContents(li);
        before.setEnd(node, range.startOffset);
        if (before.toString().replace(/[\s​﻿]/g, '')) return;
        event.preventDefault();
        event.stopPropagation();
        const task = li.classList.contains('vditor-task');
        const marker = li.getAttribute('data-marker') ||
          (parent.tagName === 'OL' ? '1.' : '-');
        li.insertAdjacentHTML('beforebegin',
          '<li' + (task ? ' class="vditor-task"' : '') + ' data-marker="' + marker + '">' +
          (task ? '<input type="checkbox"> ' : '') + '</li>');
        const fresh = li.previousElementSibling;
        const caret = document.createRange();
        caret.selectNodeContents(fresh);
        caret.collapse(false);
        sel.removeAllRanges();
        sel.addRange(caret);
        const ir = host.querySelector('.vditor-ir .vditor-reset');
        if (ir) ir.dispatchEvent(new Event('input', { bubbles: true }));
      }, true);
      // 松散任务列表（li>p，条目间有空行）回车生成新项时，Vditor 把复选框
      // 放在 p 外、li 内再留一个空 p：复选框占一行、空段落再占一行，视觉上
      // 多出一整行空白（用户截图 bug）。Vditor 的 Enter 处理在 IR 元素上同步
      // 执行，这里在 host 冒泡阶段（晚于它）删掉紧随复选框的空 p，让新项与
      // 紧凑列表新项同构（input + 空格 + 光标），后续键入/再回车走已验证的
      // 紧凑链路；光标若落在被删的 p 里则移回 li 末尾，避免漂移。
      host.addEventListener('keydown', function (event) {
        if (event.key !== 'Enter' || event.isComposing) return;
        const boxes = host.querySelectorAll('li.vditor-task > input[type="checkbox"]');
        for (let i = 0; i < boxes.length; i += 1) {
          const li = boxes[i].parentElement;
          let node = boxes[i].nextSibling;
          while (node && node.nodeType === 3 && !node.textContent.trim()) node = node.nextSibling;
          if (!node || node.nodeType !== 1 || node.tagName !== 'P' || node.textContent.trim()) continue;
          const sel = window.getSelection();
          const caretInside = sel && sel.rangeCount && node.contains(sel.getRangeAt(0).startContainer);
          node.remove();
          if (caretInside) {
            const range = document.createRange();
            range.selectNodeContents(li);
            range.collapse(false);
            sel.removeAllRanges();
            sel.addRange(range);
          }
        }
      });
      // Shift+Enter 软换行：Vditor IR 原生不处理该组合键，默认行为把两行文字
      // 并成一行（换行丢失）。捕获阶段接管：插入文本换行 + 空 span 护尾——
      // Chrome contenteditable 把块尾孤立 \n 当 filler，下次键入会替换掉它；
      // 空 span 是真实元素节点挡住 filler 判定（ZWSP 文本护尾会被 spin 剥掉，
      // 实测无效；空 span 实测续敲后换行存活、导出 md 干净）。光标落在 span
      // 之后，续敲文字接在换行后；Lute 反推/导出自动丢弃空 span，md 无污染。
      host.addEventListener('keydown', function (event) {
        if (event.key !== 'Enter' || !event.shiftKey || event.ctrlKey ||
            event.metaKey || event.altKey || event.isComposing) return;
        const sel = window.getSelection();
        if (!sel || !sel.rangeCount || !host.contains(sel.getRangeAt(0).startContainer)) return;
        event.preventDefault();
        event.stopPropagation();
        const range = sel.getRangeAt(0);
        if (!range.collapsed) range.deleteContents();
        const startEl = range.startContainer.nodeType === 1
          ? range.startContainer : range.startContainer.parentElement;
        const cell = startEl && startEl.closest ? startEl.closest('td,th') : null;
        let caretNode;
        if (cell) {
          // 格内裸换行会破坏表格语法：用 <br>（Vditor 格内 Enter 同款，
          // 反推成 <br />，往返无损），br 是真实元素不会被当 filler 吞。
          caretNode = document.createElement('br');
          range.insertNode(caretNode);
        } else {
          // 文本换行 + ZWSP 护尾；spin 输出侧 guardSoftBreakTail 会补回被
          // Lute 剥掉的 ZWSP，保证块尾换行在续敲时不被 Chrome 当 filler 吞。
          caretNode = document.createTextNode('\n​');
          range.insertNode(caretNode);
        }
        // 光标落在护尾节点之后/护尾文本末尾：设进空元素内部会被 Chrome
        // 连同元素一起当 filler 吞掉（实测）。
        if (caretNode.nodeType === 3) range.setStart(caretNode, caretNode.length);
        else range.setStartAfter(caretNode);
        range.collapse(true);
        sel.removeAllRanges();
        sel.addRange(range);
        const ir = host.querySelector('.vditor-ir .vditor-reset');
        if (ir) ir.dispatchEvent(new Event('input', { bubbles: true }));
      }, true);
      // 全选删除后 Vditor 只清理「唯一空 P」：空引用块 / 空代码块壳会残留，
      // 后续键入全部落进旧块（用户以为清空了却在往代码块里打字）。
      // Ctrl/Cmd+A 记标记（代码块的 marker 不可编辑，选区只覆盖 code 正文，
      // 几何判定漏判），选区几何覆盖全文作补充通道；Backspace/Delete keyup
      // 后若只剩空块壳则重置为空段落；有实际内容的块不动，避免误伤正常编辑。
      let wipeArmed = false;
      let wipePending = false;
      host.addEventListener('keydown', function (event) {
        if ((event.ctrlKey || event.metaKey) && (event.key === 'a' || event.key === 'A')) {
          wipeArmed = true;
          return;
        }
        if (event.key !== 'Backspace' && event.key !== 'Delete') {
          if (!event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) wipeArmed = false;
          return;
        }
        wipePending = wipeArmed;
        wipeArmed = false;
        if (wipePending) return;
        const sel = window.getSelection();
        if (!sel || !sel.rangeCount || sel.isCollapsed) return;
        const ir = host.querySelector('.vditor-ir .vditor-reset');
        if (!ir) return;
        const range = sel.getRangeAt(0);
        if (!ir.contains(range.startContainer) || !ir.contains(range.endContainer)) return;
        if (!sel.toString().replace(/\s/g, '')) return;
        const probe = document.createRange();
        probe.selectNodeContents(ir);
        if (range.compareBoundaryPoints(Range.START_TO_START, probe) <= 0 &&
            range.compareBoundaryPoints(Range.END_TO_END, probe) >= 0) wipePending = true;
      }, true);
      host.addEventListener('keyup', function (event) {
        if (!wipePending || (event.key !== 'Backspace' && event.key !== 'Delete')) return;
        wipePending = false;
        const ir = host.querySelector('.vditor-ir .vditor-reset');
        if (!ir || ir.children.length !== 1) return;
        const block = ir.firstElementChild;
        if (block.tagName === 'P' || block.querySelector('img,table,input')) return;
        const code = block.querySelector('code');
        const body = (code || block).textContent.replace(/[\s​﻿]/g, '');
        if (body) return;
        ir.innerHTML = '<p data-block="0">\n</p>';
        const range = document.createRange();
        range.setStart(ir.firstElementChild, 0);
        range.collapse(true);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        ir.dispatchEvent(new Event('input', { bubbles: true }));
      });
      host.addEventListener('keydown', function (event) {
        if (event.key !== 'Tab' || event.ctrlKey || event.metaKey || event.altKey) return;
        // 表格跳格优先于列表缩进（MarkText 行为）。
        if (caretCell()) {
          event.preventDefault();
          event.stopPropagation();
          tableTabAtCaret(event.shiftKey);
          return;
        }
        const li = listIndentAt();
        if (!li) return;
        event.preventDefault();
        event.stopPropagation();
        const list = li.parentElement;
        if (event.shiftKey) {
          // 反缩进：移出到祖父 li 之后；子列表空了就删。
          const grandLi = list.parentElement;
          if (!grandLi || grandLi.tagName !== 'LI') return;
          grandLi.insertAdjacentElement('afterend', li);
          if (!list.children.length) list.remove();
        } else {
          // 缩进：并入前一逻辑列表项的子列表，没有就新建（marker 跟随父列表）。
          // 任务项与普通项混排时 Lute 会拆成相邻的多个 ul/ol，首项的
          // previousElementSibling 为空也要能降级：接上紧邻前一个列表容器的末项。
          let prev = li.previousElementSibling;
          if (!prev || prev.tagName !== 'LI') {
            const probe = list.previousElementSibling;
            if (probe && (probe.tagName === 'UL' || probe.tagName === 'OL')) {
              const last = probe.lastElementChild;
              if (last && last.tagName === 'LI') prev = last;
            }
          }
          if (!prev || prev.tagName !== 'LI') return;
          let sub = prev.querySelector(':scope > ul, :scope > ol');
          if (!sub) {
            sub = document.createElement(list.tagName);
            ['data-tight', 'data-marker'].forEach(function (attr) {
              const v = list.getAttribute(attr);
              if (v !== null) sub.setAttribute(attr, v);
            });
            prev.appendChild(sub);
          }
          sub.appendChild(li);
        }
        // 光标回到项自身文字末尾（子列表之前），随后取值写回（IR 取值从 DOM 反推）。
        const sel = window.getSelection();
        const range = document.createRange();
        const ownSub = li.querySelector(':scope > ul, :scope > ol');
        if (ownSub) {
          range.setStart(li, 0);
          range.setEndBefore(ownSub);
        } else {
          range.selectNodeContents(li);
        }
        range.collapse(false);
        sel.removeAllRanges();
        sel.addRange(range);
        if (!ready) return;
        const value = currentMarkdown();
        if (value === null) return;
        setValue(value);
        markDirty();
      }, true);
      // 任务列表复选框：浏览器已在派发前翻转 checked，这里只拦截传播、
      // 同步完成态样式并写回，不再 preventDefault/手动翻转（否则状态被翻回去）。
      host.addEventListener('click', function (event) {
        const box = event.target.closest ? event.target.closest('input[type="checkbox"]') : null;
        if (!box || !host.contains(box) || !box.closest('.vditor-task')) return;
        event.stopPropagation();
        // 浏览器只翻转 IDL checked；立刻同步到 HTML 特性，
        // Vditor 内部反推（input 事件取值）才能读到勾选状态。
        if (box.checked) box.setAttribute('checked', '');
        else box.removeAttribute('checked');
        if (!ready) return;
        const value = currentMarkdown();
        if (value === null) return;
        setValue(value);
        markDirty();
      }, true);
      host.addEventListener('click', function (event) {
        const img = event.target.closest ? event.target.closest('img') : null;
        if (!img || !host.contains(img)) return;
        event.preventDefault();
        event.stopPropagation();
        closeImageSizeBar();
        openImageLightbox(folding.expandToken(img.getAttribute('src') || ''),
          img.getAttribute('alt') || '', function () {
            openEditorSizeBar(img);
          });
      }, true);
      // spin 会整段重建 DOM（连 pre 元素一起换）：观察始终存在的 host 容器，
      // 否则初次渲染/重建后折叠与失效占位都不会执行。
      function attachImgObserver() {
        if (editor.__imgObserver || typeof MutationObserver !== 'function') return;
        const observer = new MutationObserver(function () {
          scheduleImageUpgrade();
        });
        observer.observe(host, { childList: true, subtree: true });
        editor.__imgObserver = observer;
      }
      // 打字机 / 专注模式：光标移动（键盘 / 点击）后刷新当前块；失焦恢复全部段落。
      // spin 重建 DOM 后由 input 回调补刷（见上方 input 选项）。
      host.addEventListener('keyup', function () { updateEditorModes(host); });
      host.addEventListener('click', function () { updateEditorModes(host); });
      host.addEventListener('focusout', function (event) {
        if (event.relatedTarget && host.contains(event.relatedTarget)) return;
        clearEditorFocus(host);
      });
      const field = {
        editor: editor,
        host: host,
        getValue: getValue,
        setValue: setValue,
        lastValue: initial,
        expand: folding.expand,
        sync: function () { syncTaskCheckboxState(host); },
        isReady: function () { return ready && !seeding; },
        isComposing: function () { return composing; },
        // 全屏浮层关闭后把内嵌编辑器刷成最新模型值（走折叠链路，大图不进 DOM）。
        refresh: function (value) {
          field.lastValue = value || '';
          folding.foldSource(value || '').then(function (folded) {
            try { editor.setValue(folded); } catch (err) { /* 忽略 */ }
          }).catch(function () { /* 忽略 */ });
        }
      };
      // 三端通用快捷选项框（md-quick.js）：右下角小按钮，点开插入
      // 图片 / 语法（二级选项卡收录全部 Markdown 语法）。图片走与粘贴相同的入库链路。
      if (window.MdQuick) {
        const wrap = host.closest('.md-field') || host.parentElement;
        if (wrap) window.MdQuick.attachVditor(wrap, {
          wrap: wrapAtCaret,
          line: lineAtCaret,
          block: blockAtCaret,
          text: textAtCaret,
          image: function (files) { return handleImagePaste(files, '', ''); },
          tableOp: tableOpAtCaret,
          inTable: function () { return !!caretCell(); },
          notice: setNotice
        });
      }
      vditorFields.push(field);
      vditorInstances.push(editor);
      return field;
    } catch (err) {
      fallback();
      return null;
    }
  }

  /* ---------------- 全屏记录入口 ---------------- */

  // 年 / 月 / 日的记录框在卡片内直接内嵌 Vditor IR 编辑器：点输入区原位编辑；
  // 左上角小圆按钮打开全屏浮层宽敞阅读与书写。两者共用同一 getValue / setValue
  // 数据节点，已有记录、MD 写回与同步不受影响。
  const NOTE_ICON =
    '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">' +
    '<path d="M5 4.5h9.5L19 9v10.5H5z"/>' +
    '<path d="M14.5 4.5V9H19M8.2 12h7.6M8.2 15.4h5.2"/>' +
    '</svg>';

  function noteEntryMarkup(id, title, placeholder) {
    return '<div class="md-field note-entry" id="' + id + '-entry" data-note-title="' + esc(title) +
      '" data-note-placeholder="' + esc(placeholder || '') + '">' +
      '<button type="button" class="expense-entry note-open" aria-haspopup="dialog" title="' +
      esc(title) + ' · 点击全屏阅读与编辑" aria-label="' + esc(title) + '，点击全屏阅读与编辑">' +
      NOTE_ICON + '</button>' +
      '<div class="note-editor vditor-host" id="' + id + '-md"></div></div>';
  }

  function bindNoteField(id, getValue, setValue) {
    const entry = app.querySelector('#' + id + '-entry');
    if (!entry) return;
    const host = entry.querySelector('.vditor-host');
    function commit(value) {
      setValue(value);
      entry.classList.toggle('has-content', !!(value || '').trim());
    }
    entry.classList.toggle('has-content', !!(getValue() || '').trim());
    const field = bindVditorField(host, getValue, commit, 300,
      entry.dataset.notePlaceholder || '');
    entry.querySelector('.note-open').addEventListener('click', function () {
      openNoteModal(entry.dataset.noteTitle || '记录', getValue, commit,
        entry.dataset.notePlaceholder || '', function () {
          // 浮层关闭后把内嵌编辑器同步到最新内容（两者共用同一数据节点）。
          flushVditorEditors();
          const value = getValue() || '';
          if (field && field.refresh) {
            field.refresh(value);
          } else {
            const textarea = host.querySelector('textarea');
            if (textarea) textarea.value = value;
          }
        });
    });
  }

  function openNoteModal(title, getValue, setValue, placeholder, onClosed) {
    if (document.querySelector('.note-modal')) return;
    // 内嵌输入回调有延迟：打开浮层前先把最后几个字提交进模型，
    // 同时刷新内嵌 field 的 lastValue，关闭时 flush 不会用旧值覆盖浮层新值。
    flushVditorEditors();
    const overlay = document.createElement('div');
    overlay.className = 'expense-modal note-modal';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'note-title');
    overlay.innerHTML =
      '<div class="note-sheet">' +
      '<div class="note-head"><div class="note-head-title">' +
      '<h2 id="note-title">' + esc(title) + '</h2></div>' +
      '<button type="button" class="expense-close note-close" aria-label="关闭全屏记录">×</button>' +
      '</div>' +
      '<div class="note-body"><div class="md-field">' +
      '<div class="vditor-host" id="note-md-editor"></div></div></div>' +
      '</div>';
    document.body.appendChild(overlay);
    document.body.classList.add('modal-open');
    const modalField = bindVditorField(overlay.querySelector('#note-md-editor'), getValue, setValue,
      Math.max(320, window.innerHeight - 110), placeholder);
    setTimeout(function () {
      const pre = overlay.querySelector('.vditor-ir pre.vditor-reset');
      if (pre) pre.focus();
    }, 60);
    function close() {
      if (!overlay.isConnected) return;
      // 关闭前把最后几个字读进模型，落盘时机与切页一致；
      // 内嵌编辑器 DOM 未变（value === lastValue），不会覆盖浮层的新值。
      flushVditorEditors();
      overlay.remove();
      document.removeEventListener('keydown', onKey, true);
      window.removeEventListener('hashchange', close);
      // 只销毁浮层编辑器，页面上的内嵌编辑器保留继续使用。
      if (modalField) releaseVditorEditor(modalField.editor);
      if (!document.querySelector('.expense-modal')) {
        document.body.classList.remove('modal-open');
      }
      if (onClosed) onClosed();
    }
    function onKey(event) {
      if (event.key !== 'Escape') return;
      // 灯箱开着时 Esc 只关灯箱，不连带关掉记录浮层。
      if (document.querySelector('.img-lightbox')) return;
      // 捕获阶段拦截：浮层可能叠在计划 / 花笺等面板上，Esc 只关本层，
      // 不触发下层面板自己的 document 级 Esc 处理。
      event.stopImmediatePropagation();
      close();
    }
    overlay.querySelector('.note-close').addEventListener('click', close);
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('hashchange', close);
  }

  // 全屏编辑快捷键：光标在哪个编辑框就全屏打开哪个（同一数据节点，关闭回刷
  // 源编辑框）；全屏记录浮层已开则退出；光标不在任何编辑框时无反应。
  function toggleFullscreenEdit() {
    const opened = document.querySelector('.note-modal');
    if (opened) {
      const btn = opened.querySelector('.note-close');
      if (btn) btn.click();
      return;
    }
    const act = document.activeElement;
    if (!act || act === document.body) return;
    for (let i = 0; i < vditorFields.length; i += 1) {
      const f = vditorFields[i];
      if (!f.host || !f.host.contains(act)) continue;
      const entry = f.host.closest('.note-entry');
      const npEditor = f.host.closest('.np-editor');
      let title = '';
      if (entry) title = entry.dataset.noteTitle || '';
      else if (npEditor) {
        const t = npEditor.querySelector('[data-np-title]');
        title = (t && t.value.trim()) || '花笺';
      } else if (f.host.closest('.plan-edit')) title = '计划内容';
      openNoteModal(title || '全屏编辑', f.getValue, f.setValue,
        (entry && entry.dataset.notePlaceholder) || '', function () {
          flushVditorEditors();
          if (f.host.isConnected && f.refresh) f.refresh(f.getValue() || '');
        });
      return;
    }
    // Vditor 不可用时的兜底 textarea：同一全屏语义，input 事件写回源框。
    if (act.tagName === 'TEXTAREA' && act.classList.contains('plan-input')) {
      const entry = act.closest('.note-entry');
      openNoteModal((entry && entry.dataset.noteTitle) || '全屏编辑',
        function () { return act.value; },
        function (value) {
          act.value = value;
          act.dispatchEvent(new Event('input', { bubbles: true }));
        },
        (entry && entry.dataset.notePlaceholder) || '', null);
    }
  }

  async function reviewMarkup(kind, year, month, day) {
    if (kind === 'year') {
      const prevYear = year - 1;
      if (!yearReachable(prevYear)) {
        return '<aside class="review"><div class="review-head"><h3>没有更早的年份</h3></div>' +
          '<p class="review-empty">' + minYear() + ' 年是最早的一年。</p></aside>';
      }
      const text = (yearPlanOf(prevYear) || '').trim();
      return '<aside class="review" aria-label="' + prevYear + ' 年年度计划">' +
        '<div class="review-head"><h3>' + prevYear + ' 年 · 年度计划</h3>' +
        '<a class="review-link" href="#/' + prevYear + '">前往 ' + prevYear + ' 年</a></div>' +
        (text
          ? '<div class="md-body">' + await renderMarkdown(text) + '</div>'
          : '<p class="review-empty">这一年还没有写下年度计划。</p>') +
        '</aside>';
    }

    if (kind === 'month') {
      const prev = shiftMonth(year, month, -1);
      if (!prev) {
        return '<aside class="review"><div class="review-head"><h3>没有更早的月份</h3></div>' +
          '<p class="review-empty">' + minYear() + ' 年 ' + (birthSolar() ? birthSolar().m : 1) +
          ' 月是最早的一个月。</p></aside>';
      }
      const text = (monthPlanOf(prev.y, prev.m) || '').trim();
      const recorded = countDays(monthNode(prev.y, prev.m));
      return '<aside class="review" aria-label="' + prev.y + ' 年 ' + prev.m + ' 月月计划">' +
        '<div class="review-head"><h3>' + prev.y + ' 年 ' + prev.m + ' 月 · 月计划</h3>' +
        '<a class="review-link" href="#/' + prev.y + '/' + prev.m + '">前往 ' + prev.m + ' 月</a></div>' +
        (text
          ? '<div class="md-body">' + await renderMarkdown(text) + '</div>'
          : '<p class="review-empty">这个月还没有写下月计划。</p>') +
        '<p class="review-meta">当月记录 ' + recorded + ' 天</p></aside>';
    }

    const prevDay = shiftDay(year, month, day, -1);
    if (!prevDay) {
      return '<aside class="review"><div class="review-head"><h3>没有更早的日期</h3></div>' +
        '<p class="review-empty">' + (state.birthday ? birthdayLabel() : minYear() + ' 年 1 月 1 日') +
        '是最早的一天。</p></aside>';
    }
    const node = dayNode(prevDay.y, prevDay.m, prevDay.d);
    const mood = node ? (node.mood || '').trim() : '';
    const weather = node ? (node.weather || '').trim() : '';
    const journal = node ? (node.journal || '').trim() : '';
    const highlights = node ? (node.highlights || '').trim() : '';
    const plan = node ? (node.next || '').trim() : '';
    let blocks = '';
    const status = [
      mood ? '心情：' + mood : '',
      weather ? '天气：' + weather : ''
    ].filter(Boolean).join(' · ');
    if (status) {
      blocks += '<div class="review-block"><h4>心情与天气</h4><p class="review-body">' +
        esc(status) + '</p></div>';
    }
    if (journal) {
      blocks += '<div class="review-block"><h4>今日记录</h4><div class="md-body">' +
        await renderMarkdown(journal) + '</div></div>';
    }
    if (highlights) {
      blocks += '<div class="review-block"><h4>值得记住的小事</h4><div class="md-body">' +
        await renderMarkdown(highlights) + '</div></div>';
    }
    if (plan) {
      blocks += '<div class="review-block"><h4>当时写下的明日计划</h4><div class="md-body">' +
        await renderMarkdown(plan) + '</div></div>';
    }
    if (!blocks) {
      blocks = '<p class="review-empty">这一天没有记录。</p>';
    }
    return '<aside class="review" aria-label="' + prevDay.y + ' 年 ' + prevDay.m + ' 月 ' +
      prevDay.d + ' 日记录">' +
      '<div class="review-head"><h3>' + prevDay.y + ' 年 ' + prevDay.m + ' 月 ' +
      prevDay.d + ' 日 · 昨天</h3>' +
      '<a class="review-link" href="#/' + prevDay.y + '/' + prevDay.m + '/' + prevDay.d +
      '">前往这一天</a></div>' +
      blocks + '</aside>';
  }

  function wireReview(kind, year, month, day) {
    const btn = app.querySelector('[data-review]');
    const slot = app.querySelector('#review-slot');
    if (!btn || !slot) return;

    btn.addEventListener('click', async function () {
      const isOpen = btn.getAttribute('aria-expanded') === 'true';
      if (isOpen) {
        btn.setAttribute('aria-expanded', 'false');
        slot.innerHTML = '';
        requestAnimationFrame(updateWeatherOverlaySize);
        return;
      }
      slot.innerHTML = await reviewMarkup(kind, year, month, day);
      decorateMarkdown(slot);
      btn.setAttribute('aria-expanded', 'true');
      requestAnimationFrame(updateWeatherOverlaySize);
    });
  }

  /* ---------------- 页面 ---------------- */

  function renderYearPicker() {
    document.title = '全部年份 · 人生日历';
    setCrumbs([]);

    const today = new Date();
    const thisYear = today.getFullYear();
    const groups = [];
    let start = minYear();
    while (start <= maxYear()) {
      const end = Math.min(maxYear(), Math.floor(start / 10) * 10 + 9);
      groups.push([start, end]);
      start = end + 1;
    }

    function yearCell(year) {
      const node = yearNode(year);
      const recorded = recordedDaysInYear(year);
      const has = yearHasContent(node);
      const isCurrent = year === thisYear;
      const age = ageAt(year);
      let meta = '&nbsp;';
      if (has) {
        meta = '<i class="dot" aria-hidden="true"></i>' + (recorded ? recorded + ' 天' : '计划');
      }
      const ageTag = age !== null
        ? '<span class="year-age">' + (age === 0 ? '出生' : age + ' 岁') + '</span>'
        : '';
      return '<a class="year-cell' + (isCurrent ? ' is-current' : '') + '" href="#/' + year + '"' +
        ' aria-label="' + year + ' 年' + (age !== null ? '，' + (age === 0 ? '出生年' : age + ' 岁') : '') +
        (has ? '，有记录' : '') + '">' +
        (isCurrent ? '<span class="tag">今年</span>' : '') +
        '<span class="year-num">' + year + '</span>' +
        '<span class="year-meta">' + ageTag + meta + '</span></a>';
    }

    let sections = groups.map(function (range) {
      const from = range[0];
      const to = range[1];
      const label = from % 10 === 0 ? from + ' 年代' : from + '–' + to;
      let cells = '';
      for (let year = from; year <= to; year += 1) cells += yearCell(year);
      return '<section class="decade"><h2 class="decade-label">' + label + '</h2>' +
        '<div class="year-grid">' + cells + '</div></section>';
    }).join('');

    // 修改生日后范围外的旧记录不删除：单独列出，仍可进入查看。
    const outside = Object.keys(state.years).map(Number).filter(function (year) {
      return Number.isInteger(year) && (year < minYear() || year > maxYear()) &&
        yearHasContent(yearNode(year));
    }).sort(function (a, b) { return a - b; });
    if (outside.length) {
      sections += '<section class="decade"><h2 class="decade-label">范围外记录</h2>' +
        '<div class="year-grid">' + outside.map(yearCell).join('') + '</div></section>';
    }

    const todayHref = '#/' + thisYear + '/' + (today.getMonth() + 1) + '/' + today.getDate();

    app.innerHTML = '<section class="view">' +
      '<div class="home-head">' +
      '<div><p class="eyebrow">LIFE CALENDAR</p><h1>选择一年</h1>' +
      '<p class="sub">' + rangeLabel() + '</p></div>' +
      '<a class="btn" href="' + todayHref + '">回到今天</a>' +
      '</div>' +
      '<div class="year-groups">' + sections + '</div>' +
      '</section>';
  }

  function renderYear(year) {
    document.title = year + ' 年 · 人生日历';
    setCrumbs([{ label: year + ' 年' }]);

    const today = new Date();
    const leap = isLeapYear(year);
    const prevYear = year - 1;
    const nextYear = year + 1;
    const recorded = recordedDaysInYear(year);
    let yearIncome = 0;
    let yearExpense = 0;

    for (let m = 1; m <= 12; m += 1) {
      const mNode = monthNode(year, m);
      yearIncome += monthIncomeCents(mNode);
      yearExpense += monthExpenseCents(mNode);
    }
    const yearNet = yearIncome - yearExpense;

    let months = '';
    for (let month = 1; month <= 12; month += 1) {
      const node = monthNode(year, month);
      const dayCount = countDays(node);
      const has = monthHasContent(node);
      const isNow = today.getFullYear() === year && today.getMonth() + 1 === month;
      const allowed = monthAllowed(year, month);
      const isBirthMonth = !!birthSolar() && year === minYear() && month === birthSolar().m;
      if (!allowed && !has) {
        // 出生前的月份不可进入，也不展示为可选。
        months += '<span class="month-cell is-before-birth" aria-hidden="true">' +
          '<span class="month-name">' + month + '<small>月</small></span>' +
          '<span class="cell-meta">出生前</span></span>';
        continue;
      }
      months += '<a class="month-cell' + (has ? ' has-content' : '') +
        (isNow ? ' is-current' : '') + '" href="#/' + year + '/' + month + '"' +
        ' aria-label="' + year + ' 年 ' + month + ' 月' + (isBirthMonth ? '，生日月' : '') +
        (has ? '，有记录' : '') + '">' +
        '<span class="month-name">' + month + '<small>月</small></span>' +
        '<span class="cell-meta">' + (isBirthMonth ? '🎂 ' : '') + daysInMonth(year, month) + ' 天' +
        (dayCount ? ' · 记录 ' + dayCount + ' 天' : '') + '</span></a>';
    }

    app.innerHTML = '<section class="view">' +
      '<header class="chapter"><div>' +
      '<h1 class="display">' + year + '<span class="unit">年</span></h1>' +
      '<p class="sub">' + (leap ? '闰年' : '平年') + ' · ' + (leap ? 366 : 365) +
      ' 天 · 已记录 ' + recorded + ' 天' +
      (ageAt(year) !== null
        ? ' · ' + (ageAt(year) === 0 ? '出生年' : ageAt(year) + ' 岁')
        : '') + '</p></div>' +
      '<div class="chapter-actions">' +
      '<a class="btn" href="#/years">全部年份</a>' +
      watchedEntryMarkup('year', year) +
      musicEntryMarkup('year', year) +
      recipeEntryMarkup('year', year) +
      booksEntryMarkup('year', year) +
      '<button type="button" class="expense-entry' +
      (yearIncome > 0 || yearExpense > 0 ? ' has-expenses' : '') +
      '" data-year-finance aria-haspopup="dialog" title="年度收支 · 净收入 ' + formatCents(yearNet) +
      '" aria-label="年度收支，净收入 ' + formatCents(yearNet) + '">¥</button>' +
      planEntryMarkup() +
      worldEntryMarkup() +
      castEntryMarkup() +
      translateEntryMarkup() +
      langEntryMarkup() +
      notepaperEntryMarkup() +
      fushiEntryMarkup() +
      '<button type="button" class="btn" data-review aria-expanded="false" aria-controls="review-slot"' +
      (!yearReachable(prevYear) ? ' disabled' : '') + '>回顾上一年</button>' +
      '<div class="stepper">' +
      (yearReachable(prevYear)
        ? '<a class="stepper-btn" href="#/' + prevYear + '" aria-label="上一年，' + prevYear + ' 年">‹ 上一年</a>'
        : '<span class="stepper-btn is-disabled">‹ 上一年</span>') +
      (yearReachable(nextYear)
        ? '<a class="stepper-btn" href="#/' + nextYear + '" aria-label="下一年，' + nextYear + ' 年">下一年 ›</a>'
        : '<span class="stepper-btn is-disabled">下一年 ›</span>') +
      '</div></div></header>' +
      '<div id="review-slot" class="review-slot"></div>' +
      '<section class="card"><div class="card-head"><h2>年度计划</h2></div>' +
      noteEntryMarkup('year-md', '年度计划', '这一年想完成什么？想成为怎样的人？写下几件最重要的事。') + '</section>' +
      '<div class="section-head"><h2>选择月份</h2><p>点击月份，制定月计划并进入每日记录</p></div>' +
      '<div class="month-grid">' + months + '</div>' +
      '</section>';

    bindNoteField('year-md', function () {
      return yearPlanOf(year);
    }, function (value) {
      yearNode(year, true).plan = value;
    });

    wireYearFinanceEntry(year);
    wirePlanEntry();
    wireWorldEntry();
    wireCastEntry();
    wireTranslateEntry();
    wireLangEntry();
    wireNotepaperEntry();
    wireFushiEntry();
    wireMovieEntry(year);
    wireMusicEntry(year);
    wireRecipeEntry(year);
    wireBookEntry(year);
    wireReview('year', year);
  }

  function wireMonthFinanceEntry(year, month) {
    const button = app.querySelector('[data-month-finance]');
    if (!button) return;
    button.addEventListener('click', function () {
      openMonthFinanceModal(year, month);
    });
  }

  // 分类统计块：毛支出口径（进账不冲抵），占比条纯 CSS 随主题色。
  // 每个分类行带 × 删除钮：删除即全局生效（日/月/年共用分类列表），金额归「其他」。
  function catStatsMarkup(totals, label) {
    const cats = statsCats();
    const sum = cats.reduce(function (s, c) { return s + totals[c]; }, 0);
    const rows = cats.map(function (cat) {
      const cents = totals[cat];
      const pct = sum > 0 ? cents / sum * 100 : 0;
      return '<div class="finance-cat' + (cents ? '' : ' is-zero') + '">' +
        '<span class="finance-cat-name">' + esc(cat) + '</span>' +
        '<span class="finance-cat-bar"><i style="width:' + pct.toFixed(1) + '%"></i></span>' +
        '<strong class="finance-cat-val">' + formatCents(cents) + '</strong>' +
        '<span class="finance-cat-pct">' + (cents ? Math.round(pct) + '%' : '—') + '</span>' +
        (cat === '其他' ? '<span class="finance-cat-del-spacer"></span>' :
          '<button type="button" class="finance-cat-del" data-cat="' + esc(cat) +
          '" aria-label="删除分类「' + esc(cat) + '」" title="删除分类「' + esc(cat) +
          '」，历史金额归入「其他」">×</button>') + '</div>';
    }).join('');
    return '<div class="finance-cats">' +
      '<div class="finance-cats-head"><span class="finance-days-label">' + label + '</span>' +
      '<span class="finance-cats-note">毛支出 · 进账不冲抵' +
      (sum ? ' · 合计 ' + formatCents(sum) : '') + ' · 点 × 删除分类</span></div>' + rows + '</div>';
  }

  // 分类删除共用交互（月/年统计行 ×）：确认后删列表、全局置脏并重画统计块。
  function wireCatDelete(overlay, refresh) {
    overlay.addEventListener('click', function (event) {
      const button = event.target.closest('.finance-cat-del');
      if (!button) return;
      const cat = button.dataset.cat;
      if (!isExpenseCat(cat)) return;
      if (!window.confirm('删除分类「' + cat + '」？日/月/年页面会同步移除，历史记账金额归入「其他」，重新添加同名分类可恢复归属。')) return;
      removeExpenseCat(cat);
      markDirty();
      refresh();
    });
  }

  function openMonthFinanceModal(year, month) {
    if (document.querySelector('.expense-modal')) return;
    const node = monthNode(year, month);
    const income = monthIncomeCents(node);
    const expense = monthExpenseCents(node);
    const net = income - expense;
    let days = '';
    for (let d = 1; d <= daysInMonth(year, month); d += 1) {
      const dNode = node && node.days ? node.days[String(d)] : null;
      // 净支出为 0 但有记账（收支相抵）的天也列出。
      const cents = dayExpenseCents(dNode);
      if (cents !== 0 || hasExpenseItems(dNode)) {
        days += '<span class="finance-day"><span>' + d + ' 日</span><strong>' +
          formatCents(cents) + '</strong></span>';
      }
    }

    const overlay = document.createElement('div');
    overlay.className = 'expense-modal';
    overlay.__hkClose = close;
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'finance-title');
    overlay.innerHTML =
      '<div class="expense-sheet finance-detail">' +
      '<div class="expense-head"><div><p class="eyebrow">月度收支</p>' +
      '<h2 id="finance-title">' + year + ' 年 ' + month + ' 月</h2>' +
      '<p class="sub">每日支出与本月净收入</p></div>' +
      '<button type="button" class="expense-close" aria-label="关闭月度收支">×</button></div>' +
      '<div class="finance-summary">' +
      '<label class="finance-income"><span>本月收入</span><span class="finance-input">' +
      '<span aria-hidden="true">¥</span><input id="finance-month-income" type="number" min="0" ' +
      'step="0.01" inputmode="decimal" value="' + (income ? (income / 100).toFixed(2) : '') +
      '" aria-label="本月收入"></span></label>' +
      '<div class="finance-stat"><span>本月支出</span><strong id="finance-month-expense">' +
      formatCents(expense) + '</strong></div>' +
      '<div class="finance-stat"><span>净收入</span><strong id="finance-month-net" class="' +
      (net < 0 ? 'is-negative' : '') + '">' + formatCents(net) + '</strong></div></div>' +
      '<div class="finance-days"><span class="finance-days-label">每日支出</span>' +
      (days || '<span class="finance-empty">本月暂无支出</span>') + '</div>' +
      '<div id="finance-month-cats">' + catStatsMarkup(catTotalsOfMonth(node), '支出分类') + '</div></div>';

    document.body.appendChild(overlay);
    document.body.classList.add('modal-open');

    const input = overlay.querySelector('#finance-month-income');
    const expenseEl = overlay.querySelector('#finance-month-expense');
    const netEl = overlay.querySelector('#finance-month-net');
    const closeButton = overlay.querySelector('.expense-close');
    const catsEl = overlay.querySelector('#finance-month-cats');

    function refreshCats() {
      catsEl.innerHTML = catStatsMarkup(catTotalsOfMonth(monthNode(year, month)), '支出分类');
    }
    wireCatDelete(overlay, refreshCats);

    function close() {
      if (!overlay.isConnected) return;
      overlay.remove();
      document.body.classList.remove('modal-open');
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('hashchange', close);
      const current = monthNode(year, month);
      const currentExpense = monthExpenseCents(current);
      const currentIncome = monthIncomeCents(current);
      const currentNet = currentIncome - currentExpense;
      const button = app.querySelector('[data-month-finance]');
      if (button) {
        button.classList.toggle('has-expenses', currentIncome > 0 || currentExpense > 0);
        button.title = '本月收支 · 净收入 ' + formatCents(currentNet);
        button.setAttribute('aria-label', '本月收支，净收入 ' + formatCents(currentNet));
        button.focus();
      }
    }

    function onKey(event) {
      if (event.key === 'Escape') { event.preventDefault(); close(); }
    }

    input.addEventListener('input', function () {
      const current = monthNode(year, month, true);
      current.income = Math.max(0, amountToCents(input.value));
      markDirty();
      const currentExpense = monthExpenseCents(current);
      const currentNet = current.income - currentExpense;
      expenseEl.textContent = formatCents(currentExpense);
      netEl.textContent = formatCents(currentNet);
      netEl.classList.toggle('is-negative', currentNet < 0);
    });
    input.addEventListener('blur', function () {
      const current = monthNode(year, month, true);
      input.value = current.income ? (current.income / 100).toFixed(2) : '';
    });
    closeButton.addEventListener('click', close);
    overlay.addEventListener('click', function (event) {
      if (event.target === overlay) close();
    });
    document.addEventListener('keydown', onKey);
    window.addEventListener('hashchange', close);
    input.focus();
  }

  function wireYearFinanceEntry(year) {
    const button = app.querySelector('[data-year-finance]');
    if (!button) return;
    button.addEventListener('click', function () {
      openYearFinanceModal(year);
    });
  }

  function openYearFinanceModal(year) {
    if (document.querySelector('.expense-modal')) return;
    let income = 0;
    let expense = 0;
    let rows = '';
    const yearCats = {};
    statsCats().forEach(function (cat) { yearCats[cat] = 0; });
    for (let m = 1; m <= 12; m += 1) {
      const mNode = monthNode(year, m);
      const monthIncome = monthIncomeCents(mNode);
      const monthExpense = monthExpenseCents(mNode);
      income += monthIncome;
      expense += monthExpense;
      const monthCats = catTotalsOfMonth(mNode);
      statsCats().forEach(function (cat) { yearCats[cat] += monthCats[cat]; });
      rows += '<tr><th scope="row">' + m + ' 月</th><td>' +
        formatCents(monthExpense) + '</td><td>' + formatCents(monthIncome) + '</td></tr>';
    }
    const net = income - expense;

    const overlay = document.createElement('div');
    overlay.className = 'expense-modal';
    overlay.__hkClose = close;
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'finance-title');
    overlay.innerHTML =
      '<div class="expense-sheet finance-detail">' +
      '<div class="expense-head"><div><p class="eyebrow">年度收支</p>' +
      '<h2 id="finance-title">' + year + ' 年</h2>' +
      '<p class="sub">每月支出与收入汇总</p></div>' +
      '<button type="button" class="expense-close" aria-label="关闭年度收支">×</button></div>' +
      '<div class="finance-summary">' +
      '<div class="finance-stat"><span>总收入</span><strong>' + formatCents(income) + '</strong></div>' +
      '<div class="finance-stat"><span>总支出</span><strong>' + formatCents(expense) + '</strong></div>' +
      '<div class="finance-stat"><span>净收入</span><strong class="' +
      (net < 0 ? 'is-negative' : '') + '">' + formatCents(net) + '</strong></div></div>' +
      '<div class="finance-table-wrap"><table class="finance-table">' +
      '<thead><tr><th>月份</th><th>支出</th><th>收入</th></tr></thead>' +
      '<tbody>' + rows + '</tbody></table></div>' +
      '<div id="finance-year-cats">' + catStatsMarkup(yearCats, '全年支出分类') + '</div></div>';

    document.body.appendChild(overlay);
    document.body.classList.add('modal-open');
    const closeButton = overlay.querySelector('.expense-close');
    const catsEl = overlay.querySelector('#finance-year-cats');

    function refreshCats() {
      const totals = {};
      statsCats().forEach(function (cat) { totals[cat] = 0; });
      for (let m = 1; m <= 12; m += 1) {
        const monthCats = catTotalsOfMonth(monthNode(year, m));
        statsCats().forEach(function (cat) { totals[cat] += monthCats[cat]; });
      }
      catsEl.innerHTML = catStatsMarkup(totals, '全年支出分类');
    }
    wireCatDelete(overlay, refreshCats);

    function close() {
      if (!overlay.isConnected) return;
      overlay.remove();
      document.body.classList.remove('modal-open');
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('hashchange', close);
      const button = app.querySelector('[data-year-finance]');
      if (button) {
        button.classList.toggle('has-expenses', income > 0 || expense > 0);
        button.title = '年度收支 · 净收入 ' + formatCents(net);
        button.setAttribute('aria-label', '年度收支，净收入 ' + formatCents(net));
        button.focus();
      }
    }

    function onKey(event) {
      if (event.key === 'Escape') { event.preventDefault(); close(); }
    }

    closeButton.addEventListener('click', close);
    overlay.addEventListener('click', function (event) {
      if (event.target === overlay) close();
    });
    document.addEventListener('keydown', onKey);
    window.addEventListener('hashchange', close);
    closeButton.focus();
  }

  function renderMonth(year, month) {
    document.title = year + ' 年 ' + month + ' 月 · 人生日历';
    setCrumbs([
      { label: month + ' 月' },
      { label: year + ' 年', href: '#/' + year }
    ]);

    const today = new Date();
    const total = daysInMonth(year, month);
    const offset = firstWeekdayIndex(year, month);
    const mNode = monthNode(year, month);
    const recorded = countDays(mNode);
    const prev = shiftMonth(year, month, -1);
    const next = shiftMonth(year, month, 1);
    const monthIncome = monthIncomeCents(mNode);
    const monthExpense = monthExpenseCents(mNode);
    const monthNet = monthIncome - monthExpense;

    let cells = '';
    for (let i = 0; i < offset; i += 1) {
      cells += '<span class="day-cell is-blank" aria-hidden="true"></span>';
    }

    for (let day = 1; day <= total; day += 1) {
      const node = dayNode(year, month, day);
      const mood = node ? (node.mood || '').trim() : '';
      const weather = node ? (node.weather || '').trim() : '';
      const weatherItem = weather ? weatherByLabel(weather) : null;
      let meta = '';
      if (weatherItem) {
        meta += '<span class="day-weather" title="天气：' + esc(weather) + '">' +
          weatherIcon(weatherItem.icon) + '</span>';
      }
      const has = hasDayContent(node);
      const isToday = today.getFullYear() === year && today.getMonth() + 1 === month &&
        today.getDate() === day;
      const isBirth = isBirthdayDate(year, month, day);
      const weekday = weekdayName(year, month, day);
      const lunar = lunarDayInfo(year, month, day);
      const moodText = mood ? '，心情' + mood : '';
      const weatherText = weather ? '，天气' + weather : '';
      const lunarText = lunar ? '，农历' + lunar.monthCn + lunar.dayCn +
        (lunar.isSpecial ? '，' + lunar.label : '') : '';
      // 法定休 / 调休班角标：只在国务院安排覆盖到的年份出现。
      const restTag = lunar && lunar.work === false ? '<span class="day-rest">休</span>'
        : lunar && lunar.work === true ? '<span class="day-work">班</span>' : '';

      if (!dayAllowed(year, month, day) && !has) {
        // 出生前的日子不可选；若旧记录落在范围外仍保留入口，数据不丢。
        cells += '<span class="day-cell is-before-birth" aria-hidden="true">' +
          '<span class="day-num">' + day + '</span></span>';
        continue;
      }

      cells += '<a class="day-cell' + (has ? ' has-content' : '') +
        (isToday ? ' is-today' : '') + (isBirth ? ' is-birthday' : '') +
        '" href="#/' + year + '/' + month + '/' + day + '"' +
        ' aria-label="' + year + ' 年 ' + month + ' 月 ' + day + ' 日，星期' + weekday +
        lunarText + (isBirth ? '，生日' : '') + moodText + weatherText + (has ? '，有记录' : '') + '">' +
        '<span class="day-top">' +
        '<span class="day-num">' + day + '</span>' + restTag +
        (isBirth ? '<span class="birth-cake" aria-hidden="true">🎂</span>' : '') +
        '</span>' +
        (lunar ? '<span class="day-lunar' + (lunar.isSpecial ? ' is-festival' : '') + '">' +
          esc(lunar.label) + '</span>' : '') +
        (meta ? '<span class="day-meta-mini">' + meta + '</span>' : '') +
        '</a>';
    }

    app.innerHTML = '<section class="view">' +
      '<header class="chapter"><div>' +
      '<p class="eyebrow">' + year + ' 年</p>' +
      '<h1 class="display">' + month + '<span class="unit">月</span></h1>' +
      '<p class="sub">' + total + ' 天 · 已记录 ' + recorded + ' 天</p></div>' +
      '<div class="chapter-actions">' +
      '<a class="btn" href="#/' + year + '">本年</a>' +
      watchedEntryMarkup('month', year, month) +
      musicEntryMarkup('month', year, month) +
      recipeEntryMarkup('month', year, month) +
      booksEntryMarkup('month', year, month) +
      '<button type="button" class="expense-entry' +
      (monthIncome > 0 || monthExpense > 0 ? ' has-expenses' : '') +
      '" data-month-finance aria-haspopup="dialog" title="本月收支 · 净收入 ' + formatCents(monthNet) +
      '" aria-label="本月收支，净收入 ' + formatCents(monthNet) + '">¥</button>' +
      planEntryMarkup() +
      worldEntryMarkup() +
      castEntryMarkup() +
      translateEntryMarkup() +
      langEntryMarkup() +
      notepaperEntryMarkup() +
      fushiEntryMarkup() +
      '<button type="button" class="btn" data-review aria-expanded="false" aria-controls="review-slot"' +
      (prev ? '' : ' disabled') + '>回顾上个月</button>' +
      '<div class="stepper">' +
      (prev
        ? '<a class="stepper-btn" href="#/' + prev.y + '/' + prev.m + '" aria-label="上个月，' + prev.y + ' 年 ' + prev.m + ' 月">‹ 上月</a>'
        : '<span class="stepper-btn is-disabled">‹ 上月</span>') +
      (next
        ? '<a class="stepper-btn" href="#/' + next.y + '/' + next.m + '" aria-label="下个月，' + next.y + ' 年 ' + next.m + ' 月">下月 ›</a>'
        : '<span class="stepper-btn is-disabled">下月 ›</span>') +
      '</div></div></header>' +
      '<div id="review-slot" class="review-slot"></div>' +
      '<section class="card"><div class="card-head"><h2>月计划</h2></div>' +
      noteEntryMarkup('month-md', '月计划', '这个月的重点是什么？想在哪些事情上保持节奏？') + '</section>' +
      '<div class="section-head"><h2>选择日期</h2><p>点击某一天，记录今天的生活与明日计划</p></div>' +
      '<div class="calendar"><div class="weekdays">' +
      WEEKDAYS.map(function (w) { return '<span>' + w + '</span>'; }).join('') +
      '</div><div class="days">' + cells + '</div></div>' +
      '</section>';

    bindNoteField('month-md', function () {
      return monthPlanOf(year, month);
    }, function (value) {
      monthNode(year, month, true).plan = value;
    });

    wireMonthFinanceEntry(year, month);
    wirePlanEntry();
    wireWorldEntry();
    wireCastEntry();
    wireTranslateEntry();
    wireMovieEntry(year, month);
    wireMusicEntry(year, month);
    wireLangEntry();
    wireNotepaperEntry();
    wireFushiEntry();
    wireRecipeEntry(year, month);
    wireBookEntry(year, month);
    wireReview('month', year, month);
  }

  function renderDay(year, month, day) {
    document.title = year + ' 年 ' + month + ' 月 ' + day + ' 日 · 人生日历';
    setCrumbs([
      { label: day + ' 日' },
      { label: month + ' 月', href: '#/' + year + '/' + month },
      { label: year + ' 年', href: '#/' + year }
    ]);

    const today = new Date();
    const isToday = today.getFullYear() === year && today.getMonth() + 1 === month &&
      today.getDate() === day;
    const prev = shiftDay(year, month, day, -1);
    const next = shiftDay(year, month, day, 1);
    const node = dayNode(year, month, day);
    const mood = node ? node.mood : '';
    const weather = node ? node.weather : '';
    const expenseTotal = node ? dayExpenseCents(node) : 0;
    const movies = libraryCounts();
    const music = musicCounts();
    const meals = mealCounts();
    const lunarInfo = lunarDayInfo(year, month, day);

    const moodButtons = MOODS.map(function (item) {
      const active = mood === item;
      return '<button type="button" class="mood-chip' + (active ? ' is-active' : '') +
        '" data-mood="' + item + '" aria-pressed="' + active + '">' + item + '</button>';
    }).join('');

    const weatherButtons = WEATHERS.map(function (item) {
      const active = weather === item.label;
      return '<button type="button" class="weather-chip' + (active ? ' is-active' : '') +
        '" data-weather="' + item.label + '" aria-pressed="' + active + '">' +
        weatherIcon(item.icon) + '<span>' + item.label + '</span></button>';
    }).join('');

    app.innerHTML = '<section class="view">' +
      '<header class="chapter"><div>' +
      '<p class="eyebrow">' + year + ' 年 ' + month + ' 月</p>' +
      '<h1 class="display">' + day + '<span class="unit">日</span></h1>' +
      '<p class="sub">星期' + weekdayName(year, month, day) + (isToday ? ' · 今天' : '') +
      (lunarInfo ? ' · 农历' + lunarInfo.monthCn + lunarInfo.dayCn +
        (lunarInfo.isSpecial ? ' · ' + lunarInfo.label : '') : '') +
      (isBirthdayDate(year, month, day) ? ' · 🎂 生日' : '') +
      '</p></div>' +
      '<div class="chapter-actions">' +
      '<a class="btn" href="#/' + year + '/' + month + '">本月</a>' +
      '<button type="button" class="expense-entry film-entry' +
      (movies.wish || movies.watched ? ' has-movies' : '') +
      '" data-movies-open aria-haspopup="dialog" title="找电影 · 想看 ' + movies.wish +
      ' 部 · 看过 ' + movies.watched + ' 部' +
      '" aria-label="找电影，想看 ' + movies.wish + ' 部，看过 ' + movies.watched + ' 部">' +
      FILM_ICON + '</button>' +
      '<button type="button" class="expense-entry film-entry music-entry' +
      (music.wish || music.listened ? ' has-movies' : '') +
      '" data-music-open aria-haspopup="dialog" title="音乐 · 想听 ' + music.wish +
      ' 首 · 听过 ' + music.listened + ' 首' +
      '" aria-label="音乐，想听 ' + music.wish + ' 首，听过 ' + music.listened + ' 首">' +
      MUSIC_ICON + '</button>' +
      '<button type="button" class="expense-entry film-entry meal-entry' +
      (meals.wish || meals.cooked ? ' has-movies' : '') +
      '" data-meals-open aria-haspopup="dialog" title="食谱 · 想做 ' + meals.wish +
      ' 道 · 做过 ' + meals.cooked + ' 道' +
      '" aria-label="食谱，想做 ' + meals.wish + ' 道，做过 ' + meals.cooked + ' 道">' +
      MEAL_ICON + '</button>' +
      '<button type="button" class="expense-entry film-entry book-entry' +
      (bookCounts().total ? ' has-movies' : '') +
      '" data-books-open aria-haspopup="dialog" title="读书 · 书架 ' + bookCounts().total + ' 本">' +
      BOOK_ICON + '</button>' +
      '<button type="button" class="expense-entry' + (hasExpenseItems(node) ? ' has-expenses' : '') +
      '" data-expense-open aria-haspopup="dialog" title="记账 · 净支出 ' + formatCents(expenseTotal) +
      '" aria-label="记账，今日净支出 ' + formatCents(expenseTotal) + '">¥</button>' +
      planEntryMarkup() +
      worldEntryMarkup() +
      castEntryMarkup() +
      translateEntryMarkup() +
      langEntryMarkup() +
      notepaperEntryMarkup() +
      fushiEntryMarkup() +
      '<button type="button" class="btn" data-review aria-expanded="false" aria-controls="review-slot"' +
      (prev ? '' : ' disabled') + '>回顾昨天</button>' +
      '<div class="stepper">' +
      (prev
        ? '<a class="stepper-btn" href="#/' + prev.y + '/' + prev.m + '/' + prev.d + '" aria-label="昨天">‹ 昨天</a>'
        : '<span class="stepper-btn is-disabled">‹ 昨天</span>') +
      (next
        ? '<a class="stepper-btn" href="#/' + next.y + '/' + next.m + '/' + next.d + '" aria-label="明天">明天 ›</a>'
        : '<span class="stepper-btn is-disabled">明天 ›</span>') +
      '</div></div></header>' +
      '<div id="review-slot" class="review-slot"></div>' +
      '<div class="day-meta">' +
      '<div class="meta-row">' +
      '<span class="meta-label">今天感觉怎么样？</span>' +
      '<div class="mood-options" role="group" aria-label="今日心情">' + moodButtons + '</div>' +
      '</div>' +
      '<div class="meta-row">' +
      '<span class="meta-label">今天天气</span>' +
      '<div class="weather-options" role="group" aria-label="今日天气">' + weatherButtons + '</div>' +
      '</div>' +
      '</div>' +
      '<section class="card journal-card">' +
      '<div class="card-head"><h2>今日记录</h2></div>' +
      noteEntryMarkup('journal-md', '今日记录', '工作、学习、生活、见闻、心情……今天发生了什么？') + '</section>' +
      '<div class="day-grid">' +
      '<section class="card"><div class="card-head"><h2>值得记住的小事</h2></div>' +
      noteEntryMarkup('highlights-md', '值得记住的小事', '每行一件，比如早起散步、读完一章书、和朋友吃饭。') + '</section>' +
      '<section class="card"><div class="card-head"><h2>明日计划</h2></div>' +
      noteEntryMarkup('next-md', '明日计划', '明天想先做的一两件事……') + '</section></div>' +
      '</section>';

    const chips = app.querySelectorAll('.mood-chip');
    renderWeatherScene(weather);
    Array.prototype.forEach.call(chips, function (btn) {
      btn.addEventListener('click', function () {
        const current = dayNode(year, month, day, true);
        const nextMood = current.mood === btn.dataset.mood ? '' : btn.dataset.mood;
        current.mood = nextMood;
        Array.prototype.forEach.call(chips, function (chip) {
          const active = chip.dataset.mood === nextMood;
          chip.classList.toggle('is-active', active);
          chip.setAttribute('aria-pressed', String(active));
        });
        markDirty();
      });
    });

    const weatherChips = app.querySelectorAll('.weather-chip');
    Array.prototype.forEach.call(weatherChips, function (btn) {
      btn.addEventListener('click', function () {
        const current = dayNode(year, month, day, true);
        const nextWeather = current.weather === btn.dataset.weather ? '' : btn.dataset.weather;
        current.weather = nextWeather;
        Array.prototype.forEach.call(weatherChips, function (chip) {
          const active = chip.dataset.weather === nextWeather;
          chip.classList.toggle('is-active', active);
          chip.setAttribute('aria-pressed', String(active));
        });
        renderWeatherScene(nextWeather);
        markDirty();
      });
    });

    bindNoteField('journal-md', function () {
      const cur = dayNode(year, month, day);
      return cur ? cur.journal : '';
    }, function (value) {
      dayNode(year, month, day, true).journal = value;
    });

    bindNoteField('highlights-md', function () {
      const cur = dayNode(year, month, day);
      return cur ? cur.highlights : '';
    }, function (value) {
      dayNode(year, month, day, true).highlights = value;
    });

    bindNoteField('next-md', function () {
      const cur = dayNode(year, month, day);
      return cur ? cur.next : '';
    }, function (value) {
      dayNode(year, month, day, true).next = value;
    });

    wireReview('day', year, month, day);
    wireExpenseEntry(year, month, day);
    wirePlanEntry();
    wireWorldEntry();
    wireCastEntry();
    wireTranslateEntry();
    wireMovieEntry(year, month, day);
    wireMusicEntry(year, month, day);
    wireRecipeEntry(year, month, day);
    wireBookEntry(year, month, day);
    wireLangEntry();
    wireNotepaperEntry();
    wireFushiEntry();
  }

  /* ---------------- 记账 ---------------- */

  function wireExpenseEntry(year, month, day) {
    const button = app.querySelector('[data-expense-open]');
    if (!button) return;
    button.addEventListener('click', function () {
      openExpenseModal(year, month, day);
    });
  }

  function openExpenseModal(year, month, day) {
    if (document.querySelector('.expense-modal')) return;
    const node = dayNode(year, month, day, true);
    if (!node.expenses.length) {
      node.expenses.push({ name: '', price: 0, type: 'out', cat: '' });
    }
    // 打开时快照：纯浏览关闭不触发全量生成+写盘+云端推送。
    const openSnapshot = JSON.stringify(node.expenses);

    const overlay = document.createElement('div');
    overlay.className = 'expense-modal';
    overlay.__hkClose = close;
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'expense-title');
    overlay.innerHTML =
      '<div class="expense-sheet">' +
      '<div class="expense-head"><div>' +
      '<p class="eyebrow">记账</p>' +
      '<h2 id="expense-title">' + year + ' 年 ' + month + ' 月 ' + day + ' 日</h2>' +
      '<p class="sub">星期' + weekdayName(year, month, day) + '</p>' +
      '</div><button type="button" class="expense-close" aria-label="关闭记账">×</button></div>' +
      '<div class="expense-summary"><div><span>今日净支出</span>' +
      '<strong id="expense-total">' + formatCents(dayExpenseCents(node)) + '</strong>' +
      '<span class="expense-breakdown" id="expense-breakdown"></span></div>' +
      '<span class="expense-count" id="expense-count">0 笔</span></div>' +
      '<div class="expense-list" id="expense-list"></div>' +
      '<div class="expense-undo" id="expense-undo" hidden></div>' +
      '<button type="button" class="expense-add">＋ 添加一笔</button>' +
      '</div>';
    document.body.appendChild(overlay);
    document.body.classList.add('modal-open');

    const list = overlay.querySelector('#expense-list');
    const totalEl = overlay.querySelector('#expense-total');
    const breakdownEl = overlay.querySelector('#expense-breakdown');
    const countEl = overlay.querySelector('#expense-count');
    const addButton = overlay.querySelector('.expense-add');
    const closeButton = overlay.querySelector('.expense-close');
    const undoBar = overlay.querySelector('#expense-undo');

    // 软键盘适配：记账面板是 fixed 全屏（height:100%），弹键盘不一定缩小布局视口
    // （安卓 WebView 的 adjustResize 收缩不反映到 vh/innerHeight，iOS 键盘完全不改
    // 布局视口）。用 visualViewport 的可见高度以 --kb-inset 压缩面板，并把聚焦行
    // 滚进可见区，长列表不再被键盘挡住。
    const sheet = overlay.querySelector('.expense-sheet');
    const vv = window.visualViewport || null;

    function visibleViewportBottom() {
      return vv ? vv.offsetTop + vv.height : window.innerHeight;
    }

    function syncKeyboardInset() {
      if (!overlay.isConnected) return;
      const inset = vv ? Math.max(0, window.innerHeight - vv.height - vv.offsetTop) : 0;
      sheet.style.setProperty('--kb-inset', Math.round(inset) + 'px');
      overlay.classList.toggle('kb-open', inset > 0);
    }

    function revealActiveField() {
      const el = document.activeElement;
      if (!el || !overlay.contains(el) || !el.matches('input')) return;
      const rect = el.getBoundingClientRect();
      const bottom = visibleViewportBottom() - 12;
      if (rect.bottom > bottom) sheet.scrollTop += rect.bottom - bottom;
      else if (rect.top < 12) sheet.scrollTop += rect.top - 12;
    }

    function onViewportChange() {
      // 键盘弹出动画约 200–300ms，visualViewport 分多帧上报：动画期间持续校正，
      // 避免只在第一帧算一次导致「滚了但还被挡」。
      const until = performance.now() + 500;
      (function follow() {
        if (!overlay.isConnected) return;
        syncKeyboardInset();
        revealActiveField();
        if (performance.now() < until) requestAnimationFrame(follow);
      })();
    }

    // 分类选择器：点每行的分类按钮弹出主题色列表，列表内直接选中 / × 删除 / ＋ 新增，
    // 不再有独立「分类管理」区；增删即全局生效并随 MD 同步（日/月/年共用一份列表）。
    let catPicker = null;

    function closeCatPicker() {
      if (!catPicker) return;
      const p = catPicker;
      catPicker = null;
      p.panel.remove();
      if (p.trigger && p.trigger.isConnected) {
        p.trigger.classList.remove('is-open');
        p.trigger.setAttribute('aria-expanded', 'false');
      }
      document.removeEventListener('mousedown', onPickerOutside, true);
      document.removeEventListener('scroll', onPickerScroll, true);
      window.removeEventListener('resize', onPickerResize);
    }

    function onPickerOutside(event) {
      if (!catPicker) return;
      if (catPicker.panel.contains(event.target)) return;
      if (catPicker.trigger && catPicker.trigger.contains(event.target)) return;
      // × 自己按层级退（click 里处理），不在 pointerdown 抢先收选择器。
      if (event.target.closest && event.target.closest('.expense-close')) return;
      closeCatPicker();
    }

    function onPickerScroll(event) {
      if (!catPicker) return;
      if (catPicker.panel.contains(event.target)) return;
      // 键盘顶页/轻微滚动不收面板；仅当触发按钮滚出视口才关闭，否则跟随重定位。
      const trigger = catPicker.trigger;
      if (!trigger || !trigger.isConnected) { closeCatPicker(); return; }
      const rect = trigger.getBoundingClientRect();
      if (rect.bottom < 0 || rect.top > visibleViewportBottom()) closeCatPicker();
      else positionPicker();
    }

    function onPickerResize() {
      if (!catPicker) return;
      // 安卓键盘 adjustResize：弹软键盘会触发 window resize，新增分类输入中
      // 只重定位（面板翻到键盘上方），不能收面板，否则「新增分类」看似无反应。
      const active = document.activeElement;
      if (active && active.classList && active.classList.contains('cat-picker-input')) {
        positionPicker();
        return;
      }
      closeCatPicker();
    }

    function positionPicker() {
      if (!catPicker) return;
      const trigger = catPicker.trigger;
      if (!trigger || !trigger.isConnected) return;
      const panel = catPicker.panel;
      const rect = trigger.getBoundingClientRect();
      const width = panel.offsetWidth;
      const height = panel.offsetHeight;
      let left = Math.min(Math.max(8, rect.left), window.innerWidth - 8 - width);
      let top = rect.bottom + 6;
      if (top + height > visibleViewportBottom() - 8) top = Math.max(8, rect.top - 6 - height);
      panel.style.left = Math.max(8, left) + 'px';
      panel.style.top = top + 'px';
    }

    // 实时识别的显示口径：显式分类（含名称恰为分类名）优先，否则关键词/历史自动推断；
    // catAuto===false 是用户手动选择（含手动「未分类」），不再自动覆盖。
    function catView(item) {
      const explicit = inferExpenseCat(item);
      const auto = explicit || item.catAuto === false ? '' : autoExpenseCat(item);
      const shown = explicit || auto;
      return { shown: shown, isAuto: !!shown && (item.catAuto === true || !!auto) };
    }

    // 名称输入时就地更新分类按钮：不重建行 DOM，保住输入焦点与输入法组合态。
    function updateCatButton(row, item) {
      const btn = row.querySelector('[data-cat-trigger]');
      if (!btn) return;
      const view = catView(item);
      const label = view.shown || '未分类';
      const index = Number(row.dataset.index) + 1;
      btn.classList.toggle('is-auto', view.isAuto);
      btn.querySelector('.expense-cat-text').textContent = (view.isAuto ? '✦ ' : '') + label;
      btn.setAttribute('aria-label', '第 ' + index + ' 笔分类，当前 ' + label + (view.isAuto ? '（自动识别）' : ''));
      btn.title = view.isAuto ? '自动识别：' + label + '，点击可手动更改' : label;
    }

    function renderPickerList() {
      if (!catPicker) return;
      const current = catView(catPicker.item).shown;
      catPicker.panel.innerHTML =
        '<div class="cat-picker-item' + (current ? '' : ' is-active') +
        '" role="option" aria-selected="' + (current ? 'false' : 'true') + '">' +
        '<button type="button" class="cat-picker-name" data-pick="">未分类</button></div>' +
        allExpenseCats().map(function (cat) {
          const active = current === cat;
          return '<div class="cat-picker-item' + (active ? ' is-active' : '') +
            '" role="option" aria-selected="' + active + '">' +
            '<button type="button" class="cat-picker-name" data-pick="' + esc(cat) + '">' + esc(cat) + '</button>' +
            '<button type="button" class="cat-picker-del" data-del="' + esc(cat) +
            '" aria-label="删除分类「' + esc(cat) + '」" title="删除分类「' + esc(cat) + '」">×</button></div>';
        }).join('') +
        '<button type="button" class="cat-picker-add">＋ 新增分类</button>';
    }

    function reacquirePickerTrigger() {
      if (!catPicker) return;
      const row = list.querySelector('.expense-row[data-index="' + catPicker.rowIndex + '"]');
      const trigger = row ? row.querySelector('[data-cat-trigger]') : null;
      if (!trigger) { closeCatPicker(); return; }
      catPicker.trigger = trigger;
      trigger.classList.add('is-open');
      trigger.setAttribute('aria-expanded', 'true');
    }

    function startPickerAdd() {
      if (!catPicker) return;
      const panel = catPicker.panel;
      const addButton = panel.querySelector('.cat-picker-add');
      if (!addButton) return;
      // 手机软键盘没有可靠的回车/Esc：输入框旁配 ✓ 确认 / ✕ 取消，桌面回车/Esc 仍有效。
      const form = document.createElement('div');
      form.className = 'cat-picker-add-form';
      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'cat-picker-input';
      input.maxLength = 12;
      input.placeholder = '新分类名';
      input.title = '1–12 个中英文或数字，回车或 ✓ 确认，Esc 或 ✕ 取消';
      input.setAttribute('aria-label', '新增分类名称，回车或 ✓ 确认');
      input.setAttribute('enterkeyhint', 'done');
      const ok = document.createElement('button');
      ok.type = 'button';
      ok.className = 'cat-picker-ok';
      ok.textContent = '✓';
      ok.setAttribute('aria-label', '确认新增分类');
      const cancel = document.createElement('button');
      cancel.type = 'button';
      cancel.className = 'cat-picker-cancel';
      cancel.textContent = '✕';
      cancel.setAttribute('aria-label', '取消新增分类');
      form.appendChild(input);
      form.appendChild(ok);
      form.appendChild(cancel);
      addButton.replaceWith(form);
      positionPicker();
      input.focus();
      let done = false;
      function finish(commit) {
        if (done) return;
        done = true;
        const name = input.value.trim();
        if (commit && name) {
          if (validExpenseCatName(name)) {
            registerExpenseCat(name);
            markDirty();
            renderRows();
            reacquirePickerTrigger();
          } else {
            window.alert('分类名须为 1–12 个中英文或数字，且不能叫「其他」或「未分类」。');
          }
        }
        if (catPicker && catPicker.panel === panel) {
          renderPickerList();
          positionPicker();
        }
      }
      input.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); finish(true); }
        else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(false); }
      });
      // mousedown 早于 blur：preventDefault 保住输入框焦点，让 ✓/✕ 的 click 决定提交与否。
      ok.addEventListener('mousedown', function (e) { e.preventDefault(); });
      cancel.addEventListener('mousedown', function (e) { e.preventDefault(); });
      ok.addEventListener('click', function () { finish(true); });
      cancel.addEventListener('click', function () { finish(false); });
      input.addEventListener('blur', function () { finish(true); });
    }

    function onPickerClick(event) {
      if (!catPicker) return;
      const panel = catPicker.panel;
      if (!panel.contains(event.target)) return;
      const del = event.target.closest('.cat-picker-del');
      if (del) {
        const cat = del.dataset.del;
        if (!isExpenseCat(cat)) return;
        if (!window.confirm('删除分类「' + cat + '」？日/月/年页面会同步移除，历史记账金额归入「其他」，重新添加同名分类可恢复归属。')) return;
        removeExpenseCat(cat);
        markDirty();
        renderRows();
        reacquirePickerTrigger();
        renderPickerList();
        positionPicker();
        return;
      }
      if (event.target.closest('.cat-picker-add')) { startPickerAdd(); return; }
      const pick = event.target.closest('[data-pick]');
      if (pick) {
        const cat = pick.dataset.pick;
        catPicker.item.cat = isExpenseCat(cat) ? cat : '';
        catPicker.item.catAuto = false; // 手动选择（含「未分类」）锁定，不再被自动覆盖
        markDirty();
        closeCatPicker();
        renderRows();
      }
    }

    function openCatPicker(trigger, item) {
      closeCatPicker();
      const row = trigger.closest('.expense-row');
      const panel = document.createElement('div');
      panel.className = 'cat-picker';
      panel.setAttribute('role', 'listbox');
      panel.setAttribute('aria-label', '选择分类，可新增或删除');
      document.body.appendChild(panel);
      catPicker = { panel: panel, trigger: trigger, rowIndex: Number(row.dataset.index), item: item };
      trigger.classList.add('is-open');
      trigger.setAttribute('aria-expanded', 'true');
      renderPickerList();
      positionPicker();
      panel.addEventListener('click', onPickerClick);
      document.addEventListener('mousedown', onPickerOutside, true);
      document.addEventListener('scroll', onPickerScroll, true);
      window.addEventListener('resize', onPickerResize);
    }

    function updateTotals() {
      const inCents = dayInCents(node);
      const netCents = dayExpenseCents(node);
      totalEl.textContent = formatCents(netCents);
      breakdownEl.textContent = inCents > 0 ?
        '支出 ' + formatCents(netCents + inCents) + ' · 进账 ' + formatCents(inCents) : '';
      const count = node.expenses.filter(function (item) {
        return item && (item.name || item.price);
      }).length;
      countEl.textContent = count + ' 笔';
    }

    function renderRows(focusIndex, focusPrice) {
      if (!node.expenses.length) {
        list.innerHTML = '<p class="expense-empty">还没有记账，添加第一笔。</p>';
      } else {
        list.innerHTML = node.expenses.map(function (item, index) {
          const isIn = item.type === 'in';
          const view = catView(item);
          return '<div class="expense-row' + (isIn ? ' is-in' : '') + '" data-index="' + index + '">' +
            '<input class="expense-name" type="text" value="' + esc(item.name) +
            '" placeholder="物品名称" aria-label="第 ' + (index + 1) + ' 笔物品名称">' +
            '<button type="button" class="expense-cat' + (view.isAuto ? ' is-auto' : '') + '" data-cat-trigger aria-haspopup="listbox" ' +
            'aria-expanded="false" aria-label="第 ' + (index + 1) + ' 笔分类，当前 ' + esc(view.shown || '未分类') +
            (view.isAuto ? '（自动识别）' : '') + '" title="' + esc(view.isAuto ? '自动识别：' + view.shown + '，点击可手动更改' : (view.shown || '未分类')) + '">' +
            '<span class="expense-cat-text">' + (view.isAuto ? '✦ ' : '') + esc(view.shown || '未分类') + '</span>' +
            '<span class="expense-cat-caret" aria-hidden="true">▾</span></button>' +
            '<div class="expense-price">' +
            '<button type="button" class="expense-sign" data-sign-toggle ' +
            'aria-label="第 ' + (index + 1) + ' 笔，' + (isIn ? '进账' : '支出') +
            '，点击切换" title="' + (isIn ? '进账（退款等），点击改为支出' : '支出，点击改为进账') + '">' +
            (isIn ? '+¥' : '−¥') + '</button>' +
            '<input class="expense-price-input" type="number" min="0" step="0.01" ' +
            'inputmode="decimal" value="' + (item.price ? (item.price / 100).toFixed(2) : '') +
            '" placeholder="0.00" aria-label="第 ' + (index + 1) + ' 笔金额"></div>' +
            '<button type="button" class="expense-delete" aria-label="删除第 ' + (index + 1) +
            ' 笔" title="删除">×</button></div>';
        }).join('');
      }
      updateTotals();
      if (focusIndex !== undefined && focusIndex !== null) {
        const row = list.querySelector('.expense-row[data-index="' + focusIndex + '"]');
        if (row) row.querySelector(focusPrice ? '.expense-price-input' : '.expense-name').focus();
      }
    }

    // 删除撤销栈：仅本次弹窗内有效，关闭即清空；连续删除可逐笔撤销（后删先恢复）。
    const undoStack = [];

    function renderUndo() {
      if (!undoStack.length) {
        undoBar.hidden = true;
        undoBar.innerHTML = '';
        return;
      }
      const last = undoStack[undoStack.length - 1];
      const label = last.item.name || (last.item.price ? formatCents(last.item.price) : '该笔');
      undoBar.innerHTML = '<span class="expense-undo-text">已删除「' + esc(label) + '」' +
        (undoStack.length > 1 ? ' · 可撤销 ' + undoStack.length + ' 笔' : '') + '</span>' +
        '<button type="button" class="expense-undo-btn">撤销</button>';
      undoBar.hidden = false;
    }

    function undoDelete() {
      const last = undoStack.pop();
      if (!last) return;
      const index = Math.min(last.index, node.expenses.length);
      node.expenses.splice(index, 0, last.item);
      renderRows(index);
      renderUndo();
      markDirty();
    }

    function close() {
      if (!overlay.isConnected) return;
      closeCatPicker();
      node.expenses = node.expenses.map(function (item) {
        let cat = item.cat !== '其他' && validExpenseCatName(item.cat) ? item.cat : '';
        let catAuto = item.catAuto;
        // 自动识别落盘：无有效分类且非手动锁定的行，关闭时兜底推断一次，
        // 旧数据/未输入行也带上分类；落盘后 cat 显式，下次纯浏览不再改写。
        if (catAuto !== false && !isExpenseCat(cat)) {
          const guess = autoExpenseCat(item);
          if (guess) { cat = guess; catAuto = true; }
        }
        const kept = {
          name: String(item.name || '').trim(),
          price: Math.max(0, Math.round(item.price || 0)),
          type: item.type === 'in' ? 'in' : 'out',
          cat: cat
        };
        if (catAuto === true || catAuto === false) kept.catAuto = catAuto;
        return kept;
      }).filter(function (item) {
        return item.name || item.price;
      });
      if (JSON.stringify(node.expenses) !== openSnapshot) markDirty();
      overlay.remove();
      document.body.classList.remove('modal-open');
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('hashchange', close);
      if (vv) {
        vv.removeEventListener('resize', onViewportChange);
        vv.removeEventListener('scroll', onViewportChange);
      }
      window.removeEventListener('resize', onViewportChange);
      const entry = app.querySelector('[data-expense-open]');
      if (entry) {
        const total = dayExpenseCents(node);
        entry.classList.toggle('has-expenses', hasExpenseItems(node));
        entry.title = '记账 · 净支出 ' + formatCents(total);
        entry.setAttribute('aria-label', '记账，今日净支出 ' + formatCents(total));
        entry.focus();
      }
    }

    function onKey(event) {
      if ((event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey &&
          (event.key === 'z' || event.key === 'Z')) {
        if (catPicker && catPicker.panel.contains(document.activeElement)) return; // 分类输入框内原生撤销
        if (undoStack.length) {
          event.preventDefault();
          closeCatPicker(); // 撤销会重建行，先收分类列表避免锚点失效
          undoDelete();
        }
        return; // 栈空不拦截，输入框原生撤销照常
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        if (catPicker) { closeCatPicker(); return; }
        close();
      }
    }

    list.addEventListener('input', function (event) {
      const row = event.target.closest('.expense-row');
      if (!row) return;
      const item = node.expenses[Number(row.dataset.index)];
      if (!item) return;
      if (event.target.classList.contains('expense-name')) {
        item.name = event.target.value;
        // 实时识别：输入即自动填分类（✦ 标记）；手动行不覆盖；识别不出保留原分类，
        // 交给用户自己填。只更新分类按钮，不重建行，避免丢焦点/输入法状态。
        if (item.catAuto !== false) {
          const guess = autoExpenseCat(item);
          if (guess) { item.cat = guess; item.catAuto = true; }
          else if (item.catAuto === true) { item.cat = ''; item.catAuto = undefined; }
          updateCatButton(row, item);
        }
      } else if (event.target.classList.contains('expense-price-input')) {
        item.price = Math.max(0, amountToCents(event.target.value));
      }
      updateTotals();
      markDirty();
    });

    list.addEventListener('focusout', function (event) {
      if (!event.target.classList.contains('expense-price-input')) return;
      const row = event.target.closest('.expense-row');
      const item = row ? node.expenses[Number(row.dataset.index)] : null;
      if (item) event.target.value = item.price ? (item.price / 100).toFixed(2) : '';
    });

    list.addEventListener('click', function (event) {
      const catTrigger = event.target.closest('[data-cat-trigger]');
      if (catTrigger) {
        if (catPicker && catPicker.trigger === catTrigger) { closeCatPicker(); return; }
        const row = catTrigger.closest('.expense-row');
        const item = node.expenses[Number(row.dataset.index)];
        if (item) openCatPicker(catTrigger, item);
        return;
      }
      const signButton = event.target.closest('.expense-sign');
      if (signButton) {
        const row = signButton.closest('.expense-row');
        const item = node.expenses[Number(row.dataset.index)];
        if (item) {
          item.type = item.type === 'in' ? 'out' : 'in';
          renderRows();
          markDirty();
        }
        return;
      }
      const button = event.target.closest('.expense-delete');
      if (!button) return;
      const row = button.closest('.expense-row');
      const index = Number(row.dataset.index);
      const removed = node.expenses.splice(index, 1)[0];
      if (removed) undoStack.push({ index: index, item: removed });
      renderRows();
      renderUndo();
      markDirty();
    });

    addButton.addEventListener('click', function () {
      node.expenses.push({ name: '', price: 0, type: 'out', cat: '' });
      renderRows(node.expenses.length - 1);
      markDirty();
    });
    // × 与 Esc 同层级：分类选择器开着先收选择器，再关记账。
    closeButton.addEventListener('click', function () {
      if (catPicker) { closeCatPicker(); return; }
      close();
    });
    undoBar.addEventListener('click', function (event) {
      if (event.target.closest('.expense-undo-btn')) undoDelete();
    });
    overlay.addEventListener('click', function (event) {
      if (event.target === overlay) close();
    });
    document.addEventListener('keydown', onKey);
    window.addEventListener('hashchange', close);
    overlay.addEventListener('focusin', onViewportChange);
    if (vv) {
      vv.addEventListener('resize', onViewportChange);
      vv.addEventListener('scroll', onViewportChange);
    }
    window.addEventListener('resize', onViewportChange);
    syncKeyboardInset();
    renderRows(0);
  }

  /* ---------------- 计划（总计划 + 阶段子计划） ---------------- */

  // 入口与记账同款小圆按钮；计划是全局数据（时间段可跨月/跨年），
  // 年 / 月 / 日页面打开的是同一份计划清单。
  const PLAN_ICON =
    '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">' +
    '<path d="M6 21V4.5"/>' +
    '<path d="M6 4.5c2.4-1.6 4.8-1.6 7.2 0s4.8 1.6 7.2 0v9c-2.4 1.6-4.8 1.6-7.2 0s-4.8-1.6-7.2 0"/>' +
    '</svg>';

  function countActivePlans(list) {
    let count = 0;
    (list || state.plans || []).forEach(function (node) {
      if (node.progress < 100) count += 1;
      count += countActivePlans(node.children);
    });
    return count;
  }

  function planEntryMarkup() {
    const active = countActivePlans();
    return '<button type="button" class="expense-entry plan-entry' +
      (active ? ' has-plans' : '') + '" data-plan-open aria-haspopup="dialog" title="计划 · ' +
      active + ' 项进行中" aria-label="计划，' + active + ' 项进行中">' + PLAN_ICON + '</button>';
  }

  function wirePlanEntry() {
    const button = app.querySelector('[data-plan-open]');
    if (!button) return;
    button.addEventListener('click', openPlanModal);
  }

  function refreshPlanEntry() {
    const entry = app.querySelector('[data-plan-open]');
    if (!entry) return;
    const active = countActivePlans();
    entry.classList.toggle('has-plans', active > 0);
    entry.title = '计划 · ' + active + ' 项进行中';
    entry.setAttribute('aria-label', '计划，' + active + ' 项进行中');
  }

  // 世界入口与记账同款小圆按钮：打开世界地图（高德/Esri 双源），国家标签可进国家详情页。
  const WORLD_ICON =
    '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">' +
    '<circle cx="12" cy="12" r="8.6"/>' +
    '<path d="M3.4 12h17.2M12 3.4c2.6 2.3 3.9 5.2 3.9 8.6s-1.3 6.3-3.9 8.6c-2.6-2.3-3.9-5.2-3.9-8.6s1.3-6.3 3.9-8.6Z"/>' +
    '</svg>';

  function worldEntryMarkup() {
    return '<button type="button" class="expense-entry world-entry" data-world-open' +
      ' aria-haspopup="dialog" title="世界 · 世界地图与各国留学指南"' +
      ' aria-label="世界，世界地图与各国留学指南">' + WORLD_ICON + '</button>';
  }

  // 互联入口与记账同款小圆按钮：手机与电脑投屏互控 + 剪贴板/文件/照片/通知/声音/遥控（局域网枢纽）。
  const CAST_ICON =
    '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">' +
    '<rect x="3" y="5" width="18" height="12" rx="2"/>' +
    '<path d="M8 21h8M12 17v4"/>' +
    '<path d="M6.5 14.5a4.5 4.5 0 0 1 4.5 4.5M6.5 11.5a7.5 7.5 0 0 1 7.5 7.5" opacity="0.55"/>' +
    '</svg>';

  function castEntryMarkup() {
    return '<button type="button" class="expense-entry cast-entry" data-cast-open' +
      ' aria-haspopup="dialog" title="互联 · 手机与电脑投屏互控、剪贴板文件通知同步"' +
      ' aria-label="互联，手机与电脑投屏互控、剪贴板文件通知同步">' + CAST_ICON + '</button>';
  }

  function wireCastEntry() {
    const button = app.querySelector('[data-cast-open]');
    if (!button) return;
    button.addEventListener('click', function () {
      if (window.Cast) window.Cast.open();
    });
  }

  function wireWorldEntry() {
    const button = app.querySelector('[data-world-open]');
    if (!button) return;
    button.addEventListener('click', function () {
      if (window.WorldMap) window.WorldMap.open();
    });
  }

  // 翻译入口与记账同款小圆按钮：打开在线互译面板（中 / 英 / 日），
  // 全局快捷键唤起悬浮卡片的逻辑在 translate.js，快捷键设置在全站设置页「翻译」栏目。
  const TRANSLATE_ICON =
    '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">' +
    '<path d="M4 5.5h8M8 3.5v2M6.3 5.5c.8 3.4 3.1 6.2 6.2 8"/>' +
    '<path d="M10.8 5.5c-.9 3.7-3.5 6.9-7.3 8.7"/>' +
    '<path d="M13.5 20.5l4-9.5 4 9.5M14.9 17.2h5.2"/>' +
    '</svg>';

  function translateEntryMarkup() {
    return '<button type="button" class="expense-entry translate-entry" data-translate-open' +
      ' aria-haspopup="dialog" title="翻译 · 中英 / 中日 / 日英在线互译"' +
      ' aria-label="翻译，中英、中日、日英在线互译">' + TRANSLATE_ICON + '</button>';
  }

  function wireTranslateEntry() {
    const button = app.querySelector('[data-translate-open]');
    if (!button) return;
    button.addEventListener('click', function () {
      if (window.LifeTranslate) window.LifeTranslate.open();
    });
  }

  // 语言学习入口与记账同款小圆按钮：雅思词汇 + N2 词汇/汉字/语法，SM-2 间隔重复。
  const LANG_ICON =
    '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">' +
    '<path d="M12 5.6C10.2 4.3 7.6 3.8 4.5 4.2v14.2c3.1-.4 5.7.1 7.5 1.4 1.8-1.3 4.4-1.8 7.5-1.4V4.2c-3.1-.4-5.7.1-7.5 1.4Z"/>' +
    '<path d="M12 5.6v14.2"/>' +
    '</svg>';

  function langEntryMarkup() {
    return '<button type="button" class="expense-entry lang-entry" data-lang-open' +
      ' aria-haspopup="dialog" title="语言学习 · 雅思词汇 + 日语 N2"' +
      ' aria-label="语言学习，雅思词汇与日语 N2">' + LANG_ICON + '</button>';
  }

  function wireLangEntry() {
    const button = app.querySelector('[data-lang-open]');
    if (!button) return;
    button.addEventListener('click', function () {
      if (window.LangStudy) window.LangStudy.open();
    });
  }

  // 花笺入口与记账同款小圆按钮：打开便签面板（Floral Notepaper 移植，
  // 列表 / 分类 / 即时渲染编辑 / 磁贴 / 回收站）；全局快捷键悬浮卡片在 notepaper.js。
  const NOTEPAPER_ICON =
    '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">' +
    '<circle cx="12" cy="12" r="2.1"/>' +
    '<path d="M12 9.9C10.4 8.4 10.4 5.2 12 3.6C13.6 5.2 13.6 8.4 12 9.9Z"/>' +
    '<path d="M12 9.9C10.4 8.4 10.4 5.2 12 3.6C13.6 5.2 13.6 8.4 12 9.9Z" transform="rotate(72 12 12)"/>' +
    '<path d="M12 9.9C10.4 8.4 10.4 5.2 12 3.6C13.6 5.2 13.6 8.4 12 9.9Z" transform="rotate(144 12 12)"/>' +
    '<path d="M12 9.9C10.4 8.4 10.4 5.2 12 3.6C13.6 5.2 13.6 8.4 12 9.9Z" transform="rotate(216 12 12)"/>' +
    '<path d="M12 9.9C10.4 8.4 10.4 5.2 12 3.6C13.6 5.2 13.6 8.4 12 9.9Z" transform="rotate(288 12 12)"/>' +
    '</svg>';

  function notepaperEntryMarkup() {
    return '<button type="button" class="expense-entry np-entry" data-notepaper-open' +
      ' aria-haspopup="dialog" title="花笺 · 便签与随手记"' +
      ' aria-label="花笺，便签与随手记">' + NOTEPAPER_ICON + '</button>';
  }

  function wireNotepaperEntry() {
    const button = app.querySelector('[data-notepaper-open]');
    if (!button) return;
    button.addEventListener('click', function () {
      if (window.LifeNotepaper) window.LifeNotepaper.open();
    });
  }

  // Fushi 入口与记账同款小圆按钮：沉浸学习（EPUB 点词查词 / 视频字幕精听 /
  // 有声同步翻页 / 一键制卡 SM-2 复习）。模块脚本首次点击才注入，启动零解析。
  const FUSHI_ICON =
    '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">' +
    '<path d="M4 6.5c2.7-1.2 5.3-1.2 8 0s5.3 1.2 8 0"/>' +
    '<path d="M5.5 6.8V19M18.5 6.8V19M4.8 10.5h14.4"/>' +
    '</svg>';

  let fushiLoadTask = null;
  function ensureFushiLoaded() {
    if (window.LifeFushi) return Promise.resolve();
    if (fushiLoadTask) return fushiLoadTask;
    const files = ['assets/fushi-dict.js', 'assets/fushi-reader.js',
      'assets/fushi-video.js', 'assets/fushi-srs.js',
      'assets/fushi-manga.js', 'assets/fushi-music.js', 'assets/fushi.js'];
    fushiLoadTask = files.reduce(function (chain, src) {
      return chain.then(function () {
        return new Promise(function (resolve, reject) {
          const s = document.createElement('script');
          s.src = src;
          s.onload = resolve;
          s.onerror = function () { s.remove(); reject(new Error('Fushi 模块加载失败：' + src)); };
          document.head.appendChild(s);
        });
      });
    }, Promise.resolve()).then(function () {
      window.LifeFushi.init(fushiInitOptions());
    }).catch(function (err) {
      fushiLoadTask = null;
      throw err;
    });
    return fushiLoadTask;
  }

  function fushiDueCount() {
    if (!window.FushiRecord || !state.fushi) return 0;
    return FushiRecord.dueCount(state.fushi.cards, FushiRecord.dayKey(Date.now()));
  }

  function fushiEntryMarkup() {
    const due = fushiDueCount();
    return '<button type="button" class="expense-entry fushi-entry' +
      (due ? ' has-expenses' : '') + '" data-fushi-open aria-haspopup="dialog"' +
      ' title="Fushi · 沉浸学习' + (due ? ' · 待复习 ' + due + ' 张' : '') + '"' +
      ' aria-label="Fushi，沉浸学习' + (due ? '，待复习 ' + due + ' 张' : '') + '">' + FUSHI_ICON + '</button>';
  }

  function wireFushiEntry() {
    const button = app.querySelector('[data-fushi-open]');
    if (!button) return;
    button.addEventListener('click', function () {
      ensureFushiLoaded().then(function () {
        window.LifeFushi.open();
      }).catch(function (err) {
        setNotice(err.message || 'Fushi 模块加载失败', true);
      });
    });
  }

  // path 为索引数组（如 [0, 2]）；返回对应节点或 null。
  function planNodeAt(path) {
    let list = state.plans;
    let node = null;
    for (let i = 0; i < path.length; i += 1) {
      if (!Array.isArray(list) || !list[path[i]]) return null;
      node = list[path[i]];
      list = node.children;
    }
    return node;
  }

  function planParentList(path) {
    if (path.length <= 1) return state.plans;
    const parent = planNodeAt(path.slice(0, -1));
    return parent ? parent.children : null;
  }

  function planRoundMinute(ms) {
    return Math.floor(ms / 60000) * 60000;
  }

  // 主题色日期时间选择器：替代原生 datetime-local 弹层（原生样式无法跟随主题色）。
  // 月历 + 时/分/秒三列，全部用 --accent 主题变量；onPick(null) 表示清除。
  function openPlanDatePicker(initialMs, label, onPick) {
    const base = initialMs !== null ? new Date(initialMs) : new Date();
    const sel = {
      y: base.getFullYear(), m: base.getMonth() + 1, d: base.getDate(),
      h: base.getHours(), mi: base.getMinutes(), s: base.getSeconds()
    };
    let viewY = sel.y;
    let viewM = sel.m;
    const overlay = document.createElement('div');
    overlay.className = 'plan-dtp-overlay';
    function timeCol(unit, count, name) {
      let cells = '';
      for (let n = 0; n < count; n += 1) {
        cells += '<button type="button" class="dtp-cell" data-unit="' + unit +
          '" data-n="' + n + '">' + pad2(n) + '</button>';
      }
      return '<div class="dtp-col-wrap"><span>' + name + '</span>' +
        '<div class="dtp-col" data-col="' + unit + '">' + cells + '</div></div>';
    }
    overlay.innerHTML =
      '<div class="plan-dtp" role="dialog" aria-modal="true" aria-label="' + label + '">' +
      '<div class="dtp-head">' +
      '<button type="button" class="dtp-nav" data-nav="-12" aria-label="上一年">«</button>' +
      '<button type="button" class="dtp-nav" data-nav="-1" aria-label="上个月">‹</button>' +
      '<strong class="dtp-title"></strong>' +
      '<button type="button" class="dtp-nav" data-nav="1" aria-label="下个月">›</button>' +
      '<button type="button" class="dtp-nav" data-nav="12" aria-label="下一年">»</button>' +
      '</div>' +
      '<div class="dtp-week">' +
      WEEKDAYS.map(function (w) { return '<span>' + w + '</span>'; }).join('') + '</div>' +
      '<div class="dtp-days"></div>' +
      '<div class="dtp-time">' + timeCol('h', 24, '时') + timeCol('mi', 60, '分') +
      timeCol('s', 60, '秒') + '</div>' +
      '<div class="dtp-foot">' +
      '<button type="button" class="btn btn-sm" data-dtp="clear">清除</button>' +
      '<button type="button" class="btn btn-sm" data-dtp="now">此刻</button>' +
      '<button type="button" class="btn btn-sm btn-primary" data-dtp="ok">确定</button>' +
      '</div></div>';
    document.body.appendChild(overlay);
    const title = overlay.querySelector('.dtp-title');
    const daysEl = overlay.querySelector('.dtp-days');

    function renderDays() {
      title.textContent = viewY + ' 年 ' + viewM + ' 月';
      const offset = new Date(viewY, viewM - 1, 1).getDay();
      const today = new Date();
      let html = '';
      // 固定 42 格：上/下月补位淡显，点击补位日直接跳到对应月。
      for (let i = 0; i < 42; i += 1) {
        const date = new Date(viewY, viewM - 1, i - offset + 1);
        const y = date.getFullYear();
        const m = date.getMonth() + 1;
        const d = date.getDate();
        const out = m !== viewM || y !== viewY;
        const selected = y === sel.y && m === sel.m && d === sel.d;
        const isToday = y === today.getFullYear() && m === today.getMonth() + 1 &&
          d === today.getDate();
        html += '<button type="button" class="dtp-day' + (out ? ' is-out' : '') +
          (selected ? ' is-selected' : '') + (isToday ? ' is-today' : '') +
          '" data-y="' + y + '" data-m="' + m + '" data-d="' + d + '">' + d + '</button>';
      }
      daysEl.innerHTML = html;
    }
    function syncTimeCols(scroll) {
      ['h', 'mi', 's'].forEach(function (unit) {
        const colEl = overlay.querySelector('[data-col="' + unit + '"]');
        Array.prototype.forEach.call(colEl.children, function (cell) {
          cell.classList.toggle('is-selected', Number(cell.dataset.n) === sel[unit]);
        });
        if (scroll) {
          const active = colEl.querySelector('.is-selected');
          if (active) {
            colEl.scrollTop = active.offsetTop - colEl.clientHeight / 2 + active.clientHeight / 2;
          }
        }
      });
    }
    renderDays();
    syncTimeCols(true);

    function close() {
      overlay.remove();
      document.removeEventListener('keydown', onKey);
    }
    overlay.__dtpClose = close;
    function onKey(event) {
      if (event.key === 'Escape') close();
    }
    document.addEventListener('keydown', onKey);
    overlay.addEventListener('click', function (event) {
      if (event.target === overlay) { close(); return; }
      const nav = event.target.closest('.dtp-nav');
      if (nav) {
        const next = new Date(viewY, viewM - 1 + Number(nav.dataset.nav), 1);
        if (next.getFullYear() >= 1900 && next.getFullYear() <= 2200) {
          viewY = next.getFullYear();
          viewM = next.getMonth() + 1;
          renderDays();
        }
        return;
      }
      const day = event.target.closest('.dtp-day');
      if (day) {
        sel.y = Number(day.dataset.y);
        sel.m = Number(day.dataset.m);
        sel.d = Number(day.dataset.d);
        viewY = sel.y;
        viewM = sel.m;
        renderDays();
        return;
      }
      const cell = event.target.closest('.dtp-cell');
      if (cell) {
        sel[cell.dataset.unit] = Number(cell.dataset.n);
        syncTimeCols(false);
        return;
      }
      const act = event.target.closest('[data-dtp]');
      if (!act) return;
      if (act.dataset.dtp === 'clear') { close(); onPick(null); return; }
      if (act.dataset.dtp === 'now') {
        const now = new Date();
        sel.y = now.getFullYear(); sel.m = now.getMonth() + 1; sel.d = now.getDate();
        sel.h = now.getHours(); sel.mi = now.getMinutes(); sel.s = now.getSeconds();
        viewY = sel.y; viewM = sel.m;
        renderDays();
        syncTimeCols(true);
        return;
      }
      close();
      onPick(new Date(sel.y, sel.m - 1, sel.d, sel.h, sel.mi, sel.s).getTime());
    });
  }

  function openPlanModal() {
    if (document.querySelector('.expense-modal')) return;
    const overlay = document.createElement('div');
    overlay.className = 'expense-modal plan-modal';
    overlay.__hkClose = close;
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'plan-title');
    overlay.innerHTML =
      '<div class="expense-sheet plan-sheet">' +
      '<div class="expense-head"><div><p class="eyebrow">计划</p>' +
      '<h2 id="plan-title">我的计划</h2></div>' +
      '<div class="plan-head-tools">' +
      '<button type="button" class="btn btn-sm" id="plan-graph-open">图谱</button>' +
      '<button type="button" class="expense-close" aria-label="关闭计划">×</button></div></div>' +
      '<div class="plan-body" id="plan-body"></div>' +
      '<div class="plan-foot" id="plan-foot">' +
      '<button type="button" class="btn btn-primary" id="plan-add">＋ 新建计划</button>' +
      '<p class="plan-hint">计划随日历 MD 文件一起保存与同步，换设备导入即恢复。</p>' +
      '</div></div>';
    document.body.appendChild(overlay);
    document.body.classList.add('modal-open');

    const body = overlay.querySelector('#plan-body');
    const foot = overlay.querySelector('#plan-foot');
    let editField = null;
    let renderSeq = 0;
    let editing = false;
    // 子阶段折叠状态：按节点引用记忆，重渲染 / 删除 / 排序都不丢；默认全部收起。
    const expanded = new Set();

    // 当前编辑草稿：退出编辑（保存 / 返回 / 关闭浮层 / 切换编辑）时自动提交，
    // 与页面其它记录的即时保存语义一致，绝不静默丢弃用户输入。
    let activeDraft = null;

    function commitDraft(force) {
      const draft = activeDraft;
      if (!draft) return;
      activeDraft = null;
      // 先刷编辑器：Vditor input 回调有延迟，最后几个字必须写回 node.text。
      flushVditorEditors();
      const node = draft.node;
      let start = draft.times.start;
      let end = draft.times.end;
      if (start !== null && end !== null && end < start) {
        const swap = start;
        start = end;
        end = swap;
      }
      const progress = Math.min(100, Math.max(0, Math.round(Number(draft.progressEl.value) || 0)));
      const hasText = !!(node.text || '').trim();
      if (draft.isNew) {
        const untouched = !hasText && end === null && progress === 0 && start === draft.initialStart;
        const at = draft.list ? draft.list.indexOf(node) : -1;
        if (untouched && !force) {
          // 点开新建但什么都没写：清掉可能已入列的空节点，不留垃圾计划。
          if (at >= 0) { draft.list.splice(at, 1); markDirty(); }
          return;
        }
        if (draft.list && at < 0) draft.list.push(node);
      }
      if (force || node.start !== start || node.end !== end || node.progress !== progress ||
          draft.isNew) {
        node.start = start;
        node.end = end;
        node.progress = progress;
        markDirty();
      }
    }

    function releaseEdit() {
      commitDraft(false);
      if (editField) {
        releaseVditorEditor(editField.editor);
        editField = null;
      }
      editing = false;
    }

    async function renderList() {
      releaseEdit();
      foot.hidden = false;
      graphBtn.hidden = false;
      const seq = ++renderSeq;
      if (!state.plans.length) {
        body.innerHTML = '<p class="plan-empty">还没有计划。定一个总目标，再拆成几个阶段，' +
          '看着倒计时一步步把它完成。</p>';
        return;
      }
      // 先并行渲染所有节点的 Markdown，再一次性拼装，避免逐节点重排。
      const jobs = [];
      (function walk(list, path) {
        list.forEach(function (node, i) {
          const p = path.concat(i);
          jobs.push({ node: node, key: p.join('.') });
          walk(node.children, p);
        });
      })(state.plans, []);
      const htmls = await Promise.all(jobs.map(function (job) {
        return (job.node.text || '').trim() ? renderMarkdown(job.node.text) : Promise.resolve('');
      }));
      if (seq !== renderSeq || !overlay.isConnected) return;
      const mdMap = {};
      jobs.forEach(function (job, k) { mdMap[job.key] = htmls[k]; });

      function nodeHtml(node, path) {
        const key = path.join('.');
        const info = PlanRecord.countdownInfo(node);
        const done = node.progress >= 100;
        const kids = node.children.length;
        const open = kids > 0 && expanded.has(node);
        const timeText = (node.start !== null ? PlanRecord.formatTime(node.start) : '未设开始') +
          ' → ' + (node.end !== null ? PlanRecord.formatTime(node.end) : '不限截止');
        let html = '<div class="plan-item' + (done ? ' is-done' : '') +
          (open ? ' is-open' : '') + '" data-path="' + key + '">' +
          '<div class="plan-item-head">' +
          (kids
            ? '<button type="button" class="plan-fold-toggle" aria-expanded="' +
              (open ? 'true' : 'false') + '" aria-controls="plan-fold-' + key +
              '" title="展开 / 收起子阶段" aria-label="展开或收起 ' + kids + ' 个子阶段">' +
              '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="m9 6 6 6-6 6"/></svg>' +
              '<span>' + kids + '</span></button>'
            : '') +
          '<span class="plan-countdown is-' + info.kind + '" data-cd="' + key + '">' +
          esc(info.text) + '</span>' +
          '<span class="plan-percent">' + node.progress + '%</span>' +
          '<span class="plan-item-tools">' +
          '<button type="button" class="plan-tool" data-act="toggle" title="' +
          (done ? '标记为未开始' : '标记为已完成') + '" aria-label="' +
          (done ? '标记为未开始' : '标记为已完成') + '">' + (done ? '↺' : '✓') + '</button>' +
          '<button type="button" class="plan-tool" data-act="edit" title="编辑" aria-label="编辑">✎</button>' +
          '<button type="button" class="plan-tool" data-act="child" title="添加子阶段" aria-label="添加子阶段">＋</button>' +
          '<button type="button" class="plan-tool plan-tool-danger" data-act="del" title="删除" aria-label="删除">×</button>' +
          '</span></div>' +
          (mdMap[key]
            ? '<div class="md-body plan-text">' + mdMap[key] + '</div>'
            : '<p class="plan-text-empty">（未填写内容）</p>') +
          '<div class="plan-bar" aria-hidden="true"><span class="plan-bar-fill" style="width:' +
          node.progress + '%"></span></div>' +
          '<p class="plan-time">' + esc(timeText) + '</p>';
        if (kids) {
          html += '<div class="plan-fold" id="plan-fold-' + key + '"><div class="plan-fold-inner">' +
            '<div class="plan-children">' + node.children.map(function (child, i) {
              return nodeHtml(child, path.concat(i));
            }).join('') + '</div></div></div>';
        }
        return html + '</div>';
      }
      body.innerHTML = state.plans.map(function (node, i) {
        return nodeHtml(node, [i]);
      }).join('');
    }

    function openEditor(path, parentPath) {
      releaseEdit();
      renderSeq += 1;
      editing = true;
      foot.hidden = true;
      graphBtn.hidden = true;
      const isNew = !path;
      const node = isNew
        ? { text: '', start: planRoundMinute(Date.now()), end: null, progress: 0, children: [] }
        : planNodeAt(path);
      if (!node) { renderList(); return; }
      const draftList = isNew
        ? (parentPath ? (planNodeAt(parentPath) || {}).children : state.plans)
        : null;
      if (isNew && !draftList) { renderList(); return; }
      const title = isNew ? (parentPath ? '新建子阶段' : '新建计划') : '编辑计划';
      const units = [
        ['second', '秒'], ['minute', '分钟'], ['hour', '小时'], ['day', '天'],
        ['week', '周'], ['month', '个月'], ['year', '年']
      ];
      body.innerHTML =
        '<div class="plan-edit">' +
        '<div class="plan-edit-head"><h3>' + title + '</h3>' +
        '<button type="button" class="btn btn-sm" id="plan-back">返回列表</button></div>' +
        '<div class="md-field"><div class="vditor-host" id="plan-text-md"></div></div>' +
        '<div class="plan-form">' +
        '<div class="plan-field"><span>开始时间</span>' +
        '<button type="button" class="plan-time-btn" id="plan-start" aria-haspopup="dialog"></button></div>' +
        '<div class="plan-field"><span>结束时间</span>' +
        '<button type="button" class="plan-time-btn" id="plan-end" aria-haspopup="dialog"></button></div>' +
        '<div class="plan-quick"><span>快速时长</span>' +
        '<input type="number" id="plan-amount" min="0.001" step="any" value="1" aria-label="时长数量">' +
        '<select id="plan-unit" aria-label="时长单位">' +
        units.map(function (unit) {
          return '<option value="' + unit[0] + '"' + (unit[0] === 'month' ? ' selected' : '') + '>' +
            unit[1] + '</option>';
        }).join('') + '</select>' +
        '<button type="button" class="btn btn-sm" id="plan-apply">从开始时间起算</button></div>' +
        '<div class="plan-progress-row"><span>状态</span>' +
        '<button type="button" class="btn btn-sm" id="plan-set-todo">未开始</button>' +
        '<input type="range" id="plan-progress" min="0" max="100" step="1" value="' + node.progress +
        '" aria-label="完成度滑杆">' +
        '<span class="plan-progress-num"><input type="number" id="plan-progress-num" min="0" max="100" step="1" value="' +
        node.progress + '" aria-label="完成度百分比"><i>%</i></span>' +
        '<button type="button" class="btn btn-sm" id="plan-set-done">已完成</button></div>' +
        '<p class="plan-error alert" id="plan-error" data-variant="danger" role="alert" hidden></p>' +
        '<div class="plan-edit-actions">' +
        '<button type="button" class="btn btn-solid" id="plan-save">保存</button>' +
        '</div></div></div>';

      const startBtn = body.querySelector('#plan-start');
      const endBtn = body.querySelector('#plan-end');
      const times = { start: node.start, end: node.end };
      const range = body.querySelector('#plan-progress');
      const progressNum = body.querySelector('#plan-progress-num');
      const errorEl = body.querySelector('#plan-error');
      activeDraft = {
        node: node,
        isNew: isNew,
        list: draftList,
        times: times,
        progressEl: progressNum,
        initialStart: isNew ? node.start : null
      };

      function renderTimeBtn(btn, ms, emptyText) {
        btn.textContent = ms !== null ? PlanRecord.formatTime(ms) : emptyText;
        btn.classList.toggle('is-empty', ms === null);
      }
      renderTimeBtn(startBtn, times.start, '点击设置开始时间');
      renderTimeBtn(endBtn, times.end, '点击设置结束时间');
      startBtn.addEventListener('click', function () {
        openPlanDatePicker(times.start, '选择开始时间', function (ms) {
          times.start = ms;
          renderTimeBtn(startBtn, ms, '点击设置开始时间');
        });
      });
      endBtn.addEventListener('click', function () {
        openPlanDatePicker(times.end, '选择结束时间', function (ms) {
          times.end = ms;
          renderTimeBtn(endBtn, ms, '点击设置结束时间');
        });
      });

      editField = bindVditorField(body.querySelector('#plan-text-md'), function () {
        return node.text;
      }, function (value) {
        node.text = value;
        // 新建计划首次写入内容即入列表：实时落盘 / 云同步 / 刷新页面都不丢。
        if (isNew && draftList && (value || '').trim() && draftList.indexOf(node) < 0) {
          draftList.push(node);
          markDirty();
        }
      }, 220, '这个阶段要完成什么？支持 Markdown 语法……');

      function showError(text) {
        errorEl.textContent = text;
        errorEl.hidden = !text;
      }
      function clampPercent(value) {
        return Math.min(100, Math.max(0, Math.round(Number(value) || 0)));
      }
      function syncProgress(value) {
        const v = clampPercent(value);
        range.value = String(v);
        range.style.setProperty('--fill', v + '%');
        progressNum.value = String(v);
      }
      range.addEventListener('input', function () {
        // 拖动时只同步数字与填充色，不回写 range，避免拇指跳动。
        progressNum.value = range.value;
        range.style.setProperty('--fill', range.value + '%');
      });
      progressNum.addEventListener('input', function () {
        if (progressNum.value === '') return;
        const v = clampPercent(progressNum.value);
        range.value = String(v);
        range.style.setProperty('--fill', v + '%');
      });
      progressNum.addEventListener('change', function () { syncProgress(progressNum.value); });
      syncProgress(node.progress);
      body.querySelector('#plan-set-todo').addEventListener('click', function () { syncProgress(0); });
      body.querySelector('#plan-set-done').addEventListener('click', function () { syncProgress(100); });
      body.querySelector('#plan-apply').addEventListener('click', function () {
        const amount = Number(body.querySelector('#plan-amount').value);
        const unit = body.querySelector('#plan-unit').value;
        const span = PlanRecord.durationMs(amount, unit);
        if (!span) { showError('时长要大于 0'); return; }
        if (times.start === null) {
          times.start = planRoundMinute(Date.now());
          renderTimeBtn(startBtn, times.start, '点击设置开始时间');
        }
        // 钳到 Date 可表示范围：超大时长会造出 NaN 时间写进 MD，下次解析静默清空。
        const end = times.start + span;
        if (!Number.isFinite(end) || Math.abs(end) > 8.64e15) { showError('时长过大，超出可表示的日期范围'); return; }
        times.end = end;
        renderTimeBtn(endBtn, times.end, '点击设置结束时间');
        showError('');
      });
      body.querySelector('#plan-back').addEventListener('click', function () {
        renderList();
      });
      body.querySelector('#plan-save').addEventListener('click', function () {
        flushVditorEditors();
        const start = times.start;
        const end = times.end;
        if (start !== null && end !== null && end < start) {
          showError('结束时间不能早于开始时间');
          return;
        }
        if (!(node.text || '').trim() && start === null && end === null) {
          showError('写点计划内容，或设置一个时间段');
          return;
        }
        commitDraft(true);
        renderList();
      });
      setTimeout(function () {
        const pre = body.querySelector('.vditor-ir pre.vditor-reset');
        if (pre) pre.focus();
      }, 60);
    }

    body.addEventListener('click', function (event) {
      // 折叠钮：只切类与 aria，不重建 DOM，让 grid 轨道过渡完整播完。
      const fold = event.target.closest('.plan-fold-toggle');
      if (fold) {
        const item = fold.closest('.plan-item');
        const node = item && planNodeAt(item.dataset.path.split('.').map(Number));
        if (!node) return;
        const open = !item.classList.contains('is-open');
        item.classList.toggle('is-open', open);
        fold.setAttribute('aria-expanded', open ? 'true' : 'false');
        if (open) expanded.add(node); else expanded.delete(node);
        return;
      }
      const tool = event.target.closest('.plan-tool');
      if (!tool) return;
      const item = tool.closest('.plan-item');
      if (!item) return;
      const path = item.dataset.path.split('.').map(Number);
      const node = planNodeAt(path);
      if (!node) return;
      const act = tool.dataset.act;
      if (act === 'toggle') {
        node.progress = node.progress >= 100 ? 0 : 100;
        markDirty();
        renderList();
      } else if (act === 'edit') {
        openEditor(path);
      } else if (act === 'child') {
        expanded.add(node); // 新建子阶段后自动展开父级，保存回来立刻可见。
        openEditor(null, path);
      } else if (act === 'del') {
        const message = node.children.length
          ? '删除这条计划及其全部子阶段？此操作不可撤销。'
          : '删除这条计划？此操作不可撤销。';
        if (!window.confirm(message)) return;
        const list = planParentList(path);
        if (list) list.splice(path[path.length - 1], 1);
        markDirty();
        renderList();
      }
    });

    overlay.querySelector('#plan-add').addEventListener('click', function () {
      openEditor(null, null);
    });

    // 计划图谱二级页：按需注入 graph-core.js（通用引擎）+ plan-graph.js（计划适配器），
    // 首次点击才加载，不随启动解析，与 world-map 的数据懒加载同一套语义；
    // 列表层叠在其下，Esc / 返回键逐层退出。
    let graphLoading = false;
    const graphBtn = overlay.querySelector('#plan-graph-open');
    function openPlanGraph() {
      releaseEdit();
      if (window.PlanGraph) {
        window.PlanGraph.open({ plans: state.plans, renderMarkdown: renderMarkdown });
        return;
      }
      if (graphLoading) return;
      graphLoading = true;
      graphBtn.disabled = true;
      const finish = function (ok) {
        graphLoading = false;
        graphBtn.disabled = false;
        if (ok && overlay.isConnected && window.PlanGraph) {
          window.PlanGraph.open({ plans: state.plans, renderMarkdown: renderMarkdown });
        }
      };
      const loadNext = function (srcs, i) {
        if (i >= srcs.length) { finish(true); return; }
        const s = document.createElement('script');
        s.src = srcs[i];
        s.onload = function () { loadNext(srcs, i + 1); };
        s.onerror = function () { s.remove(); finish(false); };
        document.head.appendChild(s);
      };
      loadNext(['assets/graph-core.js', 'assets/plan-graph.js'], 0);
    }
    graphBtn.addEventListener('click', openPlanGraph);

    // 秒级倒计时：只改文本与状态类，不重建 DOM，编辑视图时跳过。
    const tick = setInterval(function () {
      if (editing || !overlay.isConnected) return;
      Array.prototype.forEach.call(body.querySelectorAll('[data-cd]'), function (el) {
        const node = planNodeAt(el.dataset.cd.split('.').map(Number));
        if (!node) return;
        const info = PlanRecord.countdownInfo(node);
        el.textContent = info.text;
        el.className = 'plan-countdown is-' + info.kind;
      });
    }, 1000);

    function close() {
      if (!overlay.isConnected) return;
      const dtp = document.querySelector('.plan-dtp-overlay');
      if (dtp) dtp.remove();
      const graphModal = document.querySelector('.graph-modal');
      if (graphModal && graphModal.__graphClose) graphModal.__graphClose();
      else if (graphModal) graphModal.remove();
      releaseEdit();
      clearInterval(tick);
      overlay.remove();
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('hashchange', close);
      if (!document.querySelector('.expense-modal')) {
        document.body.classList.remove('modal-open');
      }
      refreshPlanEntry();
    }
    function onKey(event) {
      if (event.key !== 'Escape') return;
      if (document.querySelector('.img-lightbox')) return;
      if (document.querySelector('.plan-dtp-overlay')) return;
      if (document.querySelector('.graph-modal')) return;
      // 编辑视图先返回列表（草稿自动提交），与返回手势同层级。
      const backBtn = overlay.querySelector('#plan-back');
      if (backBtn) { backBtn.click(); return; }
      close();
    }
    // × 与 Esc 同层级：编辑视图先返回列表（草稿自动提交），列表才关模块。
    overlay.querySelector('.expense-close').addEventListener('click', function () {
      const backBtn = overlay.querySelector('#plan-back');
      if (backBtn) { backBtn.click(); return; }
      close();
    });
    overlay.addEventListener('click', function (event) {
      if (event.target === overlay) close();
    });
    document.addEventListener('keydown', onKey);
    window.addEventListener('hashchange', close);
    renderList();
  }

  /* ---------------- 找电影 ---------------- */

  // 打开日页面时顺手把「找电影」的首屏拉进内存：用户点胶片按钮时列表已经就绪。
  // 整个会话只做一次，用空闲时段发起，不抢首屏渲染。
  // 首屏在整个片库里随机取页：先探明片源真实页数（TMDB 500 页、Cinemeta 200 页，
  // 都是接口硬上限），再在其中均匀随机。深页里那些热度不高但值得一看的冷门片
  // 同样有机会出现在首屏；嫌冷门可以用顶部的评分筛选收窄。
  // 页号记进 localStorage：刷新、关掉弹层再进来都不会又落回同一页。
  const MOVIE_START_KEY = 'life.movie.startPage';
  // 已经展示过的影片跨会话记一份：用户关掉弹层、刷新页面、甚至明天再进来，
  // 首屏与「换一批」都不会再推荐同一批片。按片名+年份记录，两个片源共享。
  const MOVIE_SEEN_KEY = 'life.movie.seen';
  const MOVIE_SEEN_LIMIT = 4000;
  let seenFilms = null;
  let seenSaveTimer = 0;
  let movieWarmPage = 0;

  function loadSeenFilms() {
    if (seenFilms) return seenFilms;
    seenFilms = new Set();
    try {
      const raw = JSON.parse(localStorage.getItem(MOVIE_SEEN_KEY) || '[]');
      if (Array.isArray(raw)) {
        raw.forEach(function (key) {
          if (typeof key === 'string' && key) seenFilms.add(key);
        });
      }
    } catch (error) {
      /* 隐私模式或脏数据：从空集合开始，不影响使用 */
    }
    return seenFilms;
  }

  function saveSeenFilms() {
    if (!seenFilms) return;
    clearTimeout(seenSaveTimer);
    seenSaveTimer = setTimeout(function () {
      try {
        let list = Array.from(seenFilms);
        if (list.length > MOVIE_SEEN_LIMIT) list = list.slice(list.length - MOVIE_SEEN_LIMIT);
        localStorage.setItem(MOVIE_SEEN_KEY, JSON.stringify(list));
      } catch (error) {
        /* 存储满或隐私模式：本次会话内仍然有效 */
      }
    }, 120);
  }

  function filmSeen(item) {
    return !!item && loadSeenFilms().has(filmKeyOf(item));
  }

  // 卡片一进网格就记下，不等关闭弹层：中途退出也不会让下一批重复。
  function rememberFilm(item) {
    const key = filmKeyOf(item);
    if (!key) return false;
    const set = loadSeenFilms();
    if (set.has(key)) return false;
    set.add(key);
    saveSeenFilms();
    return true;
  }

  function lastStartPage() {
    try { return Number(localStorage.getItem(MOVIE_START_KEY)) || 0; } catch (error) { return 0; }
  }

  // 第 1 页是每次都会返回同一批热门片的热门池，首屏永远不取它：
  // 只有片库真的只有一页时才不得不退回第 1 页。
  function randomStartPage(max) {
    const span = Math.max(1, Number(max) || MovieSource.maxPage());
    const from = span >= 2 ? 2 : 1;
    let page = from + Math.floor(Math.random() * (span - from + 1));
    // 撞上一次的首屏页就顺延一页，保证「每次进来都不一样」。
    if (page === lastStartPage()) page = page >= span ? from : page + 1;
    try { localStorage.setItem(MOVIE_START_KEY, String(page)); } catch (error) { /* 隐私模式 */ }
    return page;
  }

  // 预热过的那一页就是弹层首屏要显示的页；还没预热就临场随机（按当前片源上限）。
  // 预热页同样不接受第 1 页，避免首屏又落回热门池。
  function takeStartPage() {
    if (movieWarmPage > 1) {
      const page = movieWarmPage;
      movieWarmPage = 0;
      return page;
    }
    movieWarmPage = 0;
    return randomStartPage(0);
  }

  let movieWarmed = false;
  function warmMovieLibrary() {
    if (movieWarmed) return;
    movieWarmed = true;
    const start = function () {
      MovieSource.startPage().then(function (probe) {
        if (!probe || !probe.ok) {
          movieWarmed = false;
          movieWarmPage = 0;
          return;
        }
        movieWarmPage = randomStartPage(probe.totalPages);
        MovieSource.warm(movieWarmPage).then(function (ok) {
          if (!ok) {
            movieWarmed = false;
            movieWarmPage = 0;
          }
        });
      });
    };
    if ('requestIdleCallback' in window) requestIdleCallback(start, { timeout: 2500 });
    else setTimeout(start, 800);
  }

  /* ---------------- 月 / 年页面的电影入口 ---------------- */

  // 「看过」记录在 MD 里带 added（标记看过的那天）。月页 / 年页按这一天数出
  // 本月 / 本年看过的片，作为打开「找电影」时默认显示的清单。
  function watchedArchive(year, month) {
    const prefix = month ? year + '-' + pad2(month) : year + '-';
    return uniqueFilms(collectionList('watched')).filter(function (item) {
      return typeof item.added === 'string' && item.added.indexOf(prefix) === 0;
    }).sort(function (a, b) {
      return String(b.added || '').localeCompare(String(a.added || '')) ||
        (b.rating || 0) - (a.rating || 0);
    });
  }

  // 月 / 年与日页面共用同一个「找电影」弹层：同一套 TMDB / Cinemeta 片源、
  // 同一套想看 / 看过标记和影片详情；入口只多带一个归档范围。
  function watchedEntryMarkup(scope, year, month) {
    const count = watchedArchive(year, month).length;
    const label = scope === 'month' ? '本月看过的电影' : '本年看过的电影';
    return '<button type="button" class="expense-entry film-entry' +
      (count ? ' has-movies' : '') + '" data-movies-open data-movie-scope="' + scope +
      '" aria-haspopup="dialog" title="' + label + ' · ' + count + ' 部 · 查看' +
      '" aria-label="' + label + '，' + count + ' 部，查看">' + FILM_ICON + '</button>';
  }

  function wireMovieEntry(year, month, day) {
    const button = app.querySelector('[data-movies-open]');
    if (!button) return;
    button.addEventListener('click', function () {
      openMovieModal(year, month, day, button.dataset.movieScope || '');
    });
    warmMovieLibrary();
  }

  // 月 / 年入口：只列出该期间标记过「看过」的影片，点海报看与日页面相同的详情。
  // 这一页只回答「这段时间看了什么」，所以没有搜索、筛选、片源切换和收藏切换。
  function openMovieArchive(year, month, scope) {
    if (document.querySelector('.expense-modal')) return;
    if (dedupeLibrary()) markDirty();
    const title = scope === 'month' ? '本月看过的电影' : '本年看过的电影';
    const empty = scope === 'month'
      ? '这个月还没有标记看过的电影。' : '这一年还没有标记看过的电影。';
    const known = {};

    const overlay = document.createElement('div');
    overlay.className = 'expense-modal movie-modal movie-archive';
    overlay.__hkClose = function () {
      const page = detail.querySelector('.film-note-page');
      if (page && !page.hidden) {
        closeFilmNoteIfOpen(detail);
        if (!page.hidden) return; // 用户取消放弃未保存笔记：留在原地
      }
      close();
    };
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'movie-title');
    overlay.innerHTML =
      '<div class="expense-sheet movie-sheet">' +
      '<div class="movie-head"><div class="movie-head-title">' +
      '<h2 id="movie-title">' + title +
      '<span class="movie-count" data-movie-count>0 部</span></h2>' +
      '</div><div class="movie-head-actions">' +
      '<button type="button" class="expense-close movie-close" aria-label="关闭">×</button>' +
      '</div></div>' +
      '<div class="movie-scroll" id="movie-scroll">' +
      '<div class="movie-grid" id="movie-archive-grid"></div></div>' +
      DETAIL_SHELL +
      '</div>';
    document.body.appendChild(overlay);
    document.body.classList.add('modal-open');

    const grid = overlay.querySelector('#movie-archive-grid');
    const closeButton = overlay.querySelector('.movie-close');
    const detail = overlay.querySelector('#movie-detail');
    const detailBody = overlay.querySelector('#movie-detail-body');
    const ui = {
      overlay: overlay,
      detail: detail,
      detailBody: detailBody,
      remember: function (movie) { known[movie.id] = movie; }
    };

    function archiveCard(item) {
      const cover = item && item.cover && !LEGACY_POSTER.test(item.cover)
        ? MovieSource.poster(item.cover) : '';
      const name = item.title || '';
      const open = ' data-open="' + esc(item.id) + '" data-title="' + esc(name) + '"';
      return '<article class="movie-card">' +
        '<button type="button" class="movie-poster' + (cover ? '' : ' is-plain') + '"' + open +
        ' aria-label="查看《' + esc(name) + '》的详情">' +
        (cover
          ? '<img class="movie-poster-img" src="' + esc(cover) + '" alt="" loading="lazy" decoding="async">'
          : '') +
        '<span class="movie-poster-fallback">' + esc(name.slice(0, 4)) + '</span>' +
        '</button>' +
        '<div class="movie-body"><h3 class="movie-name">' +
        '<button type="button" class="movie-name-btn"' + open + '>' + esc(name) + '</button>' +
        '</h3></div></article>';
    }

    function render() {
      const list = watchedArchive(year, month);
      grid.innerHTML = list.length
        ? list.map(archiveCard).join('')
        : '<p class="movie-empty">' + empty + '</p>';
      // 标题右侧的片数统计跟着清单一起更新。
      const count = overlay.querySelector('[data-movie-count]');
      if (count) count.textContent = list.length + ' 部';
    }

    function closeDetailView() {
      detail.hidden = true;
      detailBody.innerHTML = '';
    }

    function close() {
      if (!overlay.isConnected) return;
      overlay.remove();
      document.body.classList.remove('modal-open');
      document.removeEventListener('keydown', onKey);
      if (movieLibraryRefresh === render) movieLibraryRefresh = null;
      refreshMovieEntry();
      const entry = app.querySelector('[data-movies-open]');
      if (entry) entry.focus();
    }

    function onKey(event) {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      if (closeFilmNoteIfOpen(detail)) return;
      if (!detail.hidden) closeDetailView();
      else close();
    }

    // 详情里的「想看 / 看过」与日页面一样可切换；切换后清单和月 / 年入口计数立刻跟着变。
    function syncMarks(movie) {
      Array.prototype.forEach.call(detailBody.querySelectorAll('[data-mark]'), function (button) {
        const on = isIn(button.dataset.mark, movie);
        button.classList.toggle('is-on', on);
        button.setAttribute('aria-pressed', String(on));
        button.textContent = (on ? '✓' : '＋') + ' ' +
          (button.dataset.mark === 'wish' ? '想看' : '看过');
      });
    }

    overlay.addEventListener('click', function (event) {
      if (event.target === overlay) {
        close();
        return;
      }
      if (event.target.closest('.movie-close')) {
        if (closeFilmNoteIfOpen(detail)) return;
        if (!detail.hidden) closeDetailView();
        else close();
        return;
      }
      if (event.target.closest('[data-detail-close]')) {
        closeDetailView();
        return;
      }
      const note = event.target.closest('[data-note-open]');
      if (note) {
        const id = note.dataset.noteOpen;
        const movie = known[id] || findInCollection('watched', id) ||
          findInCollection('wish', id) || { id: id, title: note.dataset.title || '' };
        openFilmNotePage(ui, movie);
        return;
      }
      const mark = event.target.closest('[data-mark]');
      if (mark) {
        const id = mark.dataset.id;
        const movie = known[id] || findInCollection('watched', id) ||
          findInCollection('wish', id) || {
            id: id,
            title: mark.dataset.title || '',
            originalTitle: mark.dataset.original || '',
            year: mark.dataset.year || ''
          };
        if (!movie) return;
        toggleCollection(mark.dataset.mark, movie);
        dedupeLibrary();
        markDirty();
        syncMarks(movie);
        render();
        refreshMovieEntry();
        return;
      }
      const open = event.target.closest('[data-open]');
      if (open) openDetailFiche(ui, open.dataset.open, open.dataset.title);
    });

    // 海报外链失效时不要留一片空白：隐藏破图，露出文字底图。
    overlay.addEventListener('error', function (event) {
      const img = event.target;
      if (!img || img.tagName !== 'IMG') return;
      img.classList.add('is-broken');
      const poster = img.closest('.movie-poster');
      if (poster) poster.classList.add('is-plain');
    }, true);

    document.addEventListener('keydown', onKey);
    // 标记变化后清单即时刷新（导入、去重补齐身份等异步路径也会走到这里）。
    movieLibraryRefresh = render;
    render();
    closeButton.focus();
  }

  function openMovieModal(year, month, day, scope) {
    if (document.querySelector('.expense-modal')) return;
    // 月 / 年入口只看该期间标记过的「看过」：不需要搜索、筛选、片源切换，单独一个极简归档页。
    if (scope === 'month' || scope === 'year') {
      openMovieArchive(year, month, scope);
      return;
    }
    // 每次打开都先合并两个片源留下的重复收藏，保证清单里一部片只有一条。
    if (dedupeLibrary()) markDirty();
    const filters = {
      genre: '全部', region: '全部', decade: '全部', rating: '全部',
      sort: 'popularity.desc', query: ''
    };
    const feed = {
      online: null,
      items: [],
      known: {},
      shown: {},
      page: 1,
      totalPages: 0,
      hasMore: true,
      loading: false,
      token: 0,
      error: '',
      unavailable: '',
      note: ''
    };

    // 想看 / 看过都算「已收藏」，推荐流不再推它们，但搜索和收藏列表不受影响。
    // 判定按「同一部片」而不是条目 id：TMDB 与 Cinemeta 对同一部片给的是两套 id，
    // 只比 id 会让在 TMDB 收藏过的片又从 Cinemeta 推荐出来。
    function isSaved(movie) {
      if (!movie) return false;
      return collectionList('wish').concat(collectionList('watched'))
        .some(function (entry) { return sameFilm(entry, movie); });
    }

    // 旧版豆瓣片源存下来的海报（doubanio）现在会被对方站点按外链 403，
    // 豆瓣 id 新的两套片源也都用不了，需要按片名回查一次替换掉。
    const LEGACY_POSTER = /(^|\/\/)[^/]*douban(?:io)?\.com\//i;
    const repairTried = {};
    let repairing = false;

    function legacyPoster(item) {
      if (!item) return true;
      return !item.cover || LEGACY_POSTER.test(item.cover);
    }

    function repairKeyOf(item) {
      return [item.title, item.year, item.cover].join('|');
    }

    function chipRow(attr, values, active) {
      return values.map(function (value) {
        const on = value === active;
        return '<button type="button" class="filter-chip' + (on ? ' is-active' : '') +
          '" data-' + attr + '="' + esc(value) + '" aria-pressed="' + on + '">' + esc(value) + '</button>';
      }).join('');
    }

    function posterOf(movie) {
      if (!movie) return '';
      if (movie.poster) return movie.poster;
      return movie.cover ? MovieSource.poster(movie.cover) : '';
    }

    function requestPage() {
      if (feed.online !== true) {
        // 连不上片源时不要抛错，交给状态区显示引导与重新检测按钮。
        return Promise.resolve({ items: [], hasMore: false, offline: true });
      }
      const keyword = filters.query.trim();
      // 最后一道防线：首页推荐（无关键词）不管从哪条路径进来，都不能请求第 1 页。
      // 搜索是唯一允许从第 1 页开始的场景。
      if (!keyword && feed.page <= 1) {
        feed.page = pickFreshPage(feed.totalPages, true);
      }
      const decade = MOVIE_DECADES.filter(function (item) { return item.label === filters.decade; })[0] || {};
      const payload = {
        q: keyword,
        genre: filters.genre === '全部' ? '' : filters.genre,
        country: filters.region === '全部' ? '' : filters.region,
        from: decade.from,
        to: decade.to,
        minRating: RATING_MIN[filters.rating] || 0,
        sort: filters.sort,
        page: feed.page
      };
      return keyword ? MovieSource.search(payload) : MovieSource.discover(payload);
    }

    // 列表接口没有地区、原名和 IMDb id，收藏后用条目页补齐：
    // 清单筛选要地区，跨片源认同一部片要原名 / IMDb id。
    const enriching = {};
    function needsEnrich(item) {
      if (!item) return false;
      return !item.year || !item.rating || !(item.genres || []).length || !(item.regions || []).length;
    }

    function needsIdentity(item) {
      if (!item) return true;
      if (!item.originalTitle || !item.imdbId) return true;
      // 两个片源的状态要同步，收藏就得同时握着 TMDB 数字 id 与 IMDb id。
      // 没 Key 时无法反查 TMDB id，先不反复重试。
      return !!MovieSource.hasKey() && !item.tmdbId;
    }

    function enrichLibraryItem(id) {
      if (feed.online !== true || !id || enriching[id]) return;
      // 没有 Key 时 TMDB 数字条目读不了，等填了 Key 再补。
      if (!MovieSource.hasKey() && /^\d{1,9}$/.test(id)) return;
      const item = findInCollection('wish', id) || findInCollection('watched', id);
      if (!needsEnrich(item) && !needsIdentity(item)) return;
      enriching[id] = true;
      MovieSource.detail(id).then(function (data) {
        enriching[id] = false;
        if (!data || data.unavailable) return;
        const target = findInCollection('wish', id) || findInCollection('watched', id);
        if (!target) return;
        let changed = false;
        if (!target.year && data.year) { target.year = data.year; changed = true; }
        if (!target.rating && data.rating) { target.rating = data.rating; changed = true; }
        if (!target.title && data.title) { target.title = data.title; changed = true; }
        if (!target.originalTitle && data.originalTitle) {
          target.originalTitle = data.originalTitle;
          changed = true;
        }
        if (!target.imdbId && /^tt\d{3,}$/.test(data.imdbId || '')) {
          target.imdbId = data.imdbId;
          changed = true;
        }
        // Cinemeta 条目页同时给出 TMDB 数字 id，直接补齐就能和中文条目认成同一部。
        if (!target.tmdbId && /^\d{1,9}$/.test(String(data.tmdbId || ''))) {
          target.tmdbId = String(data.tmdbId);
          changed = true;
        }
        if (!(target.genres || []).length && data.genres && data.genres.length) {
          target.genres = normalizeTagList(data.genres, 4);
          changed = true;
        }
        if (!(target.regions || []).length && data.region) {
          target.regions = normalizeTagList(data.region, 3);
          changed = true;
        }
        const imdb = target.imdbId || (/^tt\d{3,}$/.test(data.imdbId || '') ? data.imdbId : '');
        if (!target.tmdbId && imdb && MovieSource.hasKey()) {
          // IMDb id → TMDB 数字 id：补齐后不管当前在哪个片源，这部片的状态都能对上。
          MovieSource.findByImdb(imdb).then(function (hit) {
            if (!hit || !hit.id) return;
            const current = findInCollection('wish', id) || findInCollection('watched', id);
            if (!current || current.tmdbId) return;
            current.tmdbId = String(hit.id);
            if (!current.originalTitle && hit.originalTitle) current.originalTitle = hit.originalTitle;
            if (dedupeLibrary()) renderLibraryButtons();
            markDirty();
            if (libraryKind) renderLibraryView();
            refreshEntry();
          }).catch(function () { /* 下次再补 */ });
        }
        if (!changed) return;
        if (dedupeLibrary()) renderLibraryButtons();
        markDirty();
        refreshEntry();
        if (libraryKind) renderLibraryView();
      }).catch(function () { enriching[id] = false; });
    }

    // 清单页需要元数据才能筛选：打开清单时对缺字段的条目补一次（网络失败时静默跳过）。
    function enrichLibraryList() {
      if (!libraryKind) return;
      collectionList(libraryKind).slice(0, 8).forEach(function (entry) {
        if (needsEnrich(entry) || needsIdentity(entry)) enrichLibraryItem(entry.id);
      });
    }

    // 旧版收藏没存原名 / IMDb id，换片源后认不出是同一部片。
    // 打开找电影时按批补一次，补齐后随 MD 保存，之后的推荐排除和去重都准确。
    const identityTried = {};
    function upgradeLibraryIdentity(size) {
      if (feed.online !== true) return;
      collectionList('wish').concat(collectionList('watched'))
        .filter(function (entry) {
          return needsIdentity(entry) && entry.id && !identityTried[entry.id];
        })
        .slice(0, size || 4)
        .forEach(function (entry) {
          identityTried[entry.id] = true;
          enrichLibraryItem(entry.id);
        });
    }

    // TMDB 中文条目通常没存 IMDb id，只有中文名 + 英文原名。
    // 用英文原名去 Cinemeta 查一次，补上 IMDb id 后就能与英文片库里的
    // 同一条目合并，避免「杀死比尔」和「Kill Bill」各收藏一份。
    const imdbBackfill = {};
    function completeMissingImdb(size) {
      if (feed.online !== true) return;
      collectionList('wish').concat(collectionList('watched'))
        .filter(function (entry) {
          return entry && entry.imdbId === '' && entry.id && !imdbBackfill[entry.id];
        })
        .slice(0, size || 4)
        .forEach(function (entry) {
          const name = entry.originalTitle || entry.title;
          if (!name) return;
          imdbBackfill[entry.id] = true;
          MovieSource.cinemetaLookup(name, entry.year).then(function (match) {
            if (!match || !/^tt\d{3,}$/.test(String(match.id || ''))) return;
            const target = findInCollection('wish', entry.id) ||
              findInCollection('watched', entry.id);
            if (!target || target.imdbId) return;
            target.imdbId = String(match.id);
            if (!target.originalTitle && match.originalTitle) {
              target.originalTitle = match.originalTitle;
            }
            if (!target.year && match.year) target.year = match.year;
            dedupeLibrary();
            markDirty();
            renderLibraryButtons();
            if (libraryKind) renderLibraryView();
            refreshEntry();
          }).catch(function () { /* 下次打开再试 */ });
        });
    }

    // 收藏里一条是 TMDB 中文条目、一条是 Cinemeta 英文条目时，两条只差
    // 「TMDB id ↔ IMDb id」的映射。Cinemeta 条目页两个 id 都有，用它把缺的一边补上，
    // 补完立刻合并——不需要 TMDB Key，也不会再出现「杀死比尔」和「Kill Bill」各算一部。
    // ID 桥接与入口计数刷新在外层：导入 MD 时也能用到。

    // 用片名 + 年份把旧收藏里的豆瓣条目换成当前片源可用的条目，
    // 保留用户自己写的片名与收藏日期。
    function applyRepair(entry, match) {
      const before = entry.id + '|' + entry.cover;
      if (match.id) entry.id = match.id;
      entry.cover = match.cover;
      if (match.year) entry.year = match.year;
      if (match.rating) entry.rating = match.rating;
      if (match.genres && match.genres.length) {
        entry.genres = normalizeTagList(match.genres, 4);
      }
      return before !== entry.id + '|' + entry.cover;
    }

    function repairLibrary(size) {
      if (repairing || feed.online !== true) return;
      const batch = [];
      collectionList('wish').concat(collectionList('watched')).forEach(function (entry) {
        if (batch.length >= (size || 4)) return;
        if (!legacyPoster(entry)) return;
        const key = repairKeyOf(entry);
        if (repairTried[key]) return;
        const marked = batch.some(function (item) { return repairKeyOf(item) === key; });
        if (marked) return;
        batch.push(entry);
      });
      if (!batch.length) return;
      repairing = true;
      let changed = false;
      const tasks = batch.map(function (entry) {
        repairTried[repairKeyOf(entry)] = true;
        return MovieSource.lookup(entry.title, entry.year).then(function (match) {
          if (!match || !match.id || !match.cover) return;
          if (applyRepair(entry, match)) changed = true;
        }).catch(function () {
          /* 单片失败不影响其它条目，下次打开清单再试 */
        });
      });
      Promise.all(tasks).then(function () {
        repairing = false;
        if (!overlay.isConnected) return;
        if (changed) {
          markDirty();
          renderLibraryButtons();
          if (libraryKind) renderLibraryView();
          refreshEntry();
        }
        // 还有没回查过的旧条目就接着来一批，避免一次几十个请求把接口压满。
        const rest = collectionList('wish').concat(collectionList('watched')).some(function (entry) {
          return legacyPoster(entry) && !repairTried[repairKeyOf(entry)];
        });
        if (rest && changed) setTimeout(function () { repairLibrary(size); }, 300);
      });
    }

    // 海报真实地址 403/404 时把卡片换成文字底图，并按片名重新回查一次。
    function posterFailed(id) {
      const entry = findInCollection('wish', id) || findInCollection('watched', id);
      if (!entry || !entry.cover) return;
      entry.cover = '';
      markDirty();
      repairLibrary(2);
    }

    // TMDB 的 w342 海报可以换成更贴卡片宽度的尺寸；手机两列时 w185 足够，
    // 省一半流量也更快出图。其它片源（Cinemeta 等）保持原地址。
    function posterSrcset(src) {
      const hit = /^(https:\/\/image\.tmdb\.org\/t\/p\/)w\d{3}(\/.+)$/.exec(src);
      if (!hit) return '';
      return hit[1] + 'w185' + hit[2] + ' 185w, ' + hit[1] + 'w342' + hit[2] + ' 342w, ' +
        hit[1] + 'w500' + hit[2] + ' 500w';
    }

    function cardMarkup(movie, priority) {
      const id = movie.id;
      const posterSrc = posterOf(movie);
      const srcset = posterSrcset(posterSrc);
      const line = [movie.year, (movie.genres || []).slice(0, 2).join(' / ')]
        .filter(Boolean).join(' · ');
      return '<article class="movie-card">' +
        '<button type="button" class="movie-poster' + (posterSrc ? '' : ' is-plain') +
        '" data-open="' + esc(id) + '" data-title="' + esc(movie.title) + '" aria-label="查看《' + esc(movie.title) + '》的详情">' +
        (posterSrc
          ? '<img class="movie-poster-img" src="' + esc(posterSrc) + '"' +
            (srcset ? ' srcset="' + esc(srcset) + '" sizes="(max-width: 480px) 44vw, (max-width: 860px) 30vw, 200px"' : '') +
            ' width="300" height="415" alt="" loading="' + (priority ? 'eager' : 'lazy') + '"' +
            (priority ? ' fetchpriority="high"' : '') +
            ' decoding="async">'
          : '') +
        '<span class="movie-poster-fallback">' + esc(movie.title.slice(0, 4)) + '</span>' +
        (movie.rating ? '<span class="movie-score">' + movie.rating.toFixed(1) + '</span>' : '') +
        '</button>' +
        '<div class="movie-body"><h3 class="movie-name">' +
        '<button type="button" class="movie-name-btn" data-open="' + esc(id) + '" data-title="' + esc(movie.title) + '">' +
        esc(movie.title) + '</button></h3>' +
        (line ? '<p class="movie-meta">' + esc(line) + '</p>' : '') +
        '<div class="movie-marks">' + markButton('wish', movie, '想看') +
        markButton('watched', movie, '看过') + '</div></div></article>';
    }

    function openDetail(id, title) {
      openDetailFiche(detailUi, id, title);
    }

    function closeDetail() {
      detail.hidden = true;
      detailBody.innerHTML = '';
    }

    const overlay = document.createElement('div');
    overlay.className = 'expense-modal movie-modal';
    overlay.__hkClose = function () {
      const page = detail.querySelector('.film-note-page');
      if (page && !page.hidden) {
        closeFilmNoteIfOpen(detail);
        if (!page.hidden) return; // 用户取消放弃未保存笔记：留在原地
      }
      close();
    };
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'movie-title');
    overlay.innerHTML =
      '<div class="expense-sheet movie-sheet">' +
      '<div class="movie-head"><div class="movie-head-title">' +
      '<p class="eyebrow">找电影</p>' +
      '<h2 id="movie-title">今天想看点什么？</h2>' +
      '<p class="sub">' + year + ' 年 ' + month + ' 月 ' + day + ' 日 · ' +
      '<span id="movie-source-note">正在连接片库…</span></p>' +
      '</div><div class="movie-head-actions">' +
      '<button type="button" class="collection-entry" data-lib="wish" aria-pressed="false" ' +
      'aria-label="想看的电影"><span class="collection-text">想看的电影</span>' +
      '<span class="collection-short">想看</span> <b data-lib-count="wish">0</b></button>' +
      '<button type="button" class="collection-entry" data-lib="watched" aria-pressed="false" ' +
      'aria-label="看过的电影"><span class="collection-text">看过的电影</span>' +
      '<span class="collection-short">看过</span> <b data-lib-count="watched">0</b></button>' +
      '<button type="button" class="expense-close movie-close" aria-label="关闭找电影">×</button>' +
      '</div></div>' +
      '<div class="movie-scroll" id="movie-scroll">' +
      '<div class="movie-controls">' +
      '<div class="movie-toolbar">' +
      '<label class="movie-search"><svg viewBox="0 0 24 24" aria-hidden="true">' +
      '<circle cx="11" cy="11" r="6.4"/><path d="m16 16 4 4"/></svg>' +
      '<input id="movie-search" type="search" placeholder="搜索片名、导演、演员、类型" autocomplete="off" enterkeyhint="search" aria-label="搜索电影">' +
      '</label>' +
      '<label class="movie-sort"><span>排序</span><select id="movie-sort" aria-label="排序方式">' +
      MOVIE_SORTS.map(function (item) {
        return '<option value="' + esc(item.value) + '">' + esc(item.label) + '</option>';
      }).join('') +
      '</select></label>' +
      '<button type="button" class="movie-shuffle" id="movie-shuffle" title="换一批电影">' +
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2.3 5.6"/>' +
      '<path d="M20 5v6h-6"/></svg>换一批</button></div>' +
      '<div class="movie-filters">' +
      '<div class="filter-row"><span class="filter-label">类型</span><div class="filter-chips">' +
      chipRow('genre', MOVIE_GENRES, '全部') + '</div></div>' +
      '<div class="filter-row"><span class="filter-label">地区</span><div class="filter-chips">' +
      chipRow('region', MOVIE_REGIONS, '全部') + '</div></div>' +
      '<div class="filter-row"><span class="filter-label">年代</span><div class="filter-chips">' +
      chipRow('decade', MOVIE_DECADES.map(function (item) { return item.label; }), '全部') +
      '</div></div>' +
      '<div class="filter-row"><span class="filter-label">评分</span><div class="filter-chips">' +
      chipRow('rating', MOVIE_RATINGS, '全部') + '</div></div></div></div>' +
      '<p class="movie-count" id="movie-count" role="status" aria-live="polite"></p>' +
      '<div class="movie-find" id="movie-find">' +
      '<div class="movie-grid" id="movie-grid"></div>' +
      '<div class="movie-foot"><button type="button" class="movie-more" id="movie-more" hidden>加载中…</button></div>' +
      '</div>' +
      '<div class="movie-library" id="movie-library" hidden></div>' +
      '</div>' +
      '</div>' +
      DETAIL_SHELL +
      '</div>';
    document.body.appendChild(overlay);
    document.body.classList.add('modal-open');

    const scrollEl = overlay.querySelector('#movie-scroll');
    const grid = overlay.querySelector('#movie-grid');
    const countEl = overlay.querySelector('#movie-count');
    const moreButton = overlay.querySelector('#movie-more');
    const findEl = overlay.querySelector('#movie-find');
    const libraryEl = overlay.querySelector('#movie-library');
    const sourceNote = overlay.querySelector('#movie-source-note');
    const searchInput = overlay.querySelector('#movie-search');
    const sortSelect = overlay.querySelector('#movie-sort');
    const shuffleButton = overlay.querySelector('#movie-shuffle');
    const closeButton = overlay.querySelector('.movie-close');
    const detail = overlay.querySelector('#movie-detail');
    const detailBody = overlay.querySelector('#movie-detail-body');
    let libraryKind = null;
    const detailUi = {
      overlay: overlay,
      detail: detail,
      detailBody: detailBody,
      remember: function (movie) {
        feed.known[movie.id] = {
          id: movie.id, title: movie.title, originalTitle: movie.originalTitle,
          imdbId: movie.imdbId, tmdbId: movie.tmdbId, year: movie.year,
          rating: movie.rating, cover: movie.cover, genres: movie.genres
        };
      }
    };
    renderLibraryButtons();

    function renderLibraryButtons() {
      const counts = libraryCounts();
      Array.prototype.forEach.call(overlay.querySelectorAll('[data-lib]'), function (button) {
        const kind = button.dataset.lib;
        const count = counts[kind] || 0;
        const on = libraryKind === kind;
        button.classList.toggle('is-active', on);
        button.setAttribute('aria-pressed', String(on));
        const badge = button.querySelector('[data-lib-count]');
        if (badge) badge.textContent = String(count);
      });
    }

    // 顶部小字与分段按钮一起反映当前片源：用户随时能看见现在用的是哪一套，
    // 已经保存的 Key 也不会再被当成「没填过」。
    function updateSourceNote() {
      const state = MovieSource.state();
      const tail = state.keyTail ? '（Key 末 ' + state.keyTail + '）' : '';
      if (sourceNote) {
        if (state.provider === 'tmdb') {
          sourceNote.textContent = 'TMDB 中文库' + tail;
        } else {
          sourceNote.textContent = 'Cinemeta 英文片库（免 Key）' +
            (state.hasKey ? ' · 已保存 Key，可切回 TMDB' : '');
        }
        if (state.error) {
          sourceNote.textContent += ' · ' + state.error;
        }
      }
      // Cinemeta 只能按英文片名搜；TMDB 的中文检索能命中更多字段。
      if (searchInput) {
        searchInput.placeholder = state.provider === 'tmdb'
          ? '搜索片名、导演、演员、类型'
          : '搜索片名（英文）';
      }
    }


    function libraryPoster(item) {
      if (!item || !item.cover || LEGACY_POSTER.test(item.cover)) return '';
      return MovieSource.poster(item.cover);
    }

    function libraryCard(item, priority) {
      const posterSrc = libraryPoster(item);
      const srcset = posterSrcset(posterSrc);
      return '<article class="movie-card">' +
        '<button type="button" class="movie-poster' + (posterSrc ? '' : ' is-plain') +
        '" data-open="' + esc(item.id) + '" data-title="' + esc(item.title) + '" aria-label="查看《' + esc(item.title) + '》的详情">' +
        (posterSrc
          ? '<img class="movie-poster-img" src="' + esc(posterSrc) + '"' +
            (srcset ? ' srcset="' + esc(srcset) + '" sizes="(max-width: 480px) 44vw, (max-width: 860px) 30vw, 200px"' : '') +
            ' width="300" height="415" alt="" loading="' + (priority ? 'eager' : 'lazy') + '"' +
            (priority ? ' fetchpriority="high"' : '') +
            ' decoding="async">'
          : '') +
        '<span class="movie-poster-fallback">' + esc(item.title.slice(0, 4)) + '</span>' +
        (item.rating ? '<span class="movie-score">' + item.rating.toFixed(1) + '</span>' : '') +
        '</button>' +
        '<div class="movie-body"><h3 class="movie-name">' +
        '<button type="button" class="movie-name-btn" data-open="' + esc(item.id) + '" data-title="' + esc(item.title) + '">' +
        esc(item.title) + '</button></h3>' +
        '<p class="movie-meta">' + esc([item.year, item.added ? item.added + ' 收藏' : '']
          .filter(Boolean).join(' · ')) + '</p>' +
        '<div class="movie-marks">' + markButton('wish', item, '想看') +
        markButton('watched', item, '看过') + '</div>' +
        '<button type="button" class="movie-remove" data-remove="' + esc(item.id) +
        '" aria-label="从' + (libraryKind === 'wish' ? '想看的电影' : '看过的电影') +
        '移除《' + esc(item.title) + '》">移除</button></div></article>';
    }

    function regionMatches(item, region) {
      if (!region || region === '全部') return true;
      const regions = item.regions || [];
      if (!regions.length) return false;
      const group = REGION_GROUPS[region];
      return regions.some(function (entry) {
        if (group) return group.indexOf(entry) >= 0;
        return entry === region || entry.indexOf(region) >= 0;
      });
    }

    function filtersActive() {
      return filters.genre !== '全部' || filters.region !== '全部' ||
        filters.decade !== '全部' || filters.rating !== '全部' || !!filters.query.trim();
    }

    // 清单搜索：本地字符串只认条目里已有的名字，中文条目（TMDB）没有英文名、
    // 英文条目（Cinemeta）没有中文名，单靠本地比对必然漏片。所以关键词一变就
    // 把词交给片源解析成候选片名 / id（中英文都认），再按 id、片名与收藏对齐。
    const titleIndex = { query: '', ids: [], titles: [], loading: false, done: false };
    let titleToken = 0;

    function startTitleResolve(keyword) {
      const kw = String(keyword || '').trim();
      if (!kw) {
        titleToken += 1;
        titleIndex.query = '';
        titleIndex.ids = [];
        titleIndex.titles = [];
        titleIndex.loading = false;
        titleIndex.done = false;
        return;
      }
      if (titleIndex.query === kw && (titleIndex.loading || titleIndex.done)) return;
      titleIndex.query = kw;
      titleIndex.ids = [];
      titleIndex.titles = [];
      titleIndex.loading = true;
      titleIndex.done = false;
      const token = (titleToken += 1);
      MovieSource.resolve(kw).then(function (result) {
        if (token !== titleToken) return; // 关键词已经换了，丢弃这次结果
        titleIndex.ids = result.ids || [];
        titleIndex.titles = (result.titles || []).map(filmTitleKey).filter(Boolean);
        titleIndex.loading = false;
        titleIndex.done = true;
        if (libraryKind && filters.query.trim() === kw) renderLibraryView();
      }).catch(function () {
        if (token !== titleToken) return;
        titleIndex.loading = false;
        titleIndex.done = false; // 断网时不记住失败，下次输入同一关键词会重试
        if (libraryKind && filters.query.trim() === kw) renderLibraryView();
      });
    }

    function localKeywordHit(item, keyword) {
      const hay = [item.title, item.originalTitle, item.year,
        (item.genres || []).join(' '), (item.regions || []).join(' '),
        item.id, item.imdbId, item.tmdbId].join(' ').toLowerCase();
      return hay.indexOf(keyword) >= 0;
    }

    function resolvedIdHit(item) {
      if (!titleIndex.ids.length) return false;
      return [item.id, item.imdbId, item.tmdbId].some(function (id) {
        return !!id && titleIndex.ids.indexOf(String(id)) >= 0;
      });
    }

    // 候选片名带副标题时（"The Crack: Inception"）也算命中，但只在精确匹配
    // 全军覆没后才启用，避免一两个词命中整页同名系列片。
    function resolvedTitleHit(item, loose) {
      if (!titleIndex.titles.length) return false;
      return filmTitleKeys(item).some(function (key) {
        if (!key) return false;
        if (titleIndex.titles.indexOf(key) >= 0) return true;
        if (!loose || key.length < 3) return false;
        return titleIndex.titles.some(function (name) {
          return name.indexOf(key) >= 0 || key.indexOf(name) >= 0;
        });
      });
    }

    // 清单筛选：类型 / 地区 / 年代 / 评分用收藏时随 MD 保存的字段，
    // 关键词同时走本地命中与片源解析出的中英文候选。
    function libraryFiltered() {
      const keyword = filters.query.trim();
      const needle = keyword.toLowerCase();
      const decade = MOVIE_DECADES.filter(function (item) {
        return item.label === filters.decade;
      })[0] || {};
      const base = collectionList(libraryKind).filter(function (item) {
        if (filters.genre !== '全部' && (item.genres || []).indexOf(filters.genre) < 0) return false;
        if (!regionMatches(item, filters.region)) return false;
        const minRating = RATING_MIN[filters.rating] || 0;
        if (minRating && !(Number(item.rating) >= minRating)) return false;
        if (decade.from) {
          const year = Number(item.year);
          if (!year || year < decade.from || year > decade.to) return false;
        }
        return true;
      });
      if (!needle) return base;
      const cross = titleIndex.query === keyword;
      const exact = base.filter(function (item) {
        return localKeywordHit(item, needle) ||
          (cross && (resolvedIdHit(item) || resolvedTitleHit(item, false)));
      });
      if (exact.length || !cross) return exact;
      return base.filter(function (item) { return resolvedTitleHit(item, true); });
    }

    function sortLibrary(list) {
      const sort = filters.sort;
      return list.sort(function (a, b) {
        if (sort === 'rating') {
          return (b.rating || 0) - (a.rating || 0) || String(b.year || '').localeCompare(String(a.year || ''));
        }
        if (sort === 'year') {
          return String(b.year || '').localeCompare(String(a.year || '')) ||
            (b.rating || 0) - (a.rating || 0);
        }
        if (sort === 'title') return String(a.title || '').localeCompare(String(b.title || ''), 'zh-Hans-CN');
        return String(b.added || '').localeCompare(String(a.added || ''));
      });
    }

    function renderLibraryView() {
      if (!libraryKind) return;
      // 异步补全身份后，原本认不出的两条可能已经能认成同一部；渲染前再合并一次。
      if (dedupeLibrary()) {
        markDirty();
        renderLibraryButtons();
        refreshEntry();
      }
      const all = collectionList(libraryKind).slice();
      const isWish = libraryKind === 'wish';
      const pool = all;
      if (!pool.length) {
        libraryEl.innerHTML = '<p class="movie-empty">' + (isWish
          ? '还没有想看的电影 · 在上方点「＋ 想看」把片子存进来。'
          : '还没有看过的电影 · 在上方点「＋ 看过」记录一下。') + '</p>';
        return;
      }
      const narrowed = filtersActive();
      const list = sortLibrary(libraryFiltered());
      // 顶部两个分段按钮已经带着各清单的片数，这里不再重复一行计数标题。
      let html = '';
      const searching = filters.query.trim() && titleIndex.query === filters.query.trim();
      if (searching && titleIndex.loading) {
        html += '<p class="movie-note">正在按中英文片名互相匹配…</p>';
      }
      html += list.length
        ? '<div class="movie-grid">' + list.map(function (item, index) {
          return libraryCard(item, index < 4);
        }).join('') + '</div>'
        : '<p class="movie-empty">' + (searching && titleIndex.loading
          ? '本地清单里没有直接命中的片名，正在向片源查它的中文 / 英文名…'
          : '没有符合条件的影片，换个关键词或筛选条件试试。系统会自动在中文名和英文名之间互查。') +
          '</p>';
      if (narrowed && all.some(needsEnrich)) {
        html += '<p class="movie-note movie-hint">' +
          '部分影片还没有类型 / 地区资料（收藏时联网才能补齐），筛选时会漏掉它们。' +
          '</p>';
      }
      libraryEl.innerHTML = html;
    }

    // 清单与找电影共用一个搜索框和筛选条，切换视图时把排序选项换成对应的那一套。
    function applySortOptions() {
      const list = libraryKind ? LIBRARY_SORTS : MOVIE_SORTS;
      const values = list.map(function (item) { return item.value; });
      if (values.indexOf(filters.sort) < 0) filters.sort = list[0].value;
      sortSelect.innerHTML = list.map(function (item) {
        return '<option value="' + esc(item.value) + '">' + esc(item.label) + '</option>';
      }).join('');
      sortSelect.value = filters.sort;
      shuffleButton.hidden = !!libraryKind;
    }

    function openLibrary(kind) {
      libraryKind = kind;
      findEl.hidden = true;
      libraryEl.hidden = false;
      countEl.hidden = true;
      renderLibraryButtons();
      applySortOptions();
      startTitleResolve(filters.query);
      renderLibraryView();
      scrollEl.scrollTop = 0;
    }

    function closeLibrary() {
      libraryKind = null;
      libraryEl.hidden = true;
      findEl.hidden = false;
      renderLibraryButtons();
      applySortOptions();
      countEl.hidden = false;
      // 从月 / 年入口进来时，推荐流还没有取过；这里再补上，避免关掉清单后空白。
      if (!feed.items.length && !feed.loading) resetFeed(takeStartPage());
      scrollEl.scrollTop = 0;
      renderStatus();
    }

    function syncMarks() {
      Array.prototype.forEach.call(overlay.querySelectorAll('[data-mark]'), function (button) {
        const movie = {
          id: button.dataset.id,
          title: button.dataset.title,
          originalTitle: button.dataset.original,
          year: button.dataset.year
        };
        const on = isIn(button.dataset.mark, movie);
        button.classList.toggle('is-on', on);
        button.setAttribute('aria-pressed', String(on));
        const label = button.dataset.mark === 'wish' ? '想看' : '看过';
        button.textContent = (on ? '✓ ' : '＋ ') + label;
      });
    }

    // 两个片源都连不上时才出现：给一次重试的机会；Key 在全站设置页「找电影」栏目。
    function sourceNotice() {
      const state = MovieSource.state();
      return '<span class="movie-offline">片源没连上：' +
        esc(state.error || '网络异常') + '。' +
        (state.hasKey ? '' : '也可以在「设置 → 找电影」里填 TMDB Key 切到中文片库。') +
        '</span>' +
        '<button type="button" class="movie-retry" data-start>重新检测</button>';
    }

    // 成功时不显示多余小字：网格本身就是结果，只有没 Key、连不上、
    // 没结果或自动切片时才给提示。
    function renderStatus() {
      if (libraryKind) {
        countEl.hidden = true;
        countEl.innerHTML = '';
        moreButton.hidden = true;
        return;
      }
      countEl.hidden = false;
      if (feed.error || feed.unavailable) {
        countEl.innerHTML = '<span class="movie-error">' + esc(feed.error || feed.unavailable) +
          '</span><button type="button" class="movie-retry" data-retry>重试</button>';
      } else if (feed.loading && !feed.items.length) {
        countEl.textContent = '正在加载片库…';
      } else if (feed.online === null) {
        countEl.textContent = '正在连接片库…';
      } else if (feed.online !== true) {
        countEl.innerHTML = sourceNotice();
      } else if (!feed.items.length) {
        countEl.textContent = feed.note || '没有符合条件的电影，换个筛选条件或关键词试试。';
      } else if (feed.note) {
        countEl.innerHTML = '<span class="movie-note">' + esc(feed.note) + '</span>';
      } else {
        countEl.hidden = true;
        countEl.innerHTML = '';
      }
      moreButton.hidden = !feed.hasMore || !!feed.error || !!feed.unavailable;
      moreButton.disabled = feed.loading;
      moreButton.textContent = '加载中…';
    }

    function skeleton() {
      grid.innerHTML = new Array(9).join('<div class="movie-skeleton" aria-hidden="true"></div>');
    }

    function clearSkeleton() {
      Array.prototype.forEach.call(grid.querySelectorAll('.movie-skeleton'), function (node) {
        node.remove();
      });
    }

    // 推荐流里跳过「想看/看过」的电影，也跳过已经展示过的条目；
    // 已展示记录跨片源、跨会话持久保存，整页都被过滤掉时继续取下一页。
    function fetchChunk(token, remaining, seen) {
      const used = seen || {};
      if (!seen) {
        feed.items.forEach(function (item) { used[item.id] = true; });
        grid.querySelectorAll('[data-open]').forEach(function (node) {
          used[node.getAttribute('data-open')] = true;
        });
      }
      return requestPage().then(function (page) {
        if (token !== feed.token) return { items: [], hasMore: false };
        if (page && page.unavailable) {
          return { items: [], hasMore: false, unavailable: page.unavailable };
        }
        const items = Array.isArray(page.items) ? page.items : [];
        items.forEach(function (item) {
          if (item && item.id) feed.known[item.id] = item;
        });
        const hideSaved = !filters.query.trim();
        const visible = items.filter(function (item) {
          if (!item || !item.id || used[item.id]) return false;
          // 跨片源判定：TMDB 收藏过的片不会因为 Cinemeta 用另一套 id 又被推出来。
          if (hideSaved && isSaved(item)) return false;
          // 持久记录里出现过的片，不管上次是在哪个片源看到的，都不再推荐。
          if (hideSaved && filmSeen(item)) return false;
          used[item.id] = true;
          return true;
        });
        visible.forEach(function (item) {
          feed.shown[item.id] = true;
          rememberFilm(item);
        });
        feed.page = (page.page || feed.page) + 1;
        feed.totalPages = page.totalPages || 0;
        feed.hasMore = !!page.hasMore && items.length > 0;
        feed.note = page.note || '';
        if (!visible.length && remaining > 0) {
          if (feed.hasMore) return fetchChunk(token, remaining - 1, used);
          // 已经翻到片库末尾还是全被过滤：回绕到另一个随机深页补找，绝不回第 1 页，
          // 同时避免「看过很多片之后首屏一片空白」。
          if (!feed.wrapped) {
            feed.wrapped = true;
            feed.page = pickFreshPage(feed.totalPages, true);
            feed.hasMore = true;
            if (feed.page > 1) return fetchChunk(token, remaining - 1, used);
          }
        }
        return { items: visible, hasMore: feed.hasMore };
      });
    }

    function loadMore() {
      if (feed.loading || !feed.hasMore || feed.error || feed.unavailable) return;
      const token = feed.token;
      const isFirst = !feed.items.length;
      feed.loading = true;
      renderStatus();
      // 首屏多留几次翻页预算：热门页几乎都展示过了，要往深处取才有新片。
      fetchChunk(token, isFirst ? 8 : 4).then(function (result) {
        if (token !== feed.token) return;
        feed.loading = false;
        if (result.unavailable) {
          feed.unavailable = result.unavailable;
          clearSkeleton();
          renderStatus();
          return;
        }
        feed.items = feed.items.concat(result.items);
        clearSkeleton();
        if (result.items.length) {
          grid.insertAdjacentHTML('beforeend', result.items.map(function (item, index) {
            return cardMarkup(item, isFirst && index < 6);
          }).join(''));
          // 预先抓取最可能被点开的前两部，点开时就接近瞬开。
          result.items.slice(0, 2).forEach(function (item) {
            setTimeout(function () { MovieSource.preload(item.id); }, 600);
          });
        }
        renderStatus();
        if (result.items.length) autoLoad();
      }).catch(function (error) {
        if (token !== feed.token) return;
        feed.loading = false;
        feed.error = '加载失败：' + (error && error.message ? error.message : '网络异常');
        renderStatus();
      });
    }

    // 自动加载：内容没撑满视口就继续取下一页，无需用户点「加载更多」；
    // 滚动接近底部时由下方的 IntersectionObserver 触发。
    function autoLoad() {
      if (moreButton.hidden || feed.loading || !feed.hasMore || feed.error || feed.unavailable) return;
      const box = moreButton.getBoundingClientRect();
      if (box.height && box.top < scrollEl.getBoundingClientRect().bottom + 320) loadMore();
    }

    // TMDB discover 每页 20 条、最多到第 500 页，换一批就在这个范围里随机跳页，
    // 完全不需要付出任何"限流"代价。
    // 第 1 页永远不参与随机：那里每次都是同一批热门片，用户已明确要求
    // 任何情况下都不再出现第 1 页的内容。只有片库真的只剩一页时才退回。
    const usedPages = {};
    function pickFreshPage(limit, excludeFirst) {
      // limit 只来自当前这一次请求拿到的 totalPages。不能回落到 feed.totalPages：
      // 搜索结果的页数（可能只有 1 页）一旦留在这里，就会把首页推荐又压回第 1 页。
      const cap = Math.max(1, Math.min(MovieSource.maxPage(),
        Number(limit) > 0 ? Number(limit) : MovieSource.maxPage()));
      const from = excludeFirst && cap >= 2 ? 2 : 1;
      const candidates = [];
      for (let page = from; page <= cap; page += 1) {
        if (!usedPages[page]) candidates.push(page);
      }
      if (!candidates.length) {
        Object.keys(usedPages).forEach(function (key) { delete usedPages[key]; });
        for (let page = from; page <= cap; page += 1) candidates.push(page);
      }
      const picked = candidates[Math.floor(Math.random() * candidates.length)];
      usedPages[picked] = true;
      return picked;
    }

    // 换一批：绝不改动用户选的筛选条件，只在同一条件下随机翻页，
    // 并且挑出这次会话里从没展示过的电影。
    function shuffleFeed() {
      if (feed.loading || feed.online !== true) return;
      feed.token += 1;
      const token = feed.token;
      feed.items = [];
      feed.error = '';
      feed.unavailable = '';
      feed.note = '';
      feed.loading = true;
      grid.innerHTML = '';
      skeleton();
      renderStatus();
      scrollEl.scrollTop = 0;

      const batch = [];
      let pages = 0;
      let limit = 0;

      function pull() {
        if (pages >= 10 || batch.length >= 8) return Promise.resolve();
        pages += 1;
        // 换一批从随机深页取；第 1 页既不请求也不展示，页数上限取自片源硬上限，
        // 拿到接口返回的真实页数后再收窄。
        feed.page = pickFreshPage(limit, true);
        return requestPage().then(function (page) {
          if (token !== feed.token) return null;
          const items = (page && Array.isArray(page.items) ? page.items : [])
            .filter(function (item) { return item && item.id; });
          items.forEach(function (item) { feed.known[item.id] = item; });
          if (!limit) {
            limit = Math.max(1, Math.min(MovieSource.maxPage(),
              Number(page && page.totalPages) || 1));
          }
          feed.totalPages = page.totalPages || feed.totalPages;
          feed.hasMore = !!page.hasMore && items.length > 0;
          feed.note = page.note || '';
          // 换一批同样跳过已收藏与任何会话里展示过的片：跨片源共享这份记录。
          const hideSeen = !filters.query.trim();
          const fresh = items.filter(function (item) {
            return !feed.shown[item.id] && !isSaved(item) &&
              !(hideSeen && filmSeen(item));
          });
          fresh.forEach(function (item) {
            feed.shown[item.id] = true;
            rememberFilm(item);
            batch.push(item);
          });
          // 这一页全是看过的就继续翻，直到凑够一批或没有更多页。
          if (fresh.length < 6 && items.length && pages < 8) return pull();
          return null;
        }).catch(function (error) {
          // 页数估计偏大时接口会给 404，换一页继续，不要直接把「换一批」判死。
          if (pages < 12) return pull();
          throw error;
        });
      }

      pull().then(function () {
        if (token !== feed.token) return;
        feed.loading = false;
        feed.items = batch;
        clearSkeleton();
        if (batch.length) {
          grid.innerHTML = batch.map(function (item, index) {
            return cardMarkup(item, index < 6);
          }).join('');
          batch.slice(0, 2).forEach(function (item) {
            setTimeout(function () { MovieSource.preload(item.id); }, 400);
          });
        } else {
          feed.note = '当前筛选条件里能推荐的电影都看过了，换个筛选条件试试。';
        }
        renderStatus();
        if (batch.length) autoLoad();
      }).catch(function (error) {
        if (token !== feed.token) return;
        feed.loading = false;
        clearSkeleton();
        feed.error = '加载失败：' + (error && error.message ? error.message : '网络异常');
        renderStatus();
      });
    }

    function resetFeed(page) {
      feed.token += 1;
      feed.items = [];
      const keyword = filters.query.trim();
      // 搜索才从第 1 页开始（搜索结果必须从最相关的看起）；
      // 首页推荐与筛选流一律从随机深页开始，第 1 页那批热门片永远不展示。
      // 显式传入的页号也强制不小于 2，任何调用方都改不回热门池。
      const explicit = Number(page) > 0;
      feed.page = keyword ? 1
        : explicit ? Math.max(2, Number(page))
        : pickFreshPage(feed.totalPages, true);
      feed.hasMore = true;
      feed.wrapped = false;
      feed.loading = false;
      feed.error = '';
      feed.unavailable = '';
      feed.note = '';
      grid.innerHTML = '';
      skeleton();
      renderStatus();
      scrollEl.scrollTop = 0;
      loadMore();
    }

    const refreshEntry = refreshMovieEntry;

    // 清单/弹层内的刷新钩子：ID 桥接在外层完成时回调这里。
    movieLibraryRefresh = function () {
      renderLibraryButtons();
      if (libraryKind) renderLibraryView();
      refreshEntry();
    };

    let observer = null;

    function close() {
      if (!overlay.isConnected) return;
      if (observer) observer.disconnect();
      overlay.remove();
      document.body.classList.remove('modal-open');
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('hashchange', close);
      window.removeEventListener('life:movie-source-change', onSourceChange);
      movieLibraryRefresh = null;
      refreshEntry();
      const entry = app.querySelector('[data-movies-open]');
      if (entry) entry.focus();
    }

    // × / Esc / 返回同层级：笔记 → 详情 → 清单 → 关闭模块。
    function back() {
      if (closeFilmNoteIfOpen(detail)) return;
      if (!detail.hidden) { closeDetail(); return; }
      if (libraryKind && !libraryEl.hidden) { closeLibrary(); return; }
      close();
    }
    function onKey(event) {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      back();
    }

    overlay.addEventListener('click', function (event) {
      if (event.target === overlay) close();
    });
    closeButton.addEventListener('click', back);
    moreButton.addEventListener('click', loadMore);

    // 悬停/聚焦就预取条目页，点击时 iframe 直接命中缓存。
    let preloadTimer = 0;
    function schedulePreload(target) {
      const open = target && target.closest ? target.closest('[data-open]') : null;
      if (!open) return;
      const id = open.dataset.open;
      clearTimeout(preloadTimer);
      preloadTimer = setTimeout(function () { MovieSource.preload(id); }, 120);
    }
    overlay.addEventListener('pointerover', function (event) { schedulePreload(event.target); });
    overlay.addEventListener('focusin', function (event) { schedulePreload(event.target); });

    overlay.addEventListener('click', function (event) {
      const chip = event.target.closest('.filter-chip');
      if (chip) {
        const type = chip.dataset.genre ? 'genre'
          : chip.dataset.region ? 'region'
          : chip.dataset.decade ? 'decade' : 'rating';
        filters[type] = chip.textContent;
        const row = chip.parentNode;
        Array.prototype.forEach.call(row.children, function (item) {
          const on = item === chip;
          item.classList.toggle('is-active', on);
          item.setAttribute('aria-pressed', String(on));
        });
        if (libraryKind) renderLibraryView();
        else resetFeed();
        return;
      }

      const retry = event.target.closest('[data-retry]');
      if (retry) {
        feed.error = '';
        loadMore();
        return;
      }

      const start = event.target.closest('[data-start]');
      if (start) {
        start.disabled = true;
        start.textContent = '正在检测…';
        MovieSource.retry().then(function (available) {
          if (!overlay.isConnected) return;
          feed.online = available;
          if (available) {
            // 重连后也从随机深页恢复，不再从第 1 页的热门池重新开始。
            resetFeed();
          } else {
            start.disabled = false;
            start.textContent = '仍然连不上，再试一次';
            renderStatus();
          }
        });
        return;
      }

      const lib = event.target.closest('[data-lib]');
      if (lib) {
        if (libraryKind === lib.dataset.lib && !libraryEl.hidden) closeLibrary();
        else openLibrary(lib.dataset.lib);
        return;
      }

      const note = event.target.closest('[data-note-open]');
      if (note) {
        const id = note.dataset.noteOpen;
        const movie = feed.known[id] || findInCollection('wish', id) ||
          findInCollection('watched', id) || { id: id, title: note.dataset.title || '' };
        openFilmNotePage(detailUi, movie);
        return;
      }

      const mark = event.target.closest('[data-mark]');
      if (mark) {
        const id = mark.dataset.id;
        const movie = feed.known[id] || findInCollection('wish', id) ||
          findInCollection('watched', id) || {
            id: id,
            title: mark.dataset.title || '',
            originalTitle: mark.dataset.original || '',
            year: mark.dataset.year || ''
          };
        if (!movie) return;
        const added = toggleCollection(mark.dataset.mark, movie);
        // 万一两个片源的条目身份还没补齐，标记后再合并一次，清单不会出现两份。
        dedupeLibrary();
        markDirty();
        syncMarks();
        renderLibraryButtons();
        if (libraryKind) renderLibraryView();
        refreshEntry();
        if (added) enrichLibraryItem(id);
        if (added) completeMissingImdb(2);
        if (added) bridgeLibraryIds(2);
        // 标记过的电影留在推荐流里（按钮已变 ✓），下次推荐由 isSaved / filmSeen 排除。
        return;
      }

      const remove = event.target.closest('[data-remove]');
      if (remove) {
        const id = remove.dataset.remove;
        if (libraryKind) removeFromCollection(libraryKind, id);
        markDirty();
        renderLibraryButtons();
        renderLibraryView();
        syncMarks();
        refreshEntry();
        return;
      }

      const open = event.target.closest('[data-open]');
      if (open) {
        openDetail(open.dataset.open, open.dataset.title);
        return;
      }

      const back = event.target.closest('[data-detail-close]');
      if (back) closeDetail();
    });

    let searchTimer = 0;
    searchInput.addEventListener('input', function () {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(function () {
        filters.query = searchInput.value;
        if (libraryKind) {
          startTitleResolve(filters.query);
          renderLibraryView();
        } else resetFeed();
      }, 200);
    });

    sortSelect.addEventListener('change', function () {
      filters.sort = sortSelect.value;
      if (libraryKind) renderLibraryView();
      else resetFeed();
    });

    shuffleButton.addEventListener('click', function () {
      if (libraryKind) return;
      // 筛选条件永远由用户决定：这里只换电影，不动任何 chip。
      shuffleFeed();
    });

    document.addEventListener('keydown', onKey);
    window.addEventListener('hashchange', close);

    // 图片加载失败时不要留一片空白：隐藏破图、露出文字底图，并尝试按片名回查。
    overlay.addEventListener('error', function (event) {
      const img = event.target;
      if (!img || img.tagName !== 'IMG') return;
      img.classList.add('is-broken');
      const poster = img.closest('.movie-poster');
      if (poster) poster.classList.add('is-broken');
      const mark = poster && poster.parentNode.querySelector('[data-mark]');
      const id = mark ? mark.dataset.id : '';
      if (id) posterFailed(id);
    }, true);

    if ('IntersectionObserver' in window) {
      observer = new IntersectionObserver(function (entries) {
        if (entries.some(function (entry) { return entry.isIntersecting; })) {
          if (feed.hasMore && !feed.error) loadMore();
        }
      }, { root: scrollEl, rootMargin: '320px 0px' });
      observer.observe(moreButton);
    }

    applySortOptions();
    updateSourceNote();
    // 没有 Key 也能直接用（Cinemeta 英文片库），所以这里总是先探测再加载。
    MovieSource.online().then(function (available) {
      if (!overlay.isConnected) return;
      feed.online = available;
      updateSourceNote();
      if (available) {
        // 清单已经占据屏幕时先不请求推荐流，等用户切回去再加载。
        if (!libraryKind) resetFeed(takeStartPage());
        repairLibrary(4);
        upgradeLibraryIdentity(4);
        completeMissingImdb(6);
        bridgeLibraryIds(6);
      } else {
        renderStatus();
      }
    });
    // 全站设置页改片源 / Key 时，打开中的面板即时刷新推荐流。
    function onSourceChange() {
      if (!overlay.isConnected) return;
      feed.online = null;
      feed.error = '';
      feed.unavailable = '';
      feed.note = '';
      updateSourceNote();
      renderStatus();
      MovieSource.online().then(function (ok) {
        if (!overlay.isConnected) return;
        feed.online = ok;
        updateSourceNote();
        if (ok && !libraryKind) resetFeed(randomStartPage(0));
        else renderStatus();
      });
    }
    window.addEventListener('life:movie-source-change', onSourceChange);
    // 桌面打开就聚焦搜索框；手机不自动聚焦，避免一进页面就弹出键盘挡住列表。
    if (!window.matchMedia || window.matchMedia('(pointer: fine)').matches) {
      searchInput.focus();
    }
  }


  /* ---------------- 音乐 ---------------- */

  // 曲库只有一个（Apple Music / iTunes，免 Key），所以没有片源切换和 Key 面板；
  // 其余整套交互与「找电影」同构：随机深页推荐、换一批、筛选、想听 / 听过、
  // 月 / 年「听过」归档、随 MD 保存恢复。
  const MUSIC_ICON =
    '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">' +
    '<path d="M9 18.4V6.4l10-2.2v12"/>' +
    '<circle cx="6.6" cy="18.4" r="2.4"/>' +
    '<circle cx="16.6" cy="16.2" r="2.4"/>' +
    '</svg>';

  const MUSIC_COLLECTIONS = ['wish', 'listened'];
  const MUSIC_GENRES = ['全部'].concat(window.MusicSource.GENRES.map(function (item) {
    return item.label;
  }));
  const MUSIC_REGIONS = ['全部', '华语', '欧美', '日本', '韩国', '粤语'];
  const MUSIC_DURATIONS = ['全部', '3分钟内', '3到5分钟', '5分钟以上'];
  const DURATION_RANGE = {
    '3分钟内': { min: 0, max: 180 },
    '3到5分钟': { min: 180, max: 300 },
    '5分钟以上': { min: 300, max: 0 }
  };
  // 曲库接口没有排序参数：「综合排序」保持接口顺序，其余两项对已加载的结果本地排序。
  const MUSIC_FEED_SORTS = [
    { value: 'default', label: '综合排序' },
    { value: 'year', label: '最新优先' },
    { value: 'duration', label: '时长最短' }
  ];
  const MUSIC_LIBRARY_SORTS = [
    { value: 'added', label: '收藏时间' },
    { value: 'year', label: '发行年份' },
    { value: 'title', label: '歌名' },
    { value: 'duration', label: '时长最短' }
  ];

  const {
    sameTrack, mergeTrack, uniqueTracks, dedupeTracksInPlace, absorbTracks, normalizeTrackItem,
    parseMusicLine, musicRecordLine, trackKeyOf, durationText,
    normalizeLocalItem, parseLocalLine, localRecordLine, localFileName
  } = window.MusicRecord;

  function musicList(kind) {
    if (!state.musicLibrary || typeof state.musicLibrary !== 'object') {
      state.musicLibrary = { wish: [], listened: [] };
    }
    if (!Array.isArray(state.musicLibrary[kind])) state.musicLibrary[kind] = [];
    return state.musicLibrary[kind];
  }

  function localMusicList() {
    if (!Array.isArray(state.localMusic)) state.localMusic = [];
    return state.localMusic;
  }

  // 本地音乐库的存储/播放引擎按环境接线：原生桥 → FSA 目录句柄 → 本机服务 → OPFS。
  if (window.MusicLocal) {
    MusicLocal.configure({
      dir: function () {
        return (fileName || '人生日历.md').replace(/\.(md|markdown)$/i, '') + '.music';
      },
      bridge: bridgeFile,
      call: function (method, args) {
        return bridgeCallChecked(function () { return LifeBridgeClient.call(method, args); });
      },
      hash: function (bytes) { return window.MusicHash ? MusicHash.hex(bytes) : sha256Hex(bytes); },
      fsDir: ensureAssetsDirHandle
    });
    // 哈希 Worker 的主线程回退让出函数与 MD 分片同一套（scheduler.yield / MessageChannel）。
    if (window.MusicHash) MusicHash.configure({ yieldMain: yieldToMain });
  }

  // 书架存储按环境接线：与本地音乐同一套四通道（桥 → FSA → 本机服务 → OPFS）。
  if (window.BookLocal) {
    BookLocal.configure({
      dir: function () {
        return (fileName || '人生日历.md').replace(/\.(md|markdown)$/i, '') + '.ebooks';
      },
      bridge: bridgeFile,
      call: function (method, args) {
        return bridgeCallChecked(function () { return LifeBridgeClient.call(method, args); });
      },
      hash: sha256Hex,
      fsDir: ensureAssetsDirHandle
    });
  }

  function findSameTrack(item) {
    const lists = MUSIC_COLLECTIONS.map(musicList);
    for (let index = 0; index < lists.length; index += 1) {
      const found = lists[index].filter(function (entry) { return sameTrack(entry, item); })[0];
      if (found) return found;
    }
    return null;
  }

  function removeTrackEverywhere(item) {
    MUSIC_COLLECTIONS.forEach(function (kind) {
      const list = musicList(kind);
      for (let index = list.length - 1; index >= 0; index -= 1) {
        if (sameTrack(list[index], item)) list.splice(index, 1);
      }
    });
  }

  function findMusic(kind, id) {
    if (!id) return null;
    return musicList(kind).filter(function (item) { return item.id === id; })[0] || null;
  }

  function removeMusic(kind, id) {
    const list = musicList(kind);
    for (let index = list.length - 1; index >= 0; index -= 1) {
      if (list[index].id === id) list.splice(index, 1);
    }
  }

  function addMusic(kind, item) {
    const next = normalizeTrackItem(item);
    if (!next.title) return false;
    const previous = findSameTrack(next);
    if (previous) mergeTrack(next, previous);
    removeTrackEverywhere(next);
    if (!next.added) next.added = dayStamp();
    musicList(kind).push(next);
    return true;
  }

  // 合并「想听」与「听过」里的同一首歌：听过优先。同一首歌在不同商店是不同 id，
  // 靠「歌名 + 歌手」认定，打开音乐页、导入 MD 后都会跑一次。
  function dedupeMusic() {
    // 与 dedupeLibrary 同一套索引化就地合并（听过优先）。
    let total = absorbTracks(musicList('listened'), musicList('wish'));
    MUSIC_COLLECTIONS.forEach(function (kind) {
      total += dedupeTracksInPlace(musicList(kind));
    });
    return total;
  }

  function musicCounts() {
    const listenedKeys = new Set();
    let listened = 0;
    musicList('listened').forEach(function (item) {
      const key = trackKeyOf(item);
      if (!key || !listenedKeys.has(key)) { listenedKeys.add(key); listened += 1; }
    });
    const wishKeys = new Set();
    let wish = 0;
    musicList('wish').forEach(function (item) {
      const key = trackKeyOf(item);
      if (!key) { wish += 1; return; }
      if (listenedKeys.has(key) || wishKeys.has(key)) return;
      wishKeys.add(key);
      wish += 1;
    });
    return { wish: wish, listened: listened };
  }

  function musicIsIn(kind, track) {
    if (!track || (!track.id && !track.title)) return false;
    return musicList(kind).some(function (entry) { return sameTrack(entry, track); });
  }

  function toggleMusic(kind, track) {
    if (!track || (!track.id && !track.title)) return false;
    if (musicIsIn(kind, track)) {
      removeTrackEverywhere(track);
      return false;
    }
    addMusic(kind, {
      id: track.id,
      title: track.title || '',
      artist: track.artist || '',
      album: track.album || '',
      year: track.year || '',
      duration: track.duration || 0,
      cover: track.cover || '',
      preview: track.preview || '',
      genres: track.genres || [],
      regions: track.regions || [],
      added: dayStamp()
    });
    return true;
  }

  function musicMarkButton(kind, track, label) {
    const on = musicIsIn(kind, track);
    return '<button type="button" class="movie-mark' + (on ? ' is-on' : '') +
      '" data-mark="' + kind + '" data-id="' + esc(track && track.id || '') +
      '" data-title="' + esc(track && track.title || '') +
      '" data-artist="' + esc(track && track.artist || '') +
      '" data-year="' + esc(track && track.year || '') +
      '" aria-pressed="' + on + '">' +
      (on ? '✓' : '＋') + ' ' + label + '</button>';
  }

  function musicMarkLabel(kind) {
    return kind === 'wish' ? '想听' : '听过';
  }

  // 日页面「音乐」入口的计数：导入 MD 后也要立刻反映去重后的唯一首数。
  let musicLibraryRefresh = null;

  function refreshMusicEntry() {
    const entry = app.querySelector('[data-music-open]');
    if (!entry) return;
    const scope = entry.dataset.musicScope || '';
    if (scope) {
      const route = parseRoute();
      const count = route.y
        ? musicArchive(route.y, scope === 'month' ? route.m : 0).length : 0;
      const label = scope === 'month' ? '本月听过的音乐' : '本年听过的音乐';
      entry.classList.toggle('has-movies', count > 0);
      entry.title = label + ' · ' + count + ' 首 · 查看';
      entry.setAttribute('aria-label', label + '，' + count + ' 首，查看');
      return;
    }
    const counts = musicCounts();
    entry.classList.toggle('has-movies', counts.wish + counts.listened > 0);
    entry.title = '音乐 · 想听 ' + counts.wish + ' 首 · 听过 ' + counts.listened + ' 首';
    entry.setAttribute('aria-label', '音乐，想听 ' + counts.wish + ' 首，听过 ' +
      counts.listened + ' 首');
  }

  /* ---------------- 试听（30 秒官方片段） ---------------- */

  // 整个应用共用一个 Audio：切歌、关详情、关弹层都先停掉上一段。
  let musicAudio = null;
  let musicPlayingId = '';

  function stopMusicAudio() {
    if (musicAudio) {
      musicAudio.pause();
      musicAudio = null;
    }
    musicPlayingId = '';
    Array.prototype.forEach.call(document.querySelectorAll('[data-preview]'), function (button) {
      button.classList.remove('is-playing');
      button.setAttribute('aria-pressed', 'false');
      if (button.dataset.previewLabel) button.textContent = button.dataset.previewLabel;
    });
  }

  function playPreview(url, pid, button) {
    if (!url) return;
    if (musicPlayingId === pid) {
      stopMusicAudio();
      return;
    }
    stopMusicAudio();
    musicAudio = new Audio(url);
    musicPlayingId = pid;
    button.classList.add('is-playing');
    button.setAttribute('aria-pressed', 'true');
    if (button.dataset.previewLabel) button.textContent = '⏸ 停止';
    musicAudio.addEventListener('ended', stopMusicAudio);
    musicAudio.play().catch(function () { stopMusicAudio(); });
  }

  /* ---------------- 首屏预热与「已展示」记录 ---------------- */

  const MUSIC_START_KEY = 'life.music.startPage';
  const MUSIC_SEEN_KEY = 'life.music.seen';
  const MUSIC_SEEN_LIMIT = 4000;
  let seenTracks = null;
  let seenTracksTimer = 0;
  let musicWarmPage = 0;
  let musicWarmPool = null;

  function loadSeenTracks() {
    if (seenTracks) return seenTracks;
    seenTracks = new Set();
    try {
      const raw = JSON.parse(localStorage.getItem(MUSIC_SEEN_KEY) || '[]');
      if (Array.isArray(raw)) {
        raw.forEach(function (key) {
          if (typeof key === 'string' && key) seenTracks.add(key);
        });
      }
    } catch (error) {
      /* 隐私模式或脏数据：从空集合开始 */
    }
    return seenTracks;
  }

  function saveSeenTracks() {
    if (!seenTracks) return;
    clearTimeout(seenTracksTimer);
    seenTracksTimer = setTimeout(function () {
      try {
        let list = Array.from(seenTracks);
        if (list.length > MUSIC_SEEN_LIMIT) list = list.slice(list.length - MUSIC_SEEN_LIMIT);
        localStorage.setItem(MUSIC_SEEN_KEY, JSON.stringify(list));
      } catch (error) {
        /* 存储满或隐私模式：本次会话内仍然有效 */
      }
    }, 120);
  }

  function trackSeen(item) {
    return !!item && loadSeenTracks().has(trackKeyOf(item));
  }

  function rememberTrack(item) {
    const key = trackKeyOf(item);
    if (!key) return false;
    const set = loadSeenTracks();
    if (set.has(key)) return false;
    set.add(key);
    saveSeenTracks();
    return true;
  }

  function lastMusicStartPage() {
    try { return Number(localStorage.getItem(MUSIC_START_KEY)) || 0; } catch (error) { return 0; }
  }

  function randomMusicStartPage() {
    const span = MusicSource.maxPage();
    let page = 2 + Math.floor(Math.random() * (span - 1));
    if (page === lastMusicStartPage()) page = page >= span ? 2 : page + 1;
    try { localStorage.setItem(MUSIC_START_KEY, String(page)); } catch (error) { /* 隐私模式 */ }
    return page;
  }

  function takeMusicStart() {
    if (musicWarmPage > 1 && musicWarmPool) {
      const start = { page: musicWarmPage, pool: musicWarmPool };
      musicWarmPage = 0;
      musicWarmPool = null;
      return start;
    }
    musicWarmPage = 0;
    musicWarmPool = null;
    return { page: randomMusicStartPage(), pool: null };
  }

  let musicWarmed = false;
  function warmMusicLibrary() {
    if (musicWarmed) return;
    musicWarmed = true;
    const start = function () {
      MusicSource.online().then(function (ok) {
        if (!ok) {
          musicWarmed = false;
          return;
        }
        musicWarmPool = MusicSource.pickPool('全部', '全部');
        musicWarmPage = randomMusicStartPage();
        MusicSource.warm(musicWarmPool, musicWarmPage).then(function (warmed) {
          if (!warmed) {
            musicWarmed = false;
            musicWarmPage = 0;
            musicWarmPool = null;
          }
        });
      });
    };
    if ('requestIdleCallback' in window) requestIdleCallback(start, { timeout: 2500 });
    else setTimeout(start, 800);
  }

  /* ---------------- 月 / 年页面的音乐入口 ---------------- */

  function musicArchive(year, month) {
    const prefix = month ? year + '-' + pad2(month) : year + '-';
    return uniqueTracks(musicList('listened')).filter(function (item) {
      return typeof item.added === 'string' && item.added.indexOf(prefix) === 0;
    }).sort(function (a, b) {
      return String(b.added || '').localeCompare(String(a.added || '')) ||
        String(a.title || '').localeCompare(String(b.title || ''), 'zh-Hans-CN');
    });
  }

  function musicEntryMarkup(scope, year, month) {
    const count = musicArchive(year, month).length;
    const label = scope === 'month' ? '本月听过的音乐' : '本年听过的音乐';
    return '<button type="button" class="expense-entry film-entry music-entry' +
      (count ? ' has-movies' : '') + '" data-music-open data-music-scope="' + scope +
      '" aria-haspopup="dialog" title="' + label + ' · ' + count + ' 首 · 查看' +
      '" aria-label="' + label + '，' + count + ' 首，查看">' + MUSIC_ICON + '</button>';
  }

  function wireMusicEntry(year, month, day) {
    const button = app.querySelector('[data-music-open]');
    if (!button) return;
    button.addEventListener('click', function () {
      openMusicModal(year, month, day, button.dataset.musicScope || '');
    });
    warmMusicLibrary();
  }

  /* ---------------- 歌曲详情 ---------------- */

  const MUSIC_DETAIL_SHELL =
    '<div class="movie-detail music-detail" id="music-detail" hidden>' +
    '<div class="detail-bar"><button type="button" class="detail-back" data-detail-close>← 返回</button>' +
    '<a class="detail-source" href="https://music.apple.com/" target="_blank" rel="noopener noreferrer" ' +
    'aria-label="在 Apple Music 打开这个条目"></a></div>' +
    '<div class="detail-body" id="music-detail-body"></div>' +
    '</div>';

  function renderMusicBadge(detailEl, id, title) {
    const link = detailEl.querySelector('.detail-source');
    if (!link) return;
    link.href = MusicSource.pageUrl(id);
    link.setAttribute('aria-label', '在 Apple Music 打开《' + (title || id) + '》的条目页');
    link.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true">' +
      '<rect width="24" height="24" rx="6" fill="#fa2d48"/>' +
      '<path d="M10 17.6V8.2l7-1.5v9" fill="none" stroke="#fff" stroke-width="1.6" ' +
      'stroke-linecap="round" stroke-linejoin="round"/>' +
      '<circle cx="8.2" cy="17.6" r="1.9" fill="#fff"/>' +
      '<circle cx="15.2" cy="16.1" r="1.9" fill="#fff"/></svg>';
  }

  function openMusicFiche(ui, id, title) {
    if (!id) return;
    stopMusicAudio();
    const detail = ui.detail;
    const detailBody = ui.detailBody;
    detail.hidden = false;
    detailBody.innerHTML = '<div class="detail-loading">' +
      '<span class="detail-spinner"></span><span>正在读取歌曲资料…</span></div>';
    const back = ui.overlay.querySelector('.detail-back');
    if (back) back.focus();
    renderMusicBadge(detail, id, title);
    MusicSource.detail(id).then(function (track) {
      if (!track || detail.hidden) return;
      renderMusicBadge(detail, track.id, track.title);
      if (ui.remember) ui.remember(track);
      const duration = durationText(track.duration);
      const release = String(track.releaseDate || '').slice(0, 10);
      const releaseLabel = /^\d{4}-\d{2}-\d{2}$/.test(release)
        ? (function () {
          const parts = release.split('-');
          return Number(parts[0]) + ' 年 ' + Number(parts[1]) + ' 月 ' + Number(parts[2]) + ' 日';
        })()
        : '';
      const fact = function (label, valueHtml) {
        return valueHtml
          ? '<div class="fact-row"><dt>' + esc(label) + '</dt><dd>' + valueHtml + '</dd></div>'
          : '';
      };
      const price = track.price && track.currency
        ? track.price + ' ' + esc(track.currency) + '（专辑）' : '';
      const position = track.trackNumber
        ? '第 ' + track.trackNumber + ' 首' + (track.trackCount ? ' / 共 ' + track.trackCount + ' 首' : '')
        : '';
      const facts =
        fact('专辑', esc(track.album || '')) +
        fact('发行日期', esc(releaseLabel || track.year || '')) +
        fact('时长', esc(duration)) +
        fact('专辑位置', esc(position)) +
        fact('流派', esc((track.genres || []).join(' / '))) +
        fact('曲库地区', esc((track.regions || []).join(' / '))) +
        fact('专辑价格', price) +
        fact('内容分级', track.explicit ? 'Explicit（含成人内容）' : '');
      const tracks = (track.tracks || []).slice(0, 60);
      const trackRows = tracks.map(function (row) {
        const current = row.id === track.id;
        return '<li class="track-row' + (current ? ' is-current' : '') + '">' +
          '<span class="track-no">' + (row.number || '') + '</span>' +
          '<button type="button" class="track-name" data-open="' + esc(row.id) +
          '" data-title="' + esc(row.title) + '">' + esc(row.title) + '</button>' +
          '<span class="track-time">' + esc(durationText(row.duration)) + '</span>' +
          (row.preview
            ? '<button type="button" class="track-play" data-preview="' + esc(row.preview) +
              '" data-pid="' + esc(row.id) + '" data-preview-label="▶" aria-pressed="false" ' +
              'aria-label="试听《' + esc(row.title) + '》30 秒片段">▶</button>'
            : '<span class="track-play is-empty"></span>') +
          '</li>';
      }).join('');
      detailBody.innerHTML =
        '<article class="movie-fiche music-fiche">' +
        '<header class="fiche-hero' + (track.cover ? '' : ' is-plain') + '">' +
        (track.cover
          ? '<div class="fiche-shot-wrap" aria-hidden="true"><div class="fiche-shot-fill" style="background-image:url(' +
            esc(track.cover) + ')"></div><div class="fiche-shot" style="background-image:url(' +
            esc(track.cover) + ')"></div></div>'
          : '') +
        '<div class="fiche-veil" aria-hidden="true"></div>' +
        '<div class="fiche-hero-inner">' +
        '<div class="fiche-posterbox">' +
        (track.cover
          ? '<img class="fiche-poster" src="' + esc(track.cover) + '" alt="《' +
            esc(track.title) + '》封面" decoding="async">'
          : '<div class="fiche-poster is-plain">' + esc(track.title.slice(0, 4)) + '</div>') +
        '</div>' +
        '<div class="fiche-info">' +
        '<p class="fiche-kicker">Apple Music 曲库' +
        (track.year ? ' · ' + esc(track.year) : '') + '</p>' +
        '<h2 class="fiche-title">' + esc(track.title) + '</h2>' +
        (track.artist ? '<p class="fiche-original">' + esc(track.artist) + '</p>' : '') +
        '<p class="fiche-meta">' +
        esc([track.album, duration, releaseLabel].filter(Boolean).join(' · ')) + '</p>' +
        ((track.genres || []).length
          ? '<div class="fiche-tags">' + track.genres.map(function (name) {
            return '<span class="fiche-tag">' + esc(name) + '</span>';
          }).join('') + '</div>'
          : '') +
        '<div class="fiche-foot">' +
        (track.preview
          ? '<button type="button" class="preview-btn" data-preview="' + esc(track.preview) +
            '" data-pid="' + esc(track.id) + '" data-preview-label="▶ 试听 30 秒" ' +
            'aria-pressed="false">▶ 试听 30 秒</button>'
          : '') +
        '<div class="movie-marks fiche-marks">' + musicMarkButton('wish', track, '想听') +
        musicMarkButton('listened', track, '听过') + '</div>' +
        '</div></div></div></header>' +
        '<div class="fiche-body">' +
        '<div class="fiche-main">' +
        (trackRows
          ? '<section class="fiche-section">' +
            '<h3 class="fiche-label">专辑曲目' +
            (track.album ? ' · ' + esc(track.album) : '') + '</h3>' +
            '<ul class="track-list">' + trackRows + '</ul></section>'
          : '<section class="fiche-section"><p class="fiche-overview">这张专辑暂时没有曲目资料。</p></section>') +
        '</div>' +
        '<aside class="fiche-side">' +
        (facts
          ? '<section class="fact-card"><h3 class="fact-title">歌曲资料</h3>' +
            '<dl class="fact-list">' + facts + '</dl></section>'
          : '') +
        '<div class="fiche-links">' +
        '<a class="btn btn-primary fiche-link" href="' +
        esc(track.external || MusicSource.pageUrl(track.id)) +
        '" target="_blank" rel="noopener noreferrer">在 Apple Music 查看 ↗</a>' +
        '</div></aside></div></article>';
    }).catch(function (error) {
      if (detail.hidden) return;
      detailBody.innerHTML = '<div class="detail-loading"><span>' +
        esc(error && error.message ? error.message : '歌曲资料读取失败') +
        '</span></div>';
    });
  }

  /* ---------------- 本地音乐详情页 ----------------
   * 与在线曲库同一套 fiche 版式：大封面 + 资料卡 + 专辑曲目。
   * 已匹配 Apple 曲库（itunes id）时补齐发行日期 / 流派 / 曲目表 / 30 秒试听；
   * 未匹配时展示本地标签资料，并提供「重新匹配曲库」。整曲播放走本地引擎。 */

  function localSizeText(bytes) {
    const value = Number(bytes) || 0;
    if (!value) return '';
    if (value >= 1073741824) return (value / 1073741824).toFixed(1) + ' GB';
    if (value >= 1048576) return (value / 1048576).toFixed(1) + ' MB';
    return Math.max(1, Math.round(value / 1024)) + ' KB';
  }

  function openLocalMusicFiche(ui, item) {
    if (!item || !item.hash) return;
    stopMusicAudio();
    const detail = ui.detail;
    const detailBody = ui.detailBody;
    detail.hidden = false;
    detailBody.innerHTML = '<div class="detail-loading">' +
      '<span class="detail-spinner"></span><span>正在读取歌曲资料…</span></div>';
    const back = ui.overlay.querySelector('.detail-back');
    if (back) back.focus();
    const badge = detail.querySelector('.detail-source');
    if (badge) badge.hidden = !item.itunes;
    if (item.itunes) renderMusicBadge(detail, item.itunes, item.title);

    const appleTask = item.itunes
      ? MusicSource.detail(item.itunes).catch(function () { return null; })
      : Promise.resolve(null);
    const coverTask = window.MusicLocal
      ? MusicLocal.coverSrc(item).catch(function () { return null; })
      : Promise.resolve(item.coverUrl || null);

    Promise.all([appleTask, coverTask]).then(function (results) {
      if (detail.hidden) return;
      const track = results[0];
      const cover = results[1] || (track ? track.cover : '') || item.coverUrl || '';
      if (track) {
        if (badge) badge.hidden = false;
        renderMusicBadge(detail, track.id, track.title);
        if (ui.remember) ui.remember(track);
      }
      const duration = durationText(item.duration || (track && track.duration) || 0);
      const album = (track && track.album) || item.album || '';
      const year = (track && track.year) || item.year || '';
      const genres = (item.genres || []).length ? item.genres : (track ? track.genres || [] : []);
      const release = track ? String(track.releaseDate || '').slice(0, 10) : '';
      const releaseLabel = /^\d{4}-\d{2}-\d{2}$/.test(release)
        ? (function () {
          const parts = release.split('-');
          return Number(parts[0]) + ' 年 ' + Number(parts[1]) + ' 月 ' + Number(parts[2]) + ' 日';
        })()
        : '';
      const fact = function (label, valueHtml) {
        return valueHtml
          ? '<div class="fact-row"><dt>' + esc(label) + '</dt><dd>' + valueHtml + '</dd></div>'
          : '';
      };
      const markTrack = track || {
        id: item.itunes || '', title: item.title, artist: item.artist,
        album: album, year: year, duration: item.duration,
        cover: item.coverUrl || '', genres: genres, regions: item.regions || []
      };
      const facts =
        fact('专辑', esc(album)) +
        fact('发行日期', esc(releaseLabel || year)) +
        fact('时长', esc(duration)) +
        fact('流派', esc(genres.join(' / '))) +
        fact('曲库地区', esc((item.regions || []).join(' / '))) +
        fact('音频格式', esc(String(item.ext || '').toUpperCase())) +
        fact('文件大小', esc(localSizeText(item.size))) +
        fact('加入日期', esc(item.added || '')) +
        fact('存储位置', esc('本机「' + (window.MusicLocal ? MusicLocal.dirName() : '') + '」'));
      const tracks = track ? (track.tracks || []).slice(0, 60) : [];
      const trackRows = tracks.map(function (row) {
        const current = track && row.id === track.id;
        return '<li class="track-row' + (current ? ' is-current' : '') + '">' +
          '<span class="track-no">' + (row.number || '') + '</span>' +
          '<button type="button" class="track-name" data-open="' + esc(row.id) +
          '" data-title="' + esc(row.title) + '">' + esc(row.title) + '</button>' +
          '<span class="track-time">' + esc(durationText(row.duration)) + '</span>' +
          (row.preview
            ? '<button type="button" class="track-play" data-preview="' + esc(row.preview) +
              '" data-pid="' + esc(row.id) + '" data-preview-label="▶" aria-pressed="false" ' +
              'aria-label="试听《' + esc(row.title) + '》30 秒片段">▶</button>'
            : '<span class="track-play is-empty"></span>') +
          '</li>';
      }).join('');
      const mainSection = trackRows
        ? '<section class="fiche-section">' +
          '<h3 class="fiche-label">专辑曲目' + (album ? ' · ' + esc(album) : '') + '</h3>' +
          '<ul class="track-list">' + trackRows + '</ul></section>'
        : '<section class="fiche-section"><p class="fiche-overview">' +
          (item.itunes
            ? '这张专辑暂时没有曲目资料。'
            : '还没有匹配到 Apple 曲库条目，匹配后可补齐封面、发行资料与专辑曲目。') +
          '</p>' +
          (item.itunes ? '' :
            '<button type="button" class="btn btn-sm" data-local-rematch="' + esc(item.hash) +
            '">重新匹配曲库</button>') +
          '</section>';
      detailBody.innerHTML =
        '<article class="movie-fiche music-fiche local-fiche">' +
        '<header class="fiche-hero' + (cover ? '' : ' is-plain') + '">' +
        (cover
          ? '<div class="fiche-shot-wrap" aria-hidden="true"><div class="fiche-shot-fill" style="background-image:url(' +
            esc(cover) + ')"></div><div class="fiche-shot" style="background-image:url(' +
            esc(cover) + ')"></div></div>'
          : '') +
        '<div class="fiche-veil" aria-hidden="true"></div>' +
        '<div class="fiche-hero-inner">' +
        '<div class="fiche-posterbox">' +
        (cover
          ? '<img class="fiche-poster" src="' + esc(cover) + '" alt="《' +
            esc(item.title) + '》封面" decoding="async">'
          : '<div class="fiche-poster is-plain">' + esc(item.title.slice(0, 4)) + '</div>') +
        '</div>' +
        '<div class="fiche-info">' +
        '<p class="fiche-kicker">本地音乐库' + (year ? ' · ' + esc(year) : '') + '</p>' +
        '<h2 class="fiche-title">' + esc(item.title) + '</h2>' +
        (item.artist ? '<p class="fiche-original">' + esc(item.artist) + '</p>' : '') +
        '<p class="fiche-meta">' +
        esc([album, duration, item.added ? item.added + ' 导入' : ''].filter(Boolean).join(' · ')) + '</p>' +
        (genres.length
          ? '<div class="fiche-tags">' + genres.map(function (name) {
            return '<span class="fiche-tag">' + esc(name) + '</span>';
          }).join('') + '</div>'
          : '') +
        '<div class="fiche-foot">' +
        (function () {
          const cur = window.MusicLocal && MusicLocal.currentItem();
          const active = cur && cur.hash === item.hash && MusicLocal.player.playing;
          return '<button type="button" class="preview-btn is-primary" data-local-play-full="' + esc(item.hash) +
            '" aria-pressed="' + !!active + '" aria-label="' + (active ? '暂停' : '整曲播放') +
            '《' + esc(item.title) + '》">' + (active ? '⏸ 暂停' : '▶ 播放整曲') + '</button>';
        })() +
        (track && track.preview
          ? '<button type="button" class="preview-btn" data-preview="' + esc(track.preview) +
            '" data-pid="' + esc(track.id) + '" data-preview-label="▶ 试听 30 秒" ' +
            'aria-pressed="false">▶ 试听 30 秒</button>'
          : '') +
        '<div class="movie-marks fiche-marks">' + musicMarkButton('wish', markTrack, '想听') +
        musicMarkButton('listened', markTrack, '听过') + '</div>' +
        '</div></div></div></header>' +
        '<div class="fiche-body">' +
        '<div class="fiche-main">' + mainSection + '</div>' +
        '<aside class="fiche-side">' +
        '<section class="fact-card"><h3 class="fact-title">歌曲资料</h3>' +
        '<dl class="fact-list">' + facts + '</dl></section>' +
        (item.itunes
          ? '<div class="fiche-links">' +
            '<a class="btn btn-primary fiche-link" href="' +
            esc((track && track.external) || MusicSource.pageUrl(item.itunes)) +
            '" target="_blank" rel="noopener noreferrer">在 Apple Music 查看 ↗</a></div>'
          : '') +
        '</aside></div></article>';
    }).catch(function () {
      if (detail.hidden) return;
      detailBody.innerHTML = '<div class="detail-loading"><span>歌曲资料读取失败</span></div>';
    });
  }

  /* 详情页「播放整曲 / 暂停」跟随引擎状态就地更新（不重渲染整页）。 */
  function syncFichePlayButton() {
    if (!window.MusicLocal) return;
    const btn = document.querySelector('[data-local-play-full]');
    if (!btn) return;
    const cur = MusicLocal.currentItem();
    const active = cur && cur.hash === btn.dataset.localPlayFull && MusicLocal.player.playing;
    const label = active ? '⏸ 暂停' : '▶ 播放整曲';
    if (btn.textContent !== label) {
      btn.textContent = label;
      btn.setAttribute('aria-pressed', String(!!active));
    }
  }

  /* ---------------- 月 / 年「听过」归档 ---------------- */

  function openMusicArchive(year, month, scope) {
    if (document.querySelector('.expense-modal')) return;
    if (dedupeMusic()) markDirty();
    const title = scope === 'month' ? '本月听过的音乐' : '本年听过的音乐';
    const empty = scope === 'month'
      ? '这个月还没有标记听过的音乐。' : '这一年还没有标记听过的音乐。';
    const known = {};

    const overlay = document.createElement('div');
    overlay.className = 'expense-modal movie-modal music-modal movie-archive';
    overlay.__hkClose = close;
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'music-title');
    overlay.innerHTML =
      '<div class="expense-sheet movie-sheet">' +
      '<div class="movie-head"><div class="movie-head-title">' +
      '<h2 id="music-title">' + title +
      '<span class="movie-count" data-music-count>0 首</span></h2>' +
      '</div><div class="movie-head-actions">' +
      '<button type="button" class="expense-close movie-close" aria-label="关闭">×</button>' +
      '</div></div>' +
      '<div class="movie-scroll" id="music-scroll">' +
      '<div class="movie-grid" id="music-archive-grid"></div></div>' +
      MUSIC_DETAIL_SHELL +
      '</div>';
    document.body.appendChild(overlay);
    document.body.classList.add('modal-open');

    const grid = overlay.querySelector('#music-archive-grid');
    const closeButton = overlay.querySelector('.movie-close');
    const detail = overlay.querySelector('#music-detail');
    const detailBody = overlay.querySelector('#music-detail-body');
    const ui = {
      overlay: overlay,
      detail: detail,
      detailBody: detailBody,
      remember: function (track) { known[track.id] = track; }
    };

    function archiveCard(item) {
      const cover = item.cover ? MusicSource.poster(item.cover) : '';
      const name = item.title || '';
      const open = ' data-open="' + esc(item.id) + '" data-title="' + esc(name) + '"';
      return '<article class="movie-card">' +
        '<button type="button" class="movie-poster' + (cover ? '' : ' is-plain') + '"' + open +
        ' aria-label="查看《' + esc(name) + '》的详情">' +
        (cover
          ? '<img class="movie-poster-img" src="' + esc(cover) + '" alt="" loading="lazy" decoding="async">'
          : '') +
        '<span class="movie-poster-fallback">' + esc(name.slice(0, 4)) + '</span>' +
        '</button>' +
        '<div class="movie-body"><h3 class="movie-name">' +
        '<button type="button" class="movie-name-btn"' + open + '>' + esc(name) + '</button>' +
        '</h3>' +
        (item.artist ? '<p class="movie-meta">' + esc(item.artist) + '</p>' : '') +
        '</div></article>';
    }

    function render() {
      const list = musicArchive(year, month);
      grid.innerHTML = list.length
        ? list.map(archiveCard).join('')
        : '<p class="movie-empty">' + empty + '</p>';
      const count = overlay.querySelector('[data-music-count]');
      if (count) count.textContent = list.length + ' 首';
    }

    function closeDetailView() {
      stopMusicAudio();
      detail.hidden = true;
      detailBody.innerHTML = '';
    }

    function close() {
      if (!overlay.isConnected) return;
      stopMusicAudio();
      overlay.remove();
      document.body.classList.remove('modal-open');
      document.removeEventListener('keydown', onKey);
      if (musicLibraryRefresh === render) musicLibraryRefresh = null;
      refreshMusicEntry();
      const entry = app.querySelector('[data-music-open]');
      if (entry) entry.focus();
    }

    function onKey(event) {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      if (!detail.hidden) closeDetailView();
      else close();
    }

    function syncMarks(track) {
      Array.prototype.forEach.call(detailBody.querySelectorAll('[data-mark]'), function (button) {
        const on = musicIsIn(button.dataset.mark, track);
        button.classList.toggle('is-on', on);
        button.setAttribute('aria-pressed', String(on));
        button.textContent = (on ? '✓' : '＋') + ' ' + musicMarkLabel(button.dataset.mark);
      });
    }

    overlay.addEventListener('click', function (event) {
      if (event.target === overlay) {
        close();
        return;
      }
      if (event.target.closest('.movie-close')) {
        if (!detail.hidden) closeDetailView();
        else close();
        return;
      }
      if (event.target.closest('[data-detail-close]')) {
        closeDetailView();
        return;
      }
      const preview = event.target.closest('[data-preview]');
      if (preview) {
        playPreview(preview.dataset.preview, preview.dataset.pid, preview);
        return;
      }
      const mark = event.target.closest('[data-mark]');
      if (mark) {
        const id = mark.dataset.id;
        const track = known[id] || findMusic('listened', id) || findMusic('wish', id) || {
          id: id,
          title: mark.dataset.title || '',
          artist: mark.dataset.artist || '',
          year: mark.dataset.year || ''
        };
        if (!track) return;
        toggleMusic(mark.dataset.mark, track);
        dedupeMusic();
        markDirty();
        syncMarks(track);
        render();
        refreshMusicEntry();
        return;
      }
      const open = event.target.closest('[data-open]');
      if (open) openMusicFiche(ui, open.dataset.open, open.dataset.title);
    });

    overlay.addEventListener('error', function (event) {
      const img = event.target;
      if (!img || img.tagName !== 'IMG') return;
      img.classList.add('is-broken');
      const poster = img.closest('.movie-poster');
      if (poster) poster.classList.add('is-plain');
    }, true);

    document.addEventListener('keydown', onKey);
    musicLibraryRefresh = render;
    render();
    closeButton.focus();
  }

  /* ---------------- 音乐主弹层 ---------------- */

  function openMusicModal(year, month, day, scope) {
    if (document.querySelector('.expense-modal')) return;
    if (scope === 'month' || scope === 'year') {
      openMusicArchive(year, month, scope);
      return;
    }
    if (dedupeMusic()) markDirty();
    const filters = {
      genre: '全部', region: '全部', decade: '全部', duration: '全部',
      sort: 'default', query: ''
    };
    const feed = {
      online: null,
      items: [],
      known: {},
      shown: {},
      page: 1,
      totalPages: 0,
      hasMore: true,
      loading: false,
      token: 0,
      error: '',
      note: '',
      pool: null,
      wrapped: false
    };

    function isSaved(track) {
      if (!track) return false;
      return musicList('wish').concat(musicList('listened'))
        .some(function (entry) { return sameTrack(entry, track); });
    }

    function chipRow(attr, values, active) {
      return values.map(function (value) {
        const on = value === active;
        return '<button type="button" class="filter-chip' + (on ? ' is-active' : '') +
          '" data-' + attr + '="' + esc(value) + '" aria-pressed="' + on + '">' + esc(value) + '</button>';
      }).join('');
    }

    function filterPayload() {
      const decade = MOVIE_DECADES.filter(function (item) {
        return item.label === filters.decade;
      })[0] || {};
      return {
        genre: filters.genre === '全部' ? '' : filters.genre,
        region: filters.region === '全部' ? '' : filters.region,
        from: decade.from,
        to: decade.to,
        duration: DURATION_RANGE[filters.duration] || null
      };
    }

    function requestPage() {
      if (feed.online !== true) {
        return Promise.resolve({ items: [], hasMore: false, offline: true });
      }
      const keyword = filters.query.trim();
      if (!keyword && feed.page <= 1) {
        feed.page = pickFreshPage(feed.totalPages, true);
      }
      const payload = Object.assign(filterPayload(), { page: feed.page });
      if (keyword) {
        payload.q = keyword;
        return MusicSource.search(payload);
      }
      if (!feed.pool) feed.pool = MusicSource.pickPool(payload.genre, payload.region);
      payload.pool = feed.pool;
      return MusicSource.discover(payload);
    }

    // 封面按卡片宽度选尺寸：手机两列时 200 足够，桌面大图 600。
    function coverSrcset(src) {
      const hit = /^(https:\/\/\S+\/)(\d+)x\2bb\.(jpg|png)$/.exec(src);
      if (!hit) return '';
      return hit[1] + '200x200bb.' + hit[3] + ' 200w, ' + hit[1] + '300x300bb.' + hit[3] +
        ' 300w, ' + hit[1] + '600x600bb.' + hit[3] + ' 600w';
    }

    function cardMarkup(track, priority) {
      const id = track.id;
      const cover = track.cover ? MusicSource.poster(track.cover) : '';
      const srcset = coverSrcset(cover);
      const line = [track.artist, track.year].filter(Boolean).join(' · ');
      return '<article class="movie-card">' +
        '<button type="button" class="movie-poster' + (cover ? '' : ' is-plain') +
        '" data-open="' + esc(id) + '" data-title="' + esc(track.title) +
        '" aria-label="查看《' + esc(track.title) + '》的详情">' +
        (cover
          ? '<img class="movie-poster-img" src="' + esc(cover) + '"' +
            (srcset ? ' srcset="' + esc(srcset) + '" sizes="(max-width: 480px) 44vw, (max-width: 860px) 30vw, 200px"' : '') +
            ' width="300" height="300" alt="" loading="' + (priority ? 'eager' : 'lazy') + '"' +
            (priority ? ' fetchpriority="high"' : '') +
            ' decoding="async">'
          : '') +
        '<span class="movie-poster-fallback">' + esc(track.title.slice(0, 4)) + '</span>' +
        (track.duration ? '<span class="movie-score">' + esc(durationText(track.duration)) + '</span>' : '') +
        '</button>' +
        '<div class="movie-body"><h3 class="movie-name">' +
        '<button type="button" class="movie-name-btn" data-open="' + esc(id) +
        '" data-title="' + esc(track.title) + '">' + esc(track.title) + '</button></h3>' +
        (line ? '<p class="movie-meta">' + esc(line) + '</p>' : '') +
        '<div class="movie-marks">' + musicMarkButton('wish', track, '想听') +
        musicMarkButton('listened', track, '听过') + '</div></div></article>';
    }

    function closeDetail() {
      stopMusicAudio();
      detail.hidden = true;
      detailBody.innerHTML = '';
    }

    const overlay = document.createElement('div');
    overlay.className = 'expense-modal movie-modal music-modal';
    overlay.__hkClose = close;
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'music-title');
    overlay.innerHTML =
      '<div class="expense-sheet movie-sheet">' +
      '<div class="movie-head"><div class="movie-head-title">' +
      '<p class="eyebrow">音乐</p>' +
      '<h2 id="music-title">今天想听点什么？</h2>' +
      '<p class="sub">' + year + ' 年 ' + month + ' 月 ' + day + ' 日' +
      '<span id="music-source-note" hidden></span></p>' +
      '</div><div class="movie-head-actions">' +
      '<button type="button" class="collection-entry" data-lib="wish" aria-pressed="false" ' +
      'aria-label="想听的音乐"><span class="collection-text">想听的音乐</span>' +
      '<span class="collection-short">想听</span> <b data-lib-count="wish">0</b></button>' +
      '<button type="button" class="collection-entry" data-lib="listened" aria-pressed="false" ' +
      'aria-label="听过的音乐"><span class="collection-text">听过的音乐</span>' +
      '<span class="collection-short">听过</span> <b data-lib-count="listened">0</b></button>' +
      '<button type="button" class="collection-entry" data-lib="local" aria-pressed="false" ' +
      'aria-label="本地音乐"><span class="collection-text">本地音乐</span>' +
      '<span class="collection-short">本地</span> <b data-lib-count="local">0</b></button>' +
      '<button type="button" class="collection-entry player-entry" data-player-open hidden ' +
      'aria-label="打开正在播放">♪ 播放中</button>' +
      '<button type="button" class="expense-close movie-close" aria-label="关闭音乐">×</button>' +
      '</div></div>' +
      '<div class="movie-scroll" id="music-scroll">' +
      '<div class="movie-controls">' +
      '<div class="movie-toolbar">' +
      '<label class="movie-search"><svg viewBox="0 0 24 24" aria-hidden="true">' +
      '<circle cx="11" cy="11" r="6.4"/><path d="m16 16 4 4"/></svg>' +
      '<input id="music-search" type="search" placeholder="搜索歌名、歌手、专辑" autocomplete="off" enterkeyhint="search" aria-label="搜索音乐">' +
      '</label>' +
      '<label class="movie-sort"><span>排序</span><select id="music-sort" aria-label="排序方式">' +
      MUSIC_FEED_SORTS.map(function (item) {
        return '<option value="' + esc(item.value) + '">' + esc(item.label) + '</option>';
      }).join('') +
      '</select></label>' +
      '<button type="button" class="movie-shuffle" id="music-shuffle" title="换一批音乐">' +
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2.3 5.6"/>' +
      '<path d="M20 5v6h-6"/></svg>换一批</button></div>' +
      '<div class="movie-filters">' +
      '<div class="filter-row"><span class="filter-label">类型</span><div class="filter-chips">' +
      chipRow('genre', MUSIC_GENRES, '全部') + '</div></div>' +
      '<div class="filter-row"><span class="filter-label">地区</span><div class="filter-chips">' +
      chipRow('region', MUSIC_REGIONS, '全部') + '</div></div>' +
      '<div class="filter-row"><span class="filter-label">年代</span><div class="filter-chips">' +
      chipRow('decade', MOVIE_DECADES.map(function (item) { return item.label; }), '全部') +
      '</div></div>' +
      '<div class="filter-row"><span class="filter-label">时长</span><div class="filter-chips">' +
      chipRow('duration', MUSIC_DURATIONS, '全部') + '</div></div></div></div>' +
      '<p class="movie-count" id="music-count" role="status" aria-live="polite"></p>' +
      '<div class="movie-find" id="music-find">' +
      '<div class="movie-grid" id="music-grid"></div>' +
      '<div class="movie-foot"><button type="button" class="movie-more" id="music-more" hidden>加载中…</button></div>' +
      '</div>' +
      '<div class="movie-library" id="music-library" hidden></div>' +
      '</div>' +
      '</div>' +
      MUSIC_DETAIL_SHELL +
      '</div>';
    document.body.appendChild(overlay);
    document.body.classList.add('modal-open');

    const scrollEl = overlay.querySelector('#music-scroll');
    const grid = overlay.querySelector('#music-grid');
    const countEl = overlay.querySelector('#music-count');
    const moreButton = overlay.querySelector('#music-more');
    const findEl = overlay.querySelector('#music-find');
    const libraryEl = overlay.querySelector('#music-library');
    const sourceNote = overlay.querySelector('#music-source-note');
    const searchInput = overlay.querySelector('#music-search');
    const sortSelect = overlay.querySelector('#music-sort');
    const shuffleButton = overlay.querySelector('#music-shuffle');
    const closeButton = overlay.querySelector('.movie-close');
    const detail = overlay.querySelector('#music-detail');
    const detailBody = overlay.querySelector('#music-detail-body');
    let libraryKind = null;
    const detailUi = {
      overlay: overlay,
      detail: detail,
      detailBody: detailBody,
      remember: function (track) {
        feed.known[track.id] = track;
      }
    };
    renderLibraryButtons();

    function renderLibraryButtons() {
      const counts = musicCounts();
      counts.local = localMusicList().length;
      Array.prototype.forEach.call(overlay.querySelectorAll('[data-lib]'), function (button) {
        const kind = button.dataset.lib;
        const count = counts[kind] || 0;
        const on = libraryKind === kind;
        button.classList.toggle('is-active', on);
        button.setAttribute('aria-pressed', String(on));
        const badge = button.querySelector('[data-lib-count]');
        if (badge) badge.textContent = String(count);
      });
      const playerEntry = overlay.querySelector('[data-player-open]');
      if (playerEntry) {
        playerEntry.hidden = !(window.MusicLocal && MusicLocal.currentItem());
      }
    }

    function updateSourceNote() {
      const state = MusicSource.state();
      if (sourceNote) {
        sourceNote.textContent = state.error ? ' · ' + state.error : '';
        sourceNote.hidden = !state.error;
      }
    }

    function libraryCard(item, priority) {
      const cover = item.cover ? MusicSource.poster(item.cover) : '';
      const srcset = coverSrcset(cover);
      return '<article class="movie-card">' +
        '<button type="button" class="movie-poster' + (cover ? '' : ' is-plain') +
        '" data-open="' + esc(item.id) + '" data-title="' + esc(item.title) +
        '" aria-label="查看《' + esc(item.title) + '》的详情">' +
        (cover
          ? '<img class="movie-poster-img" src="' + esc(cover) + '"' +
            (srcset ? ' srcset="' + esc(srcset) + '" sizes="(max-width: 480px) 44vw, (max-width: 860px) 30vw, 200px"' : '') +
            ' width="300" height="300" alt="" loading="' + (priority ? 'eager' : 'lazy') + '"' +
            (priority ? ' fetchpriority="high"' : '') +
            ' decoding="async">'
          : '') +
        '<span class="movie-poster-fallback">' + esc(item.title.slice(0, 4)) + '</span>' +
        (item.duration ? '<span class="movie-score">' + esc(durationText(item.duration)) + '</span>' : '') +
        '</button>' +
        '<div class="movie-body"><h3 class="movie-name">' +
        '<button type="button" class="movie-name-btn" data-open="' + esc(item.id) +
        '" data-title="' + esc(item.title) + '">' + esc(item.title) + '</button></h3>' +
        '<p class="movie-meta">' + esc([item.artist, item.year,
          item.added ? item.added + ' 收藏' : ''].filter(Boolean).join(' · ')) + '</p>' +
        '<div class="movie-marks">' + musicMarkButton('wish', item, '想听') +
        musicMarkButton('listened', item, '听过') + '</div>' +
        '<button type="button" class="movie-remove" data-remove="' + esc(item.id) +
        '" aria-label="从' + (libraryKind === 'wish' ? '想听的音乐' : '听过的音乐') +
        '移除《' + esc(item.title) + '》">移除</button></div></article>';
    }

    function filtersActive() {
      return filters.genre !== '全部' || filters.region !== '全部' ||
        filters.decade !== '全部' || filters.duration !== '全部' || !!filters.query.trim();
    }

    function localKeywordHit(item, needle) {
      const hay = [item.title, item.artist, item.album, item.year,
        (item.genres || []).join(' '), (item.regions || []).join(' '), item.id]
        .join(' ').toLowerCase();
      return hay.indexOf(needle) >= 0;
    }

    function libraryFiltered() {
      const needle = filters.query.trim().toLowerCase();
      const decade = MOVIE_DECADES.filter(function (item) {
        return item.label === filters.decade;
      })[0] || {};
      const range = DURATION_RANGE[filters.duration] || null;
      return musicList(libraryKind).filter(function (item) {
        if (!MusicSource.genreMatches(item, filters.genre)) return false;
        if (filters.region !== '全部' && (item.regions || []).indexOf(filters.region) < 0) return false;
        if (decade.from) {
          const year = Number(item.year);
          if (!year || year < decade.from || year > decade.to) return false;
        }
        if (range) {
          const value = Number(item.duration) || 0;
          if (value && (value < range.min || (range.max && value >= range.max))) return false;
        }
        if (needle && !localKeywordHit(item, needle)) return false;
        return true;
      });
    }

    function sortLibrary(list) {
      const sort = filters.sort;
      return list.sort(function (a, b) {
        if (sort === 'year') {
          return String(b.year || '').localeCompare(String(a.year || ''));
        }
        if (sort === 'title') {
          return String(a.title || '').localeCompare(String(b.title || ''), 'zh-Hans-CN');
        }
        if (sort === 'duration') {
          return (a.duration || Infinity) - (b.duration || Infinity);
        }
        return String(b.added || '').localeCompare(String(a.added || ''));
      });
    }

    function localViewOptions() {
      return {
        items: localMusicList(),
        query: filters.query,
        sort: filters.sort,
        onChanged: function () {
          markDirty();
          renderLibraryButtons();
          refreshMusicEntry();
          if (libraryKind === 'local') renderLibraryView();
        },
        onOpenDetail: function (item) {
          openLocalMusicFiche(detailUi, item);
        }
      };
    }

    function renderLibraryView() {
      if (!libraryKind) return;
      if (libraryKind === 'local') {
        if (window.MusicPlayerUI) MusicPlayerUI.renderLocalView(libraryEl, localViewOptions());
        return;
      }
      if (dedupeMusic()) {
        markDirty();
        renderLibraryButtons();
        refreshMusicEntry();
      }
      const all = musicList(libraryKind).slice();
      if (!all.length) {
        libraryEl.innerHTML = '<p class="movie-empty">' + (libraryKind === 'wish'
          ? '还没有想听的音乐 · 在上方点「＋ 想听」把歌存进来。'
          : '还没有听过的音乐 · 在上方点「＋ 听过」记录一下。') + '</p>';
        return;
      }
      const list = sortLibrary(libraryFiltered());
      libraryEl.innerHTML = list.length
        ? '<div class="movie-grid">' + list.map(function (item, index) {
          return libraryCard(item, index < 4);
        }).join('') + '</div>'
        : '<p class="movie-empty">没有符合条件的歌曲，换个关键词或筛选条件试试。</p>';
    }

    function applySortOptions() {
      const list = libraryKind ? MUSIC_LIBRARY_SORTS : MUSIC_FEED_SORTS;
      const values = list.map(function (item) { return item.value; });
      if (values.indexOf(filters.sort) < 0) filters.sort = list[0].value;
      sortSelect.innerHTML = list.map(function (item) {
        return '<option value="' + esc(item.value) + '">' + esc(item.label) + '</option>';
      }).join('');
      sortSelect.value = filters.sort;
      shuffleButton.hidden = !!libraryKind;
    }

    function openLibrary(kind) {
      libraryKind = kind;
      findEl.hidden = true;
      libraryEl.hidden = false;
      countEl.hidden = true;
      renderLibraryButtons();
      applySortOptions();
      // 本地库只用搜索/排序：流派等地区筛选是在线曲库的口径。
      const filtersBox = overlay.querySelector('.movie-filters');
      if (filtersBox) filtersBox.hidden = kind === 'local';
      renderLibraryView();
      // 本地库：后台补齐 Apple 曲库匹配（封面 / 专辑 / 流派），有增量才写回 MD。
      if (kind === 'local' && window.MusicLocal && MusicLocal.matchAll) {
        MusicLocal.matchAll(localMusicList(), null).then(function (changed) {
          if (!changed || !overlay.isConnected) return;
          markDirty();
          if (libraryKind === 'local') renderLibraryView();
        });
      }
      scrollEl.scrollTop = 0;
    }

    function closeLibrary() {
      libraryKind = null;
      libraryEl.hidden = true;
      findEl.hidden = false;
      renderLibraryButtons();
      applySortOptions();
      const filtersBox = overlay.querySelector('.movie-filters');
      if (filtersBox) filtersBox.hidden = false;
      countEl.hidden = false;
      if (!feed.items.length && !feed.loading) resetFeed(takeMusicStart());
      scrollEl.scrollTop = 0;
      renderStatus();
    }

    function syncMarks() {
      Array.prototype.forEach.call(overlay.querySelectorAll('[data-mark]'), function (button) {
        const track = {
          id: button.dataset.id,
          title: button.dataset.title,
          artist: button.dataset.artist,
          year: button.dataset.year
        };
        const on = musicIsIn(button.dataset.mark, track);
        button.classList.toggle('is-on', on);
        button.setAttribute('aria-pressed', String(on));
        button.textContent = (on ? '✓ ' : '＋ ') + musicMarkLabel(button.dataset.mark);
      });
    }

    function renderStatus() {
      if (libraryKind) {
        countEl.hidden = true;
        countEl.innerHTML = '';
        moreButton.hidden = true;
        return;
      }
      countEl.hidden = false;
      if (feed.error) {
        countEl.innerHTML = '<span class="movie-error">' + esc(feed.error) +
          '</span><button type="button" class="movie-retry" data-retry>重试</button>';
      } else if (feed.loading && !feed.items.length) {
        countEl.textContent = '正在加载曲库…';
      } else if (feed.online === null) {
        countEl.textContent = '正在连接曲库…';
      } else if (feed.online !== true) {
        countEl.innerHTML = '<span class="movie-offline">曲库没连上：' +
          esc(MusicSource.state().error || '网络异常') + '。</span>' +
          '<button type="button" class="movie-retry" data-start>重新检测</button>';
      } else if (!feed.items.length) {
        countEl.textContent = feed.note || '没有符合条件的音乐，换个筛选条件或关键词试试。';
      } else if (feed.note) {
        countEl.innerHTML = '<span class="movie-note">' + esc(feed.note) + '</span>';
      } else {
        countEl.hidden = true;
        countEl.innerHTML = '';
      }
      moreButton.hidden = !feed.hasMore || !!feed.error;
      moreButton.disabled = feed.loading;
      moreButton.textContent = '加载中…';
    }

    function skeleton() {
      grid.innerHTML = new Array(9).join('<div class="movie-skeleton" aria-hidden="true"></div>');
    }

    function clearSkeleton() {
      Array.prototype.forEach.call(grid.querySelectorAll('.movie-skeleton'), function (node) {
        node.remove();
      });
    }

    // 推荐流跳过「想听/听过」与任何会话里展示过的歌；整页被滤空就继续往下取。
    function fetchChunk(token, remaining, seen) {
      const used = seen || {};
      if (!seen) {
        feed.items.forEach(function (item) { used[item.id] = true; });
        grid.querySelectorAll('[data-open]').forEach(function (node) {
          used[node.getAttribute('data-open')] = true;
        });
      }
      return requestPage().then(function (page) {
        if (token !== feed.token) return { items: [], hasMore: false };
        const items = Array.isArray(page.items) ? page.items : [];
        items.forEach(function (item) {
          if (item && item.id) feed.known[item.id] = item;
        });
        const hideSaved = !filters.query.trim();
        const visible = items.filter(function (item) {
          if (!item || !item.id || used[item.id]) return false;
          if (hideSaved && isSaved(item)) return false;
          if (hideSaved && trackSeen(item)) return false;
          used[item.id] = true;
          return true;
        });
        visible.forEach(function (item) {
          feed.shown[item.id] = true;
          rememberTrack(item);
        });
        feed.page = (page.page || feed.page) + 1;
        feed.totalPages = page.totalPages || 0;
        feed.hasMore = !!page.hasMore && items.length > 0;
        // 池尾自动换批：iTunes 榜单池实际只有约 3 页，随机起始页落在池尾时
        // hasMore=false 会让首屏滚动无法续页；推荐流取到最后一页就换一个流派池接着取。
        if (!feed.hasMore && items.length && !filters.query.trim()) {
          feed.pool = MusicSource.pickPool(filters.genre, filters.region);
          feed.page = pickFreshPage(feed.totalPages, true);
          feed.hasMore = true;
        }
        feed.note = page.note || '';
        if (!visible.length && remaining > 0) {
          if (feed.hasMore) return fetchChunk(token, remaining - 1, used);
          // 翻到池子末尾还是全被过滤：换一个流派池 / 随机深页补找，绝不回第 1 页。
          if (!feed.wrapped) {
            feed.wrapped = true;
            feed.pool = MusicSource.pickPool(filters.genre, filters.region);
            feed.page = pickFreshPage(feed.totalPages, true);
            feed.hasMore = true;
            if (feed.page > 1) return fetchChunk(token, remaining - 1, used);
          }
        }
        return { items: visible, hasMore: feed.hasMore };
      });
    }

    // 「最新优先 / 时长最短」对已加载的推荐结果本地排序（接口本身没有排序参数）。
    function sortFeedItems() {
      if (filters.sort === 'year') {
        feed.items.sort(function (a, b) {
          return String(b.year || '').localeCompare(String(a.year || ''));
        });
      } else if (filters.sort === 'duration') {
        feed.items.sort(function (a, b) {
          return (a.duration || Infinity) - (b.duration || Infinity);
        });
      }
    }

    function renderFeedGrid() {
      grid.innerHTML = feed.items.map(function (item, index) {
        return cardMarkup(item, index < 6);
      }).join('');
    }

    function loadMore() {
      if (feed.loading || !feed.hasMore || feed.error) return;
      const token = feed.token;
      const isFirst = !feed.items.length;
      feed.loading = true;
      renderStatus();
      fetchChunk(token, isFirst ? 8 : 4).then(function (result) {
        if (token !== feed.token) return;
        feed.loading = false;
        feed.items = feed.items.concat(result.items);
        clearSkeleton();
        if (result.items.length) {
          if (filters.sort === 'default') {
            grid.insertAdjacentHTML('beforeend', result.items.map(function (item, index) {
              return cardMarkup(item, isFirst && index < 6);
            }).join(''));
          } else {
            sortFeedItems();
            renderFeedGrid();
          }
          result.items.slice(0, 2).forEach(function (item) {
            setTimeout(function () { MusicSource.preload(item.id); }, 600);
          });
        }
        renderStatus();
        if (result.items.length) autoLoad();
      }).catch(function (error) {
        if (token !== feed.token) return;
        feed.loading = false;
        feed.error = '加载失败：' + (error && error.message ? error.message : '网络异常');
        renderStatus();
      });
    }

    // 自动加载：内容没撑满视口就继续取下一页，无需用户点「加载更多」。
    function autoLoad() {
      if (moreButton.hidden || feed.loading || !feed.hasMore || feed.error) return;
      const box = moreButton.getBoundingClientRect();
      if (box.height && box.top < scrollEl.getBoundingClientRect().bottom + 320) loadMore();
    }

    const usedPages = {};
    function pickFreshPage(limit, excludeFirst) {
      const cap = Math.max(1, Math.min(MusicSource.maxPage(),
        Number(limit) > 0 ? Number(limit) : MusicSource.maxPage()));
      const from = excludeFirst && cap >= 2 ? 2 : 1;
      const candidates = [];
      for (let page = from; page <= cap; page += 1) {
        if (!usedPages[page]) candidates.push(page);
      }
      if (!candidates.length) {
        Object.keys(usedPages).forEach(function (key) { delete usedPages[key]; });
        for (let page = from; page <= cap; page += 1) candidates.push(page);
      }
      const picked = candidates[Math.floor(Math.random() * candidates.length)];
      usedPages[picked] = true;
      return picked;
    }

    // 换一批：不动用户选的筛选条件，换一个流派池 + 随机深页，只挑没展示过的歌。
    function shuffleFeed() {
      if (feed.loading || feed.online !== true) return;
      feed.token += 1;
      const token = feed.token;
      feed.items = [];
      feed.error = '';
      feed.note = '';
      feed.loading = true;
      feed.pool = MusicSource.pickPool(filters.genre, filters.region);
      grid.innerHTML = '';
      skeleton();
      renderStatus();
      scrollEl.scrollTop = 0;

      const batch = [];
      let pages = 0;

      function pull() {
        if (pages >= 10 || batch.length >= 8) return Promise.resolve();
        pages += 1;
        feed.page = pickFreshPage(feed.totalPages, true);
        return requestPage().then(function (page) {
          if (token !== feed.token) return null;
          const items = (page && Array.isArray(page.items) ? page.items : [])
            .filter(function (item) { return item && item.id; });
          items.forEach(function (item) { feed.known[item.id] = item; });
          feed.totalPages = page.totalPages || feed.totalPages;
          feed.hasMore = !!page.hasMore && items.length > 0;
          if (!feed.hasMore && items.length && !filters.query.trim()) {
            feed.pool = MusicSource.pickPool(filters.genre, filters.region);
            feed.hasMore = true;
          }
          const hideSeen = !filters.query.trim();
          const fresh = items.filter(function (item) {
            return !feed.shown[item.id] && !isSaved(item) &&
              !(hideSeen && trackSeen(item));
          });
          fresh.forEach(function (item) {
            feed.shown[item.id] = true;
            rememberTrack(item);
            batch.push(item);
          });
          if (fresh.length < 6 && items.length && pages < 8) return pull();
          return null;
        }).catch(function () {
          if (pages < 12) return pull();
          return null;
        });
      }

      pull().then(function () {
        if (token !== feed.token) return;
        feed.loading = false;
        feed.items = batch;
        clearSkeleton();
        if (batch.length) {
          sortFeedItems();
          renderFeedGrid();
          batch.slice(0, 2).forEach(function (item) {
            setTimeout(function () { MusicSource.preload(item.id); }, 400);
          });
        } else {
          feed.note = '当前筛选条件里能推荐的音乐都听过了，换个筛选条件试试。';
        }
        renderStatus();
        if (batch.length) autoLoad();
      }).catch(function (error) {
        if (token !== feed.token) return;
        feed.loading = false;
        clearSkeleton();
        feed.error = '加载失败：' + (error && error.message ? error.message : '网络异常');
        renderStatus();
      });
    }

    function resetFeed(start) {
      feed.token += 1;
      feed.items = [];
      const keyword = filters.query.trim();
      const explicit = start && Number(start.page) > 0;
      feed.page = keyword ? 1
        : explicit ? Math.max(2, Number(start.page))
        : pickFreshPage(feed.totalPages, true);
      feed.pool = (start && start.pool) ||
        MusicSource.pickPool(filters.genre, filters.region);
      feed.hasMore = true;
      feed.wrapped = false;
      feed.loading = false;
      feed.error = '';
      feed.note = '';
      grid.innerHTML = '';
      skeleton();
      renderStatus();
      scrollEl.scrollTop = 0;
      loadMore();
    }

    // 缺封面 / 缺资料的收藏条目：按歌名 + 歌手回查一次补齐（小批量，失败静默）。
    const repairTried = {};
    function repairMusicLibrary(size) {
      if (feed.online !== true) return;
      const batch = [];
      musicList('wish').concat(musicList('listened')).forEach(function (entry) {
        if (batch.length >= (size || 4)) return;
        if (entry.cover && entry.duration && entry.album) return;
        const key = entry.title + '|' + entry.artist;
        if (repairTried[key]) return;
        batch.push(entry);
      });
      batch.forEach(function (entry) {
        repairTried[entry.title + '|' + entry.artist] = true;
        MusicSource.lookup(entry.title, entry.artist, entry.year).then(function (match) {
          if (!match) return;
          const target = findMusic('wish', entry.id) || findMusic('listened', entry.id);
          if (!target) return;
          let changed = false;
          ['cover', 'preview', 'album', 'year'].forEach(function (field) {
            if (!target[field] && match[field]) { target[field] = match[field]; changed = true; }
          });
          if (!target.duration && match.duration) { target.duration = match.duration; changed = true; }
          if (!(target.genres || []).length && (match.genres || []).length) {
            target.genres = match.genres.slice(0, 2);
            changed = true;
          }
          if (!(target.regions || []).length && (match.regions || []).length) {
            target.regions = match.regions.slice(0, 2);
            changed = true;
          }
          if (!changed) return;
          dedupeMusic();
          markDirty();
          renderLibraryButtons();
          if (libraryKind) renderLibraryView();
          refreshMusicEntry();
        }).catch(function () { /* 下次打开再试 */ });
      });
    }

    musicLibraryRefresh = function () {
      renderLibraryButtons();
      if (libraryKind) renderLibraryView();
      refreshMusicEntry();
    };

    let observer = null;

    function close() {
      if (!overlay.isConnected) return;
      stopMusicAudio();
      if (observer) observer.disconnect();
      overlay.remove();
      if (window.MusicPlayerUI && MusicPlayerUI.isPlayerOpen()) {
        // 播放页还开着：音乐继续播，body 滚动锁交给播放页管理。
      } else {
        document.body.classList.remove('modal-open');
      }
      if (playerUiUnsub) playerUiUnsub();
      if (window.MusicPlayerUI) MusicPlayerUI.mountMiniBar();
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('hashchange', close);
      musicLibraryRefresh = null;
      refreshMusicEntry();
      const entry = app.querySelector('[data-music-open]');
      if (entry) entry.focus();
    }

    // × / Esc / 返回同层级：详情 → 清单 → 关闭模块。
    function back() {
      if (!detail.hidden) { closeDetail(); return; }
      if (libraryKind && !libraryEl.hidden) { closeLibrary(); return; }
      close();
    }
    function onKey(event) {
      if (event.key !== 'Escape') return;
      // 播放页 / 同步面板 / 灯箱在上层时，Esc 先交给它们。
      if (document.querySelector('.player-overlay') ||
          document.querySelector('.local-sync-overlay') ||
          document.querySelector('.img-lightbox')) return;
      event.preventDefault();
      back();
    }

    overlay.addEventListener('click', function (event) {
      if (event.target === overlay) close();
    });
    closeButton.addEventListener('click', back);
    moreButton.addEventListener('click', loadMore);

    const playerEntryButton = overlay.querySelector('[data-player-open]');
    if (playerEntryButton) {
      playerEntryButton.addEventListener('click', function () {
        if (!window.MusicPlayerUI || !window.MusicLocal) return;
        const p = MusicLocal.player;
        if (p.queue.length) MusicPlayerUI.openPlayer(p.queue, Math.max(0, p.index), true);
      });
    }
    // Spotify：迷你条在音乐页里也常驻，「♪ 播放中」入口同样保留。
    let playerUiUnsub = null;
    if (window.MusicLocal) {
      playerUiUnsub = MusicLocal.onChange(function () {
        if (overlay.isConnected) {
          renderLibraryButtons();
          syncFichePlayButton();
        }
      });
    }

    let preloadTimer = 0;
    function schedulePreload(target) {
      const open = target && target.closest ? target.closest('[data-open]') : null;
      if (!open) return;
      const id = open.dataset.open;
      clearTimeout(preloadTimer);
      preloadTimer = setTimeout(function () { MusicSource.preload(id); }, 120);
    }
    overlay.addEventListener('pointerover', function (event) { schedulePreload(event.target); });
    overlay.addEventListener('focusin', function (event) { schedulePreload(event.target); });

    overlay.addEventListener('click', function (event) {
      const chip = event.target.closest('.filter-chip');
      if (chip) {
        const type = chip.dataset.genre ? 'genre'
          : chip.dataset.region ? 'region'
          : chip.dataset.decade ? 'decade' : 'duration';
        filters[type] = chip.textContent;
        const row = chip.parentNode;
        Array.prototype.forEach.call(row.children, function (item) {
          const on = item === chip;
          item.classList.toggle('is-active', on);
          item.setAttribute('aria-pressed', String(on));
        });
        if (libraryKind) renderLibraryView();
        else resetFeed();
        return;
      }

      const retry = event.target.closest('[data-retry]');
      if (retry) {
        feed.error = '';
        loadMore();
        return;
      }

      const start = event.target.closest('[data-start]');
      if (start) {
        start.disabled = true;
        start.textContent = '正在检测…';
        MusicSource.retry().then(function (available) {
          if (!overlay.isConnected) return;
          feed.online = available;
          if (available) {
            resetFeed();
          } else {
            start.disabled = false;
            start.textContent = '仍然连不上，再试一次';
            renderStatus();
          }
        });
        return;
      }

      const lib = event.target.closest('[data-lib]');
      if (lib) {
        if (libraryKind === lib.dataset.lib && !libraryEl.hidden) closeLibrary();
        else openLibrary(lib.dataset.lib);
        return;
      }

      const preview = event.target.closest('[data-preview]');
      if (preview) {
        playPreview(preview.dataset.preview, preview.dataset.pid, preview);
        return;
      }

      const mark = event.target.closest('[data-mark]');
      if (mark) {
        const id = mark.dataset.id;
        const track = feed.known[id] || findMusic('wish', id) ||
          findMusic('listened', id) || {
            id: id,
            title: mark.dataset.title || '',
            artist: mark.dataset.artist || '',
            year: mark.dataset.year || ''
          };
        if (!track) return;
        toggleMusic(mark.dataset.mark, track);
        dedupeMusic();
        markDirty();
        syncMarks();
        renderLibraryButtons();
        if (libraryKind) renderLibraryView();
        refreshMusicEntry();
        // 标记过的歌留在推荐流里，下次推荐由 isSaved / trackSeen 排除。
        return;
      }

      const remove = event.target.closest('[data-remove]');
      if (remove) {
        const id = remove.dataset.remove;
        if (libraryKind) removeMusic(libraryKind, id);
        markDirty();
        renderLibraryButtons();
        renderLibraryView();
        syncMarks();
        refreshMusicEntry();
        return;
      }

      const playFull = event.target.closest('[data-local-play-full]');
      if (playFull) {
        const item = localMusicList().find(function (entry) {
          return entry.hash === playFull.dataset.localPlayFull;
        });
        if (item && window.MusicLocal) {
          stopMusicAudio();
          const cur = MusicLocal.currentItem();
          if (cur && cur.hash === item.hash) {
            // Spotify：同曲就地暂停 / 续播（含会话恢复后的续播），绝不从头重播。
            MusicLocal.toggle();
            syncFichePlayButton();
          } else if (window.MusicPlayerUI) {
            const list = localMusicList().slice();
            const index = list.findIndex(function (entry) { return entry.hash === item.hash; });
            MusicPlayerUI.openPlayer(list, Math.max(0, index));
          }
        }
        return;
      }

      const rematch = event.target.closest('[data-local-rematch]');
      if (rematch) {
        const item = localMusicList().find(function (entry) {
          return entry.hash === rematch.dataset.localRematch;
        });
        if (!item || !window.MusicLocal) return;
        rematch.disabled = true;
        rematch.textContent = '正在匹配…';
        MusicLocal.matchItem(item, true).then(function (changed) {
          if (!overlay.isConnected) return;
          if (changed) {
            markDirty();
            if (libraryKind === 'local') renderLibraryView();
            openLocalMusicFiche(detailUi, item);
          } else {
            rematch.disabled = false;
            rematch.textContent = '曲库没有匹配到这首歌';
          }
        });
        return;
      }

      const open = event.target.closest('[data-open]');
      if (open) {
        openMusicFiche(detailUi, open.dataset.open, open.dataset.title);
        return;
      }

      const back = event.target.closest('[data-detail-close]');
      if (back) closeDetail();
    });

    let searchTimer = 0;
    searchInput.addEventListener('input', function () {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(function () {
        filters.query = searchInput.value;
        if (libraryKind) renderLibraryView();
        else resetFeed();
      }, 200);
    });

    sortSelect.addEventListener('change', function () {
      filters.sort = sortSelect.value;
      if (libraryKind) {
        renderLibraryView();
      } else if (feed.items.length) {
        sortFeedItems();
        renderFeedGrid();
      }
    });

    shuffleButton.addEventListener('click', function () {
      if (libraryKind) return;
      shuffleFeed();
    });

    document.addEventListener('keydown', onKey);
    window.addEventListener('hashchange', close);

    overlay.addEventListener('error', function (event) {
      const img = event.target;
      if (!img || img.tagName !== 'IMG') return;
      img.classList.add('is-broken');
      const poster = img.closest('.movie-poster');
      if (poster) poster.classList.add('is-broken');
    }, true);

    if ('IntersectionObserver' in window) {
      observer = new IntersectionObserver(function (entries) {
        if (entries.some(function (entry) { return entry.isIntersecting; })) {
          if (feed.hasMore && !feed.error) loadMore();
        }
      }, { root: scrollEl, rootMargin: '320px 0px' });
      observer.observe(moreButton);
    }

    applySortOptions();
    updateSourceNote();
    MusicSource.online().then(function (available) {
      if (!overlay.isConnected) return;
      feed.online = available;
      updateSourceNote();
      if (available) {
        if (!libraryKind) resetFeed(takeMusicStart());
        repairMusicLibrary(4);
      } else {
        renderStatus();
      }
    });
    if (!window.matchMedia || window.matchMedia('(pointer: fine)').matches) {
      searchInput.focus();
    }
  }

  /* ---------------- 食谱 ---------------- */

  // 食谱库：TheMealDB（免 Key）＋ 可选天聚中餐源（「中餐源」面板，默认关闭）；
  // 其余整套交互与「找电影」同构：随机字母页推荐、换一批、国家 / 分类筛选、
  // 想做 / 做过、月 / 年「做过」归档、随 MD 保存恢复。
  const MEAL_ICON =
    '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">' +
    '<path d="M4 11h16v2.6a6 6 0 0 1-6 6h-4a6 6 0 0 1-6-6z"/>' +
    '<path d="M2.5 11h19"/>' +
    '<path d="M9.2 8c0-1.3 1-1.5 1-2.8M13.8 8c0-1.3 1-1.5 1-2.8"/>' +
    '</svg>';

  const MEAL_COLLECTIONS = ['wish', 'cooked'];
  const MEAL_REGIONS = window.MealSource.REGIONS;
  const MEAL_GENRES = window.MealSource.GENRES;
  // 食谱库接口没有排序参数：「综合排序」保持接口顺序，菜名排序对已加载结果本地排。
  const MEAL_FEED_SORTS = [
    { value: 'default', label: '综合排序' },
    { value: 'title', label: '菜名' }
  ];
  const MEAL_LIBRARY_SORTS = [
    { value: 'added', label: '收藏时间' },
    { value: 'title', label: '菜名' }
  ];

  const {
    sameMeal, mergeMeal, uniqueMeals, dedupeMealsInPlace, absorbMeals, mealKeyOf, normalizeMealItem,
    parseMealLine, mealRecordLine,
    isMyMealId, myRecipeId, normalizeMyRecipe, uniqueMyRecipes,
    parseMyRecipes, buildMyRecipeLines
  } = window.MealRecord;

  function mealList(kind) {
    if (!state.mealLibrary || typeof state.mealLibrary !== 'object') {
      state.mealLibrary = { wish: [], cooked: [] };
    }
    if (!Array.isArray(state.mealLibrary[kind])) state.mealLibrary[kind] = [];
    return state.mealLibrary[kind];
  }

  function myRecipeList() {
    if (!Array.isArray(state.myRecipes)) state.myRecipes = [];
    return state.myRecipes;
  }

  function myRecipeById(id) {
    if (!isMyMealId(id)) return null;
    return myRecipeList().filter(function (item) { return item.id === id; })[0] || null;
  }

  // 收藏行只存索引（id / 菜名 / 封面等），完整内容始终以「我的食谱」条目为准。
  function myMealView(id) {
    const recipe = myRecipeById(id);
    if (!recipe) return null;
    const stored = findMeal('cooked', id) || findMeal('wish', id);
    return {
      id: recipe.id, title: recipe.title, area: recipe.area, category: recipe.category,
      cover: recipe.cover || (stored ? stored.cover : ''),
      added: stored && stored.added ? stored.added : recipe.added,
      ingredients: recipe.ingredients, steps: recipe.steps,
      photos: recipe.photos, tips: recipe.tips
    };
  }

  // 给收藏里的自建食谱补齐索引字段（导入 / 打开页面后跑一次）。
  function syncMyMeals() {
    let changed = false;
    MEAL_COLLECTIONS.forEach(function (kind) {
      mealList(kind).forEach(function (item) {
        if (!isMyMealId(item.id)) return;
        const recipe = myRecipeById(item.id);
        if (!recipe) return;
        ['title', 'area', 'category', 'cover'].forEach(function (field) {
          if (!item[field] && recipe[field]) { item[field] = recipe[field]; changed = true; }
        });
      });
    });
    return changed;
  }

  // 附件引用（<MD名>.assets/哈希.ext）在桌面 / 安卓桥下相对路径取不到，
  // 统一走 resolveLocalImage 解析成会话地址；http / data / blob 直接用。
  function resolveMealImages(root) {
    if (!root || !root.querySelectorAll) return;
    const imgs = [];
    if (root.matches && root.matches('img[data-meal-ref]')) imgs.push(root);
    Array.prototype.forEach.call(root.querySelectorAll('img[data-meal-ref]'), function (n) { imgs.push(n); });
    imgs.forEach(function (img) {
      if (img.dataset.mealResolved) return;
      img.dataset.mealResolved = '1';
      const ref = img.getAttribute('data-meal-ref');
      resolveLocalImage(ref).then(function (dataUrl) {
        if (!img.isConnected) return;
        if (dataUrl) img.src = dataUrl;
        else markImageBroken(img, ref, '找不到图片文件');
      });
    });
    const bgs = [];
    if (root.matches && root.matches('[data-meal-bg]')) bgs.push(root);
    Array.prototype.forEach.call(root.querySelectorAll('[data-meal-bg]'), function (n) { bgs.push(n); });
    bgs.forEach(function (node) {
      if (node.dataset.mealResolved) return;
      node.dataset.mealResolved = '1';
      const ref = node.getAttribute('data-meal-bg');
      resolveLocalImage(ref).then(function (dataUrl) {
        if (node.isConnected && dataUrl) node.style.backgroundImage = 'url("' + dataUrl + '")';
      });
    });
  }

  function findSameMeal(item) {
    const lists = MEAL_COLLECTIONS.map(mealList);
    for (let index = 0; index < lists.length; index += 1) {
      const found = lists[index].filter(function (entry) { return sameMeal(entry, item); })[0];
      if (found) return found;
    }
    return null;
  }

  function removeMealEverywhere(item) {
    MEAL_COLLECTIONS.forEach(function (kind) {
      const list = mealList(kind);
      for (let index = list.length - 1; index >= 0; index -= 1) {
        if (sameMeal(list[index], item)) list.splice(index, 1);
      }
    });
  }

  function findMeal(kind, id) {
    if (!id) return null;
    return mealList(kind).filter(function (item) { return item.id === id; })[0] || null;
  }

  function removeMeal(kind, id) {
    const list = mealList(kind);
    for (let index = list.length - 1; index >= 0; index -= 1) {
      if (list[index].id === id) list.splice(index, 1);
    }
  }

  function addMeal(kind, item) {
    const next = normalizeMealItem(item);
    if (!next.title) return false;
    const previous = findSameMeal(next);
    if (previous) mergeMeal(next, previous);
    removeMealEverywhere(next);
    if (!next.added) next.added = dayStamp();
    mealList(kind).push(next);
    return true;
  }

  // 合并「想做」与「做过」里的同一道菜：做过优先。打开食谱页、导入 MD 后都会跑一次。
  function dedupeMeals() {
    // 与 dedupeLibrary 同一套索引化就地合并（做过优先）。
    let total = absorbMeals(mealList('cooked'), mealList('wish'));
    MEAL_COLLECTIONS.forEach(function (kind) {
      total += dedupeMealsInPlace(mealList(kind));
    });
    return total;
  }

  function mealCounts() {
    const cookedKeys = new Set();
    let cooked = 0;
    mealList('cooked').forEach(function (item) {
      const key = mealKeyOf(item);
      if (!key || !cookedKeys.has(key)) { cookedKeys.add(key); cooked += 1; }
    });
    const wishKeys = new Set();
    let wish = 0;
    mealList('wish').forEach(function (item) {
      const key = mealKeyOf(item);
      if (!key) { wish += 1; return; }
      if (cookedKeys.has(key) || wishKeys.has(key)) return;
      wishKeys.add(key);
      wish += 1;
    });
    return { wish: wish, cooked: cooked };
  }

  function mealIsIn(kind, meal) {
    if (!meal || (!meal.id && !meal.title)) return false;
    return mealList(kind).some(function (entry) { return sameMeal(entry, meal); });
  }

  function toggleMeal(kind, meal) {
    if (!meal || (!meal.id && !meal.title)) return false;
    if (mealIsIn(kind, meal)) {
      removeMealEverywhere(meal);
      return false;
    }
    const mine = isMyMealId(meal.id) ? myRecipeById(meal.id) : null;
    addMeal(kind, {
      id: meal.id,
      title: meal.title || (mine ? mine.title : ''),
      area: meal.area || (mine ? mine.area : ''),
      category: meal.category || (mine ? mine.category : ''),
      cover: meal.cover || (mine ? mine.cover : ''),
      added: dayStamp()
    });
    return true;
  }

  function mealMarkButton(kind, meal, label) {
    const on = mealIsIn(kind, meal);
    return '<button type="button" class="movie-mark' + (on ? ' is-on' : '') +
      '" data-mark="' + kind + '" data-id="' + esc(meal && meal.id || '') +
      '" data-title="' + esc(meal && meal.title || '') +
      '" aria-pressed="' + on + '">' +
      (on ? '✓' : '＋') + ' ' + label + '</button>';
  }

  function mealMarkLabel(kind) {
    return kind === 'wish' ? '想做' : '做过';
  }

  // 日页面「食谱」入口的计数：导入 MD 后也要立刻反映去重后的唯一道数。
  let mealLibraryRefresh = null;

  function refreshRecipeEntry() {
    const entry = app.querySelector('[data-meals-open]');
    if (!entry) return;
    const scope = entry.dataset.mealScope || '';
    if (scope) {
      const route = parseRoute();
      const count = route.y
        ? mealArchive(route.y, scope === 'month' ? route.m : 0).length : 0;
      const label = scope === 'month' ? '本月做过的食谱' : '本年做过的食谱';
      entry.classList.toggle('has-movies', count > 0);
      entry.title = label + ' · ' + count + ' 道 · 查看';
      entry.setAttribute('aria-label', label + '，' + count + ' 道，查看');
      return;
    }
    const counts = mealCounts();
    entry.classList.toggle('has-movies', counts.wish + counts.cooked > 0);
    entry.title = '食谱 · 想做 ' + counts.wish + ' 道 · 做过 ' + counts.cooked + ' 道';
    entry.setAttribute('aria-label', '食谱，想做 ' + counts.wish + ' 道，做过 ' +
      counts.cooked + ' 道');
  }

  /* ---------------- 首屏预热与「已展示」记录 ---------------- */

  const MEAL_START_KEY = 'life.meal.startPage';
  const MEAL_SEEN_KEY = 'life.meal.seen';
  const MEAL_SEEN_LIMIT = 4000;
  let seenMeals = null;
  let seenMealsTimer = 0;
  let mealWarmPage = 0;

  function loadSeenMeals() {
    if (seenMeals) return seenMeals;
    seenMeals = new Set();
    try {
      const raw = JSON.parse(localStorage.getItem(MEAL_SEEN_KEY) || '[]');
      if (Array.isArray(raw)) {
        raw.forEach(function (key) {
          if (typeof key === 'string' && key) seenMeals.add(key);
        });
      }
    } catch (error) {
      /* 隐私模式或脏数据：从空集合开始 */
    }
    return seenMeals;
  }

  function saveSeenMeals() {
    if (!seenMeals) return;
    clearTimeout(seenMealsTimer);
    seenMealsTimer = setTimeout(function () {
      try {
        let list = Array.from(seenMeals);
        if (list.length > MEAL_SEEN_LIMIT) list = list.slice(list.length - MEAL_SEEN_LIMIT);
        localStorage.setItem(MEAL_SEEN_KEY, JSON.stringify(list));
      } catch (error) {
        /* 存储满或隐私模式：本次会话内仍然有效 */
      }
    }, 120);
  }

  function mealSeen(item) {
    return !!item && loadSeenMeals().has(mealKeyOf(item));
  }

  function rememberMeal(item) {
    const key = mealKeyOf(item);
    if (!key) return false;
    const set = loadSeenMeals();
    if (set.has(key)) return false;
    set.add(key);
    saveSeenMeals();
    return true;
  }

  function lastMealStartPage() {
    try { return Number(localStorage.getItem(MEAL_START_KEY)) || 0; } catch (error) { return 0; }
  }

  // 「全部」推荐流共 26 个字母页，每页内容等价（没有热门池），随机跳页即可。
  function randomMealStartPage() {
    const span = MealSource.maxPage();
    let page = 1 + Math.floor(Math.random() * span);
    if (page === lastMealStartPage()) page = page >= span ? 1 : page + 1;
    try { localStorage.setItem(MEAL_START_KEY, String(page)); } catch (error) { /* 隐私模式 */ }
    return page;
  }

  function takeMealStart() {
    if (mealWarmPage > 0) {
      const page = mealWarmPage;
      mealWarmPage = 0;
      return page;
    }
    return randomMealStartPage();
  }

  let mealWarmed = false;
  function warmMealLibrary() {
    if (mealWarmed) return;
    mealWarmed = true;
    const start = function () {
      MealSource.online().then(function (ok) {
        if (!ok) {
          mealWarmed = false;
          return;
        }
        mealWarmPage = randomMealStartPage();
        MealSource.discover({ page: mealWarmPage }).catch(function () {
          mealWarmed = false;
          mealWarmPage = 0;
        });
      });
    };
    if ('requestIdleCallback' in window) requestIdleCallback(start, { timeout: 2500 });
    else setTimeout(start, 800);
  }

  /* ---------------- 月 / 年页面的食谱入口 ---------------- */

  function mealArchive(year, month) {
    const prefix = month ? year + '-' + pad2(month) : year + '-';
    return uniqueMeals(mealList('cooked')).filter(function (item) {
      return typeof item.added === 'string' && item.added.indexOf(prefix) === 0;
    }).sort(function (a, b) {
      return String(b.added || '').localeCompare(String(a.added || '')) ||
        String(a.title || '').localeCompare(String(b.title || ''), 'zh-Hans-CN');
    });
  }

  function recipeEntryMarkup(scope, year, month) {
    const count = mealArchive(year, month).length;
    const label = scope === 'month' ? '本月做过的食谱' : '本年做过的食谱';
    return '<button type="button" class="expense-entry film-entry meal-entry' +
      (count ? ' has-movies' : '') + '" data-meals-open data-meal-scope="' + scope +
      '" aria-haspopup="dialog" title="' + label + ' · ' + count + ' 道 · 查看' +
      '" aria-label="' + label + '，' + count + ' 道，查看">' + MEAL_ICON + '</button>';
  }

  function wireRecipeEntry(year, month, day) {
    const button = app.querySelector('[data-meals-open]');
    if (!button) return;
    button.addEventListener('click', function () {
      openRecipeModal(year, month, day, button.dataset.mealScope || '');
    });
    warmMealLibrary();
  }

  /* ---------------- 读书：书架 / 书源 / 阅读器 ----------------
   * 元数据随 MD（「## 书架」「## 书源」），书本体存 <MD名>.ebooks/（永不进 git）。
   * 直链下载的来源 URL 写进书目行：换设备缺文件时凭它重新下载，链接失效不删行。
   * 书源长期保存，支持删源 / 清空：空时整章不写，MD 零残留。 */

  const BOOK_ICON =
    '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">' +
    '<path d="M5 4.5h6a2 2 0 0 1 2 2v13a2.4 2.4 0 0 0-2.4-2.4H5z"/>' +
    '<path d="M19 4.5h-4a2 2 0 0 0-2 2v13a2.4 2.4 0 0 1 2.4-2.4H19z"/>' +
    '</svg>';

  function bookList() {
    if (!Array.isArray(state.books)) state.books = [];
    return state.books;
  }
  function bookSourceList() {
    if (!Array.isArray(state.bookSources)) state.bookSources = [];
    return state.bookSources;
  }

  /* ---- 想读 / 读过：在线书目清单（键=WR…/OL…，与电影清单同口径） ---- */

  const BOOK_COLLECTIONS = ['wish', 'read'];

  function bookCollectionList(kind) {
    if (!state.bookLibrary || typeof state.bookLibrary !== 'object') {
      state.bookLibrary = { wish: [], read: [] };
    }
    if (!Array.isArray(state.bookLibrary[kind])) state.bookLibrary[kind] = [];
    return state.bookLibrary[kind];
  }

  // 同一本书：键相同，或书名+作者都相同（跨源宽松认同，作者缺失不宽松）。
  function sameBookMark(a, b) {
    if (!a || !b) return false;
    if (a.id && b.id && a.id === b.id) return true;
    const ka = BookRecord.bookMarkTitleKey(a);
    return !!ka && ka === BookRecord.bookMarkTitleKey(b);
  }

  function findBookMark(item) {
    const lists = BOOK_COLLECTIONS.map(bookCollectionList);
    for (let index = 0; index < lists.length; index += 1) {
      const found = lists[index].filter(function (entry) { return sameBookMark(entry, item); })[0];
      if (found) return found;
    }
    return null;
  }

  function removeBookMark(item) {
    BOOK_COLLECTIONS.forEach(function (kind) {
      const list = bookCollectionList(kind);
      for (let index = list.length - 1; index >= 0; index -= 1) {
        if (sameBookMark(list[index], item)) list.splice(index, 1);
      }
    });
  }

  // 打开读书 / 导入 MD 后合并重复：读过优先，清单内同键/同书合并。
  function dedupeBookLibrary() {
    let total = BookRecord.absorbBookMarks(bookCollectionList('read'), bookCollectionList('wish'));
    BOOK_COLLECTIONS.forEach(function (kind) {
      const list = bookCollectionList(kind);
      const unique = BookRecord.uniqueBookMarks(list);
      total += list.length - unique.length;
      list.length = 0;
      unique.forEach(function (item) { list.push(item); });
    });
    return total;
  }

  function isBookMarked(kind, item) {
    if (!item || (!item.id && !item.title)) return false;
    return bookCollectionList(kind).some(function (entry) { return sameBookMark(entry, item); });
  }

  function addBookMark(kind, item) {
    const next = BookRecord.normalizeBookMark(item);
    if (!next.title || !next.id) return false;
    const previous = findBookMark(next);
    if (previous) {
      if (previous.added && !next.added) next.added = previous.added;
      BookRecord.mergeBookMark(next, previous);
    }
    removeBookMark(next);
    if (!next.added) next.added = dayStamp();
    bookCollectionList(kind).push(next);
    return true;
  }

  // 想读 / 读过 互斥切换：再点一次同一状态即取消。
  function toggleBookMark(kind, item) {
    if (!item || !item.id) return false;
    if (isBookMarked(kind, item)) {
      removeBookMark(item);
      return false;
    }
    addBookMark(kind, {
      id: item.id, title: item.title || '', author: item.author || '',
      year: item.year || '', rating: item.rating || 0, cover: item.cover || '',
      genres: item.genres || [], url: item.url || '', added: dayStamp()
    });
    return true;
  }

  function bookMarkButton(kind, item, label) {
    const on = isBookMarked(kind, item);
    const id = item && item.id ? item.id : '';
    return '<button type="button" class="movie-mark' + (on ? ' is-on' : '') +
      '" data-bmark="' + kind + '" data-id="' + esc(id) +
      '" data-title="' + esc(item && item.title || '') +
      '" aria-pressed="' + on + '">' +
      (on ? '✓' : '＋') + ' ' + label + '</button>';
  }

  // 书架 ↔ 在线清单打通：书架书带键（或书名+作者命中）时，状态以在线清单为准；
  // 旧书架条目（只有 状态=想读/读过、无键）首次打开时迁移进在线清单，避免两处状态打架。
  function bookStatusOf(item) {
    if (isBookMarked('read', item)) return 'read';
    if (isBookMarked('wish', item)) return 'wish';
    return item.status === 'read' || item.status === 'wish' ? item.status : '';
  }

  function migrateShelfMarks() {
    let changed = false;
    bookList().forEach(function (item) {
      if (!item.status) return;
      if (findBookMark(item)) {
        // 在线清单已有记录：书架行不再重复存状态。
        item.status = '';
        changed = true;
        return;
      }
      if (!item.key) return; // 无键的旧条目保留书架内状态，等下载/导入时补键
      addBookMark(item.status, {
        id: item.key, title: item.title, author: item.author, added: item.added || dayStamp()
      });
      item.status = '';
      changed = true;
    });
    return changed;
  }

  function bookCounts() {
    // 入口与清单徽标都按「同一本书只算一次」：读过优先，与 dedupeBookLibrary 同口径。
    const readKeys = new Set();
    let read = 0;
    bookCollectionList('read').forEach(function (item) {
      const key = item.id || BookRecord.bookMarkTitleKey(item);
      if (!key || !readKeys.has(key)) { readKeys.add(key); read += 1; }
    });
    const wishKeys = new Set();
    let wish = 0;
    bookCollectionList('wish').forEach(function (item) {
      const key = item.id || BookRecord.bookMarkTitleKey(item);
      if (key && (readKeys.has(key) || wishKeys.has(key))) return;
      wishKeys.add(key);
      wish += 1;
    });
    return { total: bookList().length, wish: wish, read: read };
  }

  // 月 / 年归档：按加入日期前缀筛「读过的书」清单（与电影归档同口径）。
  function bookArchive(year, month) {
    const prefix = month ? year + '-' + pad2(month) : year + '-';
    return bookCollectionList('read').filter(function (item) {
      return typeof item.added === 'string' && item.added.indexOf(prefix) === 0;
    }).sort(function (a, b) {
      return String(b.added || '').localeCompare(String(a.added || ''));
    });
  }

  function refreshBookEntry() {
    const entry = app.querySelector('[data-books-open]');
    if (!entry) return;
    const scope = entry.dataset.bookScope || '';
    if (scope) {
      const route = parseRoute();
      const count = route.y ? bookArchive(route.y, scope === 'month' ? route.m : 0).length : 0;
      const label = scope === 'month' ? '本月读过的书' : '本年读过的书';
      entry.classList.toggle('has-movies', count > 0);
      entry.title = label + ' · ' + count + ' 本 · 打开读书';
      entry.setAttribute('aria-label', label + '，' + count + ' 本，打开读书');
      return;
    }
    const counts = bookCounts();
    entry.classList.toggle('has-movies', counts.total > 0);
    entry.title = '读书 · 书架 ' + counts.total + ' 本 · 想读 ' + counts.wish + ' · 读过 ' + counts.read;
    entry.setAttribute('aria-label', '读书，书架 ' + counts.total + ' 本，想读 ' +
      counts.wish + ' 本，读过 ' + counts.read + ' 本');
  }

  function booksEntryMarkup(scope, year, month) {
    const count = bookArchive(year, month).length;
    const label = scope === 'month' ? '本月读过的书' : '本年读过的书';
    return '<button type="button" class="expense-entry film-entry book-entry' +
      (count ? ' has-movies' : '') + '" data-books-open data-book-scope="' + scope +
      '" aria-haspopup="dialog" title="' + label + ' · ' + count + ' 本 · 打开读书' +
      '" aria-label="' + label + '，' + count + ' 本，打开读书">' + BOOK_ICON + '</button>';
  }

  function wireBookEntry(year, month, day) {
    const button = app.querySelector('[data-books-open]');
    if (!button) return;
    button.addEventListener('click', function () {
      openBookModal(button.dataset.bookScope || '');
    });
  }

  function findBook(hash) {
    return bookList().filter(function (item) { return item.hash === hash; })[0] || null;
  }

  function addBookItem(item) {
    const clean = BookRecord.normalizeBookItem(item);
    if (!clean.title || !clean.hash || !clean.ext) return null;
    const previous = findBook(clean.hash);
    if (previous) {
      BookRecord.mergeBook(previous, clean);
      return previous;
    }
    if (!clean.added) clean.added = dayStamp();
    bookList().push(clean);
    return clean;
  }

  // 删书：整行删除（含来源直链）；哈希文件仅被这本书独占时删除，封面同理。
  async function removeBook(item) {
    const list = bookList();
    const index = list.indexOf(item);
    if (index < 0) return;
    list.splice(index, 1);
    const stillUsed = list.some(function (entry) { return entry.hash === item.hash; });
    if (!stillUsed && window.BookLocal) {
      try { await BookLocal.deleteFile(item.hash + '.' + item.ext); } catch (err) { /* 忽略 */ }
      if (item.cover && !list.some(function (entry) { return entry.cover === item.cover; })) {
        try { await BookLocal.deleteFile(item.cover); } catch (err) { /* 忽略 */ }
      }
    }
    if (window.BookReader) BookReader.clearPos(item.hash);
    markDirty();
    refreshBookEntry();
  }

  // 书架书的状态切换：有键走在线清单（与想读/读过页同一份数据）；
  // 无键的旧条目仍写书架行内状态，等补键后由 migrateShelfMarks 迁移。
  function toggleBookStatus(item, status) {
    const current = bookStatusOf(item);
    if (item.key) {
      if (current === status) {
        removeBookMark({ id: item.key, title: item.title, author: item.author });
      } else {
        addBookMark(status, {
          id: item.key, title: item.title, author: item.author,
          added: item.added || dayStamp()
        });
      }
    } else {
      item.status = current === status ? '' : status;
      if (item.status === 'read' && !item.added) item.added = dayStamp();
    }
    markDirty();
    refreshBookEntry();
  }

  // 重新下载：用行内保存的来源直链重取，哈希必须一致（防链接内容被换）。
  async function redownloadBook(item) {
    if (!item.source) throw new Error('这本书没有保存来源链接，可走本地导入或配对设备拉取');
    const res = await BookLocal.downloadUrl(item.source);
    const hash = (await sha256Hex(res.bytes)).slice(0, 16);
    if (hash !== item.hash) {
      throw new Error('链接内容已变化（哈希不一致），未覆盖本机记录；可重新导入为新书');
    }
    await BookLocal.saveFile(item.hash + '.' + item.ext, res.bytes,
      BookLocal.BOOK_MIME[item.ext] || 'application/octet-stream');
  }

  async function openBookReader(item) {
    if (!window.BookReader || !window.BookLocal) return;
    const present = await BookLocal.hasFile(item.hash + '.' + item.ext);
    if (!present) {
      // 先试已配对设备局域网拉取（音乐同款链路），拉不到再提示重新下载。
      try {
        const res = await BookLocal.pullMissing([item], null);
        if (res.pulled > 0) { /* 拉到了，继续打开 */ }
      } catch (err) { /* 忽略 */ }
      if (!(await BookLocal.hasFile(item.hash + '.' + item.ext))) {
        setNotice('本机没有这本书的文件' + (item.source ? '，可在书卡上点「重新下载」' : '，可本地导入或配对设备拉取'), true);
        return;
      }
    }
    BookReader.open(item, {
      onProgress: function (pct) {
        if (item.progress !== pct) {
          item.progress = pct;
          markDirty();
        }
      },
      onCover: async function (blob) {
        try {
          const bytes = new Uint8Array(await blob.arrayBuffer());
          const ext = blob.type === 'image/png' ? 'png' : 'jpg';
          await BookLocal.saveFile(item.hash + '.' + ext, bytes, blob.type || 'image/jpeg');
          item.cover = item.hash + '.' + ext;
          markDirty();
        } catch (err) { /* 封面失败不影响阅读 */ }
      },
      onClose: function () {
        refreshBookEntry();
        if (bookShelfRefresh) bookShelfRefresh();
      }
    });
  }

  let bookShelfRefresh = null;
  let bookShelfImport = null;

  /* ---- 在线书目详情弹层（推荐流 / 清单 / 归档共用，仿影片详情布局） ---- */

  const BOOK_DETAIL_SHELL =
    '<div class="movie-detail book-detail" id="book-detail" hidden>' +
    '<div class="detail-bar"><button type="button" class="detail-back" data-detail-close>← 返回</button>' +
    '<a class="detail-source" href="https://weread.qq.com/" target="_blank" rel="noopener noreferrer" ' +
    'aria-label="在书源网站打开这本书"></a></div>' +
    '<div class="detail-body" id="book-detail-body"></div>' +
    '</div>';

  // 推荐流已展示记录：跨会话持久保存（与找电影同思路），换一批不重复。
  const BOOK_SEEN_KEY = 'life.book.seen';
  let seenBooks = null;
  let bookSeenTimer = 0;

  function loadSeenBooks() {
    if (seenBooks) return seenBooks;
    seenBooks = new Set();
    try {
      const raw = JSON.parse(localStorage.getItem(BOOK_SEEN_KEY) || '[]');
      if (Array.isArray(raw)) {
        raw.forEach(function (key) { if (typeof key === 'string' && key) seenBooks.add(key); });
      }
    } catch (error) { /* 存储不可用：本次会话内仍然有效 */ }
    return seenBooks;
  }

  function bookSeenKey(item) {
    return item && item.id ? item.id : BookRecord.bookMarkTitleKey(item || {});
  }

  function bookSeen(item) {
    const key = bookSeenKey(item);
    return !!key && loadSeenBooks().has(key);
  }

  function rememberBook(item) {
    const key = bookSeenKey(item);
    if (!key || loadSeenBooks().has(key)) return;
    loadSeenBooks().add(key);
    clearTimeout(bookSeenTimer);
    bookSeenTimer = setTimeout(function () {
      try {
        let list = Array.from(seenBooks);
        if (list.length > 4000) list = list.slice(list.length - 4000);
        localStorage.setItem(BOOK_SEEN_KEY, JSON.stringify(list));
      } catch (error) { /* 存储满或隐私模式 */ }
    }, 120);
  }

  // 推荐流排除：想读/读过清单 + 书架里已有的书（键或书名+作者宽松认同）。
  function isBookSaved(item) {
    if (!item) return false;
    if (findBookMark(item)) return true;
    return bookList().some(function (entry) {
      if (item.id && entry.key === item.id) return true;
      const ka = BookRecord.bookMarkTitleKey(entry);
      return !!ka && ka === BookRecord.bookMarkTitleKey(item);
    });
  }

  // ui 回调：onChange 在标记切换后刷新计数与当前视图；onGet 引导获取本书（归档页不提供）。
  function setupBookDetail(overlay, onChange, onGet) {
    const detail = overlay.querySelector('#book-detail');
    const body = overlay.querySelector('#book-detail-body');
    const sourceLink = overlay.querySelector('.book-detail .detail-source');
    let current = null;

    function close() {
      detail.hidden = true;
      body.innerHTML = '';
      current = null;
    }

    function syncMarks() {
      if (!current) return;
      Array.prototype.forEach.call(body.querySelectorAll('[data-bmark]'), function (button) {
        const on = isBookMarked(button.dataset.bmark, current);
        button.classList.toggle('is-on', on);
        button.setAttribute('aria-pressed', String(on));
        button.textContent = (on ? '✓' : '＋') + ' ' +
          (button.dataset.bmark === 'wish' ? '想读' : '读过');
      });
    }

    function render(item) {
      current = item;
      BookSource.remember(item);
      const cover = item.cover ? BookSource.poster(item.cover) : '';
      const score = item.rating ? item.rating.toFixed(1) : '';
      const votes = item.votes ? item.votes.toLocaleString('zh-CN') + ' 人评分' : '';
      const ratingLine = [score, item.ratingTitle || '', votes].filter(Boolean).join(' · ');
      const shelfHit = bookList().filter(function (entry) {
        return (item.id && entry.key === item.id) ||
          (BookRecord.bookMarkTitleKey(entry) &&
            BookRecord.bookMarkTitleKey(entry) === BookRecord.bookMarkTitleKey(item));
      })[0];
      const fact = function (label, value) {
        return value ? '<div class="fact-row"><dt>' + esc(label) + '</dt><dd>' + esc(value) + '</dd></div>' : '';
      };
      const facts =
        fact('作者', item.author) +
        fact('出版年份', item.year) +
        fact('出版社', item.publisher) +
        fact('分类', (item.genres || []).join(' / ')) +
        fact('在读人数', item.readingCount ? item.readingCount.toLocaleString('zh-CN') + ' 人' : '');
      const external = item.url || BookSource.pageUrl(item);
      if (sourceLink) {
        sourceLink.href = external;
        sourceLink.textContent = item.provider === 'openlibrary' ? 'OL ↗' : '微读 ↗';
        sourceLink.setAttribute('aria-label', '在书源网站打开《' + (item.title || '') + '》');
      }
      body.innerHTML =
        '<article class="movie-fiche book-fiche">' +
        '<header class="fiche-hero is-plain">' +
        '<div class="fiche-hero-inner">' +
        '<div class="fiche-posterbox">' +
        (cover
          ? '<img class="fiche-poster" src="' + esc(cover) + '" alt="" decoding="async">'
          : '<div class="fiche-poster is-plain">' + esc((item.title || '').slice(0, 4)) + '</div>') +
        '</div>' +
        '<div class="fiche-info">' +
        '<p class="fiche-kicker">' + (item.provider === 'openlibrary' ? 'Open Library' : '微信读书') +
        (item.year ? ' · ' + esc(item.year) : '') + '</p>' +
        '<h2 class="fiche-title">' + esc(item.title || '') + '</h2>' +
        (item.author ? '<p class="fiche-original">' + esc(item.author) + '</p>' : '') +
        (ratingLine ? '<p class="fiche-meta">' + esc(ratingLine) + '</p>' : '') +
        '<div class="movie-marks fiche-marks">' +
        bookMarkButton('wish', item, '想读') + bookMarkButton('read', item, '读过') + '</div>' +
        '<div class="fiche-links book-fiche-links">' +
        (shelfHit
          ? '<button type="button" class="btn btn-primary" data-bget="' + esc(item.id) + '">已在书架 · 去阅读</button>'
          : onGet ? '<button type="button" class="btn btn-primary" data-bget="' + esc(item.id) + '">获取本书</button>' : '') +
        '<a class="btn" href="' + esc(external) + '" target="_blank" rel="noopener noreferrer">' +
        (item.provider === 'openlibrary' ? '在 Open Library 打开 ↗' : '在微信读书打开 ↗') + '</a>' +
        '</div></div></div></header>' +
        '<div class="fiche-body"><div class="fiche-main">' +
        '<section class="fiche-section"><h3 class="fiche-label">内容简介</h3>' +
        '<p class="fiche-overview">' + esc(item.overview || '这本书暂时没有简介。') + '</p></section>' +
        '</div><aside class="fiche-side"><dl class="fiche-facts">' + facts + '</dl></aside></div>' +
        '</article>';
    }

    function open(id, title) {
      if (!id) return;
      detail.hidden = false;
      body.innerHTML = '<div class="detail-loading">' +
        '<span class="detail-spinner"></span><span>正在读取书目资料…</span></div>';
      const back = detail.querySelector('.detail-back');
      if (back) back.focus();
      const cached = BookSource.known(id) || findBookMark({ id: id, title: title || '' }) ||
        { id: id, title: title || '' };
      BookSource.detail(id, title).catch(function () {
        if (cached && cached.title) return cached;
        throw new Error('书目资料读取失败，可稍后重试');
      }).then(function (item) {
        if (detail.hidden) return;
        render(item);
      }).catch(function (error) {
        if (detail.hidden) return;
        body.innerHTML = '<p class="movie-empty">' +
          esc(error && error.message ? error.message : '书目资料读取失败') + '</p>';
      });
    }

    detail.addEventListener('click', function (event) {
      if (event.target.closest('[data-detail-close]')) { close(); return; }
      const mark = event.target.closest('[data-bmark]');
      if (mark && current) {
        toggleBookMark(mark.dataset.bmark, current);
        dedupeBookLibrary();
        markDirty();
        syncMarks();
        if (onChange) onChange(current);
        return;
      }
      const get = event.target.closest('[data-bget]');
      if (get && current && onGet) onGet(current);
    });

    return { open: open, close: close, isOpen: function () { return !detail.hidden; } };
  }

  // 微信读书封面按屏选尺寸：t6 250 / t7 285 / t9 428 宽（3:4 书封）。
  function bookCoverSrcset(src) {
    const hit = /^(https:\/\/cdn\.weread\.qq\.com\/\S+\/)t9_([^/]+)$/.exec(src);
    if (!hit) return '';
    return hit[1] + 't6_' + hit[2] + ' 250w, ' + hit[1] + 't7_' + hit[2] + ' 285w, ' +
      hit[1] + 't9_' + hit[2] + ' 428w';
  }

  // 在线书目卡片（推荐流 / 想读 / 读过 / 归档共用）。
  function bookCardMarkup(item, opts) {
    const options = opts || {};
    const cover = item.cover ? BookSource.poster(item.cover) : '';
    const srcset = bookCoverSrcset(cover);
    const meta = [item.author, item.year,
      options.added && item.added ? item.added + ' 收藏' : ''].filter(Boolean).join(' · ');
    const open = ' data-bopen="' + esc(item.id) + '" data-title="' + esc(item.title) + '"';
    return '<article class="movie-card book-online-card">' +
      '<button type="button" class="movie-poster' + (cover ? '' : ' is-plain') + '"' + open +
      ' aria-label="查看《' + esc(item.title) + '》的详情">' +
      (cover
        ? '<img class="movie-poster-img" src="' + esc(cover) + '"' +
          (srcset ? ' srcset="' + esc(srcset) + '" sizes="(max-width: 480px) 44vw, (max-width: 860px) 30vw, 200px"' : '') +
          ' alt="" loading="lazy" decoding="async">'
        : '') +
      '<span class="movie-poster-fallback">' + esc((item.title || '').slice(0, 4)) + '</span>' +
      (item.rating ? '<span class="movie-score">' + item.rating.toFixed(1) + '</span>' : '') +
      '</button>' +
      '<div class="movie-body"><h3 class="movie-name">' +
      '<button type="button" class="movie-name-btn"' + open + '>' + esc(item.title) + '</button></h3>' +
      (meta ? '<p class="movie-meta">' + esc(meta) + '</p>' : '') +
      (options.marks === false ? '' :
        '<div class="movie-marks">' + bookMarkButton('wish', item, '想读') +
        bookMarkButton('read', item, '读过') + '</div>') +
      (options.remove ? '<button type="button" class="movie-remove" data-bremove="' + esc(item.id) +
        '" aria-label="从清单移除《' + esc(item.title) + '》">移除</button>' : '') +
      '</div></article>';
  }

  const BOOK_RATING_MIN = { '9分以上': 9, '8分以上': 8, '7分以上': 7 };
  const BOOK_DECADES = [
    { label: '全部' },
    { label: '2020年代', from: 2020, to: 2029 },
    { label: '2010年代', from: 2010, to: 2019 },
    { label: '2000年代', from: 2000, to: 2009 },
    { label: '1990年代', from: 1990, to: 1999 },
    { label: '更早', from: 1000, to: 1989 }
  ];
  const BOOK_LIB_SORTS = [
    { value: 'added', label: '收藏时间' },
    { value: 'rating', label: '评分最高' },
    { value: 'year', label: '出版年份' },
    { value: 'title', label: '书名' }
  ];

  function openBookModal(scope) {
    if (document.querySelector('.expense-modal')) return;
    if (!window.BookRecord || !window.BookLocal) return;
    if (dedupeBookLibrary() || migrateShelfMarks()) markDirty();

    const archiveMode = scope === 'month' || scope === 'year';
    const route = parseRoute();
    const overlay = document.createElement('div');
    overlay.className = 'expense-modal movie-modal book-modal';
    overlay.__hkClose = function () {
      if (window.BookReader && BookReader.isOpen()) BookReader.close();
      close();
    };
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'book-title');
    const heading = archiveMode
      ? (scope === 'month' ? '本月读过的书' : '本年读过的书')
      : '今天想读点什么？';
    overlay.innerHTML =
      '<div class="expense-sheet movie-sheet book-sheet">' +
      '<div class="movie-head"><div class="movie-head-title">' +
      '<p class="eyebrow">读书</p>' +
      '<h2 id="book-title">' + heading + '</h2>' +
      '<p class="sub"><span id="book-count-note"></span></p>' +
      '</div><div class="movie-head-actions">' +
      (archiveMode ? '' :
        '<button type="button" class="collection-entry" data-blib="shelf" aria-pressed="false" ' +
        'aria-label="书架"><span class="collection-text">书架</span>' +
        '<span class="collection-short">书架</span> <b data-blib-count="shelf">0</b></button>' +
        '<button type="button" class="collection-entry" data-blib="wish" aria-pressed="false" ' +
        'aria-label="想读的书"><span class="collection-text">想读的书</span>' +
        '<span class="collection-short">想读</span> <b data-blib-count="wish">0</b></button>' +
        '<button type="button" class="collection-entry" data-blib="read" aria-pressed="false" ' +
        'aria-label="读过的书"><span class="collection-text">读过的书</span>' +
        '<span class="collection-short">读过</span> <b data-blib-count="read">0</b></button>') +
      '<button type="button" class="expense-close book-close" aria-label="关闭读书">×</button>' +
      '</div></div>' +
      '<div class="movie-scroll book-scroll" id="book-scroll">' +
      (archiveMode ? '<div class="movie-grid book-grid" id="book-archive-grid"></div>' :
        '<div class="book-find" id="book-find">' +
        '<div class="movie-controls book-controls" id="book-find-controls">' +
        '<div class="movie-toolbar">' +
        '<label class="movie-search"><svg viewBox="0 0 24 24" aria-hidden="true">' +
        '<circle cx="11" cy="11" r="6.4"/><path d="m16 16 4 4"/></svg>' +
        '<input id="book-find-search" type="search" placeholder="搜索书名、作者" autocomplete="off" ' +
        'enterkeyhint="search" aria-label="搜索在线书目"></label>' +
        '<label class="movie-sort"><span>排序</span><select id="book-sort" aria-label="排序方式"></select></label>' +
        '<button type="button" class="movie-shuffle" id="book-shuffle" title="换一批图书">' +
        '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2.3 5.6"/>' +
        '<path d="M20 5v6h-6"/></svg>换一批</button></div>' +
        '<div class="movie-filters">' +
        '<div class="filter-row"><span class="filter-label">分类</span>' +
        '<div class="filter-chips" id="book-cat-chips"></div></div>' +
        '<div class="filter-row"><span class="filter-label">评分</span>' +
        '<div class="filter-chips" id="book-rating-chips"></div></div>' +
        '<div class="filter-row" id="book-decade-row" hidden><span class="filter-label">年代</span>' +
        '<div class="filter-chips" id="book-decade-chips"></div></div>' +
        '</div></div>' +
        '<p class="movie-count" id="book-find-count" role="status" aria-live="polite"></p>' +
        '<div class="movie-grid" id="book-find-grid"></div>' +
        '<div class="movie-foot"><button type="button" class="movie-more" id="book-more" hidden>加载中…</button></div>' +
        '</div>' +
        '<div class="book-library" id="book-library" hidden>' +
        '<div class="book-lib-bar"><button type="button" class="btn btn-sm" data-bhome>‹ 返回推荐</button>' +
        '<span id="book-lib-note"></span></div>' +
        '<div class="movie-grid" id="book-lib-grid"></div>' +
        '</div>' +
        '<div class="book-shelf-view" id="book-shelf" hidden>' +
        '<div class="book-lib-bar"><button type="button" class="btn btn-sm" data-bhome>‹ 返回推荐</button>' +
        '<button type="button" class="btn btn-sm" id="book-import-btn">导入书籍</button>' +
        '<button type="button" class="btn btn-sm" id="book-url-btn">直链下载</button>' +
        '<button type="button" class="btn btn-sm" id="book-sources-btn" aria-expanded="false">书源</button>' +
        '<button type="button" class="btn btn-sm" id="book-pair-btn" aria-expanded="false">设备配对</button></div>' +
        '<p class="book-shelf-note" id="book-shelf-note"></p>' +
        '<div class="book-urlpanel" id="book-urlpanel" hidden>' +
        '<p class="book-panel-title">直链下载</p>' +
        '<p class="book-panel-text">粘贴 EPUB/PDF/MOBI/AZW3/FB2/CBZ/TXT/MD 的直链。下载成功后链接会保存在该书的书目行里，' +
        '换设备导入 MD 后缺文件可凭它重新下载；链接失效只报错、不删记录。</p>' +
        '<div class="book-urlrow">' +
        '<input id="book-url-input" type="url" placeholder="https://…/book.epub" spellcheck="false" ' +
        'autocomplete="off" enterkeyhint="go" aria-label="书籍直链地址">' +
        '<button type="button" class="btn btn-sm btn-primary" id="book-url-go">下载并入架</button>' +
        '</div><p class="book-panel-hint" id="book-url-hint" role="status" aria-live="polite"></p>' +
        '</div>' +
        '<div class="book-sourcepanel" id="book-sourcepanel" hidden>' +
        '<p class="book-panel-title">书源（长期保存，随 MD 同步）</p>' +
        '<p class="book-panel-text">OPDS 目录可在书架内浏览下载（如 Gutenberg：https://www.gutenberg.org/ebooks.opds/）；' +
        '「直链」类型是可反复下载的单本书地址。删除 / 清空后下次落盘即从 MD 移除，不留垃圾。</p>' +
        '<div class="book-source-add">' +
        '<input id="book-source-name" type="text" placeholder="名称（可省略）" aria-label="书源名称">' +
        '<input id="book-source-url" type="url" placeholder="https://…" spellcheck="false" aria-label="书源地址">' +
        '<select id="book-source-type" aria-label="书源类型">' +
        '<option value="opds">OPDS 目录</option><option value="url">直链</option></select>' +
        '<button type="button" class="btn btn-sm btn-primary" id="book-source-add">添加</button>' +
        '<button type="button" class="btn btn-sm" id="book-source-clear">清空</button>' +
        '</div><p class="book-panel-hint" id="book-source-hint" role="status" aria-live="polite"></p>' +
        '<div class="book-source-list" id="book-source-list"></div>' +
        '</div>' +
        '<div class="book-pairpanel" id="book-pairpanel" hidden>' +
        '<p class="book-panel-title">设备配对（局域网拉取书籍）</p>' +
        '<p class="book-panel-text">两台设备连同一个 Wi-Fi，对方开着应用（桌面版 / serve.py / 手机 App）。' +
        '本机信息可在音乐页「同步」面板查看；填对方的地址与配对码并连接后，书卡上的「设备拉取」即可用。配对与音乐互取共用。</p>' +
        '<p class="book-panel-text" id="book-pair-self">正在读取本机配对信息…</p>' +
        '<div class="book-pair-form">' +
        '<input id="book-pair-address" type="text" placeholder="对方地址，如 192.168.1.5:8766" spellcheck="false" ' +
        'autocomplete="off" aria-label="对方设备地址">' +
        '<input id="book-pair-key" type="text" placeholder="对方的 6 位配对码" spellcheck="false" ' +
        'autocomplete="off" aria-label="对方设备配对码">' +
        '<button type="button" class="btn btn-sm btn-primary" id="book-pair-go">连接并保存</button>' +
        '</div><p class="book-panel-hint" id="book-pair-hint" role="status" aria-live="polite"></p>' +
        '</div>' +
        '<div class="book-feed" id="book-feed" hidden></div>' +
        '<div class="movie-controls book-controls">' +
        '<div class="movie-toolbar">' +
        '<label class="movie-search"><svg viewBox="0 0 24 24" aria-hidden="true">' +
        '<circle cx="11" cy="11" r="6.4"/><path d="m16 16 4 4"/></svg>' +
        '<input id="book-search" type="search" placeholder="搜索书架书名、作者" autocomplete="off" ' +
        'enterkeyhint="search" aria-label="搜索书架"></label>' +
        '</div></div>' +
        '<p class="book-import-status" id="book-import-status" role="status" aria-live="polite" hidden></p>' +
        '<div class="movie-grid book-grid" id="book-grid"></div>' +
        '</div>') +
      '</div>' +
      BOOK_DETAIL_SHELL +
      '<input id="book-file-input" type="file" hidden multiple ' +
      'accept=".epub,.pdf,.mobi,.azw3,.fb2,.cbz,.txt,.md">' +
      '</div>';
    document.body.appendChild(overlay);
    document.body.classList.add('modal-open');

    const scrollEl = overlay.querySelector('#book-scroll');
    const countNote = overlay.querySelector('#book-count-note');
    const closeButton = overlay.querySelector('.book-close');
    let observer = null; // 归档模式提前 return，声明必须先于 close() 可能被调用的时点

    /* ---- 视图切换：find 推荐首页 / shelf 书架 / wish·read 在线清单 ---- */
    let view = archiveMode ? 'archive' : 'find';
    const findEl = overlay.querySelector('#book-find');
    const libraryEl = overlay.querySelector('#book-library');
    const shelfEl = overlay.querySelector('#book-shelf');
    const detailUi = setupBookDetail(overlay, function (item) {
      renderLibButtons();
      refreshBookEntry();
      if (view === 'wish' || view === 'read') renderLibrary();
      if (view === 'shelf') render();
      if (view === 'find') {
        // 详情页标记后同步底层推荐卡的按钮；书留在推荐流里，下次推荐按收藏 / 已读记录排除。
        Array.prototype.forEach.call(findGrid.querySelectorAll('[data-bmark][data-id="' + item.id + '"]'),
          function (button) {
            const on = isBookMarked(button.dataset.bmark, item);
            button.classList.toggle('is-on', on);
            button.setAttribute('aria-pressed', String(on));
            button.textContent = (on ? '✓' : '＋') + ' ' +
              (button.dataset.bmark === 'wish' ? '想读' : '读过');
          });
      }
    }, archiveMode ? null : function (item) {
      const shelfHit = bookList().filter(function (entry) {
        return (item.id && entry.key === item.id) ||
          (BookRecord.bookMarkTitleKey(entry) &&
            BookRecord.bookMarkTitleKey(entry) === BookRecord.bookMarkTitleKey(item));
      })[0];
      detailUi.close();
      openShelf();
      if (shelfHit) {
        openBookReader(shelfHit);
        return;
      }
      // 引导到现有获取管线：打开直链面板并提示（微信读书不提供正文下载）。
      const urlPanel = overlay.querySelector('#book-urlpanel');
      const urlHint = overlay.querySelector('#book-url-hint');
      if (urlPanel && urlPanel.hidden) overlay.querySelector('#book-url-btn').click();
      if (urlHint) {
        urlHint.textContent = '想读《' + item.title + '》：粘贴它的 EPUB/PDF 直链下载入架，' +
          '或用「书源」浏览 OPDS 目录、本地导入；也可点详情页的「在微信读书打开」在线阅读。';
      }
    });

    function renderLibButtons() {
      if (archiveMode) return;
      const counts = bookCounts();
      const values = { shelf: bookList().length, wish: counts.wish, read: counts.read };
      Array.prototype.forEach.call(overlay.querySelectorAll('[data-blib]'), function (button) {
        const kind = button.dataset.blib;
        const on = view === kind;
        button.classList.toggle('is-active', on);
        button.setAttribute('aria-pressed', String(on));
        const badge = button.querySelector('[data-blib-count]');
        if (badge) badge.textContent = String(values[kind] || 0);
      });
    }

    function showView(next) {
      view = next;
      if (findEl) findEl.hidden = next !== 'find';
      if (libraryEl) libraryEl.hidden = next !== 'wish' && next !== 'read';
      if (shelfEl) shelfEl.hidden = next !== 'shelf';
      renderLibButtons();
      if (scrollEl) scrollEl.scrollTop = 0;
    }

    function goHome() {
      if (archiveMode) return;
      showView('find');
      applySortOptions();
      if (!feed.items.length && !feed.loading && feed.online === true) resetFeed();
      renderFindStatus();
    }

    function openShelf() {
      showView('shelf');
      render();
      refreshPresence();
    }

    function openLibrary(kind) {
      showView(kind);
      applySortOptions();
      renderLibrary();
    }

    /* ---- 推荐流（仿找电影：随机深页 + 已收藏/已展示排除 + 换一批） ---- */
    const filters = { category: '全部', rating: '全部', decade: '全部', sort: 'default', query: '' };
    const feed = {
      online: null, items: [], shown: {}, page: 1, searchIdx: 0,
      hasMore: true, loading: false, token: 0, error: '', note: ''
    };
    const findGrid = overlay.querySelector('#book-find-grid');
    const findCount = overlay.querySelector('#book-find-count');
    const moreButton = overlay.querySelector('#book-more');
    const findSearch = overlay.querySelector('#book-find-search');
    const sortSelect = overlay.querySelector('#book-sort');
    const shuffleButton = overlay.querySelector('#book-shuffle');

    function chipRow(attr, values, active) {
      return values.map(function (value) {
        const on = value === active;
        return '<button type="button" class="filter-chip' + (on ? ' is-active' : '') +
          '" data-' + attr + '="' + esc(value) + '" aria-pressed="' + on + '">' + esc(value) + '</button>';
      }).join('');
    }

    function renderFilterChips() {
      if (archiveMode) return;
      const catEl = overlay.querySelector('#book-cat-chips');
      const cats = ['全部'].concat(window.BookSource ? BookSource.categories() : []);
      if (cats.indexOf(filters.category) < 0) filters.category = '全部';
      catEl.innerHTML = chipRow('bcat', cats, filters.category);
      overlay.querySelector('#book-rating-chips').innerHTML =
        chipRow('brating', ['全部'].concat(Object.keys(BOOK_RATING_MIN)), filters.rating);
      // 年代筛选只有 Open Library 有可靠的首版年份字段（微信读书不提供，如实不显示）。
      const ol = window.BookSource && BookSource.state().provider === 'openlibrary';
      overlay.querySelector('#book-decade-row').hidden = !ol;
      overlay.querySelector('#book-decade-chips').innerHTML =
        chipRow('bdecade', BOOK_DECADES.map(function (item) { return item.label; }), filters.decade);
    }

    function feedSortOptions() {
      const ol = window.BookSource && BookSource.state().provider === 'openlibrary';
      return [
        { value: 'default', label: '综合排序' },
        { value: 'rating', label: '评分最高' },
        ol ? { value: 'new', label: '最新收录' } : { value: 'hot', label: '在读最多' }
      ];
    }

    function applySortOptions() {
      if (!sortSelect) return;
      const list = view === 'wish' || view === 'read' ? BOOK_LIB_SORTS : feedSortOptions();
      const values = list.map(function (item) { return item.value; });
      if (values.indexOf(filters.sort) < 0) filters.sort = list[0].value;
      sortSelect.innerHTML = list.map(function (item) {
        return '<option value="' + esc(item.value) + '">' + esc(item.label) + '</option>';
      }).join('');
      sortSelect.value = filters.sort;
      shuffleButton.hidden = view !== 'find';
      const controls = overlay.querySelector('#book-find-controls');
      // 清单页共用搜索与筛选条：把控制条挪进当前视图顶部。
      if (view === 'wish' || view === 'read') libraryEl.insertBefore(controls, libraryEl.querySelector('.movie-grid'));
      else findEl.insertBefore(controls, findEl.firstChild);
    }

    function requestPage() {
      if (feed.online !== true || !window.BookSource) {
        return Promise.resolve({ items: [], hasMore: false, offline: true });
      }
      const keyword = filters.query.trim();
      const decade = BOOK_DECADES.filter(function (item) { return item.label === filters.decade; })[0] || {};
      const payload = {
        q: keyword,
        category: filters.category === '全部' ? '' : filters.category,
        minRating: BOOK_RATING_MIN[filters.rating] || 0,
        sort: filters.sort,
        from: decade.from,
        to: decade.to,
        page: feed.page,
        idx: feed.searchIdx
      };
      return keyword ? BookSource.search(payload) : BookSource.discover(payload);
    }

    function renderFindStatus() {
      if (view !== 'find' || !findCount) return;
      let show = true;
      if (feed.error) {
        findCount.innerHTML = '<span class="movie-error">' + esc(feed.error) +
          '</span><button type="button" class="movie-retry" data-bretry>重试</button>';
      } else if (feed.loading && !feed.items.length) {
        findCount.textContent = '正在加载书库…';
      } else if (feed.online === null) {
        findCount.textContent = '正在连接书源…';
      } else if (feed.online !== true) {
        const state = window.BookSource ? BookSource.state() : { error: '' };
        findCount.innerHTML = '<span class="movie-offline">书源没连上：' +
          esc(state.error || '网络异常') + '。书架 / 想读 / 读过仍可离线使用。</span>' +
          '<button type="button" class="movie-retry" data-bstart>重新检测</button>';
      } else if (!feed.items.length) {
        findCount.textContent = feed.note || '没有符合条件的书，换个筛选条件或关键词试试。';
      } else if (feed.note) {
        findCount.innerHTML = '<span class="movie-note">' + esc(feed.note) + '</span>';
      } else {
        show = false;
        findCount.innerHTML = '';
      }
      findCount.hidden = !show;
      moreButton.hidden = !feed.hasMore || !!feed.error || feed.online !== true;
      moreButton.disabled = feed.loading;
      moreButton.textContent = '加载中…';
    }

    function skeleton() {
      findGrid.innerHTML = new Array(9).join('<div class="movie-skeleton" aria-hidden="true"></div>');
    }

    function clearSkeleton() {
      Array.prototype.forEach.call(findGrid.querySelectorAll('.movie-skeleton'), function (node) {
        node.remove();
      });
    }

    function fetchChunk(token, remaining) {
      const used = {};
      feed.items.forEach(function (item) { used[item.id] = true; });
      return requestPage().then(function (page) {
        if (token !== feed.token) return { items: [], hasMore: false };
        const items = Array.isArray(page.items) ? page.items : [];
        const hideSaved = !filters.query.trim();
        const visible = items.filter(function (item) {
          if (!item || !item.id || used[item.id] || feed.shown[item.id]) return false;
          if (hideSaved && (isBookSaved(item) || bookSeen(item))) return false;
          used[item.id] = true;
          return true;
        });
        visible.forEach(function (item) {
          feed.shown[item.id] = true;
          rememberBook(item);
        });
        feed.page = page.nextIdx || feed.page + 1;
        feed.searchIdx = page.nextIdx || feed.searchIdx + 20;
        feed.hasMore = !!page.hasMore && items.length > 0;
        feed.note = page.note || '';
        if (!visible.length && remaining > 0 && feed.hasMore) {
          return fetchChunk(token, remaining - 1);
        }
        return { items: visible, hasMore: feed.hasMore };
      });
    }

    function loadMore() {
      if (feed.loading || !feed.hasMore || feed.error || feed.online !== true) return;
      const token = feed.token;
      const isFirst = !feed.items.length;
      feed.loading = true;
      renderFindStatus();
      fetchChunk(token, isFirst ? 6 : 3).then(function (result) {
        if (token !== feed.token) return;
        feed.loading = false;
        feed.items = feed.items.concat(result.items);
        clearSkeleton();
        if (result.items.length) {
          findGrid.insertAdjacentHTML('beforeend', result.items.map(function (item) {
            return bookCardMarkup(item);
          }).join(''));
        }
        renderFindStatus();
        if (result.items.length) autoLoad();
      }).catch(function (error) {
        if (token !== feed.token) return;
        feed.loading = false;
        feed.error = '加载失败：' + (error && error.message ? error.message : '网络异常');
        renderFindStatus();
      });
    }

    // 自动加载：内容没撑满视口就继续取下一页，无需用户点「加载更多」。
    function autoLoad() {
      if (view !== 'find' || moreButton.hidden || feed.loading || !feed.hasMore ||
          feed.error || feed.online !== true) return;
      const box = moreButton.getBoundingClientRect();
      if (box.height && box.top < scrollEl.getBoundingClientRect().bottom + 320) loadMore();
    }

    function resetFeed() {
      feed.token += 1;
      feed.items = [];
      const keyword = filters.query.trim();
      // 搜索从第 1 页 / idx 0 开始；推荐流随机取页（榜单页与各分类深页轮换）。
      feed.page = keyword ? 1 : 1 + Math.floor(Math.random() *
        Math.max(1, window.BookSource ? BookSource.maxPage() : 1));
      feed.searchIdx = 0;
      feed.hasMore = true;
      feed.loading = false;
      feed.error = '';
      feed.note = '';
      findGrid.innerHTML = '';
      skeleton();
      renderFindStatus();
      scrollEl.scrollTop = 0;
      loadMore();
    }

    // 换一批：不动用户选的筛选条件，随机换页并排除已展示 / 已收藏。
    function shuffleFeed() {
      if (feed.loading || feed.online !== true) return;
      resetFeed();
    }

    /* ---- 想读 / 读过清单页 ---- */
    const libGrid = overlay.querySelector('#book-lib-grid');
    const libNote = overlay.querySelector('#book-lib-note');

    function libraryFiltered() {
      const needle = filters.query.trim().toLowerCase();
      const minRating = BOOK_RATING_MIN[filters.rating] || 0;
      let list = bookCollectionList(view).filter(function (item) {
        if (filters.category !== '全部' && (item.genres || []).indexOf(filters.category) < 0) return false;
        if (minRating && !((item.rating || 0) >= minRating)) return false;
        if (needle && (item.title + ' ' + item.author).toLowerCase().indexOf(needle) < 0) return false;
        return true;
      });
      const sort = filters.sort;
      list = list.slice().sort(function (a, b) {
        if (sort === 'rating') return (b.rating || 0) - (a.rating || 0);
        if (sort === 'year') return String(b.year || '').localeCompare(String(a.year || ''));
        if (sort === 'title') return String(a.title || '').localeCompare(String(b.title || ''), 'zh-Hans-CN');
        return String(b.added || '').localeCompare(String(a.added || ''));
      });
      return list;
    }

    function renderLibrary() {
      if (view !== 'wish' && view !== 'read') return;
      if (dedupeBookLibrary()) {
        markDirty();
        renderLibButtons();
        refreshBookEntry();
      }
      const all = bookCollectionList(view);
      const list = libraryFiltered();
      libNote.textContent = view === 'wish' ? '想读 ' + all.length + ' 本' : '读过 ' + all.length + ' 本';
      libGrid.innerHTML = list.length
        ? list.map(function (item) { return bookCardMarkup(item, { remove: true, added: true }); }).join('')
        : '<p class="movie-empty">' + (all.length
          ? '没有符合条件的书，换个关键词或筛选条件试试。'
          : view === 'wish'
            ? '还没有想读的书 · 在推荐流或详情里点「＋ 想读」把书存进来。'
            : '还没有读过的书 · 在推荐流或详情里点「＋ 读过」记录一下。') + '</p>';
    }

    /* ---- 书架（原有全部功能：导入 / 直链 / 书源 / 配对 / 阅读进度） ---- */
    const grid = overlay.querySelector('#book-grid');
    const shelfNote = overlay.querySelector('#book-shelf-note');
    const searchInput = overlay.querySelector('#book-search');
    const feedEl = overlay.querySelector('#book-feed');
    const controlsEl = shelfEl ? shelfEl.querySelector('.book-controls') : null;
    const importStatus = overlay.querySelector('#book-import-status');
    let present = new Set();

    function currentList() {
      let list = bookList().slice().sort(function (a, b) {
        return String(b.added || '').localeCompare(String(a.added || ''));
      });
      const needle = searchInput ? searchInput.value.trim().toLowerCase() : '';
      if (needle) {
        list = list.filter(function (item) {
          return (item.title + ' ' + item.author).toLowerCase().indexOf(needle) >= 0;
        });
      }
      return list;
    }

    function cardHtml(item) {
      const missing = !present.has(item.hash + '.' + item.ext);
      const status = bookStatusOf(item);
      const meta = [item.author, item.ext.toUpperCase(),
        item.progress ? '读到 ' + item.progress + '%' : ''].filter(Boolean).join(' · ');
      const actions =
        (missing && item.source ? '<button type="button" class="book-redl" data-book-redl="' + esc(item.hash) + '">重新下载</button>' : '') +
        (missing ? '<button type="button" class="book-redl" data-book-pull="' + esc(item.hash) + '">设备拉取</button>' : '') +
        '<button type="button" class="movie-remove" data-book-remove="' + esc(item.hash) +
        '" aria-label="从书架删除《' + esc(item.title) + '》">删除</button>';
      return '<article class="movie-card book-card" data-book="' + esc(item.hash) + '">' +
        '<button type="button" class="movie-poster is-plain book-cover" data-book-open="' + esc(item.hash) +
        '" aria-label="阅读《' + esc(item.title) + '》">' +
        '<span class="movie-poster-fallback">' + esc(item.title.slice(0, 4)) + '</span>' +
        (item.progress ? '<span class="book-progress-badge">' + item.progress + '%</span>' : '') +
        (missing ? '<span class="book-missing-badge">本机缺文件</span>' : '') +
        '</button>' +
        '<div class="movie-body"><h3 class="movie-name">' +
        '<button type="button" class="movie-name-btn" data-book-open="' + esc(item.hash) + '">' +
        esc(item.title) + '</button></h3>' +
        (meta ? '<p class="movie-meta">' + esc(meta) + '</p>' : '') +
        '<div class="movie-marks book-marks">' +
        '<button type="button" class="movie-mark' + (status === 'wish' ? ' is-on' : '') +
        '" data-book-wish="' + esc(item.hash) + '" aria-pressed="' + (status === 'wish') + '">想读</button>' +
        '<button type="button" class="movie-mark' + (status === 'read' ? ' is-on' : '') +
        '" data-book-read="' + esc(item.hash) + '" aria-pressed="' + (status === 'read') + '">读过</button>' +
        '</div>' +
        (actions ? '<div class="book-card-actions">' + actions + '</div>' : '') +
        '</div></article>';
    }

    /* ---- 设备配对：与音乐互取共用一份配对记录（MusicLocal.peers） ---- */
    const pairBtn = overlay.querySelector('#book-pair-btn');
    const pairPanel = overlay.querySelector('#book-pairpanel');
    const pairAddress = overlay.querySelector('#book-pair-address');
    const pairKey = overlay.querySelector('#book-pair-key');
    const pairGo = overlay.querySelector('#book-pair-go');
    const pairHint = overlay.querySelector('#book-pair-hint');
    const pairSelf = overlay.querySelector('#book-pair-self');
    if (pairBtn) pairBtn.addEventListener('click', function () {
      pairPanel.hidden = !pairPanel.hidden;
      pairBtn.setAttribute('aria-expanded', String(!pairPanel.hidden));
      if (pairPanel.hidden) return;
      const saved = window.MusicLocal ? MusicLocal.peers() : [];
      if (saved[0]) {
        pairAddress.value = saved[0].address || '';
        pairKey.value = saved[0].key || '';
      }
      if (!window.MusicLocal) { pairSelf.textContent = '当前环境不支持设备互取。'; return; }
      MusicLocal.localInfo().then(function (info) {
        if (!pairSelf.isConnected) return;
        if (!info || !info.key) {
          pairSelf.textContent = '当前环境没有配对服务：本机运行 serve.py 或桌面版 / 手机 App 后可互取。';
          return;
        }
        pairSelf.textContent = '本机地址：' + ((info.lan || []).join('、') || '未检测到局域网地址') +
          ' · 配对码：' + info.key + '（告诉另一台设备即可拉取）';
      });
    });
    if (pairGo) pairGo.addEventListener('click', async function () {
      const address = pairAddress.value.trim();
      const key = pairKey.value.trim();
      if (!address || !key) { pairHint.textContent = '请先填对方地址和配对码。'; return; }
      pairGo.disabled = true;
      pairHint.textContent = '正在连接对方设备…';
      try {
        // peerList 走音乐目录探测连通性；书籍拉取用同一份配对记录。
        await MusicLocal.peerList(address, key);
        MusicLocal.savePeers([{ address: address, key: key }]);
        pairHint.textContent = '已连接并保存 · 书卡上的「设备拉取」现在可用。';
      } catch (err) {
        pairHint.textContent = '连不上：' + (err && err.message ? err.message : '检查地址 / 配对码 / 是否同一 Wi-Fi');
      } finally {
        pairGo.disabled = false;
      }
    });

    function render() {
      if (archiveMode || !grid) return;
      const list = currentList();
      const counts = bookCounts();
      shelfNote.textContent = '共 ' + counts.total + ' 本 · 想读 ' + counts.wish + ' · 读过 ' + counts.read +
        ' · 书本体存本机 ' + BookLocal.dirName() + '/（书在 ebooks/、封面在 pictures/），元数据随 MD 同步';
      grid.innerHTML = list.length
        ? list.map(cardHtml).join('')
        : '<p class="movie-empty">书架还是空的 · 点「导入书籍」选本地文件，或把文件拖进本页，或用「直链下载」/「书源」获取。</p>';
      // 封面异步补：不阻塞首屏渲染。
      list.forEach(function (item) {
        if (!item.cover) return;
        BookLocal.coverSrc(item).then(function (src) {
          if (!src || !overlay.isConnected) return;
          const cover = grid.querySelector('[data-book="' + item.hash + '"] .book-cover');
          if (!cover || cover.querySelector('img')) return;
          const img = document.createElement('img');
          img.className = 'movie-poster-img';
          img.alt = '';
          img.loading = 'lazy';
          img.decoding = 'async';
          img.src = src;
          cover.classList.remove('is-plain');
          cover.prepend(img);
        }).catch(function () { /* 文字兜底封面 */ });
      });
    }
    bookShelfRefresh = render;
    bookShelfImport = archiveMode ? null : function (files) {
      openShelf();
      importBookFiles(files);
    };

    function refreshPresence() {
      BookLocal.listPresent(true).then(function (set) {
        present = set;
        if (overlay.isConnected && view === 'shelf') render();
      }).catch(function () { /* 按缺失渲染 */ });
    }

    /* ---- 关闭 / 返回层级：详情 → OPDS → 二级页 → 关闭模块 ---- */
    function close() {
      if (!overlay.isConnected) return;
      if (observer) observer.disconnect();
      overlay.remove();
      document.body.classList.remove('modal-open');
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('hashchange', close);
      bookShelfRefresh = null;
      bookShelfImport = null;
      refreshBookEntry();
      const entry = app.querySelector('[data-books-open]');
      if (entry) entry.focus();
    }
    function back() {
      if (detailUi.isOpen()) { detailUi.close(); return; }
      if (feedEl && !feedEl.hidden) { exitFeed(); return; }
      if (!archiveMode && view !== 'find') { goHome(); return; }
      close();
    }
    function onKey(event) {
      if (event.key !== 'Escape') return;
      if (window.BookReader && BookReader.isOpen()) return; // 阅读器自己处理 Esc
      event.preventDefault();
      back();
    }
    document.addEventListener('keydown', onKey);
    window.addEventListener('hashchange', close);
    overlay.addEventListener('click', function (event) {
      if (event.target === overlay) close();
    });
    closeButton.addEventListener('click', back);
    if (searchInput) searchInput.addEventListener('input', render);

    /* ---- 导入 / 直链 / 进度提示 ---- */
    function showImportStatus(text, isError) {
      if (!importStatus) return;
      importStatus.hidden = !text;
      importStatus.textContent = text || '';
      importStatus.classList.toggle('is-error', !!isError);
    }

    const fileInput = overlay.querySelector('#book-file-input');
    const importBtn = overlay.querySelector('#book-import-btn');
    if (importBtn) importBtn.addEventListener('click', function () { fileInput.click(); });
    async function importBookFiles(files) {
      if (!files.length) return;
      const known = new Set(bookList().map(function (item) { return item.hash; }));
      showImportStatus('正在导入…');
      try {
        const res = await BookLocal.importFiles(files, known, function (done, total, label) {
          showImportStatus(label ? '正在导入 ' + (done + 1) + '/' + total + '：' + label : '');
        });
        res.added.forEach(addBookItem);
        if (res.added.length) { markDirty(); refreshBookEntry(); renderLibButtons(); }
        refreshPresence();
        const bits = [];
        if (res.added.length) bits.push('入架 ' + res.added.length + ' 本');
        if (res.dup) bits.push('跳过重复 ' + res.dup + ' 本');
        if (res.failed.length) {
          bits.push('失败 ' + res.failed.length + ' 个：' +
            res.failed.map(function (f) { return f.name + '（' + f.error + '）'; }).join('；'));
        }
        showImportStatus(bits.join(' · '), res.failed.length > 0);
      } catch (err) {
        // 管线整体异常也要收敛状态，不能停在「正在导入…」。
        showImportStatus(err && err.message ? err.message : '导入失败', true);
      }
    }
    if (fileInput) fileInput.addEventListener('change', function () {
      const files = Array.from(fileInput.files || []);
      fileInput.value = '';
      importBookFiles(files);
    });
    /* 拖拽入架：与「导入书籍」同管线，但绕开系统文件对话框——
     * 对话框在 OneDrive / 网络目录等 shell 命名空间下可能未响应，拖拽是可靠退路。
     * stopPropagation 阻止全局 MD 拖拽把书籍字节误解析成日历。 */
    if (!archiveMode) {
      let dropDepth = 0;
      function dropHasFiles(event) {
        const types = event.dataTransfer && event.dataTransfer.types;
        return !!types && Array.prototype.indexOf.call(types, 'Files') !== -1;
      }
      overlay.addEventListener('dragenter', function (event) {
        if (!dropHasFiles(event)) return;
        event.preventDefault();
        event.stopPropagation();
        dropDepth += 1;
        overlay.classList.add('is-drop');
      });
      overlay.addEventListener('dragover', function (event) {
        if (!dropHasFiles(event)) return;
        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = 'copy';
      });
      overlay.addEventListener('dragleave', function (event) {
        if (!dropHasFiles(event)) return;
        event.stopPropagation();
        dropDepth = Math.max(0, dropDepth - 1);
        if (!dropDepth) overlay.classList.remove('is-drop');
      });
      overlay.addEventListener('drop', function (event) {
        if (!dropHasFiles(event)) return;
        event.preventDefault();
        event.stopPropagation();
        dropDepth = 0;
        overlay.classList.remove('is-drop');
        openShelf();
        importBookFiles(Array.from(event.dataTransfer.files || []));
      });
    }

    const urlBtn = overlay.querySelector('#book-url-btn');
    const urlPanel = overlay.querySelector('#book-urlpanel');
    const urlInput = overlay.querySelector('#book-url-input');
    const urlHint = overlay.querySelector('#book-url-hint');
    const urlGo = overlay.querySelector('#book-url-go');
    if (urlBtn) urlBtn.addEventListener('click', function () {
      urlPanel.hidden = !urlPanel.hidden;
      if (!urlPanel.hidden) urlInput.focus();
    });
    async function downloadIntoShelf(url) {
      const known = new Set(bookList().map(function (item) { return item.hash; }));
      const res = await BookLocal.importFromUrl(url, known);
      if (res.dup) {
        const hit = findBook(res.hash);
        if (hit && !hit.source) { hit.source = url; markDirty(); }
        return '这本书已在书架（重复下载已跳过）';
      }
      addBookItem(res.item);
      markDirty();
      refreshBookEntry();
      renderLibButtons();
      refreshPresence();
      return '已入架：《' + res.item.title + '》';
    }
    if (urlGo) urlGo.addEventListener('click', async function () {
      const url = BookRecord.httpUrl(urlInput.value);
      if (!url) { urlHint.textContent = '请输入合法的 http/https 直链'; return; }
      urlGo.disabled = true;
      urlHint.textContent = '正在下载…';
      try {
        urlHint.textContent = await downloadIntoShelf(url);
        urlInput.value = '';
      } catch (err) {
        urlHint.textContent = err && err.message ? err.message : '下载失败';
      } finally {
        urlGo.disabled = false;
      }
    });
    if (urlInput) urlInput.addEventListener('keydown', function (event) {
      if (event.key === 'Enter') { event.preventDefault(); urlGo.click(); }
    });

    /* ---- 书源面板：添加 / 删除 / 清空 / 浏览 ---- */
    const sourcesBtn = overlay.querySelector('#book-sources-btn');
    const sourcePanel = overlay.querySelector('#book-sourcepanel');
    const sourceListEl = overlay.querySelector('#book-source-list');
    const sourceHint = overlay.querySelector('#book-source-hint');
    function renderSources() {
      if (!sourceListEl) return;
      const list = bookSourceList();
      sourceListEl.innerHTML = list.length ? list.map(function (source, index) {
        return '<div class="book-source-row" data-source="' + index + '">' +
          '<div class="book-source-info"><b>' + esc(source.name) + '</b>' +
          '<span class="book-source-url">' + esc(source.url) + '</span></div>' +
          '<span class="book-source-type">' + (source.type === 'url' ? '直链' : 'OPDS') + '</span>' +
          '<button type="button" class="btn btn-sm" data-source-browse="' + index + '">' +
          (source.type === 'url' ? '下载' : '浏览') + '</button>' +
          '<button type="button" class="book-source-del" data-source-del="' + index +
          '" aria-label="删除书源 ' + esc(source.name) + '">删除</button>' +
          '</div>';
      }).join('') : '<p class="book-source-empty">还没有书源 · 添加一个 OPDS 目录或直链，长期保存随 MD 同步。</p>';
    }
    if (sourcesBtn) sourcesBtn.addEventListener('click', function () {
      sourcePanel.hidden = !sourcePanel.hidden;
      sourcesBtn.setAttribute('aria-expanded', String(!sourcePanel.hidden));
      if (!sourcePanel.hidden) renderSources();
    });
    const sourceAddBtn = overlay.querySelector('#book-source-add');
    if (sourceAddBtn) sourceAddBtn.addEventListener('click', function () {
      const url = BookRecord.httpUrl(overlay.querySelector('#book-source-url').value);
      if (!url) { sourceHint.textContent = '请输入合法的 http/https 地址'; return; }
      const list = bookSourceList();
      if (list.some(function (entry) { return entry.url === url; })) {
        sourceHint.textContent = '这个地址已在书源列表里';
        return;
      }
      const name = overlay.querySelector('#book-source-name').value.trim() || url;
      const type = overlay.querySelector('#book-source-type').value === 'url' ? 'url' : 'opds';
      list.push(BookRecord.normalizeBookSource({ name: name, url: url, type: type }));
      overlay.querySelector('#book-source-name').value = '';
      overlay.querySelector('#book-source-url').value = '';
      sourceHint.textContent = '已添加，随下次落盘写进 MD';
      markDirty();
      renderSources();
    });
    const sourceClearBtn = overlay.querySelector('#book-source-clear');
    if (sourceClearBtn) sourceClearBtn.addEventListener('click', function () {
      if (!bookSourceList().length) { sourceHint.textContent = '书源列表已是空的'; return; }
      if (!window.confirm('清空全部书源？下次落盘后 MD 里的「书源」章节将整体移除。')) return;
      bookSourceList().length = 0;
      sourceHint.textContent = '已清空，MD 不再保留书源章节';
      markDirty();
      renderSources();
    });
    if (sourceListEl) sourceListEl.addEventListener('click', async function (event) {
      const del = event.target.closest('[data-source-del]');
      if (del) {
        const index = Number(del.dataset.sourceDel);
        const source = bookSourceList()[index];
        if (!source) return;
        if (!window.confirm('删除书源「' + source.name + '」？下次落盘后 MD 里该行消失。')) return;
        bookSourceList().splice(index, 1);
        markDirty();
        renderSources();
        return;
      }
      const browse = event.target.closest('[data-source-browse]');
      if (browse) {
        const source = bookSourceList()[Number(browse.dataset.sourceBrowse)];
        if (!source) return;
        if (source.type === 'url') {
          sourceHint.textContent = '正在下载…';
          try {
            sourceHint.textContent = await downloadIntoShelf(source.url);
          } catch (err) {
            sourceHint.textContent = err && err.message ? err.message : '下载失败';
          }
          return;
        }
        browseOpds(source, source.url);
      }
    });

    /* ---- OPDS 浏览（foliate-js opds.js，纯前端 Atom 解析） ---- */
    const feedStack = [];
    function exitFeed() {
      feedStack.length = 0;
      feedEl.hidden = true;
      feedEl.innerHTML = '';
      grid.hidden = false;
      if (controlsEl) controlsEl.hidden = false;
    }
    async function fetchOpdsDoc(url) {
      let text;
      if (bridgeFile()) {
        const res = await LifeBridgeClient.call('fetch_url', { url: url, maxBytes: 8 * 1024 * 1024 });
        if (res && res.ok && res.dataUrl) {
          text = await (await fetch(res.dataUrl)).text();
        } else if (res && res.error && res.error !== '桥不可用') {
          throw new Error(res.error);
        }
      }
      if (text == null) {
        let resp;
        try {
          resp = await fetch(url, { cache: 'no-store' });
        } catch (err) {
          throw new Error('书源不可达（CORS 或网络）。可在桌面版/安卓版里访问该源');
        }
        if (!resp.ok) throw new Error('书源返回 HTTP ' + resp.status);
        text = await resp.text();
      }
      const doc = new DOMParser().parseFromString(text, 'application/xml');
      if (doc.querySelector('parsererror')) throw new Error('书源返回的不是有效的 OPDS/Atom 文档');
      return doc;
    }
    async function browseOpds(source, url) {
      feedEl.hidden = false;
      grid.hidden = true;
      if (controlsEl) controlsEl.hidden = true;
      feedEl.innerHTML = '<p class="book-feed-status" role="status">正在打开书源…</p>';
      try {
        const OPDS = await BookLocal.loadOpds();
        const doc = await fetchOpdsDoc(url);
        const feed = OPDS.getFeed(doc);
        feedStack.push(url);
        renderFeed(source, url, feed, OPDS);
      } catch (err) {
        feedEl.innerHTML = '<p class="book-feed-status is-error">' +
          esc(err && err.message ? err.message : '打开书源失败') + '</p>' +
          '<button type="button" class="btn btn-sm" data-feed-exit>返回书架</button>';
      }
    }
    function renderFeed(source, url, feed, OPDS) {
      const parts = [];
      parts.push('<div class="book-feed-bar">' +
        (feedStack.length > 1 ? '<button type="button" class="btn btn-sm" data-feed-back>‹ 上级</button>' : '') +
        '<b>' + esc((feed.metadata && feed.metadata.title) || source.name) + '</b>' +
        '<button type="button" class="btn btn-sm" data-feed-exit>返回书架</button></div>');
      const searchLink = (feed.links || []).filter(function (link) {
        return (link.rel || []).indexOf('search') >= 0 && link.href;
      })[0];
      if (searchLink) {
        parts.push('<div class="book-feed-search"><input type="search" id="book-feed-q" ' +
          'placeholder="搜索该书源…" aria-label="搜索书源" enterkeyhint="search">' +
          '<button type="button" class="btn btn-sm" data-feed-search>搜索</button></div>');
      }
      (feed.navigation || []).forEach(function (nav) {
        const href = nav.href ? new URL(nav.href, url).href : '';
        if (!href) return;
        parts.push('<button type="button" class="book-feed-nav" data-feed-nav="' + esc(href) + '">' +
          esc(nav.title || href) +
          (nav[OPDS.SYMBOL.SUMMARY] ? '<small>' + esc(nav[OPDS.SYMBOL.SUMMARY]) + '</small>' : '') +
          '</button>');
      });
      (feed.publications || []).forEach(function (pub, index) {
        const meta = pub.metadata || {};
        const author = (meta.author || []).map(function (person) { return person.name; }).filter(Boolean).join(' / ');
        const acq = (pub.links || []).filter(function (link) {
          return (link.rel || []).some(function (rel) {
            return rel && rel.indexOf(OPDS.REL.ACQ) === 0;
          }) && link.href;
        });
        const usable = acq.filter(function (link) {
          const type = String(link.type || '').split(';')[0];
          return Object.keys(BookLocal.BOOK_MIME).some(function (ext) {
            return BookLocal.BOOK_MIME[ext] === type;
          }) || /\.(epub|pdf|mobi|azw3|fb2|cbz|txt|md)(\?|$)/i.test(link.href);
        })[0] || acq[0];
        const cover = (pub.images || [])[0];
        parts.push('<div class="book-feed-pub" data-pub="' + index + '">' +
          (cover ? '<img class="book-feed-cover" loading="lazy" alt="" src="' +
            esc(new URL(cover.href, url).href) + '">' : '') +
          '<div class="book-feed-info"><b>' + esc(meta.title || '未命名') + '</b>' +
          (author ? '<span>' + esc(author) + '</span>' : '') +
          '</div>' +
          (usable ? '<button type="button" class="btn btn-sm btn-primary" data-feed-get="' +
            esc(new URL(usable.href, url).href) + '">下载</button>' : '<span class="book-feed-noacq">无可下载格式</span>') +
          '</div>');
      });
      const next = (feed.links || []).filter(function (link) {
        return (link.rel || []).indexOf('next') >= 0 && link.href;
      })[0];
      if (next) {
        parts.push('<button type="button" class="btn btn-sm book-feed-more" data-feed-nav="' +
          esc(new URL(next.href, url).href) + '">下一页</button>');
      }
      if (!(feed.navigation || []).length && !(feed.publications || []).length) {
        parts.push('<p class="book-feed-status">这个目录是空的</p>');
      }
      parts.push('<p class="book-panel-hint" id="book-feed-hint" role="status" aria-live="polite"></p>');
      feedEl.innerHTML = parts.join('');
      feedEl.__opds = { source: source, url: url, OPDS: OPDS, searchLink: searchLink };
    }
    if (feedEl) feedEl.addEventListener('click', async function (event) {
      const ctx = feedEl.__opds || {};
      if (event.target.closest('[data-feed-exit]')) { exitFeed(); render(); return; }
      if (event.target.closest('[data-feed-back]')) {
        feedStack.pop();
        const parent = feedStack[feedStack.length - 1];
        if (parent) { feedStack.pop(); browseOpds(ctx.source, parent); }
        else exitFeed();
        return;
      }
      const nav = event.target.closest('[data-feed-nav]');
      if (nav) { browseOpds(ctx.source, nav.dataset.feedNav); return; }
      const searchBtn = event.target.closest('[data-feed-search]');
      if (searchBtn && ctx.searchLink) {
        const q = (overlay.querySelector('#book-feed-q') || {}).value || '';
        if (!q.trim()) return;
        try {
          const searchUrl = ctx.searchLink.href.indexOf('{') >= 0
            ? ctx.searchLink.href.replace(/\{[^}]*searchTerms[^}]*\}/g, encodeURIComponent(q.trim()))
              .replace(/\{[^}]*\?\}/g, '')
            : ctx.searchLink.href + encodeURIComponent(q.trim());
          browseOpds(ctx.source, new URL(searchUrl, ctx.url).href);
        } catch (err) { /* 模板异常忽略 */ }
        return;
      }
      const get = event.target.closest('[data-feed-get]');
      if (get) {
        const hint = overlay.querySelector('#book-feed-hint');
        get.disabled = true;
        if (hint) hint.textContent = '正在下载…';
        try {
          const message = await downloadIntoShelf(get.dataset.feedGet);
          if (hint) hint.textContent = message;
        } catch (err) {
          if (hint) hint.textContent = err && err.message ? err.message : '下载失败';
        } finally {
          get.disabled = false;
        }
      }
    });

    /* ---- 书卡交互（书架） ---- */
    if (grid) grid.addEventListener('click', async function (event) {
      const wish = event.target.closest('[data-book-wish]');
      if (wish) {
        const item = findBook(wish.dataset.bookWish);
        if (item) { toggleBookStatus(item, 'wish'); render(); renderLibButtons(); }
        return;
      }
      const read = event.target.closest('[data-book-read]');
      if (read) {
        const item = findBook(read.dataset.bookRead);
        if (item) { toggleBookStatus(item, 'read'); render(); renderLibButtons(); }
        return;
      }
      const remove = event.target.closest('[data-book-remove]');
      if (remove) {
        const item = findBook(remove.dataset.bookRemove);
        if (!item) return;
        if (!window.confirm('从书架删除《' + item.title + '》？书目行（含来源链接）与本机独占文件一并删除。')) return;
        await removeBook(item);
        render();
        renderLibButtons();
        return;
      }
      const redl = event.target.closest('[data-book-redl]');
      if (redl) {
        const item = findBook(redl.dataset.bookRedl);
        if (!item) return;
        redl.disabled = true;
        redl.textContent = '下载中…';
        try {
          await redownloadBook(item);
          setNotice('《' + item.title + '》已重新下载', false);
          refreshPresence();
        } catch (err) {
          setNotice(err && err.message ? err.message : '重新下载失败', true);
          redl.disabled = false;
          redl.textContent = '重新下载';
        }
        return;
      }
      const pull = event.target.closest('[data-book-pull]');
      if (pull) {
        const item = findBook(pull.dataset.bookPull);
        if (!item) return;
        pull.disabled = true;
        pull.textContent = '拉取中…';
        const restore = function () { pull.disabled = false; pull.textContent = '设备拉取'; };
        try {
          const res = await BookLocal.pullMissing([item], null);
          if (res.pulled > 0) {
            setNotice('已从配对设备拉取《' + item.title + '》', false);
            refreshPresence();
          } else if (res.noPeers) {
            // 没有配对记录时不再静默失败：直接打开配对面板引导填写。
            if (pairBtn && pairPanel && pairPanel.hidden) {
              pairBtn.click();
              setNotice('还没有配对设备 · 已打开「设备配对」面板，填对方地址和配对码后再拉取', true);
            } else {
              setNotice('还没有配对设备 · 请在书架页「设备配对」里填对方地址和配对码后再拉取', true);
            }
            restore();
          } else {
            const detail = res.errors && res.errors.length ? '（' + res.errors[0] + '）' : '';
            setNotice('配对设备上没有这本书的文件' + detail + '；可用来源链接重新下载或本地导入', true);
            restore();
          }
        } catch (err) {
          setNotice(err && err.message ? err.message : '设备拉取失败', true);
          restore();
        }
        return;
      }
      const open = event.target.closest('[data-book-open]');
      if (open) {
        const item = findBook(open.dataset.bookOpen);
        if (item) openBookReader(item);
      }
    });

    /* ---- 归档模式（月 / 年入口）：极简列表 + 详情 ---- */
    if (archiveMode) {
      const archiveGrid = overlay.querySelector('#book-archive-grid');
      const renderArchive = function () {
        const list = bookArchive(route.y, scope === 'month' ? route.m : 0);
        countNote.textContent = list.length + ' 本';
        archiveGrid.innerHTML = list.length
          ? list.map(function (item) { return bookCardMarkup(item, { marks: false }); }).join('')
          : '<p class="movie-empty">这个时间段还没有标记读过的书。</p>';
      };
      archiveGrid.addEventListener('click', function (event) {
        const open = event.target.closest('[data-bopen]');
        if (open) detailUi.open(open.dataset.bopen, open.dataset.title);
      });
      renderArchive();
      closeButton.focus();
      return;
    }

    /* ---- 推荐流 / 清单交互 ---- */
    overlay.addEventListener('click', function (event) {
      const home = event.target.closest('[data-bhome]');
      if (home) { goHome(); return; }
      const lib = event.target.closest('[data-blib]');
      if (lib) {
        const kind = lib.dataset.blib;
        if (view === kind) { goHome(); return; }
        if (kind === 'shelf') openShelf();
        else openLibrary(kind);
        return;
      }
      const chip = event.target.closest('.filter-chip');
      if (chip) {
        const type = chip.dataset.bcat ? 'category'
          : chip.dataset.brating ? 'rating' : 'decade';
        filters[type] = chip.textContent;
        const row = chip.parentNode;
        Array.prototype.forEach.call(row.children, function (item) {
          const on = item === chip;
          item.classList.toggle('is-active', on);
          item.setAttribute('aria-pressed', String(on));
        });
        if (view === 'wish' || view === 'read') renderLibrary();
        else if (view === 'find') resetFeed();
        return;
      }
      const retry = event.target.closest('[data-bretry]');
      if (retry) {
        feed.error = '';
        loadMore();
        return;
      }
      const start = event.target.closest('[data-bstart]');
      if (start) {
        start.disabled = true;
        start.textContent = '正在检测…';
        BookSource.retry().then(function (available) {
          if (!overlay.isConnected) return;
          feed.online = available;
          renderFilterChips();
          applySortOptions();
          updateSourceNote();
          if (available) resetFeed();
          else {
            start.disabled = false;
            start.textContent = '仍然连不上，再试一次';
            renderFindStatus();
          }
        });
        return;
      }
      const mark = event.target.closest('[data-bmark]');
      if (mark && !mark.closest('.book-detail')) {
        const id = mark.dataset.id;
        const item = (window.BookSource && BookSource.known(id)) ||
          findBookMark({ id: id, title: mark.dataset.title || '' }) ||
          { id: id, title: mark.dataset.title || '' };
        toggleBookMark(mark.dataset.bmark, item);
        dedupeBookLibrary();
        markDirty();
        renderLibButtons();
        refreshBookEntry();
        if (view === 'wish' || view === 'read') renderLibrary();
        else if (view === 'find') {
          // 同步同一本书在所有卡片上的按钮状态。
          Array.prototype.forEach.call(findGrid.querySelectorAll('[data-bmark][data-id="' + id + '"]'),
            function (button) {
              const on = isBookMarked(button.dataset.bmark, item);
              button.classList.toggle('is-on', on);
              button.setAttribute('aria-pressed', String(on));
              button.textContent = (on ? '✓' : '＋') + ' ' +
                (button.dataset.bmark === 'wish' ? '想读' : '读过');
            });
          // 标记过的书留在推荐流里，下次推荐由 isBookSaved / bookSeen 排除。
        }
        return;
      }
      const remove = event.target.closest('[data-bremove]');
      if (remove) {
        const item = findBookMark({ id: remove.dataset.bremove });
        if (item) removeBookMark(item);
        markDirty();
        renderLibButtons();
        renderLibrary();
        refreshBookEntry();
        return;
      }
      const open = event.target.closest('[data-bopen]');
      if (open) detailUi.open(open.dataset.bopen, open.dataset.title);
    });

    let searchTimer = 0;
    findSearch.addEventListener('input', function () {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(function () {
        filters.query = findSearch.value;
        if (view === 'wish' || view === 'read') renderLibrary();
        else if (view === 'find') resetFeed();
      }, 250);
    });
    sortSelect.addEventListener('change', function () {
      filters.sort = sortSelect.value;
      if (view === 'wish' || view === 'read') renderLibrary();
      else if (view === 'find') resetFeed();
    });
    shuffleButton.addEventListener('click', function () {
      if (view === 'find') shuffleFeed();
    });
    moreButton.addEventListener('click', loadMore);

    // 封面外链失效时露出文字底图，不留破图。
    overlay.addEventListener('error', function (event) {
      const img = event.target;
      if (!img || img.tagName !== 'IMG') return;
      // 个别书没有 t9 大图：退回 s_ 缩略图再试一次，仍失败才露文字底图。
      if (/\/t9_[^/]+$/.test(img.src)) {
        img.removeAttribute('srcset');
        img.src = img.src.replace(/\/t9_([^/]+)$/, '/s_$1');
        return;
      }
      img.classList.add('is-broken');
      const poster = img.closest('.movie-poster');
      if (poster) poster.classList.add('is-plain');
    }, true);

    if ('IntersectionObserver' in window) {
      observer = new IntersectionObserver(function (entries) {
        if (entries.some(function (entry) { return entry.isIntersecting; })) {
          if (view === 'find' && feed.hasMore && !feed.error) loadMore();
        }
      }, { root: scrollEl, rootMargin: '320px 0px' });
      observer.observe(moreButton);
    }

    function updateSourceNote() {
      const state = window.BookSource ? BookSource.state() : { source: '' };
      countNote.textContent = state.source
        ? '书源：' + state.source + (state.error ? ' · ' + state.error : '')
        : '正在连接书源…';
    }

    renderLibButtons();
    renderFilterChips();
    applySortOptions();
    updateSourceNote();
    renderFindStatus();
    if (window.BookSource) {
      BookSource.online().then(function (available) {
        if (!overlay.isConnected) return;
        feed.online = available;
        renderFilterChips();
        applySortOptions();
        updateSourceNote();
        if (available && view === 'find') resetFeed();
        else renderFindStatus();
      });
    } else {
      feed.online = false;
      renderFindStatus();
    }
    // 桌面打开就聚焦搜索框；手机不自动聚焦，避免一进页面就弹出键盘。
    if (!window.matchMedia || window.matchMedia('(pointer: fine)').matches) {
      findSearch.focus();
    }
  }

  /* ---------------- 食谱详情 ---------------- */

  const MEAL_DETAIL_SHELL =
    '<div class="movie-detail meal-detail" id="meal-detail" hidden>' +
    '<div class="detail-bar"><button type="button" class="detail-back" data-detail-close>← 返回</button>' +
    '<a class="detail-source" href="https://www.themealdb.com/" target="_blank" rel="noopener noreferrer" ' +
    'aria-label="在 TheMealDB 打开这个条目">TheMealDB</a></div>' +
    '<div class="detail-body" id="meal-detail-body"></div>' +
    '</div>';

  function renderMealBadge(detailEl, id, title) {
    const link = detailEl.querySelector('.detail-source');
    if (!link) return;
    if (isMyMealId(id)) {
      link.removeAttribute('href');
      link.textContent = '我的食谱';
      link.setAttribute('aria-label', '自建食谱《' + (title || id) + '》');
      return;
    }
    const tian = MealSource.isTianId(id);
    link.href = MealSource.pageUrl(id);
    link.textContent = tian ? '天聚数行' : 'TheMealDB';
    link.setAttribute('aria-label', tian
      ? '查看天聚数行「菜谱查询」接口页'
      : '在 TheMealDB 打开《' + (title || id) + '》的条目页');
  }

  function openMealFiche(ui, id, title) {
    if (!id) return;
    const detail = ui.detail;
    const detailBody = ui.detailBody;
    detail.hidden = false;
    const back = ui.overlay.querySelector('.detail-back');
    if (back) back.focus();
    renderMealBadge(detail, id, title);
    if (isMyMealId(id)) {
      const mine = myMealView(id);
      if (!mine) {
        detailBody.innerHTML = '<div class="detail-loading"><span>这道自建食谱已被删除。</span></div>';
        return;
      }
      if (ui.remember) ui.remember(mine);
      renderMealFiche(ui, mine);
      return;
    }
    detailBody.innerHTML = '<div class="detail-loading">' +
      '<span class="detail-spinner"></span><span>正在读取食谱…</span></div>';
    MealSource.detail(id).then(function (meal) {
      if (!meal || detail.hidden) return;
      renderMealBadge(detail, meal.id, meal.title);
      if (ui.remember) ui.remember(meal);
      renderMealFiche(ui, meal);
    }).catch(function (error) {
      if (detail.hidden) return;
      detailBody.innerHTML = '<div class="detail-loading"><span>' +
        esc(error && error.message ? error.message : '食谱读取失败') +
        '</span></div>';
    });
  }

  // 在线条目与自建食谱共用同一套 fiche 版式：封面 / 食材清单 / 做法步骤 /
  // 资料卡；自建食谱多出过程照片与「编辑」入口，在线条目保留外链与标签。
  function renderMealFiche(ui, meal) {
    const detailBody = ui.detailBody;
    const mine = isMyMealId(meal.id);
    const tian = !mine && MealSource.isTianId(meal.id);
    const direct = isInlineOrRemoteSrc(meal.cover);
    const coverAttr = direct
      ? ' style="background-image:url(' + esc(meal.cover) + ')"'
      : ' data-meal-bg="' + esc(meal.cover) + '"';
    const fact = function (label, valueHtml) {
      return valueHtml
        ? '<div class="fact-row"><dt>' + esc(label) + '</dt><dd>' + valueHtml + '</dd></div>'
        : '';
    };
    const facts =
      fact('国家', esc(meal.area)) +
      fact('分类', esc(meal.category)) +
      fact('食材', meal.ingredients && meal.ingredients.length ? meal.ingredients.length + ' 种' : '') +
      (mine ? '' :
        fact('特性', esc(meal.feature || '')) +
        fact('标签', esc((meal.tags || []).join(' / '))));
    const ingRows = (meal.ingredients || []).map(function (row) {
      return '<li class="meal-ing-row">' +
        '<span class="meal-ing-name">' + esc(row.name) + '</span>' +
        '<span class="meal-ing-measure">' + esc(row.measure) + '</span></li>';
    }).join('');
    const stepRows = (meal.steps || []).map(function (step) {
      return '<li>' + esc(step) + '</li>';
    }).join('');
    const tips = mine ? meal.tips : meal.tip;
    const photoRows = (meal.photos || []).map(function (ref) {
      const pDirect = isInlineOrRemoteSrc(ref);
      return '<img class="meal-photo" alt="过程照片"' +
        (pDirect ? ' src="' + esc(ref) + '"' : ' data-meal-ref="' + esc(ref) + '"') +
        ' decoding="async">';
    }).join('');
    detailBody.innerHTML =
      '<article class="movie-fiche meal-fiche">' +
      '<header class="fiche-hero' + (meal.cover ? '' : ' is-plain') + '">' +
      (meal.cover
        ? '<div class="fiche-shot-wrap" aria-hidden="true"><div class="fiche-shot-fill"' + coverAttr +
          '></div><div class="fiche-shot"' + coverAttr + '></div></div>'
        : '') +
      '<div class="fiche-veil" aria-hidden="true"></div>' +
      '<div class="fiche-hero-inner">' +
      '<div class="fiche-posterbox">' +
      (meal.cover
        ? '<img class="fiche-poster" alt="《' + esc(meal.title) + '》成品图" decoding="async"' +
          (direct ? ' src="' + esc(meal.cover) + '"' : ' data-meal-ref="' + esc(meal.cover) + '"') + '>'
        : '<div class="fiche-poster is-plain">' + esc(meal.title.slice(0, 4)) + '</div>') +
      '</div>' +
      '<div class="fiche-info">' +
      '<p class="fiche-kicker">' +
      (mine ? '我的食谱' : tian ? '天聚中餐源' : 'TheMealDB 食谱库') + '</p>' +
      '<h2 class="fiche-title">' + esc(meal.title) + '</h2>' +
      '<p class="fiche-meta">' +
      esc([meal.area, meal.category].filter(Boolean).join(' · ')) + '</p>' +
      (!mine && meal.tags && meal.tags.length
        ? '<div class="fiche-tags">' + meal.tags.map(function (name) {
          return '<span class="fiche-tag">' + esc(name) + '</span>';
        }).join('') + '</div>'
        : '') +
      '<div class="fiche-foot">' +
      '<div class="movie-marks fiche-marks">' + mealMarkButton('wish', meal, '想做') +
      mealMarkButton('cooked', meal, '做过') + '</div>' +
      '</div></div></div></header>' +
      '<div class="fiche-body">' +
      '<div class="fiche-main">' +
      (ingRows
        ? '<section class="fiche-section">' +
          '<h3 class="fiche-label">食材清单</h3>' +
          '<ul class="meal-ing-list">' + ingRows + '</ul></section>'
        : '') +
      '<section class="fiche-section">' +
      '<h3 class="fiche-label">做法步骤</h3>' +
      (stepRows
        ? '<ol class="meal-steps">' + stepRows + '</ol>'
        : '<p class="fiche-overview">这道菜暂时没有做法步骤。</p>') +
      '</section>' +
      (tips
        ? '<section class="fiche-section">' +
          '<h3 class="fiche-label">小贴士</h3>' +
          '<p class="fiche-overview meal-tips">' + esc(tips).replace(/\n/g, '<br>') + '</p></section>'
        : '') +
      (photoRows
        ? '<section class="fiche-section">' +
          '<h3 class="fiche-label">过程照片</h3>' +
          '<div class="meal-photos">' + photoRows + '</div></section>'
        : '') +
      '</div>' +
      '<aside class="fiche-side">' +
      (facts
        ? '<section class="fact-card"><h3 class="fact-title">食谱资料</h3>' +
          '<dl class="fact-list">' + facts + '</dl></section>'
        : '') +
      '<div class="fiche-links">' +
      (mine
        ? '<button type="button" class="btn btn-primary fiche-link" data-my-edit="' + esc(meal.id) + '">编辑这道食谱</button>'
        : '<a class="btn btn-primary fiche-link" href="' + esc(MealSource.pageUrl(meal.id)) +
          '" target="_blank" rel="noopener noreferrer">' +
          (tian ? '天聚数行接口页 ↗' : '在 TheMealDB 查看 ↗') + '</a>' +
          (meal.youtube
            ? '<a class="btn fiche-link" href="' + esc(meal.youtube) +
              '" target="_blank" rel="noopener noreferrer">观看视频做法 ↗</a>' : '') +
          (meal.source
            ? '<a class="btn fiche-link" href="' + esc(meal.source) +
              '" target="_blank" rel="noopener noreferrer">原始菜谱 ↗</a>' : '')) +
      '</div></aside></div></article>';
    resolveMealImages(detailBody);
  }

  /* ---------------- 月 / 年「做过」归档 ---------------- */

  function openRecipeArchive(year, month, scope) {
    if (document.querySelector('.expense-modal')) return;
    if (dedupeMeals()) markDirty();
    if (syncMyMeals()) markDirty();
    const title = scope === 'month' ? '本月做过的食谱' : '本年做过的食谱';
    const empty = scope === 'month'
      ? '这个月还没有标记做过的食谱。' : '这一年还没有标记做过的食谱。';
    const known = {};

    const overlay = document.createElement('div');
    overlay.className = 'expense-modal movie-modal meal-modal movie-archive';
    overlay.__hkClose = close;
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'meal-title');
    overlay.innerHTML =
      '<div class="expense-sheet movie-sheet">' +
      '<div class="movie-head"><div class="movie-head-title">' +
      '<h2 id="meal-title">' + title +
      '<span class="movie-count" data-meal-count>0 道</span></h2>' +
      '</div><div class="movie-head-actions">' +
      '<button type="button" class="expense-close movie-close" aria-label="关闭">×</button>' +
      '</div></div>' +
      '<div class="movie-scroll" id="meal-scroll">' +
      '<div class="movie-grid" id="meal-archive-grid"></div></div>' +
      MEAL_DETAIL_SHELL +
      '</div>';
    document.body.appendChild(overlay);
    document.body.classList.add('modal-open');

    const grid = overlay.querySelector('#meal-archive-grid');
    const closeButton = overlay.querySelector('.movie-close');
    const detail = overlay.querySelector('#meal-detail');
    const detailBody = overlay.querySelector('#meal-detail-body');
    const ui = {
      overlay: overlay,
      detail: detail,
      detailBody: detailBody,
      remember: function (meal) { known[meal.id] = meal; }
    };

    function archiveCard(item) {
      const cover = item.cover ? MealSource.poster(item.cover) : '';
      const direct = isInlineOrRemoteSrc(cover);
      const name = item.title || '';
      const open = ' data-open="' + esc(item.id) + '" data-title="' + esc(name) + '"';
      const meta = [isMyMealId(item.id) ? '我的' : '', item.area].filter(Boolean).join(' · ');
      return '<article class="movie-card">' +
        '<button type="button" class="movie-poster' + (cover ? '' : ' is-plain') + '"' + open +
        ' aria-label="查看《' + esc(name) + '》的详情">' +
        (cover
          ? '<img class="movie-poster-img"' + (direct ? ' src="' + esc(cover) + '"' : ' data-meal-ref="' + esc(cover) + '"') +
            ' alt="" loading="lazy" decoding="async">'
          : '') +
        '<span class="movie-poster-fallback">' + esc(name.slice(0, 4)) + '</span>' +
        '</button>' +
        '<div class="movie-body"><h3 class="movie-name">' +
        '<button type="button" class="movie-name-btn"' + open + '>' + esc(name) + '</button>' +
        '</h3>' +
        (meta ? '<p class="movie-meta">' + esc(meta) + '</p>' : '') +
        '</div></article>';
    }

    function render() {
      const list = mealArchive(year, month);
      grid.innerHTML = list.length
        ? list.map(archiveCard).join('')
        : '<p class="movie-empty">' + empty + '</p>';
      const count = overlay.querySelector('[data-meal-count]');
      if (count) count.textContent = list.length + ' 道';
      resolveMealImages(grid);
    }

    function closeDetailView() {
      detail.hidden = true;
      detailBody.innerHTML = '';
    }

    function close() {
      if (!overlay.isConnected) return;
      overlay.remove();
      document.body.classList.remove('modal-open');
      document.removeEventListener('keydown', onKey);
      if (mealLibraryRefresh === render) mealLibraryRefresh = null;
      refreshRecipeEntry();
      const entry = app.querySelector('[data-meals-open]');
      if (entry) entry.focus();
    }

    function onKey(event) {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      // 我的食谱页 / 编辑器在上层时，Esc 交给它们处理。
      if (document.querySelector('.my-meal-editor') || document.querySelector('.my-meal-modal')) return;
      if (!detail.hidden) closeDetailView();
      else close();
    }

    function syncMarks(meal) {
      Array.prototype.forEach.call(detailBody.querySelectorAll('[data-mark]'), function (button) {
        const on = mealIsIn(button.dataset.mark, meal);
        button.classList.toggle('is-on', on);
        button.setAttribute('aria-pressed', String(on));
        button.textContent = (on ? '✓' : '＋') + ' ' + mealMarkLabel(button.dataset.mark);
      });
    }

    overlay.addEventListener('click', function (event) {
      if (event.target === overlay) {
        close();
        return;
      }
      if (event.target.closest('.movie-close')) {
        if (!detail.hidden) closeDetailView();
        else close();
        return;
      }
      if (event.target.closest('[data-detail-close]')) {
        closeDetailView();
        return;
      }
      const myEdit = event.target.closest('[data-my-edit]');
      if (myEdit) {
        const recipe = myRecipeById(myEdit.dataset.myEdit);
        if (recipe) openMyRecipeEditor(recipe, function () {
          render();
          openMealFiche(ui, recipe.id, recipe.title);
          refreshRecipeEntry();
        });
        return;
      }
      const mark = event.target.closest('[data-mark]');
      if (mark) {
        const id = mark.dataset.id;
        const meal = known[id] || findMeal('cooked', id) || findMeal('wish', id) || {
          id: id,
          title: mark.dataset.title || ''
        };
        if (!meal) return;
        toggleMeal(mark.dataset.mark, meal);
        dedupeMeals();
        markDirty();
        syncMarks(meal);
        render();
        refreshRecipeEntry();
        return;
      }
      const open = event.target.closest('[data-open]');
      if (open) openMealFiche(ui, open.dataset.open, open.dataset.title);
    });

    overlay.addEventListener('error', function (event) {
      const img = event.target;
      if (!img || img.tagName !== 'IMG') return;
      img.classList.add('is-broken');
      const poster = img.closest('.movie-poster');
      if (poster) poster.classList.add('is-plain');
    }, true);

    document.addEventListener('keydown', onKey);
    mealLibraryRefresh = render;
    render();
    closeButton.focus();
  }

  /* ---------------- 食谱主弹层 ---------------- */

  function openRecipeModal(year, month, day, scope) {
    if (document.querySelector('.expense-modal')) return;
    if (scope === 'month' || scope === 'year') {
      openRecipeArchive(year, month, scope);
      return;
    }
    if (dedupeMeals()) markDirty();
    if (syncMyMeals()) markDirty();
    // 来源筛选：全部 = 在线库＋自建；我的食谱 = 只列自建（纯本地，不发请求）。
    const filters = { region: '全部', category: '全部', source: '全部', sort: 'default', query: '' };
    const feed = {
      online: null,
      items: [],
      known: {},
      shown: {},
      page: 1,
      totalPages: 0,
      hasMore: true,
      loading: false,
      token: 0,
      error: '',
      note: ''
    };

    // 想做 / 做过都算「已收藏」，推荐流不再推它们，但搜索和收藏列表不受影响。
    function isSaved(meal) {
      if (!meal) return false;
      return mealList('wish').concat(mealList('cooked'))
        .some(function (entry) { return sameMeal(entry, meal); });
    }

    function chipRow(attr, values, active) {
      return values.map(function (value) {
        const on = value === active;
        return '<button type="button" class="filter-chip' + (on ? ' is-active' : '') +
          '" data-' + attr + '="' + esc(value) + '" aria-pressed="' + on + '">' + esc(value) + '</button>';
      }).join('');
    }

    function requestPage() {
      const keyword = filters.query.trim();
      if (!keyword && feed.page <= 1 && !filtersActive()) {
        feed.page = pickFreshPage(feed.totalPages);
      }
      // 「我的食谱」是纯本地视图：在线库连接状态与网络请求都不参与。
      if (filters.source === '我的食谱') {
        return Promise.resolve({
          items: myOnlyHits(), hasMore: false, page: 1, totalPages: 1
        });
      }
      const payload = {
        q: keyword,
        area: filters.region === '全部' ? '' : filters.region,
        category: filters.category === '全部' ? '' : filters.category,
        page: feed.page
      };
      const localHits = keyword ? myRecipeSearchHits(keyword) : [];
      if (feed.online !== true) {
        // 在线库没连上：自建食谱的搜索结果照常给出。
        return Promise.resolve({ items: localHits, hasMore: false, offline: true, page: 1, totalPages: 1 });
      }
      return MealSource.discover(payload).then(function (page) {
        // 自建食谱命中插在搜索第一页最前；翻页 / 推荐流不重复插入。
        if (!localHits.length || feed.page > 1) return page;
        return {
          items: localHits.concat(page.items || []),
          page: page.page, totalPages: page.totalPages,
          hasMore: page.hasMore, note: page.note
        };
      });
    }

    function myRecipeSearchHits(keyword) {
      const needle = keyword.toLowerCase();
      return myRecipeList().filter(function (item) {
        if (filters.region !== '全部' && item.area !== filters.region) return false;
        if (filters.category !== '全部' && item.category !== filters.category) return false;
        const hay = [item.title, item.area, item.category, item.id, item.tips,
          (item.ingredients || []).map(function (row) { return row.name; }).join(' '),
          (item.steps || []).join(' ')].join(' ').toLowerCase();
        return hay.indexOf(needle) >= 0;
      }).map(function (item) { return myMealView(item.id) || item; });
    }

    // 「我的食谱」筛选：只列自建食谱，关键词全文匹配（无关键词时全列），
    // 分类筛选照常叠加，不做「已收藏 / 已看过」排除——自己创建的都要看得见。
    function myOnlyHits() {
      const needle = filters.query.trim().toLowerCase();
      return myRecipeList().filter(function (item) {
        if (filters.category !== '全部' && item.category !== filters.category) return false;
        if (!needle) return true;
        const hay = [item.title, item.area, item.category, item.id, item.tips,
          (item.ingredients || []).map(function (row) { return row.name; }).join(' '),
          (item.steps || []).join(' ')].join(' ').toLowerCase();
        return hay.indexOf(needle) >= 0;
      }).map(function (item) { return myMealView(item.id) || item; });
    }

    function cardMarkup(meal, priority) {
      const id = meal.id;
      const mine = isMyMealId(id);
      const posterSrc = meal.cover ? MealSource.poster(meal.cover) : '';
      const direct = isInlineOrRemoteSrc(posterSrc);
      const line = [mine ? '我的' : '', meal.area, meal.category].filter(Boolean).join(' · ');
      return '<article class="movie-card">' +
        '<button type="button" class="movie-poster' + (posterSrc ? '' : ' is-plain') +
        '" data-open="' + esc(id) + '" data-title="' + esc(meal.title) + '" aria-label="查看《' + esc(meal.title) + '》的详情">' +
        (posterSrc
          ? '<img class="movie-poster-img"' + (direct ? ' src="' + esc(posterSrc) + '"' : ' data-meal-ref="' + esc(posterSrc) + '"') +
            ' width="300" height="300" alt="" loading="' + (priority ? 'eager' : 'lazy') + '"' +
            (priority ? ' fetchpriority="high"' : '') + ' decoding="async">'
          : '') +
        '<span class="movie-poster-fallback">' + esc(meal.title.slice(0, 4)) + '</span>' +
        '</button>' +
        '<div class="movie-body"><h3 class="movie-name">' +
        '<button type="button" class="movie-name-btn" data-open="' + esc(id) + '" data-title="' + esc(meal.title) + '">' +
        esc(meal.title) + '</button></h3>' +
        (line ? '<p class="movie-meta">' + esc(line) + '</p>' : '') +
        '<div class="movie-marks">' + mealMarkButton('wish', meal, '想做') +
        mealMarkButton('cooked', meal, '做过') + '</div></div></article>';
    }

    const overlay = document.createElement('div');
    overlay.className = 'expense-modal movie-modal meal-modal';
    overlay.__hkClose = close;
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'meal-title');
    overlay.innerHTML =
      '<div class="expense-sheet movie-sheet">' +
      '<div class="movie-head"><div class="movie-head-title">' +
      '<p class="eyebrow">食谱</p>' +
      '<h2 id="meal-title">今天想做点什么菜？</h2>' +
      '<p class="sub">' + year + ' 年 ' + month + ' 月 ' + day + ' 日 · ' +
      '<span id="meal-source-note">正在连接食谱库…</span></p>' +
      '</div><div class="movie-head-actions">' +
      '<button type="button" class="collection-entry" data-lib="wish" aria-pressed="false" ' +
      'aria-label="想做的食谱"><span class="collection-text">想做的食谱</span>' +
      '<span class="collection-short">想做</span> <b data-lib-count="wish">0</b></button>' +
      '<button type="button" class="collection-entry" data-lib="cooked" aria-pressed="false" ' +
      'aria-label="做过的食谱"><span class="collection-text">做过的食谱</span>' +
      '<span class="collection-short">做过</span> <b data-lib-count="cooked">0</b></button>' +
      '<button type="button" class="collection-entry" data-my-open aria-haspopup="dialog" ' +
      'aria-label="我的食谱"><span class="collection-text">我的食谱</span>' +
      '<span class="collection-short">我的</span> <b data-my-count>0</b></button>' +
      '<button type="button" class="expense-close movie-close" aria-label="关闭食谱">×</button>' +
      '</div></div>' +
      '<div class="movie-scroll" id="meal-scroll">' +
      '<div class="movie-controls">' +
      '<div class="movie-toolbar">' +
      '<label class="movie-search"><svg viewBox="0 0 24 24" aria-hidden="true">' +
      '<circle cx="11" cy="11" r="6.4"/><path d="m16 16 4 4"/></svg>' +
      '<input id="meal-search" type="search" placeholder="搜索菜名 / 食材（我的食谱支持中文）" autocomplete="off" enterkeyhint="search" aria-label="搜索食谱">' +
      '</label>' +
      '<label class="movie-sort"><span>排序</span><select id="meal-sort" aria-label="排序方式">' +
      MEAL_FEED_SORTS.map(function (item) {
        return '<option value="' + esc(item.value) + '">' + esc(item.label) + '</option>';
      }).join('') +
      '</select></label>' +
      '<button type="button" class="movie-shuffle" id="meal-shuffle" title="换一批食谱">' +
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2.3 5.6"/>' +
      '<path d="M20 5v6h-6"/></svg>换一批</button></div>' +
      '<div class="movie-filters">' +
      '<div class="filter-row"><span class="filter-label">来源</span><div class="filter-chips">' +
      chipRow('source', ['全部', '我的食谱'], '全部') + '</div></div>' +
      '<div class="filter-row"><span class="filter-label">国家</span><div class="filter-chips">' +
      chipRow('region', MEAL_REGIONS, '全部') + '</div></div>' +
      '<div class="filter-row"><span class="filter-label">分类</span><div class="filter-chips">' +
      chipRow('category', MEAL_GENRES, '全部') + '</div></div></div></div>' +
      '<p class="movie-count" id="meal-count" role="status" aria-live="polite"></p>' +
      '<div class="movie-find" id="meal-find">' +
      '<div class="movie-grid" id="meal-grid"></div>' +
      '<div class="movie-foot"><button type="button" class="movie-more" id="meal-more" hidden>加载中…</button></div>' +
      '</div>' +
      '<div class="movie-library" id="meal-library" hidden></div>' +
      '</div>' +
      MEAL_DETAIL_SHELL +
      '</div>';
    document.body.appendChild(overlay);
    document.body.classList.add('modal-open');

    const scrollEl = overlay.querySelector('#meal-scroll');
    const grid = overlay.querySelector('#meal-grid');
    const countEl = overlay.querySelector('#meal-count');
    const moreButton = overlay.querySelector('#meal-more');
    const findEl = overlay.querySelector('#meal-find');
    const libraryEl = overlay.querySelector('#meal-library');
    const sourceNote = overlay.querySelector('#meal-source-note');
    const searchInput = overlay.querySelector('#meal-search');
    const sortSelect = overlay.querySelector('#meal-sort');
    const shuffleButton = overlay.querySelector('#meal-shuffle');
    const closeButton = overlay.querySelector('.movie-close');
    const detail = overlay.querySelector('#meal-detail');
    const detailBody = overlay.querySelector('#meal-detail-body');
    let libraryKind = null;
    const detailUi = {
      overlay: overlay,
      detail: detail,
      detailBody: detailBody,
      remember: function (meal) {
        feed.known[meal.id] = {
          id: meal.id, title: meal.title, area: meal.area,
          category: meal.category, cover: meal.cover
        };
      }
    };
    renderLibraryButtons();

    function renderLibraryButtons() {
      const counts = mealCounts();
      Array.prototype.forEach.call(overlay.querySelectorAll('[data-lib]'), function (button) {
        const kind = button.dataset.lib;
        const count = counts[kind] || 0;
        const on = libraryKind === kind;
        button.classList.toggle('is-active', on);
        button.setAttribute('aria-pressed', String(on));
        const badge = button.querySelector('[data-lib-count]');
        if (badge) badge.textContent = String(count);
      });
      const myBadge = overlay.querySelector('[data-my-count]');
      if (myBadge) myBadge.textContent = String(myRecipeList().length);
    }

    function updateSourceNote() {
      const state = MealSource.state();
      if (sourceNote) {
        let text = 'TheMealDB 食谱库（免 Key）';
        if (state.tian.on && state.tian.configured) {
          text = 'TheMealDB ＋ 天聚中餐源' +
            (state.tian.blocked ? '（' + state.tian.blocked + '，已回落）' : '');
        }
        sourceNote.textContent = text + (state.error ? ' · ' + state.error : '');
      }
    }

    function libraryCard(item, priority) {
      const posterSrc = item.cover ? MealSource.poster(item.cover) : '';
      const direct = isInlineOrRemoteSrc(posterSrc);
      const mine = isMyMealId(item.id);
      return '<article class="movie-card">' +
        '<button type="button" class="movie-poster' + (posterSrc ? '' : ' is-plain') +
        '" data-open="' + esc(item.id) + '" data-title="' + esc(item.title) + '" aria-label="查看《' + esc(item.title) + '》的详情">' +
        (posterSrc
          ? '<img class="movie-poster-img"' + (direct ? ' src="' + esc(posterSrc) + '"' : ' data-meal-ref="' + esc(posterSrc) + '"') +
            ' width="300" height="300" alt="" loading="' + (priority ? 'eager' : 'lazy') + '"' +
            (priority ? ' fetchpriority="high"' : '') + ' decoding="async">'
          : '') +
        '<span class="movie-poster-fallback">' + esc(item.title.slice(0, 4)) + '</span>' +
        '</button>' +
        '<div class="movie-body"><h3 class="movie-name">' +
        '<button type="button" class="movie-name-btn" data-open="' + esc(item.id) + '" data-title="' + esc(item.title) + '">' +
        esc(item.title) + '</button></h3>' +
        '<p class="movie-meta">' + esc([mine ? '我的' : '', item.area, item.category, item.added ? item.added + ' 收藏' : '']
          .filter(Boolean).join(' · ')) + '</p>' +
        '<div class="movie-marks">' + mealMarkButton('wish', item, '想做') +
        mealMarkButton('cooked', item, '做过') + '</div>' +
        '<button type="button" class="movie-remove" data-remove="' + esc(item.id) +
        '" aria-label="从' + (libraryKind === 'wish' ? '想做的食谱' : '做过的食谱') +
        '移除《' + esc(item.title) + '》">移除</button></div></article>';
    }

    function filtersActive() {
      return filters.source !== '全部' || filters.region !== '全部' ||
        filters.category !== '全部' || !!filters.query.trim();
    }

    function localKeywordHit(item, needle) {
      const hay = [item.title, item.area, item.category, item.id,
        (item.ingredients || []).map(function (row) { return row.name; }).join(' ')
      ].join(' ').toLowerCase();
      return hay.indexOf(needle) >= 0;
    }

    function libraryFiltered() {
      const needle = filters.query.trim().toLowerCase();
      return mealList(libraryKind).map(function (item) {
        return isMyMealId(item.id) ? (myMealView(item.id) || item) : item;
      }).filter(function (item) {
        if (filters.source === '我的食谱' && !isMyMealId(item.id)) return false;
        if (filters.region !== '全部' && item.area !== filters.region) return false;
        if (filters.category !== '全部' && item.category !== filters.category) return false;
        if (needle && !localKeywordHit(item, needle)) return false;
        return true;
      });
    }

    function sortLibrary(list) {
      if (filters.sort === 'title') {
        return list.sort(function (a, b) {
          return String(a.title || '').localeCompare(String(b.title || ''), 'zh-Hans-CN');
        });
      }
      return list.sort(function (a, b) {
        return String(b.added || '').localeCompare(String(a.added || ''));
      });
    }

    function renderLibraryView() {
      if (!libraryKind) return;
      if (dedupeMeals()) {
        markDirty();
        renderLibraryButtons();
        refreshRecipeEntry();
      }
      const all = mealList(libraryKind).slice();
      const isWish = libraryKind === 'wish';
      if (!all.length) {
        libraryEl.innerHTML = '<p class="movie-empty">' + (isWish
          ? '还没有想做的食谱 · 在上方点「＋ 想做」把菜谱存进来。'
          : '还没有做过的食谱 · 在上方点「＋ 做过」记录一下。') + '</p>';
        return;
      }
      const list = sortLibrary(libraryFiltered());
      libraryEl.innerHTML = list.length
        ? '<div class="movie-grid">' + list.map(function (item, index) {
          return libraryCard(item, index < 4);
        }).join('') + '</div>'
        : '<p class="movie-empty">没有符合条件的食谱，换个关键词或筛选条件试试。</p>';
      resolveMealImages(libraryEl);
    }

    // 清单与推荐流共用搜索框和筛选条，切换视图时换成对应的排序选项。
    // 「我的食谱」筛选下国家行无意义（自建菜系自由填写）；收藏清单里
    // 「我的食谱」是子集筛选，国家行保留。
    function applyFilterRows() {
      const myOnly = filters.source === '我的食谱';
      overlay.querySelector('[data-region]').closest('.filter-row').hidden = myOnly && !libraryKind;
      shuffleButton.hidden = !!libraryKind || myOnly;
    }

    function applySortOptions() {
      const list = libraryKind ? MEAL_LIBRARY_SORTS : MEAL_FEED_SORTS;
      const values = list.map(function (item) { return item.value; });
      if (values.indexOf(filters.sort) < 0) filters.sort = list[0].value;
      sortSelect.innerHTML = list.map(function (item) {
        return '<option value="' + esc(item.value) + '">' + esc(item.label) + '</option>';
      }).join('');
      sortSelect.value = filters.sort;
      applyFilterRows();
    }

    function openLibrary(kind) {
      libraryKind = kind;
      findEl.hidden = true;
      libraryEl.hidden = false;
      countEl.hidden = true;
      renderLibraryButtons();
      applySortOptions();
      renderLibraryView();
      scrollEl.scrollTop = 0;
    }

    function closeLibrary() {
      libraryKind = null;
      libraryEl.hidden = true;
      findEl.hidden = false;
      renderLibraryButtons();
      applySortOptions();
      countEl.hidden = false;
      if (!feed.items.length && !feed.loading) resetFeed(takeMealStart());
      scrollEl.scrollTop = 0;
      renderStatus();
    }

    function syncMarks() {
      Array.prototype.forEach.call(overlay.querySelectorAll('[data-mark]'), function (button) {
        const meal = { id: button.dataset.id, title: button.dataset.title };
        const on = mealIsIn(button.dataset.mark, meal);
        button.classList.toggle('is-on', on);
        button.setAttribute('aria-pressed', String(on));
        button.textContent = (on ? '✓ ' : '＋ ') + mealMarkLabel(button.dataset.mark);
      });
    }

    function renderStatus() {
      if (libraryKind) {
        countEl.hidden = true;
        countEl.innerHTML = '';
        moreButton.hidden = true;
        return;
      }
      // 纯本地视图：不显示网络状态、错误重试与加载更多。
      if (filters.source === '我的食谱') {
        moreButton.hidden = true;
        if (feed.items.length) {
          countEl.hidden = true;
          countEl.innerHTML = '';
        } else {
          countEl.hidden = false;
          countEl.textContent = myRecipeList().length
            ? '没有符合条件的自建食谱，换个关键词或分类试试。'
            : '还没有自建食谱 · 点右上角「我的食谱」创建第一道。';
        }
        return;
      }
      countEl.hidden = false;
      if (feed.error) {
        countEl.innerHTML = '<span class="movie-error">' + esc(feed.error) +
          '</span><button type="button" class="movie-retry" data-retry>重试</button>';
      } else if (feed.loading && !feed.items.length) {
        countEl.textContent = '正在加载食谱库…';
      } else if (feed.online === null) {
        countEl.textContent = '正在连接食谱库…';
      } else if (feed.online !== true) {
        countEl.innerHTML = '<span class="movie-offline">食谱库没连上：' +
          esc(MealSource.state().error || '网络异常') + '。</span>' +
          '<button type="button" class="movie-retry" data-start>重新检测</button>';
      } else if (!feed.items.length) {
        countEl.textContent = feed.note || '没有符合条件的食谱，换个筛选条件或关键词试试。';
      } else if (feed.note) {
        countEl.innerHTML = '<span class="movie-note">' + esc(feed.note) + '</span>';
      } else {
        countEl.hidden = true;
        countEl.innerHTML = '';
      }
      moreButton.hidden = !feed.hasMore || !!feed.error;
      moreButton.disabled = feed.loading;
      moreButton.textContent = '加载中…';
    }

    function skeleton() {
      grid.innerHTML = new Array(9).join('<div class="movie-skeleton" aria-hidden="true"></div>');
    }

    function clearSkeleton() {
      Array.prototype.forEach.call(grid.querySelectorAll('.movie-skeleton'), function (node) {
        node.remove();
      });
    }

    // 推荐流里跳过「想做/做过」的菜，也跳过已经展示过的条目；
    // 已展示记录跨会话持久保存，整页都被过滤掉时继续取下一页。
    function fetchChunk(token, remaining, seen) {
      const used = seen || {};
      if (!seen) {
        feed.items.forEach(function (item) { used[item.id] = true; });
        grid.querySelectorAll('[data-open]').forEach(function (node) {
          used[node.getAttribute('data-open')] = true;
        });
      }
      return requestPage().then(function (page) {
        if (token !== feed.token) return { items: [], hasMore: false };
        const items = Array.isArray(page.items) ? page.items : [];
        items.forEach(function (item) {
          if (item && item.id) feed.known[item.id] = item;
        });
        // 「已展示」记录只服务「全部」推荐流：国家 / 分类池只有几十道甚至几道，
        // 跨会话排除会把小池子清空（中国+牛肉只有 4 道）。筛选时只排除已收藏。
        const hideSaved = !filters.query.trim();
        const hideSeen = hideSaved && filters.region === '全部' && filters.category === '全部';
        const visible = items.filter(function (item) {
          if (!item || !item.id || used[item.id]) return false;
          if (hideSaved && isSaved(item)) return false;
          if (hideSeen && mealSeen(item)) return false;
          used[item.id] = true;
          return true;
        });
        visible.forEach(function (item) {
          feed.shown[item.id] = true;
          if (hideSeen) rememberMeal(item);
        });
        feed.page = (page.page || feed.page) + 1;
        feed.totalPages = page.totalPages || 0;
        feed.hasMore = !!page.hasMore && items.length > 0;
        feed.note = page.note || '';
        // 搜索命中自建食谱时，在线库的空结果提示不再盖过本地命中。
        if (filters.query.trim() && myRecipeSearchHits(filters.query.trim()).length) feed.note = '';
        if (!visible.length && remaining > 0) {
          if (feed.hasMore) return fetchChunk(token, remaining - 1, used);
          // 翻到末尾还是全被过滤：回绕到另一个随机页补找。
          if (!feed.wrapped) {
            feed.wrapped = true;
            feed.page = pickFreshPage(feed.totalPages);
            feed.hasMore = true;
            return fetchChunk(token, remaining - 1, used);
          }
        }
        return { items: visible, hasMore: feed.hasMore };
      });
    }

    function sortFeedItems() {
      if (filters.sort === 'title') {
        feed.items.sort(function (a, b) {
          return String(a.title || '').localeCompare(String(b.title || ''), 'zh-Hans-CN');
        });
      }
    }

    function renderFeedGrid() {
      grid.innerHTML = feed.items.map(function (item, index) {
        return cardMarkup(item, index < 6);
      }).join('');
      resolveMealImages(grid);
    }

    function loadMore() {
      if (feed.loading || !feed.hasMore || feed.error) return;
      const token = feed.token;
      const isFirst = !feed.items.length;
      feed.loading = true;
      renderStatus();
      fetchChunk(token, isFirst ? 8 : 4).then(function (result) {
        if (token !== feed.token) return;
        feed.loading = false;
        feed.items = feed.items.concat(result.items);
        clearSkeleton();
        if (result.items.length) {
          if (filters.sort === 'title') {
            sortFeedItems();
            renderFeedGrid();
          } else {
            grid.insertAdjacentHTML('beforeend', result.items.map(function (item, index) {
              return cardMarkup(item, isFirst && index < 6);
            }).join(''));
            resolveMealImages(grid);
          }
          // 预先抓取最可能被点开的前两道，点开时接近瞬开。
          result.items.slice(0, 2).forEach(function (item) {
            setTimeout(function () { MealSource.preload(item.id); }, 600);
          });
        }
        renderStatus();
        if (result.items.length) autoLoad();
      }).catch(function (error) {
        if (token !== feed.token) return;
        feed.loading = false;
        feed.error = '加载失败：' + (error && error.message ? error.message : '网络异常');
        renderStatus();
      });
    }

    // 自动加载：内容没撑满视口就继续取下一页，无需用户点「加载更多」。
    function autoLoad() {
      if (moreButton.hidden || feed.loading || !feed.hasMore || feed.error) return;
      const box = moreButton.getBoundingClientRect();
      if (box.height && box.top < scrollEl.getBoundingClientRect().bottom + 320) loadMore();
    }

    // 换一批就在当前筛选的页范围里随机跳页；每个字母页 / 筛选池内容等价，
    // 没有「热门第 1 页」问题，任何页都可参与随机。
    const usedPages = {};
    function pickFreshPage(limit) {
      const cap = Math.max(1, Math.min(MealSource.maxPage(),
        Number(limit) > 0 ? Number(limit) : MealSource.maxPage()));
      const candidates = [];
      for (let page = 1; page <= cap; page += 1) {
        if (!usedPages[page]) candidates.push(page);
      }
      if (!candidates.length) {
        Object.keys(usedPages).forEach(function (key) { delete usedPages[key]; });
        for (let page = 1; page <= cap; page += 1) candidates.push(page);
      }
      const picked = candidates[Math.floor(Math.random() * candidates.length)];
      usedPages[picked] = true;
      return picked;
    }

    function shuffleFeed() {
      if (feed.loading || feed.online !== true) return;
      feed.token += 1;
      const token = feed.token;
      feed.items = [];
      feed.error = '';
      feed.note = '';
      feed.loading = true;
      grid.innerHTML = '';
      skeleton();
      renderStatus();
      scrollEl.scrollTop = 0;

      const batch = [];
      let pages = 0;
      let limit = 0;

      function pull() {
        if (pages >= 10 || batch.length >= 8) return Promise.resolve();
        pages += 1;
        feed.page = pickFreshPage(limit);
        return requestPage().then(function (page) {
          if (token !== feed.token) return null;
          const items = (page && Array.isArray(page.items) ? page.items : [])
            .filter(function (item) { return item && item.id; });
          items.forEach(function (item) { feed.known[item.id] = item; });
          if (!limit) {
            limit = Math.max(1, Number(page && page.totalPages) || 1);
          }
          feed.totalPages = page.totalPages || feed.totalPages;
          feed.hasMore = !!page.hasMore && items.length > 0;
          feed.note = page.note || '';
          const hideSeen = !filters.query.trim() &&
            filters.region === '全部' && filters.category === '全部';
          const fresh = items.filter(function (item) {
            return !feed.shown[item.id] && !isSaved(item) &&
              !(hideSeen && mealSeen(item));
          });
          fresh.forEach(function (item) {
            feed.shown[item.id] = true;
            if (hideSeen) rememberMeal(item);
            batch.push(item);
          });
          if (fresh.length < 6 && items.length && pages < 8) return pull();
          return null;
        }).catch(function (error) {
          if (pages < 12) return pull();
          throw error;
        });
      }

      pull().then(function () {
        if (token !== feed.token) return;
        feed.loading = false;
        feed.items = batch;
        clearSkeleton();
        if (batch.length) {
          sortFeedItems();
          renderFeedGrid();
          batch.slice(0, 2).forEach(function (item) {
            setTimeout(function () { MealSource.preload(item.id); }, 400);
          });
        } else {
          feed.note = '当前筛选条件里能推荐的食谱都看过了，换个筛选条件试试。';
        }
        renderStatus();
        if (batch.length) autoLoad();
      }).catch(function (error) {
        if (token !== feed.token) return;
        feed.loading = false;
        clearSkeleton();
        feed.error = '加载失败：' + (error && error.message ? error.message : '网络异常');
        renderStatus();
      });
    }

    function resetFeed(page) {
      feed.token += 1;
      feed.items = [];
      const keyword = filters.query.trim();
      // 搜索从第 1 页开始（最相关优先）；推荐流随机跳页。
      const explicit = Number(page) > 0;
      feed.page = keyword ? 1
        : explicit ? Number(page)
        : pickFreshPage(feed.totalPages);
      feed.hasMore = true;
      feed.wrapped = false;
      feed.loading = false;
      feed.error = '';
      feed.note = '';
      // 纯本地视图立即渲染，不显示加载骨架，也不依赖在线库状态。
      if (filters.source === '我的食谱') {
        feed.items = myOnlyHits();
        sortFeedItems();
        renderFeedGrid();
        renderStatus();
        scrollEl.scrollTop = 0;
        return;
      }
      grid.innerHTML = '';
      skeleton();
      renderStatus();
      scrollEl.scrollTop = 0;
      loadMore();
    }

    mealLibraryRefresh = function () {
      renderLibraryButtons();
      if (libraryKind) renderLibraryView();
      else if (filters.source === '我的食谱' || filters.query.trim()) resetFeed();
    };

    let observer = null;

    function closeDetail() {
      detail.hidden = true;
      detailBody.innerHTML = '';
    }

    function close() {
      if (!overlay.isConnected) return;
      if (observer) observer.disconnect();
      overlay.remove();
      document.body.classList.remove('modal-open');
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('hashchange', close);
      window.removeEventListener('life:meal-source-change', onMealSourceChange);
      mealLibraryRefresh = null;
      refreshRecipeEntry();
      const entry = app.querySelector('[data-meals-open]');
      if (entry) entry.focus();
    }

    // × / Esc / 返回同层级：详情 → 清单 → 关闭模块。
    function back() {
      if (!detail.hidden) { closeDetail(); return; }
      if (libraryKind && !libraryEl.hidden) { closeLibrary(); return; }
      close();
    }
    function onKey(event) {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      if (document.querySelector('.my-meal-editor') || document.querySelector('.my-meal-modal')) return;
      back();
    }

    overlay.addEventListener('click', function (event) {
      if (event.target === overlay) close();
    });
    closeButton.addEventListener('click', back);
    moreButton.addEventListener('click', loadMore);

    // 悬停/聚焦就预取条目页，点击时直接命中缓存。
    let preloadTimer = 0;
    function schedulePreload(target) {
      const open = target && target.closest ? target.closest('[data-open]') : null;
      if (!open) return;
      const id = open.dataset.open;
      clearTimeout(preloadTimer);
      preloadTimer = setTimeout(function () { MealSource.preload(id); }, 120);
    }
    overlay.addEventListener('pointerover', function (event) { schedulePreload(event.target); });
    overlay.addEventListener('focusin', function (event) { schedulePreload(event.target); });

    overlay.addEventListener('click', function (event) {
      const chip = event.target.closest('.filter-chip');
      if (chip) {
        const type = chip.dataset.source ? 'source' : chip.dataset.region ? 'region' : 'category';
        filters[type] = chip.textContent;
        const row = chip.parentNode;
        Array.prototype.forEach.call(row.children, function (item) {
          const on = item === chip;
          item.classList.toggle('is-active', on);
          item.setAttribute('aria-pressed', String(on));
        });
        applyFilterRows();
        if (libraryKind) renderLibraryView();
        else resetFeed();
        return;
      }

      const retry = event.target.closest('[data-retry]');
      if (retry) {
        feed.error = '';
        loadMore();
        return;
      }

      const start = event.target.closest('[data-start]');
      if (start) {
        start.disabled = true;
        start.textContent = '正在检测…';
        MealSource.retry().then(function (available) {
          if (!overlay.isConnected) return;
          feed.online = available;
          if (available) {
            resetFeed();
          } else {
            start.disabled = false;
            start.textContent = '仍然连不上，再试一次';
            renderStatus();
          }
        });
        return;
      }

      const myOpen = event.target.closest('[data-my-open]');
      if (myOpen) {
        openMyRecipesPage(function () {
          renderLibraryButtons();
          if (libraryKind) renderLibraryView();
          else if (filters.source === '我的食谱' || filters.query.trim()) resetFeed();
          refreshRecipeEntry();
        });
        return;
      }
      const myEdit = event.target.closest('[data-my-edit]');
      if (myEdit) {
        const recipe = myRecipeById(myEdit.dataset.myEdit);
        if (recipe) openMyRecipeEditor(recipe, function () {
          renderLibraryButtons();
          if (libraryKind) renderLibraryView();
          else if (filters.source === '我的食谱' || filters.query.trim()) resetFeed();
          openMealFiche(detailUi, recipe.id, recipe.title);
          refreshRecipeEntry();
        });
        return;
      }
      const lib = event.target.closest('[data-lib]');
      if (lib) {
        if (libraryKind === lib.dataset.lib && !libraryEl.hidden) closeLibrary();
        else openLibrary(lib.dataset.lib);
        return;
      }

      const mark = event.target.closest('[data-mark]');
      if (mark) {
        const id = mark.dataset.id;
        const meal = feed.known[id] || findMeal('wish', id) || findMeal('cooked', id) || {
          id: id,
          title: mark.dataset.title || ''
        };
        if (!meal) return;
        toggleMeal(mark.dataset.mark, meal);
        dedupeMeals();
        markDirty();
        syncMarks();
        renderLibraryButtons();
        if (libraryKind) renderLibraryView();
        refreshRecipeEntry();
        // 标记过的菜留在推荐流里，下次推荐由 isSaved / mealSeen 排除。
        return;
      }

      const remove = event.target.closest('[data-remove]');
      if (remove) {
        const id = remove.dataset.remove;
        if (libraryKind) removeMeal(libraryKind, id);
        markDirty();
        renderLibraryButtons();
        renderLibraryView();
        syncMarks();
        refreshRecipeEntry();
        return;
      }

      const open = event.target.closest('[data-open]');
      if (open) {
        openMealFiche(detailUi, open.dataset.open, open.dataset.title);
        return;
      }

      const back = event.target.closest('[data-detail-close]');
      if (back) closeDetail();
    });

    let searchTimer = 0;
    searchInput.addEventListener('input', function () {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(function () {
        filters.query = searchInput.value;
        if (libraryKind) renderLibraryView();
        else resetFeed();
      }, 200);
    });

    sortSelect.addEventListener('change', function () {
      filters.sort = sortSelect.value;
      if (libraryKind) {
        renderLibraryView();
      } else if (feed.items.length) {
        sortFeedItems();
        renderFeedGrid();
      }
    });

    shuffleButton.addEventListener('click', function () {
      if (libraryKind) return;
      shuffleFeed();
    });

    document.addEventListener('keydown', onKey);
    window.addEventListener('hashchange', close);

    overlay.addEventListener('error', function (event) {
      const img = event.target;
      if (!img || img.tagName !== 'IMG') return;
      img.classList.add('is-broken');
      const poster = img.closest('.movie-poster');
      if (poster) poster.classList.add('is-broken');
    }, true);

    if ('IntersectionObserver' in window) {
      observer = new IntersectionObserver(function (entries) {
        if (entries.some(function (entry) { return entry.isIntersecting; })) {
          if (feed.hasMore && !feed.error) loadMore();
        }
      }, { root: scrollEl, rootMargin: '320px 0px' });
      observer.observe(moreButton);
    }

    applySortOptions();
    updateSourceNote();
    // 全站设置页改中餐源开关 / Key 时，打开中的面板即时刷新推荐流。
    function onMealSourceChange() {
      if (!overlay.isConnected) return;
      updateSourceNote();
      if (!libraryKind) resetFeed();
    }
    window.addEventListener('life:meal-source-change', onMealSourceChange);
    MealSource.online().then(function (available) {
      if (!overlay.isConnected) return;
      feed.online = available;
      updateSourceNote();
      if (available) {
        if (!libraryKind) resetFeed(takeMealStart());
      } else {
        renderStatus();
      }
    });
    // 桌面打开就聚焦搜索框；手机不自动聚焦，避免一进页面就弹出键盘挡住列表。
    if (!window.matchMedia || window.matchMedia('(pointer: fine)').matches) {
      searchInput.focus();
    }
  }

  /* ---------------- 我的食谱（二级页 + 创建 / 编辑） ----------------
   * 自建食谱与在线条目同一套卡片 / 详情版式；完整内容（食材 / 步骤 / 照片 /
   * 小贴士）写在 MD 的「## 我的食谱」章节，照片走日记同款附件外置
   * （<MD名>.assets/，写不进去时回退压缩内嵌，绝不丢图）。 */

  // 编辑后同步想做 / 做过里的索引行（菜名 / 封面等以食谱本体为准）。
  function updateMyMealIndexes(recipe) {
    MEAL_COLLECTIONS.forEach(function (kind) {
      mealList(kind).forEach(function (item) {
        if (item.id !== recipe.id) return;
        item.title = recipe.title;
        item.area = recipe.area;
        item.category = recipe.category;
        item.cover = recipe.cover;
      });
    });
  }

  function openMyRecipesPage(onChanged) {
    if (document.querySelector('.my-meal-modal')) return;
    const known = {};
    const overlay = document.createElement('div');
    overlay.className = 'expense-modal movie-modal meal-modal my-meal-modal';
    overlay.__hkClose = close;
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'my-meal-title');
    overlay.innerHTML =
      '<div class="expense-sheet movie-sheet">' +
      '<div class="movie-head"><div class="movie-head-title">' +
      '<h2 id="my-meal-title">我的食谱' +
      '<span class="movie-count" data-my-meal-count>0 道</span></h2>' +
      '<p class="sub">自己创建的食谱 · 内容随日历 MD 保存，照片存进附件文件夹</p>' +
      '</div><div class="movie-head-actions">' +
      '<button type="button" class="btn btn-primary btn-sm" data-my-create>＋ 创建食谱</button>' +
      '<button type="button" class="expense-close movie-close" aria-label="关闭我的食谱">×</button>' +
      '</div></div>' +
      '<div class="movie-scroll">' +
      '<div class="movie-grid" id="my-meal-grid"></div></div>' +
      MEAL_DETAIL_SHELL +
      '</div>';
    document.body.appendChild(overlay);
    document.body.classList.add('modal-open');

    const grid = overlay.querySelector('#my-meal-grid');
    const detail = overlay.querySelector('#meal-detail');
    const detailBody = overlay.querySelector('#meal-detail-body');
    const ui = {
      overlay: overlay,
      detail: detail,
      detailBody: detailBody,
      remember: function (meal) { known[meal.id] = meal; }
    };

    function myCard(item) {
      const cover = item.cover || '';
      const direct = isInlineOrRemoteSrc(cover);
      const meta = [item.area, item.category, item.added ? item.added + ' 创建' : '']
        .filter(Boolean).join(' · ');
      return '<article class="movie-card">' +
        '<button type="button" class="movie-poster' + (cover ? '' : ' is-plain') +
        '" data-open="' + esc(item.id) + '" data-title="' + esc(item.title) +
        '" aria-label="查看《' + esc(item.title) + '》的详情">' +
        (cover
          ? '<img class="movie-poster-img"' + (direct ? ' src="' + esc(cover) + '"' : ' data-meal-ref="' + esc(cover) + '"') +
            ' width="300" height="300" alt="" loading="lazy" decoding="async">'
          : '') +
        '<span class="movie-poster-fallback">' + esc(item.title.slice(0, 4)) + '</span>' +
        '</button>' +
        '<div class="movie-body"><h3 class="movie-name">' +
        '<button type="button" class="movie-name-btn" data-open="' + esc(item.id) +
        '" data-title="' + esc(item.title) + '">' + esc(item.title) + '</button></h3>' +
        (meta ? '<p class="movie-meta">' + esc(meta) + '</p>' : '') +
        '<div class="movie-marks">' + mealMarkButton('wish', item, '想做') +
        mealMarkButton('cooked', item, '做过') + '</div>' +
        '<div class="my-meal-card-actions">' +
        '<button type="button" class="movie-remove" data-my-edit="' + esc(item.id) + '">编辑</button>' +
        '<button type="button" class="movie-remove" data-my-delete="' + esc(item.id) +
        '" aria-label="删除《' + esc(item.title) + '》">删除</button>' +
        '</div></div></article>';
    }

    function render() {
      const list = myRecipeList().slice().sort(function (a, b) {
        return String(b.added || '').localeCompare(String(a.added || '')) ||
          String(a.title || '').localeCompare(String(b.title || ''), 'zh-Hans-CN');
      });
      grid.innerHTML = list.length
        ? list.map(myCard).join('')
        : '<p class="movie-empty">还没有自己的食谱 · 点右上角「＋ 创建食谱」写下第一道拿手菜。</p>';
      const count = overlay.querySelector('[data-my-meal-count]');
      if (count) count.textContent = list.length + ' 道';
      resolveMealImages(grid);
    }

    function closeDetail() {
      detail.hidden = true;
      detailBody.innerHTML = '';
    }

    function afterChange() {
      render();
      refreshRecipeEntry();
      if (onChanged) onChanged();
    }

    function close() {
      if (!overlay.isConnected) return;
      overlay.remove();
      if (!document.querySelector('.expense-modal')) {
        document.body.classList.remove('modal-open');
      }
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('hashchange', close);
      const back = document.querySelector('[data-my-open]');
      if (back) back.focus();
    }

    function onKey(event) {
      if (event.key !== 'Escape') return;
      if (document.querySelector('.my-meal-editor')) return;
      event.preventDefault();
      if (!detail.hidden) closeDetail();
      else close();
    }

    function syncMarks() {
      Array.prototype.forEach.call(overlay.querySelectorAll('[data-mark]'), function (button) {
        const meal = { id: button.dataset.id, title: button.dataset.title };
        const on = mealIsIn(button.dataset.mark, meal);
        button.classList.toggle('is-on', on);
        button.setAttribute('aria-pressed', String(on));
        button.textContent = (on ? '✓ ' : '＋ ') + mealMarkLabel(button.dataset.mark);
      });
    }

    overlay.addEventListener('click', function (event) {
      if (event.target === overlay) { close(); return; }
      if (event.target.closest('.movie-close')) {
        if (!detail.hidden) closeDetail();
        else close();
        return;
      }
      if (event.target.closest('[data-detail-close]')) { closeDetail(); return; }
      if (event.target.closest('[data-my-create]')) {
        openMyRecipeEditor(null, function () { afterChange(); });
        return;
      }
      const edit = event.target.closest('[data-my-edit]');
      if (edit) {
        const recipe = myRecipeById(edit.dataset.myEdit);
        if (recipe) openMyRecipeEditor(recipe, function (saved) {
          afterChange();
          if (!detail.hidden) openMealFiche(ui, saved.id, saved.title);
        });
        return;
      }
      const del = event.target.closest('[data-my-delete]');
      if (del) {
        const recipe = myRecipeById(del.dataset.myDelete);
        if (!recipe) return;
        if (!window.confirm('删除《' + recipe.title + '》？食谱内容会从 MD 移除，想做 / 做过里的收藏一并清除（附件图片文件保留）。')) return;
        const list = myRecipeList();
        const index = list.findIndex(function (item) { return item.id === recipe.id; });
        if (index >= 0) list.splice(index, 1);
        removeMealEverywhere({ id: recipe.id, title: recipe.title });
        markDirty();
        if (!detail.hidden) closeDetail();
        afterChange();
        return;
      }
      const mark = event.target.closest('[data-mark]');
      if (mark) {
        const id = mark.dataset.id;
        const meal = known[id] || myMealView(id) || { id: id, title: mark.dataset.title || '' };
        toggleMeal(mark.dataset.mark, meal);
        dedupeMeals();
        markDirty();
        syncMarks();
        afterChange();
        return;
      }
      const open = event.target.closest('[data-open]');
      if (open) openMealFiche(ui, open.dataset.open, open.dataset.title);
    });

    overlay.addEventListener('error', function (event) {
      const img = event.target;
      if (!img || img.tagName !== 'IMG' || img.dataset.mealRef) return;
      img.classList.add('is-broken');
      const poster = img.closest('.movie-poster');
      if (poster) poster.classList.add('is-plain');
    }, true);

    document.addEventListener('keydown', onKey);
    window.addEventListener('hashchange', close);
    render();
    overlay.querySelector('[data-my-create]').focus();
  }

  // 创建 / 编辑弹层：recipe 为 null 时新建。照片入库走 ingestImageBlob
  // （压缩 → 哈希命名 → 外置附件；通道都不通时回退压缩内嵌）。
  function openMyRecipeEditor(recipe, onSaved) {
    if (document.querySelector('.my-meal-editor')) return;
    const editing = !!recipe;
    const draft = {
      cover: editing ? recipe.cover : '',
      photos: editing ? recipe.photos.slice() : []
    };
    let pending = 0;

    const overlay = document.createElement('div');
    overlay.className = 'expense-modal my-meal-editor';
    overlay.__hkClose = cancel;
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'myr-heading');
    overlay.innerHTML =
      '<div class="expense-sheet myr-sheet">' +
      '<div class="myr-head"><h2 id="myr-heading">' + (editing ? '编辑食谱' : '创建食谱') + '</h2>' +
      '<button type="button" class="expense-close" aria-label="关闭编辑器">×</button></div>' +
      '<div class="myr-body">' +
      '<label class="myr-field"><span>菜名 *</span>' +
      '<input id="myr-title" type="text" maxlength="80" placeholder="例如：外婆红烧肉" autocomplete="off"></label>' +
      '<div class="myr-pair">' +
      '<label class="myr-field"><span>国家 / 菜系</span>' +
      '<input id="myr-area" type="text" maxlength="30" list="myr-areas" placeholder="中国" autocomplete="off"></label>' +
      '<label class="myr-field"><span>分类</span>' +
      '<input id="myr-category" type="text" maxlength="30" list="myr-cats" placeholder="荤菜 / 甜点…" autocomplete="off"></label>' +
      '</div>' +
      '<datalist id="myr-areas">' + MEAL_REGIONS.filter(function (v) { return v !== '全部'; })
        .map(function (v) { return '<option value="' + esc(v) + '">'; }).join('') + '</datalist>' +
      '<datalist id="myr-cats">' + MEAL_GENRES.filter(function (v) { return v !== '全部'; })
        .map(function (v) { return '<option value="' + esc(v) + '">'; }).join('') + '</datalist>' +
      '<section class="myr-field"><span>封面照片</span>' +
      '<div class="myr-cover" id="myr-cover-box"></div>' +
      '<div class="myr-photo-actions">' +
      '<button type="button" class="btn btn-sm" id="myr-cover-pick">选择封面照片</button>' +
      '<button type="button" class="btn btn-sm" id="myr-cover-clear" hidden>移除封面</button>' +
      '<input id="myr-cover-file" type="file" accept="image/*" hidden></div></section>' +
      '<section class="myr-field"><span>食材清单</span>' +
      '<div id="myr-ing-list"></div>' +
      '<button type="button" class="btn btn-sm" id="myr-add-ing">＋ 加一行食材</button></section>' +
      '<section class="myr-field"><span>做法步骤</span>' +
      '<div class="myr-steps" id="myr-step-list"></div>' +
      '<button type="button" class="btn btn-sm" id="myr-add-step">＋ 加一步做法</button></section>' +
      '<section class="myr-field"><span>过程照片（可选）</span>' +
      '<div class="myr-photos" id="myr-photo-list"></div>' +
      '<button type="button" class="btn btn-sm" id="myr-photo-pick">添加照片</button>' +
      '<input id="myr-photo-file" type="file" accept="image/*" multiple hidden></section>' +
      '<label class="myr-field"><span>小贴士（可选）</span>' +
      '<textarea id="myr-tips" rows="3" placeholder="火候、替代食材、失败教训…"></textarea></label>' +
      '<p class="myr-hint">照片自动压缩后存进「' + esc(assetsDirName()) + '」附件文件夹，MD 里只留引用；' +
      '当前环境写不进附件文件夹时压缩内嵌进 MD，图片不会丢。</p>' +
      '</div>' +
      '<div class="myr-foot">' +
      '<button type="button" class="btn" id="myr-cancel">取消</button>' +
      '<button type="button" class="btn btn-primary" id="myr-save">' + (editing ? '保存修改' : '创建食谱') + '</button>' +
      '</div></div>';
    document.body.appendChild(overlay);
    document.body.classList.add('modal-open');

    const titleInput = overlay.querySelector('#myr-title');
    const areaInput = overlay.querySelector('#myr-area');
    const catInput = overlay.querySelector('#myr-category');
    const tipsInput = overlay.querySelector('#myr-tips');
    const ingList = overlay.querySelector('#myr-ing-list');
    const stepList = overlay.querySelector('#myr-step-list');
    const coverBox = overlay.querySelector('#myr-cover-box');
    const coverClear = overlay.querySelector('#myr-cover-clear');
    const photoList = overlay.querySelector('#myr-photo-list');
    const saveButton = overlay.querySelector('#myr-save');

    if (editing) {
      titleInput.value = recipe.title;
      areaInput.value = recipe.area;
      catInput.value = recipe.category;
      tipsInput.value = recipe.tips;
      recipe.ingredients.forEach(function (row) { addIngRow(row.name, row.measure); });
      recipe.steps.forEach(function (step) { addStepRow(step); });
    }
    if (!ingList.children.length) addIngRow('', '');
    if (!stepList.children.length) addStepRow('');

    function addIngRow(name, measure) {
      const row = document.createElement('div');
      row.className = 'myr-ing-row';
      row.innerHTML =
        '<input type="text" class="myr-ing-name" maxlength="60" placeholder="食材名" aria-label="食材名">' +
        '<input type="text" class="myr-ing-measure" maxlength="40" placeholder="用量（如 500g）" aria-label="用量">' +
        '<button type="button" class="myr-row-x" aria-label="删除这行食材">×</button>';
      row.querySelector('.myr-ing-name').value = name || '';
      row.querySelector('.myr-ing-measure').value = measure || '';
      ingList.appendChild(row);
    }

    function addStepRow(text) {
      const row = document.createElement('div');
      row.className = 'myr-step-row';
      row.innerHTML =
        '<textarea rows="2" maxlength="600" placeholder="这一步做什么…" aria-label="做法步骤"></textarea>' +
        '<button type="button" class="myr-row-x" aria-label="删除这一步">×</button>';
      row.querySelector('textarea').value = text || '';
      stepList.appendChild(row);
    }

    function renderCover() {
      coverClear.hidden = !draft.cover;
      if (!draft.cover) {
        coverBox.innerHTML = '<span class="myr-cover-empty">暂无封面 · 卡片用菜名文字占位</span>';
        return;
      }
      const direct = isInlineOrRemoteSrc(draft.cover);
      coverBox.innerHTML = '<img class="myr-cover-img" alt="封面预览"' +
        (direct ? ' src="' + esc(draft.cover) + '"' : ' data-meal-ref="' + esc(draft.cover) + '"') + '>';
      resolveMealImages(coverBox);
    }

    function renderPhotos() {
      photoList.innerHTML = draft.photos.map(function (ref, index) {
        const direct = isInlineOrRemoteSrc(ref);
        return '<span class="myr-photo">' +
          '<img alt="过程照片预览"' + (direct ? ' src="' + esc(ref) + '"' : ' data-meal-ref="' + esc(ref) + '"') + '>' +
          '<button type="button" class="myr-row-x" data-photo-x="' + index + '" aria-label="移除这张照片">×</button>' +
          '</span>';
      }).join('');
      resolveMealImages(photoList);
    }

    function collect() {
      const ingredients = [];
      Array.prototype.forEach.call(ingList.children, function (row) {
        const name = row.querySelector('.myr-ing-name').value.trim();
        const measure = row.querySelector('.myr-ing-measure').value.trim();
        if (name) ingredients.push({ name: name, measure: measure });
      });
      const steps = [];
      Array.prototype.forEach.call(stepList.querySelectorAll('textarea'), function (area) {
        const text = area.value.replace(/\s+/g, ' ').trim();
        if (text) steps.push(text);
      });
      return {
        title: titleInput.value.replace(/\s+/g, ' ').trim(),
        area: areaInput.value.replace(/\s+/g, ' ').trim(),
        category: catInput.value.replace(/\s+/g, ' ').trim(),
        cover: draft.cover,
        ingredients: ingredients,
        steps: steps,
        photos: draft.photos.slice(),
        tips: tipsInput.value.replace(/\r\n?/g, '\n').trim()
      };
    }

    const initialSnapshot = JSON.stringify(collect());

    function syncSaveState() {
      saveButton.disabled = pending > 0;
      saveButton.textContent = pending > 0 ? '照片处理中…' : (editing ? '保存修改' : '创建食谱');
    }

    // 照片入库：与日记插图同一通道（压缩 → 哈希 → 附件外置 / 内嵌回退）。
    function ingestFiles(files, apply) {
      const list = Array.prototype.slice.call(files || []).filter(function (file) {
        return file && /^image\//.test(file.type);
      });
      if (!list.length) return;
      pending += list.length;
      syncSaveState();
      list.forEach(function (file) {
        ingestImageBlob(file, true).then(function (result) {
          if (!overlay.isConnected) return;
          apply(result.ref || result.dataUrl);
        }).catch(function () {
          if (overlay.isConnected) setNotice('有一张照片读取失败，其余照常保存', true);
        }).then(function () {
          pending -= 1;
          if (overlay.isConnected) syncSaveState();
        });
      });
    }

    function close() {
      if (!overlay.isConnected) return;
      overlay.remove();
      if (!document.querySelector('.expense-modal')) {
        document.body.classList.remove('modal-open');
      }
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('hashchange', close);
    }

    function cancel() {
      if (JSON.stringify(collect()) !== initialSnapshot &&
          !window.confirm('放弃未保存的修改？')) return;
      close();
    }

    function onKey(event) {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      cancel();
    }

    function save() {
      if (pending > 0) return;
      const value = collect();
      if (!value.title) {
        setNotice('菜名不能为空', true);
        titleInput.focus();
        return;
      }
      const saved = normalizeMyRecipe(Object.assign({}, value, {
        id: editing ? recipe.id : myRecipeId(),
        added: editing ? recipe.added : dayStamp()
      }));
      const list = myRecipeList();
      if (editing) {
        const index = list.findIndex(function (item) { return item.id === saved.id; });
        if (index >= 0) list[index] = saved;
        else list.push(saved);
      } else {
        list.push(saved);
      }
      updateMyMealIndexes(saved);
      markDirty();
      close();
      if (onSaved) onSaved(saved);
    }

    overlay.addEventListener('click', function (event) {
      if (event.target === overlay) { cancel(); return; }
      if (event.target.closest('.expense-close')) { cancel(); return; }
      if (event.target.closest('#myr-cancel')) { cancel(); return; }
      if (event.target.closest('#myr-save')) { save(); return; }
      if (event.target.closest('#myr-add-ing')) { addIngRow('', ''); return; }
      if (event.target.closest('#myr-add-step')) { addStepRow(''); return; }
      if (event.target.closest('#myr-cover-pick')) { overlay.querySelector('#myr-cover-file').click(); return; }
      if (event.target.closest('#myr-cover-clear')) { draft.cover = ''; renderCover(); return; }
      if (event.target.closest('#myr-photo-pick')) { overlay.querySelector('#myr-photo-file').click(); return; }
      const photoX = event.target.closest('[data-photo-x]');
      if (photoX) {
        draft.photos.splice(Number(photoX.dataset.photoX), 1);
        renderPhotos();
        return;
      }
      const rowX = event.target.closest('.myr-row-x');
      if (rowX) {
        const row = rowX.closest('.myr-ing-row, .myr-step-row');
        if (row) row.remove();
      }
    });
    overlay.querySelector('#myr-cover-file').addEventListener('change', function (event) {
      ingestFiles(event.target.files, function (ref) { draft.cover = ref; renderCover(); });
      event.target.value = '';
    });
    overlay.querySelector('#myr-photo-file').addEventListener('change', function (event) {
      ingestFiles(event.target.files, function (ref) { draft.photos.push(ref); renderPhotos(); });
      event.target.value = '';
    });

    document.addEventListener('keydown', onKey);
    window.addEventListener('hashchange', close);
    renderCover();
    renderPhotos();
    syncSaveState();
    titleInput.focus();
  }

  /* ---------------- Markdown 导入 / 导出 ---------------- */

  // 图片外置后 MD 本体只有纯文本；上限放宽到 20 MB，兜底容纳未外置的内嵌图。
  const MD_MAX_BYTES = 20 * 1024 * 1024;

  function pad2(value) {
    return String(value).padStart(2, '0');
  }

  function dayStamp() {
    const now = new Date();
    return now.getFullYear() + '-' + pad2(now.getMonth() + 1) + '-' + pad2(now.getDate());
  }

  function nowStamp() {
    const now = new Date();
    return dayStamp() + ' ' + pad2(now.getHours()) + ':' + pad2(now.getMinutes());
  }

  // 以 \ 或 # 开头的行可能被误认为章节，导出时转义；导入时还原。
  function escapeMdText(text) {
    return String(text).split('\n').map(function (line) {
      if (line.charAt(0) === '\\' || line.charAt(0) === '#') {
        return '\\' + line;
      }
      return line;
    }).join('\n');
  }

  function unescapeMdLine(line) {
    if (line.slice(0, 2) === '\\\\') return line.slice(1);
    if (line.slice(0, 2) === '\\#') return line.slice(1);
    return line;
  }

  function trimBlankLines(lines) {
    let start = 0;
    let end = lines.length;
    while (start < end && !lines[start].trim()) start += 1;
    while (end > start && !lines[end - 1].trim()) end -= 1;
    return lines.slice(start, end);
  }

  function pushField(parts, heading, text) {
    // 保留内容的首行缩进与末尾空行，避免破坏 Markdown 代码块；只用 trim 判断是否为空。
    // 落盘前规范化任务列表写法（-[]任务 / [X] 等脏形态），保证 md 文件可移植。
    const raw = normalizeTaskLists(String(text == null ? '' : text).replace(/\r\n?/g, '\n'));
    if (!raw.trim()) return;
    const value = raw.replace(/\n+$/, '');
    parts.push(heading, '', escapeMdText(value), '');
  }

  // 电影行生成见 film-record.js。

  /* ---- Markdown 生成：分片记忆化 + 可让出主线程 ----
   * 手机端每次自动推/拉都要生成整份 MD；旧版一口气同步跑完，几年日记录 +
   * 几千条清单时主线程一次阻塞数百毫秒，弱网重试反复触发就是「整个卡住」。
   * 现在按 年 / 清单条目 / 食谱块 分片缓存：没改过的片直接复用上次的文本，
   * 编辑中的那一天只重建那一天的片；片间可让出主线程（async 版），
   * 同步版保留给确认弹窗、Ctrl+S 等必须立即取文的调用方。 */

  // 片缓存：fields 是内容字段序列（引用比较，字符串/数字按值），
  // deps 是可能改变输出的外部依赖（如片内条目对象被就地合并改写时用长度+引用串）。
  function sliceCache() {
    return { fields: null, text: '' };
  }
  function sliceHit(cache, fields) {
    const prev = cache.fields;
    if (!prev || prev.length !== fields.length) return false;
    for (let i = 0; i < fields.length; i += 1) {
      if (prev[i] !== fields[i]) return false;
    }
    return true;
  }
  function sliceStore(cache, fields, text) {
    cache.fields = fields;
    cache.text = text;
    return text;
  }

  const mdSlices = {
    header: sliceCache(),
    movieWish: sliceCache(), movieWatched: sliceCache(),
    filmNotes: sliceCache(),
    musicWish: sliceCache(), musicListened: sliceCache(),
    mealWish: sliceCache(), mealCooked: sliceCache(),
    myRecipes: sliceCache(), localMusic: sliceCache(),
    books: sliceCache(), bookSources: sliceCache(),
    bookWish: sliceCache(), bookRead: sliceCache(),
    plans: sliceCache(), lang: sliceCache(), notepaper: sliceCache(), fushi: sliceCache(), passthrough: sliceCache(),
    years: new Map()   // year -> {months: Map<month, {days: Map<day, cache>}>}
  };

  function buildHeaderSlice() {
    const tmdbKey = window.MovieSource && typeof MovieSource.getKey === 'function'
      ? String(MovieSource.getKey() || '') : '';
    const amapCfg = window.WorldMap && typeof WorldMap.getAmap === 'function'
      ? WorldMap.getAmap() : null;
    const tianCfg = window.MealSource && typeof MealSource.getTian === 'function'
      ? MealSource.getTian() : null;
    const syncCfg = window.LifeGithubSync && typeof LifeGithubSync.last === 'function'
      ? LifeGithubSync.last() : null;
    const amapKey = amapCfg && /^[a-f0-9]{16,64}$/i.test(amapCfg.key) ? amapCfg.key : '';
    const tianKey = tianCfg && /^[a-f0-9]{16,64}$/i.test(tianCfg.key) ? tianCfg.key : '';
    const ghValid = syncCfg && LifeGithubSync.valid(syncCfg) &&
      /^[A-Za-z0-9_.-]{10,200}$/.test(syncCfg.token) ? syncCfg : null;
    const hkSig = serializeHotkeys();
    const edSig = editorPrefsSig();
    const fields = [
      state.color,
      state.birthday ? state.birthday.y + '-' + state.birthday.m + '-' + state.birthday.d : '',
      state.birthdayType,
      /^[A-Za-z0-9._-]{8,100}$/.test(tmdbKey) ? tmdbKey : '',
      amapKey, amapKey ? !!amapCfg.on : false,
      tianKey, tianKey ? !!tianCfg.on : false,
      ghValid ? ghValid.owner + '/' + ghValid.repo + '|' + ghValid.branch + '|' + ghValid.path + '|' + ghValid.token : '',
      state.customColors.join(','),
      state.font,
      state.fontName,
      window.LifeTranslate ? LifeTranslate.getHotkey() : '',
      window.LifeNotepaper ? LifeNotepaper.getHotkey() : '',
      state.expenseCats.join(','),
      state.expenseCatsRemoved.join(','),
      hkSig,
      edSig
    ];
    // 导出时间戳分钟级变化：命中缓存但分钟翻了时只替换该行，不重建整片。
    if (sliceHit(mdSlices.header, fields)) {
      const stamp = '- 导出时间：' + nowStamp();
      if (mdSlices.header.stamp !== stamp) {
        mdSlices.header.text = mdSlices.header.text.replace(/^- 导出时间：.*$/m, stamp);
        mdSlices.header.stamp = stamp;
      }
      return mdSlices.header.text;
    }
    const parts = [
      '# 人生日历',
      '',
      '> 此文件由「人生日历」生成，可直接导入网站恢复记录。',
      '',
      '- 格式版本：24',
      // 导出时间行每次生成都取当前时间：digest 比对会剔除该行，不影响判重。
      '- 导出时间：' + nowStamp(),
      '- 主题色：' + state.color
    ];
    if (state.customColors.length) {
      parts.push('- 自定义颜色：' + state.customColors.join(','));
    }
    if (state.font !== 'default') {
      parts.push('- 界面字体：' + state.font);
      if (CUSTOM_FONT_ID_RE.test(state.font) && state.fontName) {
        parts.push('- 界面字体名：' + state.fontName);
      }
    }
    const trHotkey = window.LifeTranslate ? LifeTranslate.getHotkey() : '';
    if (trHotkey && !LifeTranslate.isDefaultHotkey(trHotkey)) {
      parts.push('- 翻译快捷键：' + trHotkey);
    }
    const npHotkey = window.LifeNotepaper ? LifeNotepaper.getHotkey() : '';
    if (npHotkey && !LifeNotepaper.isDefaultHotkey(npHotkey)) {
      parts.push('- 花笺快捷键：' + npHotkey);
    }
    if (state.expenseCats.length) {
      parts.push('- 记账分类：' + state.expenseCats.join(','));
    }
    if (state.expenseCatsRemoved.length) {
      parts.push('- 记账分类删除：' + state.expenseCatsRemoved.join(','));
    }
    if (hkSig) parts.push('- 快捷键：' + hkSig);
    if (edSig) parts.push('- 编辑偏好：' + edSig);
    if (state.birthday) {
      parts.push('- 生日：' + state.birthday.y + '-' + pad2(state.birthday.m) + '-' + pad2(state.birthday.d));
      parts.push('- 生日历法：' + (state.birthdayType === 'lunar' ? '阴历' : '阳历'));
    }
    if (fields[3]) parts.push('- TMDB Key：' + fields[3]);
    if (amapKey) {
      parts.push('- 高德 Key：' + amapKey);
      parts.push('- 高德地理编码：' + (amapCfg.on ? '开启' : '关闭'));
    }
    if (tianKey) {
      parts.push('- 天行 Key：' + tianKey);
      parts.push('- 中餐源：' + (tianCfg.on ? '开启' : '关闭'));
    }
    if (ghValid) {
      parts.push('- GitHub 仓库：' + ghValid.owner + '/' + ghValid.repo);
      parts.push('- GitHub 分支：' + ghValid.branch);
      parts.push('- GitHub 路径：' + ghValid.path);
      parts.push('- GitHub Token：' + ghValid.token);
    }
    parts.push('');
    mdSlices.header.stamp = '- 导出时间：' + nowStamp();
    return sliceStore(mdSlices.header, fields, parts.join('\n'));
  }

  // 清单片：条目对象引用序列 + 字段签名双重判缓存。就地合并（mergeFilm 等）
  // 会改条目字段而引用不变，所以必须再比签名；签名只拼参与行输出的字段，O(n)。
  function listSlice(cache, list, heading, lineFn) {
    const fields = [list];
    for (let i = 0; i < list.length; i += 1) fields.push(list[i]);
    const sig = listSignature(list);
    if (sliceHit(cache, fields) && cache.sig === sig) return cache.text;
    const parts = [];
    if (list.length) {
      parts.push('## ' + heading, '');
      list.forEach(function (item) { parts.push(lineFn(item)); });
      parts.push('');
    }
    cache.sig = sig;
    return sliceStore(cache, fields, parts.join('\n'));
  }
  // 条目字段签名：只取参与 *RecordLine 输出的字段，字符串拼接一次 O(n)。
  function listSignature(list) {
    const bits = [];
    for (let i = 0; i < list.length; i += 1) {
      const item = list[i] || {};
      bits.push((item.id || '') + '\u0001' + (item.title || '') + '\u0001' + (item.year || '') +
        '\u0001' + (item.added || '') + '\u0001' + (item.rating || '') +
        '\u0001' + (item.imdbId || '') + '\u0001' + (item.tmdbId || '') + '\u0001' + (item.originalTitle || '') +
        '\u0001' + (item.cover || '') + '\u0001' + (item.artist || '') + '\u0001' + (item.album || '') +
        '\u0001' + (item.duration || '') + '\u0001' + (item.preview || '') +
        '\u0001' + (item.area || '') + '\u0001' + (item.category || '') + '\u0001' + (item.hash || '') +
        '\u0001' + (item.format || '') + '\u0001' + (item.size || '') + '\u0001' + (item.itunes || '') +
        '\u0001' + (item.genres || []).join(',') + '\u0001' + (item.regions || []).join(',') +
        // 书架 / 书源字段：粗进度、状态、来源直链、书源名称与类型都参与行输出。
        '\u0001' + (item.ext || '') + '\u0001' + (item.progress || '') + '\u0001' + (item.status || '') +
        '\u0001' + (item.source || '') + '\u0001' + (item.author || '') + '\u0001' + (item.name || '') +
        '\u0001' + (item.url || '') + '\u0001' + (item.type || '') +
        // 在线书目键（想读/读过与书架打通）也参与行输出。
        '\u0001' + (item.key || ''));
    }
    return bits.join('\u0002');
  }
  // 电影笔记签名：正文与更新时间不在 listSignature 字段里，单独补上。
  function noteSignature(list) {
    const bits = [];
    for (let i = 0; i < list.length; i += 1) {
      const item = list[i] || {};
      bits.push((item.id || '') + '\u0001' + (item.title || '') + '\u0001' + (item.year || '') +
        '\u0001' + (item.added || '') + '\u0001' + (item.updated || '') + '\u0001' +
        (item.imdbId || '') + '\u0001' + (item.tmdbId || '') + '\u0001' +
        (item.originalTitle || '') + '\u0001' + (item.text || ''));
    }
    return bits.join('\u0002');
  }

  function buildDaySlice(year, month, day, dNode, cache) {
    const expenseSig = (dNode.expenses || []).map(function (item) {
      if (!item) return '';
      // 用原始 cat 做签名：删除分类不改行内容（尾段照写），删除清单随头部片重建。
      return item.type + ':' + item.price + ':' + item.name + ':' + (item.cat || '');
    }).join('\u0002');
    const fields = [dNode.mood, dNode.weather, dNode.journal, dNode.highlights, dNode.next, expenseSig];
    if (sliceHit(cache, fields)) return cache.text;
    const parts = [];
    parts.push('#### 日期 · ' + year + '-' + pad2(month) + '-' + pad2(day) +
      ' · 星期' + weekdayName(year, month, day), '');
    pushField(parts, '##### 今日心情', dNode.mood);
    pushField(parts, '##### 今日天气', dNode.weather);
    pushField(parts, '##### 今日记录', dNode.journal);
    pushField(parts, '##### 值得记住的小事', dNode.highlights);
    const expenseLines = (dNode.expenses || []).filter(function (item) {
      return item && (item.name || item.price);
    }).map(function (item) {
      return '- ' + (item.type === 'in' ? '+' : '') + centsToYuan(item.price) + ' 元' +
        (item.name ? ' · ' + item.name : '') +
        (item.cat && validExpenseCatName(item.cat) ? ' · 分类=' + item.cat : '');
    }).join('\n');
    pushField(parts, '##### 今日支出', expenseLines);
    pushField(parts, '##### 明日计划', dNode.next);
    return sliceStore(cache, fields, parts.join('\n'));
  }

  function yearSlices(year) {
    let entry = mdSlices.years.get(year);
    if (!entry) {
      entry = { months: new Map() };
      mdSlices.years.set(year, entry);
    }
    return entry;
  }

  // 生成整份 MD。yieldFn 传入时每片之间让出主线程（手机版自动同步用）；
  // 不传则同步一口气完成（确认弹窗 / Ctrl+S / 导出等立即取文的调用方）。
  function buildMarkdownWith(yieldFn) {
    const chunks = [];
    const push = function (text) { if (text) chunks.push(text); };

    // 用生成器把「片间让出」写成顺序代码，同步 / 异步共用一份实现。
    function* produce() {
      push(buildHeaderSlice());
      yield;
      push(listSlice(mdSlices.movieWish, collectionList('wish'), '想看的电影', movieRecordLine));
      push(listSlice(mdSlices.movieWatched, collectionList('watched'), '看过的电影', movieRecordLine));
      yield;
      const notes = filmNoteList();
      if (notes.length) {
        const noteFields = [notes].concat(notes);
        const noteSig = noteSignature(notes);
        if (!sliceHit(mdSlices.filmNotes, noteFields) || mdSlices.filmNotes.sig !== noteSig) {
          const noteLines = buildFilmNoteLines(notes);
          const parts = [];
          if (noteLines.length) {
            parts.push('## 电影笔记', '');
            noteLines.forEach(function (line) { parts.push(line); });
          }
          mdSlices.filmNotes.sig = noteSig;
          sliceStore(mdSlices.filmNotes, noteFields, parts.join('\n'));
        }
        push(mdSlices.filmNotes.text);
      } else if (mdSlices.filmNotes.text) {
        sliceStore(mdSlices.filmNotes, [], '');
      }
      yield;
      push(listSlice(mdSlices.musicWish, musicList('wish'), '想听的音乐', musicRecordLine));
      push(listSlice(mdSlices.musicListened, musicList('listened'), '听过的音乐', musicRecordLine));
      yield;
      push(listSlice(mdSlices.mealWish, mealList('wish'), '想做的食谱', mealRecordLine));
      push(listSlice(mdSlices.mealCooked, mealList('cooked'), '做过的食谱', mealRecordLine));
      yield;
      const mine = myRecipeList();
      if (mine.length) {
        const myFields = [mine].concat(mine);
        const sig = mine.map(function (r) {
          return r.id + '\u0001' + r.title + '\u0001' + (r.cover || '') + '\u0001' + (r.tips || '') +
            '\u0001' + (r.added || '') + '\u0001' + (r.area || '') + '\u0001' + (r.category || '') +
            '\u0001' + (r.ingredients || []).map(function (x) { return x.name + ':' + x.measure; }).join(',') +
            '\u0001' + (r.steps || []).join(',') + '\u0001' + (r.photos || []).join(',');
        }).join('\u0002');
        if (!sliceHit(mdSlices.myRecipes, myFields) || mdSlices.myRecipes.sig !== sig) {
          const myLines = buildMyRecipeLines(mine);
          const parts = [];
          if (myLines.length) {
            parts.push('## 我的食谱', '');
            myLines.forEach(function (line) { parts.push(line); });
          }
          mdSlices.myRecipes.sig = sig;
          sliceStore(mdSlices.myRecipes, myFields, parts.join('\n'));
        }
        push(mdSlices.myRecipes.text);
      } else if (mdSlices.myRecipes.text) {
        sliceStore(mdSlices.myRecipes, [], '');
      }
      yield;
      const local = localMusicList();
      push(listSlice(mdSlices.localMusic, local, '本地音乐', localRecordLine));
      yield;
      if (window.BookRecord) {
        push(listSlice(mdSlices.books, state.books || [], '书架', BookRecord.bookRecordLine));
        push(listSlice(mdSlices.bookWish, bookCollectionList('wish'), '想读的书', BookRecord.bookMarkLine));
        push(listSlice(mdSlices.bookRead, bookCollectionList('read'), '读过的书', BookRecord.bookMarkLine));
        // 书源空时整章不写：删源/清空后文件里零残留。
        push(listSlice(mdSlices.bookSources, state.bookSources || [], '书源', BookRecord.bookSourceLine));
      }
      yield;
      const plans = state.plans || [];
      if (plans.length && window.PlanRecord) {
        const planFields = [plans].concat(plans);
        const sig = JSON.stringify(plans);
        if (!sliceHit(mdSlices.plans, planFields) || mdSlices.plans.sig !== sig) {
          const planLines = PlanRecord.buildPlanLines(plans);
          const parts = [];
          if (planLines.length) {
            parts.push('## 计划', '');
            planLines.forEach(function (line) { parts.push(line); });
            parts.push('');
          }
          mdSlices.plans.sig = sig;
          sliceStore(mdSlices.plans, planFields, parts.join('\n'));
        }
        push(mdSlices.plans.text);
      } else if (mdSlices.plans.text) {
        sliceStore(mdSlices.plans, [], '');
      }
      yield;
      const lang = state.lang;
      if (window.LangRecord && lang && LangRecord.hasContent(lang)) {
        const sig = JSON.stringify(lang);
        if (mdSlices.lang.sig !== sig) {
          const langLines = LangRecord.buildLangLines(lang);
          const parts = ['## 语言学习', ''];
          langLines.forEach(function (line) { parts.push(line); });
          parts.push('');
          mdSlices.lang.sig = sig;
          sliceStore(mdSlices.lang, [sig], parts.join('\n'));
        }
        push(mdSlices.lang.text);
      } else if (mdSlices.lang.text) {
        sliceStore(mdSlices.lang, [], '');
        mdSlices.lang.sig = '';
      }
      yield;
      const np = state.notepaper;
      if (window.NotepaperRecord && np && NotepaperRecord.hasContent(np)) {
        const sig = JSON.stringify(np);
        if (mdSlices.notepaper.sig !== sig) {
          const npLines = NotepaperRecord.buildNotepaperLines(np);
          const parts = ['## 花笺', ''];
          npLines.forEach(function (line) { parts.push(line); });
          parts.push('');
          mdSlices.notepaper.sig = sig;
          sliceStore(mdSlices.notepaper, [sig], parts.join('\n'));
        }
        push(mdSlices.notepaper.text);
      } else if (mdSlices.notepaper.text) {
        sliceStore(mdSlices.notepaper, [], '');
        mdSlices.notepaper.sig = '';
      }
      const fs = state.fushi;
      if (window.FushiRecord && fs && FushiRecord.hasContent(fs)) {
        const sig = JSON.stringify(fs);
        if (mdSlices.fushi.sig !== sig) {
          const fsLines = FushiRecord.buildFushiLines(fs);
          const parts = ['## Fushi', ''];
          fsLines.forEach(function (line) { parts.push(line); });
          parts.push('');
          mdSlices.fushi.sig = sig;
          sliceStore(mdSlices.fushi, [sig], parts.join('\n'));
        }
        push(mdSlices.fushi.text);
      } else if (mdSlices.fushi.text) {
        sliceStore(mdSlices.fushi, [], '');
        mdSlices.fushi.sig = '';
      }
      yield;
      const pass = state.passthrough || [];
      const passFields = [pass].concat(pass.map(function (s) { return s.heading + '\u0001' + s.lines.join('\n'); }));
      if (!sliceHit(mdSlices.passthrough, passFields)) {
        const parts = [];
        pass.forEach(function (section) {
          parts.push(section.heading);
          section.lines.forEach(function (line) { parts.push(line); });
          parts.push('');
        });
        sliceStore(mdSlices.passthrough, passFields, parts.join('\n'));
      }
      push(mdSlices.passthrough.text);
      yield;

      const years = Object.keys(state.years)
        .map(Number)
        .filter(function (year) {
          return Number.isInteger(year) && year >= 1900 && year <= 2200;
        })
        .sort(function (a, b) { return a - b; });
      // 清掉已删除年份的片缓存，长会话不积内存。
      mdSlices.years.forEach(function (_, key) {
        if (years.indexOf(key) < 0) mdSlices.years.delete(key);
      });
      for (let yi = 0; yi < years.length; yi += 1) {
        const year = years[yi];
        const node = yearNode(year);
        if (!yearHasContent(node)) continue;
        const ys = yearSlices(year);
        const yearParts = ['## 年度 · ' + year, ''];
        pushField(yearParts, '### 年度计划', node.plan);
        push(yearParts.join('\n'));
        yield;
        for (let month = 1; month <= 12; month += 1) {
          const mNode = monthNode(year, month);
          if (!monthHasContent(mNode)) continue;
          let ms = ys.months.get(month);
          if (!ms) { ms = { days: new Map() }; ys.months.set(month, ms); }
          const monthParts = ['### 月份 · ' + year + '-' + pad2(month), ''];
          pushField(monthParts, '#### 月计划', mNode.plan);
          pushField(monthParts, '#### 本月收入', mNode.income > 0 ? centsToYuan(mNode.income) : '');
          push(monthParts.join('\n'));
          const days = Object.keys(mNode.days || {})
            .map(Number)
            .filter(function (day) {
              return Number.isInteger(day) && day >= 1 && day <= daysInMonth(year, month) &&
                hasDayContent(mNode.days[String(day)]);
            })
            .sort(function (a, b) { return a - b; });
          ms.days.forEach(function (_, key) {
            if (days.indexOf(key) < 0) ms.days.delete(key);
          });
          for (let di = 0; di < days.length; di += 1) {
            const day = days[di];
            const dNode = mNode.days[String(day)];
            let ds = ms.days.get(day);
            if (!ds) { ds = sliceCache(); ms.days.set(day, ds); }
            push(buildDaySlice(year, month, day, dNode, ds));
            // 每 8 天让出一次：单天片重建通常 <1ms，8 天一批保持让出频率合理。
            if (yieldFn && (di & 7) === 7) yield;
          }
          if (yieldFn) yield;
        }
      }
    }

    const finalize = function () {
      const text = chunks.join('\n').replace(/\n+$/, '') + '\n';
      return text;
    };
    const gen = produce();
    const diagOn = !!(window.LifeDiag && LifeDiag.enabled());
    const diagT0 = diagOn ? performance.now() : 0;
    if (!yieldFn) {
      let r = gen.next();
      while (!r.done) r = gen.next();
      const text = finalize();
      if (diagOn) LifeDiag.mark('md.build', performance.now() - diagT0, { segments: 0, size: LifeDiag.sizeBucket(text.length) });
      return text;
    }
    return (async function () {
      // 按时间预算让出：连续工作 ≥8ms 才让出一次。缓存全命中时整份生成
      // 只需几毫秒，一次都不让出；大量重建时每秒让出上百次，输入始终插得进来。
      let budgetStart = performance.now();
      let segments = 0;
      let r = gen.next();
      while (!r.done) {
        if (performance.now() - budgetStart >= 8) {
          await yieldFn();
          segments += 1;
          budgetStart = performance.now();
        }
        r = gen.next();
      }
      const text = finalize();
      if (diagOn) LifeDiag.mark('md.build', performance.now() - diagT0, { segments: segments, size: LifeDiag.sizeBucket(text.length) });
      return text;
    })();
  }

  function buildMarkdown() {
    return buildMarkdownWith(null);
  }

  // 让出主线程：优先 scheduler.yield，其次 MessageChannel。
  // 不用 setTimeout(0)：嵌套超过 5 层后被浏览器钳到 ≥4ms，MB 级文件的
  // 解析/生成要让出数百次，实测（4x CPU）每次让出 ~17ms，13MB 打开被拖到 10s。
  // MessageChannel 的 macrotask 无钳制（同批实测 200 次共 18ms），渲染与输入照常插队。
  const yieldChannel = typeof MessageChannel === 'function' ? new MessageChannel() : null;
  const yieldQueue = [];
  if (yieldChannel) {
    yieldChannel.port1.onmessage = function () {
      const resolve = yieldQueue.shift();
      if (resolve) resolve();
    };
  }
  function yieldToMainRaw() {
    if (globalThis.scheduler && typeof scheduler.yield === 'function') return scheduler.yield();
    if (yieldChannel) {
      return new Promise(function (resolve) {
        yieldQueue.push(resolve);
        yieldChannel.port2.postMessage(0);
      });
    }
    return new Promise(function (resolve) { setTimeout(resolve, 0); });
  }
  // 诊断打点 #2：让出前后差值 = 主线程排队延迟（真机卡顿最直接信号）。
  // 关闭态只多一次布尔判断，不开 Promise 链。
  function yieldToMain() {
    if (!window.LifeDiag || !LifeDiag.enabled()) return yieldToMainRaw();
    const t0 = performance.now();
    return yieldToMainRaw().then(function () {
      LifeDiag.mark('yield.lag', performance.now() - t0);
    });
  }

  function buildMarkdownAsync() {
    return buildMarkdownWith(yieldToMain);
  }

  // 解析同样支持分批让出：云端拉取应用 MB 级正文时，逐行循环一口气跑完
  // 会让手机端掉帧数百毫秒。yieldFn 传入时每 2048 行让出一次主线程。
  function parseMarkdownWith(source, yieldFn) {
    const text = normalizeSetextLines(stripInvisibleNoise(String(source)), true)
      .replace(/^﻿/, '').replace(/\r\n?/g, '\n');
    const lines = text.split('\n');
    const years = {};
    const previousLibrary = state.library;
    state.library = { wish: [], watched: [] };
    const previousMusic = state.musicLibrary;
    state.musicLibrary = { wish: [], listened: [] };
    const previousMeals = state.mealLibrary;
    state.mealLibrary = { wish: [], cooked: [] };
    const previousLocalMusic = state.localMusic;
    state.localMusic = [];
    const previousBooks = state.books;
    state.books = [];
    const previousBookLibrary = state.bookLibrary;
    state.bookLibrary = { wish: [], read: [] };
    // 解析期分类注册/删除清单进临时表：导入取消 / 失败不污染本机分类。
    const previousExpenseCats = state.expenseCats;
    const previousExpenseCatsRemoved = state.expenseCatsRemoved;
    state.expenseCats = [];
    state.expenseCatsRemoved = [];
    let expenseCatsHeader = false;
    let expenseCatsRemovedHeader = false;
    const bookHashes = new Set();
    const localHashes = new Set(); // 本地音乐按 hash 判重：Set 替代逐条 some 的 O(n²)
    let color = null;
    let customColors = null;
    let font = null;
    let fontName = null;
    let translateHotkey = null;
    let hotkeys = null;
    let editorPrefs = null;
    let birthday = null;
    let birthdayType = null;
    let tmdbKey = null;
    let amap = null;
    let tian = null;
    let github = null;
    let year = null;
    let month = null;
    let day = null;
    let target = null;
    let recognized = false;
    let warnings = 0;
    let inHeader = true;
    let movieSection = null;
    let musicSection = null;
    let mealSection = null;
    let localSection = false;
    let bookSection = false;
    let bookMarkSection = null; // 'wish' | 'read'：「## 想读的书 / 读过的书」
    // 「## 书源」章节原始行：null 表示文件里没有该章节（保留本机列表）。
    let bookSourceLines = null;
    let parsedBookSources = null;
    let planLines = null; // 「## 计划」章节的原始行，章节结束后统一解析
    let myRecipeLines = null; // 「## 我的食谱」章节的原始行，章节结束后统一解析
    let parsedMyRecipes = [];
    let filmNoteLines = null; // 「## 电影笔记」章节的原始行，章节结束后统一解析
    let parsedFilmNotes = [];
    let parsedPlans = [];
    let langLines = null; // 「## 语言学习」章节的原始行
    let parsedLang = null;
    let notepaperLines = null; // 「## 花笺」章节的原始行
    let parsedNotepaper = null;
    let notepaperHotkey = null;
    let fushiLines = null; // 「## Fushi」章节的原始行
    let parsedFushi = null;
    // 未识别章节原样保留：旧版逻辑丢弃「## 计划」正是数据丢失的根因，
    // 任何本版不认识的二级章节（未来功能 / 其他设备新版数据）都必须原样读回写回。
    const passthrough = [];
    let otherLines = null;
    let otherHeading = '';

    function endOther() {
      if (otherLines) {
        // 末尾空行剥掉：导出时统一补一个空行，否则每轮「导出→导入」都会多一行。
        let end = otherLines.length;
        while (end > 0 && !otherLines[end - 1].trim()) end -= 1;
        passthrough.push({ heading: otherHeading, lines: otherLines.slice(0, end) });
        otherLines = null;
        otherHeading = '';
      }
    }

    function ensureYear(y) {
      const key = String(y);
      if (!years[key] || typeof years[key] !== 'object') {
        years[key] = { plan: '', months: {} };
      }
      const node = years[key];
      if (!node.months || typeof node.months !== 'object') node.months = {};
      if (typeof node.plan !== 'string') node.plan = '';
      return node;
    }

    function ensureMonth(y, m) {
      const node = ensureYear(y);
      const key = String(m);
      if (!node.months[key] || typeof node.months[key] !== 'object') {
        node.months[key] = { plan: '', income: 0, days: {} };
      }
      const mNode = node.months[key];
      if (!mNode.days || typeof mNode.days !== 'object') mNode.days = {};
      if (typeof mNode.plan !== 'string') mNode.plan = '';
      if (typeof mNode.income !== 'number' || !Number.isFinite(mNode.income)) mNode.income = 0;
      mNode.income = Math.max(0, Math.round(mNode.income));
      return mNode;
    }

    function ensureDay(y, m, d) {
      const mNode = ensureMonth(y, m);
      const key = String(d);
      if (!mNode.days[key] || typeof mNode.days[key] !== 'object') {
        mNode.days[key] = { mood: '', weather: '', journal: '', highlights: '', next: '', expenses: [] };
      }
      const dNode = mNode.days[key];
      if (typeof dNode.work === 'string') {
        if (!dNode.journal) dNode.journal = dNode.work;
        delete dNode.work;
      }
      if (typeof dNode.mood !== 'string') dNode.mood = '';
      if (typeof dNode.weather !== 'string') dNode.weather = '';
      if (typeof dNode.journal !== 'string') dNode.journal = '';
      if (typeof dNode.highlights !== 'string') dNode.highlights = '';
      if (typeof dNode.next !== 'string') dNode.next = '';
      if (!Array.isArray(dNode.expenses)) dNode.expenses = [];
      dNode.expenses = normalizeExpenseList(dNode.expenses);
      // 旧版「今日电影」字段改由解析器迁移进「看过的电影」。
      delete dNode.movies;
      return dNode;
    }

    function flush() {
      if (!target) return;
      const value = trimBlankLines(target.lines).map(unescapeMdLine).join('\n');
      const apply = target.apply;
      target = null;
      if (value.trim()) apply(value);
    }

    // 代码围栏内的「##### …」是正文不是结构：跟踪 ``` / ~~~ 开合，
    // 围栏期间所有行都归入当前字段（自产文件已转义 # 行，这里主要保护手写/外部 MD）。
    let fence = '';
    const processLine = function (line) {
      let match;

      // 廉价门槛：只有反引号/波浪线/缩进行或围栏已打开时才跑正则，正文行零开销。
      const first = line.charCodeAt(0);
      if (fence || first === 96 || first === 126 || first === 32) {
        const fenceMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line);
        if (fenceMatch) {
          const mark = fenceMatch[1].charAt(0);
          if (!fence) fence = mark;
          else if (mark === fence) fence = '';
          if (filmNoteLines) filmNoteLines.push(line);
          else if (myRecipeLines) myRecipeLines.push(line);
          else if (planLines) planLines.push(line);
          else if (langLines) langLines.push(line);
          else if (notepaperLines) notepaperLines.push(line);
          else if (fushiLines) fushiLines.push(line);
          else if (otherLines) otherLines.push(line);
          else if (target) target.lines.push(line);
          return;
        }
        if (fence) {
          if (filmNoteLines) filmNoteLines.push(line);
          else if (myRecipeLines) myRecipeLines.push(line);
          else if (planLines) planLines.push(line);
          else if (otherLines) otherLines.push(line);
          else if (langLines) langLines.push(line);
          else if (notepaperLines) notepaperLines.push(line);
          else if (fushiLines) fushiLines.push(line);
          else if (target) target.lines.push(line);
          return;
        }
      }

      // 快速通道：正文行远多于结构行。除电影清单的「-」条目外，所有结构行都以
      // 「#」开头，因此非 # 行可以直接归入当前字段，不必逐行跑十来条正则。
      // 几 MB 的大文件导入主要省在这里。
      if (line.charCodeAt(0) !== 35) {
        if (inHeader) {
          // 头部只有「-」列表行有语义（格式版本 / 主题色 / TMDB Key / 高德 Key / 天行 Key）。
          if (line.charCodeAt(0) !== 45) return;
        } else {
          if (filmNoteLines) {
            filmNoteLines.push(line);
            return;
          }
          if (myRecipeLines) {
            myRecipeLines.push(line);
            return;
          }
          if (planLines) {
            planLines.push(line);
            return;
          }
          if (langLines) {
            langLines.push(line);
            return;
          }
          if (notepaperLines) {
            notepaperLines.push(line);
            return;
          }
          if (fushiLines) {
            fushiLines.push(line);
            return;
          }
          if (otherLines) {
            otherLines.push(line);
            return;
          }
          if (movieSection && /^\s*-/.test(line)) {
            const item = parseMovieLine(line, '');
            // 直接收集，finish 里统一索引化去重（看过优先）：
            // 逐行 addToCollection 每条都全清单扫描，几千条清单就是 O(n²)，
            // 是 MB 级文件导入 / 云端拉取时最长的主线程阻塞。
            if (item) state.library[movieSection].push(item);
            return;
          }
          if (musicSection && /^\s*-/.test(line)) {
            const item = parseMusicLine(line, '');
            if (item) state.musicLibrary[musicSection].push(item);
            return;
          }
          if (mealSection && /^\s*-/.test(line)) {
            const item = parseMealLine(line, '');
            if (item) state.mealLibrary[mealSection].push(item);
            return;
          }
          if (localSection && /^\s*-/.test(line)) {
            const item = parseLocalLine(line, '');
            if (item && !localHashes.has(item.hash)) {
              localHashes.add(item.hash);
              state.localMusic.push(item);
            }
            return;
          }
          if (bookSection && /^\s*-/.test(line) && window.BookRecord) {
            const item = BookRecord.parseBookLine(line, '');
            if (item && !bookHashes.has(item.hash)) {
              bookHashes.add(item.hash);
              state.books.push(item);
            }
            return;
          }
          if (bookMarkSection && /^\s*-/.test(line) && window.BookRecord) {
            const item = BookRecord.parseBookMarkLine(line, '');
            if (item) state.bookLibrary[bookMarkSection].push(item);
            return;
          }
          if (bookSourceLines) {
            bookSourceLines.push(line);
            return;
          }
          if (target) target.lines.push(line);
          return;
        }
      }

      // 任意结构标题都结束本地音乐章节（章节自己的标题在下方重新置位）。
      if (localSection && /^#{1,6}\s/.test(line)) localSection = false;
      if (bookSection && /^#{1,6}\s/.test(line)) bookSection = false;
      if (bookMarkSection && /^#{1,6}\s/.test(line)) bookMarkSection = null;
      // 「## 书源」章节结束：任意结构标题终止收集（章节自己的标题在下方重新置位）。
      if (bookSourceLines) {
        if (/^#{1,6}\s/.test(line)) {
          if (window.BookRecord) parsedBookSources = BookRecord.parseSourceLines(bookSourceLines.join('\n'));
          bookSourceLines = null;
        } else {
          bookSourceLines.push(line);
          return;
        }
      }

      // 「## 计划」章节结束：任意其他二级/三级结构标题都终止收集。
      if (planLines) {
        if (/^#{2,3}\s/.test(line)) {
          const collected = planLines;
          planLines = null;
          if (window.PlanRecord) parsedPlans = PlanRecord.parsePlans(collected);
        } else {
          planLines.push(line);
          return;
        }
      }
      // 「## 语言学习」章节结束：### ielts/n2v/n2k/n2g 书目块属于章节内部。
      if (langLines) {
        if (/^##\s/.test(line) || /^###\s*(?:年度计划|月份\s*[·・])/.test(line) ||
            /^####\s*(?:日期\s*[·・]|月计划|本月收入)/.test(line) ||
            (/^###\s/.test(line) && !/^###\s*(?:ielts|n2v|n2k|n2g)\s*$/.test(line))) {
          if (window.LangRecord) parsedLang = LangRecord.parseLang(langLines);
          langLines = null;
        } else {
          langLines.push(line);
          return;
        }
      }
      // 「## 花笺」章节结束：### 便签块属于章节内部，其他结构标题终止收集。
      if (notepaperLines) {
        if (/^##\s/.test(line) || /^###\s*(?:年度计划|月份\s*[·・])/.test(line) ||
            /^####\s*(?:日期\s*[·・]|月计划|本月收入)/.test(line)) {
          if (window.NotepaperRecord) parsedNotepaper = NotepaperRecord.parseNotepaper(notepaperLines);
          notepaperLines = null;
        } else {
          notepaperLines.push(line);
          return;
        }
      }
      // 「## Fushi」章节结束：### 词典/视频/有声/卡片/划线属于章节内部，其他结构标题终止收集。
      if (fushiLines) {
        if (/^##\s/.test(line) || /^###\s*(?:年度计划|月份\s*[·・])/.test(line) ||
            /^####\s*(?:日期\s*[·・]|月计划|本月收入)/.test(line) ||
            (/^###\s/.test(line) && !/^###\s*(?:词典|视频|有声|卡片|划线)\s*$/.test(line))) {
          if (window.FushiRecord) parsedFushi = FushiRecord.parseFushi(fushiLines);
          fushiLines = null;
        } else {
          fushiLines.push(line);
          return;
        }
      }
      // 「## 我的食谱」章节结束：任意其他二级标题终止收集；### 菜名块属于章节内部。
      if (myRecipeLines) {
        if (/^##\s/.test(line) || /^###\s*(?:年度计划|月份\s*[·・])/.test(line) ||
            /^####\s*(?:日期\s*[·・]|月计划|本月收入)/.test(line)) {
          parsedMyRecipes = parseMyRecipes(myRecipeLines);
          myRecipeLines = null;
        } else {
          myRecipeLines.push(line);
          return;
        }
      }
      // 「## 电影笔记」章节结束：任意其他二级标题终止收集；### 片名块属于章节内部。
      if (filmNoteLines) {
        if (/^##\s/.test(line) || /^###\s*(?:年度计划|月份\s*[·・])/.test(line) ||
            /^####\s*(?:日期\s*[·・]|月计划|本月收入)/.test(line)) {
          parsedFilmNotes = parseFilmNotes(filmNoteLines);
          filmNoteLines = null;
        } else {
          filmNoteLines.push(line);
          return;
        }
      }
      // 未识别章节同样在下一个结构标题处结束；三级标题属于章节内部，原样保留。
      if (otherLines) {
        if (/^##\s/.test(line) || /^###\s*(?:年度计划|月份\s*[·・])/.test(line) ||
            /^####\s*(?:日期\s*[·・]|月计划|本月收入)/.test(line)) {
          endOther();
        } else {
          otherLines.push(line);
          return;
        }
      }

      if (inHeader) {
        if (/^##/.test(line)) {
          inHeader = false;
        } else {
          if (/^#\s*人生日历\s*$/.test(line) || /^-\s*格式版本：/.test(line)) {
            recognized = true;
          }
          match = /^-\s*主题色：\s*(#[0-9a-fA-F]{6})\s*$/.exec(line);
          if (match) color = match[1].toLowerCase();
          match = /^-\s*自定义颜色：\s*(#[0-9a-fA-F]{6}(?:\s*,\s*#[0-9a-fA-F]{6})*)\s*$/.exec(line);
          if (match) {
            customColors = [];
            match[1].split(',').forEach(function (part) {
              const hex = part.trim().toLowerCase();
              if (!isPresetColor(hex) && customColors.indexOf(hex) === -1) customColors.push(hex);
            });
          }
          match = /^-\s*界面字体：\s*([A-Za-z]{1,20})\s*$/.exec(line);
          if (match && (fontPreset(match[1]).id === match[1] || FONT_ALIASES[match[1]] ||
              CUSTOM_FONT_ID_RE.test(match[1]))) font = match[1];
          match = /^-\s*界面字体名：\s*(.{1,60}?)\s*$/.exec(line);
          if (match) fontName = match[1];
          match = /^-\s*翻译快捷键：\s*([A-Za-z0-9+]{2,40})\s*$/.exec(line);
          if (match && window.LifeTranslate && LifeTranslate.normalizeHotkey(match[1])) translateHotkey = match[1];
          match = /^-\s*花笺快捷键：\s*([A-Za-z0-9+]{2,40})\s*$/.exec(line);
          if (match && window.LifeNotepaper && LifeNotepaper.normalizeHotkey(match[1])) notepaperHotkey = match[1];
          match = /^-\s*快捷键：\s*([A-Za-z0-9+=,]{3,600})\s*$/.exec(line);
          if (match) hotkeys = parseHotkeysLine(match[1]);
          match = /^-\s*编辑偏好：\s*([a-z0-9=#,]{3,120})\s*$/.exec(line);
          if (match) editorPrefs = parseEditorPrefsLine(match[1]);
          match = /^-\s*记账分类：\s*(.+?)\s*$/.exec(line);
          if (match) {
            // 自定义分类随文件走：先于支出行注册进临时表；旧「记账快捷键」行不再识别。
            expenseCatsHeader = true;
            match[1].split(',').forEach(function (part) { registerExpenseCat(part.trim()); });
          }
          match = /^-\s*记账分类删除：\s*(.+?)\s*$/.exec(line);
          if (match) {
            // 删除清单随文件走：先于支出行生效，被删分类不再从尾段复活。
            expenseCatsRemovedHeader = true;
            match[1].split(',').forEach(function (part) {
              const name = part.trim();
              if (validExpenseCatName(name) && state.expenseCatsRemoved.indexOf(name) < 0) {
                state.expenseCatsRemoved.push(name);
              }
            });
          }
          // 手改文件同时出现在两行时以删除为准：自定义列表与删除清单保持不相交。
          if (expenseCatsRemovedHeader && state.expenseCats.length) {
            state.expenseCats = state.expenseCats.filter(function (cat) {
              return state.expenseCatsRemoved.indexOf(cat) < 0;
            });
          }
          match = /^-\s*生日：\s*(\d{4})-(\d{1,2})-(\d{1,2})\s*$/.exec(line);
          if (match) {
            birthday = { y: Number(match[1]), m: Number(match[2]), d: Number(match[3]) };
          }
          match = /^-\s*生日历法：\s*(阳历|阴历)\s*$/.exec(line);
          if (match) birthdayType = match[1] === '阴历' ? 'lunar' : 'solar';
          match = /^-\s*TMDB\s*Key：\s*([A-Za-z0-9._-]{8,100})\s*$/i.exec(line);
          if (match) tmdbKey = match[1];
          if (!amap) amap = { key: '', on: false };
          match = /^-\s*高德\s*Key：\s*([A-Fa-f0-9]{16,64})\s*$/.exec(line);
          if (match) amap.key = match[1];
          match = /^-\s*高德地理编码：\s*(开启|关闭)\s*$/.exec(line);
          if (match) amap.on = match[1] === '开启';
          if (!tian) tian = { key: '', on: false };
          match = /^-\s*天行\s*Key：\s*([A-Fa-f0-9]{16,64})\s*$/.exec(line);
          if (match) tian.key = match[1];
          match = /^-\s*中餐源：\s*(开启|关闭)\s*$/.exec(line);
          if (match) tian.on = match[1] === '开启';
          if (!github) github = { full: '', branch: '', path: '', token: '' };
          match = /^-\s*GitHub\s*仓库：\s*(\S+)\s*$/.exec(line);
          if (match) github.full = match[1];
          match = /^-\s*GitHub\s*分支：\s*([A-Za-z0-9._/-]{1,100})\s*$/.exec(line);
          if (match) github.branch = match[1];
          match = /^-\s*GitHub\s*路径：\s*(.+?)\s*$/.exec(line);
          if (match) github.path = match[1];
          match = /^-\s*GitHub\s*Token：\s*([A-Za-z0-9_.-]{10,200})\s*$/i.exec(line);
          if (match) github.token = match[1];
          return;
        }
      }

      if (/^##\s*计划\s*$/.test(line)) {
        flush();
        endOther();
        recognized = true;
        year = null;
        month = null;
        day = null;
        movieSection = null;
        musicSection = null;
        mealSection = null;
        planLines = [];
        return;
      }

      if (/^##\s*语言学习\s*$/.test(line)) {
        flush();
        endOther();
        recognized = true;
        year = null;
        month = null;
        day = null;
        movieSection = null;
        musicSection = null;
        mealSection = null;
        langLines = [];
        return;
      }

      if (/^##\s*花笺\s*$/.test(line)) {
        flush();
        endOther();
        recognized = true;
        year = null;
        month = null;
        day = null;
        movieSection = null;
        musicSection = null;
        mealSection = null;
        notepaperLines = [];
        return;
      }

      if (/^##\s*Fushi\s*$/.test(line)) {
        flush();
        endOther();
        recognized = true;
        year = null;
        month = null;
        day = null;
        movieSection = null;
        musicSection = null;
        mealSection = null;
        fushiLines = [];
        return;
      }

      // 其他未识别的二级标题：进入原样保留模式（含子标题与正文）。
      if (/^##\s/.test(line) && !/^##\s*(想看的电影|看过的电影|电影笔记|想听的音乐|听过的音乐|想做的食谱|做过的食谱|我的食谱|本地音乐|书架|想读的书|读过的书|书源|语言学习|花笺|Fushi|年度\s*[·・])/.test(line)) {
        flush();
        endOther();
        recognized = true;
        year = null;
        month = null;
        day = null;
        movieSection = null;
        musicSection = null;
        mealSection = null;
        otherHeading = line;
        otherLines = [];
        return;
      }

      match = /^##\s*(想看的电影|看过的电影)\s*$/.exec(line);
      if (match) {
        flush();
        endOther();
        recognized = true;
        year = null;
        month = null;
        day = null;
        movieSection = match[1] === '想看的电影' ? 'wish' : 'watched';
        musicSection = null;
        mealSection = null;
        return;
      }

      match = /^##\s*(想听的音乐|听过的音乐)\s*$/.exec(line);
      if (match) {
        flush();
        endOther();
        recognized = true;
        year = null;
        month = null;
        day = null;
        movieSection = null;
        musicSection = match[1] === '想听的音乐' ? 'wish' : 'listened';
        mealSection = null;
        return;
      }

      match = /^##\s*(想做的食谱|做过的食谱)\s*$/.exec(line);
      if (match) {
        flush();
        endOther();
        recognized = true;
        year = null;
        month = null;
        day = null;
        movieSection = null;
        musicSection = null;
        mealSection = match[1] === '想做的食谱' ? 'wish' : 'cooked';
        return;
      }

      if (/^##\s*我的食谱\s*$/.test(line)) {
        flush();
        endOther();
        recognized = true;
        year = null;
        month = null;
        day = null;
        movieSection = null;
        musicSection = null;
        mealSection = null;
        myRecipeLines = [];
        return;
      }

      if (/^##\s*电影笔记\s*$/.test(line)) {
        flush();
        endOther();
        recognized = true;
        year = null;
        month = null;
        day = null;
        movieSection = null;
        musicSection = null;
        mealSection = null;
        filmNoteLines = [];
        return;
      }

      if (/^##\s*本地音乐\s*$/.test(line)) {
        flush();
        endOther();
        recognized = true;
        year = null;
        month = null;
        day = null;
        movieSection = null;
        musicSection = null;
        mealSection = null;
        localSection = true;
        return;
      }

      if (/^##\s*书架\s*$/.test(line)) {
        flush();
        endOther();
        recognized = true;
        year = null;
        month = null;
        day = null;
        movieSection = null;
        musicSection = null;
        mealSection = null;
        bookSection = true;
        return;
      }

      match = /^##\s*(想读的书|读过的书)\s*$/.exec(line);
      if (match) {
        flush();
        endOther();
        recognized = true;
        year = null;
        month = null;
        day = null;
        movieSection = null;
        musicSection = null;
        mealSection = null;
        bookMarkSection = match[1] === '想读的书' ? 'wish' : 'read';
        return;
      }

      if (/^##\s*书源\s*$/.test(line)) {
        flush();
        endOther();
        recognized = true;
        year = null;
        month = null;
        day = null;
        movieSection = null;
        musicSection = null;
        mealSection = null;
        bookSourceLines = [];
        return;
      }

      match = /^##\s*年度\s*[·・]\s*(\d{4})\s*$/.exec(line);
      if (match) {
        flush();
        recognized = true;
        movieSection = null;
        musicSection = null;
        mealSection = null;
        const y = Number(match[1]);
        // 解析不按当前生日范围过滤：改生日后旧记录必须原样读回。
        if (y < 1900 || y > 2200) {
          warnings += 1;
          year = null;
          month = null;
          day = null;
          return;
        }
        year = y;
        month = null;
        day = null;
        ensureYear(y);
        return;
      }

      match = /^###\s*月份\s*[·・]\s*(\d{4})-(\d{1,2})\s*$/.exec(line);
      if (match) {
        flush();
        const y = Number(match[1]);
        const m = Number(match[2]);
        if (y < 1900 || y > 2200 || m < 1 || m > 12) {
          warnings += 1;
          month = null;
          day = null;
          return;
        }
        year = y;
        month = m;
        day = null;
        ensureMonth(y, m);
        return;
      }

      match = /^####\s*日期\s*[·・]\s*(\d{4})-(\d{1,2})-(\d{1,2})(?:\s*[·・].*)?\s*$/.exec(line);
      if (match) {
        flush();
        const y = Number(match[1]);
        const m = Number(match[2]);
        const d = Number(match[3]);
        if (y < 1900 || y > 2200 || m < 1 || m > 12 ||
            d < 1 || d > daysInMonth(y, m)) {
          warnings += 1;
          day = null;
          return;
        }
        year = y;
        month = m;
        day = d;
        ensureDay(y, m, d);
        return;
      }

      if (/^###\s*年度计划\s*$/.test(line)) {
        if (year === null) {
          if (target) target.lines.push(line);
          return;
        }
        flush();
        const node = ensureYear(year);
        target = { lines: [], apply: function (value) { node.plan = value; } };
        return;
      }

      if (/^####\s*月计划\s*$/.test(line)) {
        if (year === null || month === null) {
          if (target) target.lines.push(line);
          return;
        }
        flush();
        const node = ensureMonth(year, month);
        target = { lines: [], apply: function (value) { node.plan = value; } };
        return;
      }

      if (/^####\s*本月收入\s*$/.test(line)) {
        if (year === null || month === null) {
          if (target) target.lines.push(line);
          return;
        }
        flush();
        const node = ensureMonth(year, month);
        target = {
          lines: [],
          apply: function (value) {
            node.income = Math.max(0, amountToCents(value));
          }
        };
        return;
      }

      match = /^#####\s*(今日心情|心情|今日天气|天气|今日记录|今日工作记录|值得记住的小事|三件小事|今日小事|今日支出|今日电影|今日片单|观影记录|明日计划|明日工作计划)\s*$/.exec(line);
      if (match) {
        if (year === null || month === null || day === null) {
          if (target) target.lines.push(line);
          return;
        }
        flush();
        {
          const node = ensureDay(year, month, day);
          const label = match[1];
          if (label === '今日心情' || label === '心情') {
            target = {
              lines: [],
              apply: function (value) {
                const first = trimBlankLines(String(value).split('\n'))
                  .map(unescapeMdLine)[0];
                const text = (first || '').trim();
                node.mood = MOODS.indexOf(text) >= 0 ? text : '';
              }
            };
          } else if (label === '今日天气' || label === '天气') {
            target = {
              lines: [],
              apply: function (value) {
                const first = trimBlankLines(String(value).split('\n'))
                  .map(unescapeMdLine)[0];
                const text = (first || '').trim();
                node.weather = WEATHERS.some(function (item) {
                  return item.label === text;
                }) ? text : '';
              }
            };
          } else if (label === '今日支出') {
            target = {
              lines: [],
              apply: function (value) { node.expenses = parseExpenseLines(value); }
            };
          } else if (label === '今日电影' || label === '今日片单' || label === '观影记录') {
            const date = year + '-' + pad2(month) + '-' + pad2(day);
            target = {
              lines: [],
              apply: function (value) { migrateDayMovies(parseMovieLines(value), date); }
            };
          } else {
            let field = 'next';
            if (label === '今日记录' || label === '今日工作记录') field = 'journal';
            else if (label === '值得记住的小事' || label === '三件小事' || label === '今日小事') {
              field = 'highlights';
            }
            target = { lines: [], apply: function (value) { node[field] = value; } };
          }
        }
        return;
      }

      if (movieSection) {
        if (/^\s*-/.test(line)) {
          const item = parseMovieLine(line, '');
          if (item) state.library[movieSection].push(item);
        }
        return;
      }

      if (musicSection) {
        if (/^\s*-/.test(line)) {
          const item = parseMusicLine(line, '');
          if (item) state.musicLibrary[musicSection].push(item);
        }
        return;
      }

      if (mealSection) {
        if (/^\s*-/.test(line)) {
          const item = parseMealLine(line, '');
          if (item) state.mealLibrary[mealSection].push(item);
        }
        return;
      }

      // 未识别的标题行不结束当前字段：旧文件或手写文件里正文的 # 标题
      // 若被当作结构丢弃，会导致整段记录在导入时静默丢失。
      if (target) target.lines.push(line);
    };

    const finish = function () {
      flush();
      endOther();
      if (planLines && window.PlanRecord) {
        parsedPlans = PlanRecord.parsePlans(planLines);
        planLines = null;
      }
      if (langLines && window.LangRecord) {
        parsedLang = LangRecord.parseLang(langLines);
        langLines = null;
      }
      if (notepaperLines && window.NotepaperRecord) {
        parsedNotepaper = NotepaperRecord.parseNotepaper(notepaperLines);
        notepaperLines = null;
      }
      if (fushiLines && window.FushiRecord) {
        parsedFushi = FushiRecord.parseFushi(fushiLines);
        fushiLines = null;
      }
      if (myRecipeLines) {
        parsedMyRecipes = parseMyRecipes(myRecipeLines);
        myRecipeLines = null;
      }
      if (filmNoteLines) {
        parsedFilmNotes = parseFilmNotes(filmNoteLines);
        filmNoteLines = null;
      }

      // 导入后立刻合并两个片源的同一部片：旧文件里可能已经存了中英文两份，
      // 合并结果会随下次保存写回 MD。
      dedupeLibrary();
      const library = state.library;
      state.library = previousLibrary;
      dedupeMusic();
      const musicLibrary = state.musicLibrary;
      state.musicLibrary = previousMusic;
      dedupeMeals();
      const mealLibrary = state.mealLibrary;
      state.mealLibrary = previousMeals;
      const localMusic = state.localMusic;
      state.localMusic = previousLocalMusic;
      const books = window.BookRecord ? BookRecord.uniqueBooks(state.books) : state.books;
      state.books = previousBooks;
      const bookLibrary = state.bookLibrary;
      state.bookLibrary = previousBookLibrary;
      // 头部行 + 正文旧分类的注册结果都保留；都没有则沿用本机列表。
      const parsedExpenseCats = (expenseCatsHeader || state.expenseCats.length)
        ? state.expenseCats.slice() : null;
      const parsedExpenseCatsRemoved = (expenseCatsRemovedHeader || state.expenseCatsRemoved.length)
        ? state.expenseCatsRemoved.slice() : null;
      state.expenseCats = previousExpenseCats;
      state.expenseCatsRemoved = previousExpenseCatsRemoved;
      if (bookSourceLines) {
        if (window.BookRecord) parsedBookSources = BookRecord.parseSourceLines(bookSourceLines.join('\n'));
        bookSourceLines = null;
      }

      if (!recognized) {
        throw new Error('未识别到日历数据：请选择由本站导出的 MD 文件。');
      }

      return {
        years: years,
        color: color,
        customColors: customColors,
        font: font,
        fontName: fontName,
        translateHotkey: translateHotkey,
        hotkeys: hotkeys,
        editorPrefs: editorPrefs,
        expenseCats: parsedExpenseCats,
        expenseCatsRemoved: parsedExpenseCatsRemoved,
        birthday: birthday,
        birthdayType: birthdayType,
        tmdbKey: tmdbKey,
        amap: amap && amap.key ? amap : null,
        tian: tian && tian.key ? tian : null,
        github: github && github.token && github.full ? github : null,
        warnings: warnings,
        library: library,
        musicLibrary: musicLibrary,
        mealLibrary: mealLibrary,
        myRecipes: parsedMyRecipes,
        filmNotes: parsedFilmNotes,
        localMusic: localMusic,
        books: books,
        bookLibrary: bookLibrary,
        bookSources: parsedBookSources,
        plans: parsedPlans,
        lang: parsedLang,
        notepaper: parsedNotepaper,
        notepaperHotkey: notepaperHotkey,
        fushi: parsedFushi,
        passthrough: passthrough
      };
    };

    const diagOn = !!(window.LifeDiag && LifeDiag.enabled());
    const diagT0 = diagOn ? performance.now() : 0;
    const diagSize = diagOn ? LifeDiag.sizeBucket(source.length) : '';
    if (!yieldFn) {
      lines.forEach(processLine);
      const parsed = finish();
      if (diagOn) LifeDiag.mark('md.parse', performance.now() - diagT0, { segments: 0, size: diagSize });
      return parsed;
    }
    return (async function () {
      const BATCH = 2048;
      let budgetStart = performance.now();
      let segments = 0;
      for (let i = 0; i < lines.length; i += BATCH) {
        const end = Math.min(i + BATCH, lines.length);
        for (let j = i; j < end; j += 1) processLine(lines[j]);
        if (end < lines.length && performance.now() - budgetStart >= 8) {
          await yieldFn();
          segments += 1;
          budgetStart = performance.now();
        }
      }
      const parsed = finish();
      if (diagOn) LifeDiag.mark('md.parse', performance.now() - diagT0, { segments: segments, size: diagSize });
      return parsed;
    })();
  }

  function parseMarkdown(source) {
    return parseMarkdownWith(source, null);
  }

  function parseMarkdownAsync(source) {
    return parseMarkdownWith(source, yieldToMain);
  }

  function importTextFile(file) {
    if (!file) return;
    if (file.size > MD_MAX_BYTES) {
      setNotice('文件超过 20 MB，无法导入', true);
      return;
    }
    if (dirty && !window.confirm('导入会替换当前未同步的内容，继续吗？')) return;

    file.text().then(async function (text) {
      const parsed = await parseMarkdownAsync(text);
      applyParsedContent(parsed);
      fileLoadedDigest = LifeGithubSync.digest(await buildMarkdownAsync());
      fileHandle = null;
      pendingHandle = null;
      updateReconnectButton();
      clearStoredHandle();
      fileName = file.name;
      dirty = true;
      editRevision += 1;
      noticeText = '';
      noticeIsError = false;
      currentKey = '';
      render();
      // 导入后立刻按唯一片数刷新入口计数；缺 TMDB id 的 IMDb 条目在后台桥接，
      // 补完会自动合并并再次刷新，不必等用户打开找电影。
      refreshMovieEntry();
      refreshMusicEntry();
      refreshRecipeEntry();
      refreshBookEntry();
      bridgeLibraryIds(4);
      const stats = countData();
      const inlineInfo = await inlineImageStatsAsync();
      setNotice('已导入 ' + file.name + ' · 未连接文件' +
        (supportsFsa ? '，点「选择保存位置」选中该文件即可自动同步' : '，修改需导出') +
        (parsed.warnings ? '，跳过 ' + parsed.warnings + ' 处异常日期' : '') +
        (inlineInfo.count ? ' · 含 ' + inlineInfo.count + ' 张内嵌大图，可在设置里一键外置瘦身' : ''), false);
      if (CLOUD.cfg) scheduleCloudPush();
    }).catch(function (err) {
      setNotice(err && err.message ? err.message : '导入失败，请确认文件格式', true);
    });
  }

  // 拖拽导入：所有浏览器都能用，也是「打开 MD」没响应时的可靠退路。
  function setupDropImport() {
    const hint = document.createElement('div');
    hint.className = 'drop-hint';
    hint.textContent = '松开鼠标，导入 Markdown 文件';
    hint.hidden = true;
    document.body.appendChild(hint);

    function hasFiles(event) {
      const types = event.dataTransfer && event.dataTransfer.types;
      if (!types) return false;
      return Array.prototype.indexOf.call(types, 'Files') !== -1;
    }

    let depth = 0;
    document.addEventListener('dragenter', function (event) {
      if (!hasFiles(event)) return;
      event.preventDefault();
      depth += 1;
      hint.hidden = false;
    });
    document.addEventListener('dragover', function (event) {
      if (!hasFiles(event)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'copy';
    });
    document.addEventListener('dragleave', function (event) {
      if (!hasFiles(event)) return;
      depth = Math.max(0, depth - 1);
      if (depth === 0) hint.hidden = true;
    });
    document.addEventListener('drop', function (event) {
      if (!hasFiles(event)) return;
      event.preventDefault();
      depth = 0;
      hint.hidden = true;
      const file = event.dataTransfer.files && event.dataTransfer.files[0];
      if (!file) return;
      // 书籍专属扩展名走书架管线，绝不能当 Markdown 解析覆盖日历；
      // .md/.txt 语义两可，维持既有日历导入行为。
      const ext = window.BookLocal ? BookLocal.extOf(file.name) : '';
      if (['epub', 'pdf', 'mobi', 'azw3', 'fb2', 'cbz'].indexOf(ext) >= 0 &&
          window.BookLocal && window.BookRecord) {
        const files = Array.from(event.dataTransfer.files || []);
        openBookModal('');
        if (bookShelfImport) bookShelfImport(files);
        else setNotice('请先关闭当前弹层，再把书籍拖进书架', true);
        return;
      }
      importTextFile(file);
    });
  }

  // 导出自包含副本：把附件引用还原成内嵌 data URI，单文件即可分享 / 迁移。
  async function inlineAssetsForExport(text) {
    const refs = collectAssetRefs(text);
    if (!refs.length) return { text: text, missing: 0 };
    const replacements = new Map();
    let missing = 0;
    for (let i = 0; i < refs.length; i += 1) {
      const ref = refs[i];
      let data = await readLocalAssetBytes(ref);
      if (!data) data = await fetchCloudAssetBytes(ref);
      if (!data) {
        const resolved = await resolveLocalImage(ref);
        if (resolved) {
          // resolveLocalImage 已给出 data URI，直接复用，不再解码重编码。
          replacements.set(ref, resolved);
          continue;
        }
      }
      if (data) replacements.set(ref, await bytesToDataUrlFast(data.bytes, data.mime || mimeForAssetRef(ref)));
      else missing += 1;
    }
    let out = String(text);
    replacements.forEach(function (dataUrl, ref) {
      out = out.split(ref).join(dataUrl);
    });
    return { text: out, missing: missing };
  }

  async function exportMarkdown() {
    if (flushVditorEditors()) {
      dirty = true;
      editRevision += 1;
    }
    const isCopy = !!fileHandle;
    const name = isCopy
      ? '人生日历-副本-' + dayStamp() + '.md'
      : (fileName || '人生日历-' + dayStamp() + '.md');
    let content;
    let missing = 0;
    try {
      const inlined = await inlineAssetsForExport(await buildMarkdownAsync());
      content = inlined.text;
      missing = inlined.missing;
    } catch (err) {
      setNotice('导出失败，请重试', true);
      return;
    }
    const missingNote = missing ? ' · ' + missing + ' 张图片字节缺失，保留引用' : '';
    // 安卓 WebView 不支持 <a download>：导出副本走原生 SAF，让用户选导出位置。
    if (bridgeReady() && LifeBridgeClient.platform() === 'android') {
      LifeBridgeClient.exportCopy(name, content).then(function (res) {
        if (res && res.canceled) { setNotice('已取消导出', false); return; }
        if (!res || !res.ok) {
          setNotice('导出失败：' + ((res && res.error) || '未知错误'), true);
          return;
        }
        const stats = countData();
        setNotice('已导出 ' + (res.name || name) + ' · ' +
          stats.years + ' 年 · ' + stats.days + ' 天记录' + missingNote, false);
      }).catch(function (err) {
        setNotice('导出失败：' + describeFileError(err), true);
      });
      return;
    }
    try {
      const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = name;
      link.style.display = 'none';
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 2000);

      // 导出名（带日期）绝不回写 fileName：媒体库目录 <MD名>.ebooks/.music 跟随
      // fileName，回写会让已入库文件全部 404（未连接状态导出一次即触发的缺陷）。
      const stats = countData();
      setNotice((isCopy ? '已下载副本 ' : '已导出 ') + name + ' · ' +
        stats.years + ' 年 · ' + stats.days + ' 天记录' + missingNote, false);
    } catch (err) {
      setNotice('导出失败，请重试', true);
    }
  }

  /* ---- 存量内嵌图迁移：一键把 MD 里的大内嵌图外置成附件引用，文件立刻瘦身 ---- */
  const INLINE_SCAN_RE = /data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi;

  function collectInlineImages(text) {
    const out = [];
    const re = new RegExp(INLINE_SCAN_RE.source, 'gi');
    let match;
    while ((match = re.exec(String(text || '')))) {
      if (match[0].length > INLINE_MIGRATE_MIN && out.indexOf(match[0]) < 0) out.push(match[0]);
    }
    return out;
  }

  async function inlineImageStatsAsync() {
    const uris = collectInlineImages(await buildMarkdownAsync());
    let bytes = 0;
    uris.forEach(function (uri) { bytes += uri.length; });
    return { count: uris.length, chars: bytes };
  }

  let migratingImages = false;
  async function migrateInlineImages() {
    if (migratingImages) return;
    // 用户主动外置：允许重新选择附件文件夹（此前取消过也不再追问的限制解除）。
    assetsDirDeclined = false;
    if (flushVditorEditors()) {
      dirty = true;
      editRevision += 1;
    }
    const uris = collectInlineImages(await buildMarkdownAsync());
    if (!uris.length) {
      setNotice('没有需要外置的内嵌图片', false);
      return;
    }
    migratingImages = true;
    setNotice('正在外置 ' + uris.length + ' 张内嵌图片…', false);
    const replacements = new Map();
    let failed = 0;
    try {
      for (let i = 0; i < uris.length; i += 1) {
        const uri = uris[i];
        const blob = await blobFromUri(uri);
        if (!blob) { failed += 1; continue; }
        const result = await ingestImageOnce(uri, blob, true);
        if (result.ref) replacements.set(uri, result.ref);
        else failed += 1;
      }
    } finally {
      migratingImages = false;
    }
    if (replacements.size) {
      const rewrite = function (value) {
        let text = String(value || '');
        replacements.forEach(function (ref, uri) { text = text.split(uri).join(ref); });
        return text;
      };
      Object.keys(state.years).forEach(function (yearKey) {
        const year = state.years[yearKey];
        if (!year || typeof year !== 'object') return;
        year.plan = rewrite(year.plan);
        Object.keys(year.months || {}).forEach(function (monthKey) {
          const month = year.months[monthKey];
          if (!month || typeof month !== 'object') return;
          month.plan = rewrite(month.plan);
          Object.keys(month.days || {}).forEach(function (dayKey) {
            const day = month.days[dayKey];
            if (!day || typeof day !== 'object') return;
            day.journal = rewrite(day.journal);
            day.highlights = rewrite(day.highlights);
            day.next = rewrite(day.next);
          });
        });
      });
      markDirty();
      currentKey = '';
      render();
    }
    const done = replacements.size;
    setNotice(done
      ? '已外置 ' + done + ' 张图片到「' + assetsDirName() + '」' +
        (failed ? ' · ' + failed + ' 张未能外置，仍保留内嵌' : '')
      : '图片未能外置：请先连接保存位置或云端同步', !done);
  }

  /* ---------------- 路由 ---------------- */

  function todayRoute() {
    const now = new Date();
    const birth = birthSolar();
    if (birth && now.getFullYear() < minYear()) {
      return { level: 'day', y: minYear(), m: birth.m, d: birth.d };
    }
    const year = Math.min(maxYear(), Math.max(minYear(), now.getFullYear()));
    return { level: 'day', y: year, m: now.getMonth() + 1, d: now.getDate() };
  }

  function parseRoute() {
    const raw = location.hash.replace(/^#\/?/, '').replace(/\/+$/, '');
    // 打开网站直接落在今天的日页面；年份选择退到 #/years。
    if (!raw) return todayRoute();
    if (raw === 'years') return { level: 'years' };
    const parts = raw.split('/').map(Number);
    if (parts.length > 3 || parts.some(function (n) { return !Number.isInteger(n) || n < 1; })) {
      return todayRoute();
    }
    // 范围外的年份只有在存有旧记录时才可进入（改生日不丢数据）。
    let year = parts[0];
    if (year < minYear() || year > maxYear()) {
      const kept = year >= 1900 && year <= 2200 && yearHasContent(yearNode(year));
      year = kept ? year : Math.min(maxYear(), Math.max(minYear(), year));
    }
    if (parts.length === 1) return { level: 'year', y: year };
    let month = Math.min(12, Math.max(1, parts[1]));
    // 出生年只开放生日当月及之后；范围外但已有记录的月份仍可进入。
    const birth = birthSolar();
    if (birth && year === minYear() && month < birth.m &&
        !monthHasContent(monthNode(year, month))) {
      month = birth.m;
    }
    if (parts.length === 2) return { level: 'month', y: year, m: month };
    let day = Math.min(daysInMonth(year, month), Math.max(1, parts[2]));
    if (birth && year === minYear() && month === birth.m &&
        day < birth.d && !hasDayContent(dayNode(year, month, day))) {
      day = birth.d;
    }
    return { level: 'day', y: year, m: month, d: day };
  }

  function canonicalHash(route) {
    if (route.level === 'years') return '#/years';
    if (route.level === 'year') return '#/' + route.y;
    if (route.level === 'month') return '#/' + route.y + '/' + route.m;
    return '#/' + route.y + '/' + route.m + '/' + route.d;
  }

  let currentKey = '';

  function render() {
    const route = parseRoute();
    const key = route.level + ':' + (route.y || '') + ':' + (route.m || '') + ':' + (route.d || '');
    if (key === currentKey) return;
    currentKey = key;

    try {
      if (location.hash !== canonicalHash(route)) {
        history.replaceState(null, '', canonicalHash(route));
      }
    } catch (err) {
      /* file:// 等环境下忽略 */
    }

    window.scrollTo(0, 0);
    destroyVditorEditors();
    if (route.level !== 'day') hideWeatherOverlay();
    if (route.level === 'years') renderYearPicker();
    else if (route.level === 'year') renderYear(route.y);
    else if (route.level === 'month') renderMonth(route.y, route.m);
    else renderDay(route.y, route.m, route.d);
  }

  /* 安卓壳返回手势 / 返回键入口：按层级逐层退出，返回 false 表示已无可退层级，
   * 壳会提示「再按一次退出」。层级：阅读器（翻译卡 → 目录 → 本体）→ 翻译卡 / 气泡 →
   * 同步面板 → 播放器 → 图片放大 → 快捷插入菜单 → 日期选择器 → 最上层弹窗的内部子页
   * （语言学习学习页 / 世界搜索、图源、国家详情 / 互联预览、全屏 / 电影笔记、详情、清单、Key /
   * 计划编辑）→ 弹窗 → 颜色面板 → 日 → 月 → 年 → 年份选择。
   * 全部复用现有按钮的关闭逻辑，编辑器落盘、清单刷新等副作用与点关闭按钮完全一致。 */
  window.__lifeBack = function () {
    // Fushi 沉浸阅读器 / 视频播放器在最上层（查词弹窗 → 面板 → 本体，与 Esc 一致）。
    if (window.FushiReader && FushiReader.isOpen()) {
      FushiReader.back();
      return true;
    }
    if (window.FushiVideo && FushiVideo.isOpen()) {
      FushiVideo.back();
      return true;
    }
    if (window.FushiDict && FushiDict.isPopupOpen()) {
      FushiDict.closePopup();
      return true;
    }
    // 阅读器在最上层：翻译卡 / 气泡 → 目录 → 阅读器本体（与 Esc 一致，进度落盘）。
    if (window.BookReader && BookReader.isOpen()) {
      BookReader.back();
      return true;
    }
    // 翻译卡片 / 选中气泡可浮在任何页面之上，先收它们。
    if (window.LifeTranslate && LifeTranslate.dismissCard()) return true;
    // 花笺悬浮快捷卡片同样可浮在任何页面之上（关闭前自动保存草稿）。
    const npFloat = document.querySelector('.np-card-float');
    if (npFloat) {
      const npFloatClose = npFloat.querySelector('[data-card-close]');
      if (npFloatClose) { npFloatClose.click(); return true; }
    }
    const syncPanel = document.querySelector('.local-sync-overlay');
    if (syncPanel) {
      const syncClose = syncPanel.querySelector('[data-sync-close]');
      if (syncClose) { syncClose.click(); return true; }
    }
    if (window.MusicPlayerUI && MusicPlayerUI.isPlayerOpen()) {
      MusicPlayerUI.closePlayer();
      return true;
    }
    const lightbox = document.querySelector('.img-lightbox');
    if (lightbox) {
      const zoomClose = lightbox.querySelector('.img-lightbox-close');
      if (zoomClose) { zoomClose.click(); return true; }
    }
    // 快捷插入菜单（主菜单 / 语法 / 图片二级）开着时先收菜单，不退页面。
    if (window.MdQuick && MdQuick.dismiss()) return true;
    // 计划日期选择器浮在计划弹窗之上：返回只收选择器，不动编辑草稿。
    const dtp = document.querySelector('.plan-dtp-overlay');
    if (dtp) {
      if (dtp.__dtpClose) dtp.__dtpClose(); else dtp.remove();
      return true;
    }
    const modals = document.querySelectorAll('.expense-modal');
    const modal = modals.length ? modals[modals.length - 1] : null;
    if (modal) {
      // 花笺：编辑 / 回收站 / 设置先回列表，列表才关模块（与 Esc 一致）。
      if (modal.classList.contains('np-modal')) {
        if (window.LifeNotepaper) { LifeNotepaper.back(); return true; }
        const npClose = modal.querySelector('[data-np-close]');
        if (npClose) { npClose.click(); return true; }
      }
      // Fushi：查词弹窗 / 导出弹窗 / 非书架页先回书架，书架才关模块（与 Esc 一致）。
      if (modal.classList.contains('fushi-modal')) {
        if (window.LifeFushi) { LifeFushi.back(); return true; }
      }
      // 语言学习：学习 / 随身听 / 完成页先回书目首页，首页才关模块（与 Esc 一致）。
      if (modal.classList.contains('lang-modal')) {
        if (window.LangStudy) { LangStudy.back(); return true; }
        const langClose = modal.querySelector('[data-lang-close]');
        if (langClose) { langClose.click(); return true; }
      }
      // 世界地图：搜索结果 → 图源面板 → 国家详情 → 地图（与 Esc 一致）。
      const searchList = modal.querySelector('.world-search-list');
      if (searchList && !searchList.hidden) { searchList.hidden = true; return true; }
      const sourcePanel = modal.querySelector('.world-source-panel');
      if (sourcePanel && !sourcePanel.hidden) {
        const sourceBtn = modal.querySelector('[data-source-btn]');
        if (sourceBtn) sourceBtn.click(); else sourcePanel.hidden = true;
        return true;
      }
      const countryPanel = modal.querySelector('.world-country');
      if (countryPanel && !countryPanel.hidden) {
        const countryClose = countryPanel.querySelector('.world-country-close');
        if (countryClose) { countryClose.click(); return true; }
      }
      const worldClose = modal.querySelector('.world-close');
      if (worldClose) { worldClose.click(); return true; }
      // 互联：照片预览 → 退出全屏 → 关面板（与 Esc 一致）。
      const castLightbox = modal.querySelector('.cast-lightbox');
      if (castLightbox) {
        const castLightboxClose = castLightbox.querySelector('.cast-lightbox-close');
        if (castLightboxClose) { castLightboxClose.click(); return true; }
      }
      if (modal.querySelector('.cast-view.is-full')) {
        const fullBtn = modal.querySelector('.cast-full-btn');
        if (fullBtn) { fullBtn.click(); return true; }
      }
      const detail = modal.querySelector('.movie-detail');
      if (detail && !detail.hidden) {
        if (closeFilmNoteIfOpen(detail)) return true;
        const back = modal.querySelector('[data-detail-close]');
        if (back) { back.click(); return true; }
      }
      const libraryEl = modal.querySelector('.movie-library');
      const libButton = modal.querySelector('.collection-entry.is-active');
      if (libraryEl && !libraryEl.hidden && libButton) { libButton.click(); return true; }
      // 图谱二级页（计划 / 花笺共用引擎）：图谱在最上层时先退图谱，再退宿主模块页。
      if (modal.classList.contains('graph-modal')) {
        if (modal.__graphBack) { modal.__graphBack(); return true; }
        const graphClose = modal.querySelector('.expense-close');
        if (graphClose) { graphClose.click(); return true; }
      }
      // 计划编辑视图：先返回列表（草稿自动提交），不直接关掉整个计划。
      const planBack = modal.querySelector('#plan-back');
      if (planBack) { planBack.click(); return true; }
      const close = modal.querySelector('.expense-close');
      if (close) { close.click(); return true; }
      return false;
    }
    // 主页颜色面板开着时先收面板，再走日期层级。
    if (!colorPanel.hidden) { closeColorPanel(); return true; }
    const route = parseRoute();
    if (route.level === 'day') location.hash = '#/' + route.y + '/' + route.m;
    else if (route.level === 'month') location.hash = '#/' + route.y;
    else if (route.level === 'year') location.hash = '#/years';
    else return false;
    return true;
  };

  /* 远端页面（GitHub Pages）无法访问本机服务，链接会带着 ?movie=1 跳到本机日历，
   * 这里读完 hash 路由后直接把找电影打开，用户不用再点一次。 */
  function openMovieFromQuery() {
    let params;
    try {
      params = new URLSearchParams(location.search);
    } catch (err) {
      return;
    }
    if (params.get('movie') !== '1') return;
    const route = parseRoute();
    try {
      history.replaceState(null, '', location.pathname + location.hash);
    } catch (err) {
      /* file:// 等环境下忽略 */
    }
    if (route.level === 'day') openMovieModal(route.y, route.m, route.d);
  }

  /* ---------------- 启动 ---------------- */

  buildSwatches();
  applyTheme(state.color);
  loadCustomFontMeta();
  // 旧版「分类快选快捷键」已整体移除：清掉可能遗留的本地键，无残留。
  try { localStorage.removeItem('life.expense.hotkey'); } catch (err) { /* 隐私模式 */ }
  applyFont(state.font);
  loadEditorBg();
  applyEditorPrefs();
  document.addEventListener('keydown', onGlobalHotkey, true);
  // 打字机模式的底部余量随编辑框高度变化：窗口尺寸变化后重算。
  window.addEventListener('resize', function () {
    if (state.editorPrefs.typewriter) applyEditorPrefs();
  });

  const initialDate = new Date();
  todayHint.textContent = '今天 ' + initialDate.getFullYear() + ' 年 ' +
    (initialDate.getMonth() + 1) + ' 月 ' + initialDate.getDate() + ' 日';

  colorInput.addEventListener('input', function () {
    applyTheme(colorInput.value);
    markDirty();
  });
  // change 在取色器选定 / 关闭时触发：把最终颜色收进色板（input 拖动预览不收藏）。
  colorInput.addEventListener('change', function () {
    applyTheme(colorInput.value);
    rememberCustomColor(colorInput.value);
    markDirty();
  });

  swatchEl.addEventListener('click', function (event) {
    const btn = event.target.closest('.swatch');
    if (!btn) return;
    applyTheme(btn.dataset.color);
    markDirty();
  });

  // 颜色圈：点击展开 / 收起自定义颜色面板
  colorWheelBtn.addEventListener('click', function () {
    const open = colorPanel.hidden;
    colorPanel.hidden = !open;
    colorWheelBtn.setAttribute('aria-expanded', String(open));
    if (open) renderColorPanel();
  });
  document.addEventListener('click', function (event) {
    if (colorPanel.hidden) return;
    if (event.target.closest('.color-wheel')) return;
    closeColorPanel();
  });
  document.addEventListener('keydown', function (event) {
    if (event.key === 'Escape' && !colorPanel.hidden) closeColorPanel();
  });

  let customPressTimer = null;
  let customLongPressed = false;
  colorPanel.addEventListener('click', function (event) {
    // 长按删除后松手会补发一次 click：吞掉，避免刚删完又切主题。
    if (customLongPressed) { customLongPressed = false; return; }
    const btn = event.target.closest('.swatch-custom');
    if (!btn) return;
    applyTheme(btn.dataset.color);
    Array.prototype.forEach.call(colorPanel.querySelectorAll('.swatch-custom'), function (el) {
      el.setAttribute('aria-pressed', String(el === btn));
    });
    markDirty();
  });
  colorPanel.addEventListener('contextmenu', function (event) {
    const btn = event.target.closest('.swatch-custom');
    if (!btn) return;
    event.preventDefault();
    clearTimeout(customPressTimer);
    removeCustomColor(btn.dataset.color);
  });
  // 安卓没有右键：长按 550ms 同样删除自定义颜色。
  colorPanel.addEventListener('touchstart', function (event) {
    const btn = event.target.closest('.swatch-custom');
    if (!btn) return;
    customLongPressed = false;
    clearTimeout(customPressTimer);
    customPressTimer = setTimeout(function () {
      customLongPressed = true;
      removeCustomColor(btn.dataset.color);
    }, 550);
  }, { passive: true });
  ['touchmove', 'touchend', 'touchcancel'].forEach(function (name) {
    colorPanel.addEventListener(name, function () { clearTimeout(customPressTimer); }, { passive: true });
  });

  settingsBtn.addEventListener('click', openSettings);

  fileInput.addEventListener('change', function () {
    clearTimeout(inputNoticeTimer);
    const file = fileInput.files && fileInput.files[0];
    fileInput.value = '';
    importTextFile(file);
  });

  // 英文输入保护（全站输入框）：手机键盘的自动大写 / 自动纠错 / 智能标点会悄悄
  // 改写英文与 markdown 标记（首字母强制大写、直引号变弯引号、双空格变句号、
  // "-" 被替换成 "—"）。index.html 已在 <html> 上关闭 autocorrect / autocapitalize，
  // 支持属性继承的引擎全站生效；这里 focusin 兜底不继承的引擎（旧 WebKit），
  // 并覆盖 Vditor spin 重建后的可编辑节点与动态创建的浮层输入框。
  // 单行输入与富文本同时关拼写检查（中英混排 / 代码片段满屏红线只是噪音）；
  // 多行正文保留拼写检查辅助英文书写。中文输入法忽略这些属性，零影响。
  document.addEventListener('focusin', function (event) {
    const el = event.target;
    if (!el || !el.setAttribute) return;
    const tag = el.tagName;
    if (tag !== 'INPUT' && tag !== 'TEXTAREA' && !el.isContentEditable) return;
    if (tag === 'INPUT' && !/^(text|search|password|email|url)$/.test(el.type)) return;
    if (el.getAttribute('autocorrect') !== 'off') el.setAttribute('autocorrect', 'off');
    if (el.getAttribute('autocapitalize') !== 'off') el.setAttribute('autocapitalize', 'off');
    if (tag !== 'TEXTAREA' && !el.hasAttribute('spellcheck')) el.setAttribute('spellcheck', 'false');
  });

  document.addEventListener('keydown', function (event) {
    if ((event.ctrlKey || event.metaKey) && (event.key === 's' || event.key === 'S')) {
      event.preventDefault();
      if (fileHandle) syncToFile();
      else exportMarkdown();
    }
  });

  setupDropImport();

  // 移动端系统文件选择器常按 MIME 过滤：只写 text/markdown 时 .md 可能灰掉，
  // 表现为「点了没反应」。手机上放开类型，导入时再校验内容。
  if (/Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent)) {
    fileInput.accept = '*/*';
  }

  updateReconnectButton();

  refreshStatus();
  window.addEventListener('hashchange', function () {
    if (flushVditorEditors()) {
      dirty = true;
      editRevision += 1;
      if (fileHandle) scheduleSync();
    }
    render();
  });
  window.addEventListener('resize', scheduleWeatherOverlaySize);
  cloudStatus.addEventListener('keydown', function (event) {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      cloudStatus.click();
    }
  });
  cloudStatus.addEventListener('click', function () {
    if (CLOUD.status === 'conflict') {
      // 用户主动点开：解除「同版本只弹一次」的记忆，重新打开处理界面。
      if (!document.querySelector('.cloud-conflict')) {
        CLOUD.conflictSeenSha = null;
        pullCloud(true);
      }
    } else if (CLOUD.status === 'auth') {
      openCloudPanel();
    } else if (CLOUD.status === 'offline' || CLOUD.status === 'error') {
      CLOUD.status = 'idle';
      pushCloud(false, true);
    } else {
      openCloudPanel();
    }
  });
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) flushCloudOnHide();
    else if (CLOUD.cfg) pullCloud(false);
  });
  window.addEventListener('pagehide', flushCloudOnHide);
  // 网络恢复：立即补一次拉取（本地有改动会接着推送），不等退避定时器。
  window.addEventListener('online', function () {
    if (!CLOUD.cfg) return;
    CLOUD.retryDelay = 0;
    clearTimeout(CLOUD.timer);
    CLOUD.timer = 0;
    if (CLOUD.status === 'offline') CLOUD.status = 'idle';
    CLOUD.lastPullAt = 0; // 网络恢复是明确变化，绕过节流立即补拉取。
    pullCloud(false);
  });
  window.addEventListener('offline', function () {
    if (!CLOUD.cfg) return;
    markCloudFailure({ offline: true, error: '网络已断开' });
  });
  // 高德 Key / 开关变更（设置页「世界地图」栏目）：置脏后随既有通道落盘与云同步，
  // buildMarkdown 会把头部两行一并写入或删除。
  window.addEventListener('life:amap-change', markDirty);
  // 翻译快捷键变更（设置页「翻译」栏目）：置脏后随既有通道落盘与云同步。
  window.addEventListener('life:translate-change', markDirty);
  // 花笺快捷键变更（设置页「花笺」栏目）：置脏后随既有通道落盘与云同步。
  window.addEventListener('life:notepaper-change', markDirty);
  render();
  if (window.MusicPlayerUI) MusicPlayerUI.mountMiniBar();
  openMovieFromQuery();
  LifeBridgeClient.detect().then(function (info) {
    if (window.LifeDiag) {
      LifeDiag.configure({
        platform: LifeBridgeClient.platform() || 'web',
        version: LifeBridgeClient.version()
      });
      if (bridgeReady()) {
        LifeBridgeClient.call('diag_set', { on: LifeDiag.enabled() });
        // 桌面更新镜像阶段发生在上次进程退出后：壳把耗时写在 update-diag.json，
        // 启动时随 info 带回，补记进 update.apply 后删除。
        if (info && Array.isArray(info.diagUpdate)) {
          info.diagUpdate.forEach(function (d) {
            if (d && d.stage === 'mirror' && typeof d.ms === 'number') {
              LifeDiag.mark('update.apply', d.ms, { stage: 'mirror' });
            }
          });
        }
        LifeDiag.onRecord(function (rec) {
          LifeBridgeClient.call('diag_log', { line: diagLogLine(rec) });
        });
      }
    }
    if (bridgeReady()) {
      setupUpdateManager();
    }
    return restoreStoredHandle();
  }).then(function () {
    return restoreCloudSync();
  }).catch(function () {
    return restoreCloudSync();
  });

  /* ---------------- 软件更新（壳内） ----------------
   * 不重启也能发现新版：启动检查一次 + 运行期每 10 分钟轮询 + 切回前台补查。
   * 发现新版弹出更新确认（立即更新 / 暂不更新），左下角徽标常驻兜底；
   * 暂不更新或忽略徽标后，随时可在「设置 → 软件更新」里更新到最新版。 */

  const UPDATE_POLL_MS = 10 * 60 * 1000;
  const UPDATE_FOREGROUND_MIN_MS = 60 * 1000;
  const updateBadgeDismiss = document.getElementById('updateBadgeDismiss');
  const UPDATE = {
    latest: '', notes: '', size: 0,
    checking: false, busy: false, doneVersion: '',
    dismissed: '', prompted: '', lastCheck: 0, lastError: ''
  };

  function refreshUpdateBadge() {
    if (UPDATE.busy || UPDATE.doneVersion) {
      updateBadge.hidden = false;
      return;
    }
    updateBadge.hidden = !UPDATE.latest || UPDATE.dismissed === UPDATE.latest;
    if (!updateBadge.hidden) {
      updateBadgeTitle.textContent = '发现新版本 v' + UPDATE.latest;
      updateBadgeAction.textContent = '点击更新';
    }
  }

  function checkForUpdate(manual) {
    if (!bridgeReady() || UPDATE.checking || UPDATE.busy) return Promise.resolve(null);
    UPDATE.checking = true;
    UPDATE.lastError = '';
    refreshSettingsStatus();
    return LifeBridgeClient.checkUpdate().then(function (res) {
      UPDATE.checking = false;
      UPDATE.lastCheck = Date.now();
      if (!res || !res.ok) {
        UPDATE.lastError = (res && res.error) || '检查更新失败，请稍后再试';
        if (manual) setNotice(UPDATE.lastError, true);
        refreshSettingsStatus();
        return null;
      }
      if (res.hasUpdate) {
        const isNew = UPDATE.latest !== res.latest;
        UPDATE.latest = res.latest;
        UPDATE.notes = res.notes || '';
        UPDATE.size = res.size || 0;
        if (isNew) {
          // 更新的版本重新提示；旧版本的「暂不 / 忽略 / 已下载」状态作废。
          UPDATE.dismissed = '';
          UPDATE.prompted = '';
          UPDATE.doneVersion = '';
          updateBadge.classList.remove('is-done');
          updateBadgeDismiss.hidden = false;
        }
        refreshUpdateBadge();
        maybePromptUpdate();
        if (manual) setNotice('发现新版本 v' + res.latest, false);
      } else {
        UPDATE.latest = '';
        UPDATE.doneVersion = '';
        updateBadge.classList.remove('is-done');
        refreshUpdateBadge();
        if (manual) setNotice('已是最新版本 v' + (res.current || LifeBridgeClient.version()), false);
      }
      refreshSettingsStatus();
      return res;
    }).catch(function () {
      UPDATE.checking = false;
      UPDATE.lastError = '检查更新失败，请稍后再试';
      if (manual) setNotice(UPDATE.lastError, true);
      refreshSettingsStatus();
      return null;
    });
  }

  function maybePromptUpdate() {
    if (!UPDATE.latest || UPDATE.busy) return;
    if (UPDATE.prompted === UPDATE.latest || UPDATE.dismissed === UPDATE.latest) return;
    // 其他弹窗开着时不打断，徽标兜底；用户点徽标随时能打开更新确认。
    if (document.querySelector('.expense-modal')) return;
    UPDATE.prompted = UPDATE.latest;
    openUpdatePrompt();
  }

  function openUpdatePrompt() {
    if (document.querySelector('.update-modal') || !UPDATE.latest) return;
    const isAndroid = LifeBridgeClient.platform() === 'android';
    const sizeText = UPDATE.size ? ' · ' + (UPDATE.size / 1048576).toFixed(1) + ' MB' : '';
    const overlay = document.createElement('div');
    overlay.className = 'expense-modal settings-modal update-modal';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'update-title');
    overlay.innerHTML =
      '<div class="expense-sheet settings-sheet">' +
      '<div class="expense-head"><div>' +
      '<p class="eyebrow">软件更新</p>' +
      '<h2 id="update-title">发现新版本 v' + esc(UPDATE.latest) + '</h2>' +
      '<p class="sub">当前 v' + esc(LifeBridgeClient.version()) + esc(sizeText) + '</p>' +
      '</div><button type="button" class="expense-close" aria-label="关闭更新提示">×</button></div>' +
      (UPDATE.notes ? '<p class="update-notes">' + esc(UPDATE.notes) + '</p>' : '') +
      '<div class="settings-actions">' +
      '<button type="button" class="btn btn-sm btn-primary" id="update-now">立即更新</button>' +
      '<button type="button" class="btn btn-sm" id="update-later">暂不更新</button>' +
      '</div>' +
      '<p class="settings-hint">' +
      (isAndroid
        ? '下载完成后在系统弹窗中确认安装，日历数据不受影响。'
        : '下载完成后应用会自动重启完成更新，日历数据不受影响。') +
      ' 暂不更新的话，稍后可以在「设置 → 软件更新」里更新。</p>' +
      '</div>';
    document.body.appendChild(overlay);
    document.body.classList.add('modal-open');

    function close() {
      if (!overlay.isConnected) return;
      overlay.remove();
      if (!document.querySelector('.expense-modal')) {
        document.body.classList.remove('modal-open');
      }
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('hashchange', close);
    }
    function onKey(event) {
      if (event.key === 'Escape') close();
    }
    overlay.querySelector('.expense-close').addEventListener('click', close);
    overlay.addEventListener('click', function (event) {
      if (event.target === overlay) close();
    });
    document.addEventListener('keydown', onKey);
    window.addEventListener('hashchange', close);
    overlay.querySelector('#update-now').addEventListener('click', function () {
      close();
      startUpdate();
    });
    overlay.querySelector('#update-later').addEventListener('click', function () {
      close();
      setNotice('已暂缓更新 · 可在「设置 → 软件更新」中随时更新', false);
    });
  }

  function startUpdate() {
    if (UPDATE.busy || !UPDATE.latest) return;
    UPDATE.busy = true;
    const version = UPDATE.latest;
    const isAndroid = LifeBridgeClient.platform() === 'android';
    updateBadge.hidden = false;
    updateBadge.classList.remove('is-done');
    updateBadge.classList.add('is-busy');
    updateBadgeBtn.disabled = true;
    updateBadgeDismiss.hidden = true;
    updateBadgeTitle.textContent = '正在下载 v' + version;
    updateBadgeAction.textContent = '请稍候…';
    refreshSettingsStatus();
    const updateT0 = performance.now();
    LifeBridgeClient.applyUpdate().then(function (r) {
      UPDATE.busy = false;
      updateBadge.classList.remove('is-busy');
      updateBadgeBtn.disabled = false;
      // 诊断打点 #10：桌面壳随结果带回下载 / 校验 / 交接各阶段耗时（脱敏枚举）。
      if (window.LifeDiag && r && Array.isArray(r.diag)) {
        r.diag.forEach(function (d) {
          if (d && typeof d.ms === 'number') {
            LifeDiag.mark('update.apply', d.ms, { stage: d.stage, channel: d.channel });
          }
        });
      }
      if (r && r.ok) {
        UPDATE.doneVersion = r.version || version;
        UPDATE.prompted = UPDATE.doneVersion;
        updateBadge.classList.add('is-done');
        updateBadgeTitle.textContent = isAndroid
          ? '已下载 v' + UPDATE.doneVersion
          : '已更新到 v' + UPDATE.doneVersion;
        updateBadgeAction.textContent = isAndroid
          ? '请在系统弹窗中确认安装'
          : '应用即将自动重启';
        setNotice(r.message || '更新完成', false);
      } else {
        const err = (r && r.error) || '更新失败，请稍后再试';
        // 安卓引导「安装未知应用」授权不是失败：授权返回后壳会自动安装。
        const waitingAuth = err.indexOf('自动安装') >= 0;
        if (window.LifeDiag && !waitingAuth) {
          LifeDiag.mark('update.apply', performance.now() - updateT0, { err: 'error' });
        }
        updateBadgeDismiss.hidden = false;
        updateBadgeTitle.textContent = waitingAuth ? '等待安装授权' : '更新没有完成';
        updateBadgeAction.textContent = waitingAuth ? '允许并返回后自动安装' : '点击重试';
        setNotice(err, !waitingAuth);
      }
      refreshSettingsStatus();
    });
  }

  function setupUpdateManager() {
    updateBadgeBtn.addEventListener('click', function () {
      if (UPDATE.busy) return;
      if (UPDATE.latest) openUpdatePrompt();
      else checkForUpdate(true);
    });
    updateBadgeDismiss.addEventListener('click', function () {
      UPDATE.dismissed = UPDATE.latest;
      refreshUpdateBadge();
      setNotice('已忽略更新提示 · 可在「设置 → 软件更新」中随时更新', false);
    });
    checkForUpdate(false);
    setInterval(function () { checkForUpdate(false); }, UPDATE_POLL_MS);
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden && Date.now() - UPDATE.lastCheck > UPDATE_FOREGROUND_MIN_MS) {
        checkForUpdate(false);
      }
    });
  }
})();
