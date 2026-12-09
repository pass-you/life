/* 计划图谱 —— 对齐 MiCo 知识图谱线上实现（wiki 子应用 KnowledgeGraphView）。
 *
 * 入口：PlanGraph.open({ plans, renderMarkdown })
 *   plans         当前计划树（state.plans，只读，不修改）
 *   renderMarkdown  app.js 的 Markdown 渲染器（详情卡片正文用）
 *
 * 与 MiCo 知识图谱的对应关系（参数逐项取自线上 bundle，非截图猜测）：
 *   知识点 → 阶段节点（圆形，类别色 = MiCo 未知类别 hash 色 hsl(H,62%,55%)）；
 *   主题   → 计划根节点（方形，#f0883e）；关联 → 父子「阶段」边（曲线 + 箭头）。
 *   深色画布 / 节点光晕与幽灵淡化 / 渐变高亮边 / 标签碰撞布局（8 向 + 粘滞 +
 *   maxLabels 90）/ 社区向心力 / 收敛后重叠分离 / 动态 minZoom / maxZoom 6 /
 *   ±25% 缩放步 / 液态玻璃悬停卡 / 右下 40px 缩放控件，全部同款。
 *
 * 性能约定（与项目其余模块一致）：
 *   - 本文件按需注入（首次点「图谱」才加载），不随启动解析；
 *   - 力导向收敛、动画落定后 rAF 完全停摆，空闲零 CPU；
 *   - 关闭页面即释放 canvas、监听与帧循环。
 */
