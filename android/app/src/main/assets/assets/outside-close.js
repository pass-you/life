/*! outside-close.js —— 安卓返回手势的「点外部关闭」守卫
 *
 * 系统左右边缘滑动返回时，pointerdown 会先穿透进网页、随后系统才以
 * pointercancel 接管手势。浮层若在 pointerdown 立即「点外部关闭」，
 * 壳随后调 __lifeBack 时面板已经没了，层级会多塌一层（一次左滑整窗关闭）。
 *
 * LifeOutside.guard(handler) 包装 document 级 pointerdown 监听：
 *   - 鼠标 / 触控笔、以及非边缘热区的触摸：保持原有立即关闭行为；
 *   - 边缘热区（左右各 EDGE 像素，覆盖系统手势带）内的触摸按下：
 *     原位抬起（位移 ≤12px）才算外部点击；pointercancel（系统手势 /
 *     滚动接管）作废本次判定，浮层留给 __lifeBack 按层级退出。
 * 事件源可以是同源 iframe（阅读器正文）：抬起 / 取消监听挂在事件自己的
 * document 上，边缘判定用宿主窗口坐标换算。
 */
(function () {
  'use strict';

  if (window.LifeOutside) return;

  var EDGE = 48; // css px：默认手势热区约 20dp，高灵敏度更宽，取 48 覆盖

  // iframe 视口坐标 → 宿主窗口横坐标（跨源 iframe 取不到 frameElement 时原样返回）
  function hostX(ev) {
    var x = ev.clientX;
    var w = ev.view;
    try {
      while (w && w !== window && w.frameElement) {
        x += w.frameElement.getBoundingClientRect().left;
        w = w.parent;
      }
    } catch (err) { /* 跨源：按自身坐标判定 */ }
    return x;
  }

  function guard(handler) {
    var pending = null;
    function cleanup() {
      if (!pending) return;
      pending.doc.removeEventListener('pointerup', onUp, true);
      pending.doc.removeEventListener('pointercancel', onCancel, true);
      pending = null;
    }
    function onUp(ev) {
      if (!pending || ev.pointerId !== pending.id) return;
      var p = pending;
      cleanup();
      var dx = ev.clientX - p.x, dy = ev.clientY - p.y;
      // 按下时的 target 才是「点了哪里」：抬起点可能已滑到别的元素上。
      if (dx * dx + dy * dy <= 144) handler({ target: p.target });
    }
    function onCancel(ev) {
      if (pending && ev.pointerId === pending.id) cleanup();
    }
    return function (ev) {
      if (ev.pointerType === 'mouse' || ev.pointerType === 'pen') { handler(ev); return; }
      var x = hostX(ev);
      if (x > EDGE && x < window.innerWidth - EDGE) { handler(ev); return; }
      cleanup(); // 新的边缘按下取代旧的未决判定
      var doc = (ev.target && ev.target.ownerDocument) || document;
      pending = { id: ev.pointerId, x: ev.clientX, y: ev.clientY, target: ev.target, doc: doc };
      doc.addEventListener('pointerup', onUp, true);
      doc.addEventListener('pointercancel', onCancel, true);
    };
  }

  window.LifeOutside = { guard: guard };
})(typeof window !== 'undefined' ? window : this);
