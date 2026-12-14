/* 计划图谱 —— 功能与交互逐项对齐 MiCo 知识图谱线上实现（wiki 子应用 KnowledgeGraphView）。
 *
 * 入口：PlanGraph.open({ plans, renderMarkdown })
 *   plans         当前计划树（state.plans，只读，不修改）
 *   renderMarkdown  app.js 的 Markdown 渲染器（详情卡片正文用）
 *
 * 与 MiCo 知识图谱的对应关系（行为逐项取自线上 bundle，非截图猜测）：
 *   知识点 → 阶段节点（圆形，类别色 = MiCo 未知类别 hash 色）；
 *   主题   → 计划根节点（方形）；关联 → 父子「阶段」边（曲线 + 箭头）。
 *   搜索   → 画布只显示命中节点（社区散点布局），右键/长按节点「展开/收起」
 *            邻居链（注入节点与关联边、视口守护、收起还原视口）；
 *   筛选   → 级联菜单（时间/类型两个子菜单、激活红点、类型「全部」半选态），
 *            时间档：最近一次/今日/近3天/近7天/全部，默认「全部」（完整计划树）；
 *   详情   → 右侧 300px 面板，内容与「我的计划」卡片一致：标题+类型徽标+关闭、
 *            倒计时状态行（每秒刷新）+完成度百分比、Markdown 正文（加载骨架屏）、
 *            底部完成度进度条 + 起止时间行；打开详情时隐藏缩放控件；再点同一节点收起详情；
 *   刷新   → 重置视图（清搜索/筛选/展开链/选中 + zoomToFit），不重排布局；
 *   状态   → localStorage 持久化（时间档/类型/关键词/详情节点），重开时恢复。
 *   「问知识助手」AI 入口按用户要求不做。
 *
 * 主题：跟随网站浅色系（--bg/--surface/--text/--accent），不沿用 MiCo 深色档；
 * 节点类别色板保留 MiCo 原值；高亮边渐变 / 箭头由站点 --accent 派生（浅调→主题色→深调）。
 *
 * 性能约定（与项目其余模块一致）：
 *   - 本文件按需注入（首次点「图谱」才加载），不随启动解析；
 *   - 力导向收敛、动画落定后 rAF 完全停摆，空闲零 CPU；
 *   - 关闭页面即释放 canvas、监听与帧循环。
 */
