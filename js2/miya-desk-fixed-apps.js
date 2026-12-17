/**
 * miya-desk-fixed-apps.js — 固定布局 · 第一页 app / 底部 3 格重排
 *
 * 仅处理：
 *   - 固定布局第一页的 8 个 app 图标（.desk--p1 .ic）
 *   - 底部 dock 的 3 个 app（.foot__dock-item）
 *
 * 组件不参与拖拽；第二/三/四页的 magazine tiles 不处理。
 * 长按约 380ms 进入重排模式，拖动 app 到另一个 app 槽位即交换。
 * 存储 key：miya-fixed-apps-v1
 */
(function (global) {
  'use strict';

  var KEY = 'miya-fixed-apps-v1';
  var LONG_PRESS_MS = 380;
  var MOVE_CANCEL_PX = 10;
  var DRAG_START_PX = 6;

  var slots = null;
  var defaults = null;
  var mapping = null;
  var labels = {};
  var editMode = false;
  var pending = null;
  var drag = null;
  var consumedUntil = 0;
  var phone = null;
  var bar = null;
  var dropTarget = null;
  var bound = false;
  var touchStyleReady = false;

  function getLayoutMode() {
    if (typeof global.miyaGetDeskLayoutMode === 'function') return global.miyaGetDeskLayoutMode();
    return document.documentElement.dataset.miyaDeskLayout || 'fixed';
  }

  function isFixedMode() {
    return getLayoutMode() === 'fixed';
  }

  function collectSlots() {
    return {
      p1: Array.prototype.slice.call(document.querySelectorAll('.desk--p1 .ic[data-app]')),
      dock: Array.prototype.slice.call(document.querySelectorAll('.foot__dock-item[data-app]'))
    };
  }

  function snapshot(list) {
    return list.map(function (el) {
      return el.getAttribute('data-app') || '';
    });
  }

  function applySlotTouchStyles() {
    if (!slots) return;
    [].concat(slots.p1, slots.dock).forEach(function (el) {
      el.style.touchAction = 'none';
      el.style.webkitUserSelect = 'none';
      el.style.userSelect = 'none';
      el.style.webkitTouchCallout = 'none';
    });
  }

  function refreshSlots() {
    slots = collectSlots();
    applySlotTouchStyles();
    return slots;
  }

  function validList(list, len, allowed) {
    if (!Array.isArray(list) || list.length !== len) return false;
    var seen = {};
    for (var i = 0; i < list.length; i++) {
      var k = String(list[i] || '');
      if (!k || !allowed[k] || seen[k]) return false;
      seen[k] = 1;
    }
    return true;
  }

  function buildLabels() {
    labels = {};
    try {
      var reg = typeof global.miyaAppRegistry === 'function' ? global.miyaAppRegistry() : [];
      (reg || []).forEach(function (item) {
        if (item && item.key) labels[item.key] = item.label || item.key;
      });
    } catch (e) {}
    if (slots) {
      [].concat(slots.p1, slots.dock).forEach(function (el) {
        var key = el.getAttribute('data-app');
        if (!key || labels[key]) return;
        var lbl = el.querySelector('.ic__lbl, .foot__dock-lbl');
        if (lbl) labels[key] = String(lbl.textContent || '').trim();
      });
    }
    // 常见 app 的离线兜底，避免 registry 尚未加载时空白
    var fallback = {
      music: '音乐', memo: '论坛', set: '设置', book: '世界书', memory: '记忆', chat: '聊天',
      beauty: '美化', store: '线下', contacts: '联系人', pet: '打字机', pen: '模拟器'
    };
    Object.keys(fallback).forEach(function (k) {
      if (!labels[k]) labels[k] = fallback[k];
    });
  }

  function hostOf(btn) {
    if (!btn) return null;
    return btn.querySelector('.ic__box') || btn.querySelector('.foot__dock-btn') || btn;
  }

  function iconHostHasOverlay(btn) {
    var host = hostOf(btn);
    return !!(host && host.querySelector('.miya-icon-bg'));
  }

  function updateOverlayState(btn) {
    if (!btn) return;
    var has = iconHostHasOverlay(btn);
    btn.classList.toggle('has-custom-icon', has);
    if (btn.classList.contains('foot__dock-item')) {
      Array.prototype.forEach.call(btn.querySelectorAll('svg'), function (svg) {
        svg.style.opacity = has ? '0' : '';
      });
    }
  }

  function setSlotApp(btn, key) {
    if (!btn || !key) return;
    btn.setAttribute('data-app', key);
    var lbl = btn.querySelector('.ic__lbl, .foot__dock-lbl');
    if (lbl) lbl.textContent = labels[key] || key;
    var icon = btn.querySelector('[data-i]');
    if (icon) icon.setAttribute('data-i', key);
    if (typeof global.miyaFillAppIcons === 'function') {
      try { global.miyaFillAppIcons(btn); } catch (e) {}
    }
  }

  function collectOverlays(all) {
    var out = {};
    all.forEach(function (btn) {
      var key = btn.getAttribute('data-app');
      var host = hostOf(btn);
      if (!key || !host) return;
      var ov = host.querySelector('.miya-icon-bg');
      if (ov) {
        out[key] = ov;
        ov.parentNode.removeChild(ov);
      }
    });
    return out;
  }

  function reattachOverlays(all, overlays) {
    all.forEach(function (btn) {
      var key = btn.getAttribute('data-app');
      var host = hostOf(btn);
      if (!host) return;
      var ov = overlays[key];
      if (ov) host.insertBefore(ov, host.firstChild);
      updateOverlayState(btn);
    });
  }

  function applyMapping(map) {
    refreshSlots();
    if (!map) return;
    var all = [].concat(slots.p1, slots.dock);
    var overlays = collectOverlays(all);
    slots.p1.forEach(function (el, i) {
      setSlotApp(el, map.p1[i]);
    });
    slots.dock.forEach(function (el, i) {
      setSlotApp(el, map.dock[i]);
    });
    reattachOverlays(all, overlays);
    mapping = {
      p1: snapshot(slots.p1),
      dock: snapshot(slots.dock)
    };
  }

  function currentMapping() {
    refreshSlots();
    if (!slots) return null;
    return {
      p1: snapshot(slots.p1),
      dock: snapshot(slots.dock)
    };
  }

  function saveMapping() {
    mapping = currentMapping();
    if (!mapping) return Promise.resolve();
    var payload = { version: 1, p1: mapping.p1, dock: mapping.dock };
    if (typeof global.miyaWriteLsJsonKey === 'function') {
      return global.miyaWriteLsJsonKey(KEY, payload).catch(function () {});
    }
    try {
      localStorage.setItem(KEY, JSON.stringify(payload));
    } catch (e) {}
    return Promise.resolve();
  }

  function normalizeStored(raw) {
    if (!raw || !defaults) return null;
    var allowed = {};
    [].concat(defaults.p1, defaults.dock).forEach(function (k) { if (k) allowed[k] = 1; });
    var p1 = raw.p1;
    var dock = raw.dock;
    if (!validList(p1, defaults.p1.length, allowed)) return null;
    if (!validList(dock, defaults.dock.length, allowed)) return null;
    // 两段合起来必须是原始 app 集合的同一组，不能重复或漏掉
    var all = p1.concat(dock);
    var original = defaults.p1.concat(defaults.dock);
    if (all.length !== original.length) return null;
    var sortedA = all.slice().sort().join('|');
    var sortedB = original.slice().sort().join('|');
    if (sortedA !== sortedB) return null;
    return { p1: p1.slice(), dock: dock.slice() };
  }

  function loadMapping() {
    return new Promise(function (resolve) {
      function finish(raw) {
        if (!slots) captureDefaults();
        var normalized = normalizeStored(raw);
        if (normalized) applyMapping(normalized);
        resolve(normalized);
      }
      if (typeof global.miyaReadLsJsonKey === 'function') {
        global.miyaReadLsJsonKey(KEY, null)
          .then(finish)
          .catch(function () { finish(null); });
      } else {
        try {
          finish(JSON.parse(localStorage.getItem(KEY) || 'null'));
        } catch (e) {
          finish(null);
        }
      }
    });
  }

  function captureDefaults() {
    if (defaults) {
      refreshSlots();
      return;
    }
    refreshSlots();
    defaults = { p1: snapshot(slots.p1), dock: snapshot(slots.dock) };
    mapping = { p1: defaults.p1.slice(), dock: defaults.dock.slice() };
    buildLabels();
  }

  /* ---------------- 编辑条 ---------------- */

  function ensureBar() {
    if (bar) return bar;
    if (!phone) return null;
    bar = document.createElement('div');
    bar.className = 'mifa-bar';
    bar.id = 'mifa-bar';
    bar.innerHTML =
      '<span class="mifa-bar__copy">拖动 app 调换位置</span>' +
      '<button type="button" class="mifa-bar__btn" data-mifa-reset>重置</button>' +
      '<button type="button" class="mifa-bar__btn mifa-bar__btn--done" data-mifa-done>完成</button>';
    phone.appendChild(bar);
    bar.addEventListener('click', function (e) {
      var t = e.target;
      if (!t || !t.closest) return;
      if (t.closest('[data-mifa-reset]')) {
        e.preventDefault();
        e.stopPropagation();
        applyMapping({
          p1: defaults.p1.slice(),
          dock: defaults.dock.slice()
        });
        saveMapping();
        return;
      }
      if (t.closest('[data-mifa-done]')) {
        e.preventDefault();
        e.stopPropagation();
        exitEditMode();
      }
    });
    return bar;
  }

  function showBar() {
    var b = ensureBar();
    if (b) b.classList.add('is-on');
    document.documentElement.classList.add('is-fixed-app-edit-mode');
  }

  function hideBar() {
    if (bar) bar.classList.remove('is-on');
    document.documentElement.classList.remove('is-fixed-app-edit-mode');
  }

  function enterEditMode() {
    if (editMode) return;
    editMode = true;
    if (phone && global.miyaFillAppIcons) {
      try { global.miyaFillAppIcons(phone); } catch (e) {}
    }
    showBar();
    consumedUntil = Date.now() + 800;
    try { if (navigator.vibrate) navigator.vibrate(12); } catch (e) {}
  }

  function exitEditMode() {
    if (!editMode) return;
    editMode = false;
    hideBar();
    cleanupDrag();
    if (pending) cancelPending();
  }

  /* ---------------- 拖拽 ---------------- */

  function eligible(target) {
    if (!isFixedMode() || !target || !target.closest) return null;
    var el = target.closest('.desk--p1 .ic[data-app], .foot__dock-item[data-app]');
    return el && phone && phone.contains(el) ? el : null;
  }

  function addPress(el) {
    if (el) el.classList.add('mifa-press');
  }

  function removePress(el) {
    if (el) el.classList.remove('mifa-press');
  }

  function cancelPending() {
    if (!pending) return;
    if (pending.timer) clearTimeout(pending.timer);
    removePress(pending.el);
    pending = null;
  }

  function cleanupDrag() {
    if (drag) {
      if (drag.ghost && drag.ghost.parentNode) drag.ghost.parentNode.removeChild(drag.ghost);
      if (drag.from) drag.from.classList.remove('mifa-drag-source');
      drag = null;
    }
    clearDropTarget();
  }

  function clearDropTarget() {
    if (dropTarget) dropTarget.classList.remove('mifa-drop-target');
    dropTarget = null;
  }

  function makeGhost(el, pointer) {
    var rect = el.getBoundingClientRect();
    var g = el.cloneNode(true);
    g.removeAttribute('id');
    g.querySelectorAll('[id]').forEach(function (n) { n.removeAttribute('id'); });
    g.classList.remove('mifa-press');
    g.classList.add('mifa-ghost');
    g.style.width = rect.width + 'px';
    g.style.height = rect.height + 'px';
    g.style.left = '0';
    g.style.top = '0';
    g.style.transform = 'translate3d(' + rect.left + 'px,' + rect.top + 'px,0) scale(1.04)';
    document.body.appendChild(g);
    return { node: g, offsetX: pointer.x - rect.left, offsetY: pointer.y - rect.top };
  }

  function startDrag(pointer) {
    if (!pending) return;
    var el = pending.el;
    var ghost = makeGhost(el, pointer);
    el.classList.add('mifa-drag-source');
    removePress(el);
    drag = {
      pointerId: pending.pointerId,
      from: el,
      ghost: ghost.node,
      offsetX: ghost.offsetX,
      offsetY: ghost.offsetY
    };
    if (pending.timer) {
      clearTimeout(pending.timer);
      pending.timer = 0;
    }
    try {
      if (phone && phone.setPointerCapture) phone.setPointerCapture(drag.pointerId);
    } catch (e) {}
  }

  function updateDrag(pointer, e) {
    if (!drag) return;
    drag.ghost.style.transform =
      'translate3d(' + (pointer.x - drag.offsetX) + 'px,' + (pointer.y - drag.offsetY) + 'px,0) scale(1.04)';
    var under = null;
    try {
      under = document.elementFromPoint(pointer.x, pointer.y);
    } catch (err) {}
    var target = eligible(under);
    if (!target || target === drag.from) {
      clearDropTarget();
      return;
    }
    if (dropTarget !== target) {
      clearDropTarget();
      dropTarget = target;
      dropTarget.classList.add('mifa-drop-target');
    }
  }

  function slotIndex(el) {
    refreshSlots();
    if (!slots) return null;
    var i = slots.p1.indexOf(el);
    if (i >= 0) return { part: 'p1', index: i };
    i = slots.dock.indexOf(el);
    if (i >= 0) return { part: 'dock', index: i };
    return null;
  }

  function swapSlots(a, b) {
    if (!a || !b || a === b) return;
    var map = currentMapping();
    if (!map) return;
    var ia = slotIndex(a);
    var ib = slotIndex(b);
    if (!ia || !ib) return;
    var pa = ia.part === 'p1' ? map.p1 : map.dock;
    var pb = ib.part === 'p1' ? map.p1 : map.dock;
    if (ia.part === ib.part) {
      var tmp = pa[ia.index];
      pa[ia.index] = pa[ib.index];
      pa[ib.index] = tmp;
    } else {
      var tmp2 = pa[ia.index];
      pa[ia.index] = pb[ib.index];
      pb[ib.index] = tmp2;
    }
    applyMapping(map);
    saveMapping();
  }

  /* ---------------- pointer / click ---------------- */

  function onPointerDown(e) {
    if (!isFixedMode()) return;
    if (e.button != null && e.button !== 0) return;
    var el = eligible(e.target);
    if (!el) return;
    if (editMode) {
      try { phone.setPointerCapture(e.pointerId); } catch (err) {}
      if (e.cancelable) e.preventDefault();
      pending = {
        pointerId: e.pointerId,
        el: el,
        startX: e.clientX,
        startY: e.clientY,
        timer: 0
      };
      addPress(el);
      return;
    }
    pending = {
      pointerId: e.pointerId,
      el: el,
      startX: e.clientX,
      startY: e.clientY,
      pressAt: Date.now(),
      timer: 0
    };
    addPress(el);
    pending.timer = setTimeout(function () {
      if (!pending || pending.pointerId !== e.pointerId) return;
      var dx = Math.abs(e.clientX - pending.startX);
      var dy = Math.abs(e.clientY - pending.startY);
      if (dx > MOVE_CANCEL_PX || dy > MOVE_CANCEL_PX) {
        cancelPending();
        return;
      }
      enterEditMode();
      try { phone.setPointerCapture(pending.pointerId); } catch (err) {}
    }, LONG_PRESS_MS);
  }


  function changePage(delta) {
    var vp = document.getElementById('desk-viewport');
    if (!vp) return;
    var cur = parseInt(vp.getAttribute('data-desk-page'), 10) || 0;
    var next = cur + delta;
    if (next < 0 || next > 3) return;
    var dot = document.querySelector('#desk-pager [data-desk-page="' + next + '"]');
    if (dot) dot.click();
  }

  function onPointerMove(e) {
    if (!pending && !drag) return;
    if (drag && drag.pointerId === e.pointerId) {
      if (e.cancelable) e.preventDefault();
      updateDrag({ x: e.clientX, y: e.clientY }, e);
      return;
    }
    if (!pending || pending.pointerId !== e.pointerId) return;
    var dx = e.clientX - pending.startX;
    var dy = e.clientY - pending.startY;
    if (Math.abs(dx) > DRAG_START_PX || Math.abs(dy) > DRAG_START_PX) {
      if (editMode) {
        if (e.cancelable) e.preventDefault();
        startDrag({ x: e.clientX, y: e.clientY });
        updateDrag({ x: e.clientX, y: e.clientY }, e);
      } else if (Math.abs(dx) > MOVE_CANCEL_PX || Math.abs(dy) > MOVE_CANCEL_PX) {
        var horizontal = Math.abs(dx) > Math.abs(dy);
        var dir = dx < 0 ? 1 : -1;
        cancelPending();
        if (horizontal) changePage(dir);
        consumedUntil = Date.now() + 600;
      }
    }
  }

  function onPointerUp(e) {
    if (drag && drag.pointerId === e.pointerId) {
      var target = dropTarget;
      var from = drag.from;
      cleanupDrag();
      if (target && target !== from) swapSlots(from, target);
      consumedUntil = Date.now() + 500;
      cleanupPendingPointer(e);
      return;
    }
    if (pending && pending.pointerId === e.pointerId) {
      cleanupPendingPointer(e);
    }
  }

  function cleanupPendingPointer(e) {
    cancelPending();
    try {
      if (phone && e.pointerId != null) phone.releasePointerCapture(e.pointerId);
    } catch (err) {}
  }

  function onPointerCancel(e) {
    if (drag && drag.pointerId === e.pointerId) cleanupDrag();
    if (pending && pending.pointerId === e.pointerId) cleanupPendingPointer(e);
  }

  function onPhoneClickCapture(e) {
    if (!isFixedMode()) {
      if (editMode) exitEditMode();
      return;
    }
    if (e.target && e.target.closest && e.target.closest('.mifa-bar')) return;
    if (editMode) {
      if (e.target && e.target.closest && e.target.closest('[data-app]')) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      exitEditMode();
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (Date.now() < consumedUntil) {
      e.preventDefault();
      e.stopPropagation();
    }
  }

  var domObserver = null;
  var domRefreshRaf = 0;

  function onDeskDomChanged() {
    if (domRefreshRaf) return;
    domRefreshRaf = requestAnimationFrame(function () {
      domRefreshRaf = 0;
      if (pending) cancelPending();
      cleanupDrag();
      refreshSlots();
      if (mapping) applyMapping(mapping);
      if (editMode) showBar();
    });
  }

  function observeDOM() {
    if (domObserver || !phone || typeof MutationObserver !== 'function') return;
    domObserver = new MutationObserver(function (mutations) {
      var relevant = false;
      for (var i = 0; i < mutations.length; i++) {
        var target = mutations[i].target;
        if (!target || !target.classList) continue;
        if (
          target.classList.contains('foot__dock') ||
          target.classList.contains('desk--p1') ||
          target.classList.contains('desk-shell')
        ) {
          relevant = true;
          break;
        }
      }
      if (relevant) onDeskDomChanged();
    });
    domObserver.observe(phone, { childList: true, subtree: true });
  }

  function bind() {
    if (bound) return;
    phone = document.getElementById('miya-phone-layer');
    if (!phone) return;
    bound = true;
    phone.addEventListener('pointerdown', onPointerDown);
    phone.addEventListener('pointermove', onPointerMove, { passive: false });
    phone.addEventListener('pointerup', onPointerUp);
    phone.addEventListener('pointercancel', onPointerCancel);
    phone.addEventListener('click', onPhoneClickCapture, true);
    observeDOM();
    global.addEventListener('resize', function () {
      if (drag) cleanupDrag();
    });
  }

  function whenReady() {
    if (!phone) phone = document.getElementById('miya-phone-layer');
    captureDefaults();
    buildLabels();
    bind();
    return loadMapping();
  }

  function init() {
    if (bound) return;
    whenReady();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();

  if (global.miyaRegisterKvStore && typeof global.miyaRegisterKvStore === 'function') {
    global.miyaRegisterKvStore({ whenReady: whenReady });
  }

  global.miyaFixedDeskApps = {
    KEY: KEY,
    whenReady: whenReady,
    getMapping: function () { return currentMapping(); },
    reset: function () {
      if (!defaults) return;
      applyMapping({ p1: defaults.p1.slice(), dock: defaults.dock.slice() });
      saveMapping();
    },
    isEditMode: function () { return editMode; }
  };
})(window);
