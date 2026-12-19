/* fushi-srs.js —— Fushi 制卡 + SM-2 复习 + 牌组 + 热力图 + Anki 导出
 *
 * 界面对照原版复习页：牌组卡（新卡/到期/总量 + 复习这个牌组）+ 学习热力图 +
 * 未来 7 天到期；答题页左词头/原句/来源、右释义，四档评分（重来/困难/良好/简单）。
 * 卡片存 MD「## Fushi」### 卡片（fushi-record.js 编解码），SM-2 与语言学习同口径。
 * 制卡入口：阅读器选词 / 查词弹窗 / 视频字幕整句 / 查词页 / 游戏台词 / 歌词。
 * 导出：AnkiConnect（addNotes）或 TSV 文本。
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.FushiSrs = api;
})(typeof window !== 'undefined' ? window : null, function (root) {
  'use strict';

  let cfg = null;
  function configure(options) { cfg = options || {}; }
  function data() { return cfg && cfg.getData ? cfg.getData() : null; }
  function changed() { if (cfg && cfg.onChange) cfg.onChange(); }
  function notice(msg, isErr) { if (cfg && cfg.notice) cfg.notice(msg, isErr); }
  function today() { return root.FushiRecord.dayKey(Date.now()); }

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  /* ---------------- SM-2（与语言学习同算法） ---------------- */

  function sm2(card, q) {
    let ef = card ? card.ef : 2.5;
    let reps = card ? card.reps : 0;
    let iv = card ? card.iv : 0;
    if (q >= 3) {
      reps += 1;
      if (reps === 1) iv = 1;
      else if (reps === 2) iv = 6;
      else iv = Math.max(1, Math.round(iv * ef));
      ef += 0.1 - (5 - q) * (0.08 + (5 - q) * 0.02);
      if (ef < 1.3) ef = 1.3;
      if (ef > 3) ef = 3;
    } else {
      reps = 0;
      iv = 0;
    }
    const dueMs = Date.now() + iv * 86400000;
    return { ef: Math.round(ef * 100) / 100, reps: reps, iv: iv, due: root.FushiRecord.dayKey(dueMs) };
  }

  /* ---------------- 打卡统计 ---------------- */

  function bump(field) {
    const d = data();
    if (!d) return;
    const day = today();
    if (!d.days[day]) d.days[day] = { n: 0, r: 0, l: 0, m: 0, w: 0 };
    d.days[day][field] = (d.days[day][field] || 0) + 1;
    changed();
    if (cfg && cfg.onStats) cfg.onStats();
  }

  // 查词打卡 + 历史记录（原版查词历史）。
  function logLookup(text) {
    bump('l');
    const d = data();
    if (!d || !text) return;
    const t = root.FushiRecord.lineText(text, 60);
    d.history = d.history.filter(function (h) { return h.t !== t; });
    d.history.push({ t: t, d: today() });
    if (d.history.length > 200) d.history = d.history.slice(-200);
    changed();
  }

  // 阅读 / 观看分钟打卡（首页「今日」与热力图口径）。
  function logMinutes(field, minutes) {
    const d = data();
    if (!d || (field !== 'm' && field !== 'w')) return;
    const n = Math.round(minutes);
    if (!Number.isFinite(n) || n <= 0) return;
    const day = today();
    if (!d.days[day]) d.days[day] = { n: 0, r: 0, l: 0, m: 0, w: 0 };
    d.days[day][field] = Math.min(1440, (d.days[day][field] || 0) + n);
    changed();
    if (cfg && cfg.onStats) cfg.onStats();
  }

  // 收藏词（原版查词弹窗 ☆）。返回收藏后状态。
  function toggleFav(word, reading) {
    const d = data();
    if (!d || !word) return false;
    const w = root.FushiRecord.lineText(word, 60);
    const r = root.FushiRecord.lineText(reading || '', 60);
    const at = d.favs.findIndex(function (f) { return f.w === w; });
    if (at >= 0) { d.favs.splice(at, 1); changed(); return false; }
    d.favs.push({ w: w, r: r, d: today() });
    if (d.favs.length > 500) d.favs = d.favs.slice(-500);
    changed();
    return true;
  }
  function isFav(word) {
    const d = data();
    if (!d || !word) return false;
    const w = root.FushiRecord.lineText(word, 60);
    return d.favs.some(function (f) { return f.w === w; });
  }

  /* ---------------- 制卡 ---------------- */

  // payload: { word, reading, defs[], sentence, source, sentenceOnly, deck }
  function mine(payload) {
    const d = data();
    if (!d) return false;
    let word = root.FushiRecord.lineText(payload.word || '', 60);
    const reading = root.FushiRecord.lineText(payload.reading || '', 60);
    const sentence = root.FushiRecord.lineText(payload.sentence || '', 300);
    if (!word && sentence) word = sentence.slice(0, 40); // 整句卡：句首做正面
    if (!word) { notice('没有可制卡的内容', true); return false; }
    const id = root.FushiRecord.cardId(word, reading);
    const deck = root.FushiRecord.lineText(payload.deck || '', 60) || 'Default';
    if (d.cards[id]) {
      // 已存在：补语境不重置进度。
      const card = d.cards[id];
      if (!card.s && sentence) { card.s = sentence; changed(); }
      notice('「' + word + '」已在卡片库');
      return false;
    }
    const defs = (payload.defs || []).slice(0, 4).join('；');
    d.cards[id] = {
      ef: 2.5, reps: 0, iv: 0, due: today(),
      s: sentence,
      tr: root.FushiRecord.lineText(defs, 300),
      src: root.FushiRecord.lineText(payload.source || '', 120),
      deck: deck,
      added: today()
    };
    bump('n');
    notice('「' + word + '」已制卡 · ' + deck + '，今天复习');
    return true;
  }

  function removeCard(id) {
    const d = data();
    if (!d || !d.cards[id]) return;
    delete d.cards[id];
    changed();
  }

  /* ---------------- 牌组 ---------------- */

  function decks() {
    const d = data();
    const map = new Map();
    if (d) {
      Object.keys(d.cards).forEach(function (id) {
        const c = d.cards[id];
        const name = c.deck || 'Default';
        let g = map.get(name);
        if (!g) { g = { name: name, total: 0, due: 0, fresh: 0 }; map.set(name, g); }
        g.total += 1;
        if (c.due <= today()) {
          if (c.reps === 0 && c.iv === 0) g.fresh += 1;
          else g.due += 1;
        }
      });
    }
    if (!map.has('Default')) map.set('Default', { name: 'Default', total: 0, due: 0, fresh: 0 });
    return Array.from(map.values()).sort(function (a, b) {
      if (a.name === 'Default') return -1;
      if (b.name === 'Default') return 1;
      return a.name.localeCompare(b.name);
    });
  }

  /* ---------------- 复习队列 ---------------- */

  // 到期卡（含今天新卡），新卡按每日上限截断；deck 为空时全部牌组。
  function dueQueue(deck) {
    const d = data();
    if (!d) return [];
    const t = today();
    const limit = d.prefs.daily;
    const due = [];
    const fresh = [];
    Object.keys(d.cards).forEach(function (id) {
      const card = d.cards[id];
      if (deck && (card.deck || 'Default') !== deck) return;
      if (card.due > t) return;
      if (card.reps === 0 && card.iv === 0 && card.added === t) fresh.push({ id: id, card: card, isNew: true });
      else due.push({ id: id, card: card, isNew: card.reps === 0 });
    });
    due.sort(function (a, b) { return a.card.due < b.card.due ? -1 : 1; });
    fresh.sort(function (a, b) { return a.id < b.id ? -1 : 1; });
    return due.concat(fresh.slice(0, limit));
  }

  function stats() {
    const d = data();
    if (!d) return { total: 0, due: 0, todayNew: 0, todayReview: 0, todayLookup: 0, streak: 0 };
    const t = today();
    const rec = d.days[t] || { n: 0, r: 0, l: 0 };
    // 连续打卡天数（今天没打卡则从昨天起算）。
    let streak = 0;
    let cursor = Date.now();
    if (!d.days[t]) cursor -= 86400000;
    while (d.days[root.FushiRecord.dayKey(cursor)]) {
      streak += 1;
      cursor -= 86400000;
    }
    return {
      total: Object.keys(d.cards).length,
      due: dueQueue().length,
      todayNew: rec.n, todayReview: rec.r, todayLookup: rec.l,
      streak: streak
    };
  }

  /* ---------------- 复习页：牌组列表 + 热力图（原版布局） ---------------- */

  function heatmapHtml() {
    const d = data();
    const days = (d && d.days) || {};
    // 近 12 周（84 天），列 = 周，行 = 周一到周日。
    const cells = [];
    const now = new Date();
    now.setHours(0, 0, 0, 0);
    const dow = (now.getDay() + 6) % 7; // 周一=0
    const start = new Date(now.getTime() - (83 + dow) * 86400000);
    let max = 1;
    for (let i = 0; i < 84 + dow + 1; i += 1) {
      const day = new Date(start.getTime() + i * 86400000);
      if (day > now) break;
      const key = root.FushiRecord.dayKey(day.getTime());
      const rec = days[key];
      const n = rec ? rec.n + rec.r : 0;
      if (n > max) max = n;
      cells.push({ key: key, n: n });
    }
    const level = function (n) {
      if (!n) return 0;
      const ratio = n / max;
      return ratio > 0.75 ? 4 : ratio > 0.5 ? 3 : ratio > 0.25 ? 2 : 1;
    };
    return '<div class="fushi-heatmap" role="img" aria-label="近三个月学习热力图">' +
      cells.map(function (cell) {
        return '<span class="fushi-heat-cell lv' + level(cell.n) + '" title="' + cell.key + ' · ' + cell.n + ' 张"></span>';
      }).join('') + '</div>' +
      '<p class="fushi-heat-legend">少 <span class="fushi-heat-cell lv0"></span><span class="fushi-heat-cell lv1"></span><span class="fushi-heat-cell lv2"></span><span class="fushi-heat-cell lv3"></span><span class="fushi-heat-cell lv4"></span> 多</p>';
  }

  function next7Html() {
    const d = data();
    if (!d) return '';
    const rows = [];
    for (let i = 0; i < 7; i += 1) {
      const day = root.FushiRecord.dayKey(Date.now() + i * 86400000);
      let n = 0;
      Object.keys(d.cards).forEach(function (id) { if (d.cards[id].due === day) n += 1; });
      rows.push({ day: day.slice(5), n: n });
    }
    const max = Math.max(1, ...rows.map(function (r) { return r.n; }));
    return '<div class="fushi-next7">' + rows.map(function (r) {
      return '<span class="fushi-next7-col" title="' + r.day + ' 到期 ' + r.n + ' 张">' +
        '<span class="fushi-next7-bar" style="height:' + Math.round(r.n / max * 44 + 2) + 'px"></span>' +
        '<small>' + r.day + '</small></span>';
    }).join('') + '</div>';
  }

  // renderReview(box, deck)：deck 空 → 牌组页；有值 → 答题页。
  function renderReview(box, deck) {
    if (deck) return renderSession(box, deck);
    const groups = decks();
    const s = stats();
    box.innerHTML =
      '<header class="fushi-page-title"><div class="fushi-page-title-row">' +
      '<h2>复习</h2>' + (s.due ? '<span class="fushi-title-badge">' + s.due + '</span>' : '') +
      '</div><div class="fushi-page-actions">' +
      '<button type="button" class="btn btn-sm" data-fsr-export>导出到 Anki</button>' +
      '</div></header>' +
      '<div class="fushi-deck-grid">' + groups.map(function (g) {
        const actionable = g.due + g.fresh;
        return '<section class="fushi-deck-card">' +
          '<h3>' + esc(g.name) + '</h3>' +
          '<div class="fushi-deck-counts">' +
          '<span class="fushi-deck-new">' + g.fresh + '<small>新卡</small></span>' +
          '<span class="fushi-deck-due">' + g.due + '<small>到期</small></span>' +
          '<span>' + g.total + '<small>总量</small></span>' +
          '</div>' +
          '<div class="settings-actions">' +
          '<button type="button" class="btn btn-sm' + (actionable ? ' btn-primary' : '') + '" data-fsr-deck="' + esc(g.name) + '"' +
          (actionable ? '' : ' disabled') + '>复习这个牌组</button>' +
          '<button type="button" class="btn btn-sm" data-fsr-browse>浏览卡片</button>' +
          '</div></section>';
      }).join('') + '</div>' +
      '<div class="fushi-review-stats">' +
      '<section class="fushi-dash-card"><h3>学习活动</h3>' + heatmapHtml() +
      '<p class="fushi-dash-note">连续打卡 ' + s.streak + ' 天 · 今日新卡 ' + s.todayNew + ' · 复习 ' + s.todayReview + ' · 查词 ' + s.todayLookup + '</p></section>' +
      '<section class="fushi-dash-card"><h3>未来 7 天到期</h3>' + next7Html() + '</section>' +
      '</div>';
    box.querySelectorAll('[data-fsr-deck]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        if (cfg && cfg.onReviewDeck) cfg.onReviewDeck(btn.getAttribute('data-fsr-deck'));
      });
    });
    box.querySelectorAll('[data-fsr-browse]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        if (cfg && cfg.onManageCards) cfg.onManageCards();
      });
    });
    box.querySelector('[data-fsr-export]').addEventListener('click', exportDialog);
    return null;
  }

  /* ---------------- 答题页（原版：左词头/原句，右释义，四档评分） ---------------- */

  function renderSession(box, deck) {
    const queue = dueQueue(deck);
    let idx = 0;
    let revealed = false;
    let done = { ok: 0, fuzzy: 0, fail: 0 };

    function paint() {
      const s = stats();
      if (idx >= queue.length) {
        box.innerHTML =
          '<div class="fushi-review-done">' +
          '<p class="fushi-review-emoji">🎉</p>' +
          '<h3>' + (queue.length ? '本轮复习完成' : '「' + esc(deck) + '」没有到期卡片') + '</h3>' +
          (queue.length ? '<p>良好 ' + done.ok + ' · 困难 ' + done.fuzzy + ' · 重来 ' + done.fail + '</p>' : '') +
          '<p class="settings-hint">卡片 ' + s.total + ' 张 · 连续打卡 ' + s.streak + ' 天 · 今日查词 ' + s.todayLookup + ' 次</p>' +
          '<div class="settings-actions">' +
          '<button type="button" class="btn btn-sm btn-primary" data-fsr-back-decks>返回牌组</button>' +
          '<button type="button" class="btn btn-sm" data-fsr-cards>管理卡片</button>' +
          '<button type="button" class="btn btn-sm" data-fsr-export>导出到 Anki</button>' +
          '</div></div>';
        wireTail();
        return;
      }
      const entry = queue[idx];
      const sep = entry.id.indexOf('|');
      const word = entry.id.slice(0, sep);
      const reading = entry.id.slice(sep + 1);
      const card = entry.card;
      box.innerHTML =
        '<div class="fushi-review-card">' +
        '<div class="fushi-review-progress">' +
        '<button type="button" class="btn btn-sm" data-fsr-back-decks>‹ 牌组</button>' +
        '<span>' + esc(deck) + ' · ' + (idx + 1) + ' / ' + queue.length + (entry.isNew ? ' · 新卡' : ' · 复习') + '</span>' +
        '<button type="button" class="fushi-review-speak" data-fsr-speak aria-label="朗读">🔊</button>' +
        '</div>' +
        '<div class="fushi-review-cols">' +
        '<div class="fushi-review-front">' +
        '<p class="fushi-review-word">' + esc(word) + '</p>' +
        (revealed && reading && reading !== word ? '<p class="fushi-review-reading">' + esc(reading) + '</p>' : '') +
        (card.s ? '<p class="fushi-review-sentence">' + highlightWord(card.s, word) + '</p>' : '') +
        (card.src ? '<p class="fushi-review-src">来源：' + esc(card.src) + '</p>' : '') +
        '</div>' +
        (revealed ?
          '<div class="fushi-review-back">' +
          (card.tr ? '<p class="fushi-review-defs">' + esc(card.tr) + '</p>' : '<p class="fushi-review-defs fushi-muted">（无释义，自评记忆）</p>') +
          '</div>' : '') +
        '</div>' +
        (revealed ?
          '<div class="fushi-review-grades">' +
          '<button type="button" class="btn fushi-grade fushi-grade-fail" data-fsr-q="1">重来<small>' + nextIvLabel(card, 1) + '</small></button>' +
          '<button type="button" class="btn fushi-grade fushi-grade-fuzzy" data-fsr-q="3">困难<small>' + nextIvLabel(card, 3) + '</small></button>' +
          '<button type="button" class="btn fushi-grade fushi-grade-ok" data-fsr-q="4">良好<small>' + nextIvLabel(card, 4) + '</small></button>' +
          '<button type="button" class="btn fushi-grade fushi-grade-easy" data-fsr-q="5">简单<small>' + nextIvLabel(card, 5) + '</small></button>' +
          '</div>'
          :
          '<div class="fushi-review-grades">' +
          '<button type="button" class="btn btn-primary fushi-reveal" data-fsr-reveal>显示答案</button>' +
          '</div>') +
        '</div>';
      box.querySelector('[data-fsr-speak]').addEventListener('click', function () {
        if (root.FushiDict) root.FushiDict.speak(word);
      });
      box.querySelectorAll('[data-fsr-back-decks]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          if (cfg && cfg.onReviewDeck) cfg.onReviewDeck('');
        });
      });
      const revealBtn = box.querySelector('[data-fsr-reveal]');
      if (revealBtn) revealBtn.addEventListener('click', function () { revealed = true; paint(); });
      box.querySelectorAll('[data-fsr-q]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          const q = Number(btn.getAttribute('data-fsr-q'));
          grade(entry, q);
        });
      });
    }
    function highlightWord(sentence, word) {
      const at = sentence.indexOf(word);
      if (at < 0 || !word) return esc(sentence);
      return esc(sentence.slice(0, at)) + '<mark>' + esc(word) + '</mark>' + esc(sentence.slice(at + word.length));
    }
    function nextIvLabel(card, q) {
      const next = sm2(card, q);
      if (q === 1) return '本轮再见';
      return next.iv <= 1 ? '1 天' : next.iv + ' 天';
    }
    function grade(entry, q) {
      const d = data();
      if (!d) return;
      const card = d.cards[entry.id];
      if (!card) { idx += 1; revealed = false; paint(); return; }
      const next = sm2(card, q);
      card.ef = next.ef; card.reps = next.reps; card.iv = next.iv; card.due = next.due;
      bump('r');
      if (q === 1) {
        done.fail += 1;
        queue.push(entry); // 重来的卡本轮末尾重现
      } else if (q === 3) done.fuzzy += 1;
      else done.ok += 1;
      idx += 1;
      revealed = false;
      paint();
    }
    function wireTail() {
      box.querySelectorAll('[data-fsr-back-decks]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          if (cfg && cfg.onReviewDeck) cfg.onReviewDeck('');
        });
      });
      const cardsBtn = box.querySelector('[data-fsr-cards]');
      if (cardsBtn) cardsBtn.addEventListener('click', function () {
        if (cfg && cfg.onManageCards) cfg.onManageCards();
      });
      const exportBtn = box.querySelector('[data-fsr-export]');
      if (exportBtn) exportBtn.addEventListener('click', function () { exportDialog(); });
    }
    paint();
    return null;
  }

  /* ---------------- 卡片浏览（原版 srs_browse：表格 + 牌组筛选） ---------------- */

  function renderCards(box) {
    const d = data();
    const ids = d ? Object.keys(d.cards).sort() : [];
    box.innerHTML =
      '<div class="fushi-cards-head">' +
      '<button type="button" class="btn btn-sm" data-fsr-back-review>‹ 复习</button>' +
      '<b>卡片库 · ' + ids.length + ' 张</b>' +
      '<div class="settings-actions">' +
      '<button type="button" class="btn btn-sm" data-fsr-export>导出到 Anki</button>' +
      '<button type="button" class="btn btn-sm" data-fsr-tsv>导出 TSV</button>' +
      '</div></div>' +
      (ids.length ? '<div class="fushi-cards-list">' + ids.map(function (id) {
        const card = d.cards[id];
        const sep = id.indexOf('|');
        const word = id.slice(0, sep);
        const reading = id.slice(sep + 1);
        return '<div class="fushi-card-row">' +
          '<span class="fushi-card-word"><b>' + esc(word) + '</b>' +
          (reading && reading !== word ? '<small>' + esc(reading) + '</small>' : '') + '</span>' +
          '<span class="fushi-card-deck">' + esc(card.deck || 'Default') + '</span>' +
          '<span class="fushi-card-due">' + esc(card.due) + ' · ' + card.iv + '天</span>' +
          '<button type="button" class="fushi-card-del" data-fsr-del="' + esc(id) + '" aria-label="删除卡片">×</button>' +
          '</div>';
      }).join('') + '</div>' : '<p class="fushi-side-empty">还没有卡片。阅读 / 看视频时点词制卡，或在查词页手动添加。</p>');
    box.querySelector('[data-fsr-back-review]').addEventListener('click', function () {
      if (cfg && cfg.onReviewDeck) cfg.onReviewDeck('');
    });
    box.querySelector('[data-fsr-export]').addEventListener('click', exportDialog);
    box.querySelector('[data-fsr-tsv]').addEventListener('click', exportTsv);
    box.querySelectorAll('[data-fsr-del]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        const id = btn.getAttribute('data-fsr-del');
        if (!root.confirm('删除卡片「' + id.split('|')[0] + '」？复习进度一并删除。')) return;
        removeCard(id);
        renderCards(box);
      });
    });
    return null;
  }

  /* ---------------- Anki / TSV 导出 ---------------- */

  function cardNotes() {
    const d = data();
    if (!d) return [];
    return Object.keys(d.cards).sort().map(function (id) {
      const card = d.cards[id];
      const sep = id.indexOf('|');
      const word = id.slice(0, sep);
      const reading = id.slice(sep + 1);
      const front = word + (reading && reading !== word ? '（' + reading + '）' : '');
      const back = [card.tr, card.s, card.src ? '来源：' + card.src : ''].filter(Boolean).join('<br>');
      return { front: front, back: back, word: word, reading: reading, card: card };
    });
  }

  async function ankiInvoke(action, params) {
    const d = data();
    const url = d && d.prefs.anki;
    if (!url) throw new Error('先在设置填写 AnkiConnect 地址（默认 http://127.0.0.1:8765）');
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: action, version: 6, params: params || {} })
    });
    if (!resp.ok) throw new Error('AnkiConnect HTTP ' + resp.status);
    const json = await resp.json();
    if (json.error) throw new Error(String(json.error));
    return json.result;
  }

  async function exportAnki() {
    const d = data();
    const notes = cardNotes();
    if (!notes.length) throw new Error('没有可导出的卡片');
    // 按 Fushi 牌组映射到 Anki 牌组：设置牌组::卡片牌组（Default 直接用设置牌组）。
    const deckNames = [];
    notes.forEach(function (n) {
      const sub = n.card.deck || 'Default';
      const name = sub === 'Default' ? d.prefs.deck : d.prefs.deck + '::' + sub;
      if (deckNames.indexOf(name) < 0) deckNames.push(name);
    });
    for (let i = 0; i < deckNames.length; i += 1) {
      await ankiInvoke('createDeck', { deck: deckNames[i] });
    }
    const payload = notes.map(function (n) {
      const sub = n.card.deck || 'Default';
      return {
        deckName: sub === 'Default' ? d.prefs.deck : d.prefs.deck + '::' + sub,
        modelName: d.prefs.model,
        fields: { Front: n.front, Back: n.back },
        tags: ['fushi'],
        options: { allowDuplicate: false }
      };
    });
    const result = await ankiInvoke('addNotes', { notes: payload });
    const okCount = (result || []).filter(function (x) { return x != null; }).length;
    return { total: notes.length, added: okCount, dup: notes.length - okCount };
  }

  function exportTsv() {
    const notes = cardNotes();
    if (!notes.length) { notice('没有可导出的卡片', true); return; }
    const rows = notes.map(function (n) {
      return [n.word, n.reading, n.card.tr.replace(/<br>/g, ' '), n.card.s, n.card.src, n.card.deck || 'Default']
        .map(function (cell) { return String(cell || '').replace(/\t/g, ' '); }).join('\t');
    });
    const blob = new Blob(['\uFEFF' + rows.join('\n')], { type: 'text/tab-separated-values;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'fushi-cards-' + today() + '.tsv';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
    notice('已导出 ' + notes.length + ' 张卡片（TSV，可导入 Anki）');
  }

  function exportDialog() {
    const d = data();
    if (!d) return;
    const layer = document.createElement('div');
    layer.className = 'expense-modal fushi-export-modal';
    layer.setAttribute('role', 'dialog');
    layer.setAttribute('aria-modal', 'true');
    layer.innerHTML =
      '<div class="expense-sheet fushi-export-sheet">' +
      '<div class="settings-top"><h2>导出到 Anki</h2>' +
      '<button type="button" class="expense-close" data-fsr-export-close aria-label="关闭">×</button></div>' +
      '<section class="settings-section">' +
      '<p class="settings-hint">通过 AnkiConnect 推送到电脑上的 Anki（需安装 AnkiConnect 插件并把本站来源加入 webCorsOriginList）。牌组 / 模板在设置「Fushi」栏目修改；Fushi 牌组映射为子牌组。</p>' +
      '<p class="settings-status" data-fsr-export-status role="status" aria-live="polite">' +
      '目标：' + esc(d.prefs.deck) + ' · ' + esc(d.prefs.model) + ' · ' + Object.keys(d.cards).length + ' 张</p>' +
      '<div class="settings-actions">' +
      '<button type="button" class="btn btn-sm btn-primary" data-fsr-anki-push>推送到 Anki</button>' +
      '<button type="button" class="btn btn-sm" data-fsr-anki-tsv>下载 TSV 文件</button>' +
      '</div></section></div>';
    document.body.appendChild(layer);
    const status = layer.querySelector('[data-fsr-export-status]');
    function dismiss() { layer.remove(); }
    layer.querySelector('[data-fsr-export-close]').addEventListener('click', dismiss);
    layer.addEventListener('click', function (event) { if (event.target === layer) dismiss(); });
    layer.querySelector('[data-fsr-anki-tsv]').addEventListener('click', function () { exportTsv(); dismiss(); });
    layer.querySelector('[data-fsr-anki-push]').addEventListener('click', async function () {
      status.textContent = '正在推送…';
      try {
        const res = await exportAnki();
        status.textContent = '完成：新增 ' + res.added + ' 张' + (res.dup ? '，跳过重复 ' + res.dup + ' 张' : '');
      } catch (err) {
        status.textContent = '推送失败：' + (err.message || '无法连接 AnkiConnect');
      }
    });
  }

  return {
    configure: configure,
    sm2: sm2,
    mine: mine,
    removeCard: removeCard,
    decks: decks,
    dueQueue: dueQueue,
    stats: stats,
    logLookup: logLookup,
    logMinutes: logMinutes,
    toggleFav: toggleFav,
    isFav: isFav,
    renderReview: renderReview,
    renderCards: renderCards,
    exportTsv: exportTsv,
    exportAnki: exportAnki,
    exportDialog: exportDialog
  };
});
