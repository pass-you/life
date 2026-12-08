/* 食谱库客户端：TheMealDB（免 Key、无注册、CORS 全开，国内可直连）。
 *
 * 接口口径（都已实测）：
 * - search.php?f=<字母>：按首字母返回全量条目（含分类 / 国家 / 做法），26 个字母
 *   就是「全部」推荐流的 26 个随机深页，等价于找电影的随机跳页。
 * - filter.php?a=<国家> / filter.php?c=<分类>：只给 id / 菜名 / 缩略图。
 *   国家 + 分类同时选中时取两个 id 集合的交集，不需要逐条回查。
 * - search.php?s=<关键词>：按菜名搜索，返回全量字段。
 * - lookup.php?i=<id>：条目详情（食材 20 组、做法、视频 / 原文链接）。
 *
 * 缩略图用官方 /preview 变体（约 10KB），详情大图用原图。
 * 菜名 / 做法是英文（与 Cinemeta 英文片库同一取舍）；国家、分类翻成中文。
 * 请求只直连 TheMealDB，不经过第三方中转，也不需要任何 Key。
 */
window.MealSource = (function () {
  'use strict';

  const API = 'https://www.themealdb.com/api/json/v1/1/';
  const SITE = 'https://www.themealdb.com/meal/';
  const MEMO_TTL = 5 * 60 * 1000;
  const PAGE_SIZE = 12;
  const LETTERS = 'abcdefghijklmnopqrstuvwxyz';

  // 中文分类 → 接口分类名（list.php?c=list 的官方口径）。
  const CATEGORIES = [
    { label: '牛肉', en: 'Beef' },
    { label: '鸡肉', en: 'Chicken' },
    { label: '猪肉', en: 'Pork' },
    { label: '羊肉', en: 'Lamb' },
    { label: '海鲜', en: 'Seafood' },
    { label: '意面', en: 'Pasta' },
    { label: '素食', en: 'Vegetarian' },
    { label: '纯素', en: 'Vegan' },
    { label: '甜点', en: 'Dessert' },
    { label: '早餐', en: 'Breakfast' },
    { label: '前菜', en: 'Starter' },
    { label: '配菜', en: 'Side' },
    { label: '其他', en: 'Miscellaneous' }
  ];
  const CAT_EN = {};
  const CAT_ZH = {};
  CATEGORIES.forEach(function (item) {
    CAT_EN[item.label] = item.en;
    CAT_ZH[item.en.toLowerCase()] = item.label;
  });
  CAT_ZH.goat = '羊肉';

  // 中文国家 → filter.php?a= 的实测可用参数（接口对形容词 / 国名不统一，
  // 这里的每一项都验证过能返回数据；没有数据的国家不进筛选器）。
  const AREAS = [
    { label: '中国', param: 'China' },
    { label: '日本', param: 'Japan' },
    { label: '泰国', param: 'Thailand' },
    { label: '越南', param: 'Vietnam' },
    { label: '印度', param: 'India' },
    { label: '马来西亚', param: 'Malaysia' },
    { label: '菲律宾', param: 'Philippines' },
    { label: '美国', param: 'United States' },
    { label: '英国', param: 'British' },
    { label: '法国', param: 'France' },
    { label: '意大利', param: 'Italy' },
    { label: '西班牙', param: 'Spain' },
    { label: '希腊', param: 'Greece' },
    { label: '葡萄牙', param: 'Portugal' },
    { label: '荷兰', param: 'Netherlands' },
    { label: '波兰', param: 'Poland' },
    { label: '克罗地亚', param: 'Croatia' },
    { label: '挪威', param: 'Norway' },
    { label: '爱尔兰', param: 'Ireland' },
    { label: '乌克兰', param: 'Ukraine' },
    { label: '俄罗斯', param: 'Russia' },
    { label: '土耳其', param: 'Turkey' },
    { label: '摩洛哥', param: 'Morocco' },
    { label: '埃及', param: 'Egypt' },
    { label: '突尼斯', param: 'Tunisia' },
    { label: '肯尼亚', param: 'Kenya' },
    { label: '墨西哥', param: 'Mexico' },
    { label: '巴西', param: 'Brazil' },
    { label: '牙买加', param: 'Jamaica' },
    { label: '加拿大', param: 'Canada' },
    { label: '澳大利亚', param: 'Australia' },
    { label: '沙特', param: 'Saudi Arabian' }
  ];
  const AREA_PARAM = {};
  AREAS.forEach(function (item) { AREA_PARAM[item.label] = item.param; });

  // 条目里的 strArea 写法不统一（France / French 都出现过），统一翻成中文。
  const AREA_ZH = {
    chinese: '中国', china: '中国', japanese: '日本', japan: '日本',
    thai: '泰国', thailand: '泰国', vietnamese: '越南', vietnam: '越南',
    indian: '印度', india: '印度', malaysian: '马来西亚', malaysia: '马来西亚',
    filipino: '菲律宾', philippines: '菲律宾', american: '美国',
    'united states': '美国', 'united states of america': '美国', usa: '美国',
    british: '英国', uk: '英国', english: '英国', french: '法国', france: '法国',
    italian: '意大利', italy: '意大利', spanish: '西班牙', spain: '西班牙',
    greek: '希腊', greece: '希腊', portuguese: '葡萄牙', portugal: '葡萄牙',
    dutch: '荷兰', netherlands: '荷兰', polish: '波兰', poland: '波兰',
    croatian: '克罗地亚', croatia: '克罗地亚', norwegian: '挪威', norway: '挪威',
    irish: '爱尔兰', ireland: '爱尔兰', ukrainian: '乌克兰', ukraine: '乌克兰',
    russian: '俄罗斯', russia: '俄罗斯', turkish: '土耳其', turkey: '土耳其',
    moroccan: '摩洛哥', morocco: '摩洛哥', egyptian: '埃及', egypt: '埃及',
    tunisian: '突尼斯', tunisia: '突尼斯', kenyan: '肯尼亚', kenya: '肯尼亚',
    mexican: '墨西哥', mexico: '墨西哥', brazilian: '巴西', brazil: '巴西',
    jamaican: '牙买加', jamaica: '牙买加', canadian: '加拿大', canada: '加拿大',
    australian: '澳大利亚', australia: '澳大利亚', 'saudi arabian': '沙特',
    'saudi arabia': '沙特', korean: '韩国', 'south korean': '韩国',
    german: '德国', germany: '德国', swedish: '瑞典', sweden: '瑞典',
    indonesian: '印度尼西亚', indonesia: '印度尼西亚', singaporean: '新加坡',
    singapore: '新加坡', argentine: '阿根廷', argentina: '阿根廷',
    peruvian: '秘鲁', peru: '秘鲁', venezuelan: '委内瑞拉', venezuela: '委内瑞拉',
    colombian: '哥伦比亚', colombia: '哥伦比亚', cuban: '古巴', cuba: '古巴',
    lebanese: '黎巴嫩', lebanon: '黎巴嫩', iranian: '伊朗', iran: '伊朗',
    pakistani: '巴基斯坦', pakistan: '巴基斯坦', bangladeshi: '孟加拉',
    bangladesh: '孟加拉', nepalese: '尼泊尔', nepal: '尼泊尔',
    cambodian: '柬埔寨', cambodia: '柬埔寨', burmese: '缅甸', myanmar: '缅甸',
    mongolian: '蒙古', mongolia: '蒙古', taiwanese: '中国台湾',
    'hong konger': '中国香港', algerian: '阿尔及利亚', algeria: '阿尔及利亚',
    ethiopian: '埃塞俄比亚', ethiopia: '埃塞俄比亚', ghanaian: '加纳',
    ghana: '加纳', nigerian: '尼日利亚', nigeria: '尼日利亚',
    'south african': '南非', 'south africa': '南非', zimbabwean: '津巴布韦',
    zimbabwe: '津巴布韦', ugandan: '乌干达', uganda: '乌干达',
    hungarian: '匈牙利', hungary: '匈牙利', czech: '捷克', slovak: '斯洛伐克',
    slovene: '斯洛文尼亚', serbian: '塞尔维亚', romanian: '罗马尼亚',
    bulgarian: '保加利亚', austrian: '奥地利', swiss: '瑞士',
    belgian: '比利时', danish: '丹麦', finnish: '芬兰', icelander: '冰岛',
    lithuanian: '立陶宛', latvian: '拉脱维亚', estonian: '爱沙尼亚',
    georgian: '格鲁吉亚', armenian: '亚美尼亚', azerbaijani: '阿塞拜疆',
    kazakhstani: '哈萨克斯坦', uzbekistani: '乌兹别克斯坦',
    afghan: '阿富汗', afghanistan: '阿富汗', iraqi: '伊拉克',
    syrian: '叙利亚', jordanian: '约旦', palestinian: '巴勒斯坦',
    israeli: '以色列', emirati: '阿联酋', omani: '阿曼', qatari: '卡塔尔',
    kuwaiti: '科威特', yemeni: '也门', 'sri lankan': '斯里兰卡',
    maldivan: '马尔代夫', fijian: '斐济', samoan: '萨摩亚',
    tongan: '汤加', 'new zealander': '新西兰', 'puerto rican': '波多黎各',
    uruguayan: '乌拉圭', paraguayan: '巴拉圭', chilean: '智利',
    bolivian: '玻利维亚', ecuadorean: '厄瓜多尔', guatemalan: '危地马拉',
    honduran: '洪都拉斯', panamanian: '巴拿马', 'costa rican': '哥斯达黎加',
    salvadoran: '萨尔瓦多', nicaraguan: '尼加拉瓜', haitian: '海地',
    dominican: '多米尼加', trinidadian: '特立尼达', bahamian: '巴哈马',
    barbadian: '巴巴多斯', grenadian: '格林纳达', 'saint lucian': '圣卢西亚',
    belizean: '伯利兹', guyanese: '圭亚那', surinamer: '苏里南',
    liberian: '利比里亚', sierra: '塞拉利昂', senegalese: '塞内加尔',
    malian: '马里', mauritanian: '毛里塔尼亚', mauritian: '毛里求斯',
    malagasy: '马达加斯加', mozambican: '莫桑比克', zambian: '赞比亚',
    malawian: '马拉维', tanzanian: '坦桑尼亚', rwandan: '卢旺达',
    burundian: '布隆迪', somali: '索马里', sudanese: '苏丹',
    libyan: '利比亚', chadian: '乍得', nigerien: '尼日尔',
    burkinabe: '布基纳法索', beninese: '贝宁', togolese: '多哥',
    cameroonian: '喀麦隆', gabonese: '加蓬', congolese: '刚果',
    'central african': '中非', eritrean: '厄立特里亚', djibouti: '吉布提',
    bosnian: '波黑', montenegrin: '黑山', macedonian: '北马其顿',
    albanian: '阿尔巴尼亚', kosovar: '科索沃', moldovan: '摩尔多瓦',
    belarusian: '白俄罗斯', cypriot: '塞浦路斯', maltese: '马耳他',
    luxembourger: '卢森堡', liechtensteiner: '列支敦士登', andorran: '安道尔',
    sammarinese: '圣马力诺', monaco: '摩纳哥', gibraltar: '直布罗陀',
    greenlandic: '格陵兰', bermudian: '百慕大', aruban: '阿鲁巴',
    caymanian: '开曼群岛', guamanian: '关岛', 'north korean': '朝鲜',
    laotian: '老挝', bruneian: '文莱', bhutanese: '不丹', timorese: '东帝汶',
    'papua new guinean': '巴布亚新几内亚', 'solomon islander': '所罗门群岛',
    tuvaluan: '图瓦卢', 'ni-vanuatu': '瓦努阿图', seychellois: '塞舌尔',
    'cape verdian': '佛得角', 'guinea-bissauan': '几内亚比绍',
    guinean: '几内亚', 'equatorial guinean': '赤道几内亚', ivorian: '科特迪瓦',
    gambian: '冈比亚', namibian: '纳米比亚', motswana: '博茨瓦纳',
    mosotho: '莱索托', 'south sudanese': '南苏丹', 'channel islander': '海峡群岛',
    'antiguan, barbudan': '安提瓜和巴布达', 'bosnian, herzegovinian': '波黑',
    kirghiz: '吉尔吉斯斯坦', tadzhik: '塔吉克斯坦', turkmen: '土库曼斯坦',
    unknown: ''
  };

  let lastError = '';
  let probing = null;
  let healthy = null;
  const memo = {};

  function areaZh(value) {
    const text = String(value || '').trim();
    if (!text) return '';
    const hit = AREA_ZH[text.toLowerCase()];
    return hit === undefined ? text : hit;
  }

  function categoryZh(value) {
    const text = String(value || '').trim().toLowerCase();
    return CAT_ZH[text] || String(value || '').trim();
  }

  function shuffle(list) {
    const out = list.slice();
    for (let index = out.length - 1; index > 0; index -= 1) {
      const swap = Math.floor(Math.random() * (index + 1));
      const hold = out[index];
      out[index] = out[swap];
      out[swap] = hold;
    }
    return out;
  }

  function normalize(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const id = String(raw.idMeal || '').trim();
    const title = String(raw.strMeal || '').replace(/\s+/g, ' ').trim();
    if (!/^\d{1,9}$/.test(id) || !title) return null;
    const cover = /^https?:\/\//.test(raw.strMealThumb || '') ? raw.strMealThumb : '';
    const ingredients = [];
    for (let index = 1; index <= 20; index += 1) {
      const name = String(raw['strIngredient' + index] || '').trim();
      if (!name) continue;
      ingredients.push({
        name: name,
        measure: String(raw['strMeasure' + index] || '').trim()
      });
    }
    const steps = String(raw.strInstructions || '')
      .split(/\r?\n+/)
      .map(function (line) { return line.replace(/^\s*(?:STEP\s*\d+\s*[:.]?\s*)/i, '').trim(); })
      .filter(function (line) { return line && !/^\d+[.)]?$/.test(line); });
    return {
      id: id,
      title: title,
      area: areaZh(raw.strArea || raw.strCountry),
      category: categoryZh(raw.strCategory),
      cover: cover,
      tags: String(raw.strTags || '').split(',').map(function (tag) {
        return tag.trim();
      }).filter(Boolean).slice(0, 6),
      ingredients: ingredients,
      steps: steps,
      youtube: /^https?:\/\//.test(raw.strYoutube || '') ? raw.strYoutube : '',
      source: /^https?:\/\//.test(raw.strSource || '') ? raw.strSource : ''
    };
  }

  function getJson(path) {
    return fetch(API + path, { credentials: 'omit' }).then(function (response) {
      if (!response.ok) throw new Error('食谱库响应异常（HTTP ' + response.status + '）');
      return response.json();
    }).then(function (data) {
      const meals = data && data.meals;
      return Array.isArray(meals) ? meals : [];
    });
  }

  // 同一份列表 5 分钟内复用：换筛选、翻页、重开弹层都不重复请求。
  function cached(key, loader) {
    const hit = memo[key];
    if (hit && Date.now() - hit.at < MEMO_TTL) return hit.task;
    const task = loader().catch(function (error) {
      delete memo[key];
      lastError = error && error.message ? error.message : '网络异常';
      throw error;
    });
    memo[key] = { at: Date.now(), task: task };
    return task;
  }

  function listItems(raws) {
    const out = [];
    const used = {};
    raws.forEach(function (raw) {
      const item = normalize(raw);
      if (!item || used[item.id]) return;
      used[item.id] = true;
      out.push(item);
    });
    return out;
  }

  // 「全部」推荐流：随机字母页，返回该字母下的全量条目（带完整字段）。
  function letterPool(letter) {
    return cached('letter:' + letter, function () {
      return getJson('search.php?f=' + letter).then(function (raws) {
        return shuffle(listItems(raws));
      });
    });
  }

  function areaPool(label) {
    const param = AREA_PARAM[label];
    return cached('area:' + label, function () {
      return getJson('filter.php?a=' + encodeURIComponent(param)).then(function (raws) {
        return shuffle(listItems(raws)).map(function (item) {
          if (!item.area) item.area = label;
          return item;
        });
      });
    });
  }

  function categoryPool(label) {
    const en = CAT_EN[label];
    return cached('cat:' + label, function () {
      return getJson('filter.php?c=' + encodeURIComponent(en)).then(function (raws) {
        return shuffle(listItems(raws)).map(function (item) {
          if (!item.category) item.category = label;
          return item;
        });
      });
    });
  }

  function searchPool(keyword) {
    return cached('q:' + keyword.toLowerCase(), function () {
      return getJson('search.php?s=' + encodeURIComponent(keyword)).then(listItems);
    });
  }

  function slicePage(items, page) {
    const total = Math.max(1, Math.ceil(items.length / PAGE_SIZE));
    const current = Math.min(Math.max(1, page || 1), total);
    const start = (current - 1) * PAGE_SIZE;
    return {
      items: items.slice(start, start + PAGE_SIZE),
      page: current,
      totalPages: total,
      hasMore: current < total
    };
  }

  // 与 MovieSource.discover 同一套调用口径：q / area / category / page。
  // 国家 + 分类同时选中：两个 id 集合求交集，字段直接用筛选值，不逐条回查。
  function discover(payload) {
    const opts = payload || {};
    const keyword = String(opts.q || '').trim();
    const area = opts.area && opts.area !== '全部' ? opts.area : '';
    const category = opts.category && opts.category !== '全部' ? opts.category : '';
    const page = Math.max(1, Number(opts.page) || 1);
    if (keyword) {
      return searchPool(keyword).then(function (items) {
        const narrowed = items.filter(function (item) {
          if (area && item.area !== area) return false;
          if (category && item.category !== category) return false;
          return true;
        });
        return slicePage(narrowed, page);
      });
    }
    if (area && category) {
      return Promise.all([areaPool(area), categoryPool(category)]).then(function (pools) {
        const inCat = {};
        pools[1].forEach(function (item) { inCat[item.id] = true; });
        const merged = pools[0].filter(function (item) { return inCat[item.id]; })
          .map(function (item) {
            item.category = category;
            return item;
          });
        return slicePage(merged, page);
      });
    }
    if (area) return areaPool(area).then(function (items) { return slicePage(items, page); });
    if (category) return categoryPool(category).then(function (items) { return slicePage(items, page); });
    // 字母页本身就是随机深页：页号 1–26 对应 a–z，整页返回（懒加载图片）。
    const index = Math.min(26, Math.max(1, page));
    const letter = LETTERS.charAt(index - 1);
    return letterPool(letter).then(function (items) {
      return { items: items, page: index, totalPages: 26, hasMore: index < 26 };
    });
  }

  function detail(id) {
    if (!/^\d{1,9}$/.test(String(id || ''))) {
      return Promise.reject(new Error('条目 id 无效'));
    }
    return cached('id:' + id, function () {
      return getJson('lookup.php?i=' + id).then(function (raws) {
        const item = raws.length ? normalize(raws[0]) : null;
        if (!item) throw new Error('食谱库里没有这个条目');
        return item;
      });
    });
  }

  function preload(id) {
    return detail(id).catch(function () { return null; });
  }

  function online() {
    if (healthy === true) return Promise.resolve(true);
    if (probing) return probing;
    probing = getJson('list.php?c=list').then(function (raws) {
      probing = null;
      healthy = raws.length > 0;
      if (!healthy) lastError = '食谱库返回了空清单';
      return healthy;
    }).catch(function (error) {
      probing = null;
      healthy = false;
      lastError = error && error.message ? error.message : '网络异常';
      return false;
    });
    return probing;
  }

  function retry() {
    healthy = null;
    lastError = '';
    return online();
  }

  return {
    REGIONS: ['全部'].concat(AREAS.map(function (item) { return item.label; })),
    GENRES: ['全部'].concat(CATEGORIES.map(function (item) { return item.label; })),
    maxPage: function () { return 26; },
    discover: discover,
    search: discover,
    detail: detail,
    preload: preload,
    online: online,
    retry: retry,
    poster: function (url) {
      // 官方缩略图变体：卡片小图约 10KB，原图留给详情页。
      return /^https:\/\/www\.themealdb\.com\/images\/.+\.jpg$/.test(url || '')
        ? url + '/preview' : (url || '');
    },
    pageUrl: function (id) { return SITE + id; },
    areaZh: areaZh,
    state: function () {
      return { provider: 'mealdb', error: healthy === false ? lastError : '' };
    }
  };
})();
