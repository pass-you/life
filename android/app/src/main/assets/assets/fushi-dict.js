/* fushi-dict.js —— Fushi 查词引擎：日语词形还原 + 内置 N2 词典 + Yomitan 导入 + 查词弹窗
 *
 * 词形还原：规则式变换表（ます / て / た / ない / 可能 / 被动 / 使役 / 条件 / 意志 / 命令），
 *   把活用形还原成词典形再查；始终保留原形候选。参考 Yomitan transforms 思路，纯前端实现。
 * 词典：内置 N2 词汇 + 汉字（复用语言学习词书，首次查词才懒加载）；可导入 Yomitan 格式 zip
 *   （term_bank_*.json），解析成 term→释义索引，zip 本体按哈希存 .ebooks 库随设备走。
 * 弹窗：站点主题变量，选词 / 点词即查；释义可一键制卡（交给 fushi-srs）。
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.FushiDict = api;
})(typeof window !== 'undefined' ? window : null, function (root) {
  'use strict';

  let cfg = null;
  function configure(options) { cfg = options || {}; }
  function data() { return cfg && cfg.getData ? cfg.getData() : null; }
  function changed() { if (cfg && cfg.onChange) cfg.onChange(); }
  function notice(msg, isErr) { if (cfg && cfg.notice) cfg.notice(msg, isErr); }

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  /* ---------------- 词形还原（变换表） ----------------
   * 每条规则 [词尾(活用), 词尾(词典形), 允许的词性, 还原后词性]。
   * 词性标签：v1 一段动词 / v5 五段动词 / vs する / vk くる / adj い形容词 / '' 任意。
   * 引擎从原形（任意词性）出发广度展开，收集所有可达候选，去重后逐个查词典。 */
  // 复合活用规则生成：一段(v1) + 五段九行(u/k/g/s/t/n/b/m/r) + する(vs) + くる(vk)。
  // 每条 [活用词尾, 词典形词尾, 允许词性(''任意), 还原词性(''任意)]，一步还原且可再链式。
  function conj(s) {
    const out = [];
    const push = (inS, outS) => { if (inS) out.push([inS, outS, [''], ['']]); };
    push(s.v1, 'る');
    push(s.u, 'う'); push(s.k, 'く'); push(s.g, 'ぐ'); push(s.s, 'す');
    push(s.t, 'つ'); push(s.n, 'ぬ'); push(s.b, 'ぶ'); push(s.m, 'む'); push(s.r, 'る');
    push(s.vs, 'する'); push(s.vk, 'くる');
    return out;
  }

  const RULES = [
    // ます形（敬体）
    ['ます', 'る', ['v1'], ['v1']],
    ['います', 'う', ['v5'], ['v5']], ['きます', 'く', ['v5'], ['v5']],
    ['ぎます', 'ぐ', ['v5'], ['v5']], ['します', 'す', ['v5'], ['v5']],
    ['ちます', 'つ', ['v5'], ['v5']], ['にます', 'ぬ', ['v5'], ['v5']],
    ['びます', 'ぶ', ['v5'], ['v5']], ['みます', 'む', ['v5'], ['v5']],
    ['ります', 'る', ['v5'], ['v5']],
    ['します', 'する', ['vs'], ['vs']], ['きます', 'くる', ['vk'], ['vk']],
    ['ます', '', [''], ['']],
    // ない形（否定）
    ['ない', 'る', ['v1'], ['v1']],
    ['わない', 'う', ['v5'], ['v5']], ['かない', 'く', ['v5'], ['v5']],
    ['がない', 'ぐ', ['v5'], ['v5']], ['さない', 'す', ['v5'], ['v5']],
    ['たない', 'つ', ['v5'], ['v5']], ['なない', 'ぬ', ['v5'], ['v5']],
    ['ばない', 'ぶ', ['v5'], ['v5']], ['まない', 'む', ['v5'], ['v5']],
    ['らない', 'る', ['v5'], ['v5']],
    ['しない', 'する', ['vs'], ['vs']], ['こない', 'くる', ['vk'], ['vk']],
    ['くない', 'い', ['adj'], ['adj']],
    // た形（过去）
    ['た', 'る', ['v1'], ['v1']],
    ['った', 'う', ['v5'], ['v5']], ['った', 'つ', ['v5'], ['v5']], ['った', 'る', ['v5'], ['v5']],
    ['いた', 'く', ['v5'], ['v5']], ['いだ', 'ぐ', ['v5'], ['v5']],
    ['した', 'す', ['v5'], ['v5']], ['んだ', 'ぬ', ['v5'], ['v5']],
    ['んだ', 'ぶ', ['v5'], ['v5']], ['んだ', 'む', ['v5'], ['v5']],
    ['した', 'する', ['vs'], ['vs']], ['きた', 'くる', ['vk'], ['vk']],
    ['かった', 'い', ['adj'], ['adj']],
    // て形
    ['て', 'る', ['v1'], ['v1']],
    ['って', 'う', ['v5'], ['v5']], ['って', 'つ', ['v5'], ['v5']], ['って', 'る', ['v5'], ['v5']],
    ['いて', 'く', ['v5'], ['v5']], ['いで', 'ぐ', ['v5'], ['v5']],
    ['して', 'す', ['v5'], ['v5']], ['んで', 'ぬ', ['v5'], ['v5']],
    ['んで', 'ぶ', ['v5'], ['v5']], ['んで', 'む', ['v5'], ['v5']],
    ['して', 'する', ['vs'], ['vs']], ['きて', 'くる', ['vk'], ['vk']],
    ['くて', 'い', ['adj'], ['adj']],
    // 可能 / 被动 / 使役
    ['られる', 'る', ['v1'], ['v1']],
    ['える', 'う', ['v5'], ['v5']], ['ける', 'く', ['v5'], ['v5']],
    ['げる', 'ぐ', ['v5'], ['v5']], ['せる', 'す', ['v5'], ['v5']],
    ['てる', 'つ', ['v5'], ['v5']], ['ねる', 'ぬ', ['v5'], ['v5']],
    ['べる', 'ぶ', ['v5'], ['v5']], ['める', 'む', ['v5'], ['v5']],
    ['れる', 'る', ['v5'], ['v5']],
    ['れる', 'る', ['v1'], ['v1']],
    ['あれる', 'う', ['v5'], ['v5']], ['かれる', 'く', ['v5'], ['v5']],
    ['がれる', 'ぐ', ['v5'], ['v5']], ['される', 'す', ['v5'], ['v5']],
    ['たれる', 'つ', ['v5'], ['v5']], ['なれる', 'ぬ', ['v5'], ['v5']],
    ['ばれる', 'ぶ', ['v5'], ['v5']], ['まれる', 'む', ['v5'], ['v5']],
    ['られる', 'る', ['v5'], ['v5']],
    ['させる', 'る', ['v1'], ['v1']], ['わせる', 'う', ['v5'], ['v5']],
    ['かせる', 'く', ['v5'], ['v5']], ['がせる', 'ぐ', ['v5'], ['v5']],
    ['させる', 'す', ['v5'], ['v5']], ['たせる', 'つ', ['v5'], ['v5']],
    ['なせる', 'ぬ', ['v5'], ['v5']], ['ばせる', 'ぶ', ['v5'], ['v5']],
    ['ませる', 'む', ['v5'], ['v5']], ['らせる', 'る', ['v5'], ['v5']],
    ['させる', 'する', ['vs'], ['vs']], ['こさせる', 'くる', ['vk'], ['vk']],
    // 条件ば
    ['えば', 'う', ['v5'], ['v5']], ['けば', 'く', ['v5'], ['v5']],
    ['げば', 'ぐ', ['v5'], ['v5']], ['せば', 'す', ['v5'], ['v5']],
    ['てば', 'つ', ['v5'], ['v5']], ['ねば', 'ぬ', ['v5'], ['v5']],
    ['べば', 'ぶ', ['v5'], ['v5']], ['めば', 'む', ['v5'], ['v5']],
    ['れば', 'る', ['v5'], ['v5']], ['れば', 'る', ['v1'], ['v1']],
    ['すれば', 'する', ['vs'], ['vs']], ['くれば', 'くる', ['vk'], ['vk']],
    ['ければ', 'い', ['adj'], ['adj']],
    // 条件たら
    ['たら', 'る', ['v1'], ['v1']],
    ['ったら', 'う', ['v5'], ['v5']], ['ったら', 'つ', ['v5'], ['v5']], ['ったら', 'る', ['v5'], ['v5']],
    ['いたら', 'く', ['v5'], ['v5']], ['いだら', 'ぐ', ['v5'], ['v5']],
    ['したら', 'す', ['v5'], ['v5']], ['んだら', 'ぬ', ['v5'], ['v5']],
    ['んだら', 'ぶ', ['v5'], ['v5']], ['んだら', 'む', ['v5'], ['v5']],
    ['したら', 'する', ['vs'], ['vs']], ['きたら', 'くる', ['vk'], ['vk']],
    ['かったら', 'い', ['adj'], ['adj']],
    // 意志形
    ['よう', 'る', ['v1'], ['v1']],
    ['おう', 'う', ['v5'], ['v5']], ['こう', 'く', ['v5'], ['v5']],
    ['ごう', 'ぐ', ['v5'], ['v5']], ['そう', 'す', ['v5'], ['v5']],
    ['とう', 'つ', ['v5'], ['v5']], ['のう', 'ぬ', ['v5'], ['v5']],
    ['ぼう', 'ぶ', ['v5'], ['v5']], ['もう', 'む', ['v5'], ['v5']],
    ['ろう', 'る', ['v5'], ['v5']],
    ['しよう', 'する', ['vs'], ['vs']], ['こよう', 'くる', ['vk'], ['vk']],
    // 命令形
    ['ろ', 'る', ['v1'], ['v1']],
    ['え', 'う', ['v5'], ['v5']], ['け', 'く', ['v5'], ['v5']],
    ['げ', 'ぐ', ['v5'], ['v5']], ['せ', 'す', ['v5'], ['v5']],
    ['て', 'つ', ['v5'], ['v5']], ['ね', 'ぬ', ['v5'], ['v5']],
    ['べ', 'ぶ', ['v5'], ['v5']], ['め', 'む', ['v5'], ['v5']],
    ['れ', 'る', ['v5'], ['v5']],
    ['しろ', 'する', ['vs'], ['vs']], ['こい', 'くる', ['vk'], ['vk']],
    // 形容词副词化 / 过去否定
    ['く', 'い', ['adj'], ['adj']],
    ['くなかった', 'い', ['adj'], ['adj']],
    ['くありません', 'い', ['adj'], ['adj']],
    ['くありませんでした', 'い', ['adj'], ['adj']],
    ['かった', 'い', ['adj'], ['adj']]
  ].concat(
    conj({ v1: 'ました', u: 'いました', k: 'きました', g: 'ぎました', s: 'しました', t: 'ちました', n: 'にました', b: 'びました', m: 'みました', r: 'りました', vs: 'しました', vk: 'きました' }),
    conj({ v1: 'ませんでした', u: 'いませんでした', k: 'きませんでした', g: 'ぎませんでした', s: 'しませんでした', t: 'ちませんでした', n: 'にませんでした', b: 'びませんでした', m: 'みませんでした', r: 'りませんでした', vs: 'しませんでした', vk: 'きませんでした' }),
    conj({ v1: 'ている', u: 'っている', k: 'いている', g: 'いでいる', s: 'している', t: 'っている', n: 'んでいる', b: 'んでいる', m: 'んでいる', r: 'っている', vs: 'している', vk: 'きている' }),
    conj({ v1: 'てる', u: 'ってる', k: 'いてる', g: 'いでる', s: 'してる', t: 'ってる', n: 'んでる', b: 'んでる', m: 'んでる', r: 'ってる', vs: 'してる', vk: 'きてる' }),
    conj({ v1: 'ていた', u: 'っていた', k: 'いていた', g: 'いでいた', s: 'していた', t: 'っていた', n: 'んでいた', b: 'んでいた', m: 'んでいた', r: 'っていた', vs: 'していた', vk: 'きていた' }),
    conj({ v1: 'なかった', u: 'わなかった', k: 'かなかった', g: 'がなかった', s: 'さなかった', t: 'たなかった', n: 'ななかった', b: 'ばなかった', m: 'まなかった', r: 'らなかった', vs: 'しなかった', vk: 'こなかった' }),
    conj({ v1: 'たい', u: 'いたい', k: 'きたい', g: 'ぎたい', s: 'したい', t: 'ちたい', n: 'にたい', b: 'びたい', m: 'みたい', r: 'りたい', vs: 'したい', vk: 'きたい' }),
    conj({ v1: 'たくない', u: 'いたくない', k: 'きたくない', g: 'ぎたくない', s: 'したくない', t: 'ちたくない', n: 'にたくない', b: 'びたくない', m: 'みたくない', r: 'りたくない', vs: 'したくない', vk: 'きたくない' }),
    conj({ v1: 'ちゃう', u: 'っちゃう', k: 'いちゃう', g: 'いじゃう', s: 'しちゃう', t: 'っちゃう', n: 'んじゃう', b: 'んじゃう', m: 'んじゃう', r: 'っちゃう', vs: 'しちゃう', vk: 'きちゃう' }),
    conj({ v1: 'ません', u: 'いません', k: 'きません', g: 'ぎません', s: 'しません', t: 'ちません', n: 'にません', b: 'びません', m: 'みません', r: 'りません', vs: 'しません', vk: 'きません' }),
    conj({ v1: 'ましょう', u: 'いましょう', k: 'きましょう', g: 'ぎましょう', s: 'しましょう', t: 'ちましょう', n: 'にましょう', b: 'びましょう', m: 'みましょう', r: 'りましょう', vs: 'しましょう', vk: 'きましょう' }),
    // 愿望たい的敬体否定：たくありません → たい（再链式还原到词典形）。
    [['たくありません', 'たい', [''], ['']], ['いたくありません', 'いたい', [''], ['']],
     ['きたくありません', 'きたい', [''], ['']], ['ぎたくありません', 'ぎたい', [''], ['']],
     ['したくありません', 'したい', [''], ['']], ['ちたくありません', 'ちたい', [''], ['']],
     ['にたくありません', 'にたい', [''], ['']], ['びたくありません', 'びたい', [''], ['']],
     ['みたくありません', 'みたい', [''], ['']], ['りたくありません', 'りたい', [''], ['']]],
    // する 的被动 / 使役被动整词链（さ 行不规则，通用 す→さ 规则覆盖不到）。
    [['された', 'する', ['vs'], ['vs']], ['される', 'する', ['vs'], ['vs']],
     ['させられた', 'する', ['vs'], ['vs']], ['させられる', 'する', ['vs'], ['vs']],
     ['たかった', 'たい', [''], ['']]]
  );

  // 广度展开：返回 [{text, reasons:[…]}]，含原形。深度上限防爆炸。
  function deinflect(text) {
    const out = [];
    const seen = new Set();
    const start = { text: text, tags: [''], reasons: [] };
    const queue = [start];
    seen.add(text + '|');
    out.push({ text: text, reasons: [] });
    let guard = 0;
    while (queue.length && guard < 4000) {
      guard += 1;
      const node = queue.shift();
      if (node.reasons.length >= 6) continue;
      for (let i = 0; i < RULES.length; i += 1) {
        const rule = RULES[i];
        const suffixIn = rule[0]; const suffixOut = rule[1];
        // 允许全词替换（きた→くる / した→する）：活用词尾可以就是整个词。
        if (node.text.length < suffixIn.length) continue;
        if (!node.text.endsWith(suffixIn)) continue;
        // 词性相容：当前标签含 ''（任意）或与规则允许词性有交集。
        const ok = node.tags.some(function (tag) {
          return tag === '' || rule[2].indexOf(tag) >= 0 || rule[2].indexOf('') >= 0;
        });
        if (!ok) continue;
        const next = node.text.slice(0, node.text.length - suffixIn.length) + suffixOut;
        if (!next || next === node.text) continue;
        const key = next + '|' + rule[3].join(',');
        if (seen.has(key)) continue;
        seen.add(key);
        const reasons = node.reasons.concat([suffixIn + '→' + suffixOut]);
        out.push({ text: next, reasons: reasons });
        queue.push({ text: next, tags: rule[3], reasons: reasons });
      }
    }
    return out;
  }

  /* ---------------- 内置 N2 词典（懒加载词书） ---------------- */

  let builtinTask = null;
  let builtinIndex = null; // Map(term -> [entry])
  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      const s = document.createElement('script');
      s.src = src;
      s.onload = function () { resolve(); };
      s.onerror = function () { s.remove(); reject(new Error('词书加载失败')); };
      document.head.appendChild(s);
    });
  }
  function ensureBuiltin() {
    if (builtinIndex) return Promise.resolve(builtinIndex);
    if (builtinTask) return builtinTask;
    builtinTask = Promise.all([
      root.LangN2Vocab ? Promise.resolve() : loadScript('assets/lang-n2-vocab.js'),
      root.LangN2Kanji ? Promise.resolve() : loadScript('assets/lang-n2-kanji.js')
    ]).then(function () {
      const index = new Map();
      function add(term, entry) {
        if (!term) return;
        const list = index.get(term);
        if (list) list.push(entry); else index.set(term, [entry]);
      }
      const vocab = (root.LangN2Vocab && root.LangN2Vocab.vocab) || [];
      vocab.forEach(function (v) {
        const entry = {
          word: v.w, reading: v.r || '',
          defs: [v.zh].concat(v.en || []).filter(Boolean),
          pos: '', source: 'N2 词汇',
          ex: (v.ex || []).slice(0, 2).map(function (e) { return { ja: e.ja, zh: e.zh }; })
        };
        add(v.w, entry);
        (v.alt || []).forEach(function (alt) { if (alt !== v.w) add(alt, entry); });
        if (v.r && v.r !== v.w) add(v.r, entry);
      });
      const kanji = (root.LangN2Kanji && root.LangN2Kanji.kanji) || [];
      kanji.forEach(function (k) {
        add(k.ch, {
          word: k.ch, reading: (k.on || []).concat(k.kun || []).join('・'),
          defs: [k.zh].concat(k.en || []).filter(Boolean),
          pos: '汉字', source: 'N2 汉字', ex: []
        });
      });
      builtinIndex = index;
      return index;
    }).catch(function (err) {
      builtinTask = null;
      throw err;
    });
    return builtinTask;
  }

  /* ---------------- Yomitan 词典导入与索引 ---------------- */

  const yomitanIndexes = new Map(); // hash -> Map(term -> [entry])
  const yomitanTasks = new Map();

  function loadZipModule() {
    return import('./vendor/foliate-js/vendor/zip.js').then(function (mod) {
      mod.configure({ useWebWorkers: false });
      return mod;
    });
  }

  // 解析 Yomitan term_bank：[expression, reading, defTags, rules, score, glossary[], seq, termTags]
  function indexTermBank(rows, dictName, index) {
    rows.forEach(function (row) {
      if (!Array.isArray(row) || row.length < 6) return;
      const word = String(row[0] || '');
      const reading = String(row[1] || '');
      const rules = String(row[3] || '');
      const glossary = Array.isArray(row[5]) ? row[5] : [];
      if (!word) return;
      const defs = glossary.map(function (g) {
        if (typeof g === 'string') return g;
        if (g && typeof g === 'object') {
          // 结构化释义（structured-content）取文本
          if (typeof g.text === 'string') return g.text;
          if (Array.isArray(g.content)) return g.content.map(function (c) { return typeof c === 'string' ? c : (c && c.text) || ''; }).join('');
        }
        return '';
      }).filter(Boolean);
      if (!defs.length) return;
      const entry = { word: word, reading: reading, defs: defs, pos: rules, source: dictName, ex: [] };
      const list = index.get(word);
      if (list) list.push(entry); else index.set(word, [entry]);
      if (reading && reading !== word) {
        const rl = index.get(reading);
        if (rl) rl.push(entry); else index.set(reading, [entry]);
      }
    });
  }

  async function buildYomitanIndex(hash, name) {
    if (yomitanIndexes.has(hash)) return yomitanIndexes.get(hash);
    if (yomitanTasks.has(hash)) return yomitanTasks.get(hash);
    const task = (async function () {
      const bytes = await root.BookLocal.readFile(hash + '.zip');
      if (!bytes) throw new Error('词典文件缺失，请重新导入');
      const mod = await loadZipModule();
      const reader = new mod.ZipReader(new mod.BlobReader(new Blob([bytes])));
      const entries = await reader.getEntries();
      const index = new Map();
      for (let i = 0; i < entries.length; i += 1) {
        const entry = entries[i];
        if (!/term_bank_\d+\.json$/.test(entry.filename)) continue;
        const text = await entry.getData(new mod.TextWriter());
        let rows = null;
        try { rows = JSON.parse(text); } catch (err) { continue; }
        if (Array.isArray(rows)) indexTermBank(rows, name, index);
      }
      await reader.close();
      yomitanIndexes.set(hash, index);
      return index;
    })();
    yomitanTasks.set(hash, task);
    task.catch(function () { yomitanTasks.delete(hash); });
    return task;
  }

  // 导入 Yomitan zip：校验含 term_bank → 存库 → 登记 data.dicts。
  async function importYomitan(file) {
    if (!root.BookLocal) throw new Error('存储未就绪');
    const bytes = new Uint8Array(await file.arrayBuffer());
    const mod = await loadZipModule();
    const reader = new mod.ZipReader(new mod.BlobReader(new Blob([bytes])));
    const entries = await reader.getEntries();
    const banks = entries.filter(function (e) { return /term_bank_\d+\.json$/.test(e.filename); });
    if (!banks.length) {
      await reader.close();
      throw new Error('不是 Yomitan 词典（缺少 term_bank_*.json）');
    }
    // 读 index.json 取词典名（可选）
    let name = file.name.replace(/\.zip$/i, '');
    const idxEntry = entries.filter(function (e) { return /(^|\/)index\.json$/.test(e.filename); })[0];
    if (idxEntry) {
      try {
        const meta = JSON.parse(await idxEntry.getData(new mod.TextWriter()));
        if (meta && meta.title) name = String(meta.title);
      } catch (err) { /* 用文件名兜底 */ }
    }
    // 统计词条数（抽样首个 bank 的行数 × bank 数，避免全量解析拖慢导入）
    let entriesCount = 0;
    try {
      const sample = JSON.parse(await banks[0].getData(new mod.TextWriter()));
      if (Array.isArray(sample)) entriesCount = sample.length * banks.length;
    } catch (err) { entriesCount = banks.length; }
    await reader.close();
    const hash = (await cfg.hash(bytes)).slice(0, 16);
    const d = data();
    if (d && d.dicts.some(function (x) { return x.hash === hash; })) {
      return { dup: true, hash: hash, name: name };
    }
    await root.BookLocal.saveFile(hash + '.zip', bytes, 'application/zip');
    if (d) {
      d.dicts.push({
        name: root.FushiRecord.lineText(name, 100), hash: hash,
        entries: entriesCount, added: root.FushiRecord.dayKey(Date.now())
      });
      changed();
    }
    return { dup: false, hash: hash, name: name, entries: entriesCount };
  }

  function removeDict(hash) {
    const d = data();
    if (!d) return;
    d.dicts = d.dicts.filter(function (x) { return x.hash !== hash; });
    yomitanIndexes.delete(hash);
    yomitanTasks.delete(hash);
    changed();
    if (root.BookLocal) root.BookLocal.deleteFile(hash + '.zip').catch(function () { /* 忽略 */ });
  }

  /* ---------------- 查词 ---------------- */

  // 返回 { query, candidates:[{text, reasons}], results:[entry…] }，去重合并释义。
  async function lookup(text) {
    const query = String(text || '').trim();
    if (!query) return { query: '', candidates: [], results: [] };
    const candidates = deinflect(query);
    const indexes = [await ensureBuiltin()];
    const d = data();
    if (d && d.dicts.length) {
      for (let i = 0; i < d.dicts.length; i += 1) {
        try {
          indexes.push(await buildYomitanIndex(d.dicts[i].hash, d.dicts[i].name));
        } catch (err) { /* 单个词典失败不拦查词 */ }
      }
    }
    const results = [];
    const seenEntry = new Set();
    // 原形优先，其次还原形；每个候选命中即收录。
    for (let c = 0; c < candidates.length; c += 1) {
      const cand = candidates[c];
      for (let k = 0; k < indexes.length; k += 1) {
        const hits = indexes[k].get(cand.text);
        if (!hits) continue;
        hits.forEach(function (entry) {
          const key = entry.source + '|' + entry.word + '|' + entry.reading + '|' + entry.defs.join('/');
          if (seenEntry.has(key)) return;
          seenEntry.add(key);
          results.push(Object.assign({}, entry, {
            matched: cand.text, reasons: cand.reasons
          }));
        });
      }
      if (results.length >= 24) break;
    }
    return { query: query, candidates: candidates, results: results.slice(0, 24) };
  }

  /* ---------------- 查词弹窗 ---------------- */

  let popup = null;
  let popupToken = 0;

  function closePopup() {
    popupToken += 1;
    if (popup) { popup.remove(); popup = null; }
  }
  function isPopupOpen() { return !!popup; }

  // ctx: { text, sentence, source, x, y, onMine }
  async function openPopup(ctx) {
    closePopup();
    const token = popupToken;
    const layer = document.createElement('div');
    layer.className = 'fushi-pop';
    layer.setAttribute('role', 'dialog');
    layer.setAttribute('aria-label', '查词');
    layer.innerHTML =
      '<div class="fushi-pop-head">' +
      '<span class="fushi-pop-query">' + esc(ctx.text) + '</span>' +
      '<span class="fushi-pop-tools">' +
      '<button type="button" class="fushi-pop-tool" data-pop-fav aria-label="收藏这个词" aria-pressed="false">☆</button>' +
      '<button type="button" class="fushi-pop-tool" data-pop-speak aria-label="朗读">🔊</button>' +
      '<button type="button" class="fushi-pop-close" aria-label="关闭查词">×</button>' +
      '</span></div>' +
      '<div class="fushi-pop-body"><p class="fushi-pop-loading">查询中…</p></div>';
    document.body.appendChild(layer);
    popup = layer;
    // 定位：给定点附近，避开视口边缘。
    const rect = layer.getBoundingClientRect();
    let left = (ctx.x || 40) + 8;
    let top = (ctx.y || 40) + 8;
    if (left + rect.width > window.innerWidth - 12) left = Math.max(12, window.innerWidth - rect.width - 12);
    if (top + rect.height > window.innerHeight - 12) top = Math.max(12, (ctx.y || 40) - rect.height - 8);
    layer.style.left = left + 'px';
    layer.style.top = top + 'px';
    layer.querySelector('.fushi-pop-close').addEventListener('click', closePopup);
    // ☆ 收藏（原版查词弹窗收藏词，随 MD 同步）。
    const favBtn = layer.querySelector('[data-pop-fav]');
    function paintFav() {
      const on = root.FushiSrs && root.FushiSrs.isFav && root.FushiSrs.isFav(ctx.text);
      favBtn.textContent = on ? '★' : '☆';
      favBtn.classList.toggle('is-on', !!on);
      favBtn.setAttribute('aria-pressed', String(!!on));
    }
    paintFav();
    favBtn.addEventListener('click', function () {
      if (!root.FushiSrs || !root.FushiSrs.toggleFav) return;
      const on = root.FushiSrs.toggleFav(ctx.text, '');
      paintFav();
      notice(on ? '已收藏「' + ctx.text + '」' : '已取消收藏');
    });
    layer.querySelector('[data-pop-speak]').addEventListener('click', function () { speak(ctx.text); });

    let res;
    try { res = await lookup(ctx.text); }
    catch (err) {
      if (token !== popupToken) return;
      layer.querySelector('.fushi-pop-body').innerHTML =
        '<p class="fushi-pop-empty">查词失败：' + esc(err.message || '词典不可用') + '</p>';
      return;
    }
    if (token !== popupToken) return;
    const body = layer.querySelector('.fushi-pop-body');
    if (!res.results.length) {
      body.innerHTML = '<p class="fushi-pop-empty">未收录「' + esc(ctx.text) + '」。' +
        '可在设置导入 Yomitan 词典扩充词库。</p>' +
        (ctx.sentence ? '<p class="fushi-pop-sentence">' + esc(ctx.sentence) + '</p>' : '');
      wireMine(body, ctx, null);
      return;
    }
    let html = '';
    res.results.forEach(function (entry, i) {
      html += '<div class="fushi-pop-entry" data-i="' + i + '">' +
        '<div class="fushi-pop-word"><b>' + esc(entry.word) + '</b>' +
        (entry.reading && entry.reading !== entry.word ? '<span class="fushi-pop-reading">' + esc(entry.reading) + '</span>' : '') +
        '<button type="button" class="fushi-pop-speak" data-speak="' + esc(entry.word) + '" aria-label="朗读">🔊</button>' +
        '</div>' +
        (entry.reasons && entry.reasons.length ? '<div class="fushi-pop-chain">' +
          entry.reasons.map(function (reason) { return '<span>' + esc(reason) + '</span>'; }).join('') + '</div>' : '') +
        '<ul class="fushi-pop-defs">' + entry.defs.slice(0, 6).map(function (def) {
          return '<li>' + esc(def) + '</li>';
        }).join('') + '</ul>' +
        (entry.ex && entry.ex.length ? '<p class="fushi-pop-ex">' + esc(entry.ex[0].ja) +
          (entry.ex[0].zh ? '<span>' + esc(entry.ex[0].zh) + '</span>' : '') + '</p>' : '') +
        '<div class="fushi-pop-meta"><span class="fushi-pop-src-tag">' + esc(entry.source) + '</span>' +
        '<button type="button" class="btn btn-sm btn-primary" data-mine="' + i + '">＋ 制卡</button></div>' +
        '</div>';
    });
    if (ctx.sentence) html += '<p class="fushi-pop-sentence">' + esc(ctx.sentence) + '</p>';
    body.innerHTML = html;
    body.querySelectorAll('[data-speak]').forEach(function (btn) {
      btn.addEventListener('click', function () { speak(btn.getAttribute('data-speak')); });
    });
    body.querySelectorAll('[data-mine]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        const entry = res.results[Number(btn.getAttribute('data-mine'))];
        mineEntry(entry, ctx);
      });
    });
    wireMine(body, ctx, res.results[0]);
  }

  function wireMine(body, ctx, firstEntry) {
    // 未命中时也允许把整句制卡（词留空，用户复习时自填）。
    if (body.querySelector('[data-mine]')) return;
    const bar = document.createElement('div');
    bar.className = 'fushi-pop-meta';
    bar.innerHTML = '<span></span><button type="button" class="btn btn-sm" data-mine-sentence>＋ 整句制卡</button>';
    body.appendChild(bar);
    bar.querySelector('[data-mine-sentence]').addEventListener('click', function () {
      mineEntry(firstEntry || { word: ctx.text, reading: '', defs: [] }, ctx);
    });
  }

  function mineEntry(entry, ctx) {
    if (root.FushiSrs && root.FushiSrs.mine) {
      root.FushiSrs.mine({
        word: entry.word, reading: entry.reading,
        defs: entry.defs, sentence: ctx.sentence || '',
        source: ctx.source || entry.source || ''
      });
    }
    closePopup();
  }

  /* ---------------- TTS 发音 ---------------- */

  function speak(text) {
    if (!text || !root.speechSynthesis) { notice('当前环境不支持语音朗读', true); return; }
    try {
      root.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance(text);
      utter.lang = 'ja-JP';
      utter.rate = 0.9;
      const voices = root.speechSynthesis.getVoices();
      const ja = voices.filter(function (v) { return /^ja/i.test(v.lang); })[0];
      if (ja) utter.voice = ja;
      root.speechSynthesis.speak(utter);
    } catch (err) { notice('朗读失败', true); }
  }

  /* ---------------- 设置栏目（词典管理） ---------------- */

  function renderSettingsPanel(container) {
    const d = data() || { dicts: [] };
    function dictRows() {
      if (!d.dicts.length) return '<p class="settings-hint">还没有导入词典。内置 N2 词汇 / 汉字已可查词；导入 Yomitan 格式词典（如 JMdict）可大幅扩充。</p>';
      return d.dicts.map(function (x) {
        return '<div class="np-set-row"><span><b>' + esc(x.name) + '</b>' +
          '<small>' + (x.entries ? x.entries.toLocaleString() + ' 词条 · ' : '') + (x.added || '') + '</small></span>' +
          '<button type="button" class="btn btn-sm" data-dict-del="' + esc(x.hash) + '">删除</button></div>';
      }).join('');
    }
    container.innerHTML =
      '<section class="settings-section">' +
      '<h3>词典</h3>' +
      '<div data-fushi-dicts>' + dictRows() + '</div>' +
      '<div class="settings-actions">' +
      '<button type="button" class="btn btn-sm btn-primary" data-fushi-dict-import>导入 Yomitan 词典</button>' +
      '<input type="file" accept=".zip,application/zip" data-fushi-dict-file hidden>' +
      '</div>' +
      '<p class="settings-status" data-fushi-dict-status role="status" aria-live="polite"></p>' +
      '<p class="settings-hint">支持 Yomitan / Yomichan 格式 zip（含 term_bank_*.json）。词典文件存本机书籍库，词条清单随日历 MD 同步；换设备需重新导入词典文件。查词时自动做日语词形还原。</p>' +
      '</section>';
    const fileInput = container.querySelector('[data-fushi-dict-file]');
    const status = container.querySelector('[data-fushi-dict-status]');
    container.querySelector('[data-fushi-dict-import]').addEventListener('click', function () { fileInput.click(); });
    fileInput.addEventListener('change', async function () {
      const file = fileInput.files && fileInput.files[0];
      fileInput.value = '';
      if (!file) return;
      status.textContent = '正在导入 ' + file.name + '…';
      try {
        const res = await importYomitan(file);
        status.textContent = res.dup ? '该词典已导入过' : '已导入「' + res.name + '」';
        container.querySelector('[data-fushi-dicts]').innerHTML = dictRows();
        wireDel();
      } catch (err) {
        status.textContent = '导入失败：' + (err.message || '未知错误');
      }
    });
    function wireDel() {
      container.querySelectorAll('[data-dict-del]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          const hash = btn.getAttribute('data-dict-del');
          if (!root.confirm('删除该词典？词条清单与本机词典文件都会移除。')) return;
          removeDict(hash);
          container.querySelector('[data-fushi-dicts]').innerHTML = dictRows();
          wireDel();
        });
      });
    }
    wireDel();
    return null;
  }

  return {
    configure: configure,
    deinflect: deinflect,
    lookup: lookup,
    importYomitan: importYomitan,
    removeDict: removeDict,
    openPopup: openPopup,
    closePopup: closePopup,
    isPopupOpen: isPopupOpen,
    speak: speak,
    renderSettingsPanel: renderSettingsPanel
  };
});