(function (root) {
  'use strict';

  if (root.PlanGraph) return;

  /* ---------- 常量：MiCo 知识图谱同款 ---------- */

  // MiCo 深色主题（截图实测：页面 #292929、画布 #333333、主文字 #E7E7E7）。
  var THEME = {
    page: '#292929',
    background: '#333333',   // 画布底 = --mico-color-background-hover（深色档）
    text: '#E7E7E7',
    surface: '#292929',
    border: 'rgba(255, 255, 255, 0.09)',
    muted: '#9aa0a6',
    accent: '#2660FF'        // 搜索按钮蓝（截图实测）
  };
  var TOPIC_COLOR = '#f0883e';   // MiCo topic 色
  var ENTITY_FALLBACK = '#8b95a5';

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

  // 边色（MiCo 原值）：常态 / 淡化 / hover 渐变终点 / 高亮箭头。
  var EDGE_NORMAL = 'rgba(148, 163, 184, 0.35)';
  var EDGE_DIM = 'rgba(148, 163, 184, 0.15)';
  var EDGE_DIM_ARROW = 'rgba(148, 163, 184, 0.28)';
  var EDGE_FROM = { r: 148, g: 163, b: 184, a: 0.35 };
  var EDGE_TO = { r: 127, g: 94, b: 216, a: 1 };
  var EDGE_HL_ARROW = '#7f5ed8';
  // 高亮边渐变（MiCo F 表原值）。
  var EDGE_GRADIENT = [
    { at: 0, color: '#FF7A27' }, { at: 0.3422, color: '#FABBFF' },
    { at: 0.6442, color: '#95AEFF' }, { at: 1, color: '#6739E2' }
  ];

  var FONT = "'MiSans VF', 'PingFang SC', 'Microsoft YaHei', sans-serif";
  var ZOOM_MAX = 6;                 // MiCo maxZoom(6)
  var APPEAR_MS = 260;              // 节点淡入
  var HOVER_MS = 180;               // 悬停光晕 / 边渐变进度

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }
  function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
  // MiCo 缓动 O：easeInOutQuad。
  function ease(t) { return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2; }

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

  /* ---------- 数据：计划树 → 图 ---------- */

  function buildGraph(plans) {
    var nodes = [], links = [];
    (function walk(list, path, parentId, rootId) {
      list.forEach(function (node, i) {
        var p = path.concat(i);
        var id = p.join('.');
        var rid = rootId === null ? id : rootId;
        var info = root.PlanRecord.countdownInfo(node);
        var title = nodeTitle(node.text) || '（未填写内容）';
        nodes.push({
          id: id, path: p, node: node,
          title: title, label: truncate(title),
          kind: info.kind, statusText: info.text,
          isRoot: p.length === 1,
          communityId: rid,           // MiCo 社区向心力按 communityId 聚簇
          degree: 0, x: 0, y: 0, vx: 0, vy: 0, fx: null, fy: null,
          appearAt: performance.now()
        });
        if (parentId !== null) links.push({ source: parentId, target: id, label: '阶段' });
        walk(node.children || [], p, id, rid);
      });
    })(plans || [], [], null, null);

    var byId = new Map();
    nodes.forEach(function (n) { byId.set(n.id, n); });
    // 平行边曲率偏移（MiCo：同 src|dst 组内交替 ±，单条为 0）。
    var groupCount = new Map();
    links.forEach(function (l) {
      var key = l.source + '|' + l.target;
      var idx = groupCount.get(key) || 0;
      groupCount.set(key, idx + 1);
      l.curveIndex = idx;
      l.source = byId.get(l.source);
      l.target = byId.get(l.target);
      l.source.degree += 1;
      l.target.degree += 1;
      l.hover = 0;
    });
    links.forEach(function (l) {
      var total = groupCount.get(l.source.id + '|' + l.target.id);
      if (total <= 1) { l.curveOffset = 0; return; }
      var i = l.curveIndex;
      l.curveOffset = (i % 2 === 1 ? 1 : -1) * Math.ceil((i + 1) / 2);
    });
    // 邻接表：悬停 / 点击高亮邻居用。
    var neighbors = new Map();
    nodes.forEach(function (n) { neighbors.set(n.id, new Set()); });
    links.forEach(function (l) {
      neighbors.get(l.source.id).add(l.target.id);
      neighbors.get(l.target.id).add(l.source.id);
      l.key = l.source.id + '|' + l.target.id;
    });

    // 初始布局：按树层级放射摆放，力导向从这里松弛，收敛快且不交叉打结。
    var roots = nodes.filter(function (n) { return n.isRoot; });
    function place(node, angle0, angle1, depth) {
      var angle = (angle0 + angle1) / 2;
      var radius = depth === 0 ? (roots.length > 1 ? 260 : 0) : depth * 120;
      node.x = Math.cos(angle) * radius;
      node.y = Math.sin(angle) * radius;
      var kids = (node.node.children || []).length;
      if (!kids) return;
      var span = (angle1 - angle0) / kids;
      var cursor = angle0;
      node.node.children.forEach(function (child, i) {
        var childNode = byId.get(node.id + '.' + i);
        if (childNode) place(childNode, cursor, cursor + span, depth + 1);
        cursor += span;
      });
    }
    roots.forEach(function (n, i) {
      var a0 = (i / roots.length) * Math.PI * 2;
      var a1 = ((i + 1) / roots.length) * Math.PI * 2;
      place(n, a0, a1, 0);
    });

    return { nodes: nodes, links: links, byId: byId, neighbors: neighbors, roots: roots.length };
  }

  /* ---------- 力导向模拟（d3-force 语义，MiCo 同参数） ---------- */

  function createSimulation(graph) {
    var nodes = graph.nodes, links = graph.links;
    var n = nodes.length;
    // MiCo：节点数 <100 → -90，<500 → -180，否则 -260；度数越高斥力越大。
    var base = n < 100 ? -90 : n < 500 ? -180 : -260;
    var linkDist = n < 100 ? 70 : n < 500 ? 100 : 130;
    var alpha = 1, alphaMin = 0.001, alphaDecay = 0.022, velocityDecay = 0.32;
    var ticks = 0, maxTicks = 300;   // MiCo cooldownTicks(300)
    var strength = nodes.map(function (nd) {
      return base * (1 + 0.35 * Math.log2(1 + nd.degree));
    });
    // MiCo 社区向心力：每 30 tick 重算社区质心，力度 .03 * alpha²。
    var centroids = new Map();
    function refreshCentroids() {
      var acc = new Map();
      nodes.forEach(function (nd) {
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
        f = (d - linkDist) / d * alpha / Math.min(a.degree, b.degree);
        var bias = a.degree / (a.degree + b.degree);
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

  // MiCo T()：(6 + min(10, .5*degree))，孤立节点减半。
  function nodeRadius(n) {
    var r = 6 + Math.min(10, 0.5 * n.degree);
    return n.degree === 0 ? 0.5 * r : r;
  }
  // MiCo N()：topic 方形、source 三角、entity 圆。计划根 = topic，阶段 = entity。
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

  function labelFontSize(n) { return Math.min(14, 10 + 0.8 * Math.log2(1 + n.degree)); }

  function createLabelEngine() {
    var lastWinners = new Map();
    // 屏幕空间均匀网格：节点盒 + 已放标签盒的碰撞查询。
    function Grid(cell) {
      this.cell = cell;
      this.buckets = new Map();
    }
    Grid.prototype.insert = function (rect) {
      var c = this.cell;
      var x0 = Math.floor(rect.left / c), x1 = Math.floor(rect.right / c);
      var y0 = Math.floor(rect.top / c), y1 = Math.floor(rect.bottom / c);
      for (var x = x0; x <= x1; x += 1) {
        for (var y = y0; y <= y1; y += 1) {
          var key = x + ',' + y;
          var b = this.buckets.get(key);
          if (!b) { b = []; this.buckets.set(key, b); }
          b.push(rect);
        }
      }
    };
    Grid.prototype.overlaps = function (rect) {
      var c = this.cell;
      var x0 = Math.floor(rect.left / c), x1 = Math.floor(rect.right / c);
      var y0 = Math.floor(rect.top / c), y1 = Math.floor(rect.bottom / c);
      for (var x = x0; x <= x1; x += 1) {
        for (var y = y0; y <= y1; y += 1) {
          var b = this.buckets.get(x + ',' + y);
          if (!b) continue;
          for (var i = 0; i < b.length; i += 1) {
            var o = b[i];
            if (rect.left < o.right && o.left < rect.right &&
                rect.top < o.bottom && o.top < rect.bottom) return true;
          }
        }
      }
      return false;
    };

    function labelRect(n, sx, sy, r, placement, fs) {
      var v = PLACE_VEC[placement];
      var gap = 3;
      var x = sx + v[0] * (r + gap);
      var y = sy + v[1] * (r + gap);
      var width = n.labelWidth || (n.labelWidth = measureLabel(n, fs));
      var height = fs * 1.2;
      var left = v[0] > 0.1 ? x : v[0] < -0.1 ? x - width : x - width / 2;
      var top = v[1] > 0.1 ? y : v[1] < -0.1 ? y - height : y - height / 2;
      return { left: left - 2, top: top - 2, right: left + width + 2, bottom: top + height + 2 };
    }

    var measureCtx = document.createElement('canvas').getContext('2d');
    function measureLabel(n, fs) {
      measureCtx.font = fs + 'px ' + FONT;
      return measureCtx.measureText(n.label).width;
    }

    return {
      place: function (list, view, ctxState) {
        var grid = new Grid(64);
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
          if (!tierAllows(ctxState.tiers, view.zoom, n.degree, hl)) continue;
          if (hasHl && !hl && n.degree < 5) continue;   // MiCo：淡化期小节点不留标签
          var hovered = n.id === ctxState.hoverId;
          var seed = ctxState.isSeed(n.id);
          var priority = Math.log2(1 + n.degree) * (KIND_WEIGHT[n.kind] || 1) *
            (hovered ? 20 : 1) * (seed ? 15 : 1) * (hl && !seed ? 3 : 1) +
            (lastWinners.has(n.id) ? 5 : 0);
          candidates.push({ node: n, priority: priority, seed: seed, hl: hl });
        }
        candidates.sort(function (a, b) { return b.priority - a.priority; });
        var chosen = [];
        if (candidates.length > 90) {          // MiCo maxLabels 90
          var kept = 0;
          for (i = 0; i < candidates.length; i += 1) {
            var c = candidates[i];
            if (c.seed || c.node.id === ctxState.hoverId || kept < 90) {
              chosen.push(c); kept += 1;
            }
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
          if (prev && !grid.overlaps(labelRect(n, sp[0], sp[1], sr, prev, fs))) placement = prev;
          if (!placement) {
            for (var pi = 0; pi < PLACEMENTS.length; pi += 1) {
              if (!grid.overlaps(labelRect(n, sp[0], sp[1], sr, PLACEMENTS[pi], fs))) {
                placement = PLACEMENTS[pi];
                break;
              }
            }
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
      '<button type="button" class="plan-graph-iconbtn" id="plan-graph-filter-btn" aria-label="筛选节点" aria-expanded="false" title="筛选">' +
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h16M7 12h10M10 18h4" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg></button>' +
      '<div class="plan-graph-search">' +
      '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6.5" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="m16 16 4.5 4.5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>' +
      '<input type="search" id="plan-graph-query" placeholder="输入搜索关键词" aria-label="搜索图谱节点" autocomplete="off">' +
      '<button type="button" class="plan-graph-searchbtn" id="plan-graph-searchbtn">搜索</button>' +
      '<div class="plan-graph-results" id="plan-graph-results" hidden></div>' +
      '</div>' +
      '<button type="button" class="plan-graph-iconbtn" id="plan-graph-refresh" aria-label="刷新图谱" title="知识图谱刷新">' +
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3M19.5 3.5v3.6h-3.6" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg></button>' +
      '<div class="plan-graph-filter" id="plan-graph-filter" hidden></div>' +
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
      '<p class="plan-graph-empty" id="plan-graph-empty" hidden>当前还没有计划数据。先新建一个计划，再回来看它的图谱。</p>' +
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
    var queryEl = overlay.querySelector('#plan-graph-query');
    var resultsEl = overlay.querySelector('#plan-graph-results');
    var filterEl = overlay.querySelector('#plan-graph-filter');
    var filterBtn = overlay.querySelector('#plan-graph-filter-btn');
    var zoomValEl = overlay.querySelector('#plan-graph-zoomval');
    var zoutBtn = overlay.querySelector('#plan-graph-zout');
    var zinBtn = overlay.querySelector('#plan-graph-zin');
    var panBtn = overlay.querySelector('#plan-graph-pan');

    var graph = buildGraph(plans);
    var sim = createSimulation(graph);
    var labelEngine = createLabelEngine();
    var hiddenKinds = new Set();
    var hidePhases = false;
    var timeWindow = 0;            // 0=全部；毫秒窗口（今日/近3天/近7天）
    var tiers = labelTiers(graph.nodes.length);

    // 视口状态：world → screen: (p - center) * zoom + size / 2
    var view = { zoom: 1, cx: 0, cy: 0, w: 0, h: 0, dpr: 1 };
    var panning = true;
    var hoverNode = null;
    var hoverLink = null;
    var detailNode = null;
    var searchHits = new Set();    // seedIds
    var searchQuery = '';
    var tween = null;
    var rafPending = false;
    var destroyed = false;
    var firstFitDone = false;
    var nodeHoverProg = new Map();   // id → 0..1（MiCo M 表）
    var linkHoverProg = new Map();   // key → 0..1（MiCo C 表）
    var lastFrameAt = performance.now();

    function zoomMin() {
      // MiCo：min(.3, max(.02, minDim / (sqrt(N) * 45 * .9 * 2) * .5))
      var minDim = Math.min(view.w, view.h) || 600;
      return Math.min(0.3, Math.max(0.02, minDim / (Math.sqrt(Math.max(1, graph.nodes.length)) * 45 * 0.9 * 2) * 0.5));
    }

    function visible(node) {
      if (hiddenKinds.has(node.kind)) return false;
      if (hidePhases && !node.isRoot) return false;
      if (timeWindow > 0) {
        var start = node.node.start;
        if (start !== null && start < Date.now() - timeWindow) return false;
      }
      return true;
    }
    function visibleNodes() { return graph.nodes.filter(visible); }
    function linkVisible(l) { return visible(l.source) && visible(l.target); }

    // MiCo 高亮集合：搜索种子 + 选中节点及其邻边；悬停只做光晕不改集合。
    function highlightState() {
      var nodeIds = new Set(), edgeKeys = new Set();
      searchHits.forEach(function (id) { nodeIds.add(id); });
      if (detailNode) {
        nodeIds.add(detailNode.id);
        (graph.neighbors.get(detailNode.id) || []).forEach(function (id) { nodeIds.add(id); });
      }
      if (!nodeIds.size) return null;
      graph.links.forEach(function (l) {
        if (nodeIds.has(l.source.id) && nodeIds.has(l.target.id)) edgeKeys.add(l.key);
      });
      return { nodeIds: nodeIds, edgeKeys: edgeKeys };
    }

    /* ----- 帧循环：只在有活儿时跑 ----- */

    function animationsPending() {
      if (sim.active() || tween !== null || !firstFitDone) return true;
      var now = performance.now();
      var i;
      for (i = 0; i < graph.nodes.length; i += 1) {
        if (now - graph.nodes[i].appearAt < APPEAR_MS) return true;
      }
      var target = hoverNode ? hoverNode.id : null;
      var settled = true;
      nodeHoverProg.forEach(function (v, id) {
        if (id === target ? v < 1 : v > 0) settled = false;
      });
      if (target && !nodeHoverProg.has(target)) settled = false;
      var ltarget = hoverLink ? hoverLink.key : null;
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
        sim.tick();
        if (sim.settled() && !firstFitDone) {
          // MiCo onEngineStop：重叠分离 → zoomToFit(800, 60)。
          separateOverlap(graph.nodes);
          firstFitDone = true;
          zoomToFit(800, 60);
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
      var ltarget = hoverLink ? hoverLink.key : null;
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

    function draw() {
      var w = view.w, h = view.h;
      ctx.setTransform(view.dpr, 0, 0, view.dpr, 0, 0);
      ctx.fillStyle = THEME.background;
      ctx.fillRect(0, 0, w, h);
      if (!graph.nodes.length) return;
      var hl = highlightState();
      var now = performance.now();
      var i, l, n;

      // ---- 边：曲线 + 箭头（MiCo linkCanvasObject 同语义） ----
      ctx.lineCap = 'round';
      for (i = 0; i < graph.links.length; i += 1) {
        l = graph.links[i];
        if (!linkVisible(l)) continue;
        var s = toScreen(l.source.x, l.source.y);
        var t = toScreen(l.target.x, l.target.y);
        if (!onScreen(s[0], s[1], 20) && !onScreen(t[0], t[1], 20)) continue;
        var lit = hl !== null && hl.edgeKeys.has(l.key);
        var dimmed = hl !== null && !lit;
        var hoverP = ease(linkHoverProg.get(l.key) || 0);
        var appear = clamp((now - Math.max(l.source.appearAt, l.target.appearAt)) / APPEAR_MS, 0, 1);
        var geo = curveGeometry(l);
        // 箭头方向：曲线取控制点→终点，直线取源→终点。
        var ux = geo.ux, uy = geo.uy;
        if (geo.mag !== 0) {
          var ex = l.target.x - geo.cpX, ey = l.target.y - geo.cpY;
          var el = Math.hypot(ex, ey) || 1;
          ux = ex / el; uy = ey / el;
        }
        var ts = toScreen(l.target.x, l.target.y);
        var hitR = shapeHitDistance(l.target, nodeRadius(l.target), ux, uy) * view.zoom;
        var arrowSize = (lit ? 6 : 4) * (1 + 0.5 * hoverP);
        var tipX = ts[0] - ux * hitR, tipY = ts[1] - uy * hitR;
        var endX = tipX - ux * arrowSize * 0.55, endY = tipY - uy * arrowSize * 0.55;
        ctx.globalAlpha = appear;
        ctx.lineWidth = 1 + hoverP;
        if (lit) {
          var grad = ctx.createLinearGradient(s[0], s[1], endX, endY);
          EDGE_GRADIENT.forEach(function (stop) { grad.addColorStop(stop.at, stop.color); });
          ctx.strokeStyle = grad;
        } else if (dimmed) {
          ctx.strokeStyle = EDGE_DIM;
        } else if (hoverP > 0) {
          ctx.strokeStyle = 'rgba(' +
            Math.round(EDGE_FROM.r + (EDGE_TO.r - EDGE_FROM.r) * hoverP) + ', ' +
            Math.round(EDGE_FROM.g + (EDGE_TO.g - EDGE_FROM.g) * hoverP) + ', ' +
            Math.round(EDGE_FROM.b + (EDGE_TO.b - EDGE_FROM.b) * hoverP) + ', ' +
            (EDGE_FROM.a + (EDGE_TO.a - EDGE_FROM.a) * hoverP) + ')';
        } else {
          ctx.strokeStyle = EDGE_NORMAL;
        }
        ctx.beginPath();
        ctx.moveTo(s[0], s[1]);
        if (geo.mag === 0) ctx.lineTo(endX, endY);
        else {
          var cp = toScreen(geo.cpX, geo.cpY);
          ctx.quadraticCurveTo(cp[0], cp[1], endX, endY);
        }
        ctx.stroke();
        // 箭头
        var ang = Math.atan2(uy, ux);
        ctx.beginPath();
        ctx.moveTo(tipX, tipY);
        ctx.lineTo(tipX + Math.cos(ang + Math.PI - Math.PI / 7) * arrowSize,
                   tipY + Math.sin(ang + Math.PI - Math.PI / 7) * arrowSize);
        ctx.lineTo(tipX + Math.cos(ang + Math.PI + Math.PI / 7) * arrowSize,
                   tipY + Math.sin(ang + Math.PI + Math.PI / 7) * arrowSize);
        ctx.closePath();
        ctx.fillStyle = lit ? EDGE_HL_ARROW : dimmed ? EDGE_DIM_ARROW : ctx.strokeStyle;
        ctx.fill();
        ctx.globalAlpha = 1;
        // 高亮边关系标签（MiCo linkLabel：类型 + 置信度）。
        if (lit && view.zoom >= 0.8) {
          var mid = geo.mag === 0 ? [(s[0] + endX) / 2, (s[1] + endY) / 2]
            : toScreen((l.source.x + 2 * geo.cpX + l.target.x) / 4, (l.source.y + 2 * geo.cpY + l.target.y) / 4);
          ctx.font = '10px ' + FONT;
          ctx.fillStyle = 'rgba(231, 231, 231, 0.55)';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(l.label, mid[0], mid[1] - 6);
        }
      }

      // ---- 节点：光晕 / 幽灵淡化 / 孤立半透（MiCo nodeCanvasObject） ----
      var list = visibleNodes();
      for (i = 0; i < list.length; i += 1) {
        n = list[i];
        var sp = toScreen(n.x, n.y);
        var r = nodeRadius(n) * view.zoom;
        if (!onScreen(sp[0], sp[1], r + 60)) continue;
        var isHl = hl !== null && hl.nodeIds.has(n.id);
        var hoverC = ease(nodeHoverProg.get(n.id) || 0);
        var appearN = clamp((now - n.appearAt) / APPEAR_MS, 0, 1);
        var color = n.isRoot ? TOPIC_COLOR : kindColor(n.kind);
        ctx.globalAlpha = appearN;
        // 光晕：高亮或悬停时 1.6r 径向渐变。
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
        var isolated = n.degree === 0 && !isHl;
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

      // ---- 标签：碰撞布局引擎（MiCo onRenderFramePost） ----
      var placements = labelEngine.place(list, view, {
        toScreen: toScreen,
        tiers: tiers,
        hasHighlight: hl !== null,
        isHighlighted: function (id) { return hl !== null && hl.nodeIds.has(id); },
        isSeed: function (id) { return searchHits.has(id) || (detailNode !== null && detailNode.id === id); },
        hoverId: hoverNode ? hoverNode.id : null
      });
      ctx.lineJoin = 'round';
      ctx.miterLimit = 2;
      for (i = 0; i < placements.length; i += 1) {
        var pl = placements[i];
        n = pl.node;
        var v = PLACE_VEC[pl.placement];
        var lx = pl.sx + v[0] * (pl.r + 3);
        var ly = pl.sy + v[1] * (pl.r + 3);
        ctx.font = pl.fs + 'px ' + FONT;
        ctx.textAlign = v[0] > 0.1 ? 'left' : v[0] < -0.1 ? 'right' : 'center';
        ctx.textBaseline = v[1] > 0.1 ? 'top' : v[1] < -0.1 ? 'bottom' : 'middle';
        ctx.strokeStyle = THEME.background;
        ctx.lineWidth = 2;
        ctx.strokeText(n.label, lx, ly);
        ctx.globalAlpha = pl.highlighted ? 1 : (hl !== null ? 0.25 : 0.6);
        ctx.fillStyle = THEME.text;
        ctx.fillText(n.label, lx, ly);
        ctx.globalAlpha = 1;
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
      var list = visibleNodes();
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

    // MiCo onNodeClick：centerAt 500ms；与 2 倍差距 >5% 时 zoom(2, 500)。
    function focusNode(n, ms) {
      var dur = ms == null ? 500 : ms;
      var targetZoom = Math.abs(view.zoom - 2) / 2 > 0.05 ? 2 : view.zoom;
      animateTo(targetZoom, n.x, n.y, dur);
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
      for (var i = 0; i < graph.nodes.length; i += 1) {
        var n = graph.nodes[i];
        if (!visible(n)) continue;
        var dx = n.x - w[0], dy = n.y - w[1];
        var d = Math.sqrt(dx * dx + dy * dy);
        var hitR = nodeRadius(n) + 4 / view.zoom;
        if (d <= hitR && d < bestD) { best = n; bestD = d; }
      }
      return best;
    }

    // 边命中：采样曲线折线距离（MiCo linkPointerAreaPaint 8px 带宽）。
    function linkAt(sx, sy) {
      var best = null, bestD = 8;
      for (var i = 0; i < graph.links.length; i += 1) {
        var l = graph.links[i];
        if (!linkVisible(l)) continue;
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
      tipEl.hidden = false;
      var tw = tipEl.offsetWidth, th = tipEl.offsetHeight;
      var left = clamp(sx + 14, 8, view.w - tw - 8);
      var top = sy + 16 + th > view.h - 8 ? sy - th - 12 : sy + 16;
      tipEl.style.left = left + 'px';
      tipEl.style.top = Math.max(8, top) + 'px';
    }
    function showLinkTip(l, sx, sy) {
      tipEl.innerHTML = '<div class="plan-graph-tip-title">' +
        esc(truncate(l.source.title, 10)) + ' → ' + esc(truncate(l.target.title, 10)) + '</div>' +
        '<div class="plan-graph-tip-meta">' + esc(l.label) + '</div>';
      tipEl.hidden = false;
      var tw = tipEl.offsetWidth, th = tipEl.offsetHeight;
      var left = clamp(sx + 14, 8, view.w - tw - 8);
      var top = sy + 16 + th > view.h - 8 ? sy - th - 12 : sy + 16;
      tipEl.style.left = left + 'px';
      tipEl.style.top = Math.max(8, top) + 'px';
    }
    function hideTip() { tipEl.hidden = true; }

    /* ----- 详情卡片（MiCo 右侧 300px 面板） ----- */

    var detailSeq = 0;

    function openDetail(n) {
      detailNode = n;
      var seq = ++detailSeq;
      var node = n.node;
      var timeText = (node.start !== null ? root.PlanRecord.formatTime(node.start) : '未设开始') +
        ' → ' + (node.end !== null ? root.PlanRecord.formatTime(node.end) : '不限截止');
      var related = [];
      if (!n.isRoot) {
        var parentId = n.path.slice(0, -1).join('.');
        var parent = graph.byId.get(parentId);
        if (parent) related.push({ n: parent, rel: '所属计划' });
      }
      (node.children || []).forEach(function (child, i) {
        var cn = graph.byId.get(n.id + '.' + i);
        if (cn) related.push({ n: cn, rel: '子阶段' });
      });
      detailEl.innerHTML =
        '<div class="plan-graph-detail-head">' +
        '<h3 class="plan-graph-detail-title">' + esc(n.title) + '</h3>' +
        '<span class="plan-graph-detail-kind">' + (n.isRoot ? '计划' : '阶段') + '</span>' +
        '<button type="button" class="plan-graph-detail-close" aria-label="关闭详情">' +
        '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg></button></div>' +
        '<div class="plan-graph-detail-status"><i style="background:' + (n.isRoot ? TOPIC_COLOR : kindColor(n.kind)) + '"></i>' +
        esc(KIND_LABELS[n.kind]) + ' · ' + node.progress + '%</div>' +
        '<div class="plan-graph-detail-bar" aria-hidden="true"><span style="width:' + node.progress + '%"></span></div>' +
        '<p class="plan-graph-detail-meta">' + esc(timeText) + '</p>' +
        '<div class="plan-graph-detail-body md-body" id="plan-graph-detail-body"></div>' +
        (related.length
          ? '<div class="plan-graph-detail-related"><p>关联节点</p>' +
            related.map(function (r) {
              return '<button type="button" class="plan-graph-related-item" data-node="' + esc(r.n.id) + '">' +
                '<i style="background:' + (r.n.isRoot ? TOPIC_COLOR : kindColor(r.n.kind)) + '"></i>' +
                '<span>' + esc(truncate(r.n.title, 14)) + '</span><em>' + esc(r.rel) + ' →</em></button>';
            }).join('') + '</div>'
          : '');
      detailEl.hidden = false;
      hideTip();
      var bodyEl = detailEl.querySelector('#plan-graph-detail-body');
      if ((node.text || '').trim()) {
        renderMarkdown(node.text).then(function (html) {
          if (seq !== detailSeq || !detailEl.isConnected) return;
          bodyEl.innerHTML = html;
        });
      } else {
        bodyEl.innerHTML = '<p class="plan-graph-detail-empty">该节点暂无内容</p>';
      }
      requestFrame();
    }

    function closeDetail() {
      detailNode = null;
      detailSeq += 1;
      detailEl.hidden = true;
      requestFrame();
    }

    detailEl.addEventListener('click', function (event) {
      if (event.target.closest('.plan-graph-detail-close')) { closeDetail(); return; }
      var item = event.target.closest('.plan-graph-related-item');
      if (item) {
        var n = graph.byId.get(item.dataset.node);
        if (n) { openDetail(n); focusNode(n); }
      }
    });
    detailEl.addEventListener('pointerdown', function (event) { event.stopPropagation(); });
    detailEl.addEventListener('wheel', function (event) { event.stopPropagation(); }, { passive: true });

    /* ----- 统计行 ----- */

    function syncStats() {
      var list = visibleNodes();
      var linkCount = graph.links.filter(linkVisible).length;
      var rootCount = list.filter(function (n) { return n.isRoot; }).length;
      if (searchQuery) {
        statsEl.textContent = '搜索到 ' + searchHits.size + ' 个与「' + searchQuery + '」相关的节点';
      } else if (hiddenKinds.size || hidePhases || timeWindow > 0) {
        statsEl.textContent = '筛选后：' + rootCount + ' 个计划，' + list.length + ' 个节点，' + linkCount + ' 条关联';
      } else {
        statsEl.textContent = '共 ' + graph.roots + ' 个计划，' + graph.nodes.length + ' 个节点，' + graph.links.length + ' 条关联';
      }
      emptyEl.hidden = graph.nodes.length > 0;
    }

    /* ----- 搜索（MiCo：300ms 防抖自动出下拉，回车/按钮确认高亮） ----- */

    var searchTimer = null;

    function runSearch(fly) {
      var q = queryEl.value.trim();
      searchQuery = q;
      searchHits = new Set();
      if (q) {
        var lower = q.toLowerCase();
        graph.nodes.forEach(function (n) {
          if (visible(n) && n.title.toLowerCase().indexOf(lower) >= 0) searchHits.add(n.id);
        });
      }
      syncStats();
      if (!fly) renderResults(); else resultsEl.hidden = true;
      if (fly && searchHits.size) {
        var first = graph.byId.get(searchHits.values().next().value);
        if (first) focusNode(first);
      }
      requestFrame();
    }

    function renderResults() {
      var q = queryEl.value.trim();
      if (!q) { resultsEl.hidden = true; return; }
      var lower = q.toLowerCase();
      var hits = graph.nodes.filter(function (n) {
        return visible(n) && n.title.toLowerCase().indexOf(lower) >= 0;
      }).slice(0, 8);
      if (!hits.length) {
        resultsEl.innerHTML = '<p class="plan-graph-results-empty">没有匹配的节点，换个关键词试试</p>';
      } else {
        resultsEl.innerHTML = hits.map(function (n) {
          return '<button type="button" class="plan-graph-result" data-node="' + esc(n.id) + '">' +
            '<i style="background:' + (n.isRoot ? TOPIC_COLOR : kindColor(n.kind)) + '"></i>' +
            '<span>' + esc(truncate(n.title, 18)) + '</span><em>' + esc(KIND_LABELS[n.kind]) + '</em></button>';
        }).join('');
      }
      resultsEl.hidden = false;
    }

    queryEl.addEventListener('input', function () {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(function () { runSearch(false); }, 300);
    });
    queryEl.addEventListener('keydown', function (event) {
      if (event.key === 'Enter') {
        event.preventDefault();
        clearTimeout(searchTimer);
        resultsEl.hidden = true;
        runSearch(true);
      }
    });
    overlay.querySelector('#plan-graph-searchbtn').addEventListener('click', function () {
      clearTimeout(searchTimer);
      resultsEl.hidden = true;
      runSearch(true);
    });
    resultsEl.addEventListener('click', function (event) {
      var item = event.target.closest('.plan-graph-result');
      if (!item) return;
      var n = graph.byId.get(item.dataset.node);
      if (!n) return;
      resultsEl.hidden = true;
      searchQuery = queryEl.value.trim();
      searchHits = new Set([n.id]);
      syncStats();
      openDetail(n);
      focusNode(n);
    });
    function onDocPointerDown(event) {
      if (!resultsEl.hidden && !event.target.closest('.plan-graph-search')) resultsEl.hidden = true;
      if (!filterEl.hidden && !event.target.closest('.plan-graph-filter') &&
          !event.target.closest('#plan-graph-filter-btn')) closeFilter();
    }
    document.addEventListener('pointerdown', onDocPointerDown);

    /* ----- 筛选面板（MiCo：时间 + 类型两组） ----- */

    var TIME_OPTIONS = [
      { ms: 0, label: '全部' },
      { ms: 86400000, label: '今日' },
      { ms: 3 * 86400000, label: '近3天' },
      { ms: 7 * 86400000, label: '近7天' }
    ];

    function renderFilter() {
      var counts = {};
      graph.nodes.forEach(function (n) { counts[n.kind] = (counts[n.kind] || 0) + 1; });
      filterEl.innerHTML =
        '<p class="plan-graph-filter-title">时间</p>' +
        '<div class="plan-graph-filter-times">' +
        TIME_OPTIONS.map(function (opt) {
          return '<button type="button" class="plan-graph-timebtn' + (timeWindow === opt.ms ? ' is-on' : '') +
            '" data-ms="' + opt.ms + '" aria-pressed="' + (timeWindow === opt.ms ? 'true' : 'false') + '">' +
            opt.label + '</button>';
        }).join('') + '</div>' +
        '<p class="plan-graph-filter-title">类型</p>' +
        KIND_ORDER.map(function (kind) {
          var on = !hiddenKinds.has(kind);
          return '<label class="plan-graph-filter-item"><input type="checkbox" data-kind="' + kind + '"' +
            (on ? ' checked' : '') + '><i style="background:' + kindColor(kind) + '"></i>' +
            '<span>' + KIND_LABELS[kind] + '</span><em>' + (counts[kind] || 0) + '</em></label>';
        }).join('') +
        '<label class="plan-graph-filter-item"><input type="checkbox" data-phases' +
        (hidePhases ? '' : ' checked') + '><i style="background:#8b95a5"></i>' +
        '<span>包含子阶段</span><em>' + graph.nodes.filter(function (n) { return !n.isRoot; }).length + '</em></label>';
    }

    function closeFilter() {
      filterEl.hidden = true;
      filterBtn.setAttribute('aria-expanded', 'false');
    }

    filterBtn.addEventListener('click', function () {
      var show = filterEl.hidden;
      filterEl.hidden = !show;
      filterBtn.setAttribute('aria-expanded', show ? 'true' : 'false');
      if (show) renderFilter();
    });
    filterEl.addEventListener('click', function (event) {
      var btn = event.target.closest('.plan-graph-timebtn');
      if (!btn) return;
      timeWindow = Number(btn.dataset.ms);
      renderFilter();
      if (detailNode && !visible(detailNode)) closeDetail();
      syncStats();
      requestFrame();
    });
    filterEl.addEventListener('change', function (event) {
      var input = event.target;
      if (input.dataset.kind) {
        if (input.checked) hiddenKinds.delete(input.dataset.kind);
        else hiddenKinds.add(input.dataset.kind);
      } else if (input.hasAttribute('data-phases')) {
        hidePhases = !input.checked;
      }
      if (detailNode && !visible(detailNode)) closeDetail();
      syncStats();
      requestFrame();
    });

    /* ----- 刷新 ----- */

    overlay.querySelector('#plan-graph-refresh').addEventListener('click', function () {
      graph = buildGraph(plans);
      sim = createSimulation(graph);
      tiers = labelTiers(graph.nodes.length);
      searchHits = new Set();
      searchQuery = '';
      queryEl.value = '';
      hoverNode = null;
      hoverLink = null;
      nodeHoverProg.clear();
      linkHoverProg.clear();
      firstFitDone = false;
      closeDetail();
      hideTip();
      syncStats();
      if (!filterEl.hidden) renderFilter();
      for (var i = 0; i < 40; i += 1) sim.tick();   // MiCo warmupTicks 40
      requestFrame();
    });

    /* ----- 指针交互：平移 / 节点拖拽 / 双指缩放 ----- */

    var pointers = new Map();
    var dragState = null;
    var pinchStart = null;
    var moved = false;

    function localXY(event) {
      var rect = canvas.getBoundingClientRect();
      return [event.clientX - rect.left, event.clientY - rect.top];
    }

    canvas.addEventListener('pointerdown', function (event) {
      canvas.setPointerCapture(event.pointerId);
      var xy = localXY(event);
      pointers.set(event.pointerId, xy);
      moved = false;
      if (pointers.size === 2) {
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
        syncZoomUI();
        requestFrame();
        return;
      }
      if (dragState) {
        var dx = xy[0] - dragState.sx, dy = xy[1] - dragState.sy;
        if (Math.abs(dx) + Math.abs(dy) > 3) moved = true;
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
          openDetail(n);
          focusNode(n);
        } else if (detailNode) {
          closeDetail();   // MiCo onBackgroundClick 关详情
        }
      }
      dragState = null;
      requestFrame();
    }
    canvas.addEventListener('pointerup', endPointer);
    canvas.addEventListener('pointercancel', function (event) {
      pointers.delete(event.pointerId);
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
      animateTo(view.zoom * 0.8, view.cx, view.cy, 200);
    });
    zinBtn.addEventListener('click', function () {
      animateTo(view.zoom * 1.25, view.cx, view.cy, 200);
    });

    /* ----- 关闭与按键层级 ----- */

    function close() {
      if (destroyed) return;
      destroyed = true;
      resizeObserver.disconnect();
      sim.stop();
      clearTimeout(searchTimer);
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onDocPointerDown);
      window.removeEventListener('hashchange', close);
      overlay.remove();
      if (!document.querySelector('.expense-modal')) {
        document.body.classList.remove('modal-open');
      }
      if (opts.onClose) opts.onClose();
    }

    // 安卓返回键 / Esc 共用：搜索结果 → 筛选面板 → 详情卡 → 图谱页，逐层退出。
    function back() {
      if (!resultsEl.hidden) { resultsEl.hidden = true; return; }
      if (!filterEl.hidden) { closeFilter(); return; }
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

    /* ----- 启动：MiCo warmupTicks 40，收敛后分离 + fit ----- */

    resize();
    syncStats();
    syncZoomUI();
    for (var i = 0; i < 40; i += 1) sim.tick();
    canvas.style.cursor = 'grab';
    requestFrame();

    // 供计划页 close() 走完整清理（ResizeObserver / 帧循环 / document 监听）。
    overlay.__planGraphClose = close;
    overlay.__planGraphBack = back;
    return { close: close, overlay: overlay };
  }

  root.PlanGraph = { open: open };
})(typeof window !== 'undefined' ? window : null);