(function (root) {
  'use strict';

  if (root.PlanGraph) return;

  /* ---------- 常量 ---------- */

  var THEME_FALLBACK = { background: '#f4efec', text: '#2f2a2c' };
  var TOPIC_COLOR = '#f0883e';   // MiCo topic 色（计划根 = 主题）

  // MiCo 已知实体类别色板（状态名不在其中时走 hash 色，与线上算法一致）。
  var KIND_COLORS = {
    Person: '#4d9fff', Product: '#3fb950', Goal: '#f0883e', Solution: '#a371f7',
    Task: '#e5534b', Organization: '#d29922', Concept: '#2dd4bf',
    Decision: '#f778ba', Event: '#7ee787', Insight: '#ffa657'
  };
  var KIND_LABELS = {
    running: '进行中', open: '不限截止', pending: '未开始',
    overdue: '已超时', done: '已完成'
  };
  var KIND_ORDER = ['running', 'open', 'pending', 'overdue', 'done'];
  // MiCo 标签优先级里的类别权重（U 表）；计划状态类比 Task/Goal 档。
  var KIND_WEIGHT = { running: 1.5, open: 1, pending: 1, overdue: 2, done: 0.6 };

  // 边色：常态 / 淡化（MiCo 灰蓝原值）。高亮渐变 / 箭头在 open 时由 --accent 派生。
  var EDGE_NORMAL = 'rgba(148, 163, 184, 0.35)';
  var EDGE_DIM = 'rgba(148, 163, 184, 0.15)';
  var EDGE_DIM_ARROW = 'rgba(148, 163, 184, 0.28)';
  var EDGE_FROM = { r: 148, g: 163, b: 184, a: 0.35 };

  var FONT = "'MiSans VF', 'PingFang SC', 'Microsoft YaHei', sans-serif";
  var ZOOM_MAX = 6;                 // MiCo maxZoom(6)
  var APPEAR_MS = 260;              // 节点淡入
  var HOVER_MS = 180;               // 悬停光晕 / 边渐变进度
  var NODE_CAP = 3000;              // MiCo 图谱展示数量上限
  var STORAGE_KEY = 'plan_graph_state';

  var TIME_OPTIONS = [
    { value: 'latest', label: '最近一次' },
    { value: 'today', label: '今日' },
    { value: '3d', label: '近3天' },
    { value: '7d', label: '近7天' },
    { value: 'all', label: '全部' }
  ];
  var TIME_MS = { today: 86400000, '3d': 3 * 86400000, '7d': 7 * 86400000 };

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }
  function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
  // MiCo 缓动 O：easeInOutQuad。
  function ease(t) { return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2; }
  function ez(n) { return n >= 3000 ? '3000+' : String(n); }
  function timeLabel(value) {
    for (var i = 0; i < TIME_OPTIONS.length; i += 1) {
      if (TIME_OPTIONS[i].value === value) return TIME_OPTIONS[i].label;
    }
    return '全部';
  }

  // MiCo 未知类别 hash 色：31 进制 hash % 360 → hsl(H, 62%, 55%)。
  function hashColor(name) {
    var t = 0;
    for (var n = 0; n < name.length; n += 1) t = 31 * t + name.charCodeAt(n) | 0;
    return 'hsl(' + (Math.abs(t) % 360) + ', 62%, 55%)';
  }
  function kindColor(kind) {
    var label = KIND_LABELS[kind] || kind;
    return KIND_COLORS[label] || hashColor(label);
  }
  // hsl()/rgb() → rgba()（MiCo z 函数语义，光晕渐变用）。
  function withAlpha(color, a) {
    if (color.charAt(0) === '#') {
      return 'rgba(' + parseInt(color.slice(1, 3), 16) + ', ' +
        parseInt(color.slice(3, 5), 16) + ', ' + parseInt(color.slice(5, 7), 16) + ', ' + a + ')';
    }
    if (color.indexOf('hsl(') === 0) return color.replace('hsl(', 'hsla(').replace(')', ', ' + a + ')');
    if (color.indexOf('rgb(') === 0) return color.replace('rgb(', 'rgba(').replace(')', ', ' + a + ')');
    return color;
  }

  // CSS 颜色（#hex / rgb()）→ {r,g,b}；主题色派生高亮边用。
  function cssColorToRgb(str) {
    str = (str || '').trim();
    var m = /^#([0-9a-f]{6})$/i.exec(str);
    if (m) {
      var v = parseInt(m[1], 16);
      return { r: v >> 16 & 255, g: v >> 8 & 255, b: v & 255 };
    }
    m = /^#([0-9a-f]{3})$/i.exec(str);
    if (m) {
      return {
        r: parseInt(m[1].charAt(0) + m[1].charAt(0), 16),
        g: parseInt(m[1].charAt(1) + m[1].charAt(1), 16),
        b: parseInt(m[1].charAt(2) + m[1].charAt(2), 16)
      };
    }
    m = /^rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/i.exec(str);
    if (m) return { r: +m[1], g: +m[2], b: +m[3] };
    return null;
  }
  function mixRgb(a, b, t) {
    return {
      r: Math.round(a.r + (b.r - a.r) * t),
      g: Math.round(a.g + (b.g - a.g) * t),
      b: Math.round(a.b + (b.b - a.b) * t)
    };
  }
  function rgbHex(c) {
    return '#' + ((1 << 24) + (c.r << 16) + (c.g << 8) + c.b).toString(16).slice(1);
  }

  // MiCo 标签截断：中文计 1、其它计 0.5，超过 8 个单位加省略号。
  function truncate(text, units) {
    var limit = units || 8;
    var width = 0, out = '';
    for (var i = 0; i < text.length; i += 1) {
      var ch = text.charAt(i);
      var code = text.charCodeAt(i);
      width += (code >= 19968 && code <= 40959) ? 1 : 0.5;
      if (width > limit) return out + '…';
      out += ch;
    }
    return out;
  }

  // 节点标题：正文首个非空行，剥掉 Markdown 记号，只留纯文本。
  function nodeTitle(text) {
    var lines = String(text || '').split('\n');
    for (var i = 0; i < lines.length; i += 1) {
      var line = lines[i].trim();
      if (!line) continue;
      line = line
        .replace(/^#{1,6}\s+/, '')
        .replace(/^[-*+]\s+\[[ xX]\]\s*/, '')
        .replace(/^[-*+>\d.]+\s*/, '')
        .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/[*_`~]+/g, '')
        .trim();
      if (line) return line;
    }
    return '';
  }

  // MiCo b()：31 进制 hash + sin PRNG → [-1,1]，散点布局的确定性抖动。
  function jitter(id, seed) {
    var n = 0;
    for (var i = 0; i < id.length; i += 1) n = 31 * n + id.charCodeAt(i) | 0;
    var r = 43758.5453 * Math.sin(9301 * n + 49297 * seed + 233280);
    return (r - Math.floor(r)) * 2 - 1;
  }

  /* ---------- 布局：MiCo 社区环形散点 w() ---------- */

  // 社区（根计划）按规模分 1/2/3 环，环半径 [o, 1.7o, 2.4o]，
  // o = clamp(220, 280, 14√总规模)；社区内节点按 hash 角/径散布，
  // 散点半径 min(60, 8√社区规模)；无有效社区的节点 40*b 抖动。
  function communityLayout(nodes) {
    if (!nodes.length) return [];
    var sizes = new Map();
    nodes.forEach(function (n) {
      if (n.communityId != null && n.communityId !== -1) {
        sizes.set(n.communityId, (sizes.get(n.communityId) || 0) + 1);
      }
    });
    var communities = [];
    sizes.forEach(function (size, cid) {
      if (size >= 2) communities.push({ cid: cid, size: size });
    });
    if (!communities.length) {
      return nodes.map(function (n) { return { x: 40 * jitter(n.id, 3), y: 40 * jitter(n.id, 4) }; });
    }
    var total = communities.reduce(function (s, c) { return s + c.size; }, 0);
    var o = Math.max(220, Math.min(280, 14 * Math.sqrt(Math.max(0, total))));
    var rings = [o, 1.7 * o, 2.4 * o];
    var ringCount = communities.length <= 8 ? 1 : communities.length <= 24 ? 2 : 3;
    var sorted = communities.slice().sort(function (a, b) {
      return b.size !== a.size ? b.size - a.size : a.cid - b.cid;
    });
    var ringOf = new Map();
    var r = sorted.length;
    if (ringCount === 1) {
      sorted.forEach(function (c) { ringOf.set(c.cid, 0); });
    } else if (ringCount === 2) {
      var cut = Math.max(1, Math.floor(r / 3));
      sorted.forEach(function (c, i) { ringOf.set(c.cid, i < cut ? 0 : 1); });
    } else {
      var c0 = Math.max(1, Math.floor(0.2 * r));
      var c1 = Math.max(c0 + 1, Math.floor(0.6 * r));
      sorted.forEach(function (c, i) { ringOf.set(c.cid, i < c0 ? 0 : i < c1 ? 1 : 2); });
    }
    var byRing = new Map();
    communities.forEach(function (c) {
      var ring = ringOf.get(c.cid);
      if (!byRing.has(ring)) byRing.set(ring, []);
      byRing.get(ring).push(c);
    });
    byRing.forEach(function (list) {
      list.sort(function (a, b) { return b.size !== a.size ? b.size - a.size : a.cid - b.cid; });
    });
    var centers = new Map();
    byRing.forEach(function (list, ring) {
      var radius = rings[ring];
      var sum = list.reduce(function (s, c) { return s + Math.sqrt(c.size); }, 0);
      var angle = -Math.PI / 2;
      list.forEach(function (c) {
        var span = Math.sqrt(c.size) / sum * Math.PI * 2;
        var mid = angle + span / 2;
        centers.set(c.cid, { x: radius * Math.cos(mid), y: radius * Math.sin(mid) });
        angle += span;
      });
    });
    var scatter = new Map();
    communities.forEach(function (c) { scatter.set(c.cid, Math.min(60, 8 * Math.sqrt(c.size))); });
    return nodes.map(function (n) {
      var cid = n.communityId;
      var size = cid == null ? 0 : sizes.get(cid) || 0;
      if (cid != null && cid !== -1 && size >= 2) {
        var center = centers.get(cid);
        var rad = scatter.get(cid);
        var ang = jitter(n.id, 1) * Math.PI;
        var dist = Math.abs(jitter(n.id, 2)) * rad;
        return { x: center.x + dist * Math.cos(ang), y: center.y + dist * Math.sin(ang) };
      }
      return { x: 40 * jitter(n.id, 3), y: 40 * jitter(n.id, 4) };
    });
  }

  /* ---------- 数据：计划树 → 图 ---------- */

  // MiCo x()：无向对分组，奇数条居中（…-1,0,1…），偶数条 ±1,±2…；
  // 边 id = src|dst|类型#序号。
  function assignCurves(links) {
    var groups = new Map();
    links.forEach(function (l, i) {
      var s = l.source.id || l.source, t = l.target.id || l.target;
      var key = s < t ? s + '|' + t : t + '|' + s;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(i);
    });
    var seq = new Map();
    groups.forEach(function (idxs) {
      var total = idxs.length;
      idxs.forEach(function (idx, n) {
        var off;
        if (total % 2 === 1) off = n - Math.floor(total / 2);
        else {
          var half = total / 2;
          off = n < half ? n - half : n - half + 1;
        }
        var l = links[idx];
        var s = l.source.id || l.source, t = l.target.id || l.target;
        var d = s + '|' + t + '|' + l.label;
        var u = seq.get(d) || 0;
        seq.set(d, u + 1);
        l.curveOffset = off;
        if (!l.id) l.id = s + '|' + t + '|' + l.label + '#' + u;
      });
    });
  }

  function buildGraph(plans) {
    var nodes = [], links = [];
    var rootIndex = -1;
    (function walk(list, path, parentId, rootId) {
      list.forEach(function (node, i) {
        var p = path.concat(i);
        var id = p.join('.');
        var rid = rootId;
        if (rid === null) { rootIndex += 1; rid = rootIndex; }
        var info = root.PlanRecord.countdownInfo(node);
        var title = nodeTitle(node.text) || '（未填写内容）';
        nodes.push({
          id: id, path: p, node: node,
          title: title, label: truncate(title),
          kind: info.kind, statusText: info.text,
          isRoot: p.length === 1,
          communityId: rid,           // MiCo 社区向心力按 communityId 聚簇
          degree: 0, searchMode: false,
          x: 0, y: 0, vx: 0, vy: 0, fx: null, fy: null,
          appearAt: performance.now()
        });
        if (parentId !== null) links.push({ source: parentId, target: id, label: '阶段' });
        walk(node.children || [], p, id, rid);
      });
    })(plans || [], [], null, null);

    var byId = new Map();
    nodes.forEach(function (n) { byId.set(n.id, n); });
    links.forEach(function (l) {
      l.source = byId.get(l.source);
      l.target = byId.get(l.target);
      l.source.degree += 1;
      l.target.degree += 1;
    });
    assignCurves(links);
    links.forEach(function (l) { l.key = l.source.id + '|' + l.target.id; });

    // 邻接表：展开邻居 / 高亮用。
    var neighbors = new Map();
    nodes.forEach(function (n) { neighbors.set(n.id, new Set()); });
    links.forEach(function (l) {
      neighbors.get(l.source.id).add(l.target.id);
      neighbors.get(l.target.id).add(l.source.id);
    });

    // 社区规模 <2 的节点视为无社区（MiCo：cid=-1）。
    var sizes = new Map();
    nodes.forEach(function (n) { sizes.set(n.communityId, (sizes.get(n.communityId) || 0) + 1); });
    nodes.forEach(function (n) {
      if ((sizes.get(n.communityId) || 0) < 2) n.communityId = -1;
    });

    // 初始布局：MiCo 社区环形散点（非树形放射）。
    var pos = communityLayout(nodes);
    nodes.forEach(function (n, i) { n.x = pos[i].x; n.y = pos[i].y; });

    return {
      nodes: nodes, links: links, byId: byId, neighbors: neighbors,
      roots: rootIndex + 1,
      rootIds: nodes.filter(function (n) { return n.isRoot; }).map(function (n) { return n.id; })
    };
  }

  /* ---------- 力导向模拟（d3-force 语义，MiCo 同参数） ---------- */

  function createSimulation(nodes, links) {
    var n = nodes.length;
    // MiCo：节点数 <100 → -90，<500 → -180，否则 -260；度数越高斥力越大。
    var base = n < 100 ? -90 : n < 500 ? -180 : -260;
    var linkDist = n < 100 ? 70 : n < 500 ? 100 : 130;
    var big = n + links.length > 6000;
    var alpha = 1, alphaMin = 0.001;
    var alphaDecay = big ? 0.035 : 0.022, velocityDecay = big ? 0.42 : 0.32;
    var ticks = 0, maxTicks = big ? 120 : 300;
    var strength = nodes.map(function (nd) {
      return base * (1 + 0.35 * Math.log2(1 + nd.degree));
    });
    // MiCo 社区向心力：每 30 tick 重算社区质心，力度 .03 * alpha²。
    var centroids = new Map();
    function refreshCentroids() {
      var acc = new Map();
      nodes.forEach(function (nd) {
        if (nd.communityId == null || nd.communityId === -1) return;
        var c = acc.get(nd.communityId);
        if (!c) { c = { x: 0, y: 0, n: 0 }; acc.set(nd.communityId, c); }
        c.x += nd.x; c.y += nd.y; c.n += 1;
      });
      centroids = new Map();
      acc.forEach(function (c, id) {
        if (c.n >= 2) centroids.set(id, { x: c.x / c.n, y: c.y / c.n });
      });
    }
    refreshCentroids();

    function tick() {
      alpha += (0 - alpha) * alphaDecay;
      ticks += 1;
      if (ticks % 30 === 0) refreshCentroids();
      var i, j, a, b, dx, dy, d2, d, w, f;
      // 多体斥力（d3 manyBody 语义：v += Δ * strength * alpha / d²，distanceMin 1）。
      var count = Math.min(n, 1500);
      for (i = 0; i < count; i += 1) {
        a = nodes[i];
        for (j = i + 1; j < count; j += 1) {
          b = nodes[j];
          dx = b.x - a.x; dy = b.y - a.y;
          d2 = dx * dx + dy * dy;
          if (d2 < 1) { dx = (Math.random() - 0.5) * 2; dy = (Math.random() - 0.5) * 2; d2 = dx * dx + dy * dy; }
          w = alpha / d2;
          a.vx += dx * strength[j] * w; a.vy += dy * strength[j] * w;
          b.vx -= dx * strength[i] * w; b.vy -= dy * strength[i] * w;
        }
      }
      // 弹簧边：d3 默认 strength 1/min(degree)，bias 按度数占比。
      for (i = 0; i < links.length; i += 1) {
        var l = links[i];
        a = l.source; b = l.target;
        dx = b.x + b.vx - a.x - a.vx;
        dy = b.y + b.vy - a.y - a.vy;
        d = Math.sqrt(dx * dx + dy * dy) || 1;
        f = (d - linkDist) / d * alpha / Math.min(a.degree || 1, b.degree || 1);
        var bias = (a.degree || 1) / ((a.degree || 1) + (b.degree || 1));
        b.vx -= dx * f * bias; b.vy -= dy * f * bias;
        a.vx += dx * f * (1 - bias); a.vy += dy * f * (1 - bias);
      }
      // 轴向弱向心力（MiCo forceX/forceY strength .05）+ 社区聚簇 + 积分。
      var communityK = 0.03 * alpha * alpha;
      for (i = 0; i < n; i += 1) {
        a = nodes[i];
        a.vx += (0 - a.x) * 0.05 * alpha;
        a.vy += (0 - a.y) * 0.05 * alpha;
        var cen = centroids.get(a.communityId);
        if (cen) {
          a.vx += (cen.x - a.x) * communityK;
          a.vy += (cen.y - a.y) * communityK;
        }
        a.vx *= (1 - velocityDecay);
        a.vy *= (1 - velocityDecay);
        if (a.fx !== null) { a.x = a.fx; a.vx = 0; } else a.x += a.vx;
        if (a.fy !== null) { a.y = a.fy; a.vy = 0; } else a.y += a.vy;
      }
    }

    return {
      tick: tick,
      active: function () { return alpha > alphaMin && ticks < maxTicks; },
      reheat: function (value) { alpha = Math.max(alpha, value || 0.3); ticks = 0; },
      stop: function () { alpha = 0; },
      settled: function () { return alpha <= alphaMin || ticks >= maxTicks; }
    };
  }

  // MiCo 收敛后重叠分离：网格邻域 10 轮，半径 = 节点半径 + 3，固定节点不动。
  function separateOverlap(nodes) {
    if (nodes.length < 2) return;
    var radii = nodes.map(function (nd) { return nodeRadius(nd) + 3; });
    var maxR = Math.max.apply(null, radii);
    var cell = 2 * maxR;
    for (var round = 0; round < 10; round += 1) {
      var grid = new Map();
      nodes.forEach(function (nd, i) {
        var key = Math.floor(nd.x / cell) + ',' + Math.floor(nd.y / cell);
        var bucket = grid.get(key);
        if (!bucket) { bucket = []; grid.set(key, bucket); }
        bucket.push(i);
      });
      var moved = 0;
      for (var i = 0; i < nodes.length; i += 1) {
        var a = nodes[i];
        var fixedA = a.fx !== null && a.fy !== null;
        var cx = Math.floor(a.x / cell), cy = Math.floor(a.y / cell);
        for (var gx = -1; gx <= 1; gx += 1) {
          for (var gy = -1; gy <= 1; gy += 1) {
            var bucket = grid.get((cx + gx) + ',' + (cy + gy));
            if (!bucket) continue;
            for (var bi = 0; bi < bucket.length; bi += 1) {
              var j = bucket[bi];
              if (j <= i) continue;
              var b = nodes[j];
              var dx = b.x - a.x, dy = b.y - a.y;
              var dist = Math.hypot(dx, dy);
              var need = radii[i] + radii[j];
              if (dist >= need) continue;
              var ux, uy;
              if (dist < 1e-6) {
                var ang = ((0x9e3779b1 * i + j) % 628) / 100;
                ux = Math.cos(ang); uy = Math.sin(ang);
              } else { ux = dx / dist; uy = dy / dist; }
              var push = (need - dist) * 0.5;
              var fixedB = b.fx !== null && b.fy !== null;
              if (fixedA && fixedB) continue;
              if (fixedA) { b.x += ux * push * 2; b.y += uy * push * 2; moved = Math.max(moved, push * 2); }
              else if (fixedB) { a.x -= ux * push * 2; a.y -= uy * push * 2; moved = Math.max(moved, push * 2); }
              else {
                a.x -= ux * push; a.y -= uy * push;
                b.x += ux * push; b.y += uy * push;
                moved = Math.max(moved, push);
              }
            }
          }
        }
      }
      if (moved < 0.5) break;
    }
  }

  /* ---------- 几何：MiCo 节点半径 / 形状 ---------- */

  // MiCo T()：(6 + min(10, .5*degree))，孤立节点减半（搜索模式不减半）。
  function nodeRadius(n) {
    var r = 6 + Math.min(10, 0.5 * (n.degree || 0));
    if (n.searchMode) return r;
    return (n.degree || 0) === 0 ? 0.5 * r : r;
  }
  // MiCo N()：topic 方形、entity 圆。计划根 = topic，阶段 = entity。
  function nodeShape(n) { return n.isRoot ? 'square' : 'circle'; }

  function shapePath(ctx, n, x, y, r) {
    ctx.beginPath();
    if (nodeShape(n) === 'square') {
      var s = 1.7 * r;
      ctx.rect(x - s / 2, y - s / 2, s, s);
    } else {
      ctx.arc(x, y, r, 0, Math.PI * 2);
    }
  }

  // 射线与目标形状边界交点距离（箭头落点用，MiCo 同语义）。
  function shapeHitDistance(n, r, ux, uy) {
    if (nodeShape(n) === 'circle') return r;
    var half = 1.7 * r / 2;
    var ax = Math.abs(ux), ay = Math.abs(uy);
    if (ax < 1e-6) return half / (ay || 1e-6);
    if (ay < 1e-6) return half / (ax || 1e-6);
    return Math.min(half / ax, half / ay);
  }

  // MiCo Z()：曲线控制点偏移量。
  function curveGeometry(l) {
    var sx = l.source.x, sy = l.source.y, tx = l.target.x, ty = l.target.y;
    var dx = tx - sx, dy = ty - sy;
    var len = Math.hypot(dx, dy) || 1;
    var ux = dx / len, uy = dy / len;
    var off = l.curveOffset || 0;
    var mag = 0;
    if (off !== 0) {
      mag = Math.min(0.12 * len, 26);
      if (len < 60) mag *= 0.5;
      if (Math.abs(off) * mag > 60) mag = 60 / Math.abs(off);
      mag *= off;
    }
    return {
      ux: ux, uy: uy, len: len, mag: mag,
      cpX: (sx + tx) / 2 - uy * mag,
      cpY: (sy + ty) / 2 + ux * mag
    };
  }

  /* ---------- 标签布局引擎（MiCo ee 类同语义） ---------- */

  var PLACEMENTS = ['bottom', 'top', 'right', 'left', 'bottom-right', 'bottom-left', 'top-right', 'top-left'];
  var PLACE_VEC = {
    bottom: [0, 1], top: [0, -1], right: [1, 0], left: [-1, 0],
    'bottom-right': [0.7071, 0.7071], 'bottom-left': [-0.7071, 0.7071],
    'top-right': [0.7071, -0.7071], 'top-left': [-0.7071, -0.7071]
  };

  // MiCo fullscreen 标签分级：阈值除以规模系数 n，末档只给枢纽留标签。
  function labelTiers(count) {
    var scale = Math.min(4, Math.max(1, Math.sqrt(count / 400)));
    var pivot = Math.round(10 * Math.min(2, scale));
    return [
      { minZoom: 2 / scale, minDegree: 0 },
      { minZoom: 1.1 / scale, minDegree: 1 },
      { minZoom: 0.7 / scale, minDegree: 3 },
      { minZoom: 0.4 / scale, minDegree: 5 },
      { minZoom: 0, minDegree: Infinity, pivotOnlyDegree: pivot }
    ];
  }
  function tierAllows(tiers, zoom, degree, highlighted) {
    var tier = null;
    for (var i = 0; i < tiers.length; i += 1) {
      if (zoom >= tiers[i].minZoom) { tier = tiers[i]; break; }
    }
    if (!tier) tier = tiers[tiers.length - 1];
    if (tier.pivotOnlyDegree != null) return highlighted && degree > tier.pivotOnlyDegree;
    return degree >= tier.minDegree || highlighted;
  }

  function labelFontSize(n) { return Math.min(14, 10 + 0.8 * Math.log2(1 + (n.degree || 0))); }

  function createLabelEngine() {
    var lastWinners = new Map();
    // 屏幕空间网格（MiCo Q 类：x/64、y/32）：节点盒 + 已放标签盒的碰撞查询。
    function Grid() { this.buckets = new Map(); }
    Grid.prototype.cells = function (rect) {
      var x0 = Math.floor(rect.left / 64), x1 = Math.floor(rect.right / 64);
      var y0 = Math.floor(rect.top / 32), y1 = Math.floor(rect.bottom / 32);
      var out = [];
      for (var x = x0; x <= x1; x += 1) {
        for (var y = y0; y <= y1; y += 1) out.push(x + ',' + y);
      }
      return out;
    };
    Grid.prototype.insert = function (rect) {
      this.cells(rect).forEach(function (key) {
        var b = this.buckets.get(key);
        if (!b) { b = []; this.buckets.set(key, b); }
        b.push(rect);
      }, this);
    };
    Grid.prototype.overlaps = function (rect) {
      var seen = new Set();
      var cells = this.cells(rect);
      for (var i = 0; i < cells.length; i += 1) {
        var b = this.buckets.get(cells[i]);
        if (!b) continue;
        for (var j = 0; j < b.length; j += 1) {
          var o = b[j];
          if (seen.has(o)) continue;
          seen.add(o);
          if (rect.left < o.right && o.left < rect.right &&
              rect.top < o.bottom && o.top < rect.bottom) return true;
        }
      }
      return false;
    };
    // MiCo totalOverlap：种子节点放不下时选重叠面积最小的方位。
    Grid.prototype.totalOverlap = function (rect) {
      var seen = new Set(), sum = 0;
      this.cells(rect).forEach(function (key) {
        var b = this.buckets.get(key);
        if (!b) return;
        b.forEach(function (o) {
          if (seen.has(o)) return;
          seen.add(o);
          sum += Math.max(0, Math.min(rect.right, o.right) - Math.max(rect.left, o.left)) *
                 Math.max(0, Math.min(rect.bottom, o.bottom) - Math.max(rect.top, o.top));
        });
      }, this);
      return sum;
    };

    function pad(rect, p) {
      return { left: rect.left - p, top: rect.top - p, right: rect.right + p, bottom: rect.bottom + p };
    }

    function labelRect(n, sx, sy, r, placement, fs) {
      var v = PLACE_VEC[placement];
      var gap = 3;
      var x = sx + v[0] * (r + gap);
      var y = sy + v[1] * (r + gap);
      var width = n.labelWidth || (n.labelWidth = measureLabel(n, fs));
      var height = fs * 1.2;
      var left = v[0] > 0.1 ? x : v[0] < -0.1 ? x - width : x - width / 2;
      var top = v[1] > 0.1 ? y : v[1] < -0.1 ? y - height : y - height / 2;
      return { left: left, top: top, right: left + width, bottom: top + height };
    }

    var measureCtx = document.createElement('canvas').getContext('2d');
    function measureLabel(n, fs) {
      measureCtx.font = fs + 'px ' + FONT;
      return measureCtx.measureText(n.label).width;
    }

    return {
      place: function (list, view, ctxState) {
        var grid = new Grid();
        var i, n;
        for (i = 0; i < list.length; i += 1) {
          n = list[i];
          var p = ctxState.toScreen(n.x, n.y);
          var r = nodeRadius(n) * view.zoom;
          grid.insert({ left: p[0] - r, top: p[1] - r, right: p[0] + r, bottom: p[1] + r });
        }
        var hasHl = ctxState.hasHighlight;
        var candidates = [];
        for (i = 0; i < list.length; i += 1) {
          n = list[i];
          var hl = ctxState.isHighlighted(n.id);
          if (!tierAllows(ctxState.tiers, view.zoom, n.degree || 0, hl)) continue;
          if (hasHl && !hl && (n.degree || 0) < 5) continue;   // MiCo：淡化期小节点不留标签
          var hovered = n.id === ctxState.hoverId;
          var seed = ctxState.isSeed(n.id);
          var priority = Math.log2(1 + (n.degree || 0)) * (KIND_WEIGHT[n.kind] || 1) *
            (hovered ? 20 : 1) * (seed ? 15 : 1) * (hl && !seed ? 3 : 1) +
            (lastWinners.has(n.id) ? 5 : 0);
          candidates.push({ node: n, priority: priority, seed: seed, hl: hl });
        }
        candidates.sort(function (a, b) { return b.priority - a.priority; });
        var chosen = [];
        if (candidates.length > 90) {          // MiCo maxLabels 90
          for (i = 0; i < candidates.length; i += 1) {
            var c = candidates[i];
            if (c.seed || c.node.id === ctxState.hoverId || chosen.length < 90) chosen.push(c);
          }
        } else chosen = candidates;

        var out = [], winners = new Map();
        for (i = 0; i < chosen.length; i += 1) {
          var item = chosen[i];
          n = item.node;
          var sp = ctxState.toScreen(n.x, n.y);
          var sr = nodeRadius(n) * view.zoom;
          var fs = labelFontSize(n);
          var placement = null;
          var prev = lastWinners.get(n.id);
          if (prev && !grid.overlaps(pad(labelRect(n, sp[0], sp[1], sr, prev, fs), 2))) placement = prev;
          if (!placement) {
            for (var pi = 0; pi < PLACEMENTS.length; pi += 1) {
              if (!grid.overlaps(pad(labelRect(n, sp[0], sp[1], sr, PLACEMENTS[pi], fs), 2))) {
                placement = PLACEMENTS[pi];
                break;
              }
            }
          }
          // MiCo：种子节点放不下时，选重叠面积最小的方位强制放置。
          if (!placement && item.seed) {
            var best = 'bottom', bestArea = Infinity;
            for (var qi = 0; qi < PLACEMENTS.length; qi += 1) {
              var area = grid.totalOverlap(labelRect(n, sp[0], sp[1], sr, PLACEMENTS[qi], fs));
              if (area < bestArea) { bestArea = area; best = PLACEMENTS[qi]; }
            }
            placement = best;
          }
          if (!placement) continue;
          grid.insert(labelRect(n, sp[0], sp[1], sr, placement, fs));
          winners.set(n.id, placement);
          out.push({ node: n, placement: placement, highlighted: item.hl, sx: sp[0], sy: sp[1], r: sr, fs: fs });
        }
        lastWinners = winners;
        return out;
      }
    };
  }

  /* ---------- 状态持久化（MiCo mico_graph_state 同语义） ---------- */

  function loadState() {
    try {
      var raw = window.localStorage.getItem(STORAGE_KEY);
      if (!raw) return defaultState();
      var s = JSON.parse(raw);
      var validTimes = TIME_OPTIONS.map(function (o) { return o.value; });
      return {
        time: validTimes.indexOf(s.time) >= 0 ? s.time : 'all',
        kinds: Array.isArray(s.kinds) ? s.kinds.filter(function (k) { return KIND_ORDER.indexOf(k) >= 0; }) : null,
        searchKeyword: typeof s.searchKeyword === 'string' ? s.searchKeyword : '',
        detailNodeId: typeof s.detailNodeId === 'string' && s.detailNodeId ? s.detailNodeId : null
      };
    } catch (e) { return defaultState(); }
  }
  function defaultState() {
    return { time: 'all', kinds: null, searchKeyword: '', detailNodeId: null };
  }
  function saveState(s) {
    try { window.localStorage.setItem(STORAGE_KEY, JSON.stringify(s)); } catch (e) { /* 隐私模式等 */ }
  }

  /* ---------- 视图 ---------- */

  function open(opts) {
    if (document.querySelector('.plan-graph-modal')) return null;
    var plans = opts.plans || [];
    var renderMarkdown = opts.renderMarkdown || function () { return Promise.resolve(''); };

    var overlay = document.createElement('div');
    overlay.className = 'expense-modal plan-modal plan-graph-modal';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'plan-graph-title');
    overlay.innerHTML =
      '<div class="expense-sheet plan-sheet plan-graph-sheet">' +
      '<div class="expense-head"><div><p class="eyebrow">计划</p>' +
      '<h2 id="plan-graph-title">计划图谱</h2></div>' +
      '<button type="button" class="expense-close" aria-label="关闭计划图谱">×</button></div>' +
      '<div class="plan-graph-toolbar">' +
      '<button type="button" class="plan-graph-iconbtn" id="plan-graph-filter-btn" aria-label="筛选" aria-expanded="false" title="筛选">' +
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 12H3M3 5h18M9 19H3" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round"/></svg>' +
      '</button>' +
      '<div class="plan-graph-search" id="plan-graph-search-wrap">' +
      '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6.5" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="m16 16 4.5 4.5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>' +
      '<div class="plan-graph-ph" id="plan-graph-ph" aria-hidden="true"><span id="plan-graph-ph-text">输入搜索关键词</span></div>' +
      '<input type="text" id="plan-graph-query" aria-label="搜索节点" autocomplete="off" enterkeyhint="search">' +
      '<button type="button" class="plan-graph-searchbtn" id="plan-graph-searchbtn" aria-label="搜索">搜索</button>' +
      '<div class="plan-graph-results" id="plan-graph-results" hidden></div>' +
      '</div>' +
      '<button type="button" class="plan-graph-iconbtn plan-graph-refresh" id="plan-graph-refresh" aria-label="计划图谱刷新" title="计划图谱刷新">' +
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8M21 3v5h-5" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/></svg></button>' +
      '</div>' +
      '<p class="plan-graph-stats" id="plan-graph-stats" role="status"></p>' +
      '<div class="plan-graph-stage" id="plan-graph-stage">' +
      '<canvas id="plan-graph-canvas" aria-label="计划关系网络图"></canvas>' +
      '<div class="plan-graph-tip" id="plan-graph-tip" hidden></div>' +
      '<div class="plan-graph-detail" id="plan-graph-detail" hidden></div>' +
      '<div class="plan-graph-zoom" id="plan-graph-zoom">' +
      '<button type="button" class="plan-graph-zoombtn" id="plan-graph-pan" aria-label="拖动画布" aria-pressed="true" title="拖动画布">' +
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 11V6a2 2 0 0 0-4 0v5m0-1V4a2 2 0 0 0-4 0v7m0-1.5V6a2 2 0 0 0-4 0v8m12-6a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg></button>' +
      '<span class="plan-graph-zoom-sep" aria-hidden="true"></span>' +
      '<button type="button" class="plan-graph-zoombtn" id="plan-graph-zout" aria-label="缩小" title="缩小">−</button>' +
      '<span class="plan-graph-zoomval" id="plan-graph-zoomval" aria-live="polite">—</span>' +
      '<button type="button" class="plan-graph-zoombtn" id="plan-graph-zin" aria-label="放大" title="放大">＋</button>' +
      '</div>' +
      '<p class="plan-graph-empty" id="plan-graph-empty" hidden></p>' +
      '<div class="plan-graph-toast" id="plan-graph-toast" role="status" hidden></div>' +
      '</div></div></div>';
    document.body.appendChild(overlay);
    document.body.classList.add('modal-open');

    var stage = overlay.querySelector('#plan-graph-stage');
    var canvas = overlay.querySelector('#plan-graph-canvas');
    var ctx = canvas.getContext('2d');
    var tipEl = overlay.querySelector('#plan-graph-tip');
    var detailEl = overlay.querySelector('#plan-graph-detail');
    var statsEl = overlay.querySelector('#plan-graph-stats');
    var emptyEl = overlay.querySelector('#plan-graph-empty');
    var toastEl = overlay.querySelector('#plan-graph-toast');
    var queryEl = overlay.querySelector('#plan-graph-query');
    var phEl = overlay.querySelector('#plan-graph-ph');
    var phTextEl = overlay.querySelector('#plan-graph-ph-text');
    var resultsEl = overlay.querySelector('#plan-graph-results');
    var filterBtn = overlay.querySelector('#plan-graph-filter-btn');
    var zoomWrap = overlay.querySelector('#plan-graph-zoom');
    var zoomValEl = overlay.querySelector('#plan-graph-zoomval');
    var zoutBtn = overlay.querySelector('#plan-graph-zout');
    var zinBtn = overlay.querySelector('#plan-graph-zin');
    var panBtn = overlay.querySelector('#plan-graph-pan');

    // 主题：读网站 CSS 变量（画布底色 / 主文字），与样式表保持一致。
    var css = getComputedStyle(overlay);
    var THEME = {
      background: (css.getPropertyValue('--pg-canvas') || '').trim() || THEME_FALLBACK.background,
      text: (css.getPropertyValue('--pg-text') || '').trim() || THEME_FALLBACK.text
    };

    // 高亮边 / 箭头：由站点主题色派生（打开时读 --pg-accent，用户自定义主题色自动跟随）：
    // 浅调 → 主题色 → 深调三段渐变，箭头用深调，浅底上醒目。
    var accentRgb = cssColorToRgb(css.getPropertyValue('--pg-accent')) || { r: 226, g: 106, b: 141 };
    var EDGE_TO = { r: accentRgb.r, g: accentRgb.g, b: accentRgb.b, a: 1 };
    var EDGE_HL_ARROW = rgbHex(mixRgb(accentRgb, { r: 0, g: 0, b: 0 }, 0.28));
    var EDGE_GRADIENT = [
      { at: 0, color: rgbHex(mixRgb(accentRgb, { r: 255, g: 255, b: 255 }, 0.55)) },
      { at: 0.5, color: rgbHex(accentRgb) },
      { at: 1, color: EDGE_HL_ARROW }
    ];

    var graph = buildGraph(plans);
    var labelEngine = createLabelEngine();

    /* ----- 视图状态 ----- */

    var saved = loadState();
    var filterTime = saved.time;
    // kinds：null = 全部；Set = 勾选的类型（空集 = 全不选）。
    var selectedKinds = saved.kinds ? new Set(saved.kinds) : null;
    var searchQuery = saved.searchKeyword;
    var searchHits = [];            // 命中节点（搜索模式画布只显示这些 + 展开链）
    var searchMode = !!searchQuery;
    var detailNode = null;         // 详情面板（MiCo detailNode）
    var selectedNode = null;       // 选中高亮（MiCo selectedNodeId，背景点击不清）
    var restoreDetailId = saved.detailNodeId;
    var panning = true;

    // 展开链（MiCo chain state 同语义）。
    function newChain() {
      return {
        nodeCache: new Map(), edgeCache: new Map(),
        operations: new Map(), nodeOwners: new Map(), edgeOwners: new Map(),
        activeOperationIds: new Set(), chainSeeds: [],
        visibleInjectedIds: new Set(), hasChain: false, nextOperationId: 0
      };
    }
    var chain = newChain();

    // 视口守护（MiCo：展开前记录视口，收起时若用户未动过则还原）。
    var guard = { prev: null, shrunk: null };

    var viewNodes = [];             // 当前画布节点（搜索模式 = 命中 + 注入）
    var viewLinks = [];
    var sim = null;
    var tiers = labelTiers(graph.nodes.length);

    // 视口状态：world → screen: (p - center) * zoom + size / 2
    var view = { zoom: 1, cx: 0, cy: 0, w: 0, h: 0, dpr: 1 };
    var hoverNode = null;
    var hoverLink = null;
    var tween = null;
    var rafPending = false;
    var destroyed = false;
    var firstFitDone = false;
    var skipFirstFit = false;       // 恢复详情节点时跳过首次 zoomToFit（MiCo tA）
    var engineStopped = false;      // MiCo U：引擎停过一次才启用碰撞标签
    var stableTicks = 0;            // MiCo X：连续 8 tick 位移 <1 才放碰撞标签
    var nodeHoverProg = new Map();
    var linkHoverProg = new Map();
    var lastFrameAt = performance.now();
    var posCache = new Map();       // MiCo el：重建视图时保留节点坐标

    function zoomMin() {
      // MiCo：min(.3, max(.02, minDim / (sqrt(N) * 45 * .9 * 2) * .5))
      var minDim = Math.min(view.w, view.h) || 600;
      return Math.min(0.3, Math.max(0.02, minDim / (Math.sqrt(Math.max(1, viewNodes.length)) * 45 * 0.9 * 2) * 0.5));
    }

    /* ----- 过滤语义 ----- */

    // 「最近一次」= 最近新增的根计划（计划列表末尾）整棵子树。
    function latestRootId() {
      return graph.rootIds.length ? graph.rootIds[graph.rootIds.length - 1] : null;
    }
    function kindVisible(n) {
      return selectedKinds === null || selectedKinds.has(n.kind);
    }
    function timeVisible(n) {
      var t = filterTime;
      if (t === 'all') return true;
      if (t === 'latest') {
        var rid = latestRootId();
        return rid !== null && (n.id === rid || n.id.indexOf(rid + '.') === 0);
      }
      var windowMs = TIME_MS[t];
      var start = n.node.start;
      return !(start !== null && start < Date.now() - windowMs);
    }
    function graphVisible(n) { return kindVisible(n) && timeVisible(n); }

    /* ----- 视图重建 ----- */

    function computeHits() {
      var q = searchQuery.trim().toLowerCase();
      if (!q) return [];
      return graph.nodes.filter(function (n) {
        return graphVisible(n) && n.title.toLowerCase().indexOf(q) >= 0;
      });
    }

    // 搜索模式节点：MiCo searchMode（degree 0、不减半、社区散点布局）。
    function makeSearchNode(src) {
      var n = Object.create(src);
      n.searchMode = true;
      n.degree = 0;
      n.vx = 0; n.vy = 0; n.fx = null; n.fy = null;
      n.appearAt = performance.now();
      return n;
    }

    function rebuildView() {
      // 记录旧坐标（MiCo el 缓存语义）。
      viewNodes.forEach(function (n) { posCache.set(n.id, { x: n.x, y: n.y }); });
      chain = newChain();
      guard.prev = null; guard.shrunk = null;
      if (searchMode) {
        searchHits = computeHits();
        var hits = searchHits.map(makeSearchNode);
        var pos = communityLayout(hits);
        hits.forEach(function (n, i) { n.x = pos[i].x; n.y = pos[i].y; });
        viewNodes = hits;
        viewLinks = [];
      } else {
        viewNodes = graph.nodes.filter(timeVisible);
        viewNodes.forEach(function (n) {
          var c = posCache.get(n.id);
          if (c) { n.x = c.x; n.y = c.y; }
          n.searchMode = false;
          n.vx = 0; n.vy = 0;
          n.appearAt = performance.now();
        });
        viewLinks = graph.links.filter(function (l) {
          return timeVisible(l.source) && timeVisible(l.target);
        });
      }
      tiers = labelTiers(viewNodes.length);
      sim = createSimulation(viewNodes, viewLinks);
      firstFitDone = false;
      engineStopped = false;
      stableTicks = 0;
      // MiCo warmupTicks：大图 12，否则 40。
      var warm = viewNodes.length + viewLinks.length > 6000 ? 12 : 40;
      for (var i = 0; i < warm; i += 1) sim.tick();
      syncStats();
      syncEmpty();
      requestFrame();
    }

    /* ----- 高亮集合（MiCo：展开链种子 + 选中节点；搜索命中本身不高亮） ----- */

    function highlightState() {
      var seeds = new Set(chain.chainSeeds);
      if (!seeds.size && !selectedNode) return null;
      var nodeIds = new Set(seeds);
      var edgeKeys = new Set();
      viewLinks.forEach(function (l) {
        if (seeds.has(l.source.id) && seeds.has(l.target.id)) edgeKeys.add(l.key);
      });
      if (selectedNode) {
        nodeIds.add(selectedNode.id);
        // 选中节点：一跳邻居与关联边一起点亮（主题色渐变边 + 箭头）。
        viewLinks.forEach(function (l) {
          if (l.source.id === selectedNode.id || l.target.id === selectedNode.id) {
            edgeKeys.add(l.key);
            nodeIds.add(l.source.id);
            nodeIds.add(l.target.id);
          }
        });
      }
      return { nodeIds: nodeIds, seedIds: seeds, edgeKeys: edgeKeys };
    }

    /* ----- 帧循环：只在有活儿时跑 ----- */

    function animationsPending() {
      if (sim.active() || tween !== null || !firstFitDone) return true;
      var now = performance.now();
      var i;
      for (i = 0; i < viewNodes.length; i += 1) {
        if (now - viewNodes[i].appearAt < APPEAR_MS) return true;
      }
      var target = hoverNode ? hoverNode.id : null;
      var settled = true;
      nodeHoverProg.forEach(function (v, id) {
        if (id === target ? v < 1 : v > 0) settled = false;
      });
      if (target && !nodeHoverProg.has(target)) settled = false;
      var ltarget = hoverLink ? hoverLink.id : null;
      linkHoverProg.forEach(function (v, key) {
        if (key === ltarget ? v < 1 : v > 0) settled = false;
      });
      if (ltarget && !linkHoverProg.has(ltarget)) settled = false;
      return !settled;
    }

    function requestFrame() {
      if (rafPending || destroyed) return;
      rafPending = true;
      requestAnimationFrame(step);
    }

    function step(now) {
      rafPending = false;
      if (destroyed) return;
      var dt = clamp(now - lastFrameAt, 0, 100);
      lastFrameAt = now;
      if (sim.active()) {
        // MiCo onEngineTick：最大位移 <1 连续 8 tick → 启用碰撞标签。
        var maxMove = 0;
        viewNodes.forEach(function (n) {
          if (n._prevX != null) {
            var d = Math.hypot(n.x - n._prevX, n.y - n._prevY);
            if (d > maxMove) maxMove = d;
          }
          n._prevX = n.x; n._prevY = n.y;
        });
        sim.tick();
        if (maxMove < 1) stableTicks += 1; else stableTicks = 0;
        if (sim.settled() && !firstFitDone) {
          // MiCo onEngineStop：重叠分离 → zoomToFit(800, 60)。
          separateOverlap(viewNodes);
          engineStopped = true;
          stableTicks = 8;
          firstFitDone = true;
          if (!skipFirstFit) zoomToFit(800, 60);
          skipFirstFit = false;
          if (restoreDetailId) {
            var rid = restoreDetailId;
            restoreDetailId = null;
            var rn = findViewNode(rid);
            if (rn) { openDetail(rn); focusNode(rn); }
          }
        }
      }
      if (tween) {
        var t = clamp((now - tween.t0) / tween.dur, 0, 1);
        var e = ease(t);
        view.zoom = tween.from.zoom + (tween.to.zoom - tween.from.zoom) * e;
        view.cx = tween.from.cx + (tween.to.cx - tween.from.cx) * e;
        view.cy = tween.from.cy + (tween.to.cy - tween.from.cy) * e;
        if (t >= 1) tween = null;
        syncZoomUI();
      }
      // 悬停进度（MiCo：每帧 ±dt/180，落定即删）。
      var delta = dt / HOVER_MS;
      var htarget = hoverNode ? hoverNode.id : null;
      if (htarget !== null) {
        nodeHoverProg.set(htarget, Math.min(1, (nodeHoverProg.get(htarget) || 0) + delta));
      }
      nodeHoverProg.forEach(function (v, id) {
        if (id === htarget) return;
        var nv = v - delta;
        if (nv <= 0) nodeHoverProg.delete(id); else nodeHoverProg.set(id, nv);
      });
      var ltarget = hoverLink ? hoverLink.id : null;
      if (ltarget !== null) {
        linkHoverProg.set(ltarget, Math.min(1, (linkHoverProg.get(ltarget) || 0) + delta));
      }
      linkHoverProg.forEach(function (v, key) {
        if (key === ltarget) return;
        var nv = v - delta;
        if (nv <= 0) linkHoverProg.delete(key); else linkHoverProg.set(key, nv);
      });
      draw();
      if (animationsPending()) requestFrame();
    }

    /* ----- 绘制 ----- */

    function toScreen(x, y) {
      return [(x - view.cx) * view.zoom + view.w / 2, (y - view.cy) * view.zoom + view.h / 2];
    }
    function toWorld(sx, sy) {
      return [(sx - view.w / 2) / view.zoom + view.cx, (sy - view.h / 2) / view.zoom + view.cy];
    }
    function onScreen(sx, sy, margin) {
      return sx >= -margin && sx <= view.w + margin && sy >= -margin && sy <= view.h + margin;
    }
    function nodeVisible(n) {
      return kindVisible(n) && (searchMode || timeVisible(n));
    }

    function drawEdge(l, hl) {
      var s = toScreen(l.source.x, l.source.y);
      var t = toScreen(l.target.x, l.target.y);
      if (!onScreen(s[0], s[1], 20) && !onScreen(t[0], t[1], 20)) return;
      var lit = hl !== null && hl.edgeKeys.has(l.key);
      var dimmed = hl !== null && !lit;
      // MiCo：淡化期 hover 进度归零；常态 hover 用渐变叠加（alpha=w）。
      var hoverP = dimmed ? 0 : ease(linkHoverProg.get(l.id) || 0);
      var appear = clamp((performance.now() - Math.max(l.source.appearAt, l.target.appearAt)) / APPEAR_MS, 0, 1);
      var geo = curveGeometry(l);
      var ux = geo.ux, uy = geo.uy;
      if (geo.mag !== 0) {
        var ex = l.target.x - geo.cpX, ey = l.target.y - geo.cpY;
        var el = Math.hypot(ex, ey) || 1;
        ux = ex / el; uy = ey / el;
      }
      var hitR = shapeHitDistance(l.target, nodeRadius(l.target), ux, uy) * view.zoom;
      var arrowSize = (lit ? 6 : 4) * (1 + 0.5 * hoverP);
      var tipX = t[0] - ux * hitR, tipY = t[1] - uy * hitR;
      var endX = tipX - ux * arrowSize * 0.55, endY = tipY - uy * arrowSize * 0.55;
      function path() {
        ctx.beginPath();
        ctx.moveTo(s[0], s[1]);
        if (geo.mag === 0) ctx.lineTo(endX, endY);
        else {
          var cp = toScreen(geo.cpX, geo.cpY);
          ctx.quadraticCurveTo(cp[0], cp[1], endX, endY);
        }
      }
      ctx.globalAlpha = appear;
      ctx.lineWidth = (lit ? 1.8 : 1) + hoverP;
      if (lit) {
        // 光晕底：同色低透明度粗描边，让高亮边在浅底上醒目。
        ctx.save();
        ctx.globalAlpha = appear * 0.22;
        ctx.strokeStyle = EDGE_HL_ARROW;
        ctx.lineWidth = 6 + 2 * hoverP;
        path();
        ctx.stroke();
        ctx.restore();
        var grad = ctx.createLinearGradient(s[0], s[1], endX, endY);
        EDGE_GRADIENT.forEach(function (stop) { grad.addColorStop(stop.at, stop.color); });
        ctx.strokeStyle = grad;
      } else {
        ctx.strokeStyle = dimmed ? EDGE_DIM : EDGE_NORMAL;
      }
      path();
      ctx.stroke();
      // MiCo：非高亮 hover 时叠加一层渐变描边（alpha = 进度）。
      if (!lit && hoverP > 0) {
        ctx.save();
        ctx.globalAlpha = appear * hoverP;
        var hg = ctx.createLinearGradient(s[0], s[1], endX, endY);
        EDGE_GRADIENT.forEach(function (stop) { hg.addColorStop(stop.at, stop.color); });
        ctx.strokeStyle = hg;
        ctx.lineWidth = 1 + hoverP;
        path();
        ctx.stroke();
        ctx.restore();
      }
      // 箭头：高亮主题深调 / 淡化灰 / 常态按 hover 进度从灰蓝渐变到主题色。
      var ang = Math.atan2(uy, ux);
      ctx.beginPath();
      ctx.moveTo(tipX, tipY);
      ctx.lineTo(tipX + Math.cos(ang + Math.PI - Math.PI / 7) * arrowSize,
                 tipY + Math.sin(ang + Math.PI - Math.PI / 7) * arrowSize);
      ctx.lineTo(tipX + Math.cos(ang + Math.PI + Math.PI / 7) * arrowSize,
                 tipY + Math.sin(ang + Math.PI + Math.PI / 7) * arrowSize);
      ctx.closePath();
      ctx.fillStyle = lit ? EDGE_HL_ARROW : dimmed ? EDGE_DIM_ARROW :
        'rgba(' + Math.round(EDGE_FROM.r + (EDGE_TO.r - EDGE_FROM.r) * hoverP) + ', ' +
        Math.round(EDGE_FROM.g + (EDGE_TO.g - EDGE_FROM.g) * hoverP) + ', ' +
        Math.round(EDGE_FROM.b + (EDGE_TO.b - EDGE_FROM.b) * hoverP) + ', ' +
        (EDGE_FROM.a + (EDGE_TO.a - EDGE_FROM.a) * hoverP) + ')';
      ctx.fill();
      ctx.globalAlpha = 1;
    }

    function drawNode(n, hl) {
      var sp = toScreen(n.x, n.y);
      var r = nodeRadius(n) * view.zoom;
      if (!onScreen(sp[0], sp[1], r + 60)) return;
      var isHl = hl !== null && hl.nodeIds.has(n.id);
      var hoverC = ease(nodeHoverProg.get(n.id) || 0);
      var appearN = clamp((performance.now() - n.appearAt) / APPEAR_MS, 0, 1);
      var color = n.isRoot ? TOPIC_COLOR : kindColor(n.kind);
      ctx.globalAlpha = appearN;
      // 光晕：高亮或悬停时 1.6r 径向渐变（MiCo：高亮期 1→1.2 随 hover）。
      if (isHl || hoverC > 0) {
        var glowR = 1.6 * r * (isHl ? 1 + 0.2 * hoverC : 1);
        var intensity = isHl ? 1 : hoverC;
        var glow = ctx.createRadialGradient(sp[0], sp[1], r, sp[0], sp[1], glowR);
        glow.addColorStop(0, withAlpha(color, 0.45 * intensity));
        glow.addColorStop(0.5, withAlpha(color, 0.18 * intensity));
        glow.addColorStop(1, withAlpha(color, 0));
        ctx.beginPath();
        ctx.fillStyle = glow;
        ctx.arc(sp[0], sp[1], glowR, 0, Math.PI * 2);
        ctx.fill();
      }
      var isolated = (n.degree || 0) === 0 && !isHl && !n.searchMode;
      if (hl !== null && !isHl) {
        // 幽灵：底色 + 25% 类别色（孤立 10%）。
        shapePath(ctx, n, sp[0], sp[1], r);
        ctx.fillStyle = THEME.background;
        ctx.fill();
        shapePath(ctx, n, sp[0], sp[1], r);
        ctx.fillStyle = withAlpha(color, isolated ? 0.1 : 0.25);
        ctx.fill();
      } else if (isolated) {
        shapePath(ctx, n, sp[0], sp[1], r);
        ctx.fillStyle = THEME.background;
        ctx.fill();
        shapePath(ctx, n, sp[0], sp[1], r);
        ctx.fillStyle = withAlpha(color, 0.4);
        ctx.fill();
      } else {
        shapePath(ctx, n, sp[0], sp[1], r);
        ctx.fillStyle = color;
        ctx.fill();
      }
      ctx.globalAlpha = 1;
    }

    function drawLabel(item, dimmed) {
      var n = item.node;
      var v = PLACE_VEC[item.placement];
      var lx = item.sx + v[0] * (item.r + 3);
      var ly = item.sy + v[1] * (item.r + 3);
      ctx.font = item.fs + 'px ' + FONT;
      ctx.textAlign = v[0] > 0.1 ? 'left' : v[0] < -0.1 ? 'right' : 'center';
      ctx.textBaseline = v[1] > 0.1 ? 'top' : v[1] < -0.1 ? 'bottom' : 'middle';
      ctx.strokeStyle = THEME.background;
      ctx.lineWidth = 2;
      ctx.strokeText(n.label, lx, ly);
      ctx.globalAlpha = item.highlighted ? 1 : (dimmed ? 0.25 : 0.6);
      ctx.fillStyle = THEME.text;
      ctx.fillText(n.label, lx, ly);
      ctx.globalAlpha = 1;
    }

    function draw() {
      var w = view.w, h = view.h;
      ctx.setTransform(view.dpr, 0, 0, view.dpr, 0, 0);
      ctx.fillStyle = THEME.background;
      ctx.fillRect(0, 0, w, h);
      if (!viewNodes.length) return;
      var hl = highlightState();
      var i, n;
      var visible = viewNodes.filter(nodeVisible);
      var visibleLinks = viewLinks.filter(function (l) {
        return nodeVisible(l.source) && nodeVisible(l.target);
      });

      // ---- 边 ----
      ctx.lineCap = 'round';
      for (i = 0; i < visibleLinks.length; i += 1) drawEdge(visibleLinks[i], hl);

      // ---- 节点 ----
      for (i = 0; i < visible.length; i += 1) drawNode(visible[i], hl);

      // ---- 标签 ----
      ctx.lineJoin = 'round';
      ctx.miterLimit = 2;
      var useEngine = engineStopped && stableTicks >= 8;
      if (!useEngine) {
        // MiCo：布局未稳定时直接在节点下方画分级标签（无碰撞引擎）。
        for (i = 0; i < visible.length; i += 1) {
          n = visible[i];
          var isHl = hl !== null && hl.nodeIds.has(n.id);
          if (!tierAllows(tiers, view.zoom, n.degree || 0, isHl)) continue;
          var sp = toScreen(n.x, n.y);
          drawLabel({
            node: n, placement: 'bottom', highlighted: isHl,
            sx: sp[0], sy: sp[1], r: nodeRadius(n) * view.zoom, fs: labelFontSize(n)
          }, hl !== null && !isHl);
        }
        return;
      }
      var placements = labelEngine.place(visible, view, {
        toScreen: toScreen,
        tiers: tiers,
        hasHighlight: hl !== null,
        isHighlighted: function (id) { return hl !== null && hl.nodeIds.has(id); },
        isSeed: function (id) { return hl !== null && hl.seedIds.has(id); },
        hoverId: hoverNode ? hoverNode.id : null
      });
      // MiCo et()：先画淡化标签，再画高亮标签（高亮压顶）。
      for (i = 0; i < placements.length; i += 1) {
        if (!placements[i].highlighted) drawLabel(placements[i], hl !== null);
      }
      for (i = 0; i < placements.length; i += 1) {
        if (placements[i].highlighted) drawLabel(placements[i], false);
      }
    }

    /* ----- 视口操作 ----- */

    function syncZoomUI() {
      zoomValEl.textContent = Math.round(view.zoom * 100) + '%';
      var lo = zoomMin();
      zoutBtn.disabled = view.zoom <= lo * 1.02;
      zinBtn.disabled = view.zoom >= ZOOM_MAX * 0.98;
      zoutBtn.title = zoutBtn.disabled ? '已缩到最小' : '缩小';
      zinBtn.title = zinBtn.disabled ? '已放到最大' : '放大';
    }

    function animateTo(zoom, cx, cy, ms) {
      tween = {
        t0: performance.now(), dur: ms == null ? 500 : ms,
        from: { zoom: view.zoom, cx: view.cx, cy: view.cy },
        to: { zoom: clamp(zoom, zoomMin(), ZOOM_MAX), cx: cx, cy: cy }
      };
      if (ms === 0) {
        view.zoom = tween.to.zoom; view.cx = tween.to.cx; view.cy = tween.to.cy;
        tween = null;
        syncZoomUI();
      }
      requestFrame();
    }

    function zoomToFit(ms, padding) {
      var list = viewNodes.filter(nodeVisible);
      if (!list.length) return;
      var pad = padding == null ? 60 : padding;
      var x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      list.forEach(function (n) {
        x0 = Math.min(x0, n.x); y0 = Math.min(y0, n.y);
        x1 = Math.max(x1, n.x); y1 = Math.max(y1, n.y);
      });
      var bw = Math.max(x1 - x0, 1), bh = Math.max(y1 - y0, 1);
      var zoom = clamp(Math.min((view.w - pad * 2) / bw, (view.h - pad * 2) / bh), zoomMin(), 2);
      animateTo(zoom, (x0 + x1) / 2, (y0 + y1) / 2, ms);
    }

    // MiCo onNodeClick：无既有高亮时才 centerAt 500ms；与 2 倍差距 >5% 才变焦。
    function focusNode(n, ms) {
      var dur = ms == null ? 500 : ms;
      var targetZoom = Math.abs(view.zoom - 2) / 2 > 0.05 ? 2 : view.zoom;
      animateTo(targetZoom, n.x, n.y, dur);
    }

    function findViewNode(id) {
      for (var i = 0; i < viewNodes.length; i += 1) {
        if (viewNodes[i].id === id) return viewNodes[i];
      }
      return null;
    }

    /* ----- 尺寸 ----- */

    function resize() {
      var rect = stage.getBoundingClientRect();
      view.dpr = Math.min(window.devicePixelRatio || 1, 2.5);
      view.w = Math.max(1, rect.width);
      view.h = Math.max(1, rect.height);
      canvas.width = Math.round(view.w * view.dpr);
      canvas.height = Math.round(view.h * view.dpr);
      canvas.style.width = view.w + 'px';
      canvas.style.height = view.h + 'px';
      syncZoomUI();
      requestFrame();
    }
    var resizeObserver = new ResizeObserver(resize);
    resizeObserver.observe(stage);

    /* ----- 命中检测 ----- */

    function nodeAt(sx, sy) {
      var w = toWorld(sx, sy);
      var best = null, bestD = Infinity;
      for (var i = 0; i < viewNodes.length; i += 1) {
        var n = viewNodes[i];
        if (!nodeVisible(n)) continue;
        var dx = n.x - w[0], dy = n.y - w[1];
        var d = Math.sqrt(dx * dx + dy * dy);
        var hitR = nodeRadius(n) + 4 / view.zoom;
        if (d <= hitR && d < bestD) { best = n; bestD = d; }
      }
      return best;
    }

    // 边命中：采样曲线折线距离（MiCo linkPointerAreaPaint 8px 带宽；淡化边不可悬停）。
    function linkAt(sx, sy) {
      var hl = highlightState();
      var best = null, bestD = 8;
      for (var i = 0; i < viewLinks.length; i += 1) {
        var l = viewLinks[i];
        if (!nodeVisible(l.source) || !nodeVisible(l.target)) continue;
        if (hl !== null && !hl.edgeKeys.has(l.key)) continue;
        var geo = curveGeometry(l);
        var s = toScreen(l.source.x, l.source.y);
        var t = toScreen(l.target.x, l.target.y);
        var cp = geo.mag === 0 ? null : toScreen(geo.cpX, geo.cpY);
        var px = s[0], py = s[1];
        for (var stepI = 1; stepI <= 8; stepI += 1) {
          var u = stepI / 8;
          var qx, qy;
          if (cp) {
            var inv = 1 - u;
            qx = inv * inv * s[0] + 2 * inv * u * cp[0] + u * u * t[0];
            qy = inv * inv * s[1] + 2 * inv * u * cp[1] + u * u * t[1];
          } else {
            qx = s[0] + (t[0] - s[0]) * u;
            qy = s[1] + (t[1] - s[1]) * u;
          }
          var d = distToSegment(sx, sy, px, py, qx, qy);
          if (d < bestD) { bestD = d; best = l; }
          px = qx; py = qy;
        }
      }
      return best;
    }
    function distToSegment(px, py, ax, ay, bx, by) {
      var dx = bx - ax, dy = by - ay;
      var len2 = dx * dx + dy * dy;
      var t = len2 ? clamp(((px - ax) * dx + (py - ay) * dy) / len2, 0, 1) : 0;
      return Math.hypot(px - (ax + dx * t), py - (ay + dy * t));
    }

    /* ----- 悬停卡片（MiCo 液态玻璃） ----- */

    function showTip(n, sx, sy) {
      var meta = (n.isRoot ? '计划' : '阶段') + ' · ' + KIND_LABELS[n.kind];
      tipEl.innerHTML = '<div class="plan-graph-tip-title">' + esc(n.title) + '</div>' +
        '<div class="plan-graph-tip-meta">' + esc(meta) + '</div>';
      placeTip(sx, sy);
    }
    function showLinkTip(l, sx, sy) {
      tipEl.innerHTML = '<div class="plan-graph-tip-title">' +
        esc(truncate(l.source.title, 10)) + ' → ' + esc(truncate(l.target.title, 10)) + '</div>' +
        '<div class="plan-graph-tip-meta">' + esc(l.label) + '</div>';
      placeTip(sx, sy);
    }
    function placeTip(sx, sy) {
      tipEl.hidden = false;
      var tw = tipEl.offsetWidth, th = tipEl.offsetHeight;
      var left = clamp(sx + 14, 8, view.w - tw - 8);
      var top = sy + 16 + th > view.h - 8 ? sy - th - 12 : sy + 16;
      tipEl.style.left = left + 'px';
      tipEl.style.top = Math.max(8, top) + 'px';
    }
    function hideTip() { tipEl.hidden = true; }

    /* ----- 轻提示（MiCo toast 同语义） ----- */

    var toastTimer = null;
    function toast(text, type) {
      toastEl.textContent = text;
      toastEl.dataset.type = type || 'info';
      toastEl.hidden = false;
      clearTimeout(toastTimer);
      toastTimer = setTimeout(function () { toastEl.hidden = true; }, 3000);
    }

    /* ----- 详情卡片（右侧 300px 面板，内容与「我的计划」卡片一致：
       标题+徽标+关闭 / 倒计时+百分比 / 正文 / 进度条 / 时间行） ----- */

    var detailSeq = 0;
    var detailTimer = null;
    function stopDetailTimer() {
      if (detailTimer) { clearInterval(detailTimer); detailTimer = null; }
    }

    function openDetail(n) {
      detailNode = n;
      selectedNode = n;
      var seq = ++detailSeq;
      var node = n.node;
      var timeText = (node.start !== null ? root.PlanRecord.formatTime(node.start) : '未设开始') +
        ' → ' + (node.end !== null ? root.PlanRecord.formatTime(node.end) : '不限截止');
      var info = root.PlanRecord.countdownInfo(node);
      detailEl.innerHTML =
        '<div class="plan-graph-detail-head">' +
        '<div class="plan-graph-detail-titlewrap">' +
        '<h3 class="plan-graph-detail-title">' + esc(n.title) + '</h3>' +
        '<span class="plan-graph-detail-kind">' + (n.isRoot ? '计划' : '阶段') + '</span></div>' +
        '<button type="button" class="plan-graph-detail-close" aria-label="关闭详情">' +
        '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg></button></div>' +
        '<div class="plan-graph-detail-statusrow">' +
        '<span class="plan-graph-detail-cd is-' + info.kind + '" id="plan-graph-detail-cd">' + esc(info.text) + '</span>' +
        '<span class="plan-graph-detail-percent">' + node.progress + '%</span></div>' +
        '<div class="plan-graph-detail-body md-body" id="plan-graph-detail-body">' +
        '<div class="plan-graph-skeleton" aria-label="加载详情中">' +
        '<span style="width:92%"></span><span style="width:84%"></span><span style="width:68%"></span></div>' +
        '</div>' +
        '<div class="plan-graph-detail-bar" aria-hidden="true"><span style="width:' + node.progress + '%"></span></div>' +
        '<p class="plan-graph-detail-time">' + esc(timeText) + '</p>';
      detailEl.hidden = false;
      zoomWrap.hidden = true;          // MiCo：详情打开时隐藏缩放控件
      hideTip();
      // 倒计时与「我的计划」列表同源（countdownInfo），每秒刷新；关闭详情即停。
      stopDetailTimer();
      var cdEl = detailEl.querySelector('#plan-graph-detail-cd');
      detailTimer = setInterval(function () {
        var cur = root.PlanRecord.countdownInfo(node);
        cdEl.textContent = cur.text;
        cdEl.className = 'plan-graph-detail-cd is-' + cur.kind;
      }, 1000);
      var bodyEl = detailEl.querySelector('#plan-graph-detail-body');
      if ((node.text || '').trim()) {
        renderMarkdown(node.text).then(function (html) {
          if (seq !== detailSeq || !detailEl.isConnected) return;
          bodyEl.innerHTML = html;
        });
      } else {
        bodyEl.innerHTML = '<p class="plan-graph-detail-empty">该节点暂无内容</p>';
      }
      persist();
      requestFrame();
    }

    function closeDetail() {
      detailNode = null;
      selectedNode = null;
      detailSeq += 1;
      stopDetailTimer();
      detailEl.hidden = true;
      zoomWrap.hidden = false;
      persist();
      requestFrame();
    }

    // MiCo onBackgroundClick：只关面板，选中高亮保留。
    function hideDetailPanel() {
      detailNode = null;
      detailSeq += 1;
      stopDetailTimer();
      detailEl.hidden = true;
      zoomWrap.hidden = false;
      persist();
      requestFrame();
    }

    detailEl.addEventListener('click', function (event) {
      if (event.target.closest('.plan-graph-detail-close')) closeDetail();
    });
    detailEl.addEventListener('pointerdown', function (event) { event.stopPropagation(); });
    detailEl.addEventListener('wheel', function (event) { event.stopPropagation(); }, { passive: true });

    /* ----- 统计行（MiCo 文案结构） ----- */

    function syncStats() {
      if (searchMode) {
        var text = '搜索到 ' + ez(searchHits.length) + ' 个与「' + searchQuery + '」相关的节点';
        if (chain.hasChain) {
          text += '，已展开 ' + chain.visibleInjectedIds.size + ' 个节点，' + chain.edgeCache.size + ' 条关联';
        }
        statsEl.textContent = text;
        return;
      }
      var list = graph.nodes.filter(graphVisible);
      var linkCount = graph.links.filter(function (l) {
        return graphVisible(l.source) && graphVisible(l.target);
      }).length;
      var rootCount = list.filter(function (n) { return n.isRoot; }).length;
      var t = filterTime;
      if (t === 'latest') {
        statsEl.textContent = '最近一次新增：' + rootCount + ' 个计划，' + list.length + ' 个节点，' + linkCount + ' 条关联';
      } else if (t === 'all') {
        statsEl.textContent = '全部计划图谱：' + rootCount + ' 个计划，' + list.length + ' 个节点，' + linkCount + ' 条关联';
      } else {
        statsEl.textContent = timeLabel(t) + '新增：' + rootCount + ' 个计划，' + list.length + ' 个节点，' + linkCount + ' 条关联';
      }
    }

    function syncEmpty() {
      var visible = viewNodes.filter(nodeVisible);
      var text = '';
      if (searchMode) {
        if (!searchHits.length) text = '没有匹配「' + searchQuery + '」的节点，换个关键词或调整筛选试试';
      } else if (!graph.nodes.length) {
        text = '当前还没有计划数据。先新建一个计划，再回来看它的图谱。';
      } else if (!viewNodes.filter(timeVisible).length) {
        text = filterTime === 'latest' ? '最近一次暂无新增计划' : '当前时间范围内没有计划，试试放宽时间档';
      } else if (!visible.length) {
        text = '当前时间范围内没有勾选类型的节点，试试放宽时间档或勾选更多类型';
      }
      emptyEl.textContent = text;
      emptyEl.hidden = !text;
    }

    /* ----- 状态持久化 ----- */

    function persist() {
      saveState({
        time: filterTime,
        kinds: selectedKinds ? Array.from(selectedKinds) : null,
        searchKeyword: searchQuery,
        detailNodeId: detailNode ? detailNode.id : null
      });
    }

    /* ----- 搜索（MiCo：300ms 防抖；画布只显示命中；热词轮播 placeholder） ----- */

    var searchTimer = null;
    var resultsOpen = false;

    // 热词：非根节点按度数（pageRank 类比）取前 10，去重。
    var placeholderWords = (function () {
      var seen = new Set(), out = [];
      graph.nodes.filter(function (n) { return !n.isRoot && n.title.trim(); })
        .sort(function (a, b) { return (b.degree || 0) - (a.degree || 0); })
        .forEach(function (n) {
          var t = n.title.trim();
          if (!seen.has(t)) { seen.add(t); out.push(t); }
        });
      return out.slice(0, 10);
    })();
    var phIndex = 0;
    var phTimer = null;

    function syncPlaceholder() {
      var empty = !queryEl.value;
      phEl.hidden = !empty;
      if (!empty) return;
      phTextEl.textContent = placeholderWords.length ? placeholderWords[phIndex] : '输入搜索关键词';
      if (placeholderWords.length) {
        phTextEl.classList.remove('is-slide');
        void phTextEl.offsetWidth;
        phTextEl.classList.add('is-slide');
      }
    }
    function startPhRotation() {
      stopPhRotation();
      if (!placeholderWords.length) return;
      phTimer = setInterval(function () {
        if (queryEl.value) return;
        phIndex = (phIndex + 1) % placeholderWords.length;
        syncPlaceholder();
      }, 2000);
    }
    function stopPhRotation() { clearInterval(phTimer); phTimer = null; }

    function runSearch() {
      var q = queryEl.value.trim();
      var changed = q !== searchQuery;
      searchQuery = q;
      searchMode = !!q;
      if (changed) {
        // MiCo：关键词/筛选变化 → 清空选中与展开链。
        closeDetail();
        rebuildView();
      }
      renderResults();
      syncStats();
      syncEmpty();
      persist();
      requestFrame();
    }

    function renderResults() {
      if (!resultsOpen || !searchQuery) { resultsEl.hidden = true; return; }
      var hits = searchHits.slice(0, 50);
      if (!hits.length) {
        resultsEl.innerHTML = '<p class="plan-graph-results-empty">无匹配结果</p>';
      } else {
        resultsEl.innerHTML = hits.map(function (n) {
          return '<button type="button" class="plan-graph-result" data-node="' + esc(n.id) + '">' +
            '<span>' + esc(n.title) + '</span><em>' + esc(KIND_LABELS[n.kind]) + '</em></button>';
        }).join('');
      }
      resultsEl.hidden = false;
    }

    function submitSearch() {
      // MiCo F()：空输入且有热词 → 填入当前热词；否则立即搜索并打开下拉。
      if (!queryEl.value.trim() && placeholderWords.length) {
        queryEl.value = placeholderWords[phIndex];
        syncPlaceholder();
      }
      clearTimeout(searchTimer);
      resultsOpen = true;
      runSearch();
      queryEl.focus();
    }

    queryEl.addEventListener('input', function () {
      syncPlaceholder();
      resultsOpen = true;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(runSearch, 300);
    });
    queryEl.addEventListener('focus', function () {
      resultsOpen = true;
      renderResults();
    });
    queryEl.addEventListener('keydown', function (event) {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Enter') {
        event.preventDefault();
        submitSearch();
      }
    });
    overlay.querySelector('#plan-graph-searchbtn').addEventListener('click', submitSearch);
    resultsEl.addEventListener('click', function (event) {
      var item = event.target.closest('.plan-graph-result');
      if (!item) return;
      var id = item.dataset.node;
      var n = findViewNode(id);
      if (!n) return;
      resultsOpen = false;
      resultsEl.hidden = true;
      queryEl.value = n.title;
      syncPlaceholder();
      // MiCo onSelect：聚焦 + 打开详情（不改变命中集合）。
      openDetail(n);
      focusNode(n);
      queryEl.focus();
    });
    resultsEl.addEventListener('pointerdown', function (event) { event.stopPropagation(); });
    resultsEl.addEventListener('wheel', function (event) { event.stopPropagation(); }, { passive: true });

    function onDocPointerDown(event) {
      if (!resultsEl.hidden && !event.target.closest('#plan-graph-search-wrap')) {
        resultsOpen = false;
        resultsEl.hidden = true;
      }
      if (filterPanel && !event.target.closest('.plan-graph-filter-panel') &&
          !event.target.closest('#plan-graph-filter-btn')) closeFilter();
      if (ctxMenu && !event.target.closest('.plan-graph-ctxmenu')) closeCtxMenu();
    }
    var onDocPointerDownGuarded = LifeOutside.guard(onDocPointerDown);
    document.addEventListener('pointerdown', onDocPointerDownGuarded, true);

    /* ----- 筛选：级联菜单（MiCo eO：时间/类型两个子菜单） ----- */

    var filterPanel = null;      // 主菜单元素
    var filterSub = null;        // 子菜单元素
    var filterSubMode = null;    // 'time' | 'type' | null

    function allKindsChecked() {
      return selectedKinds === null ||
        KIND_ORDER.every(function (k) { return selectedKinds.has(k); });
    }
    function filterActive() {
      // 默认 all → 不亮红点；任一非 all 时间档或类型部分勾选才亮。
      return filterTime !== 'all' || !allKindsChecked();
    }
    function syncFilterBtn() {
      var active = filterActive();
      filterBtn.classList.toggle('is-active', active);
      filterBtn.innerHTML = active
        ? '<svg viewBox="0 0 16 17" aria-hidden="true"><path d="M9.0555 14.9307V10.1064C9.05555 9.46612 9.38942 8.87227 9.93646 8.53944L11.5365 7.56551C11.9327 7.32448 12.1747 6.89437 12.1747 6.43064V4.0182C12.1747 3.80857 12.0047 3.63857 11.7951 3.63857H4.20375C3.99412 3.63857 3.82412 3.80857 3.82412 4.0182V6.45937C3.82415 6.91219 4.05501 7.33397 4.43634 7.57817L5.9425 8.54253C6.46914 8.87979 6.78762 9.46223 6.78762 10.0876V13.5073C6.78762 13.8218 6.53278 14.0766 6.21834 14.0766C5.90391 14.0766 5.64905 13.8218 5.64905 13.5073V10.0876C5.64905 9.85041 5.52816 9.62957 5.32842 9.50164L3.82227 8.53697C3.11405 8.08344 2.68558 7.30036 2.68555 6.45937V4.0182C2.68555 3.17969 3.36523 2.5 4.20375 2.5H11.7951C12.6336 2.5 13.3133 3.17969 13.3133 4.0182V6.43064C13.3133 7.29182 12.8643 8.09087 12.1287 8.53852L10.5283 9.51214C10.3208 9.63837 10.1941 9.8636 10.1941 10.1064V14.9307C10.1941 15.2451 9.9392 15.5 9.62479 15.5C9.31035 15.5 9.0555 15.2452 9.0555 14.9307Z" fill="currentColor"/><circle cx="13" cy="3" r="2.7" fill="#d64545" stroke="var(--pg-surface)" stroke-width="0.6"/></svg>'
        : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 12H3M3 5h18M9 19H3" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round"/></svg>';
    }

    function kindCounts() {
      var counts = {};
      graph.nodes.forEach(function (n) {
        if (timeVisible(n)) counts[n.kind] = (counts[n.kind] || 0) + 1;
      });
      return counts;
    }

    function menuRow(label, opts) {
      // opts: { checked, indeterminate, dot, count, active, chevron, value, kind }
      var attrs = opts.value != null ? ' data-value="' + esc(opts.value) + '"' :
        opts.kind != null ? ' data-kind="' + esc(opts.kind) + '"' : ' data-all';
      return '<button type="button" class="plan-graph-menurow"' + attrs +
        (opts.checked != null ? ' aria-checked="' + (opts.indeterminate ? 'mixed' : opts.checked ? 'true' : 'false') + '" role="menuitemcheckbox"' : ' role="menuitem"') +
        (opts.chevron ? ' aria-expanded="' + (opts.expanded ? 'true' : 'false') + '"' : '') + '>' +
        (opts.dot ? '<i class="plan-graph-menudot" style="background:' + opts.dot + '"></i>' : '') +
        '<span>' + esc(label) + '</span>' +
        (opts.active ? '<b class="plan-graph-menuflag" aria-hidden="true"></b>' : '') +
        (opts.count != null ? '<em>' + opts.count + '</em>' : '') +
        (opts.checked != null
          ? '<u class="plan-graph-menucheck' + (opts.checked ? ' is-on' : '') + (opts.indeterminate ? ' is-mixed' : '') + '" aria-hidden="true">' +
            (opts.indeterminate ? '<svg viewBox="0 0 12 12"><path d="M2.5 6h7" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>'
              : opts.checked ? '<svg viewBox="0 0 12 12"><path d="m2.5 6.2 2.4 2.4 4.6-5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>' : '') +
            '</u>'
          : '') +
        (opts.chevron ? '<svg class="plan-graph-menuarrow" viewBox="0 0 24 24" aria-hidden="true"><path d="m9 6 6 6-6 6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>' : '') +
        '</button>';
    }

    function renderFilterMenu() {
      if (!filterPanel) return;
      var timeActive = filterTime !== 'all';
      var typeActive = selectedKinds !== null && !allKindsChecked();
      filterPanel.innerHTML =
        menuRow('时间', { active: timeActive, chevron: true, expanded: filterSubMode === 'time', value: 'menu-time' }) +
        menuRow('类型', { active: typeActive, chevron: true, expanded: filterSubMode === 'type', value: 'menu-type' });
      renderFilterSub();
    }

    function renderFilterSub() {
      if (filterSub) { filterSub.remove(); filterSub = null; }
      if (!filterPanel || !filterSubMode) return;
      filterSub = document.createElement('div');
      filterSub.className = 'plan-graph-filter-panel plan-graph-filter-sub';
      if (filterSubMode === 'time') {
        filterSub.innerHTML = TIME_OPTIONS.map(function (opt) {
          return menuRow(opt.label, { checked: filterTime === opt.value, value: opt.value });
        }).join('');
        filterSub.style.width = '120px';
      } else {
        var counts = kindCounts();
        var rows = KIND_ORDER.map(function (k) {
          return menuRow(KIND_LABELS[k], {
            checked: selectedKinds === null || selectedKinds.has(k),
            dot: kindColor(k), count: counts[k] || 0, kind: k
          });
        }).join('');
        var all = allKindsChecked();
        var mixed = selectedKinds !== null && selectedKinds.size > 0 && !all;
        filterSub.innerHTML = '<div class="plan-graph-filter-list">' + rows + '</div>' +
          '<div class="plan-graph-filter-divider" aria-hidden="true"></div>' +
          menuRow('全部', { checked: all, indeterminate: mixed });
        filterSub.style.width = '160px';
      }
      overlay.appendChild(filterSub);
      positionFilterMenus();
    }

    function positionFilterMenus() {
      if (!filterPanel) return;
      // 菜单挂在 fixed 全屏 overlay 上：直接用视口坐标（MiCo createPortal 同语义）。
      var rect = filterBtn.getBoundingClientRect();
      var left = rect.left;
      var top = rect.bottom + 6;
      var subWidth = filterSubMode === 'type' ? 160 : 120;
      var total = 120 + (filterSubMode ? 4 + subWidth : 0);
      // MiCo：右侧放不下时整体贴按钮右缘，再夹进视口。
      if (rect.left + total > window.innerWidth - 8) left = rect.right - total;
      left = clamp(left, 8, Math.max(8, window.innerWidth - 8 - total));
      filterPanel.style.left = left + 'px';
      filterPanel.style.top = top + 'px';
      if (filterSub) {
        filterSub.style.left = (left + 124) + 'px';
        filterSub.style.top = top + 'px';
      }
    }

    function openFilter() {
      closeFilter();
      filterPanel = document.createElement('div');
      filterPanel.className = 'plan-graph-filter-panel';
      filterPanel.style.width = '120px';
      overlay.appendChild(filterPanel);
      filterBtn.setAttribute('aria-expanded', 'true');
      renderFilterMenu();
      positionFilterMenus();
    }
    function closeFilter() {
      if (filterPanel) { filterPanel.remove(); filterPanel = null; }
      if (filterSub) { filterSub.remove(); filterSub = null; }
      filterSubMode = null;
      filterBtn.setAttribute('aria-expanded', 'false');
    }

    function applyFilterChange() {
      // MiCo：筛选变化 → 无条件清空选中与展开链。
      closeDetail();
      // MiCo：筛选变化 → 清空选中与展开链；类型隐藏可能打断展开链。
      if (searchMode) {
        rebuildView();
        renderResults();
      } else {
        chain = newChain();
        guard.prev = null; guard.shrunk = null;
      }
      syncFilterBtn();
      syncStats();
      syncEmpty();
      persist();
      requestFrame();
    }

    filterBtn.addEventListener('click', function () {
      if (filterPanel) closeFilter(); else openFilter();
    });

    function onFilterClick(event) {
      var row = event.target.closest('.plan-graph-menurow');
      if (!row) return;
      if (row.dataset.value === 'menu-time' || row.dataset.value === 'menu-type') {
        var mode = row.dataset.value === 'menu-time' ? 'time' : 'type';
        filterSubMode = filterSubMode === mode ? null : mode;
        renderFilterMenu();
        return;
      }
      if (row.dataset.value != null) {
        // 时间档。
        filterTime = row.dataset.value;
        renderFilterMenu();
        applyFilterChange();
        return;
      }
      if (row.hasAttribute('data-all')) {
        selectedKinds = allKindsChecked() ? new Set() : null;
        renderFilterSub();
        applyFilterChange();
        return;
      }
      if (row.dataset.kind) {
        var set = new Set(selectedKinds === null ? KIND_ORDER : selectedKinds);
        if (set.has(row.dataset.kind)) set.delete(row.dataset.kind); else set.add(row.dataset.kind);
        selectedKinds = set;
        renderFilterSub();
        applyFilterChange();
      }
    }
    overlay.addEventListener('click', function (event) {
      if (event.target.closest('.plan-graph-filter-panel')) onFilterClick(event);
    });

    /* ----- 展开链（MiCo：右键展开/收起邻居，注入节点与关联边） ----- */

    // MiCo：注入节点围绕种子按 hash 角散布，半径 60 + 3*min(count,24)。
    function placeInjected(list, seed) {
      var r = list.length;
      list.forEach(function (n, l) {
        var o = 0;
        for (var e = 0; e < n.id.length; e += 1) o = (31 * o + n.id.charCodeAt(e)) >>> 0;
        var ang = o % 360 / 360 * Math.PI * 2;
        var rad = 60 + 3 * Math.min(r, 24);
        n.x = seed.x + Math.cos(ang) * rad;
        n.y = seed.y + Math.sin(ang) * rad;
        n.vx = 0; n.vy = 0;
      });
    }

    // 视口守护（MiCo o.guardExpansion）：注入后若超出 48px 边距则缩小视口罩住。
    function guardExpansion(injected, seed) {
      var margin = 48;
      var pts = [seed].concat(injected);
      var x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      pts.forEach(function (n) {
        var p = toScreen(n.x, n.y);
        x0 = Math.min(x0, p[0]); y0 = Math.min(y0, p[1]);
        x1 = Math.max(x1, p[0]); y1 = Math.max(y1, p[1]);
      });
      if (x0 >= margin && y0 >= margin && x1 <= view.w - margin && y1 <= view.h - margin) return;
      // 世界包围盒 → 目标缩放（不低于当前一半，也不低于 minZoom）。
      var wx0 = Infinity, wy0 = Infinity, wx1 = -Infinity, wy1 = -Infinity;
      pts.forEach(function (n) {
        wx0 = Math.min(wx0, n.x); wy0 = Math.min(wy0, n.y);
        wx1 = Math.max(wx1, n.x); wy1 = Math.max(wy1, n.y);
      });
      var bw = (wx1 - wx0) * view.zoom, bh = (wy1 - wy0) * view.zoom;
      var fw = view.w - 2 * margin, fh = view.h - 2 * margin;
      if (fw <= 0 || fh <= 0) return;
      var lo = Math.max(zoomMin(), 0.5 * view.zoom);
      var target = Math.max(lo, Math.min(view.zoom * (fw / Math.max(1, bw)), view.zoom * (fh / Math.max(1, bh))));
      if (target >= view.zoom) return;
      var sp = toScreen(seed.x, seed.y);
      var cx = seed.x - (sp[0] - view.w / 2) / target;
      var cy = seed.y - (sp[1] - view.h / 2) / target;
      if (!guard.prev) guard.prev = { zoom: view.zoom, cx: view.cx, cy: view.cy };
      guard.shrunk = { zoom: target, cx: cx, cy: cy };
      animateTo(target, cx, cy, 500);
    }

    function markUserTouch() { guard.prev = null; guard.shrunk = null; }

    // MiCo restoreIfRestorable：收起后用户没动过视口 → 还原展开前视口。
    function restoreViewport() {
      var prev = guard.prev, shrunk = guard.shrunk;
      if (!prev) return;
      if (shrunk && (Math.abs(view.zoom - shrunk.zoom) > 0.001 ||
          Math.hypot(view.cx - shrunk.cx, view.cy - shrunk.cy) > 1)) {
        guard.prev = null; guard.shrunk = null;
        return;
      }
      animateTo(prev.zoom, prev.cx, prev.cy, 500);
      guard.prev = null; guard.shrunk = null;
    }

    function expandNode(seed) {
      if (!searchMode || chain.activeOperationIds.size &&
          Array.from(chain.activeOperationIds).some(function (opId) {
            return chain.operations.get(opId).seedId === seed.id;
          })) return;
      var room = NODE_CAP - viewNodes.length;
      if (room <= 0) { toast('图谱展示数量已达上限，请先收起其他节点再尝试展开', 'error'); return; }
      var visibleIds = new Set(viewNodes.map(function (n) { return n.id; }));
      var neighborIds = Array.from(graph.neighbors.get(seed.id) || [])
        .filter(function (id) { return !visibleIds.has(id) && graphVisible(graph.byId.get(id)); });
      var injectIds = neighborIds.slice(0, room);
      var capped = neighborIds.length > injectIds.length;
      if (!injectIds.length) {
        if (!neighborIds.length) toast('该节点暂无相邻节点');
        return;
      }
      var injectNodes = injectIds.map(function (id) {
        var cached = chain.nodeCache.get(id);
        if (cached) return cached;
        var n = makeSearchNode(graph.byId.get(id));
        n.degree = 1;
        return n;
      });
      placeInjected(injectNodes.filter(function (n) { return !visibleIds.has(n.id); }), seed);
      injectNodes.forEach(function (n) { chain.nodeCache.set(n.id, n); });
      var newIds = new Set(injectIds);
      var allIds = new Set(visibleIds);
      injectIds.forEach(function (id) { allIds.add(id); });
      // 注入边：两端可见且至少一端是本次注入节点（MiCo injectLinks 语义）。
      var existingKeys = new Set(viewLinks.map(function (l) { return l.id; }));
      var injectLinks = graph.links.filter(function (l) {
        return allIds.has(l.source.id) && allIds.has(l.target.id) &&
          (newIds.has(l.source.id) || newIds.has(l.target.id)) && !existingKeys.has(l.id);
      }).map(function (l) {
        return { source: findViewNode(l.source.id) || chain.nodeCache.get(l.source.id),
                 target: findViewNode(l.target.id) || chain.nodeCache.get(l.target.id),
                 label: l.label, id: l.id, key: l.key, curveOffset: 0 };
      });
      var opId = 'op-' + (++chain.nextOperationId);
      var opNodeIds = new Set([seed.id]);
      injectIds.forEach(function (id) { opNodeIds.add(id); });
      var opEdgeIds = new Set(injectLinks.map(function (l) { return l.id; }));
      // MiCo parentOperationId：种子本身是注入节点时，挂到拥有其关联边的既有操作下。
      var parentId = null;
      chain.activeOperationIds.forEach(function (id) {
        if (parentId) return;
        var other = chain.operations.get(id);
        other.edgeIds.forEach(function (eid) {
          var e = chain.edgeCache.get(eid);
          if (e && (e.source.id === seed.id || e.target.id === seed.id)) parentId = id;
        });
      });
      var op = { id: opId, seedId: seed.id, parentOperationId: parentId, nodeIds: opNodeIds, edgeIds: opEdgeIds };
      chain.operations.set(opId, op);
      chain.activeOperationIds.add(opId);
      opNodeIds.forEach(function (id) {
        if (!chain.nodeOwners.has(id)) chain.nodeOwners.set(id, new Set());
        chain.nodeOwners.get(id).add(opId);
      });
      opEdgeIds.forEach(function (id) {
        if (!chain.edgeOwners.has(id)) chain.edgeOwners.set(id, new Set());
        chain.edgeOwners.get(id).add(opId);
      });
      injectLinks.forEach(function (l) { chain.edgeCache.set(l.id, l); });
      injectNodes.forEach(function (n) { chain.visibleInjectedIds.add(n.id); });
      chain.chainSeeds.push(seed.id);
      chain.hasChain = true;
      viewNodes = viewNodes.concat(injectNodes);
      viewLinks = viewLinks.concat(injectLinks);
      // 重算受影响无向对的曲率（MiCo：平行边交替 ±）。
      assignCurves(viewLinks);
      sim = createSimulation(viewNodes, viewLinks);
      sim.reheat(0.5);
      engineStopped = false;
      stableTicks = 0;
      // MiCo：种子固定 600ms，让注入节点先散开。
      var ofx = seed.fx, ofy = seed.fy;
      seed.fx = seed.x; seed.fy = seed.y;
      setTimeout(function () {
        if (destroyed) return;
        if (seed.fx === seed.x) seed.fx = ofx == null ? null : ofx;
        if (seed.fy === seed.y) seed.fy = ofy == null ? null : ofy;
        sim.reheat(0.3);
        requestFrame();
      }, 600);
      guardExpansion(injectNodes, seed);
      if (capped) {
        toast('该节点共有 ' + neighborIds.length + ' 个相邻节点，图谱展示数量已达上限，仅展示其中 ' + injectIds.length + ' 个', 'warn');
      }
      syncStats();
      requestFrame();
    }

    function collapseNode(seed) {
      var opId = null;
      chain.activeOperationIds.forEach(function (id) {
        if (chain.operations.get(id).seedId === seed.id) opId = id;
      });
      if (!opId) return;
      // MiCo：收起操作及其子操作（级联），再按 owner 重建可见集合。
      var stack = [opId];
      while (stack.length) {
        var cur = stack.pop();
        var op = chain.operations.get(cur);
        if (!op) continue;
        chain.activeOperationIds.delete(cur);
        chain.operations.delete(cur);
        op.nodeIds.forEach(function (id) {
          var owners = chain.nodeOwners.get(id);
          if (owners) { owners.delete(cur); if (!owners.size) chain.nodeOwners.delete(id); }
        });
        op.edgeIds.forEach(function (id) {
          var owners = chain.edgeOwners.get(id);
          if (owners) { owners.delete(cur); if (!owners.size) chain.edgeOwners.delete(id); }
        });
        chain.operations.forEach(function (other) {
          if (other.parentOperationId === cur) stack.push(other.id);
        });
      }
      // MiCo e7()：无 owner 的注入边从缓存删除；可见注入节点按剩余 owner 重建。
      Array.from(chain.edgeCache.keys()).forEach(function (id) {
        if (!chain.edgeOwners.has(id)) chain.edgeCache.delete(id);
      });
      chain.visibleInjectedIds = new Set();
      chain.nodeOwners.forEach(function (owners, id) {
        if (chain.nodeCache.has(id)) chain.visibleInjectedIds.add(id);
      });
      chain.chainSeeds = [];
      chain.activeOperationIds.forEach(function (id) {
        chain.chainSeeds.push(chain.operations.get(id).seedId);
      });
      chain.hasChain = chain.activeOperationIds.size > 0;
      viewNodes = viewNodes.filter(function (n) {
        return !chain.nodeCache.has(n.id) || chain.visibleInjectedIds.has(n.id);
      });
      viewLinks = viewLinks.filter(function (l) { return chain.edgeCache.has(l.id); });
      if (detailNode && !findViewNode(detailNode.id)) closeDetail();
      sim = createSimulation(viewNodes, viewLinks);
      sim.reheat(0.3);
      engineStopped = false;
      stableTicks = 0;
      restoreViewport();
      syncStats();
      requestFrame();
    }

    /* ----- 节点右键 / 长按菜单（MiCo：展开 / 收起，仅搜索模式） ----- */

    var ctxMenu = null;
    var ctxNode = null;

    function openCtxMenu(n, clientX, clientY) {
      if (!searchMode) return;
      closeCtxMenu();
      ctxNode = n;
      var expanded = chain.chainSeeds.indexOf(n.id) >= 0;
      ctxMenu = document.createElement('div');
      ctxMenu.className = 'plan-graph-ctxmenu';
      ctxMenu.setAttribute('data-testid', 'graph-node-context-menu');
      ctxMenu.innerHTML = expanded
        ? '<button type="button" class="plan-graph-menurow" data-act="collapse">' +
          '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" stroke-width="1.2"/><circle cx="8" cy="8" r="1.6" fill="currentColor"/></svg>' +
          '<span>收起</span></button>'
        : '<button type="button" class="plan-graph-menurow" data-act="expand">' +
          '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3v10M3 8h10" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>' +
          '<span>展开</span></button>';
      // 挂到 fixed 全屏 overlay：直接用视口坐标（MiCo createPortal 同语义）。
      overlay.appendChild(ctxMenu);
      var mw = 120;
      var left = clamp(clientX, 8, window.innerWidth - mw - 8);
      var top = clamp(clientY + 4, 8, window.innerHeight - 44);
      ctxMenu.style.left = left + 'px';
      ctxMenu.style.top = top + 'px';
      ctxMenu.addEventListener('click', function (event) {
        var row = event.target.closest('.plan-graph-menurow');
        if (!row) return;
        var node = ctxNode;
        closeCtxMenu();
        if (!node) return;
        if (row.dataset.act === 'expand') expandNode(node);
        else collapseNode(node);
      });
    }
    function closeCtxMenu() {
      if (ctxMenu) { ctxMenu.remove(); ctxMenu = null; }
      ctxNode = null;
    }

    canvas.addEventListener('contextmenu', function (event) {
      event.preventDefault();
      var rect = canvas.getBoundingClientRect();
      var n = nodeAt(event.clientX - rect.left, event.clientY - rect.top);
      if (n) openCtxMenu(n, event.clientX, event.clientY);
    });

    /* ----- 刷新 = 重置视图（MiCo：清搜索/筛选/展开链/选中 + zoomToFit，不重排） ----- */

    overlay.querySelector('#plan-graph-refresh').addEventListener('click', function () {
      queryEl.value = '';
      searchQuery = '';
      searchMode = false;
      filterTime = 'all';
      selectedKinds = null;
      resultsOpen = false;
      resultsEl.hidden = true;
      clearTimeout(searchTimer);
      closeDetail();
      closeFilter();
      closeCtxMenu();
      hideTip();
      syncFilterBtn();
      syncPlaceholder();
      rebuildView();
      persist();
      zoomToFit(700, 60);
    });

    /* ----- 指针交互：平移 / 节点拖拽 / 双指缩放 / 长按右键 ----- */

    var pointers = new Map();
    var dragState = null;
    var pinchStart = null;
    var moved = false;
    var longPressTimer = null;

    function localXY(event) {
      var rect = canvas.getBoundingClientRect();
      return [event.clientX - rect.left, event.clientY - rect.top];
    }

    canvas.addEventListener('pointerdown', function (event) {
      canvas.setPointerCapture(event.pointerId);
      var xy = localXY(event);
      pointers.set(event.pointerId, xy);
      moved = false;
      markUserTouch();
      if (pointers.size === 2) {
        clearTimeout(longPressTimer);
        var pts = Array.from(pointers.values());
        pinchStart = {
          dist: Math.hypot(pts[0][0] - pts[1][0], pts[0][1] - pts[1][1]),
          zoom: view.zoom,
          mid: [(pts[0][0] + pts[1][0]) / 2, (pts[0][1] + pts[1][1]) / 2],
          cx: view.cx, cy: view.cy
        };
        dragState = null;
        return;
      }
      var n = nodeAt(xy[0], xy[1]);
      if (n) {
        dragState = { mode: 'node', node: n, sx: xy[0], sy: xy[1] };
        // 触屏长按 = 右键（MiCo onNodeRightClick 的移动等价入口）。
        if (event.pointerType === 'touch' && searchMode) {
          clearTimeout(longPressTimer);
          longPressTimer = setTimeout(function () {
            if (!moved && dragState && dragState.node === n) {
              dragState = null;
              openCtxMenu(n, event.clientX, event.clientY);
            }
          }, 500);
        }
      } else if (panning) {
        dragState = { mode: 'pan', sx: xy[0], sy: xy[1], cx: view.cx, cy: view.cy };
      } else {
        dragState = null;
      }
      tween = null;
    });

    canvas.addEventListener('pointermove', function (event) {
      var xy = localXY(event);
      if (pointers.has(event.pointerId)) pointers.set(event.pointerId, xy);
      if (pinchStart && pointers.size === 2) {
        var pts = Array.from(pointers.values());
        var dist = Math.hypot(pts[0][0] - pts[1][0], pts[0][1] - pts[1][1]);
        var mid = [(pts[0][0] + pts[1][0]) / 2, (pts[0][1] + pts[1][1]) / 2];
        var zoom = clamp(pinchStart.zoom * dist / (pinchStart.dist || 1), zoomMin(), ZOOM_MAX);
        var wx = (pinchStart.mid[0] - view.w / 2) / pinchStart.zoom + pinchStart.cx;
        var wy = (pinchStart.mid[1] - view.h / 2) / pinchStart.zoom + pinchStart.cy;
        view.zoom = zoom;
        view.cx = wx - (mid[0] - view.w / 2) / zoom;
        view.cy = wy - (mid[1] - view.h / 2) / zoom;
        moved = true;
        markUserTouch();
        syncZoomUI();
        requestFrame();
        return;
      }
      if (dragState) {
        var dx = xy[0] - dragState.sx, dy = xy[1] - dragState.sy;
        if (Math.abs(dx) + Math.abs(dy) > 3) { moved = true; clearTimeout(longPressTimer); }
        if (dragState.mode === 'pan') {
          view.cx = dragState.cx - dx / view.zoom;
          view.cy = dragState.cy - dy / view.zoom;
          hideTip();
          requestFrame();
        } else if (dragState.mode === 'node' && moved) {
          var w = toWorld(xy[0], xy[1]);
          dragState.node.fx = w[0];
          dragState.node.fy = w[1];
          sim.reheat(0.3);
          hideTip();
          requestFrame();
        }
        return;
      }
      // 悬停：节点优先，其次边（MiCo onNodeHover / onLinkHover）。
      var n = nodeAt(xy[0], xy[1]);
      var l = n ? null : linkAt(xy[0], xy[1]);
      if (n !== hoverNode || l !== hoverLink) {
        hoverNode = n;
        hoverLink = l;
        canvas.style.cursor = n ? 'pointer' : (panning ? 'grab' : 'default');
        if (n) showTip(n, xy[0], xy[1]);
        else if (l) showLinkTip(l, xy[0], xy[1]);
        else hideTip();
        requestFrame();
      } else if (n) {
        showTip(n, xy[0], xy[1]);
      } else if (l) {
        showLinkTip(l, xy[0], xy[1]);
      }
    });

    function endPointer(event) {
      pointers.delete(event.pointerId);
      clearTimeout(longPressTimer);
      if (pointers.size < 2) pinchStart = null;
      if (!dragState) return;
      var wasNode = dragState.mode === 'node' ? dragState.node : null;
      if (wasNode && moved) {
        wasNode.fx = null;
        wasNode.fy = null;
        sim.reheat(0.2);
      }
      if (!moved) {
        var xy = localXY(event);
        var n = nodeAt(xy[0], xy[1]);
        if (n) {
          // MiCo onNodeClick：再点同一节点收起详情；已有高亮时不飞镜头。
          var hadHighlight = highlightState() !== null;
          if (selectedNode && selectedNode.id === n.id) {
            closeDetail();
          } else {
            openDetail(n);
            if (!hadHighlight) focusNode(n);
          }
        } else if (detailNode) {
          hideDetailPanel();   // MiCo onBackgroundClick 只关面板
        }
      }
      dragState = null;
      requestFrame();
    }
    canvas.addEventListener('pointerup', endPointer);
    canvas.addEventListener('pointercancel', function (event) {
      pointers.delete(event.pointerId);
      clearTimeout(longPressTimer);
      if (pointers.size < 2) pinchStart = null;
      if (dragState && dragState.mode === 'node') {
        dragState.node.fx = null;
        dragState.node.fy = null;
      }
      dragState = null;
    });
    canvas.addEventListener('pointerleave', function () {
      if (hoverNode || hoverLink) {
        hoverNode = null;
        hoverLink = null;
        hideTip();
        requestFrame();
      }
    });

    canvas.addEventListener('wheel', function (event) {
      event.preventDefault();
      markUserTouch();
      var xy = localXY(event);
      var factor = Math.exp(-event.deltaY * 0.002);
      var zoom = clamp(view.zoom * factor, zoomMin(), ZOOM_MAX);
      var w = toWorld(xy[0], xy[1]);
      view.zoom = zoom;
      view.cx = w[0] - (xy[0] - view.w / 2) / zoom;
      view.cy = w[1] - (xy[1] - view.h / 2) / zoom;
      tween = null;
      syncZoomUI();
      requestFrame();
    }, { passive: false });

    canvas.addEventListener('dblclick', function (event) {
      var xy = localXY(event);
      if (!nodeAt(xy[0], xy[1])) zoomToFit(800, 60);
    });

    /* ----- 缩放控件（MiCo：×1.25 / ×0.8，200ms） ----- */

    panBtn.addEventListener('click', function () {
      panning = !panning;
      panBtn.setAttribute('aria-pressed', panning ? 'true' : 'false');
      canvas.style.cursor = panning ? 'grab' : 'default';
    });
    zoutBtn.addEventListener('click', function () {
      if (view.zoom <= zoomMin() * 1.05) return;
      markUserTouch();
      animateTo(view.zoom * 0.8, view.cx, view.cy, 200);
    });
    zinBtn.addEventListener('click', function () {
      markUserTouch();
      animateTo(view.zoom * 1.25, view.cx, view.cy, 200);
    });

    /* ----- 关闭与按键层级 ----- */

    function close() {
      if (destroyed) return;
      destroyed = true;
      persist();
      resizeObserver.disconnect();
      sim.stop();
      clearTimeout(searchTimer);
      clearTimeout(toastTimer);
      clearTimeout(longPressTimer);
      stopPhRotation();
      stopDetailTimer();
      closeFilter();
      closeCtxMenu();
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onDocPointerDownGuarded, true);
      window.removeEventListener('hashchange', close);
      overlay.remove();
      if (!document.querySelector('.expense-modal')) {
        document.body.classList.remove('modal-open');
      }
      if (opts.onClose) opts.onClose();
    }

    // 安卓返回键 / Esc 共用：右键菜单 → 搜索结果 → 筛选菜单 → 详情卡 → 图谱页，逐层退出。
    function back() {
      if (ctxMenu) { closeCtxMenu(); return; }
      if (!resultsEl.hidden) { resultsOpen = false; resultsEl.hidden = true; return; }
      if (filterPanel) { closeFilter(); return; }
      if (detailNode) { closeDetail(); return; }
      close();
    }
    function onKey(event) {
      if (event.key !== 'Escape') return;
      if (document.querySelector('.img-lightbox')) return;
      back();
    }
    document.addEventListener('keydown', onKey);
    window.addEventListener('hashchange', close);
    overlay.querySelector('.expense-close').addEventListener('click', close);
    overlay.addEventListener('click', function (event) {
      if (event.target === overlay) close();
    });

    /* ----- 启动 ----- */

    resize();
    if (restoreDetailId) skipFirstFit = true;   // MiCo：恢复详情节点时跳过首次 fit
    queryEl.value = searchQuery;
    syncPlaceholder();
    startPhRotation();
    syncFilterBtn();
    rebuildView();
    canvas.style.cursor = 'grab';
    requestFrame();

    // 供计划页 close() 走完整清理（ResizeObserver / 帧循环 / document 监听）。
    overlay.__planGraphClose = close;
    overlay.__planGraphBack = back;
    return { close: close, overlay: overlay };
  }

  root.PlanGraph = { open: open };
})(typeof window !== 'undefined' ? window : null);
