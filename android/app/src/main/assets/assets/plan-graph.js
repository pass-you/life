/* 计划图谱适配器 —— 计划树的数据 / 着色 / 详情卡 / 文案；通用引擎见 graph-core.js。
 *
 * 入口：PlanGraph.open({ plans, renderMarkdown, onClose })（签名与旧版一致）
 *   plans         当前计划树（state.plans，只读，不修改）
 *   renderMarkdown  app.js 的 Markdown 渲染器（详情卡片正文用）
 *
 * 分类：计划状态（进行中 / 不限截止 / 未开始 / 已超时 / 已完成，MiCo hash 色）；
 * 根计划 = 方形 topic 节点（MiCo topic 色），阶段 = 圆形状态节点，边 = 「阶段」。
 * 时间档：按阶段 start 过滤；「最近一次」= 最近新增的根计划整棵子树。
 * 详情卡与「我的计划」卡片一致：标题+徽标 / 倒计时（每秒刷新）+百分比 /
 * Markdown 正文 / 完成度进度条 / 起止时间行。
 */
(function (root) {
  'use strict';

  if (root.PlanGraph) return;

  var TOPIC_COLOR = '#f0883e';   // MiCo topic 色（计划根 = 主题）
  var KIND_LABELS = {
    running: '进行中', open: '不限截止', pending: '未开始',
    overdue: '已超时', done: '已完成'
  };
  var KIND_ORDER = ['running', 'open', 'pending', 'overdue', 'done'];
  // MiCo 标签优先级里的类别权重（U 表）；计划状态类比 Task/Goal 档。
  var KIND_WEIGHT = { running: 1.5, open: 1, pending: 1, overdue: 2, done: 0.6 };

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

  function buildGraph(plans) {
    var nodes = [], links = [], rootIds = [];
    var rootIndex = -1;
    (function walk(list, path, parentId, rootId) {
      list.forEach(function (node, i) {
        var p = path.concat(i);
        var id = p.join('.');
        var rid = rootId;
        if (rid === null) { rootIndex += 1; rid = rootIndex; rootIds.push(id); }
        var info = root.PlanRecord.countdownInfo(node);
        var title = nodeTitle(node.text) || '（未填写内容）';
        nodes.push({
          id: id, title: title, kind: info.kind,
          isRoot: p.length === 1,
          communityId: rid,           // MiCo 社区向心力按 communityId 聚簇
          data: node
        });
        if (parentId !== null) links.push({ source: parentId, target: id, label: '阶段' });
        walk(node.children || [], p, id, rid);
      });
    })(plans || [], [], null, null);
    return { nodes: nodes, links: links, rootIds: rootIds };
  }

  function open(opts) {
    var raw = buildGraph(opts.plans || []);
    var esc = root.LifeGraph.esc;
    var kinds = KIND_ORDER.map(function (k) {
      return {
        key: k, label: KIND_LABELS[k],
        color: root.LifeGraph.hashColor(KIND_LABELS[k]),
        weight: KIND_WEIGHT[k]
      };
    });

    return root.LifeGraph.open({
      storageKey: 'plan_graph_state',
      eyebrow: '计划', title: '计划图谱', canvasLabel: '计划关系网络图',
      kinds: kinds, kindMenuLabel: '类型',
      buildGraph: function () { return raw; },
      nodeColor: function (n, kindColor) { return n.isRoot ? TOPIC_COLOR : kindColor(n.kind); },
      timeVisible: function (n, t, windowMs) {
        if (t === 'latest') {
          var rid = raw.rootIds.length ? raw.rootIds[raw.rootIds.length - 1] : null;
          return rid !== null && (n.id === rid || n.id.indexOf(rid + '.') === 0);
        }
        var start = n.data.start;
        return !(start !== null && start < Date.now() - windowMs);
      },
      tipMeta: function (n) { return (n.isRoot ? '计划' : '阶段') + ' · ' + KIND_LABELS[n.kind]; },
      detailHtml: function (n) {
        var node = n.data;
        var timeText = (node.start !== null ? root.PlanRecord.formatTime(node.start) : '未设开始') +
          ' → ' + (node.end !== null ? root.PlanRecord.formatTime(node.end) : '不限截止');
        var info = root.PlanRecord.countdownInfo(node);
        return '<div class="graph-detail-head">' +
          '<div class="graph-detail-titlewrap">' +
          '<h3 class="graph-detail-title">' + esc(n.title) + '</h3>' +
          '<span class="graph-detail-kind">' + (n.isRoot ? '计划' : '阶段') + '</span></div>' +
          '<button type="button" class="graph-detail-close" aria-label="关闭详情">' +
          '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg></button></div>' +
          '<div class="graph-detail-statusrow">' +
          '<span class="graph-detail-cd is-' + info.kind + '">' + esc(info.text) + '</span>' +
          '<span class="graph-detail-percent">' + node.progress + '%</span></div>' +
          '<div class="graph-detail-body md-body" id="graph-detail-body">' +
          '<div class="graph-skeleton" aria-label="加载详情中">' +
          '<span style="width:92%"></span><span style="width:84%"></span><span style="width:68%"></span></div>' +
          '</div>' +
          '<div class="graph-detail-bar" aria-hidden="true"><span style="width:' + node.progress + '%"></span></div>' +
          '<p class="graph-detail-time">' + esc(timeText) + '</p>';
      },
      detailSource: function (n) { return n.data.text; },
      detailTick: function (n) { return root.PlanRecord.countdownInfo(n.data); },
      statsText: function (s) {
        var tail = s.rootCount + ' 个计划，' + s.nodeCount + ' 个节点，' + s.linkCount + ' 条关联';
        if (s.time === 'latest') return '最近一次新增：' + tail;
        if (s.time === 'all') return '全部计划图谱：' + tail;
        return s.timeLabel + '新增：' + tail;
      },
      emptyText: function (s) {
        if (!s.hasNodes) return '当前还没有计划数据。先新建一个计划，再回来看它的图谱。';
        if (!s.timeCount) return s.time === 'latest' ? '最近一次暂无新增计划' : '当前时间范围内没有计划，试试放宽时间档';
        if (!s.visibleCount) return '当前时间范围内没有勾选类型的节点，试试放宽时间档或勾选更多类型';
        return '';
      },
      renderMarkdown: opts.renderMarkdown,
      onClose: opts.onClose
    });
  }

  root.PlanGraph = { open: open };
})(typeof window !== 'undefined' ? window : null);