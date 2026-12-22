/* 翻译模块：中 / 英 / 日在线互译 + 任意输入框快捷键唤起悬浮翻译卡片。
 *
 * 引擎选型参考 pot-desktop / 沉浸式翻译等开源划词翻译项目，四源自动切换（均免 Key、带 CORS 头）：
 * Google 网页翻译（translate_a/single?client=gtx，dt=bd 附带单词词典）、
 * Google 备用线路（clients5.google.com，同接口同格式，主域名被当前网络挡住时它常能通）、
 * 火山翻译（字节跳动网页接口，国内直连）、MyMemory 公开翻译记忆接口（兜底）。
 * 最近成功的源排在最前，连不上 Google 时不再每次先等它超时；全部失败才提示重试。
 * 不内置任何词典数据，应用体积零增长；请求只携带待译文本，不携带日记内容。
 *
 * 快捷键默认 Alt+T，可在翻译面板里自定义；随 MD 头部「翻译快捷键」行导出 / 恢复。
 * 手机没有实体键盘：触屏选中文本后浮出「译」气泡，点按同样唤起卡片。
 * 主题色全部走 style.css 的 --accent 变量，与全站一致。
 */
window.LifeTranslate = (function () {
  'use strict';

  const LANG_NAMES = { zh: '中文', en: '英语', ja: '日语' };
  const PAIRS = [
    { id: 'zh-en', label: '中英', a: 'zh', b: 'en' },
    { id: 'zh-ja', label: '中日', a: 'zh', b: 'ja' },
    { id: 'ja-en', label: '日英', a: 'ja', b: 'en' }
  ];
  const GOOGLE_LANG = { zh: 'zh-CN', en: 'en', ja: 'ja' };
  const MAX_TEXT = 1000;
  const TIMEOUT_MS = 8000;
  const MEMO_TTL = 10 * 60 * 1000;
  const HOTKEY_KEY = 'life.translate.hotkey';
  const DEFAULT_HOTKEY = 'Alt+T';

  const memo = new Map(); // pair|reverse|text -> { at, res }
  let lastPair = 'zh-en';   // 面板打开时沿用的上次语对
  let lastReverse = false;
  let lastFrom = null;      // 上次译文的源语言：仅当它等于新文本语种时才沿用方向
  let card = null;        // 当前悬浮卡片
  let bubble = null;      // 触屏选中气泡
  let recording = false;  // 正在录制快捷键
  let touchMode = false;

  /* ---------------- 在线翻译引擎 ---------------- */

  function fetchJson(url, opts) {
    const ctrl = new AbortController();
    const timer = setTimeout(function () { ctrl.abort(); }, TIMEOUT_MS);
    return fetch(url, Object.assign({ signal: ctrl.signal }, opts)).then(function (resp) {
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      return resp.json();
    }).finally(function () { clearTimeout(timer); });
  }

  // Google 同一套接口挂在两个域名下：主域名 translate.googleapis.com 被网络屏蔽时，
  // clients5.google.com（Chrome 内置翻译用的域名）常常仍然可达，响应格式完全一致。
  function parseGoogle(data) {
    if (!Array.isArray(data) || !Array.isArray(data[0])) throw new Error('bad response');
    const translated = data[0].map(function (seg) { return (seg && seg[0]) || ''; }).join('');
    if (!translated.trim()) throw new Error('empty result');
    const dict = [];
    if (Array.isArray(data[1])) {
      data[1].forEach(function (entry) {
        if (entry && entry[0] && Array.isArray(entry[1]) && entry[1].length) {
          dict.push({ pos: String(entry[0]), terms: entry[1].slice(0, 8).map(String) });
        }
      });
    }
    return { translated: translated, dict: dict };
  }

  function googleTranslate(host, label) {
    return function (text, from, to) {
      const url = 'https://' + host + '/translate_a/single?client=gtx&dt=t&dt=bd' +
        '&sl=' + GOOGLE_LANG[from] + '&tl=' + GOOGLE_LANG[to] + '&q=' + encodeURIComponent(text);
      return fetchJson(url).then(function (data) {
        const res = parseGoogle(data);
        res.source = label;
        return res;
      });
    };
  }

  // 火山翻译（字节跳动翻译扩展的网页接口）：国内直连、免 Key、CORS *，三语对实测可用。
  function volcTranslate(text, from, to) {
    return fetchJson('https://translate.volcengine.com/crx/translate/v1/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ source_language: from, target_language: to, text: text })
    }).then(function (data) {
      if (!data || !data.translation || (data.base_resp && data.base_resp.status_code !== 0)) {
        throw new Error('bad response');
      }
      return { translated: String(data.translation), dict: [], source: '火山翻译' };
    });
  }

  function myMemoryTranslate(text, from, to) {
    const url = 'https://api.mymemory.translated.net/get?q=' + encodeURIComponent(text) +
      '&langpair=' + encodeURIComponent(from + '|' + to);
    return fetchJson(url).then(function (data) {
      const rd = data && data.responseData;
      const status = Number(data && data.responseStatus);
      if (!rd || (status && status !== 200) || !rd.translatedText) {
        throw new Error(data && data.quotaFinished ? 'quota' : 'bad response');
      }
      return { translated: String(rd.translatedText), dict: [], source: 'MyMemory 备源' };
    });
  }

  const ENGINES = [
    { id: 'google', run: googleTranslate('translate.googleapis.com', 'Google 翻译') },
    { id: 'google-alt', run: googleTranslate('clients5.google.com', 'Google 备用线路') },
    { id: 'volc', run: volcTranslate },
    { id: 'mymemory', run: myMemoryTranslate }
  ];
  const ENGINE_KEY = 'life.translate.engine';
  let preferredEngine = null; // 最近一次成功的源：排到链首，Google 不可达时不再每次先等它
  try { preferredEngine = localStorage.getItem(ENGINE_KEY); } catch (err) { /* 沿用默认顺序 */ }

  function translate(text, pairId, reverse) {
    const pair = pairById(pairId);
    const from = reverse ? pair.b : pair.a;
    const to = reverse ? pair.a : pair.b;
    const key = pairId + '|' + (reverse ? 1 : 0) + '|' + text;
    const hit = memo.get(key);
    if (hit && Date.now() - hit.at < MEMO_TTL) return Promise.resolve(hit.res);
    const chain = ENGINES.slice();
    const prefIdx = chain.findIndex(function (e) { return e.id === preferredEngine; });
    if (prefIdx > 0) chain.unshift(chain.splice(prefIdx, 1)[0]);
    let attempt = Promise.reject();
    let winner = null;
    chain.forEach(function (engine) {
      attempt = attempt.catch(function () {
        return engine.run(text, from, to).then(function (res) { winner = engine.id; return res; });
      });
    });
    return attempt.then(function (res) {
      if (winner && winner !== preferredEngine) {
        preferredEngine = winner;
        try { localStorage.setItem(ENGINE_KEY, winner); } catch (err) { /* 本次会话仍生效 */ }
      }
      memo.set(key, { at: Date.now(), res: res });
      if (memo.size > 200) memo.delete(memo.keys().next().value);
      return res;
    }).catch(function () {
      throw new Error('翻译服务暂时不可用，请检查网络后重试');
    });
  }

  function pairById(id) {
    for (let i = 0; i < PAIRS.length; i += 1) if (PAIRS[i].id === id) return PAIRS[i];
    return PAIRS[0];
  }

  // 粗粒度语种判定：有假名 → 日语；有汉字（无假名）→ 中文；其余按英语。
  function detectLang(text) {
    if (/[\u3040-\u30ff]/.test(text)) return 'ja';
    if (/[\u3400-\u4dbf\u4e00-\u9fff]/.test(text)) return 'zh';
    return 'en';
  }

  // 自动选方向（确定性规则）：检测到的语种恰是上次翻译的源语言 → 沿用上次语对方向；
  // 否则按固定顺序取第一个包含该语种的语对，源语言在前（英文默认译成中文，日文默认译成中文）。
  function autoPick(text) {
    const lang = detectLang(text);
    const last = pairById(lastPair);
    if (lang === lastFrom && (last.a === lang || last.b === lang)) {
      return { pair: lastPair, reverse: last.b === lang };
    }
    for (let i = 0; i < PAIRS.length; i += 1) {
      if (PAIRS[i].a === lang) return { pair: PAIRS[i].id, reverse: false };
      if (PAIRS[i].b === lang) return { pair: PAIRS[i].id, reverse: true };
    }
    return { pair: 'zh-en', reverse: false };
  }

  /* ---------------- 快捷键 ---------------- */

  function parseHotkey(str) {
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

  // 与 app.js 快捷键栏目同口径：标点存语义名，输入法 / 组合字符回退物理键位。
  const HK_PUNCT_KEYS = {
    Comma: ',', Period: '.', Slash: '/', Backslash: '\\', Semicolon: ';', Quote: "'",
    BracketLeft: '[', BracketRight: ']', Backquote: '`', Minus: '-', Equal: '='
  };
  const HK_NAMED_CODE = /^(F([1-9]|1[0-2])|Arrow(Left|Right|Up|Down)|Space|Home|End|PageUp|PageDown|Comma|Period|Slash|Backslash|Semicolon|Quote|BracketLeft|BracketRight|Backquote|Minus|Equal)$/;

  function hkPunctName(key) {
    for (const name in HK_PUNCT_KEYS) if (HK_PUNCT_KEYS[name] === key) return name;
    return key;
  }

  // key 优先（布局语义）；code 为空（如安卓虚拟按键注入）时不猜测，避免误触发。
  function canonicalEventKey(event) {
    let key = event.key === ' ' ? 'Space' : (event.key || '');
    if (key.length === 1) key = key.toUpperCase();
    const code = event.code || '';
    if (/^[A-Z0-9]$/.test(key)) return key;
    if (key.length === 1) {
      const punct = hkPunctName(key);
      if (punct !== key) return punct;
    } else if (HK_NAMED_CODE.test(key)) return key;
    if (/^Key[A-Z]$/.test(code)) return code.slice(3);
    if (/^Digit[0-9]$/.test(code)) return code.slice(5);
    if (HK_NAMED_CODE.test(code)) return code;
    return key;
  }

  // 规范化并校验：必须带 Ctrl / Alt / Meta 修饰键，或是 F1–F12；避免裸键打断正常输入。
  function normalizeHotkey(str) {
    const hk = parseHotkey(str);
    if (!hk) return '';
    const isF = /^F([1-9]|1[0-2])$/.test(hk.key);
    if (!hk.ctrl && !hk.alt && !hk.meta && !isF) return '';
    if (hk.key === 'Control' || hk.key === 'Alt' || hk.key === 'Shift' || hk.key === 'Meta') return '';
    const parts = [];
    if (hk.ctrl) parts.push('Ctrl');
    if (hk.alt) parts.push('Alt');
    if (hk.shift) parts.push('Shift');
    if (hk.meta) parts.push('Meta');
    parts.push(hkPunctName(hk.key));
    return parts.join('+');
  }

  function hotkeyLabel(str) {
    return String(str || '').split('+').map(function (part) {
      if (part === 'Meta') return '⌘';
      return HK_PUNCT_KEYS[part] || part;
    }).join(' + ');
  }

  let hotkey = DEFAULT_HOTKEY;
  try {
    const stored = normalizeHotkey(localStorage.getItem(HOTKEY_KEY));
    if (stored) hotkey = stored;
  } catch (err) { /* 隐私模式等场景沿用默认 */ }

  function persistHotkey() {
    try { localStorage.setItem(HOTKEY_KEY, hotkey); } catch (err) { /* 本次会话仍生效 */ }
  }

  function setHotkey(str) {
    const next = normalizeHotkey(str);
    if (!next) return false;
    hotkey = next;
    persistHotkey();
    window.dispatchEvent(new Event('life:translate-change'));
    return true;
  }

  // MD 导入恢复：只改本机，不触发置脏（避免导入后立即产生一次无意义推送）。
  function restoreHotkey(str) {
    const next = normalizeHotkey(str);
    if (!next) return false;
    hotkey = next;
    persistHotkey();
    return true;
  }

  function eventMatch(event, hk) {
    return canonicalEventKey(event) === hk.key && !!event.ctrlKey === hk.ctrl && !!event.altKey === hk.alt &&
      !!event.shiftKey === hk.shift && !!event.metaKey === hk.meta;
  }

  /* ---------------- 选区上下文 ---------------- */

  function isTextInput(el) {
    if (!el) return false;
    if (el.tagName === 'TEXTAREA') return true;
    if (el.tagName !== 'INPUT') return false;
    return /^(text|search|url|email|tel|password|number|)$/.test(el.type || '');
  }

  /* 同源 iframe（阅读器 EPUB 正文等）里的选区：宿主 getSelection 看不到。
   * foliate-js 的 iframe 藏在 closed shadow root 里，DOM 查询扫不到，
   * 由 attachFrame 登记窗口；再兜底扫描 light DOM 的 iframe 链。 */
  const frameWindows = new Set();

  function frameSelection(w) {
    let sel = null;
    try { sel = w.getSelection(); } catch (err) { return null; } // 跨源窗口
    if (sel && sel.rangeCount && !sel.isCollapsed && sel.toString().trim()) {
      return { win: w, sel: sel };
    }
    return null;
  }

  function findSelection() {
    const own = window.getSelection();
    if (own && own.rangeCount && !own.isCollapsed && own.toString().trim()) {
      return { win: window, sel: own };
    }
    for (const w of frameWindows) {
      if (w.closed) { frameWindows.delete(w); continue; }
      const hit = frameSelection(w);
      if (hit) return hit;
    }
    const stack = [window];
    while (stack.length) {
      const w = stack.pop();
      let frames;
      try { frames = w.document.querySelectorAll('iframe'); } catch (err) { continue; }
      for (let i = 0; i < frames.length; i++) {
        let cw = null;
        try { cw = frames[i].contentWindow; } catch (err) { continue; }
        if (!cw) continue;
        const hit = frameSelection(cw);
        if (hit) return hit;
        stack.push(cw);
      }
    }
    return null;
  }

  // iframe 视口坐标 → 宿主视口坐标：沿 frameElement 链累加偏移。
  function toHostRect(rect, win) {
    let left = rect.left, top = rect.top, w = win;
    while (w && w !== window && w.frameElement) {
      const r = w.frameElement.getBoundingClientRect();
      left += r.left;
      top += r.top;
      w = w.parent;
    }
    return { left: left, top: top, right: left + rect.width, bottom: top + rect.height,
      width: rect.width, height: rect.height };
  }

  // 记录唤起时刻的选区：input/textarea 用 selectionStart/End，
  // 富文本（Vditor）与页面文本用 Range；替换译文时按原路写回。
  // 阅读器正文在同源 iframe 里：选区取自子窗口，坐标换算回宿主；
  // 书籍正文只读，不提供「替换原文」（ctx 不带 el/editable）。
  function captureContext() {
    const ctx = { el: null, start: 0, end: 0, range: null, editable: null, text: '', win: null };
    const ae = document.activeElement;
    if (isTextInput(ae) && ae.selectionStart != null && ae.selectionEnd > ae.selectionStart) {
      ctx.el = ae;
      ctx.start = ae.selectionStart;
      ctx.end = ae.selectionEnd;
      ctx.text = ae.value.slice(ctx.start, ctx.end);
      return ctx;
    }
    const found = findSelection();
    if (found) {
      ctx.range = found.sel.getRangeAt(0).cloneRange();
      ctx.text = found.sel.toString();
      ctx.win = found.win;
      if (found.win === window) {
        let node = found.sel.anchorNode;
        while (node) {
          if (node.nodeType === 1 && node.isContentEditable) { ctx.editable = node; break; }
          node = node.parentNode;
        }
      }
    }
    return ctx;
  }

  function replaceSelection(ctx, translated) {
    if (ctx.el && ctx.el.isConnected) {
      ctx.el.setRangeText(translated, ctx.start, ctx.end, 'end');
      ctx.el.dispatchEvent(new Event('input', { bubbles: true }));
      ctx.el.focus();
      return true;
    }
    if (ctx.range && ctx.editable && ctx.editable.isConnected) {
      const sel = window.getSelection();
      ctx.range.deleteContents();
      const node = document.createTextNode(translated);
      ctx.range.insertNode(node);
      ctx.range.setStartAfter(node);
      ctx.range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(ctx.range);
      // 通知富文本编辑器（Vditor 监听 input 同步 markdown 源码）。
      ctx.editable.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: translated }));
      return true;
    }
    return false;
  }

  function esc(text) {
    return String(text).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  /* ---------------- 翻译交互（面板与卡片共用） ---------------- */

  function mountTranslator(root, opts) {
    opts = opts || {};
    let pair = opts.pair || lastPair;
    let reverse = !!opts.reverse;
    let manual = false;      // 用户手动选过语向后不再自动判定
    let seq = 0;             // 请求序号：只认最后一次
    const compact = !!opts.compact;

    root.innerHTML =
      '<div class="tr-langbar" role="group" aria-label="互译语言">' +
      PAIRS.map(function (p) {
        return '<button type="button" class="tr-pair" data-pair="' + p.id + '">' + p.label + '</button>';
      }).join('') +
      '<button type="button" class="tr-swap" title="交换翻译方向" aria-label="交换翻译方向">⇄</button>' +
      '<span class="tr-direction"></span></div>' +
      '<textarea class="tr-input" rows="' + (compact ? 2 : 4) + '" maxlength="' + MAX_TEXT + '" ' +
      'enterkeyhint="go" placeholder="输入单词或句子…" aria-label="待翻译文本" data-quick-skip="1"></textarea>' +
      '<div class="tr-actions">' +
      '<button type="button" class="btn btn-sm btn-primary tr-go">翻译</button>' +
      '<button type="button" class="btn btn-sm tr-clear">清空</button>' +
      (compact ? '' : '<span class="tr-hint">Enter 翻译 · Shift+Enter 换行 · 自动识别语种</span>') +
      '</div>' +
      '<div class="tr-result" aria-live="polite"></div>';

    const input = root.querySelector('.tr-input');
    const result = root.querySelector('.tr-result');
    const direction = root.querySelector('.tr-direction');
    const goBtn = root.querySelector('.tr-go');

    function refreshBar() {
      const p = pairById(pair);
      Array.prototype.forEach.call(root.querySelectorAll('.tr-pair'), function (btn) {
        const active = btn.dataset.pair === pair;
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-pressed', String(active));
      });
      const from = reverse ? p.b : p.a;
      const to = reverse ? p.a : p.b;
      direction.textContent = LANG_NAMES[from] + ' → ' + LANG_NAMES[to];
    }

    function showIdle() {
      result.innerHTML = '<p class="tr-placeholder">译文会显示在这里</p>';
    }

    function renderResult(res, text) {
      let html = '<div class="tr-translated">' + esc(res.translated) + '</div>';
      if (res.dict.length) {
        html += '<div class="tr-dict">' + res.dict.map(function (entry) {
          return '<p><span class="tr-pos">' + esc(entry.pos) + '</span>' + esc(entry.terms.join('；')) + '</p>';
        }).join('') + '</div>';
      }
      html += '<div class="tr-result-foot"><span class="tr-source">' + esc(res.source) + '</span>' +
        '<button type="button" class="btn btn-sm tr-copy">复制译文</button>' +
        (opts.ctx && (opts.ctx.el || opts.ctx.editable)
          ? '<button type="button" class="btn btn-sm tr-replace">替换原文</button>' : '') +
        '</div>';
      result.innerHTML = html;
      result.querySelector('.tr-copy').addEventListener('click', function () {
        const btn = this;
        copyText(res.translated).then(function () {
          btn.textContent = '已复制';
          setTimeout(function () { if (btn.isConnected) btn.textContent = '复制译文'; }, 1200);
        });
      });
      const replaceBtn = result.querySelector('.tr-replace');
      if (replaceBtn) {
        replaceBtn.addEventListener('click', function () {
          if (replaceSelection(opts.ctx, res.translated) && opts.onDone) opts.onDone();
        });
      }
    }

    function run() {
      const text = input.value.trim();
      if (!text) { showIdle(); return; }
      if (text.length > MAX_TEXT) {
        result.innerHTML = '<p class="tr-error">内容过长，请分段翻译（单次 ≤ ' + MAX_TEXT + ' 字）</p>';
        return;
      }
      if (!manual) {
        const pick = autoPick(text);
        pair = pick.pair;
        reverse = pick.reverse;
        refreshBar();
      }
      lastPair = pair;
      lastReverse = reverse;
      lastFrom = reverse ? pairById(pair).b : pairById(pair).a;
      const mySeq = ++seq;
      goBtn.disabled = true;
      result.innerHTML = '<p class="tr-loading">翻译中…</p>';
      translate(text, pair, reverse).then(function (res) {
        if (mySeq !== seq) return;
        renderResult(res, text);
      }).catch(function (err) {
        if (mySeq !== seq) return;
        result.innerHTML = '<p class="tr-error">' + esc(err.message || '翻译失败') +
          '</p><button type="button" class="btn btn-sm tr-retry">重试</button>';
        result.querySelector('.tr-retry').addEventListener('click', run);
      }).finally(function () {
        if (mySeq === seq) goBtn.disabled = false;
      });
    }

    root.querySelector('.tr-langbar').addEventListener('click', function (event) {
      const pairBtn = event.target.closest('.tr-pair');
      if (pairBtn) {
        if (pair !== pairBtn.dataset.pair) reverse = false;
        pair = pairBtn.dataset.pair;
        manual = true;
        refreshBar();
        if (input.value.trim()) run();
        return;
      }
      if (event.target.closest('.tr-swap')) {
        reverse = !reverse;
        manual = true;
        refreshBar();
        if (input.value.trim()) run();
      }
    });
    goBtn.addEventListener('click', run);
    root.querySelector('.tr-clear').addEventListener('click', function () {
      input.value = '';
      seq += 1;
      showIdle();
      input.focus();
    });
    input.addEventListener('keydown', function (event) {
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
        event.preventDefault();
        run();
      }
    });

    refreshBar();
    showIdle();
    if (opts.initialText) {
      input.value = opts.initialText.slice(0, MAX_TEXT);
      run();
    } else if (!compact) {
      input.focus();
    }
    return { input: input, run: run };
  }

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text).catch(function () { return legacyCopy(text); });
    }
    return Promise.resolve(legacyCopy(text));
  }
  function legacyCopy(text) {
    const area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    try { document.execCommand('copy'); } catch (err) { /* 忽略 */ }
    area.remove();
  }

  /* ---------------- 悬浮翻译卡片 ---------------- */

  function closeCard() {
    if (!card) return;
    const el = card;
    card = null;
    clearTimeout(selectionTimer); // 收起卡片时取消未触发的气泡防抖，避免 Esc 后气泡回弹
    el.remove();
    document.removeEventListener('pointerdown', onCardOutsideGuarded, true);
    document.removeEventListener('keydown', onCardKey, true);
    window.removeEventListener('resize', closeCard);
    window.removeEventListener('hashchange', closeCard);
  }

  function onCardOutside(event) {
    if (card && !card.contains(event.target) && !(bubble && bubble.contains(event.target))) closeCard();
  }
  const onCardOutsideGuarded = LifeOutside.guard(onCardOutside);
  function onCardKey(event) {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      closeCard();
    }
  }

  // iframe 内的按键不冒泡到宿主 document，但浏览器的「未消费按键重派发」会把
  // iframe 没 preventDefault 的键（Esc / 方向键 / 空格）再发一遍给宿主，
  // 导致阅读器的 Esc 在卡片自己关掉之后又把阅读器关了。
  // 卡片打开期间在已桥接的正文文档里拦下这些键：Esc 只收卡片；
  // 方向键 / 空格 / PageUp / PageDown 在焦点不在输入控件时也不许穿透翻页。
  function onFrameKeyWhileCard(event) {
    if (!card) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      closeCard();
      return;
    }
    const el = event.target;
    const typing = el && el.closest && el.closest('input, textarea, select, [contenteditable]');
    if (!typing && (event.key === 'ArrowLeft' || event.key === 'ArrowRight' ||
        event.key === 'PageUp' || event.key === 'PageDown' || event.key === ' ')) {
      event.preventDefault();
    }
  }

  function openCard(ctx) {
    closeCard();
    hideBubble();
    ctx = ctx || { text: '' };
    const el = document.createElement('div');
    el.className = 'tr-card';
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-label', '快捷翻译');
    el.innerHTML =
      '<div class="tr-card-head"><span>快捷翻译</span>' +
      '<button type="button" class="expense-close tr-card-close" aria-label="关闭翻译卡片">×</button></div>' +
      '<div class="tr-card-body"></div>';
    document.body.appendChild(el);
    card = el;

    const pick = ctx.text ? autoPick(ctx.text) : { pair: lastPair, reverse: lastReverse };
    const ui = mountTranslator(el.querySelector('.tr-card-body'), {
      compact: true,
      ctx: ctx,
      pair: pick.pair,
      reverse: pick.reverse,
      initialText: ctx.text ? ctx.text.trim() : '',
      onDone: closeCard
    });

    // 定位：优先贴着选区 / 输入框下方，放不下就翻到上方，始终留在视口内。
    let anchor = null;
    if (ctx.range) anchor = toHostRect(ctx.range.getBoundingClientRect(), ctx.win || window);
    else if (ctx.el && ctx.el.isConnected) anchor = ctx.el.getBoundingClientRect();
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let left = anchor ? anchor.left : (vw - w) / 2;
    let top = anchor ? anchor.bottom + 8 : Math.max(12, vh * 0.18);
    left = Math.max(12, Math.min(left, vw - w - 12));
    if (top + h > vh - 12) top = Math.max(12, (anchor ? anchor.top : vh / 2) - h - 8);
    el.style.left = left + 'px';
    el.style.top = top + 'px';

    el.querySelector('.tr-card-close').addEventListener('click', closeCard);
    document.addEventListener('pointerdown', onCardOutsideGuarded, true);
    document.addEventListener('keydown', onCardKey, true);
    window.addEventListener('resize', closeCard);
    window.addEventListener('hashchange', closeCard);
    if (!ctx.text) ui.input.focus();
  }

  /* ---------------- 触屏选中气泡（手机没有快捷键） ---------------- */

  function hideBubble() {
    if (bubble) { bubble.remove(); bubble = null; }
  }

  function showBubbleForSelection() {
    hideBubble();
    if (card) return; // 卡片开着时不再弹气泡：否则 Esc 收卡片后残留气泡又吞一次 Esc
    const found = findSelection();
    if (!found) return;
    const sel = found.sel;
    const anchorNode = sel.anchorNode && sel.anchorNode.nodeType === 1
      ? sel.anchorNode : sel.anchorNode && sel.anchorNode.parentNode;
    if (anchorNode && anchorNode.closest && anchorNode.closest('.tr-card, .tr-modal, .tr-bubble')) return;
    const rect = toHostRect(sel.getRangeAt(0).getBoundingClientRect(), found.win);
    if (!rect || (rect.width === 0 && rect.height === 0)) return;
    // 选区滚出视口时不显示：避免点气泡触发 scrollIntoView 把页面拽走。
    if (rect.bottom < 0 || rect.top > window.innerHeight) return;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'tr-bubble';
    btn.textContent = '译';
    btn.setAttribute('aria-label', '翻译选中文本');
    document.body.appendChild(btn);
    bubble = btn;
    const left = Math.max(8, Math.min(rect.right - 16, window.innerWidth - 44));
    let top = rect.top - 42;
    if (top < 8) top = rect.bottom + 8;
    btn.style.left = left + 'px';
    btn.style.top = top + 'px';
    // mousedown（而非 pointerdown）阻止默认：保住文本选区，且不影响触屏 click 触发。
    btn.addEventListener('mousedown', function (event) { event.preventDefault(); });
    btn.addEventListener('click', function () {
      const ctx = captureContext();
      hideBubble();
      openCard(ctx);
    });
  }

  let selectionTimer = 0;
  function onSelectionChange() {
    if (!touchMode) return;
    clearTimeout(selectionTimer);
    selectionTimer = setTimeout(showBubbleForSelection, 300);
  }
  document.addEventListener('selectionchange', onSelectionChange);
  document.addEventListener('touchstart', function () { touchMode = true; }, { capture: true, passive: true });
  // 气泡自身的 mousedown 不算「换回鼠标」：否则触屏点气泡会先删掉气泡，click 永远到不了。
  document.addEventListener('mousedown', function (event) {
    if (event.target && event.target.closest && event.target.closest('.tr-bubble')) return;
    touchMode = false;
    hideBubble();
  }, true);
  document.addEventListener('scroll', hideBubble, true);
  window.addEventListener('resize', hideBubble);

  /* ---------------- 全局快捷键 ---------------- */

  function onGlobalKey(event) {
    if (recording || event.isComposing || event.repeat) return;
    // 设置页正在录制快捷键（花笺 / 翻译按钮，或互联组合键录制框）：按键归录制方。
    const act = document.activeElement;
    if (document.querySelector('.settings-modal .is-recording') ||
        (act && act.classList && act.classList.contains('cast-custom-rec'))) return;
    const hk = parseHotkey(hotkey);
    if (!hk || !eventMatch(event, hk)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (card) { closeCard(); return; }
    openCard(captureContext());
  }
  document.addEventListener('keydown', onGlobalKey, true);

  /* 同源 iframe（阅读器正文）桥接：iframe 里的按键 / 选区 / 触摸事件不会冒到宿主，
   * 由宿主模块（book-reader 的 bindNavDoc）在每次正文加载时调用。
   * 文档随 iframe 销毁，监听器无需解绑；重复调用按文档去重。 */
  function attachFrame(doc) {
    if (!doc || doc.__lifeTrAttached) return;
    try { doc.__lifeTrAttached = true; } catch (err) { return; }
    if (doc.defaultView) frameWindows.add(doc.defaultView);
    doc.addEventListener('keydown', onGlobalKey, true);
    doc.addEventListener('keydown', onFrameKeyWhileCard, true);
    doc.addEventListener('selectionchange', onSelectionChange);
    doc.addEventListener('touchstart', function () { touchMode = true; }, { capture: true, passive: true });
    doc.addEventListener('mousedown', function (event) {
      if (event.target && event.target.closest && event.target.closest('.tr-bubble')) return;
      touchMode = false;
      hideBubble();
    }, true);
    // 正文里的点按等同「卡片外点击」：收起卡片，保住拖选。
    doc.addEventListener('pointerdown', LifeOutside.guard(function () { closeCard(); }), true);
    doc.addEventListener('scroll', hideBubble, true);
  }

  // 阅读器 Esc 优先收翻译浮层：返回 true 表示刚收起了卡片 / 气泡，宿主不要继续关自己。
  function dismissCard() {
    const had = !!(card || bubble);
    clearTimeout(selectionTimer);
    closeCard();
    hideBubble();
    return had;
  }

  /* ---------------- 翻译面板（入口与记账同款） ---------------- */

  function open() {
    if (document.querySelector('.tr-modal')) return;
    closeCard();
    const overlay = document.createElement('div');
    overlay.className = 'expense-modal tr-modal';
    overlay.__hkClose = close;
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'tr-title');
    overlay.innerHTML =
      '<div class="expense-sheet tr-sheet">' +
      '<div class="expense-head"><div>' +
      '<p class="eyebrow">翻译</p>' +
      '<h2 id="tr-title">在线互译</h2>' +
      '<p class="sub">中英 · 中日 · 日英，单词与句子都可以</p>' +
      '</div><button type="button" class="expense-close" aria-label="关闭翻译">×</button></div>' +
      '<div class="tr-panel-body"></div>' +
      '</div>';
    document.body.appendChild(overlay);
    document.body.classList.add('modal-open');

    mountTranslator(overlay.querySelector('.tr-panel-body'), { pair: lastPair, reverse: lastReverse });

    function close() {
      if (!overlay.isConnected) return;
      overlay.remove();
      document.body.classList.remove('modal-open');
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('hashchange', close);
      const entry = document.querySelector('[data-translate-open]');
      if (entry) entry.focus();
    }
    function onKey(event) {
      if (event.key === 'Escape' && !recording) {
        event.preventDefault();
        close();
      }
    }
    overlay.querySelector('.expense-close').addEventListener('click', close);
    overlay.addEventListener('click', function (event) { if (event.target === overlay) close(); });
    document.addEventListener('keydown', onKey);
    window.addEventListener('hashchange', close);
  }

  /* ---------------- 设置（渲染进全站设置页「翻译」栏目） ---------------- */

  function renderSettingsPanel(container) {
    container.innerHTML =
      '<section class="settings-section">' +
      '<h3>悬浮翻译快捷键</h3>' +
      '<div class="np-set-row"><span><b>唤起快捷键</b><small>按下组合键唤起悬浮翻译卡片</small></span>' +
      '<span class="tr-hotkey-row">' +
      '<kbd class="tr-hotkey-label"></kbd>' +
      '<button type="button" class="btn btn-sm tr-hotkey-record">修改</button>' +
      '<button type="button" class="btn btn-sm tr-hotkey-reset">恢复默认</button>' +
      '</span></div>' +
      '<p class="tr-settings-hint">在任意输入框按下快捷键唤起悬浮翻译卡片；先选中文本再按，会直接翻译选中内容，' +
      '可一键替换回原文。读书时同样可用：选中正文按快捷键即译（书籍正文只读，不提供替换）。' +
      '手机上长按选中文本后点「译」气泡即可。快捷键随日历文件一起同步。</p>' +
      '</section>';
    const label = container.querySelector('.tr-hotkey-label');
    const recordBtn = container.querySelector('.tr-hotkey-record');
    const resetBtn = container.querySelector('.tr-hotkey-reset');
    const hint = container.querySelector('.tr-settings-hint');
    const hintText = hint.textContent;

    function refreshHotkey() { label.textContent = hotkeyLabel(hotkey); }
    refreshHotkey();

    function stopRecord() {
      recording = false;
      recordBtn.textContent = '修改快捷键';
      recordBtn.classList.remove('is-recording');
      document.removeEventListener('keydown', onRecordKey, true);
    }
    function onRecordKey(event) {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.key === 'Escape') { stopRecord(); hint.textContent = hintText; return; }
      if (event.key === 'Control' || event.key === 'Alt' || event.key === 'Shift' || event.key === 'Meta') return;
      if (/^(Control|Alt|Shift|Meta)(Left|Right)?$/.test(event.code || '')) return;
      const parts = [];
      if (event.ctrlKey) parts.push('Ctrl');
      if (event.altKey) parts.push('Alt');
      if (event.shiftKey) parts.push('Shift');
      if (event.metaKey) parts.push('Meta');
      parts.push(canonicalEventKey(event));
      if (window.LifeNotepaper && LifeNotepaper.getHotkey && LifeNotepaper.getHotkey() === normalizeHotkey(parts.join('+'))) {
        hint.textContent = '与花笺快捷键冲突，请换一个组合。';
        return;
      }
      if (window.__lifeHotkeyOwner && window.__lifeHotkeyOwner(normalizeHotkey(parts.join('+')))) {
        hint.textContent = '与' + window.__lifeHotkeyOwner(normalizeHotkey(parts.join('+'))) + '冲突，请换一个组合。';
        return;
      }
      if (setHotkey(parts.join('+'))) {
        stopRecord();
        refreshHotkey();
        hint.textContent = hintText;
      } else {
        hint.textContent = '请用 Ctrl / Alt / ⌘ 组合键，或 F1–F12 功能键，避免打断正常输入。';
      }
    }
    recordBtn.addEventListener('click', function () {
      if (recording) { stopRecord(); hint.textContent = hintText; return; }
      recording = true;
      recordBtn.textContent = '按下新快捷键…';
      recordBtn.classList.add('is-recording');
      hint.textContent = '按下新的组合键（Esc 取消）。';
      document.addEventListener('keydown', onRecordKey, true);
    });
    resetBtn.addEventListener('click', function () {
      setHotkey(DEFAULT_HOTKEY);
      refreshHotkey();
    });
    return function () { if (recording) stopRecord(); };
  }

  return {
    open: open,
    openCard: openCard,
    attachFrame: attachFrame,
    dismissCard: dismissCard,
    getHotkey: function () { return hotkey; },
    setHotkey: setHotkey,
    restoreHotkey: restoreHotkey,
    normalizeHotkey: normalizeHotkey,
    isDefaultHotkey: function (str) { return normalizeHotkey(str) === DEFAULT_HOTKEY; },
    translate: translate,
    renderSettingsPanel: renderSettingsPanel
  };
})();
