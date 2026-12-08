/* 食谱收藏：同一道菜的认定 + Markdown 行格式（解析 / 生成）。
 *
 * 食谱库只有一个（TheMealDB），条目 id 是稳定数字，同一道菜靠 id 认定；
 * 没有 id 的旧行按菜名（忽略大小写与多余空白）认定。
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

  function textKey(value) {
    return String(value || '').replace(/\s+/g, ' ').trim().toLowerCase();
  }

  function mealIdOf(item) {
    const id = item && typeof item.id === 'string' ? item.id.trim() : '';
    return /^\d{1,9}$/.test(id) ? id : '';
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
    ['title', 'area', 'category', 'cover'].forEach(function (field) {
      if (!target[field] && source[field]) {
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

  function uniqueMeals(list) {
    const out = [];
    (Array.isArray(list) ? list : []).forEach(function (item) {
      if (!item || (!item.title && !mealIdOf(item))) return;
      const hit = out.filter(function (kept) { return sameMeal(kept, item); })[0];
      if (hit) mergeMeal(hit, item);
      else out.push(item);
    });
    return out;
  }

  function normalizeMealItem(item) {
    const raw = item && typeof item === 'object' ? item : {};
    const title = typeof raw.title === 'string' ? raw.title.replace(/\s+/g, ' ').trim() : '';
    const id = typeof raw.id === 'string' && /^\d{1,9}$/.test(raw.id.trim()) ? raw.id.trim() : '';
    const cover = typeof raw.cover === 'string' && /^https?:\/\//.test(raw.cover) ? raw.cover : '';
    const added = /^\d{4}-\d{2}-\d{2}$/.test(raw.added || '') ? raw.added : '';
    const area = typeof raw.area === 'string' ? raw.area.replace(/\s+/g, ' ').trim() : '';
    const category = typeof raw.category === 'string' ? raw.category.replace(/\s+/g, ' ').trim() : '';
    return { id: id, title: title, area: area, category: category, cover: cover, added: added };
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
        if (/^\d{1,9}$/.test(tagged[2].trim())) {
          item.id = tagged[2].trim();
        }
      } else if (tagged[1] === '国家') {
        item.area = tagged[2].trim();
      } else {
        item.category = tagged[2].trim();
      }
      parts.splice(index, 1);
    }
    if (parts.length > 1 && /^https?:\/\/\S+$/.test(parts[parts.length - 1])) item.cover = parts.pop();
    if (parts.length > 1 && /^\d{4}-\d{2}-\d{2}$/.test(parts[parts.length - 1])) item.added = parts.pop();
    if (parts.length > 1 && /^\d{1,9}$/.test(parts[parts.length - 1]) && !item.id) {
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

  return {
    sameMeal: sameMeal,
    mergeMeal: mergeMeal,
    uniqueMeals: uniqueMeals,
    mealKeyOf: mealKeyOf,
    normalizeMealItem: normalizeMealItem,
    parseMealLine: parseMealLine,
    parseMealLines: parseMealLines,
    mealRecordLine: mealRecordLine
  };
});
