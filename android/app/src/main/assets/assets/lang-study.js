/* 语言学习模块：雅思词汇 + 日语 N2（词汇 / 汉字 / 语法）。
 * 学习方式复刻「不背单词」的核心循环：
 *   新词 10 个一组 → 首次曝光看学习卡（词 + 音标 + 发音 + 释义 + 例句）
 *   → 看词选义四选一，组内轮转；答错立即回学习卡并重新排队，
 *   → 连续答对 3 次才算学会这个词；
 *   每组学完 → 全拼默写（雅思，听音 + 中文提示拼写，可提示 / 跳过）；
 *   复习 → 同样看词选义：一次答对间隔拉长（SM-2），答错重置、当天重现直到答对；
 *   随身听 → 基础（词 + 释义）/ 进阶（词 + 释义 + 例句）/ 速刷（只播词）三模式，
 *   支持暂停 / 上下词 / 倍速 / 循环，词单取本书已学词（无已学词时取未学前 20 个预习）。
 *
 * 词书数据（开源许可，见各数据文件头部）按书拆成独立 JS 懒加载：
 *   lang-ielts.js（ECDICT 雅思标签 5040 词，MIT）
 *   lang-n2-vocab.js / lang-n2-kanji.js / lang-n2-grammar.js（OpenJLPT，CC BY-SA 4.0）
 * 中文释义层由 ECDICT 原生中文 + OpenJLPT 英文释义机器翻译生成，例句中文同理。
 * 增强内容（assets/lang-enrich.js，构建期生成、懒加载）：柯林斯双解（星级+释义+例句）、
 * 影视/广播原声例句（VOA 等真实音频直链 + mp4 影视片段）、词根词缀拆解（cigen，MIT，
 * 经 ECDICT 交叉校验）、谐音助记、同根词、词源。运行时零接口依赖，音视频走原始直链。
 *
 * 记忆算法：SM-2（Anki 同源），存储格式与旧版一致（lang-record.js，格式版本 21）：
 *   新词学会 → reps=1 iv=1 明天到期；复习一次答对 q=4 间隔拉长；
 *   复习答错后答对 → 重置再 q=3（明天重现）。旧版三档自评进度可直接续用。
 * 进度按「天」粒度写进 MD「## 语言学习」章节，随文件与云端同步。
 *
 * 发音：有道公开发音接口（英语美音/英音、日语），失败回退浏览器 TTS；
 * 随身听中文释义用浏览器 zh-CN TTS。偏好（口音 / 自动发音 / 随身听设置）存本机。
 * 主题色全部走 --accent 变量；入口与记账 / 世界同款小圆按钮（app.js 接线）。
 */
