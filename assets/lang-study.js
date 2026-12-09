/* 语言学习模块：雅思词汇 + 日语 N2（词汇 / 汉字 / 语法），SM-2 间隔重复。
 *
 * 词书数据（开源许可，见各数据文件头部）按书拆成独立 JS 懒加载：
 *   lang-ielts.js（ECDICT 雅思标签 5040 词，MIT）
 *   lang-n2-vocab.js / lang-n2-kanji.js / lang-n2-grammar.js（OpenJLPT，CC BY-SA 4.0）
 * 中文释义层由 ECDICT 原生中文 + OpenJLPT 英文释义机器翻译生成，例句中文同理。
 *
 * 记忆算法：SM-2（Anki 同源）。三档自评：认识 q=4 / 模糊 q=3 / 不认识 q=1。
 * 答对间隔逐次拉长（1 天 → 6 天 → 间隔×EF），答错当天重现（本session内插回队尾）。
 * 进度按「天」粒度写进 MD「## 语言学习」章节（lang-record.js），随文件与云端同步。
 *
 * 发音：有道公开发音接口（英语美音/英音、日语），失败回退浏览器 TTS。
 * 主题色全部走 --accent 变量；入口与记账 / 世界同款小圆按钮（app.js 接线）。
 */
window.LangStudy = (function () {
  'use strict';

  var root = window;
  var getData = null;      // () => state.lang（app.js 注入）
  var onChange = null;     // 进度变化 → markDirty
  var overlay = null;
  var session = null;      // 学习会话
  var view = 'home';       // home | study | done
  var activeBook = null;
  var audioEl = null;
  var loading = {};        // bookId -> Promise
  var lastFocus = null;

  var BOOKS = [
    { id: 'ielts', name: '雅思词汇', sub: 'IELTS · ECDICT', file: 'assets/lang-ielts.js', global: 'LangIelts', lang: 'en' },
    { id: 'n2v', name: 'N2 词汇', sub: 'JLPT N2 · OpenJLPT', file: 'assets/lang-n2-vocab.js', global: 'LangN2Vocab', lang: 'ja' },
    { id: 'n2k', name: 'N2 汉字', sub: 'JLPT N2 · KANJIDIC2', file: 'assets/lang-n2-kanji.js', global: 'LangN2Kanji', lang: 'ja' },
    { id: 'n2g', name: 'N2 语法', sub: 'JLPT N2 · 123 个语法点', file: 'assets/lang-n2-grammar.js', global: 'LangN2Grammar', lang: 'ja' }
  ];

  function bookById(id) {
    for (var i = 0; i < BOOKS.length; i += 1) if (BOOKS[i].id === id) return BOOKS[i];
    return null;
  }

  function esc(text) {
    return String(text == null ? '' : text).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  // {漢字|かんじ} → <ruby>；先转义再替换，注音内容也转义。
  function furigana(text) {
    var safe = esc(text);
    return safe.replace(/\{([^{}|]+)\|([^{}|]+)\}/g, '<ruby>$1<rt>$2</rt></ruby>');
  }

  function today() { return root.LangRecord.dayKey(Date.now()); }

  function notice(text, bad) {
    if (root.LifeQuickNotice) root.LifeQuickNotice(text, bad);
  }

  /* ---------------- 词书懒加载 ---------------- */

  function loadBook(book) {
    if (root[book.global]) return Promise.resolve(root[book.global]);
    if (loading[book.id]) return loading[book.id];
    loading[book.id] = new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = book.file;
      s.onload = function () {
        if (root[book.global]) resolve(root[book.global]);
        else reject(new Error('词书数据缺失'));
      };
      s.onerror = function () {
        s.remove();
        reject(new Error('词书加载失败：请检查网络后重试'));
      };
      document.head.appendChild(s);
    });
    loading[book.id].catch(function () { loading[book.id] = null; });
    return loading[book.id];
  }

  function bookItems(book, data) {
    if (book.id === 'ielts') return data.words;
    if (book.id === 'n2v') return data.vocab;
    if (book.id === 'n2k') return data.kanji;
    return data.grammar;
  }

  function itemId(book, item) {
    if (book.id === 'ielts') return item.w;
    if (book.id === 'n2k') return item.ch;
    return item.id;
  }

  /* ---------------- SM-2 ---------------- */

  // q: 4 认识 / 3 模糊 / 1 不认识。返回新卡片记录（due 为日期字符串）。
  function sm2(card, q) {
    var ef = card ? card.ef : 2.5;
    var reps = card ? card.reps : 0;
    var iv = card ? card.iv : 0;
    if (q >= 3) {
      reps += 1;
      if (reps === 1) iv = 1;
      else if (reps === 2) iv = 6;
      else iv = Math.round(iv * ef);
      ef += 0.1 - (5 - q) * (0.08 + (5 - q) * 0.02);
      if (ef < 1.3) ef = 1.3;
      if (ef > 3) ef = 3;
    } else {
      reps = 0;
      iv = 0;
    }
    var dueMs = Date.now() + iv * 86400000;
    return { ef: Math.round(ef * 100) / 100, reps: reps, iv: iv, due: root.LangRecord.dayKey(dueMs) };
  }

  function dueCards(book, items, cards) {
    var t = today();
    var due = [];
    items.forEach(function (item) {
      var rec = cards[itemId(book, item)];
      if (rec && rec.due <= t) due.push({ item: item, rec: rec });
    });
    // 到期最久的先复习
    due.sort(function (a, b) { return a.rec.due < b.rec.due ? -1 : a.rec.due > b.rec.due ? 1 : 0; });
    return due;
  }

  function newItems(book, items, cards) {
    var out = [];
    for (var i = 0; i < items.length; i += 1) {
      if (!cards[itemId(book, items[i])]) out.push(items[i]);
    }
    return out;
  }

  /* ---------------- 发音 ---------------- */

  function speak(text, lang, accent) {
    if (!text) return;
    var url;
    if (lang === 'en') {
      url = 'https://dict.youdao.com/dictvoice?audio=' + encodeURIComponent(text) + '&type=' + (accent === 'uk' ? 1 : 2);
    } else {
      url = 'https://dict.youdao.com/dictvoice?audio=' + encodeURIComponent(text) + '&le=jp';
    }
    try {
      if (audioEl) { audioEl.pause(); }
      audioEl = new Audio(url);
      audioEl.play().catch(function () { tts(text, lang); });
      audioEl.onerror = function () { tts(text, lang); };
    } catch (err) { tts(text, lang); }
  }

  function tts(text, lang) {
    try {
      if (!root.speechSynthesis) return;
      var utter = new SpeechSynthesisUtterance(text);
      utter.lang = lang === 'ja' ? 'ja-JP' : 'en-US';
      utter.rate = 0.9;
      root.speechSynthesis.cancel();
      root.speechSynthesis.speak(utter);
    } catch (err) { /* 无 TTS 环境静默 */ }
  }

  /* ---------------- 打开 / 关闭 ---------------- */

  function init(opts) {
    getData = opts.getData;
    onChange = opts.onChange;
  }

  function open() {
    if (overlay) { overlay.focus(); return; }
    lastFocus = document.activeElement;
    overlay = document.createElement('div');
    overlay.className = 'expense-modal lang-modal';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', '语言学习');
    overlay.tabIndex = -1;
    overlay.innerHTML =
      '<div class="lang-shell">' +
      '  <header class="lang-head">' +
      '    <h2 class="lang-title">语言学习</h2>' +
      '    <button type="button" class="lang-close" data-lang-close aria-label="关闭语言学习">×</button>' +
      '  </header>' +
      '  <div class="lang-body" data-lang-body></div>' +
      '</div>';
    document.body.appendChild(overlay);
    document.body.classList.add('modal-open');
    overlay.querySelector('[data-lang-close]').addEventListener('click', close);
    document.addEventListener('keydown', onKey);
    window.addEventListener('hashchange', close);
    view = 'home';
    renderHome();
    overlay.focus();
  }

  function close() {
    if (!overlay) return;
    if (audioEl) { audioEl.pause(); audioEl = null; }
    try { if (root.speechSynthesis) root.speechSynthesis.cancel(); } catch (err) { /* ignore */ }
    document.removeEventListener('keydown', onKey);
    window.removeEventListener('hashchange', close);
    overlay.remove();
    overlay = null;
    session = null;
    document.body.classList.remove('modal-open');
    if (lastFocus && lastFocus.focus) lastFocus.focus();
    lastFocus = null;
  }

  function onKey(ev) {
    if (ev.key === 'Escape') {
      ev.stopPropagation();
      if (view === 'study') { renderHome(); view = 'home'; }
      else close();
      return;
    }
    if (view !== 'study' || !session) return;
    if (ev.target && /^(INPUT|TEXTAREA|SELECT)$/.test(ev.target.tagName)) return;
    if (ev.key === ' ' || ev.key === 'Enter') {
      if (!session.revealed) { ev.preventDefault(); reveal(); }
    } else if (session.revealed && (ev.key === '1' || ev.key === '2' || ev.key === '3')) {
      ev.preventDefault();
      grade(ev.key === '1' ? 1 : ev.key === '2' ? 3 : 4);
    }
  }

  function body() { return overlay.querySelector('[data-lang-body]'); }

  /* ---------------- 首页 ---------------- */

  function streakDays(days) {
    var streak = 0;
    var cursor = Date.now();
    // 今天没学不打断连续：从昨天起算
    if (!days[root.LangRecord.dayKey(cursor)]) cursor -= 86400000;
    while (days[root.LangRecord.dayKey(cursor)]) {
      streak += 1;
      cursor -= 86400000;
    }
    return streak;
  }

  // 一天的打卡记录按书分账：{ ielts:{n,r}, n2v:{n,r}, … }；汇总全部书目。
  function dayTotal(rec) {
    var total = 0;
    if (!rec) return 0;
    for (var book in rec) {
      if (Object.prototype.hasOwnProperty.call(rec, book)) total += (rec[book].n || 0) + (rec[book].r || 0);
    }
    return total;
  }

  function renderHome() {
    view = 'home';
    session = null;
    var data = getData();
    var days = data.days || {};
    var streak = streakDays(days);
    var todayCount = dayTotal(days[today()]);
    var totalLearned = root.LangRecord.cardCount(data);
    var html =
      '<div class="lang-stats">' +
      '  <div class="lang-stat"><b>' + streak + '</b><span>连续打卡（天）</span></div>' +
      '  <div class="lang-stat"><b>' + todayCount + '</b><span>今日已学（张）</span></div>' +
      '  <div class="lang-stat"><b>' + totalLearned + '</b><span>累计学词（张）</span></div>' +
      '</div>' +
      '<div class="lang-heat" aria-label="最近 30 天打卡记录">' + heatStrip(days) + '</div>' +
      '<div class="lang-books">';
    BOOKS.forEach(function (book) {
      html +=
        '<section class="lang-book" data-book="' + book.id + '">' +
        '  <div class="lang-book-head">' +
        '    <div><h3>' + esc(book.name) + '</h3><p>' + esc(book.sub) + '</p></div>' +
        '    <span class="lang-book-count" data-book-count>…</span>' +
        '  </div>' +
        '  <div class="lang-book-meta" data-book-meta>正在读取词书…</div>' +
        '  <div class="lang-book-actions">' +
        '    <label class="lang-daily">每日新词 <input type="number" min="0" max="200" step="5" data-daily value="' +
             (data.daily[book.id] != null ? data.daily[book.id] : root.LangRecord.DEFAULT_DAILY[book.id]) + '"></label>' +
        '    <button type="button" class="btn lang-start" data-start>开始学习</button>' +
        '  </div>' +
        '</section>';
    });
    html += '</div>' +
      '<p class="lang-credit">词库：ECDICT（MIT）· OpenJLPT（CC BY-SA 4.0，含 JMdict / KANJIDIC2 / Tatoeba）。' +
      'N2 中文释义与例句译文为机器翻译，仅供学习参考。记忆算法：SM-2 间隔重复。</p>';
    body().innerHTML = html;

    body().querySelectorAll('.lang-book').forEach(function (el) {
      var book = bookById(el.dataset.book);
      var dailyInput = el.querySelector('[data-daily]');
      dailyInput.addEventListener('change', function () {
        var value = Math.min(200, Math.max(0, Math.round(Number(dailyInput.value) || 0)));
        dailyInput.value = value;
        getData().daily[book.id] = value;
        if (onChange) onChange();
      });
      el.querySelector('[data-start]').addEventListener('click', function () { startBook(book); });
      refreshBookRow(book, el);
    });
  }

  function heatStrip(days) {
    var html = '';
    for (var i = 29; i >= 0; i -= 1) {
      var key = root.LangRecord.dayKey(Date.now() - i * 86400000);
      var count = dayTotal(days[key]);
      var level = count === 0 ? 0 : count < 20 ? 1 : count < 50 ? 2 : 3;
      html += '<span class="lang-heat-cell is-l' + level + '" title="' + key + ' · ' + count + ' 张"></span>';
    }
    return html;
  }

  function refreshBookRow(book, el) {
    loadBook(book).then(function (data) {
      if (!overlay || !el.isConnected) return;
      var items = bookItems(book, data);
      var cards = getData().cards[book.id] || {};
      var learned = 0;
      items.forEach(function (item) { if (cards[itemId(book, item)]) learned += 1; });
      var due = dueCards(book, items, cards).length;
      var remain = items.length - learned;
      el.querySelector('[data-book-count]').textContent = learned + ' / ' + items.length;
      el.querySelector('[data-book-meta]').innerHTML =
        '待复习 <b class="' + (due ? 'lang-due-hot' : '') + '">' + due + '</b> · 未学 ' + remain;
      var btn = el.querySelector('[data-start]');
      btn.textContent = due ? '复习 ' + due + ' 张 + 学新词' : remain ? '学新词' : '全部到期复习已完成';
      btn.disabled = !due && !remain;
    }).catch(function (err) {
      if (!overlay || !el.isConnected) return;
      el.querySelector('[data-book-count]').textContent = '';
      el.querySelector('[data-book-meta]').textContent = err.message;
      var btn = el.querySelector('[data-start]');
      btn.textContent = '重试加载';
      btn.disabled = false;
    });
  }

  /* ---------------- 学习会话 ---------------- */

  function startBook(book) {
    var btn = overlay.querySelector('[data-book="' + book.id + '"] [data-start]');
    if (btn) { btn.disabled = true; btn.textContent = '加载词书…'; }
    loadBook(book).then(function (data) {
      if (!overlay) return;
      var items = bookItems(book, data);
      var prog = getData();
      if (!prog.cards[book.id]) prog.cards[book.id] = {};
      var cards = prog.cards[book.id];
      var due = dueCards(book, items, cards);
      var quota = prog.daily[book.id] != null ? prog.daily[book.id] : root.LangRecord.DEFAULT_DAILY[book.id];
      // 今日已学新词按本书计入配额（各书独立，互不挤占）
      var dayRec = prog.days[today()] || {};
      var bookRec = dayRec[book.id] || { n: 0 };
      var newQuota = Math.max(0, quota - (bookRec.n || 0));
      var fresh = newItems(book, items, cards).slice(0, newQuota);
      var queue = due.map(function (d) { return { book: book, item: d.item, isNew: false }; });
      fresh.forEach(function (item) { queue.push({ book: book, item: item, isNew: true }); });
      if (!queue.length) {
        notice('这本书今天没有待复习或新词任务', false);
        renderHome();
        return;
      }
      activeBook = book;
      session = {
        queue: queue,
        total: queue.length,
        done: 0,
        newDone: 0,
        revDone: 0,
        again: 0,
        revealed: false,
        current: null
      };
      view = 'study';
      nextCard();
    }).catch(function (err) {
      notice(err.message, true);
      renderHome();
    });
  }

  function nextCard() {
    if (!session) return;
    if (!session.queue.length) { renderDone(); return; }
    session.current = session.queue.shift();
    session.revealed = false;
    renderCard();
  }

  function progressHtml() {
    var pct = session.total ? Math.round(session.done / session.total * 100) : 0;
    return '<div class="lang-progress"><span class="lang-progress-track">' +
      '<span class="lang-progress-fill" style="width:' + pct + '%"></span></span>' +
      '<span class="lang-progress-num">' + session.done + ' / ' + session.total + '</span></div>';
  }

  function renderCard() {
    var entry = session.current;
    var book = entry.book;
    var item = entry.item;
    var front = cardFront(book, item);
    var html =
      '<div class="lang-session">' +
      '  <div class="lang-session-top">' +
      '    <button type="button" class="lang-back" data-lang-back>‹ 返回</button>' +
      '    <span class="lang-session-book">' + esc(book.name) + (entry.isNew ? ' · 新词' : ' · 复习') + '</span>' +
      '  </div>' +
      progressHtml() +
      '  <div class="lang-card" data-lang-card>' +
      '    <div class="lang-card-front">' + front + '</div>' +
      '    <div class="lang-card-answer" data-answer hidden></div>' +
      '    <button type="button" class="btn lang-reveal" data-reveal>显示答案<span class="lang-key-hint">空格</span></button>' +
      '    <div class="lang-grades" data-grades hidden>' +
      '      <button type="button" class="lang-grade is-again" data-grade="1">不认识<span>1 · 马上重现</span></button>' +
      '      <button type="button" class="lang-grade is-hard" data-grade="3">模糊<span>2 · 尽快复习</span></button>' +
      '      <button type="button" class="lang-grade is-good" data-grade="4">认识<span>3 · 间隔拉长</span></button>' +
      '    </div>' +
      '  </div>' +
      '</div>';
    body().innerHTML = html;
    body().querySelector('[data-lang-back]').addEventListener('click', function () { renderHome(); });
    body().querySelector('[data-reveal]').addEventListener('click', reveal);
    body().querySelectorAll('[data-grade]').forEach(function (btn) {
      btn.addEventListener('click', function () { grade(Number(btn.dataset.grade)); });
    });
    wireAudio(body());
    var cardEl = body().querySelector('[data-lang-card]');
    cardEl.classList.remove('is-enter');
    // 强制 reflow 后加类触发入场动画（仅 opacity/transform，合成器完成）
    void cardEl.offsetWidth;
    cardEl.classList.add('is-enter');
  }

  function wireAudio(scope) {
    scope.querySelectorAll('[data-speak]').forEach(function (btn) {
      btn.addEventListener('click', function (ev) {
        ev.stopPropagation();
        speak(btn.dataset.speak, btn.dataset.lang || 'en', btn.dataset.accent || 'us');
      });
    });
  }

  function speakerBtn(text, lang, accent, label) {
    return '<button type="button" class="lang-speak" data-speak="' + esc(text) + '" data-lang="' + lang +
      '" data-accent="' + (accent || 'us') + '" aria-label="播放发音' + (label ? '（' + label + '）' : '') + '">' +
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9v6h4l5 4V5L8 9H4Z"/>' +
      '<path d="M16.5 8.5a5 5 0 0 1 0 7M18.8 6a8.4 8.4 0 0 1 0 12"/></svg>' +
      (label ? '<i>' + esc(label) + '</i>' : '') + '</button>';
  }

  function cardFront(book, item) {
    if (book.id === 'ielts') {
      return '<div class="lang-word">' + esc(item.w) + '</div>' +
        '<div class="lang-front-hint">先回忆词义与读音，再显示答案</div>';
    }
    if (book.id === 'n2v') {
      return '<div class="lang-word lang-ja">' + esc(item.w) + '</div>' +
        '<div class="lang-front-hint">先回忆读音与词义</div>';
    }
    if (book.id === 'n2k') {
      return '<div class="lang-word lang-kanji">' + esc(item.ch) + '</div>' +
        '<div class="lang-front-hint">先回忆音读 / 训读与含义</div>';
    }
    return '<div class="lang-word lang-ja lang-pattern">' + esc(item.pattern) + '</div>' +
      '<div class="lang-front-hint">先回忆接续与含义</div>';
  }

  function exampleHtml(book, ex) {
    if (book.lang === 'en') {
      return '<li class="lang-ex">' +
        '<p class="lang-ex-line"><span class="lang-ex-text">' + esc(ex.en) + '</span>' + speakerBtn(ex.en, 'en') + '</p>' +
        (ex.zh ? '<p class="lang-ex-zh">' + esc(ex.zh) + '</p>' : '') +
        '</li>';
    }
    return '<li class="lang-ex">' +
      '<p class="lang-ex-line"><span class="lang-ex-text">' + furigana(ex.fu || ex.ja) + '</span>' + speakerBtn(ex.ja, 'ja') + '</p>' +
      (ex.zh ? '<p class="lang-ex-zh">' + esc(ex.zh) + '</p>' : '') +
      '</li>';
  }

  function cardAnswer(book, item) {
    var html = '';
    if (book.id === 'ielts') {
      html += '<div class="lang-answer-head">' +
        (item.p ? '<span class="lang-phonetic">/' + esc(item.p) + '/</span>' : '') +
        speakerBtn(item.w, 'en', 'us', '美') + speakerBtn(item.w, 'en', 'uk', '英') +
        '</div>';
      html += '<ul class="lang-meanings">';
      (item.t || []).forEach(function (line) { html += '<li>' + esc(line) + '</li>'; });
      html += '</ul>';
      if (item.forms) html += '<p class="lang-forms">' + esc(item.forms) + '</p>';
      if (item.ex && item.ex.length) {
        html += '<ul class="lang-exs">';
        item.ex.forEach(function (ex) { html += exampleHtml(book, ex); });
        html += '</ul>';
      }
    } else if (book.id === 'n2v') {
      html += '<div class="lang-answer-head">' +
        '<span class="lang-reading">' + esc(item.r) + '</span>' +
        speakerBtn(item.w, 'ja') +
        '</div>';
      if (item.alt && item.alt.length) html += '<p class="lang-alt">另写法：' + esc(item.alt.join('、')) + '</p>';
      html += '<p class="lang-zh-meaning">' + esc(item.zh || (item.en || []).join('；')) + '</p>';
      if (item.en && item.en.length) html += '<p class="lang-en-meaning">' + esc(item.en.join('; ')) + '</p>';
      if (item.ex && item.ex.length) {
        html += '<ul class="lang-exs">';
        item.ex.forEach(function (ex) { html += exampleHtml(book, ex); });
        html += '</ul>';
      }
    } else if (book.id === 'n2k') {
      html += '<div class="lang-answer-head">' + speakerBtn(item.ch, 'ja') +
        '<span class="lang-reading">' + item.strokes + ' 画</span></div>';
      if (item.on && item.on.length) html += '<p class="lang-yomi"><b>音读</b>' + esc(item.on.join('・')) + '</p>';
      if (item.kun && item.kun.length) html += '<p class="lang-yomi"><b>训读</b>' + esc(item.kun.join('・')) + '</p>';
      html += '<p class="lang-zh-meaning">' + esc(item.zh || (item.en || []).join('；')) + '</p>';
      if (item.words && item.words.length) html += '<p class="lang-alt">例词：' + esc(item.words.join('、')) + '</p>';
    } else {
      html += '<div class="lang-answer-head">' +
        '<span class="lang-reading">' + esc(item.reading) + '</span>' +
        speakerBtn(String(item.pattern).replace(/[〜～]/g, ''), 'ja') + '</div>';
      html += '<p class="lang-zh-meaning">' + esc(item.zh || item.en) + '</p>';
      if (item.formation) html += '<p class="lang-formation"><b>接续</b>' + esc(item.formation) + '</p>';
      if (item.ex && item.ex.length) {
        html += '<ul class="lang-exs">';
        item.ex.forEach(function (ex) { html += exampleHtml(book, ex); });
        html += '</ul>';
      }
      if (item.notesZh || item.notes) {
        html += '<p class="lang-notes">' + esc(item.notesZh || item.notes) + '</p>';
      }
    }
    return html;
  }

  function reveal() {
    if (!session || session.revealed) return;
    session.revealed = true;
    var answer = body().querySelector('[data-answer]');
    answer.innerHTML = cardAnswer(session.current.book, session.current.item);
    answer.hidden = false;
    body().querySelector('[data-reveal]').hidden = true;
    body().querySelector('[data-grades]').hidden = false;
    wireAudio(answer);
    // 展开答案后自动读一遍单词（例句发音手动点）
    var book = session.current.book;
    var item = session.current.item;
    if (book.id === 'ielts') speak(item.w, 'en', 'us');
    else if (book.id === 'n2v') speak(item.w, 'ja');
    else if (book.id === 'n2k') speak(item.ch, 'ja');
  }

  function grade(q) {
    if (!session || !session.revealed) return;
    var entry = session.current;
    var book = entry.book;
    var prog = getData();
    var cards = prog.cards[book.id];
    var id = itemId(book, entry.item);
    var prev = cards[id] || null;
    var next = sm2(prev, q);
    cards[id] = next;
    var day = today();
    if (!prog.days[day]) prog.days[day] = {};
    if (!prog.days[day][book.id]) prog.days[day][book.id] = { n: 0, r: 0 };
    if (entry.isNew) { prog.days[day][book.id].n += 1; session.newDone += 1; }
    else { prog.days[day][book.id].r += 1; session.revDone += 1; }
    // 新词第一次就答错：仍算学过（有记录），但今天内重现
    if (q < 3) {
      session.again += 1;
      session.queue.push({ book: book, item: entry.item, isNew: false });
      session.total += 1;
    }
    session.done += 1;
    if (onChange) onChange();
    nextCard();
  }

  function renderDone() {
    view = 'done';
    var s = session;
    var streak = streakDays(getData().days || {});
    body().innerHTML =
      '<div class="lang-done">' +
      '  <div class="lang-done-mark">✓</div>' +
      '  <h3>今日任务完成</h3>' +
      '  <p class="lang-done-stats">新学 <b>' + s.newDone + '</b> 张 · 复习 <b>' + s.revDone + '</b> 张' +
      (s.again ? ' · 重现 <b>' + s.again + '</b> 次' : '') + '</p>' +
      '  <p class="lang-done-streak">已连续打卡 ' + streak + ' 天</p>' +
      '  <div class="lang-done-actions">' +
      '    <button type="button" class="btn" data-done-home>返回书目</button>' +
      '    <button type="button" class="btn lang-start" data-done-close>完成</button>' +
      '  </div>' +
      '</div>';
    body().querySelector('[data-done-home]').addEventListener('click', renderHome);
    body().querySelector('[data-done-close]').addEventListener('click', close);
    session = null;
  }

  return {
    init: init,
    open: open,
    close: close,
    isOpen: function () { return !!overlay; }
  };
})();
