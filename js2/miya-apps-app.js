/**
 * 应用抽屉：把所有已实现的 App 收进一页，支持搜索与分组。
 * 由桌面「应用」磁贴（data-app="apps"）打开。
 */
(function (global) {
  'use strict';

  var root = null;
  var groupsEl = null;
  var searchEl = null;
  var isOpen = false;
  var closing = false;

  var GROUPS = [
    { title: '常用', keys: ['chat', 'contacts', 'memory', 'notes', 'music', 'set'] },
    { title: '生活', keys: ['itinerary', 'weather', 'cstore', 'store', 'pet'] },
    { title: '玩法', keys: ['couple', 'theater', 'match', 'fun', 'deep', 'pen'] },
    { title: '内容与工具', keys: ['memo', 'book', 'beauty', 'log'] }
  ];

  function esc(s) {
    return String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function registry() {
    if (typeof global.miyaAppRegistry !== 'function') return [];
    var list = global.miyaAppRegistry() || [];
    return list.filter(function (item) {
      return item && item.key && item.key !== 'apps';
    });
  }

  function itemHtml(item) {
    var icon = item.icon
      ? '<span class="ma-drawer__icon">' + item.icon + '</span>'
      : '<span class="ma-drawer__icon ma-drawer__icon--glyph">' +
        esc(String(item.label || item.key).slice(0, 1)) +
        '</span>';
    return (
      '<button type="button" class="ma-drawer__item" data-ma-key="' + esc(item.key) + '">' +
        icon +
        '<span class="ma-drawer__label">' + esc(item.label || item.key) + '</span>' +
      '</button>'
    );
  }

  function render() {
    if (!groupsEl) return;
    var all = registry();
    var byKey = {};
    all.forEach(function (item) {
      byKey[item.key] = item;
    });
    var q = searchEl ? String(searchEl.value || '').trim().toLowerCase() : '';
    var used = {};
    var html = '';

    function matches(item) {
      if (!q) return true;
      var label = String(item.label || '').toLowerCase();
      return label.indexOf(q) >= 0 || String(item.key).toLowerCase().indexOf(q) >= 0;
    }

    GROUPS.forEach(function (group) {
      var items = [];
      group.keys.forEach(function (key) {
        var item = byKey[key];
        if (!item || used[key] || !matches(item)) return;
        used[key] = 1;
        items.push(item);
      });
      if (!items.length) return;
      html +=
        '<section class="ma-drawer__group">' +
          '<h3 class="ma-drawer__group-title">' + esc(group.title) + '</h3>' +
          '<div class="ma-drawer__grid">' + items.map(itemHtml).join('') + '</div>' +
        '</section>';
    });

    var rest = all.filter(function (item) {
      return !used[item.key] && matches(item);
    });
    if (rest.length) {
      html +=
        '<section class="ma-drawer__group">' +
          '<h3 class="ma-drawer__group-title">更多</h3>' +
          '<div class="ma-drawer__grid">' + rest.map(itemHtml).join('') + '</div>' +
        '</section>';
    }

    groupsEl.innerHTML = html || '<p class="ma-drawer__empty">没有匹配的应用</p>';
  }

  function ensureRoot() {
    if (root) return root;
    root = document.createElement('div');
    root.id = 'miya-apps-app';
    root.className = 'ma-drawer';
    root.hidden = true;
    root.innerHTML =
      '<div class="ma-drawer__backdrop" data-ma-close></div>' +
      '<div class="ma-drawer__sheet" role="dialog" aria-label="应用">' +
        '<header class="ma-drawer__head">' +
          '<div>' +
            '<p class="ma-drawer__kicker">APPLICATIONS</p>' +
            '<h2 class="ma-drawer__title">应用</h2>' +
          '</div>' +
          '<button type="button" class="ma-drawer__close" data-ma-close aria-label="关闭">×</button>' +
        '</header>' +
        '<input type="search" class="ma-drawer__search" placeholder="搜索应用" autocomplete="off">' +
        '<div class="ma-drawer__groups"></div>' +
      '</div>';
    document.body.appendChild(root);

    groupsEl = root.querySelector('.ma-drawer__groups');
    searchEl = root.querySelector('.ma-drawer__search');

    root.addEventListener('click', function (e) {
      var closeBtn = e.target.closest('[data-ma-close]');
      if (closeBtn) {
        close();
        return;
      }
      var item = e.target.closest('[data-ma-key]');
      if (!item) return;
      launch(item.getAttribute('data-ma-key'));
    });
    if (searchEl) searchEl.addEventListener('input', render);
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && isOpen) close();
    });
    return root;
  }

  function launch(key) {
    close(function () {
      if (typeof global.miyaLaunchApp === 'function') global.miyaLaunchApp(key);
    });
  }

  function open() {
    ensureRoot();
    if (closing) return;
    isOpen = true;
    root.hidden = false;
    if (searchEl) searchEl.value = '';
    render();
    requestAnimationFrame(function () {
      root.classList.add('is-open');
    });
    setTimeout(function () {
      if (searchEl && isOpen) {
        try {
          searchEl.focus({ preventScroll: true });
        } catch (e) {}
      }
    }, 80);
  }

  function close(after) {
    if (!root || !isOpen) {
      if (typeof after === 'function') after();
      return;
    }
    isOpen = false;
    closing = true;
    root.classList.remove('is-open');
    setTimeout(function () {
      root.hidden = true;
      closing = false;
      if (typeof after === 'function') after();
    }, 180);
  }

  global.miyaAppsApp = {
    open: open,
    close: close
  };
})(window);