window.LangStudy = (function () {
  'use strict';

  var root = window;
  var getData = null;      // () => state.lang（app.js 注入）
  var onChange = null;     // 进度变化 → markDirty
  var overlay = null;
  var session = null;      // 学习会话
  var listen = null;       // 随身听会话
  var view = 'home';       // home | study | listen | done
  var audioEl = null;
  var loading = {};        // bookId -> Promise
  var lastFocus = null;

  var GROUP_SIZE = 10;     // 不背单词：10 词一组
  var NEED_STREAK = 3;     // 连续答对 3 次算学会
  var PREF_KEY = 'life-lang-prefs';

  var BOOKS = [
    { id: 'ielts', name: '雅思词汇', sub: 'IELTS · ECDICT', file: 'assets/lang-ielts.js', global: 'LangIelts', lang: 'en' },
    { id: 'n2v', name: 'N2 词汇', sub: 'JLPT N2 · OpenJLPT', file: 'assets/lang-n2-vocab.js', global: 'LangN2Vocab', lang: 'ja' },
    { id: 'n2k', name: 'N2 汉字', sub: 'JLPT N2 · KANJIDIC2', file: 'assets/lang-n2-kanji.js', global: 'LangN2Kanji', lang: 'ja' },
    { id: 'n2g', name: 'N2 语法', sub: 'JLPT N2 · 123 个语法点', file: 'assets/lang-n2-grammar.js', global: 'LangN2Grammar', lang: 'ja' }
  ];

  /* ---------------- 本机偏好 ---------------- */

  function loadPrefs() {
    var def = { accent: 'us', auto: true, listenMode: 'basic', listenSpeed: 1, listenLoop: true };
    try {
      var raw = JSON.parse(localStorage.getItem(PREF_KEY) || 'null');
      if (!raw || typeof raw !== 'object') return def;
      return {
        accent: raw.accent === 'uk' ? 'uk' : 'us',
        auto: raw.auto !== false,
        listenMode: /^(basic|adv|fast)$/.test(raw.listenMode) ? raw.listenMode : 'basic',
        listenSpeed: [0.75, 1, 1.25, 1.5].indexOf(Number(raw.listenSpeed)) >= 0 ? Number(raw.listenSpeed) : 1,
        listenLoop: raw.listenLoop !== false
      };
    } catch (err) { return def; }
  }

  var prefs = loadPrefs();

  function savePrefs() {
    try { localStorage.setItem(PREF_KEY, JSON.stringify(prefs)); } catch (err) { /* 隐私模式等静默 */ }
  }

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

  function shuffle(arr) {
    for (var i = arr.length - 1; i > 0; i -= 1) {
      var j = Math.floor(Math.random() * (i + 1));
      var tmp = arr[i]; arr[i] = arr[j]; arr[j] = tmp;
    }
    return arr;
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

  // 词卡增强数据：与词书同一套懒加载机制；加载失败不影响基本学习循环。
  var ENRICH_BOOK = { id: 'enrich', file: 'assets/lang-enrich.js', global: 'LangEnrich' };
  function loadEnrich() { return loadBook(ENRICH_BOOK); }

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

  function wordOf(book, item) {
    if (book.id === 'ielts') return item.w;
    if (book.id === 'n2v') return item.w;
    if (book.id === 'n2k') return item.ch;
    return String(item.pattern).replace(/[〜～]/g, '');
  }

  // 选项 / 随身听用的简短中文义。
  function meaningOf(book, item) {
    var text;
    if (book.id === 'ielts') text = (item.t && item.t[0]) || '';
    else text = item.zh || (item.en ? (Array.isArray(item.en) ? item.en.join('; ') : item.en) : '');
    text = String(text).replace(/\s+/g, ' ').trim();
    if (text.length > 28) text = text.slice(0, 27) + '…';
    return text || '（无释义）';
  }

  /* ---------------- SM-2（存储格式与旧版一致） ---------------- */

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

  function audioUrl(text, lang, accent) {
    if (lang === 'en') {
      return 'https://dict.youdao.com/dictvoice?audio=' + encodeURIComponent(text) + '&type=' + (accent === 'uk' ? 1 : 2);
    }
    return 'https://dict.youdao.com/dictvoice?audio=' + encodeURIComponent(text) + '&le=jp';
  }

  function speak(text, lang, accent) {
    if (!text) return;
    try {
      if (audioEl) { audioEl.pause(); }
      audioEl = new Audio(audioUrl(text, lang, accent || prefs.accent));
      audioEl.play().catch(function () { tts(text, lang); });
      audioEl.onerror = function () { tts(text, lang); };
    } catch (err) { tts(text, lang); }
  }

  function tts(text, lang) {
    try {
      if (!root.speechSynthesis) return;
      var utter = new SpeechSynthesisUtterance(text);
      utter.lang = lang === 'ja' ? 'ja-JP' : lang === 'zh' ? 'zh-CN' : 'en-US';
      utter.rate = 0.9;
      root.speechSynthesis.cancel();
      root.speechSynthesis.speak(utter);
    } catch (err) { /* 无 TTS 环境静默 */ }
  }

  function stopAllAudio() {
    if (audioEl) { audioEl.pause(); audioEl = null; }
    stopListenAudio();
    if (overlay) overlay.querySelectorAll('video').forEach(function (v) { try { v.pause(); } catch (err) { /* ignore */ } });
    try { if (root.speechSynthesis) root.speechSynthesis.cancel(); } catch (err) { /* ignore */ }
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
    stopAllAudio();
    listen = null;
    document.removeEventListener('keydown', onKey);
    window.removeEventListener('hashchange', close);
    overlay.remove();
    overlay = null;
    session = null;
    document.body.classList.remove('modal-open');
    if (lastFocus && lastFocus.focus) lastFocus.focus();
    lastFocus = null;
  }

  function goHome() {
    stopAllAudio();
    listen = null;
    session = null;
    renderHome();
  }

  function onKey(ev) {
    if (ev.key === 'Escape') {
      ev.stopPropagation();
      if (view === 'study' || view === 'listen' || view === 'done') goHome();
      else close();
      return;
    }
    if (ev.target && /^(INPUT|TEXTAREA|SELECT)$/.test(ev.target.tagName)) return;
    if (view === 'listen' && listen) {
      if (ev.key === ' ') { ev.preventDefault(); toggleListen(); }
      else if (ev.key === 'ArrowLeft') { ev.preventDefault(); listenSkip(-1); }
      else if (ev.key === 'ArrowRight') { ev.preventDefault(); listenSkip(1); }
      return;
    }
    if (view !== 'study' || !session) return;
    if (session.phase === 'detail') {
      if (ev.key === ' ' || ev.key === 'Enter') { ev.preventDefault(); detailContinue(); }
    } else if (session.phase === 'quiz') {
      var n = Number(ev.key);
      if (n >= 1 && n <= 4) { ev.preventDefault(); pickOption(n - 1); }
    } else if (session.phase === 'spellResult' || session.phase === 'groupDone') {
      if (ev.key === ' ' || ev.key === 'Enter') { ev.preventDefault(); advanceButton(); }
    }
  }

  function body() { return overlay.querySelector('[data-lang-body]'); }

  /* ---------------- 首页 ---------------- */

  function streakDays(days) {
    var streak = 0;
    var cursor = Date.now();
    if (!days[root.LangRecord.dayKey(cursor)]) cursor -= 86400000;
    while (days[root.LangRecord.dayKey(cursor)]) {
      streak += 1;
      cursor -= 86400000;
    }
    return streak;
  }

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
      '  <div class="lang-stat"><b>' + todayCount + '</b><span>今日已学（词）</span></div>' +
      '  <div class="lang-stat"><b>' + totalLearned + '</b><span>累计学会（词）</span></div>' +
      '</div>' +
      '<div class="lang-heat" aria-label="最近 30 天打卡记录">' + heatStrip(days) + '</div>' +
      '<div class="lang-prefs">' +
      '  <span class="lang-pref-group" role="group" aria-label="英语发音口音">' +
      '    <button type="button" class="lang-pill' + (prefs.accent === 'us' ? ' is-on' : '') + '" data-accent="us" aria-pressed="' + (prefs.accent === 'us') + '">美音</button>' +
      '    <button type="button" class="lang-pill' + (prefs.accent === 'uk' ? ' is-on' : '') + '" data-accent="uk" aria-pressed="' + (prefs.accent === 'uk') + '">英音</button>' +
      '  </span>' +
      '  <label class="lang-pref-check"><input type="checkbox" data-auto' + (prefs.auto ? ' checked' : '') + '> 自动发音</label>' +
      '</div>' +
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
        '    <span class="lang-book-btns">' +
        '      <button type="button" class="btn lang-listen-btn" data-listen-open title="随身听：循环播放单词">♪ 随身听</button>' +
        '      <button type="button" class="btn lang-start" data-start>开始学习</button>' +
        '    </span>' +
        '  </div>' +
        '</section>';
    });
    html += '</div>' +
      '<p class="lang-credit">学习方式：看词选义 · 答错重现 · 连续答对 3 次学会 · 每组 ' + GROUP_SIZE + ' 词学完拼写自测（雅思）· 随身听三模式。' +
      '雅思词卡含柯林斯双解、影视/广播原声例句、词根词缀与助记。' +
      '词库：ECDICT（MIT）· OpenJLPT（CC BY-SA 4.0，含 JMdict / KANJIDIC2 / Tatoeba）· 柯林斯释义引自有道词典 · 词根拆解 cigen（MIT）。' +
      'N2 中文释义与例句译文为机器翻译，仅供学习参考。记忆算法：SM-2 间隔重复。</p>';
    body().innerHTML = html;

    body().querySelectorAll('[data-accent]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        prefs.accent = btn.dataset.accent;
        savePrefs();
        body().querySelectorAll('[data-accent]').forEach(function (b) {
          var on = b.dataset.accent === prefs.accent;
          b.classList.toggle('is-on', on);
          b.setAttribute('aria-pressed', String(on));
        });
      });
    });
    body().querySelector('[data-auto]').addEventListener('change', function (ev) {
      prefs.auto = ev.target.checked;
      savePrefs();
    });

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
      el.querySelector('[data-listen-open]').addEventListener('click', function () { openListen(book); });
      refreshBookRow(book, el);
    });
  }

  function heatStrip(days) {
    var html = '';
    for (var i = 29; i >= 0; i -= 1) {
      var key = root.LangRecord.dayKey(Date.now() - i * 86400000);
      var count = dayTotal(days[key]);
      var level = count === 0 ? 0 : count < 20 ? 1 : count < 50 ? 2 : 3;
      html += '<span class="lang-heat-cell is-l' + level + '" title="' + key + ' · ' + count + ' 词"></span>';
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
      btn.textContent = due ? '复习 ' + due + ' + 学新词' : remain ? '学新词' : '全部到期复习已完成';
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
    Promise.all([
      loadBook(book),
      book.id === 'ielts' ? loadEnrich().catch(function () { return null; }) : Promise.resolve(null)
    ]).then(function (loaded) {
      var data = loaded[0];
      if (!overlay) return;
      var items = bookItems(book, data);
      var prog = getData();
      if (!prog.cards[book.id]) prog.cards[book.id] = {};
      var cards = prog.cards[book.id];
      var due = dueCards(book, items, cards);
      var quota = prog.daily[book.id] != null ? prog.daily[book.id] : root.LangRecord.DEFAULT_DAILY[book.id];
      var dayRec = prog.days[today()] || {};
      var bookRec = dayRec[book.id] || { n: 0 };
      var newQuota = Math.max(0, quota - (bookRec.n || 0));
      var fresh = newItems(book, items, cards).slice(0, newQuota);
      if (!due.length && !fresh.length) {
        notice('这本书今天没有待复习或新词任务', false);
        renderHome();
        return;
      }
      var groups = [];
      for (var i = 0; i < fresh.length; i += GROUP_SIZE) groups.push(fresh.slice(i, i + GROUP_SIZE));
      session = {
        book: book,
        items: items,
        phase: 'quiz',
        reviewQueue: due.map(function (d) { return { item: d.item, rec: d.rec, failed: false }; }),
        reviewTotal: due.length,
        groups: groups,
        groupIndex: 0,
        group: null,
        newTotal: fresh.length,
        done: 0,
        newDone: 0,
        revDone: 0,
        again: 0,
        spellDone: 0,
        spellMiss: 0,
        total: due.length + fresh.length,
        quiz: null,
        detail: null,
        spell: null
      };
      view = 'study';
      if (session.reviewQueue.length) nextReview();
      else startGroup(0);
    }).catch(function (err) {
      notice(err.message, true);
      renderHome();
    });
  }

  function bumpDay(book, field) {
    var prog = getData();
    var day = today();
    if (!prog.days[day]) prog.days[day] = {};
    if (!prog.days[day][book.id]) prog.days[day][book.id] = { n: 0, r: 0 };
    prog.days[day][book.id][field] += 1;
  }

  function progressHtml() {
    var pct = session.total ? Math.round(session.done / session.total * 100) : 0;
    var label;
    if (session.phase === 'spell' || session.phase === 'spellResult') label = '拼写自测';
    else if (session.reviewQueue.length || session.revDone < session.reviewTotal) label = '复习';
    else label = '第 ' + (session.groupIndex + 1) + ' / ' + session.groups.length + ' 组';
    return '<div class="lang-progress"><span class="lang-progress-track">' +
      '<span class="lang-progress-fill" style="width:' + pct + '%"></span></span>' +
      '<span class="lang-progress-num">' + session.done + ' / ' + session.total + ' · ' + label + '</span></div>';
  }

  function sessionTop() {
    return '<div class="lang-session-top">' +
      '  <button type="button" class="lang-back" data-lang-back>‹ 返回</button>' +
      '  <span class="lang-session-book">' + esc(session.book.name) + '</span>' +
      '</div>';
  }

  function wireBack() {
    body().querySelector('[data-lang-back]').addEventListener('click', goHome);
  }

  function enterAnim() {
    var cardEl = body().querySelector('[data-lang-card]');
    if (!cardEl) return;
    cardEl.classList.remove('is-enter');
    void cardEl.offsetWidth;
    cardEl.classList.add('is-enter');
  }

  /* ---------------- 看词选义（复习 + 新词共用） ---------------- */

  function quizOptions(book, item) {
    var correct = meaningOf(book, item);
    var opts = [correct];
    var seen = {};
    seen[correct] = true;
    var items = session.items;
    var guard = 0;
    while (opts.length < 4 && guard < 200) {
      guard += 1;
      var other = items[Math.floor(Math.random() * items.length)];
      if (itemId(book, other) === itemId(book, item)) continue;
      var text = meaningOf(book, other);
      if (seen[text]) continue;
      seen[text] = true;
      opts.push(text);
    }
    // 词书太小等极端情况：不足 4 个就用现有选项。
    var order = shuffle(opts.map(function (text, i) { return { text: text, correct: i === 0 }; }));
    return order;
  }

  function showQuiz(kind, entry) {
    pauseCardVideos();
    var book = session.book;
    var item = entry.item;
    session.phase = 'quiz';
    session.quiz = { kind: kind, entry: entry, options: quizOptions(book, item), locked: false };
    var word = wordOf(book, item);
    var html =
      '<div class="lang-session">' + sessionTop() + progressHtml() +
      '  <div class="lang-card lang-quiz" data-lang-card>' +
      '    <div class="lang-card-front">' +
      '      <div class="lang-word' + (book.lang === 'ja' ? ' lang-ja' : '') + (book.id === 'n2k' ? ' lang-kanji' : '') + (book.id === 'n2g' ? ' lang-pattern' : '') + '">' + esc(word) + '</div>' +
      '      <div class="lang-quiz-speak">' + speakerBtn(word, book.lang, prefs.accent) + '</div>' +
      '      <div class="lang-front-hint">选出正确的释义' + (kind === 'learn' ? '（连续答对 ' + NEED_STREAK + ' 次学会 · 当前 ' + entry.streak + '）' : '') + '</div>' +
      '    </div>' +
      '    <div class="lang-options" role="group" aria-label="释义选项">';
    session.quiz.options.forEach(function (opt, i) {
      html += '<button type="button" class="lang-option" data-opt="' + i + '"><i>' + (i + 1) + '</i><span>' + esc(opt.text) + '</span></button>';
    });
    html += '    </div>' +
      (kind === 'review' ? '    <button type="button" class="lang-unknown" data-unknown>不认识</button>' : '') +
      '  </div>' +
      '</div>';
    body().innerHTML = html;
    wireBack();
    wireAudio(body());
    body().querySelectorAll('[data-opt]').forEach(function (btn) {
      btn.addEventListener('click', function () { pickOption(Number(btn.dataset.opt)); });
    });
    var unknown = body().querySelector('[data-unknown]');
    if (unknown) unknown.addEventListener('click', function () { pickOption(-1); });
    enterAnim();
    if (prefs.auto) speak(word, book.lang, prefs.accent);
  }

  function pickOption(index) {
    if (!session || session.phase !== 'quiz' || !session.quiz || session.quiz.locked) return;
    var quiz = session.quiz;
    var opt = index >= 0 ? quiz.options[index] : null;
    var correct = !!(opt && opt.correct);
    quiz.locked = true;
    var btns = body().querySelectorAll('[data-opt]');
    btns.forEach(function (btn, i) {
      btn.disabled = true;
      if (quiz.options[i].correct) btn.classList.add('is-right');
    });
    if (!correct && index >= 0) btns[index].classList.add('is-wrong');
    var unknown = body().querySelector('[data-unknown]');
    if (unknown) unknown.disabled = true;
    var s = session;
    setTimeout(function () {
      if (session !== s) return;
      if (quiz.kind === 'review') resolveReview(quiz.entry, correct);
      else resolveLearn(quiz.entry, correct);
    }, correct ? 420 : 900);
  }

  /* ---------------- 复习 ---------------- */

  function nextReview() {
    if (!session.reviewQueue.length) {
      if (session.groups.length) startGroup(0);
      else renderDone();
      return;
    }
    showQuiz('review', session.reviewQueue[0]);
  }

  function resolveReview(entry, correct) {
    var book = session.book;
    if (correct) {
      session.reviewQueue.shift();
      var cards = getData().cards[book.id];
      // 一次答对 q=4 间隔拉长；答错过 → 重置后 q=3，明天重现。
      cards[itemId(book, entry.item)] = entry.failed ? sm2(sm2(entry.rec, 1), 3) : sm2(entry.rec, 4);
      bumpDay(book, 'r');
      session.revDone += 1;
      session.done += 1;
      if (onChange) onChange();
      nextReview();
    } else {
      entry.failed = true;
      session.again += 1;
      showDetail('reviewWrong', entry);
    }
  }

  /* ---------------- 新词：组内轮转 ---------------- */

  function startGroup(index) {
    session.groupIndex = index;
    var items = session.groups[index];
    session.group = {
      entries: items.map(function (item) { return { item: item, streak: 0, seen: false, done: false }; }),
      queue: items.map(function (_, i) { return i; })
    };
    nextLearn();
  }

  function nextLearn() {
    var group = session.group;
    if (!group.queue.length) {
      // 全组学会 → 雅思进拼写自测，其余直接组完成。
      if (session.book.id === 'ielts') startSpell();
      else showGroupDone();
      return;
    }
    var idx = group.queue.shift();
    var entry = group.entries[idx];
    entry.queueIdx = idx;
    if (!entry.seen) {
      entry.seen = true;
      showDetail('new', entry);
    } else {
      showQuiz('learn', entry);
    }
  }

  function resolveLearn(entry, correct) {
    var book = session.book;
    var group = session.group;
    if (correct) {
      entry.streak += 1;
      if (entry.streak >= NEED_STREAK) {
        entry.done = true;
        var cards = getData().cards[book.id];
        cards[itemId(book, entry.item)] = { ef: 2.5, reps: 1, iv: 1, due: root.LangRecord.dayKey(Date.now() + 86400000) };
        bumpDay(book, 'n');
        session.newDone += 1;
        session.done += 1;
        if (onChange) onChange();
      } else {
        group.queue.push(entry.queueIdx);
      }
      nextLearn();
    } else {
      entry.streak = 0;
      session.again += 1;
      showDetail('wrong', entry);
    }
  }

  /* ---------------- 学习卡（首次曝光 / 答错回看） ---------------- */

  function showDetail(mode, entry) {
    pauseCardVideos();
    session.phase = 'detail';
    session.detail = { mode: mode, entry: entry };
    var book = session.book;
    var item = entry.item;
    var word = wordOf(book, item);
    var hint = mode === 'new' ? '新词 · 先记住它，马上开始测试'
      : mode === 'wrong' ? '答错了 · 再看一遍，这个词会重新出现'
      : '没记住 · 再看一遍，稍后重新测试';
    var html =
      '<div class="lang-session">' + sessionTop() + progressHtml() +
      '  <div class="lang-card" data-lang-card>' +
      '    <p class="lang-detail-hint' + (mode === 'new' ? '' : ' is-warn') + '">' + hint + '</p>' +
      '    <div class="lang-card-front">' +
      '      <div class="lang-word' + (book.lang === 'ja' ? ' lang-ja' : '') + (book.id === 'n2k' ? ' lang-kanji' : '') + (book.id === 'n2g' ? ' lang-pattern' : '') + '">' + esc(word) + '</div>' +
      '    </div>' +
      '    <div class="lang-card-answer">' + cardAnswer(book, item) + '</div>' +
      '    <button type="button" class="btn lang-reveal" data-detail-go>' +
      (mode === 'new' ? '记住了，开始测试' : '记住了，继续') + '<span class="lang-key-hint">空格</span></button>' +
      '  </div>' +
      '</div>';
    body().innerHTML = html;
    wireBack();
    wireAudio(body());
    body().querySelector('[data-detail-go]').addEventListener('click', detailContinue);
    enterAnim();
    if (prefs.auto) speak(word, book.lang, prefs.accent);
  }

  function detailContinue() {
    if (!session || session.phase !== 'detail' || !session.detail) return;
    var d = session.detail;
    session.detail = null;
    if (d.mode === 'reviewWrong') {
      // 答错的复习词挪到队尾，稍后重现。
      session.reviewQueue.shift();
      session.reviewQueue.push(d.entry);
      nextReview();
    } else {
      session.group.queue.push(d.entry.queueIdx);
      nextLearn();
    }
  }

  /* ---------------- 拼写自测（雅思，每组学完） ---------------- */

  function startSpell() {
    session.spell = {
      list: session.group.entries.map(function (e) { return e.item; }),
      index: 0,
      hintLen: 0
    };
    renderSpell();
  }

  function renderSpell() {
    pauseCardVideos();
    session.phase = 'spell';
    var sp = session.spell;
    var item = sp.list[sp.index];
    sp.hintLen = 0;
    var html =
      '<div class="lang-session">' + sessionTop() + progressHtml() +
      '  <div class="lang-card lang-spell" data-lang-card>' +
      '    <p class="lang-detail-hint">拼写自测 · 第 ' + (sp.index + 1) + ' / ' + sp.list.length + ' 词（本组刚学）</p>' +
      '    <div class="lang-spell-meaning">' + esc(meaningOf(session.book, item)) + '</div>' +
      '    <div class="lang-quiz-speak">' + speakerBtn(item.w, 'en', prefs.accent) + '</div>' +
      '    <p class="lang-spell-hint" data-spell-hint aria-live="polite">' + spellMask(item.w, 0) + '</p>' +
      '    <form class="lang-spell-form" data-spell-form>' +
      '      <input type="text" class="lang-spell-input" data-spell-input autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" aria-label="拼写单词" placeholder="听发音，拼出单词">' +
      '      <button type="submit" class="btn lang-start">提交</button>' +
      '    </form>' +
      '    <div class="lang-spell-tools">' +
      '      <button type="button" class="lang-unknown" data-spell-tip>提示一个字母</button>' +
      '      <button type="button" class="lang-unknown" data-spell-skip>不会，看答案</button>' +
      '    </div>' +
      '  </div>' +
      '</div>';
    body().innerHTML = html;
    wireBack();
    wireAudio(body());
    var input = body().querySelector('[data-spell-input]');
    body().querySelector('[data-spell-form]').addEventListener('submit', function (ev) {
      ev.preventDefault();
      checkSpell(input.value);
    });
    body().querySelector('[data-spell-tip]').addEventListener('click', function () {
      var sp2 = session.spell;
      if (sp2.hintLen < sp2.list[sp2.index].w.length) sp2.hintLen += 1;
      body().querySelector('[data-spell-hint]').textContent = spellMask(sp2.list[sp2.index].w, sp2.hintLen);
      input.focus();
    });
    body().querySelector('[data-spell-skip]').addEventListener('click', function () { spellResult(false, true); });
    enterAnim();
    if (prefs.auto) speak(item.w, 'en', prefs.accent);
    input.focus();
  }

  function spellMask(word, hintLen) {
    var out = '';
    for (var i = 0; i < word.length; i += 1) {
      var ch = word.charAt(i);
      if (i < hintLen || ch === '-' || ch === ' ' || ch === '\'') out += ch;
      else out += '_';
      if (i < word.length - 1) out += ' ';
    }
    return out;
  }

  function checkSpell(value) {
    if (!session || session.phase !== 'spell') return;
    var item = session.spell.list[session.spell.index];
    var ok = String(value).trim().toLowerCase() === item.w.toLowerCase();
    spellResult(ok, false);
  }

  function spellResult(ok, skipped) {
    session.phase = 'spellResult';
    var sp = session.spell;
    var item = sp.list[sp.index];
    if (ok) session.spellDone += 1;
    else session.spellMiss += 1;
    var card = body().querySelector('[data-lang-card]');
    var form = card.querySelector('[data-spell-form]');
    var tools = card.querySelector('.lang-spell-tools');
    if (form) form.remove();
    if (tools) tools.remove();
    var box = document.createElement('div');
    box.className = 'lang-spell-verdict' + (ok ? ' is-ok' : ' is-bad');
    box.innerHTML =
      '<p>' + (ok ? '✓ 拼写正确' : skipped ? '答案' : '✗ 拼写不对，正确拼写') + '</p>' +
      '<b>' + esc(item.w) + '</b>' +
      (item.p ? '<span class="lang-phonetic">/' + esc(item.p) + '/</span>' : '') +
      '<button type="button" class="btn lang-reveal" data-spell-next>' +
      (sp.index + 1 < sp.list.length ? '下一个' : '完成本组') + '<span class="lang-key-hint">空格</span></button>';
    card.appendChild(box);
    body().querySelector('[data-spell-next]').addEventListener('click', spellNext);
    if (!ok) speak(item.w, 'en', prefs.accent);
  }

  function spellNext() {
    if (!session || session.phase !== 'spellResult') return;
    session.spell.index += 1;
    if (session.spell.index < session.spell.list.length) renderSpell();
    else showGroupDone();
  }

  function advanceButton() {
    var btn = body().querySelector('[data-spell-next]') || body().querySelector('[data-group-next]');
    if (btn) btn.click();
  }

  /* ---------------- 组完成 / 全部完成 ---------------- */

  function showGroupDone() {
    pauseCardVideos();
    session.phase = 'groupDone';
    var last = session.groupIndex + 1 >= session.groups.length;
    var spellLine = session.book.id === 'ielts'
      ? '<p class="lang-done-stats">拼写自测：对 <b>' + session.spellDone + '</b> · 错 <b>' + session.spellMiss + '</b></p>' : '';
    body().innerHTML =
      '<div class="lang-session">' + sessionTop() + progressHtml() +
      '  <div class="lang-done">' +
      '    <div class="lang-done-mark">✓</div>' +
      '    <h3>第 ' + (session.groupIndex + 1) + ' 组完成</h3>' +
      '    <p class="lang-done-stats">本组 ' + session.groups[session.groupIndex].length + ' 词全部学会</p>' + spellLine +
      '    <div class="lang-done-actions">' +
      '      <button type="button" class="btn lang-start" data-group-next>' + (last ? '查看今日总结' : '继续下一组') + '<span class="lang-key-hint">空格</span></button>' +
      '    </div>' +
      '  </div>' +
      '</div>';
    wireBack();
    body().querySelector('[data-group-next]').addEventListener('click', function () {
      // 拼写计数按组清零，避免累计到下一组。
      session.spellDone = 0;
      session.spellMiss = 0;
      if (last) renderDone();
      else startGroup(session.groupIndex + 1);
    });
  }

  function renderDone() {
    pauseCardVideos();
    view = 'done';
    var s = session;
    var streak = streakDays(getData().days || {});
    body().innerHTML =
      '<div class="lang-done">' +
      '  <div class="lang-done-mark">✓</div>' +
      '  <h3>今日任务完成</h3>' +
      '  <p class="lang-done-stats">新学 <b>' + s.newDone + '</b> 词 · 复习 <b>' + s.revDone + '</b> 词' +
      (s.again ? ' · 答错重现 <b>' + s.again + '</b> 次' : '') + '</p>' +
      '  <p class="lang-done-streak">已连续打卡 ' + streak + ' 天</p>' +
      '  <div class="lang-done-actions">' +
      '    <button type="button" class="btn" data-done-listen>♪ 随身听巩固</button>' +
      '    <button type="button" class="btn" data-done-home>返回书目</button>' +
      '    <button type="button" class="btn lang-start" data-done-close>完成</button>' +
      '  </div>' +
      '</div>';
    var book = s.book;
    body().querySelector('[data-done-listen]').addEventListener('click', function () { openListen(book); });
    body().querySelector('[data-done-home]').addEventListener('click', goHome);
    body().querySelector('[data-done-close]').addEventListener('click', close);
    session = null;
  }

  /* ---------------- 学习卡内容 ---------------- */

  // 原声例句：播 VOA 等真实音频直链；失败回退词典发音朗读整句。
  function playClip(url, fallbackText) {
    try {
      if (audioEl) { audioEl.pause(); }
      if (overlay) overlay.querySelectorAll('video').forEach(function (v) { try { v.pause(); } catch (err) { /* ignore */ } });
      try { if (root.speechSynthesis) root.speechSynthesis.cancel(); } catch (err) { /* ignore */ }
      audioEl = new Audio(url);
      audioEl.play().catch(function () { if (fallbackText) speak(fallbackText, 'en'); });
      audioEl.onerror = function () { if (fallbackText) speak(fallbackText, 'en'); };
    } catch (err) { if (fallbackText) speak(fallbackText, 'en'); }
  }


  // innerHTML 换卡不会停掉已移除的 <video>：渲染新卡前统一暂停。
  function pauseCardVideos() {
    if (overlay) overlay.querySelectorAll('video').forEach(function (v) { try { v.pause(); } catch (err) { /* ignore */ } });
  }
  function wireAudio(scope) {
    scope.querySelectorAll('[data-speak]').forEach(function (btn) {
      btn.addEventListener('click', function (ev) {
        ev.stopPropagation();
        speak(btn.dataset.speak, btn.dataset.lang || 'en', btn.dataset.accent || prefs.accent);
      });
    });
    scope.querySelectorAll('[data-clip]').forEach(function (btn) {
      btn.addEventListener('click', function (ev) {
        ev.stopPropagation();
        playClip(btn.dataset.clip, btn.dataset.clipText || '');
      });
    });
  }

  function speakerBtn(text, lang, accent, label) {
    return '<button type="button" class="lang-speak" data-speak="' + esc(text) + '" data-lang="' + lang +
      '" data-accent="' + (accent || prefs.accent) + '" aria-label="播放发音' + (label ? '（' + label + '）' : '') + '">' +
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9v6h4l5 4V5L8 9H4Z"/>' +
      '<path d="M16.5 8.5a5 5 0 0 1 0 7M18.8 6a8.4 8.4 0 0 1 0 12"/></svg>' +
      (label ? '<i>' + esc(label) + '</i>' : '') + '</button>';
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
      html += enrichHtml(item.w);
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

  /* ---------------- 增强内容：柯林斯 / 原声 / 词根词缀 / 助记 ---------------- */

  function enrichHtml(word) {
    var data = root.LangEnrich;
    var row = data && data.words && data.words[word];
    if (!row) return '';
    var html = '';
    if (row.col) {
      var stars = row.col.star
        ? '<span class="lang-col-star" title="柯林斯词频 ' + row.col.star + ' 星">' + new Array(row.col.star + 1).join('★') + '</span>'
        : '';
      html += '<section class="lang-sec"><h4>柯林斯双解' + stars +
        (row.col.exam ? '<i class="lang-col-exam">' + esc(row.col.exam) + '</i>' : '') + '</h4>';
      row.col.senses.forEach(function (s) {
        html += '<div class="lang-col-sense">' +
          (s.pos ? '<span class="lang-col-pos">' + esc(s.pos) + '</span>' : '') +
          (s.zh ? '<b>' + esc(s.zh) + '</b>' : '') +
          (s.en ? '<p class="lang-col-en">' + esc(s.en) + '</p>' : '') +
          (s.ex ? '<ul class="lang-exs">' + exampleHtml({ lang: 'en' }, s.ex) + '</ul>' : '') +
          '</div>';
      });
      html += '</section>';
    }
    if ((row.med && row.med.length) || (row.vid && row.vid.length)) {
      html += '<section class="lang-sec"><h4>原声例句</h4><ul class="lang-exs">';
      (row.med || []).forEach(function (m) {
        html += '<li class="lang-ex">' +
          '<p class="lang-ex-line"><span class="lang-ex-text">' + esc(m.en) + '</span>' +
          '<button type="button" class="lang-speak" data-clip="' + esc(m.au) + '" data-clip-text="' + esc(m.en) + '" aria-label="播放原声音频">' +
          '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9v6h4l5 4V5L8 9H4Z"/>' +
          '<path d="M16.5 8.5a5 5 0 0 1 0 7M18.8 6a8.4 8.4 0 0 1 0 12"/></svg><i>原声</i></button></p>' +
          (m.zh ? '<p class="lang-ex-zh">' + esc(m.zh) + '</p>' : '') +
          (m.src ? '<p class="lang-clip-src">来源：' + esc(m.src) + '</p>' : '') +
          '</li>';
      });
      (row.vid || []).forEach(function (v) {
        html += '<li class="lang-ex lang-ex-video">' +
          '<video controls preload="none" playsinline' + (v.poster ? ' poster="' + esc(v.poster) + '"' : '') +
          ' src="' + esc(v.url) + '"></video>' +
          '<p class="lang-ex-text">' + esc(v.en) + '</p>' +
          (v.src ? '<p class="lang-clip-src">片段来源：' + esc(v.src) + '</p>' : '') +
          '</li>';
      });
      html += '</ul></section>';
    }
    if (row.rt || row.roots) {
      html += '<section class="lang-sec"><h4>词根词缀</h4>';
      if (row.rt) {
        html += '<p class="lang-roots">';
        row.rt.forEach(function (c, i) {
          if (i) html += '<span class="lang-root-plus">+</span>';
          html += '<span class="lang-root-chip"><b>' + esc(c.m) + '</b>' + (c.h ? '<i>' + esc(c.h) + '</i>' : '') + '</span>';
        });
        html += '</p>';
        if (row.rtt) html += '<p class="lang-root-meaning">组合助记：' + esc(row.rtt) + '</p>';
      }
      if (row.roots) {
        row.roots.forEach(function (r) {
          html += '<p class="lang-root-meaning">含词根 <b>' + esc(r.r) + '</b>：' + esc(r.g) + '</p>';
        });
      }
      html += '</section>';
    }
    if (row.mn) {
      html += '<section class="lang-sec"><h4>助记</h4>';
      if (row.mn.seg && row.mn.seg.length) {
        html += '<p class="lang-roots">';
        row.mn.seg.forEach(function (s, i) {
          if (i) html += '<span class="lang-root-plus">→</span>';
          html += '<span class="lang-root-chip"><b>' + esc(s.l) + '</b><i>' + esc(s.a) + '</i></span>';
        });
        html += '</p>';
      }
      html += '<p class="lang-mn-story">' + esc(row.mn.story) + '</p></section>';
    }
    if (row.rel && row.rel.length) {
      html += '<details class="lang-details"><summary>同根词（' + row.rel.length + '）</summary><ul class="lang-rel">';
      row.rel.forEach(function (r) {
        html += '<li><b>' + esc(r.w) + '</b>' + (r.pos ? '<i>' + esc(r.pos) + '</i>' : '') + '<span>' + esc(r.t) + '</span></li>';
      });
      html += '</ul></details>';
    }
    if (row.et) {
      html += '<details class="lang-details"><summary>词源</summary><p class="lang-etym">' + esc(row.et) + '</p></details>';
    }
    html += '<p class="lang-clip-credit">柯林斯释义引自有道词典（柯林斯高阶英汉双解词典）· 原声来自 VOA 等 · 词根拆解：开源 cigen（MIT）</p>';
    return html;
  }

  /* ---------------- 随身听 ---------------- */

  var activeAudio = null;
  var activeAudioFin = null;

  function stopListenAudio() {
    if (activeAudio) {
      try { activeAudio.pause(); } catch (err) { /* ignore */ }
      activeAudio = null;
    }
    if (activeAudioFin) { var fin = activeAudioFin; activeAudioFin = null; fin(false); }
  }

  // 播一段音频，结束 / 失败 / 被打断都 resolve；随身听用。
  function playUrl(url, rate) {
    return new Promise(function (resolve) {
      var a;
      try { a = new Audio(url); } catch (err) { resolve(false); return; }
      var done = false;
      function fin(ok) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (activeAudio === a) { activeAudio = null; activeAudioFin = null; }
        try { a.pause(); } catch (err) { /* ignore */ }
        resolve(ok);
      }
      var timer = setTimeout(function () { fin(false); }, 20000);
      a.onended = function () { fin(true); };
      a.onerror = function () { fin(false); };
      try { a.playbackRate = rate || 1; } catch (err) { /* ignore */ }
      activeAudio = a;
      activeAudioFin = fin;
      a.play().catch(function () { fin(false); });
    });
  }

  function ttsPlay(text, lang, rate) {
    return new Promise(function (resolve) {
      if (!root.speechSynthesis || !text) { resolve(false); return; }
      var u = new SpeechSynthesisUtterance(text);
      u.lang = lang === 'ja' ? 'ja-JP' : lang === 'zh' ? 'zh-CN' : 'en-US';
      u.rate = rate || 1;
      var done = false;
      function fin() {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(true);
      }
      var timer = setTimeout(fin, 20000);
      u.onend = fin;
      u.onerror = fin;
      try { root.speechSynthesis.speak(u); } catch (err) { fin(); }
    });
  }

  function wordAudioSeg(word, lang) {
    return function (rate) {
      return playUrl(audioUrl(word, lang, prefs.accent), rate).then(function (ok) {
        if (!ok) return ttsPlay(word, lang === 'ja' ? 'ja' : 'en', rate);
      });
    };
  }

  function openListen(book) {
    var btn = overlay.querySelector('[data-book="' + book.id + '"] [data-listen-open]');
    if (btn) { btn.disabled = true; }
    loadBook(book).then(function (data) {
      if (btn) btn.disabled = false;
      if (!overlay) return;
      var items = bookItems(book, data);
      var cards = getData().cards[book.id] || {};
      var learned = items.filter(function (item) { return !!cards[itemId(book, item)]; });
      var preview = !learned.length;
      var playlist = preview ? items.slice(0, 20) : learned;
      if (!playlist.length) { notice('这本书还没有可播放的词', false); return; }
      stopAllAudio();
      session = null;
      listen = {
        book: book,
        items: playlist,
        preview: preview,
        index: 0,
        playing: false,
        gen: 0
      };
      view = 'listen';
      renderListen();
    }).catch(function (err) {
      if (btn) btn.disabled = false;
      notice(err.message, true);
    });
  }

  function renderListen() {
    var book = listen.book;
    var modes = [
      { id: 'basic', name: '基础', desc: '单词 + 释义' },
      { id: 'adv', name: '进阶', desc: '单词 + 释义 + 例句' },
      { id: 'fast', name: '速刷', desc: '只播单词' }
    ];
    var html =
      '<div class="lang-session">' +
      '  <div class="lang-session-top">' +
      '    <button type="button" class="lang-back" data-lang-back>‹ 返回</button>' +
      '    <span class="lang-session-book">' + esc(book.name) + ' · 随身听 · ' + (listen.preview ? '预习未学前 20 词' : '复习已学 ' + listen.items.length + ' 词') + '</span>' +
      '  </div>' +
      '  <div class="lang-listen-modes" role="group" aria-label="随身听模式">';
    modes.forEach(function (m) {
      html += '<button type="button" class="lang-pill lang-listen-mode' + (prefs.listenMode === m.id ? ' is-on' : '') +
        '" data-lmode="' + m.id + '" aria-pressed="' + (prefs.listenMode === m.id) + '"><b>' + m.name + '</b><span>' + m.desc + '</span></button>';
    });
    html += '  </div>' +
      '  <div class="lang-card lang-listen-card" data-lang-card><div data-listen-word></div></div>' +
      '  <div class="lang-listen-controls">' +
      '    <button type="button" class="lang-listen-ctl" data-lprev aria-label="上一个">⏮</button>' +
      '    <button type="button" class="lang-listen-ctl is-main" data-ltoggle aria-label="播放">▶</button>' +
      '    <button type="button" class="lang-listen-ctl" data-lnext aria-label="下一个">⏭</button>' +
      '    <label class="lang-listen-speed">倍速 <select data-lspeed aria-label="播放倍速">' +
      [0.75, 1, 1.25, 1.5].map(function (v) {
        return '<option value="' + v + '"' + (prefs.listenSpeed === v ? ' selected' : '') + '>' + v + '×</option>';
      }).join('') + '</select></label>' +
      '    <label class="lang-pref-check"><input type="checkbox" data-lloop' + (prefs.listenLoop ? ' checked' : '') + '> 循环</label>' +
      '    <span class="lang-listen-pos" data-lpos></span>' +
      '  </div>' +
      '  <p class="lang-credit">基础 / 进阶模式中文释义与例句译文由系统语音朗读；单词与例句发音来自有道公开接口，失败自动回退系统语音。空格播放/暂停，← → 切词。</p>' +
      '</div>';
    body().innerHTML = html;
    wireBack();
    body().querySelectorAll('[data-lmode]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        prefs.listenMode = btn.dataset.lmode;
        savePrefs();
        body().querySelectorAll('[data-lmode]').forEach(function (b) {
          var on = b.dataset.lmode === prefs.listenMode;
          b.classList.toggle('is-on', on);
          b.setAttribute('aria-pressed', String(on));
        });
        restartListenWord();
      });
    });
    body().querySelector('[data-ltoggle]').addEventListener('click', toggleListen);
    body().querySelector('[data-lprev]').addEventListener('click', function () { listenSkip(-1); });
    body().querySelector('[data-lnext]').addEventListener('click', function () { listenSkip(1); });
    body().querySelector('[data-lspeed]').addEventListener('change', function (ev) {
      prefs.listenSpeed = Number(ev.target.value) || 1;
      savePrefs();
      restartListenWord();
    });
    body().querySelector('[data-lloop]').addEventListener('change', function (ev) {
      prefs.listenLoop = ev.target.checked;
      savePrefs();
    });
    renderListenWord();
    enterAnim();
  }

  function renderListenWord() {
    if (!listen || view !== 'listen') return;
    var book = listen.book;
    var item = listen.items[listen.index];
    var word = wordOf(book, item);
    var html =
      '<div class="lang-card-front">' +
      '  <div class="lang-word' + (book.lang === 'ja' ? ' lang-ja' : '') + (book.id === 'n2k' ? ' lang-kanji' : '') + (book.id === 'n2g' ? ' lang-pattern' : '') + '">' + esc(word) + '</div>' +
      (book.id === 'ielts' && item.p ? '<div class="lang-phonetic">/' + esc(item.p) + '/</div>' : '') +
      (book.id === 'n2v' ? '<div class="lang-reading">' + esc(item.r) + '</div>' : '') +
      '  <div class="lang-quiz-speak">' + speakerBtn(word, book.lang, prefs.accent) + '</div>' +
      '</div>' +
      '<p class="lang-zh-meaning">' + esc(meaningOf(book, item)) + '</p>';
    if (prefs.listenMode === 'adv' && item.ex && item.ex.length) {
      html += '<ul class="lang-exs">' + exampleHtml(book, item.ex[0]) + '</ul>';
    }
    var box = body().querySelector('[data-listen-word]');
    box.innerHTML = html;
    wireAudio(box);
    body().querySelector('[data-lpos]').textContent = (listen.index + 1) + ' / ' + listen.items.length;
  }

  function listenSegments(item) {
    var book = listen.book;
    var word = wordOf(book, item);
    var zh = meaningOf(book, item);
    var segs = [wordAudioSeg(word, book.lang)];
    if (prefs.listenMode === 'fast') return segs;
    segs.push(function (rate) { return ttsPlay(zh, 'zh', rate); });
    if (prefs.listenMode === 'adv' && item.ex && item.ex.length) {
      var ex = item.ex[0];
      var exText = book.lang === 'en' ? ex.en : ex.ja;
      segs.push(wordAudioSeg(exText, book.lang));
      if (ex.zh) segs.push(function (rate) { return ttsPlay(ex.zh, 'zh', rate); });
    }
    return segs;
  }

  function listenStep(gen) {
    if (!listen || gen !== listen.gen || !listen.playing) return;
    var item = listen.items[listen.index];
    renderListenWord();
    var rate = prefs.listenSpeed;
    var chain = Promise.resolve();
    listenSegments(item).forEach(function (seg) {
      chain = chain.then(function () {
        if (!listen || gen !== listen.gen || !listen.playing) return undefined;
        return seg(rate);
      });
    });
    chain.then(function () {
      if (!listen || gen !== listen.gen || !listen.playing) return;
      var gap = prefs.listenMode === 'fast' ? 300 : 700;
      setTimeout(function () {
        if (!listen || gen !== listen.gen || !listen.playing) return;
        if (listen.index + 1 >= listen.items.length) {
          if (prefs.listenLoop) listen.index = 0;
          else {
            listen.playing = false;
            updateListenToggle();
            notice('随身听播放完成', false);
            return;
          }
        } else {
          listen.index += 1;
        }
        listenStep(gen);
      }, gap / rate);
    });
  }

  function updateListenToggle() {
    if (!overlay || view !== 'listen') return;
    var btn = body().querySelector('[data-ltoggle]');
    if (!btn) return;
    btn.textContent = listen && listen.playing ? '⏸' : '▶';
    btn.setAttribute('aria-label', listen && listen.playing ? '暂停' : '播放');
  }

  function toggleListen() {
    if (!listen) return;
    if (listen.playing) {
      listen.playing = false;
      listen.gen += 1;
      stopListenAudio();
      try { if (root.speechSynthesis) root.speechSynthesis.cancel(); } catch (err) { /* ignore */ }
    } else {
      listen.playing = true;
      listen.gen += 1;
      listenStep(listen.gen);
    }
    updateListenToggle();
  }

  function restartListenWord() {
    if (!listen || !listen.playing) { renderListenWord(); return; }
    listen.gen += 1;
    stopListenAudio();
    try { if (root.speechSynthesis) root.speechSynthesis.cancel(); } catch (err) { /* ignore */ }
    listenStep(listen.gen);
  }

  function listenSkip(delta) {
    if (!listen) return;
    var n = listen.items.length;
    listen.index = (listen.index + delta + n) % n;
    restartListenWord();
  }

  return {
    init: init,
    open: open,
    close: close,
    isOpen: function () { return !!overlay; }
  };
})();
