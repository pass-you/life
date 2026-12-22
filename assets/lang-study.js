/* 语言学习模块：雅思词汇 + 日语 N2（词汇 / 汉字 / 语法）。
 * 学习方式复刻「不背单词」的完整循环（流程依据公开产品评测与实测文章核实）：
 *   新词按组学习（每组 10/15/20 词可选，默认 15）：
 *     直接出测试题（单词 + 自动发音）——首题为看词选义四选一，
 *     后续题目随机混入「看词想义」：3 秒倒计时后显示释义，选 认识 / 不认识；
 *     每次作答后都进入单词详情卡（考义 + 原声例句 + 词根词缀 + 助记…），点「下一个」继续；
 *     答对连击 +1，答错连击清零；连续答对 4 次才算学会；
 *     组内重现间隔随连击数逐次拉长（答对后隔 2/4/6 个词再出现，答错隔 1 个词重现）。
 *   每组学完 → 全拼默写（雅思，听音 + 中文提示一次性拼写，提示给音标，可跳过看答案）
 *     → 本组成绩页：逐词列出错误次数。
 *   复习同样按组：题型随机混用看词选义与看词想义（认识 / 模糊 / 不认识）；
 *     认识 → 间隔拉长（SM-2）；模糊 → 看卡后组内重现，最终间隔小幅拉长；
 *     不认识 / 选错 → 看卡后组内重现直到答对，间隔重置、次日再现；
 *     复习组末同样进拼写 → 成绩页逐词列出熟悉度与下次复习日期；
 *     间隔超过 100 天的词视为已掌握，不再安排复习。
 *   随身听 → 基础（词 + 释义）/ 进阶（词 + 释义 + 例句）/ 速刷（只播词）三模式，
 *     支持暂停 / 上下词 / 倍速 / 循环，词单取本书已学词（无已学词时取未学前 20 个预习）。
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
 *   新词学会 → reps=1 iv=1 明天到期；复习一次答对 q=4 间隔拉长；模糊 q=3 小幅拉长；
 *   答错后答对 → 重置再 q=3（明天重现）。旧版三档自评进度可直接续用。
 * 进度按「天」粒度写进 MD「## 语言学习」章节，随文件与云端同步。
 *
 * 发音：有道公开发音接口（英语美音/英音、日语），失败回退浏览器 TTS；
 * 随身听中文释义用浏览器 zh-CN TTS。偏好（口音 / 自动发音 / 组大小 / 拼写开关 / 随身听）存本机。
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
  var view = 'home';       // home | study | listen | done | kana | kanaQuiz
  var audioEl = null;
  var loading = {};        // bookId -> Promise
  var lastFocus = null;
  var writer = null;       // 当前 hanzi-writer 实例 { inst, el, quizzing }
  var kanaQuizChar = null; // 五十音单字练习当前假名

  var NEED_STREAK = 4;     // 不背单词：连续答对 4 次学会
  var MASTER_IV = 100;     // 间隔超过 100 天视为已掌握，不再安排复习
  var PREF_KEY = 'life-lang-prefs';

  var BOOKS = [
    { id: 'ielts', name: '雅思词汇', sub: 'IELTS · ECDICT', file: 'assets/lang-ielts.js', global: 'LangIelts', lang: 'en' },
    { id: 'n2v', name: 'N2 词汇', sub: 'JLPT N2 · OpenJLPT', file: 'assets/lang-n2-vocab.js', global: 'LangN2Vocab', lang: 'ja' },
    { id: 'n2k', name: 'N2 汉字', sub: 'JLPT N2 · KANJIDIC2', file: 'assets/lang-n2-kanji.js', global: 'LangN2Kanji', lang: 'ja' },
    { id: 'n2g', name: 'N2 语法', sub: 'JLPT N2 · 123 个语法点', file: 'assets/lang-n2-grammar.js', global: 'LangN2Grammar', lang: 'ja' }
  ];

  /* ---------------- 本机偏好 ---------------- */

  function loadPrefs() {
    var def = { accent: 'us', auto: true, groupSize: 15, spell: true, listenMode: 'basic', listenSpeed: 1, listenLoop: true,
      writeLeniency: 'normal', writeOutline: true, kanaType: 'hira', kanaDone: {} };
    try {
      var raw = JSON.parse(localStorage.getItem(PREF_KEY) || 'null');
      if (!raw || typeof raw !== 'object') return def;
      return {
        accent: raw.accent === 'uk' ? 'uk' : 'us',
        auto: raw.auto !== false,
        groupSize: [10, 15, 20].indexOf(Number(raw.groupSize)) >= 0 ? Number(raw.groupSize) : 15,
        spell: raw.spell !== false,
        listenMode: /^(basic|adv|fast)$/.test(raw.listenMode) ? raw.listenMode : 'basic',
        listenSpeed: [0.75, 1, 1.25, 1.5].indexOf(Number(raw.listenSpeed)) >= 0 ? Number(raw.listenSpeed) : 1,
        listenLoop: raw.listenLoop !== false,
        writeLeniency: /^(loose|normal|strict)$/.test(raw.writeLeniency) ? raw.writeLeniency : 'normal',
        writeOutline: raw.writeOutline !== false,
        kanaType: raw.kanaType === 'kata' ? 'kata' : 'hira',
        kanaDone: raw.kanaDone && typeof raw.kanaDone === 'object' ? raw.kanaDone : {}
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

  function chunk(arr, size) {
    var out = [];
    for (var i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
    return out;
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

  /* ---------------- 书写练习（hanzi-writer + KanjiVG 转换数据） ---------------- */

  var WRITER_ENGINE = { id: 'writer-engine', file: 'assets/hanzi-writer.min.js', global: 'HanziWriter' };
  var STROKE_KANJI = { id: 'stroke-kanji', file: 'assets/lang-stroke-kanji.js', global: 'LangStrokeKanji' };
  var STROKE_KANA = { id: 'stroke-kana', file: 'assets/lang-stroke-kana.js', global: 'LangStrokeKana' };
  var WRITE_LENIENCY = { loose: 1.5, normal: 1.0, strict: 0.7 };

  function destroyWriter() {
    if (!writer) return;
    try { writer.inst.cancelQuiz(); } catch (err) { /* ignore */ }
    // animateCharacter 是有限动画：残留帧只写已摘除的节点，自然结束。
    try { writer.el.innerHTML = ''; } catch (err) { /* ignore */ }
    writer = null;
  }

  function writerColors() {
    var cs = getComputedStyle(document.documentElement);
    function v(name, fb) { return cs.getPropertyValue(name).trim() || fb; }
    return {
      stroke: v('--text', '#2f2a2c'),
      outline: v('--line', '#ece4e1'),
      highlight: v('--accent', '#e26a8d'),
      drawing: v('--accent-ink', '#b3486a')
    };
  }

  function writerPaneHtml(ch) {
    return '<div class="lang-writer" data-writer="' + esc(ch) + '">' +
      '  <div class="lang-writer-stage" data-writer-stage></div>' +
      '  <p class="lang-writer-status" data-writer-status aria-live="polite">点开「书写」后加载笔顺数据…</p>' +
      '  <div class="lang-writer-tools">' +
      '    <button type="button" class="btn" data-writer-anim>看笔顺</button>' +
      '    <button type="button" class="btn" data-writer-retry>再写一次</button>' +
      '    <button type="button" class="btn lang-start" data-kana-next hidden>下一个未练</button>' +
      '  </div>' +
      '</div>';
  }

  // 描红进行中时，判断当前激活 pane 是否就是书写 pane（空格防误触用）。
  function writerInPane(idx) {
    if (!writer || !overlay) return false;
    var panes = body().querySelectorAll('[data-pane]');
    return !!(panes[idx] && panes[idx].contains(writer.el));
  }

  function mountWriter(box, ch, data, onDone) {
    var stage = box.querySelector('[data-writer-stage]');
    var status = box.querySelector('[data-writer-status]');
    var colors = writerColors();
    var size = Math.max(200, Math.min(300, stage.clientWidth || 280));
    var inst = root.HanziWriter.create(stage, ch, {
      width: size, height: size, padding: 6,
      showOutline: prefs.writeOutline,
      strokeColor: colors.stroke,
      outlineColor: colors.outline,
      highlightColor: colors.highlight,
      drawingColor: colors.drawing,
      drawingWidth: 4,
      charDataLoader: function (c, complete) { complete(data[c]); },
      onLoadCharDataError: function () { status.textContent = '笔顺数据加载失败'; }
    });
    writer = { inst: inst, el: stage, quizzing: false, ch: ch, strokeCount: data[ch].strokes.length };
    // 描红手势不得被详情卡父层识别为翻页拖动。
    ['pointerdown', 'pointermove', 'pointerup', 'pointercancel'].forEach(function (type) {
      stage.addEventListener(type, function (ev) { ev.stopPropagation(); });
    });
    box.querySelector('[data-writer-anim]').addEventListener('click', function () {
      if (!writer || writer.el !== stage) return;
      try { writer.inst.cancelQuiz(); } catch (err) { /* ignore */ }
      writer.quizzing = false;
      status.textContent = '笔顺演示中…';
      writer.inst.animateCharacter({ onComplete: function () {
        if (writer && writer.el === stage) status.textContent = '演示完毕 · 点「再写一次」开始描红';
      } });
    });
    box.querySelector('[data-writer-retry]').addEventListener('click', function () {
      if (!writer || writer.el !== stage) return;
      restartWriterQuiz(box, onDone);
    });
    startWriterQuiz(box, onDone);
  }

  function startWriterQuiz(box, onDone) {
    var status = box.querySelector('[data-writer-status]');
    if (!writer) return;
    writer.quizzing = true;
    status.textContent = '按笔顺描写，连错 2 次给提示';
    writer.inst.quiz({
      leniency: WRITE_LENIENCY[prefs.writeLeniency],
      showHintAfterMisses: 2,
      onMistake: function (s) {
        status.textContent = '第 ' + (s.strokeNum + 1) + ' 笔没写对，再试试（累计失误 ' + s.totalMistakes + ' 次）';
      },
      onCorrectStroke: function (s) {
        status.textContent = '写对 ' + (s.strokeNum + 1) + ' 笔' + (s.strokesRemaining ? ' · 还剩 ' + s.strokesRemaining + ' 笔' : '');
      },
      onComplete: function (sum) {
        if (!writer) return;
        writer.quizzing = false;
        status.textContent = '✓ 完成 · 共 ' + writer.strokeCount + ' 笔 · 失误 ' + sum.totalMistakes + ' 次';
        if (onDone) onDone(sum);
      }
    });
  }

  function restartWriterQuiz(box, onDone) {
    if (!writer) return;
    var inst = writer.inst;
    var ch = writer.ch;
    try { inst.cancelQuiz(); } catch (err) { /* ignore */ }
    // setCharacter 重置已写笔画与动画状态，再开新一轮 quiz。
    inst.setCharacter(ch).then(function () {
      if (writer && writer.inst === inst) startWriterQuiz(box, onDone);
    });
  }

  // 详情卡「书写」pane 激活时按需初始化（引擎 + 数据懒加载）。
  function initDetailWriter(box) {
    var stage = box.querySelector('[data-writer-stage]');
    if (writer && writer.el === stage) return;
    destroyWriter();
    var ch = box.dataset.writer;
    var status = box.querySelector('[data-writer-status]');
    status.textContent = '加载笔顺数据…';
    var ov = overlay;
    Promise.all([loadBook(WRITER_ENGINE), loadBook(STROKE_KANJI)]).then(function (res) {
      if (overlay !== ov || !box.isConnected) return;
      var data = res[1];
      if (!data[ch]) {
        status.textContent = '该字暂无日本笔顺数据';
        box.querySelector('.lang-writer-tools').hidden = true;
        return;
      }
      mountWriter(box, ch, data, null);
    }).catch(function (err) {
      if (overlay === ov && box.isConnected) status.textContent = err.message;
    });
  }

  /* ---------------- 假名五十音练习 ---------------- */

  // 行分组：清音 / 浊音半浊音 / 小假名 / 拗音；片假名按码点 +0x60 平移。
  var KANA_GROUPS = [
    { label: '清音', rows: ['あいうえお', 'かきくけこ', 'さしすせそ', 'たちつてと', 'なにぬねの', 'はひふへほ', 'まみむめも', 'やゆよ', 'らりるれろ', 'わゐゑを', 'ん'] },
    { label: '浊音・半浊音', rows: ['がぎぐげご', 'ざじずぜぞ', 'だぢづでど', 'ばびぶべぼ', 'ぱぴぷぺぽ'] },
    { label: '小假名', rows: ['っゃゅょゎ'] },
    { label: '拗音', rows: [['きゃ', 'きゅ', 'きょ'], ['しゃ', 'しゅ', 'しょ'], ['ちゃ', 'ちゅ', 'ちょ'], ['にゃ', 'にゅ', 'にょ'], ['ひゃ', 'ひゅ', 'ひょ'], ['みゃ', 'みゅ', 'みょ'], ['りゃ', 'りゅ', 'りょ'], ['ぎゃ', 'ぎゅ', 'ぎょ'], ['じゃ', 'じゅ', 'じょ'], ['びゃ', 'びゅ', 'びょ'], ['ぴゃ', 'ぴゅ', 'ぴょ']] }
  ];

  function kanaShift(ch) {
    return ch.replace(/[ぁ-ゖ]/g, function (c) { return String.fromCharCode(c.charCodeAt(0) + 0x60); });
  }

  function kanaCells(row, type) {
    var cells = typeof row === 'string' ? row.split('') : row;
    return type === 'kata' ? cells.map(kanaShift) : cells;
  }

  function kanaAll(type) {
    var out = [];
    KANA_GROUPS.forEach(function (g) {
      g.rows.forEach(function (row) { out = out.concat(kanaCells(row, type)); });
    });
    return out;
  }

  function kanaDoneCount(type) {
    return kanaAll(type).filter(function (ch) { return prefs.kanaDone[ch]; }).length;
  }

  function renderKana() {
    destroyWriter();
    kanaQuizChar = null;
    view = 'kana';
    session = null;
    var type = prefs.kanaType;
    var all = kanaAll(type);
    var done = kanaDoneCount(type);
    var html =
      '<div class="lang-session lang-kana">' +
      '  <div class="lang-session-top">' +
      '    <button type="button" class="lang-back" data-kana-home>‹ 返回</button>' +
      '    <span class="lang-session-book">五十音书写 · ' + done + ' / ' + all.length + '</span>' +
      '  </div>' +
      '  <div class="lang-kana-switch" role="group" aria-label="假名类型">' +
      '    <button type="button" class="lang-pill' + (type === 'hira' ? ' is-on' : '') + '" data-kana-type="hira" aria-pressed="' + (type === 'hira') + '">平假名</button>' +
      '    <button type="button" class="lang-pill' + (type === 'kata' ? ' is-on' : '') + '" data-kana-type="kata" aria-pressed="' + (type === 'kata') + '">片假名</button>' +
      '  </div>';
    KANA_GROUPS.forEach(function (g) {
      html += '<section class="lang-kana-group"><h3>' + esc(g.label) + '</h3>';
      g.rows.forEach(function (row) {
        var cells = kanaCells(row, type);
        var rowLabel = cells[0] + (cells.length > 1 && g.label === '清音' && cells[0] !== 'ん' ? ' 行' : '');
        html += '<div class="lang-kana-row"><span class="lang-kana-row-label">' + esc(rowLabel) + '</span><div class="lang-kana-cells">';
        cells.forEach(function (ch) {
          var isDone = !!prefs.kanaDone[ch];
          html += '<button type="button" class="lang-kana-cell' + (isDone ? ' is-done' : '') + '" data-kana-ch="' + esc(ch) + '" aria-label="' + esc(ch) + (isDone ? '（已练）' : '') + '">' +
            '<b>' + esc(ch) + '</b>' + (isDone ? '<i aria-hidden="true">✓</i>' : '') + '</button>';
        });
        html += '</div></div>';
      });
      html += '</section>';
    });
    html += '<p class="lang-credit">笔顺数据：KanjiVG（CC BY-SA 3.0，日本标准笔顺）· 引擎 hanzi-writer（MIT）。练习进度存本机，不影响单词记忆进度。</p>' +
      '</div>';
    body().dataset.view = 'kana';
    body().innerHTML = html;
    body().querySelector('[data-kana-home]').addEventListener('click', goHome);
    body().querySelectorAll('[data-kana-type]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        prefs.kanaType = btn.dataset.kanaType;
        savePrefs();
        renderKana();
      });
    });
    body().querySelectorAll('[data-kana-ch]').forEach(function (btn) {
      btn.addEventListener('click', function () { renderKanaQuiz(btn.dataset.kanaCh); });
    });
  }

  function renderKanaQuiz(ch) {
    destroyWriter();
    view = 'kanaQuiz';
    kanaQuizChar = ch;
    var html =
      '<div class="lang-session lang-kana-quiz">' +
      '  <div class="lang-session-top">' +
      '    <button type="button" class="lang-back" data-kana-back>‹ 五十音表</button>' +
      '    <span class="lang-session-book">' + esc(ch) + ' · ' + (prefs.kanaType === 'kata' ? '片假名' : '平假名') + '</span>' +
      '  </div>' +
      '  <div class="lang-card" data-lang-card>' + writerPaneHtml(ch) + '</div>' +
      '</div>';
    body().dataset.view = 'kanaQuiz';
    body().innerHTML = html;
    body().querySelector('[data-kana-back]').addEventListener('click', renderKana);
    var box = body().querySelector('[data-writer]');
    var status = box.querySelector('[data-writer-status]');
    status.textContent = '加载笔顺数据…';
    var ov = overlay;
    Promise.all([loadBook(WRITER_ENGINE), loadBook(STROKE_KANA)]).then(function (res) {
      if (overlay !== ov || !box.isConnected || kanaQuizChar !== ch) return;
      var data = res[1];
      if (!data[ch]) {
        status.textContent = '该假名暂无笔顺数据';
        box.querySelector('.lang-writer-tools').hidden = true;
        return;
      }
      mountWriter(box, ch, data, function () {
        prefs.kanaDone[ch] = today();
        savePrefs();
        var next = box.querySelector('[data-kana-next]');
        if (next) next.hidden = false;
      });
      var nextBtn = box.querySelector('[data-kana-next]');
      nextBtn.addEventListener('click', function () {
        var all = kanaAll(prefs.kanaType);
        var at = all.indexOf(ch);
        for (var i = 1; i <= all.length; i += 1) {
          var cand = all[(at + i) % all.length];
          if (!prefs.kanaDone[cand]) { renderKanaQuiz(cand); return; }
        }
        notice('这一套假名已全部练完 🎉', false);
        renderKana();
      });
    }).catch(function (err) {
      if (overlay === ov && box.isConnected) status.textContent = err.message;
    });
    enterAnim();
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
      // iv=0 且 reps≥2 的旧卡：round(0*ef) 恒 0 会永久卡死，下限 1 天。
      else iv = Math.max(1, Math.round(iv * ef));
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
      // 间隔超过 100 天：已掌握，不再安排复习（不背单词同款规则）。
      if (rec && rec.iv <= MASTER_IV && rec.due <= t) due.push({ item: item, rec: rec });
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
      try { if (root.speechSynthesis) root.speechSynthesis.cancel(); } catch (err) { /* ignore */ }
      var a = new Audio(audioUrl(text, lang, accent || prefs.accent));
      audioEl = a;
      var fell = false;
      // play().catch 与 onerror 两条失败通道可能双触发：只回退一次 TTS；
      // 旧音频迟到的失败回调不得打断新音频（元素身份守卫）。
      function fallback() {
        if (fell || audioEl !== a) return;
        fell = true;
        tts(text, lang);
      }
      a.play().catch(fallback);
      a.onerror = fallback;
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
    clearRecallTimer();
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
    overlay.__hkClose = close;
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
    // × 与 Esc / 返回同层级：学习 / 随身听 / 完成页先回首页，首页才关模块。
    overlay.querySelector('[data-lang-close]').addEventListener('click', back);
    document.addEventListener('keydown', onKey);
    window.addEventListener('hashchange', close);
    view = 'home';
    renderHome();
    overlay.focus();
  }

  function close() {
    if (!overlay) return;
    stopAllAudio();
    destroyWriter();
    kanaQuizChar = null;
    listen = null;
    swipe = null;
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
    destroyWriter();
    kanaQuizChar = null;
    listen = null;
    session = null;
    swipe = null;
    renderHome();
  }

  /* 安卓返回手势入口：与 Esc 同层级——学习 / 随身听 / 完成页先回书目首页，
   * 首页才关闭模块。返回 false 表示模块已关闭，壳继续退外层。 */
  function back() {
    if (!overlay) return false;
    if (view === 'kanaQuiz') { renderKana(); return true; }
    if (view === 'kana') { goHome(); return true; }
    if (view === 'study' || view === 'listen' || view === 'done') { goHome(); return true; }
    close();
    return true;
  }

  function onKey(ev) {
    if (ev.key === 'Escape') {
      ev.stopPropagation();
      if (view === 'kanaQuiz') renderKana();
      else if (view === 'kana' || view === 'study' || view === 'listen' || view === 'done') goHome();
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
      if (ev.key === ' ' || ev.key === 'Enter') {
        // 书写 pane 激活且描红进行中：空格/回车不跳卡，防误触。
        if (writer && writer.quizzing && swipe && writerInPane(swipe.idx)) return;
        ev.preventDefault(); detailContinue();
      }
      else if (ev.key === 'ArrowLeft' && swipe && swipe.idx > 0) { ev.preventDefault(); setPane(swipe.idx - 1, true); }
      else if (ev.key === 'ArrowRight' && swipe && swipe.idx < swipe.count - 1) { ev.preventDefault(); setPane(swipe.idx + 1, true); }
    } else if (session.phase === 'quiz') {
      var n = Number(ev.key);
      if (n >= 1 && n <= 4) { ev.preventDefault(); pickOption(n - 1); }
    } else if (session.phase === 'recall') {
      if (!session.recall || !session.recall.revealed) {
        if (ev.key === ' ' || ev.key === 'Enter') { ev.preventDefault(); revealRecall(); }
      } else {
        var g = Number(ev.key);
        if (session.kind === 'review') {
          if (g === 1) { ev.preventDefault(); pickGrade('know'); }
          else if (g === 2) { ev.preventDefault(); pickGrade('fuzzy'); }
          else if (g === 3) { ev.preventDefault(); pickGrade('unknown'); }
        } else {
          if (g === 1) { ev.preventDefault(); pickGrade('know'); }
          else if (g === 2) { ev.preventDefault(); pickGrade('unknown'); }
        }
      }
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
        '    <span class="lang-book-btns">' +
        '      <button type="button" class="btn lang-listen-btn" data-listen-open title="随身听：循环播放单词">♪ 随身听</button>' +
        '      <button type="button" class="btn lang-start" data-start>开始学习</button>' +
        '    </span>' +
        '  </div>' +
        '</section>';
    });
    html +=
      '<section class="lang-book lang-kana-card">' +
      '  <div class="lang-book-head">' +
      '    <div><h3>五十音书写</h3><p>假名描红 · KanjiVG 日本笔顺</p></div>' +
      '    <span class="lang-book-count">' + kanaDoneCount(prefs.kanaType) + ' / ' + kanaAll(prefs.kanaType).length + '</span>' +
      '  </div>' +
      '  <div class="lang-book-meta">平 / 片假名五十音 + 浊音・小假名・拗音，逐字描红练习</div>' +
      '  <div class="lang-book-actions"><span class="lang-book-btns">' +
      '    <button type="button" class="btn lang-start" data-kana-open>开始练习</button>' +
      '  </span></div>' +
      '</section>';
    html += '</div>' +
      '<p class="lang-credit">学习方式：先测试后看卡 · 看词选义 + 看词想义（3 秒倒计时）· 答错清零重现 · 连续答对 ' + NEED_STREAK + ' 次学会 · 组内重现间隔逐次拉长 · 每组学完拼写自测与逐词成绩 · 复习间隔超 ' + MASTER_IV + ' 天视为已掌握 · 随身听三模式。' +
      '雅思词卡含柯林斯双解、影视/广播原声例句、词根词缀与助记。' +
      '词库：ECDICT（MIT）· OpenJLPT（CC BY-SA 4.0，含 JMdict / KANJIDIC2 / Tatoeba）· 柯林斯释义引自有道词典 · 词根拆解 cigen（MIT）· 书写笔顺 KanjiVG（CC BY-SA 3.0）+ hanzi-writer（MIT）。' +
      'N2 中文释义与例句译文为机器翻译，仅供学习参考。记忆算法：SM-2 间隔重复。</p>';
    body().dataset.view = 'home';
    body().innerHTML = html;


    body().querySelectorAll('.lang-book[data-book]').forEach(function (el) {
      var book = bookById(el.dataset.book);
      el.querySelector('[data-start]').addEventListener('click', function () { startBook(book); });
      el.querySelector('[data-listen-open]').addEventListener('click', function () { openListen(book); });
      refreshBookRow(book, el);
    });
    var kanaOpen = body().querySelector('[data-kana-open]');
    if (kanaOpen) kanaOpen.addEventListener('click', renderKana);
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
      var mastered = 0;
      items.forEach(function (item) {
        var rec = cards[itemId(book, item)];
        if (rec) { learned += 1; if (rec.iv > MASTER_IV) mastered += 1; }
      });
      var due = dueCards(book, items, cards).length;
      var remain = items.length - learned;
      el.querySelector('[data-book-count]').textContent = learned + ' / ' + items.length;
      el.querySelector('[data-book-meta]').innerHTML =
        '待复习 <b class="' + (due ? 'lang-due-hot' : '') + '">' + due + '</b> · 未学 ' + remain +
        (mastered ? ' · 已掌握 ' + mastered : '');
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
    var ov = overlay; // 记录本次点击的面板身份：关掉重开后旧加载回调一律丢弃。
    var btn = overlay.querySelector('[data-book="' + book.id + '"] [data-start]');
    if (btn) { btn.disabled = true; btn.textContent = '加载词书…'; }
    Promise.all([
      loadBook(book),
      book.id === 'ielts' ? loadEnrich().catch(function () { return null; }) : Promise.resolve(null)
    ]).then(function (loaded) {
      var data = loaded[0];
      if (overlay !== ov) return; // 面板已关闭或更换：旧结果不得在新面板启动旧会话。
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
      session = {
        book: book,
        items: items,
        gen: (session ? session.gen + 1 : 1),
        phase: 'quiz',
        kind: 'review',
        reviewGroups: chunk(due, prefs.groupSize),
        reviewIndex: 0,
        groups: chunk(fresh, prefs.groupSize),
        groupIndex: 0,
        group: null,
        newTotal: fresh.length,
        reviewTotal: due.length,
        done: 0,
        newDone: 0,
        revDone: 0,
        again: 0,
        spellDone: 0,
        spellMiss: 0,
        total: due.length + fresh.length,
        quiz: null,
        recall: null,
        detail: null,
        spell: null
      };
      view = 'study';
      if (session.reviewGroups.length) startReviewGroup(0);
      else if (session.groups.length) startLearnGroup(0);
      else renderDone();
    }).catch(function (err) {
      if (overlay !== ov) return; // 面板已关闭或更换：不 renderHome 杀掉新面板。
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
    else if (session.kind === 'review') label = '复习 第 ' + (session.reviewIndex + 1) + ' / ' + session.reviewGroups.length + ' 组';
    else label = '新词 第 ' + (session.groupIndex + 1) + ' / ' + session.groups.length + ' 组';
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

  // 组内重排：答对后隔 gap 个词再出现（间隔随连击拉长），答错很快重现。
  function requeue(entry, gap) {
    var queue = session.group.queue;
    var at = Math.min(gap, queue.length);
    queue.splice(at, 0, entry.queueIdx);
  }

  /* ---------------- 看词选义（学习 + 复习共用） ---------------- */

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

  function wordFrontHtml(book, item) {
    var word = wordOf(book, item);
    return '<div class="lang-card-front">' +
      '  <div class="lang-word' + (book.lang === 'ja' ? ' lang-ja' : '') + (book.id === 'n2k' ? ' lang-kanji' : '') + (book.id === 'n2g' ? ' lang-pattern' : '') + '">' + esc(word) + '</div>' +
      '  <div class="lang-quiz-speak">' + speakerBtn(word, book.lang, prefs.accent) + '</div>' +
      '</div>';
  }

  function showQuiz(entry) {
    pauseCardVideos();
    clearRecallTimer();
    swipe = null; // 换卡清掉旧拖动状态，防残留 swipe 作用到新卡。
    var book = session.book;
    var item = entry.item;
    session.phase = 'quiz';
    session.quiz = { entry: entry, options: quizOptions(book, item), locked: false };
    var hint = session.kind === 'learn'
      ? '选出正确的释义（连续答对 ' + NEED_STREAK + ' 次学会 · 当前 ' + entry.streak + '）'
      : '选出正确的释义';
    var html =
      '<div class="lang-session">' + sessionTop() + progressHtml() +
      '  <div class="lang-card lang-quiz" data-lang-card>' +
      '    <p class="lang-front-hint">' + hint + '</p>' +
      wordFrontHtml(book, item) +
      '    <div class="lang-options" role="group" aria-label="释义选项">';
    session.quiz.options.forEach(function (opt, i) {
      html += '<button type="button" class="lang-option" data-opt="' + i + '"><i>' + (i + 1) + '</i><span>' + esc(opt.text) + '</span></button>';
    });
    html += '    </div>' +
      (session.kind === 'review' ? '    <button type="button" class="lang-unknown" data-unknown>不认识</button>' : '') +
      '  </div>' +
      '</div>';
    body().dataset.view = 'quiz';
    body().innerHTML = html;
    wireBack();
    wireAudio(body());
    body().querySelectorAll('[data-opt]').forEach(function (btn) {
      btn.addEventListener('click', function () { pickOption(Number(btn.dataset.opt)); });
    });
    var unknown = body().querySelector('[data-unknown]');
    if (unknown) unknown.addEventListener('click', function () { pickOption(-1); });
    enterAnim();
    if (prefs.auto) speak(wordOf(book, item), book.lang, prefs.accent);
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
    var gen = s.gen;
    setTimeout(function () {
      // 会话已切换 / 返回 / 关闭：丢弃过期回调，避免污染新会话。
      if (session !== s || session.gen !== gen || session.phase !== 'quiz') return;
      if (session.kind === 'review') resolveReview(quiz.entry, correct ? 'know' : 'unknown');
      else resolveLearn(quiz.entry, correct);
    }, correct ? 420 : 900);
  }

  /* ---------------- 看词想义（3 秒倒计时 → 认识 / 模糊 / 不认识） ---------------- */

  var recallTimer = null;   // 独立句柄：会话置空后仍能停掉残留倒计时

  function clearRecallTimer() {
    if (recallTimer) { clearInterval(recallTimer); recallTimer = null; }
    if (session && session.recall) session.recall.timer = null;
  }

  function showRecall(entry) {
    pauseCardVideos();
    clearRecallTimer();
    swipe = null; // 换卡清掉旧拖动状态，防残留 swipe 作用到新卡。
    var book = session.book;
    var item = entry.item;
    session.phase = 'recall';
    session.recall = { entry: entry, revealed: false, left: 3, timer: null, locked: false };
    var html =
      '<div class="lang-session">' + sessionTop() + progressHtml() +
      '  <div class="lang-card lang-quiz" data-lang-card>' +
      '    <p class="lang-front-hint">先想词义，<b data-recall-left>3</b> 秒后显示释义</p>' +
      wordFrontHtml(book, item) +
      '    <button type="button" class="lang-recall-skip" data-recall-skip>想好了？点按立即显示<span class="lang-key-hint">空格</span></button>' +
      '    <div class="lang-recall-answer" data-recall-answer hidden></div>' +
      '  </div>' +
      '</div>';
    body().dataset.view = 'quiz';
    body().innerHTML = html;
    wireBack();
    wireAudio(body());
    body().querySelector('[data-recall-skip]').addEventListener('click', revealRecall);
    var s = session;
    var gen = s.gen;
    recallTimer = setInterval(function () {
      if (session !== s || session.gen !== gen || session.phase !== 'recall' || !session.recall) { clearRecallTimer(); return; }
      session.recall.left -= 1;
      if (session.recall.left <= 0) { revealRecall(); return; }
      var el = body().querySelector('[data-recall-left]');
      if (el) el.textContent = session.recall.left;
    }, 1000);
    session.recall.timer = recallTimer;
    enterAnim();
    if (prefs.auto) speak(wordOf(book, item), book.lang, prefs.accent);
  }

  function revealRecall() {
    if (!session || session.phase !== 'recall' || !session.recall || session.recall.revealed) return;
    clearRecallTimer();
    session.recall.revealed = true;
    var book = session.book;
    var entry = session.recall.entry;
    var skip = body().querySelector('[data-recall-skip]');
    if (skip) skip.remove();
    var hintEl = body().querySelector('.lang-front-hint');
    if (hintEl) hintEl.textContent = session.kind === 'learn'
      ? '想对了吗？（连续答对 ' + NEED_STREAK + ' 次学会 · 当前 ' + entry.streak + '）'
      : '想对了吗？如实选择';
    var box = body().querySelector('[data-recall-answer]');
    var grades = session.kind === 'review'
      ? [{ id: 'know', label: '认识', key: '1' }, { id: 'fuzzy', label: '模糊', key: '2' }, { id: 'unknown', label: '不认识', key: '3' }]
      : [{ id: 'know', label: '认识', key: '1' }, { id: 'unknown', label: '不认识', key: '2' }];
    var html = '<p class="lang-zh-meaning">' + esc(meaningOf(book, entry.item)) + '</p>' +
      '<div class="lang-grade" role="group" aria-label="掌握程度">';
    grades.forEach(function (g) {
      html += '<button type="button" class="lang-grade-btn is-' + g.id + '" data-grade="' + g.id + '">' + g.label + '<span class="lang-key-hint">' + g.key + '</span></button>';
    });
    html += '</div>';
    box.innerHTML = html;
    box.hidden = false;
    box.querySelectorAll('[data-grade]').forEach(function (btn) {
      btn.addEventListener('click', function () { pickGrade(btn.dataset.grade); });
    });
  }

  function pickGrade(grade) {
    if (!session || session.phase !== 'recall' || !session.recall || !session.recall.revealed || session.recall.locked) return;
    session.recall.locked = true;
    var entry = session.recall.entry;
    if (session.kind === 'review') resolveReview(entry, grade);
    else resolveLearn(entry, grade === 'know');
  }

  /* ---------------- 复习 ---------------- */

  function startReviewGroup(index) {
    session.kind = 'review';
    session.reviewIndex = index;
    var list = session.reviewGroups[index];
    session.group = {
      entries: list.map(function (d, i) {
        return { item: d.item, rec: d.rec, queueIdx: i, streak: 0, tests: 0, errors: 0, failed: false, fuzzy: false, done: false, result: null };
      }),
      queue: list.map(function (_, i) { return i; })
    };
    nextReview();
  }

  function nextReview() {
    if (!session.group.queue.length) {
      if (session.book.id === 'ielts' && prefs.spell) startSpell();
      else showGroupDone();
      return;
    }
    var entry = session.group.entries[session.group.queue.shift()];
    // 题型随机混用：看词选义 / 看词想义。
    if (Math.random() < 0.5) showRecall(entry);
    else showQuiz(entry);
  }

  function resolveReview(entry, grade) {
    var book = session.book;
    if (grade === 'know') {
      var prog = getData();
      // 导入 / 云回灌可能整体替换 state.lang：书目槽缺失时补建，防写卡抛 TypeError。
      if (!prog.cards[book.id]) prog.cards[book.id] = {};
      var cards = prog.cards[book.id];
      // 一次答对 q=4 间隔拉长；模糊过 q=3 小幅拉长；答错过 → 重置后 q=3，明天重现。
      var next = entry.failed ? sm2(sm2(entry.rec, 1), 3) : entry.fuzzy ? sm2(entry.rec, 3) : sm2(entry.rec, 4);
      cards[itemId(book, entry.item)] = next;
      entry.done = true;
      entry.result = {
        label: entry.failed ? '曾答错' : entry.fuzzy ? '模糊' : '熟悉',
        due: next.iv > MASTER_IV ? '已掌握' : next.due
      };
      bumpDay(book, 'r');
      session.revDone += 1;
      session.done += 1;
      if (onChange) onChange();
      nextReview();
    } else {
      if (grade === 'fuzzy') entry.fuzzy = true;
      else { entry.failed = true; entry.errors += 1; }
      session.again += 1;
      showDetail(grade === 'fuzzy' ? 'reviewFuzzy' : 'reviewWrong', entry);
    }
  }

  /* ---------------- 新词：先测试后看卡，组内轮转 ---------------- */

  function startLearnGroup(index) {
    session.kind = 'learn';
    session.groupIndex = index;
    var items = session.groups[index];
    session.group = {
      entries: items.map(function (item, i) {
        return { item: item, queueIdx: i, streak: 0, tests: 0, errors: 0, done: false };
      }),
      queue: items.map(function (_, i) { return i; })
    };
    nextLearn();
  }

  function nextLearn() {
    var group = session.group;
    if (!group.queue.length) {
      // 全组学会 → 雅思进拼写自测，其余直接组成绩。
      if (session.book.id === 'ielts' && prefs.spell) startSpell();
      else showGroupDone();
      return;
    }
    var entry = group.entries[group.queue.shift()];
    // 首题固定看词选义；之后随机混入看词想义。
    if (entry.tests === 0 || Math.random() < 0.5) showQuiz(entry);
    else showRecall(entry);
  }

  function resolveLearn(entry, correct) {
    var book = session.book;
    entry.tests += 1;
    if (correct) {
      entry.streak += 1;
      if (entry.streak >= NEED_STREAK) {
        entry.done = true;
        var prog = getData();
        // 同 resolveReview：state.lang 被替换后书目槽缺失时补建，防丢进度。
        if (!prog.cards[book.id]) prog.cards[book.id] = {};
        var cards = prog.cards[book.id];
        cards[itemId(book, entry.item)] = { ef: 2.5, reps: 1, iv: 1, due: root.LangRecord.dayKey(Date.now() + 86400000) };
        bumpDay(book, 'n');
        session.newDone += 1;
        session.done += 1;
        if (onChange) onChange();
      } else {
        // 重现间隔随连击拉长：答对第 1/2/3 次后分别隔 2/4/6 个词再出现。
        requeue(entry, entry.streak * 2);
      }
      showDetail('learnRight', entry);
    } else {
      entry.streak = 0;
      entry.errors += 1;
      session.again += 1;
      requeue(entry, 1);
      showDetail('learnWrong', entry);
    }
  }

  /* ---------------- 单词详情卡（每次作答后 / 答错回看） ---------------- */

  // 详情卡：词头固定，内容按分类拆成卡片，左右滑动 / 点 tab / ←→ 键切换。
  // 雅思：释义 · 柯林斯 · 原声 · 词根 · 助记 · 同根词源（有数据才出 tab）；
  // N2 词汇 / 语法：释义 · 例句（· 备注）；N2 汉字单卡不出 tab。
  var swipe = null; // { idx, count, track, viewport, startX, startY, dx, dragging, decided }

  function showDetail(mode, entry) {
    pauseCardVideos();
    destroyWriter();
    clearRecallTimer();
    session.phase = 'detail';
    session.detail = { mode: mode, entry: entry };
    var book = session.book;
    var item = entry.item;
    var hint, warn;
    if (mode === 'learnRight') {
      hint = entry.done ? '✓ 学会这个词 · 明天开始复习' : '✓ 答对了 · 连对 ' + entry.streak + ' / ' + NEED_STREAK + '，稍后还会再测';
      warn = false;
    } else if (mode === 'learnWrong') {
      hint = '✗ 答错了 · 连对清零，这个词很快会再出现';
      warn = true;
    } else if (mode === 'reviewFuzzy') {
      hint = '有点模糊 · 再看一遍，稍后重新测试';
      warn = true;
    } else {
      hint = '没记住 · 再看一遍，稍后重新测试';
      warn = true;
    }
    var secs = detailSections(book, item);
    var html =
      '<div class="lang-session lang-detail">' + sessionTop() + progressHtml() +
      '  <p class="lang-detail-hint' + (warn ? ' is-warn' : '') + '">' + hint + '</p>' +
      '  <div class="lang-card lang-detail-card" data-lang-card>' +
      '    <div class="lang-detail-head">' + detailHeadHtml(book, item) + '</div>';
    if (secs.length > 1) {
      html += '    <div class="lang-tabs" role="tablist" aria-label="词卡内容分类">';
      secs.forEach(function (sec, i) {
        html += '<button type="button" class="lang-tab' + (i === 0 ? ' is-on' : '') + '" role="tab" aria-selected="' + (i === 0) +
          '" data-tab="' + i + '">' + esc(sec.label) + '</button>';
      });
      html += '    </div>';
    }
    html += '    <div class="lang-swipe" data-swipe>' +
      '      <div class="lang-swipe-track" data-swipe-track>';
    secs.forEach(function (sec, i) {
      html += '<section class="lang-pane" role="tabpanel" data-pane="' + i + '"' + (i === 0 ? '' : ' aria-hidden="true"') + '>' +
        '<div class="lang-pane-inner">' + sec.html + '</div></section>';
    });
    html += '      </div>' +
      '    </div>' +
      '  </div>' +
      '  <button type="button" class="btn lang-reveal" data-detail-go>下一个<span class="lang-key-hint">空格</span></button>' +
      '</div>';
    body().dataset.view = 'detail';
    body().innerHTML = html;
    wireBack();
    wireAudio(body());
    body().querySelector('[data-detail-go]').addEventListener('click', detailContinue);
    initSwipe(secs.length);
    enterAnim();
    if (prefs.auto) speak(wordOf(book, item), book.lang, prefs.accent);
  }

  // 词头：大字 + 音标 / 读音 + 发音按钮（雅思给美英双音）。
  function detailHeadHtml(book, item) {
    var word = wordOf(book, item);
    var sub = '';
    var speakers = '';
    if (book.id === 'ielts') {
      sub = item.p ? '<span class="lang-phonetic">/' + esc(item.p) + '/</span>' : '';
      speakers = speakerBtn(word, 'en', 'us', '美') + speakerBtn(word, 'en', 'uk', '英');
    } else if (book.id === 'n2v') {
      sub = '<span class="lang-reading">' + esc(item.r) + '</span>';
      speakers = speakerBtn(word, 'ja');
    } else if (book.id === 'n2k') {
      sub = '<span class="lang-reading">' + item.strokes + ' 画</span>';
      speakers = speakerBtn(word, 'ja');
    } else {
      sub = '<span class="lang-reading">' + esc(item.reading) + '</span>';
      speakers = speakerBtn(word, 'ja');
    }
    return '<div class="lang-word' + (book.lang === 'ja' ? ' lang-ja' : '') + (book.id === 'n2k' ? ' lang-kanji' : '') +
      (book.id === 'n2g' ? ' lang-pattern' : '') + '">' + esc(word) + '</div>' +
      '<div class="lang-detail-sub">' + sub + speakers + '</div>';
  }

  function initSwipe(count) {
    var viewport = body().querySelector('[data-swipe]');
    var track = body().querySelector('[data-swipe-track]');
    swipe = { idx: 0, count: count, track: track, viewport: viewport, startX: 0, startY: 0, dx: 0, dragging: false, decided: false };
    var sw = swipe; // 监听器持有所属对象：换卡替换全局 swipe 后旧监听立即失效。
    body().querySelectorAll('[data-tab]').forEach(function (btn) {
      btn.addEventListener('click', function () { setPane(Number(btn.dataset.tab), true); });
    });
    if (count <= 1) return;
    // 水平拖动跟手，松手过阈值翻页；touch-action: pan-y 把纵向滚动留给浏览器。
    viewport.addEventListener('pointerdown', function (ev) {
      if (swipe !== sw || ev.button > 0 || sw.dragging) return; // 第二指不重置进行中的拖动。
      sw.startX = ev.clientX;
      sw.startY = ev.clientY;
      sw.dx = 0;
      sw.dragging = true;
      sw.decided = false;
    });
    viewport.addEventListener('pointermove', function (ev) {
      if (swipe !== sw || !sw.dragging) return;
      var dx = ev.clientX - sw.startX;
      var dy = ev.clientY - sw.startY;
      if (!sw.decided) {
        if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
        if (Math.abs(dy) > Math.abs(dx)) { sw.dragging = false; return; }
        sw.decided = true;
        try { viewport.setPointerCapture(ev.pointerId); } catch (err) { /* ignore */ }
        sw.track.style.transition = 'none';
      }
      sw.dx = dx;
      // 边界阻尼：第一页往右 / 最后一页往左拖时阻力减半。
      var atEdge = (sw.idx === 0 && dx > 0) || (sw.idx === sw.count - 1 && dx < 0);
      var shift = atEdge ? dx / 2 : dx;
      sw.track.style.transform = 'translateX(calc(' + (-sw.idx * 100) + '% + ' + shift + 'px))';
    });
    function release(ev) {
      if (swipe !== sw || !sw.dragging) return;
      sw.dragging = false;
      if (!sw.decided) return;
      var width = viewport.clientWidth || 300;
      var target = sw.idx;
      if (sw.dx < -Math.max(40, width * 0.18)) target += 1;
      else if (sw.dx > Math.max(40, width * 0.18)) target -= 1;
      setPane(target, true);
    }
    viewport.addEventListener('pointerup', release);
    viewport.addEventListener('pointercancel', function () {
      if (swipe !== sw) return;
      sw.dragging = false;
      if (sw.decided) setPane(sw.idx, true);
    });
  }

  function setPane(idx, animate) {
    if (!swipe) return;
    idx = Math.max(0, Math.min(swipe.count - 1, idx));
    var changed = idx !== swipe.idx;
    swipe.idx = idx;
    swipe.dx = 0;
    swipe.track.style.transition = animate ? 'transform 0.25s ease' : 'none';
    swipe.track.style.transform = 'translateX(' + (-idx * 100) + '%)';
    body().querySelectorAll('[data-tab]').forEach(function (btn, i) {
      btn.classList.toggle('is-on', i === idx);
      btn.setAttribute('aria-selected', String(i === idx));
      if (i === idx && changed) btn.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    });
    body().querySelectorAll('[data-pane]').forEach(function (pane, i) {
      if (i === idx) { pane.removeAttribute('aria-hidden'); return; }
      pane.setAttribute('aria-hidden', 'true');
      // 离开的卡片停掉视频，声音不跟着翻页残留。
      pane.querySelectorAll('video').forEach(function (v) { try { v.pause(); } catch (err) { /* ignore */ } });
    });
    // 切到「书写」pane 按需初始化；离开即停掉描红，防动画残留。
    var activePane = body().querySelectorAll('[data-pane]')[idx];
    var writerBox = activePane && activePane.querySelector('[data-writer]');
    if (writerBox) initDetailWriter(writerBox);
    else destroyWriter();
  }

  function detailContinue() {
    if (!session || session.phase !== 'detail' || !session.detail) return;
    var d = session.detail;
    session.detail = null;
    swipe = null; // 换卡清掉旧拖动状态，防残留 swipe 作用到新卡。
    destroyWriter();
    if (session.kind === 'review') {
      // 模糊 / 答错的复习词隔 2 个词重现，直到答对。
      requeue(d.entry, 2);
      nextReview();
    } else {
      nextLearn();
    }
  }

  /* ---------------- 拼写自测（雅思，每组学完 / 复习完） ---------------- */

  function startSpell() {
    session.spell = {
      entries: session.group.entries.slice(),
      index: 0,
      hintShown: false
    };
    renderSpell();
  }

  function renderSpell() {
    pauseCardVideos();
    clearRecallTimer();
    session.phase = 'spell';
    var sp = session.spell;
    var item = sp.entries[sp.index].item;
    sp.hintShown = false;
    var html =
      '<div class="lang-session">' + sessionTop() + progressHtml() +
      '  <div class="lang-card lang-spell" data-lang-card>' +
      '    <p class="lang-detail-hint">拼写自测 · 第 ' + (sp.index + 1) + ' / ' + sp.entries.length + ' 词（本组' + (session.kind === 'review' ? '刚复习' : '刚学') + '）</p>' +
      '    <div class="lang-spell-meaning">' + esc(meaningOf(session.book, item)) + '</div>' +
      '    <div class="lang-quiz-speak">' + speakerBtn(item.w, 'en', prefs.accent) + '</div>' +
      '    <p class="lang-spell-hint" data-spell-hint aria-live="polite">' + spellMask(item.w) + '</p>' +
      '    <form class="lang-spell-form" data-spell-form>' +
      '      <input type="text" class="lang-spell-input" data-spell-input autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" aria-label="拼写单词" placeholder="听发音，一次性拼出单词">' +
      '      <button type="submit" class="btn lang-start">提交</button>' +
      '    </form>' +
      '    <div class="lang-spell-tools">' +
      '      <button type="button" class="lang-unknown" data-spell-tip>提示（音标）</button>' +
      '      <button type="button" class="lang-unknown" data-spell-skip>不会，看答案</button>' +
      '    </div>' +
      '  </div>' +
      '</div>';
    body().dataset.view = 'spell';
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
      if (sp2.hintShown) return;
      sp2.hintShown = true;
      var it = sp2.entries[sp2.index].item;
      body().querySelector('[data-spell-hint]').textContent = it.p ? '/' + it.p + '/' : spellMask(it.w);
      input.focus();
    });
    body().querySelector('[data-spell-skip]').addEventListener('click', function () { spellResult(false, true); });
    enterAnim();
    if (prefs.auto) speak(item.w, 'en', prefs.accent);
    input.focus();
  }

  // 字母数提示：连字符 / 空格 / 撇号原样显示，其余下划线。
  function spellMask(word) {
    var out = '';
    for (var i = 0; i < word.length; i += 1) {
      var ch = word.charAt(i);
      out += (ch === '-' || ch === ' ' || ch === '\'') ? ch : '_';
      if (i < word.length - 1) out += ' ';
    }
    return out;
  }

  function checkSpell(value) {
    if (!session || session.phase !== 'spell') return;
    var item = session.spell.entries[session.spell.index].item;
    var ok = String(value).trim().toLowerCase() === item.w.toLowerCase();
    spellResult(ok, false);
  }

  function spellResult(ok, skipped) {
    session.phase = 'spellResult';
    var sp = session.spell;
    var entry = sp.entries[sp.index];
    var item = entry.item;
    if (ok) session.spellDone += 1;
    else { session.spellMiss += 1; entry.errors += 1; }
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
      (sp.index + 1 < sp.entries.length ? '下一个' : '本组成绩') + '<span class="lang-key-hint">空格</span></button>';
    card.appendChild(box);
    body().querySelector('[data-spell-next]').addEventListener('click', spellNext);
    if (!ok) speak(item.w, 'en', prefs.accent);
  }

  function spellNext() {
    if (!session || session.phase !== 'spellResult') return;
    session.spell.index += 1;
    if (session.spell.index < session.spell.entries.length) renderSpell();
    else showGroupDone();
  }

  function advanceButton() {
    var btn = body().querySelector('[data-spell-next]') || body().querySelector('[data-group-next]');
    if (btn) btn.click();
  }

  /* ---------------- 组成绩 / 全部完成 ---------------- */

  function showGroupDone() {
    pauseCardVideos();
    clearRecallTimer();
    session.phase = 'groupDone';
    var book = session.book;
    var isReview = session.kind === 'review';
    var entries = session.group.entries;
    var moreAfter = isReview
      ? session.reviewIndex + 1 < session.reviewGroups.length || session.groups.length > 0
      : session.groupIndex + 1 < session.groups.length;
    var title = (isReview ? '复习' : '学习') + ' 第 ' + (isReview ? session.reviewIndex + 1 : session.groupIndex + 1) + ' 组完成';
    var spellLine = session.book.id === 'ielts' && prefs.spell
      ? '<p class="lang-done-stats">拼写自测：对 <b>' + session.spellDone + '</b> · 错 <b>' + session.spellMiss + '</b></p>' : '';
    var rows = '';
    entries.forEach(function (entry) {
      var word = wordOf(book, entry.item);
      var right;
      if (isReview) {
        var r = entry.result || { label: '—', due: '—' };
        right = '<span class="lang-group-grade is-' + (r.label === '熟悉' ? 'ok' : r.label === '模糊' ? 'mid' : 'bad') + '">' + r.label + '</span>' +
          '<span class="lang-group-due">' + (r.due === '已掌握' ? '已掌握' : '下次 ' + r.due) + '</span>';
      } else {
        right = entry.errors
          ? '<span class="lang-group-grade is-bad">错 ' + entry.errors + ' 次</span>'
          : '<span class="lang-group-grade is-ok">✓ 全对</span>';
      }
      rows += '<li><b>' + esc(word) + '</b><span class="lang-group-meaning">' + esc(meaningOf(book, entry.item)) + '</span>' + right + '</li>';
    });
    body().dataset.view = 'done';
    body().innerHTML =
      '<div class="lang-session">' + sessionTop() + progressHtml() +
      '  <div class="lang-done lang-group-done">' +
      '    <div class="lang-done-mark">✓</div>' +
      '    <h3>' + title + '</h3>' +
      '    <p class="lang-done-stats">本组 ' + entries.length + ' 词' + (isReview ? '全部复习完成' : '全部学会') + '</p>' + spellLine +
      '    <ul class="lang-group-list">' + rows + '</ul>' +
      '    <div class="lang-done-actions">' +
      '      <button type="button" class="btn lang-start" data-group-next>' + (moreAfter ? '继续下一组' : '查看今日总结') + '<span class="lang-key-hint">空格</span></button>' +
      '    </div>' +
      '  </div>' +
      '</div>';
    wireBack();
    body().querySelector('[data-group-next]').addEventListener('click', function () {
      // 拼写计数按组清零，避免累计到下一组。
      session.spellDone = 0;
      session.spellMiss = 0;
      if (isReview) {
        if (session.reviewIndex + 1 < session.reviewGroups.length) startReviewGroup(session.reviewIndex + 1);
        else if (session.groups.length) startLearnGroup(0);
        else renderDone();
      } else {
        if (session.groupIndex + 1 < session.groups.length) startLearnGroup(session.groupIndex + 1);
        else renderDone();
      }
    });
    enterAnim();
  }

  function renderDone() {
    pauseCardVideos();
    clearRecallTimer();
    view = 'done';
    var s = session;
    var streak = streakDays(getData().days || {});
    body().dataset.view = 'done';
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
      var a = new Audio(url);
      audioEl = a;
      var fell = false;
      // 同 speak：两条失败通道只回退一次；旧音频迟到回调不得打断新音频。
      function fallback() {
        if (fell || audioEl !== a) return;
        fell = true;
        if (fallbackText) speak(fallbackText, 'en');
      }
      a.play().catch(fallback);
      a.onerror = fallback;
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

  /* ---------------- 词卡内容：按分类拆卡 ---------------- */

  function exListHtml(book, exs) {
    var html = '<ul class="lang-exs">';
    exs.forEach(function (ex) { html += exampleHtml(book, ex); });
    return html + '</ul>';
  }

  // 返回 [{label, html}]：每类一张卡，左右滑动切换；无数据的类不出卡。
  function detailSections(book, item) {
    var secs = [];
    if (book.id === 'ielts') {
      var meaning = '<ul class="lang-meanings">';
      (item.t || []).forEach(function (line) { meaning += '<li>' + esc(line) + '</li>'; });
      meaning += '</ul>';
      if (item.forms) meaning += '<p class="lang-forms">' + esc(item.forms) + '</p>';
      if (item.ex && item.ex.length) meaning += exListHtml(book, item.ex);
      secs.push({ label: '释义', html: meaning });
      var row = root.LangEnrich && root.LangEnrich.words && root.LangEnrich.words[item.w];
      if (row) {
        if (row.col) {
          var col = '';
          if (row.col.star) col += '<p class="lang-col-meta"><span class="lang-col-star" title="柯林斯词频 ' + row.col.star + ' 星">' + new Array(row.col.star + 1).join('★') + '</span>' +
            (row.col.exam ? '<i class="lang-col-exam">' + esc(row.col.exam) + '</i>' : '') + '</p>';
          row.col.senses.forEach(function (s) {
            col += '<div class="lang-col-sense">' +
              (s.pos ? '<span class="lang-col-pos">' + esc(s.pos) + '</span>' : '') +
              (s.zh ? '<b>' + esc(s.zh) + '</b>' : '') +
              (s.en ? '<p class="lang-col-en">' + esc(s.en) + '</p>' : '') +
              (s.ex ? exListHtml({ lang: 'en' }, [s.ex]) : '') +
              '</div>';
          });
          col += '<p class="lang-clip-credit">柯林斯释义引自有道词典（柯林斯高阶英汉双解词典）</p>';
          secs.push({ label: '柯林斯', html: col });
        }
        if ((row.med && row.med.length) || (row.vid && row.vid.length)) {
          var med = '<ul class="lang-exs">';
          (row.med || []).forEach(function (m) {
            med += '<li class="lang-ex">' +
              '<p class="lang-ex-line"><span class="lang-ex-text">' + esc(m.en) + '</span>' +
              '<button type="button" class="lang-speak" data-clip="' + esc(m.au) + '" data-clip-text="' + esc(m.en) + '" aria-label="播放原声音频">' +
              '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9v6h4l5 4V5L8 9H4Z"/>' +
              '<path d="M16.5 8.5a5 5 0 0 1 0 7M18.8 6a8.4 8.4 0 0 1 0 12"/></svg><i>原声</i></button></p>' +
              (m.zh ? '<p class="lang-ex-zh">' + esc(m.zh) + '</p>' : '') +
              (m.src ? '<p class="lang-clip-src">来源：' + esc(m.src) + '</p>' : '') +
              '</li>';
          });
          (row.vid || []).forEach(function (v) {
            med += '<li class="lang-ex lang-ex-video">' +
              '<video controls preload="none" playsinline' + (v.poster ? ' poster="' + esc(v.poster) + '"' : '') +
              ' src="' + esc(v.url) + '"></video>' +
              '<p class="lang-ex-text">' + esc(v.en) + '</p>' +
              (v.src ? '<p class="lang-clip-src">片段来源：' + esc(v.src) + '</p>' : '') +
              '</li>';
          });
          med += '</ul><p class="lang-clip-credit">原声来自 VOA 等公开音视频</p>';
          secs.push({ label: '原声', html: med });
        }
        if (row.rt || row.roots) {
          var rt = '';
          if (row.rt) {
            rt += '<p class="lang-roots">';
            row.rt.forEach(function (c, i) {
              if (i) rt += '<span class="lang-root-plus">+</span>';
              rt += '<span class="lang-root-chip"><b>' + esc(c.m) + '</b>' + (c.h ? '<i>' + esc(c.h) + '</i>' : '') + '</span>';
            });
            rt += '</p>';
            if (row.rtt) rt += '<p class="lang-root-meaning">组合助记：' + esc(row.rtt) + '</p>';
          }
          if (row.roots) {
            row.roots.forEach(function (r) {
              rt += '<p class="lang-root-meaning">含词根 <b>' + esc(r.r) + '</b>：' + esc(r.g) + '</p>';
            });
          }
          rt += '<p class="lang-clip-credit">词根拆解：开源 cigen（MIT）</p>';
          secs.push({ label: '词根', html: rt });
        }
        if (row.mn) {
          var mn = '';
          if (row.mn.seg && row.mn.seg.length) {
            mn += '<p class="lang-roots">';
            row.mn.seg.forEach(function (s, i) {
              if (i) mn += '<span class="lang-root-plus">→</span>';
              mn += '<span class="lang-root-chip"><b>' + esc(s.l) + '</b><i>' + esc(s.a) + '</i></span>';
            });
            mn += '</p>';
          }
          mn += '<p class="lang-mn-story">' + esc(row.mn.story) + '</p>';
          secs.push({ label: '助记', html: mn });
        }
        if ((row.rel && row.rel.length) || row.et) {
          var rel = '';
          if (row.rel && row.rel.length) {
            rel += '<h4 class="lang-pane-h">同根词（' + row.rel.length + '）</h4><ul class="lang-rel">';
            row.rel.forEach(function (r) {
              rel += '<li><b>' + esc(r.w) + '</b>' + (r.pos ? '<i>' + esc(r.pos) + '</i>' : '') + '<span>' + esc(r.t) + '</span></li>';
            });
            rel += '</ul>';
          }
          if (row.et) rel += '<h4 class="lang-pane-h">词源</h4><p class="lang-etym">' + esc(row.et) + '</p>';
          secs.push({ label: '同根·词源', html: rel });
        }
      }
    } else if (book.id === 'n2v') {
      var m = '<p class="lang-zh-meaning">' + esc(item.zh || (item.en || []).join('；')) + '</p>';
      if (item.en && item.en.length) m += '<p class="lang-en-meaning">' + esc(item.en.join('; ')) + '</p>';
      if (item.alt && item.alt.length) m += '<p class="lang-alt">另写法：' + esc(item.alt.join('、')) + '</p>';
      secs.push({ label: '释义', html: m });
      if (item.ex && item.ex.length) secs.push({ label: '例句', html: exListHtml(book, item.ex) });
    } else if (book.id === 'n2k') {
      var k = '';
      if (item.on && item.on.length) k += '<p class="lang-yomi"><b>音读</b>' + esc(item.on.join('・')) + '</p>';
      if (item.kun && item.kun.length) k += '<p class="lang-yomi"><b>训读</b>' + esc(item.kun.join('・')) + '</p>';
      k += '<p class="lang-zh-meaning">' + esc(item.zh || (item.en || []).join('；')) + '</p>';
      if (item.words && item.words.length) k += '<p class="lang-alt">例词：' + esc(item.words.join('、')) + '</p>';
      secs.push({ label: '释义', html: k });
      // 书写 tab：数据未加载时先出 tab（激活时懒加载）；已加载且缺字则不出，不用中文数据顶替。
      if (!root.LangStrokeKanji || root.LangStrokeKanji[item.ch]) {
        secs.push({ label: '书写', html: writerPaneHtml(item.ch) });
      }
    } else {
      var g = '<p class="lang-zh-meaning">' + esc(item.zh || item.en) + '</p>';
      if (item.formation) g += '<p class="lang-formation"><b>接续</b>' + esc(item.formation) + '</p>';
      secs.push({ label: '释义', html: g });
      if (item.ex && item.ex.length) secs.push({ label: '例句', html: exListHtml(book, item.ex) });
      if (item.notesZh || item.notes) secs.push({ label: '备注', html: '<p class="lang-notes">' + esc(item.notesZh || item.notes) + '</p>' });
    }
    return secs;
  }

  /* ---------------- 随身听 ---------------- */

  var activeAudio = null;
  var activeAudioFin = null;

  function stopListenAudio() {
    if (activeAudio) {
      try { activeAudio.pause(); } catch (err) { /* ignore */ }
      activeAudio = null;
    }
    // 打断 resolve null（区别于真失败 false）：暂停 / 切词后不得回退 TTS 出声。
    if (activeAudioFin) { var fin = activeAudioFin; activeAudioFin = null; fin(null); }
  }

  // 播一段音频：结束 resolve(true) / 失败 resolve(false) / 被打断 resolve(null)；随身听用。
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
    // 创建时捕获所属会话与代数：暂停 / 切词 / 关闭后旧段不得回退 TTS 叠音。
    var owner = listen;
    var gen = listen ? listen.gen : -1;
    return function (rate) {
      return playUrl(audioUrl(word, lang, prefs.accent), rate).then(function (ok) {
        // null = 被打断（暂停 / 切词），仅真失败 false 才回退系统语音。
        if (ok !== false) return;
        if (!listen || listen !== owner || gen !== listen.gen || !listen.playing) return;
        return ttsPlay(word, lang === 'ja' ? 'ja' : 'en', rate);
      });
    };
  }

  function openListen(book) {
    var ov = overlay; // 记录本次打开的面板身份：关掉重开后旧加载回调一律丢弃。
    var btn = overlay.querySelector('[data-book="' + book.id + '"] [data-listen-open]');
    if (btn) { btn.disabled = true; }
    loadBook(book).then(function (data) {
      if (overlay !== ov) return; // 面板已关闭或更换：旧回调不得在新面板启动旧随身听。
      if (btn) btn.disabled = false;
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
      if (overlay !== ov) return; // 面板已关闭或更换：不干扰新面板。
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
    body().dataset.view = 'listen';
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

  /* ---------------- 设置（渲染进全站设置页「语言学习」栏目） ---------------- */

  function renderSettingsPanel(container) {
    var data = getData();
    var html =
      '<section class="settings-section">' +
      '<h3>发音与学习</h3>' +
      '<div class="lang-prefs">' +
      '  <span class="lang-pref-group" role="group" aria-label="英语发音口音">' +
      '    <button type="button" class="lang-pill' + (prefs.accent === 'us' ? ' is-on' : '') + '" data-accent="us" aria-pressed="' + (prefs.accent === 'us') + '">美音</button>' +
      '    <button type="button" class="lang-pill' + (prefs.accent === 'uk' ? ' is-on' : '') + '" data-accent="uk" aria-pressed="' + (prefs.accent === 'uk') + '">英音</button>' +
      '  </span>' +
      '  <span class="lang-pref-group" role="group" aria-label="每组词数">' +
      [10, 15, 20].map(function (n) {
        return '<button type="button" class="lang-pill' + (prefs.groupSize === n ? ' is-on' : '') + '" data-gsize="' + n + '" aria-pressed="' + (prefs.groupSize === n) + '">每组 ' + n + ' 词</button>';
      }).join('') +
      '  </span>' +
      '  <label class="lang-pref-check"><input type="checkbox" data-auto' + (prefs.auto ? ' checked' : '') + '> 自动发音</label>' +
      '  <label class="lang-pref-check"><input type="checkbox" data-spell' + (prefs.spell ? ' checked' : '') + '> 组末拼写测试</label>' +
      '</div>' +
      '<p class="settings-hint">口音与发音开关影响学习卡片和随身听；每组词数与拼写测试在下一组学习开始时生效。偏好存本机。</p>' +
      '</section>' +
      '<section class="settings-section">' +
      '<h3>每日新词配额</h3>';
    BOOKS.forEach(function (book) {
      html += '<label class="lang-daily">' + esc(book.name) +
        ' <input type="number" min="0" max="200" step="5" data-daily="' + book.id + '" value="' +
        (data.daily[book.id] != null ? data.daily[book.id] : root.LangRecord.DEFAULT_DAILY[book.id]) + '"></label>';
    });
    html += '<p class="settings-hint">每天安排的新词数量上限（0 表示只复习不学新词）；配额随日历 MD 文件保存并同步。</p>' +
      '</section>' +
      '<section class="settings-section">' +
      '<h3>书写练习</h3>' +
      '<div class="lang-prefs">' +
      '  <span class="lang-pref-group" role="group" aria-label="描红判定宽松度">' +
      [['loose', '宽松'], ['normal', '标准'], ['strict', '严格']].map(function (pair) {
        return '<button type="button" class="lang-pill' + (prefs.writeLeniency === pair[0] ? ' is-on' : '') + '" data-wlen="' + pair[0] + '" aria-pressed="' + (prefs.writeLeniency === pair[0]) + '">' + pair[1] + '</button>';
      }).join('') +
      '  </span>' +
      '  <label class="lang-pref-check"><input type="checkbox" data-woutline' + (prefs.writeOutline ? ' checked' : '') + '> 显示浅色轮廓</label>' +
      '  <span class="lang-pref-group" role="group" aria-label="五十音默认假名">' +
      [['hira', '平假名'], ['kata', '片假名']].map(function (pair) {
        return '<button type="button" class="lang-pill' + (prefs.kanaType === pair[0] ? ' is-on' : '') + '" data-ktype="' + pair[0] + '" aria-pressed="' + (prefs.kanaType === pair[0]) + '">' + pair[1] + '</button>';
      }).join('') +
      '  </span>' +
      '  <button type="button" class="btn" data-kreset>重置假名练习进度</button>' +
      '</div>' +
      '<p class="settings-hint">判定宽松度与轮廓开关在下一次描红生效；五十音默认类型决定练习页打开时的假名。偏好与假名进度存本机，书写练习不影响单词记忆进度。笔顺数据：KanjiVG（CC BY-SA 3.0）· 引擎 hanzi-writer（MIT）。</p>' +
      '</section>';
    container.innerHTML = html;

    container.querySelectorAll('[data-accent]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        prefs.accent = btn.dataset.accent;
        savePrefs();
        container.querySelectorAll('[data-accent]').forEach(function (b) {
          var on = b.dataset.accent === prefs.accent;
          b.classList.toggle('is-on', on);
          b.setAttribute('aria-pressed', String(on));
        });
      });
    });
    container.querySelectorAll('[data-gsize]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        prefs.groupSize = Number(btn.dataset.gsize);
        savePrefs();
        container.querySelectorAll('[data-gsize]').forEach(function (b) {
          var on = Number(b.dataset.gsize) === prefs.groupSize;
          b.classList.toggle('is-on', on);
          b.setAttribute('aria-pressed', String(on));
        });
      });
    });
    container.querySelector('[data-auto]').addEventListener('change', function (ev) {
      prefs.auto = ev.target.checked;
      savePrefs();
    });
    container.querySelector('[data-spell]').addEventListener('change', function (ev) {
      prefs.spell = ev.target.checked;
      savePrefs();
    });
    container.querySelectorAll('[data-daily]').forEach(function (input) {
      input.addEventListener('change', function () {
        var value = Math.min(200, Math.max(0, Math.round(Number(input.value) || 0)));
        input.value = value;
        getData().daily[input.dataset.daily] = value;
        if (onChange) onChange();
      });
    });
    container.querySelectorAll('[data-wlen]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        prefs.writeLeniency = btn.dataset.wlen;
        savePrefs();
        container.querySelectorAll('[data-wlen]').forEach(function (b) {
          var on = b.dataset.wlen === prefs.writeLeniency;
          b.classList.toggle('is-on', on);
          b.setAttribute('aria-pressed', String(on));
        });
      });
    });
    container.querySelector('[data-woutline]').addEventListener('change', function (ev) {
      prefs.writeOutline = ev.target.checked;
      savePrefs();
    });
    container.querySelectorAll('[data-ktype]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        prefs.kanaType = btn.dataset.ktype;
        savePrefs();
        container.querySelectorAll('[data-ktype]').forEach(function (b) {
          var on = b.dataset.ktype === prefs.kanaType;
          b.classList.toggle('is-on', on);
          b.setAttribute('aria-pressed', String(on));
        });
      });
    });
    container.querySelector('[data-kreset]').addEventListener('click', function () {
      prefs.kanaDone = {};
      savePrefs();
      notice('假名练习进度已重置', false);
    });
    return null;
  }

  return {
    init: init,
    open: open,
    close: close,
    back: back,
    isOpen: function () { return !!overlay; },
    renderSettingsPanel: renderSettingsPanel
  };
})();
