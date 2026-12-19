/* 花笺图谱适配器 —— 分类 / 便签的数据、着色、详情卡与文案；通用引擎见 graph-core.js。
 *
 * 入口：NotepaperGraph.open({ data, renderMarkdown, onClose })
 *   data  当前花笺数据（state.notepaper，只读，不修改；回收站不入图）
 *
 * 分类：便签所属分类（含「未分类」），色 = MiCo 未知类别 hash 色；
 * 分类 = 方形根节点（社区聚簇中心），便签 = 圆形节点，边 = 「归属」。
 * 空分类也成根节点（孤立方形）；「未分类」根只在有未分类便签时出现。
 * 时间档：按便签 createdAt 过滤（分类根恒可见）；「最近一次」= 最新创建的
 * 便签（列表首位）及其分类根。
 * 详情卡：便签 = 标题+「花笺」徽标 / 钉住·分类 + 字数 / Markdown 正文 /
 * 创建·更新时间行；分类 = 标题+「分类」徽标 / 笺数 + 总字数 / 成员清单。
 */
(function (root) {
  'use strict';

  if (root.NotepaperGraph) return;

  var UNCAT_KEY = 'u';
  function catKey(name) { return name ? 'c:' + name : UNCAT_KEY; }
  function catLabel(key) { return key === UNCAT_KEY ? '未分类' : key.slice(2); }

  function stampMs(stamp) {
    var t = Date.parse(String(stamp || '').replace(' ', 'T'));
    return Number.isFinite(t) ? t : null;
  }

  function buildGraph(data) {
    var R = root.NotepaperRecord;
    var nodes = [], links = [];
    var cats = data.cats || [];
    var notes = data.notes || [];
    var latestNote = null;   // 「最近一次」= 创建时间最新的便签
    notes.forEach(function (note) {
      if (!latestNote || note.createdAt > latestNote.createdAt) latestNote = note;
    });
    var rootIndexOf = new Map();   // 分类名（''=未分类）→ 根节点 id
    var rootCidOf = new Map();     // 根节点 id → 社区 id（布局聚簇用）

    // 根节点 id 含分类名（cat-c:名称 / cat-u）：增删分类不再让其他根 id 位移，
    // 图谱勾选状态 / 详情卡指针跨会话稳定；改名 / 删除由 notepaper.js 同步迁移。
    function addRoot(name, cid) {
      var id = 'cat-' + catKey(name);
      rootIndexOf.set(name, id);
      rootCidOf.set(id, cid);
      nodes.push({
        id: id, title: name || '未分类', kind: catKey(name),
        isRoot: true, communityId: cid,
        data: { category: name }
      });
      return id;
    }
    cats.forEach(function (name, i) { addRoot(name, i); });
    var hasUncat = notes.some(function (note) { return !note.category; });
    if (hasUncat) addRoot('', cats.length);

    notes.forEach(function (note) {
      var rid = rootIndexOf.get(note.category);
      if (rid == null) rid = addRoot(note.category, nodes.length);   // 兜底：分类列表缺项
      nodes.push({
        id: note.id, title: R.displayTitle(note), kind: catKey(note.category),
        isRoot: false, communityId: rootCidOf.get(rid),
        data: { note: note }
      });
      links.push({ source: rid, target: note.id, label: '归属' });
    });

    return { nodes: nodes, links: links, latestNote: latestNote, rootIndexOf: rootIndexOf };
  }

  function open(opts) {
    var data = opts.data || { cats: [], notes: [] };
    var R = root.NotepaperRecord;
    var esc = root.LifeGraph.esc;
    var raw = buildGraph(data);

    // 类型表 = 分类表（未分类在前，与花笺列表侧栏同序）。
    var kindKeys = [UNCAT_KEY].concat((data.cats || []).map(function (name) { return 'c:' + name; }));
    var kinds = kindKeys.map(function (key) {
      var label = catLabel(key);
      return { key: key, label: label, color: root.LifeGraph.hashColor(label), weight: 1 };
    });

    function notesOf(name) {
      return (data.notes || []).filter(function (note) { return (note.category || '') === name; });
    }

    return root.LifeGraph.open({
      storageKey: 'notepaper_graph_state',
      eyebrow: '花笺', title: '花笺图谱', canvasLabel: '花笺关系网络图',
      kinds: kinds, kindMenuLabel: '分类',
      buildGraph: function () { return raw; },
      nodeColor: function (n, kindColor) { return kindColor(n.kind); },
      timeVisible: function (n, t, windowMs) {
        if (n.isRoot) return true;   // 分类无时间属性，恒可见（同计划根未设 start）
        if (t === 'latest') {
          if (!raw.latestNote) return false;
          return n.id === raw.latestNote.id ||
            n.id === raw.rootIndexOf.get(raw.latestNote.category || '');
        }
        var created = stampMs(n.data.note.createdAt);
        return !(created !== null && created < Date.now() - windowMs);
      },
      tipMeta: function (n) {
        if (n.isRoot) return '分类 · ' + notesOf(n.data.category).length + ' 笺';
        var note = n.data.note;
        return (note.pinned ? '钉住 · ' : '') + '花笺 · ' + (note.category || '未分类');
      },
      detailHtml: function (n) {
        var head = '<div class="graph-detail-head">' +
          '<div class="graph-detail-titlewrap">' +
          '<h3 class="graph-detail-title">' + esc(n.title) + '</h3>' +
          '<span class="graph-detail-kind">' + (n.isRoot ? '分类' : '花笺') + '</span></div>' +
          '<button type="button" class="graph-detail-close" aria-label="关闭详情">' +
          '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg></button></div>';
        var body = '<div class="graph-detail-body md-body" id="graph-detail-body">' +
          '<div class="graph-skeleton" aria-label="加载详情中">' +
          '<span style="width:92%"></span><span style="width:84%"></span><span style="width:68%"></span></div>' +
          '</div>';
        if (n.isRoot) {
          var list = notesOf(n.data.category);
          var chars = list.reduce(function (sum, note) { return sum + R.countChars(note.content); }, 0);
          return head +
            '<div class="graph-detail-statusrow">' +
            '<span class="graph-detail-cd">' + list.length + ' 笺</span>' +
            '<span class="graph-detail-percent">共 ' + chars + ' 字</span></div>' + body;
        }
        var note = n.data.note;
        return head +
          '<div class="graph-detail-statusrow">' +
          '<span class="graph-detail-cd">' + esc((note.pinned ? '钉住 · ' : '') + (note.category || '未分类')) + '</span>' +
          '<span class="graph-detail-percent">' + R.countChars(note.content) + ' 字</span></div>' + body +
          '<p class="graph-detail-time">创建 ' + esc(note.createdAt) + ' · 更新 ' + esc(note.updatedAt) + '</p>';
      },
      detailSource: function (n) {
        if (!n.isRoot) return n.data.note.content;
        var list = notesOf(n.data.category);
        if (!list.length) return '';
        return list.map(function (note) {
          return '- ' + (note.pinned ? '📌 ' : '') + R.displayTitle(note);
        }).join('\n');
      },
      statsText: function (s) {
        var tail = s.rootCount + ' 个分类，' + s.nodeCount + ' 个节点，' + s.linkCount + ' 条关联';
        if (s.time === 'latest') return '最近一次新增：' + tail;
        if (s.time === 'all') return '全部花笺图谱：' + tail;
        return s.timeLabel + '新增：' + tail;
      },
      emptyText: function (s) {
        if (!s.hasNodes) return '当前还没有花笺数据。先新建一张花笺，再回来看它的图谱。';
        if (!s.timeCount) return s.time === 'latest' ? '最近一次暂无新增花笺' : '当前时间范围内没有花笺，试试放宽时间档';
        if (!s.visibleCount) return '当前时间范围内没有勾选分类的节点，试试放宽时间档或勾选更多分类';
        return '';
      },
      renderMarkdown: opts.renderMarkdown,
      onClose: opts.onClose
    });
  }

  root.NotepaperGraph = { open: open };
})(typeof window !== 'undefined' ? window : null);