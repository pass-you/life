/* 食谱收藏：同一道菜的认定 + Markdown 行格式（解析 / 生成）。
 *
 * 在线条目：TheMealDB 是 1–9 位稳定数字；天聚中餐源（可选）是 tian-<数字>，
 * 与 TheMealDB 数字 id 永不冲突，同一道菜靠 id 认定；
 * 没有 id 的旧行按菜名（忽略大小写与多余空白）认定。
 * 自建食谱（「我的食谱」）用 my- 前缀 id，只按 id 认定，绝不与在线条目
 * 按菜名合并；完整内容写在 `## 我的食谱` 章节（### 每道菜一块，见
 * parseMyRecipes / buildMyRecipeLines），想做 / 做过收藏行里只存索引。
 *
 * 一行示例：
 *   - Beef Lo Mein · meal=52952 · 2026-12-08 · https://… · 国家=中国 · 分类=牛肉
 * 尾部可选字段从后往前剥离，菜名里带「·」在写入时会被替换成空格。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.MealRecord = api;
})(typeof window !== 'undefined' ? window : null, function () {
  'use strict';

  // 在线条目：TheMealDB 1–9 位数字 / 天聚 tian-<数字>；自建食谱 my- + 小写字母数字。
  const MEAL_ID_RE = /^(?:\d{1,9}|tian-\d{1,9}|my-[0-9a-z]{1,12})$/;
  // 本地附件封面：<MD名>.assets/<sha256前16位>.<ext>，与日记图片同一套外置引用。
  const ASSET_COVER_RE = /^[^/\\\s]+\.assets\/[0-9a-f]{16}\.(?:png|jpe?g|gif|webp|bmp|svg|avif|ico)$/i;

  function textKey(value) {
    return String(value || '').replace(/\s+/g, ' ').trim().toLowerCase();
  }

  function coverOk(value) {
    return /^https?:\/\//.test(value) || ASSET_COVER_RE.test(value) || /^data:image\//i.test(value);
  }

  function mealIdOf(item) {
    const id = item && typeof item.id === 'string' ? item.id.trim() : '';
    return MEAL_ID_RE.test(id) ? id : '';
  }

  function isMyMealId(id) {
    return /^my-[0-9a-z]{1,12}$/.test(String(id || '').trim());
  }

  function myRecipeId() {
    return 'my-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  }

  function mealKeyOf(item) {
    if (!item) return '';
    const id = mealIdOf(item);
    if (id) return 'id:' + id;
    const title = textKey(item.title);
    return title ? 'title:' + title : '';
  }

  function sameMeal(a, b) {
    if (!a || !b) return false;
    const idA = mealIdOf(a);
    const idB = mealIdOf(b);
    // 自建食谱与在线条目是两本账：同名菜也不互相合并、不互相覆盖。
    if (isMyMealId(idA) !== isMyMealId(idB)) return false;
    if (idA && idB) return idA === idB;
    const titleA = textKey(a.title);
    const titleB = textKey(b.title);
    return !!titleA && titleA === titleB;
  }

  // 合并同一道菜的两条记录：保留更完整的一条，另一条只用来补空缺。
  function mergeMeal(target, source) {
    if (!target || !source || !sameMeal(target, source)) return false;
    let changed = false;
    if (!mealIdOf(target) && mealIdOf(source)) {
      target.id = source.id;
      changed = true;
    }
    ['title', 'area', 'category', 'cover', 'tips'].forEach(function (field) {
      if (!target[field] && source[field]) {
        target[field] = source[field];
        changed = true;
      }
    });
    ['ingredients', 'steps', 'photos'].forEach(function (field) {
      const has = Array.isArray(target[field]) && target[field].length;
      if (!has && Array.isArray(source[field]) && source[field].length) {
        target[field] = source[field];
        changed = true;
      }
    });
    // 收藏日期保留更早的一条：那是第一次标记的时间。
    if (source.added && (!target.added || source.added < target.added)) {
      target.added = source.added;
      changed = true;
    }
    return changed;
  }

  // 与 uniqueFilms 同一套索引收敛：id / 归一化菜名建索引，近似 O(n)。
  // 保留条目对象引用不变（渲染层直接引用清单条目），只在合并时改字段。
  function buildMealIndex() {
    const byId = new Map();
    const byTitle = new Map();
    function register(kept) {
      const id = mealIdOf(kept);
      if (id && !byId.has(id)) byId.set(id, kept);
      const title = textKey(kept.title);
      if (title) {
        if (!byTitle.has(title)) byTitle.set(title, []);
        const bucket = byTitle.get(title);
        if (bucket.indexOf(kept) < 0) bucket.push(kept);
      }
    }
    function find(entry, exclude) {
      if (!entry) return null;
      const id = mealIdOf(entry);
      const idHit = id ? byId.get(id) : null;
      if (idHit && idHit !== entry && idHit !== exclude) return idHit;
      const title = textKey(entry.title);
      const bucket = title ? (byTitle.get(title) || []) : [];
      for (let j = 0; j < bucket.length; j += 1) {
        const kept = bucket[j];
        if (kept === entry || kept === exclude) continue;
        if (sameMeal(kept, entry)) return kept;
      }
      return null;
    }
    return { register: register, find: find };
  }

  function uniqueMeals(list) {
    const out = [];
    const index = buildMealIndex();
    (Array.isArray(list) ? list : []).forEach(function (item) {
      if (!item || (!item.title && !mealIdOf(item))) return;
      const hit = index.find(item);
      if (hit) {
        mergeMeal(hit, item);
        // 合并可能补出 id：重挂索引，后续同 id 行直接命中。
        index.register(hit);
        return;
      }
      out.push(item);
      index.register(item);
    });
    return out;
  }

  // 就地合并一份清单里的重复条目：直接改传入数组、不复制条目对象。
  // 单趟即收敛：命中即合并进首条，后续条目总能命中同一首条（与 uniqueMeals 同语义）。
  function dedupeMealsInPlace(list) {
    if (!Array.isArray(list) || list.length < 2) return 0;
    const index = buildMealIndex();
    const kept = [];
    let removed = 0;
    for (let i = 0; i < list.length; i += 1) {
      const entry = list[i];
      if (!entry) continue;
      const hit = index.find(entry);
      if (hit) {
        mergeMeal(hit, entry);
        index.register(hit);
        removed += 1;
      } else {
        kept.push(entry);
        index.register(entry);
      }
    }
    if (removed) {
      list.length = 0;
      for (let i = 0; i < kept.length; i += 1) list.push(kept[i]);
    }
    return removed;
  }

  // 跨清单合并（做过优先）：source 里与 target 同菜的条目就地合并并从 source 删除。
  function absorbMeals(target, source) {
    if (!Array.isArray(target) || !Array.isArray(source) || !source.length) return 0;
    const index = buildMealIndex();
    target.forEach(function (entry) { if (entry) index.register(entry); });
    let removed = 0;
    const kept = [];
    for (let i = 0; i < source.length; i += 1) {
      const entry = source[i];
      const hit = entry ? index.find(entry) : null;
      if (hit) {
        mergeMeal(hit, entry);
        index.register(hit);
        removed += 1;
      } else if (entry) {
        kept.push(entry);
      }
    }
    if (removed) {
      source.length = 0;
      for (let i = 0; i < kept.length; i += 1) source.push(kept[i]);
    }
    return removed;
  }

  function oneLine(value) {
    return String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  }

  function normalizeIngredients(list) {
    return (Array.isArray(list) ? list : []).map(function (row) {
      return {
        name: oneLine(row && row.name),
        measure: oneLine(row && row.measure)
      };
    }).filter(function (row) { return !!row.name; });
  }

  function normalizeSteps(list) {
    return (Array.isArray(list) ? list : []).map(oneLine).filter(Boolean);
  }

  function normalizePhotos(list) {
    return (Array.isArray(list) ? list : []).map(function (value) {
      return typeof value === 'string' ? value.trim() : '';
    }).filter(coverOk);
  }

  function normalizeMealItem(item) {
    const raw = item && typeof item === 'object' ? item : {};
    const title = oneLine(raw.title);
    const id = typeof raw.id === 'string' && MEAL_ID_RE.test(raw.id.trim()) ? raw.id.trim() : '';
    const coverRaw = typeof raw.cover === 'string' ? raw.cover.trim() : '';
    const cover = coverOk(coverRaw) ? coverRaw : '';
    const added = /^\d{4}-\d{2}-\d{2}$/.test(raw.added || '') ? raw.added : '';
    const area = oneLine(raw.area);
    const category = oneLine(raw.category);
    return {
      id: id, title: title, area: area, category: category, cover: cover, added: added,
      ingredients: normalizeIngredients(raw.ingredients),
      steps: normalizeSteps(raw.steps),
      photos: normalizePhotos(raw.photos),
      tips: typeof raw.tips === 'string' ? raw.tips.replace(/\r\n?/g, '\n').trim() : ''
    };
  }

  function parseMealLine(line, fallbackDate) {
    const text = String(line || '').replace(/^\s*-\s*/, '').replace(/\s+$/, '');
    if (!text) return null;
    // 计划章节的结构行（- 开始：… / - 阶段：…）不是食谱：污染文件导入时从源头拒收。
    if (/^(开始|结束|状态|阶段)：/.test(text)) return null;
    let parts = text.split(/\s+·\s+/).map(function (part) { return part.trim(); });
    const item = { title: '', id: '', area: '', category: '', cover: '', added: fallbackDate || '' };
    for (let index = parts.length - 1; index >= 0; index -= 1) {
      const tagged = /^(国家|分类|meal)=(.+)$/.exec(parts[index]);
      if (!tagged) continue;
      if (tagged[1] === 'meal') {
        if (MEAL_ID_RE.test(tagged[2].trim())) {
          item.id = tagged[2].trim();
        }
      } else if (tagged[1] === '国家') {
        item.area = tagged[2].trim();
      } else {
        item.category = tagged[2].trim();
      }
      parts.splice(index, 1);
    }
    if (parts.length > 1 && coverOk(parts[parts.length - 1]) &&
        !/^\d{4}-\d{2}-\d{2}$/.test(parts[parts.length - 1])) {
      item.cover = parts.pop();
    }
    if (parts.length > 1 && /^\d{4}-\d{2}-\d{2}$/.test(parts[parts.length - 1])) item.added = parts.pop();
    if (parts.length > 1 && MEAL_ID_RE.test(parts[parts.length - 1]) && !item.id) {
      item.id = parts.pop();
    }
    item.title = parts.join(' · ').trim();
    if (!item.title) return null;
    return normalizeMealItem(item);
  }

  function parseMealLines(value) {
    const items = [];
    String(value || '').split('\n').forEach(function (line) {
      if (!/^\s*-/.test(line)) return;
      const item = parseMealLine(line, '');
      if (item) items.push(item);
    });
    return items;
  }

  function mealRecordLine(item) {
    const title = String(item.title || '').replace(/\s*·\s*/g, ' ').replace(/\s+/g, ' ').trim();
    const bits = [title];
    if (item.id) bits.push('meal=' + item.id);
    if (item.added) bits.push(item.added);
    if (item.cover) bits.push(item.cover);
    if (item.area) bits.push('国家=' + item.area);
    if (item.category) bits.push('分类=' + item.category);
    return '- ' + bits.join(' · ');
  }

  /* ---------------- 我的食谱：章节块格式 ----------------
   *
   * ### 菜名 · meal=my-xxxx · 2026-12-08 · 国家=中国 · 分类=荤菜
   * - 封面：<附件引用 / http / dataURL>
   * - 食材：
   *   - 五花肉 · 500g
   * - 做法：
   *   1. 切块焯水
   * - 照片：
   *   - <附件引用>
   * - 小贴士：
   *   自由文本（可多行）
   */

  // 正文行以 # / \ 开头时转义，避免被 MD 结构解析当作标题（与日记字段同一套口径）。
  function escapeBlockLine(line) {
    return /^[#\\]/.test(line) ? '\\' + line : line;
  }

  function unescapeBlockLine(line) {
    return /^\\[#\\]/.test(line) ? line.slice(1) : line;
  }

  function parseMyRecipeHeading(text) {
    let parts = String(text || '').split(/\s+·\s+/).map(function (part) { return part.trim(); });
    const item = {
      title: '', id: '', area: '', category: '', cover: '', added: '',
      ingredients: [], steps: [], photos: [], tips: []
    };
    for (let index = parts.length - 1; index >= 0; index -= 1) {
      const tagged = /^(国家|分类|meal)=(.+)$/.exec(parts[index]);
      if (!tagged) continue;
      if (tagged[1] === 'meal') {
        if (isMyMealId(tagged[2])) item.id = tagged[2].trim();
      } else if (tagged[1] === '国家') {
        item.area = tagged[2].trim();
      } else {
        item.category = tagged[2].trim();
      }
      parts.splice(index, 1);
    }
    if (parts.length > 1 && /^\d{4}-\d{2}-\d{2}$/.test(parts[parts.length - 1])) item.added = parts.pop();
    item.title = parts.join(' · ').trim();
    return item.title ? item : null;
  }

  function parseMyRecipes(lines) {
    const out = [];
    let current = null;
    let field = '';

    function flush() {
      if (!current) return;
      current.tips = current.tips.join('\n').replace(/\n+$/, '');
      out.push(normalizeMyRecipe(current));
      current = null;
      field = '';
    }

    (Array.isArray(lines) ? lines : []).forEach(function (line) {
      let match = /^###\s+(.+?)\s*$/.exec(line);
      if (match) {
        flush();
        current = parseMyRecipeHeading(match[1]);
        return;
      }
      if (!current) return;
      match = /^-\s*封面：\s*(\S+)\s*$/.exec(line);
      if (match) { current.cover = match[1]; field = ''; return; }
      if (/^-\s*食材：\s*$/.test(line)) { field = 'ingredients'; return; }
      if (/^-\s*做法：\s*$/.test(line)) { field = 'steps'; return; }
      if (/^-\s*照片：\s*$/.test(line)) { field = 'photos'; return; }
      match = /^-\s*小贴士：\s*(.*)$/.exec(line);
      if (match) {
        field = 'tips';
        if (match[1].trim()) current.tips.push(match[1]);
        return;
      }
      if (field === 'ingredients') {
        match = /^\s*-\s+(.+?)\s*$/.exec(line);
        if (match) {
          const bits = match[1].split(/\s+·\s+/);
          const name = bits.shift().trim();
          if (name) current.ingredients.push({ name: name, measure: bits.join(' · ').trim() });
          return;
        }
        if (!line.trim()) return;
        field = '';
        return;
      }
      if (field === 'steps') {
        match = /^\s*(?:\d+[.)]|-)\s+(.+?)\s*$/.exec(line);
        if (match) { current.steps.push(match[1]); return; }
        if (!line.trim()) return;
        field = '';
        return;
      }
      if (field === 'photos') {
        match = /^\s*-\s+(\S+)\s*$/.exec(line);
        if (match) { current.photos.push(match[1]); return; }
        if (!line.trim()) return;
        field = '';
        return;
      }
      if (field === 'tips') {
        current.tips.push(unescapeBlockLine(line.replace(/^ {1,2}/, '')));
      }
    });
    flush();
    return uniqueMyRecipes(out);
  }

  function normalizeMyRecipe(item) {
    const recipe = normalizeMealItem(item);
    if (!isMyMealId(recipe.id)) recipe.id = myRecipeId();
    return recipe;
  }

  function uniqueMyRecipes(list) {
    const out = [];
    const byId = new Map();
    (Array.isArray(list) ? list : []).forEach(function (item) {
      if (!item || !item.title) return;
      const recipe = normalizeMyRecipe(item);
      const kept = byId.get(recipe.id);
      if (!kept) {
        byId.set(recipe.id, recipe);
        out.push(recipe);
        return;
      }
      // 同 id 两块（污染 / 手工复制）：保留内容更完整的一块，创建日期取更早。
      const richer = recipe.steps.length > kept.steps.length ? recipe : kept;
      mergeMeal(richer, richer === recipe ? kept : recipe);
      if (richer !== kept) {
        out[out.indexOf(kept)] = richer;
        byId.set(recipe.id, richer);
      }
    });
    return out;
  }

  function buildMyRecipeLines(list) {
    const lines = [];
    uniqueMyRecipes(list).forEach(function (item) {
      if (!item.title) return;
      const title = item.title.replace(/\s*·\s*/g, ' ').replace(/\s+/g, ' ').trim();
      const bits = [title, 'meal=' + item.id];
      if (item.added) bits.push(item.added);
      if (item.area) bits.push('国家=' + item.area.replace(/\s*·\s*/g, ' '));
      if (item.category) bits.push('分类=' + item.category.replace(/\s*·\s*/g, ' '));
      lines.push('### ' + bits.join(' · '));
      if (item.cover) lines.push('- 封面：' + item.cover);
      if (item.ingredients.length) {
        lines.push('- 食材：');
        item.ingredients.forEach(function (row) {
          const name = row.name.replace(/\s*·\s*/g, ' ').replace(/\s+/g, ' ').trim();
          const measure = String(row.measure || '').replace(/\s*·\s*/g, ' ').replace(/\s+/g, ' ').trim();
          lines.push('  - ' + name + (measure ? ' · ' + measure : ''));
        });
      }
      if (item.steps.length) {
        lines.push('- 做法：');
        item.steps.forEach(function (step, index) {
          lines.push('  ' + (index + 1) + '. ' + step.replace(/\s+/g, ' ').trim());
        });
      }
      if (item.photos.length) {
        lines.push('- 照片：');
        item.photos.forEach(function (ref) { lines.push('  - ' + ref); });
      }
      if (item.tips) {
        lines.push('- 小贴士：');
        item.tips.split('\n').forEach(function (line) {
          lines.push('  ' + escapeBlockLine(line));
        });
      }
      lines.push('');
    });
    return lines;
  }

  return {
    sameMeal: sameMeal,
    mergeMeal: mergeMeal,
    uniqueMeals: uniqueMeals,
    dedupeMealsInPlace: dedupeMealsInPlace,
    absorbMeals: absorbMeals,
    mealKeyOf: mealKeyOf,
    normalizeMealItem: normalizeMealItem,
    parseMealLine: parseMealLine,
    parseMealLines: parseMealLines,
    mealRecordLine: mealRecordLine,
    isMyMealId: isMyMealId,
    myRecipeId: myRecipeId,
    normalizeMyRecipe: normalizeMyRecipe,
    uniqueMyRecipes: uniqueMyRecipes,
    parseMyRecipes: parseMyRecipes,
    buildMyRecipeLines: buildMyRecipeLines
  };
});
