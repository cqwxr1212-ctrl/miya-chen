/**
 * miya-apps-app.js — 应用
 *
 * 我的应用：导入单文件 HTML，沙箱播放，按应用持久化 localStorage 存档
 * 系统应用：原有 Miya App 抽屉（分组 + 搜索）
 *
 * 安全：HTML 只进 iframe sandbox（不透明源、无 allow-same-origin），
 * 注入 localStorage/sessionStorage 替身，通过 postMessage 回存到 IndexedDB。
 */
(function (global) {
  'use strict';

  var GROUPS = [
    { title: '常用', keys: ['chat', 'contacts', 'memory', 'notes', 'music', 'set'] },
    { title: '生活', keys: ['itinerary', 'weather', 'cstore', 'store', 'pet'] },
    { title: '玩法', keys: ['couple', 'theater', 'match', 'fun', 'deep', 'pen'] },
    { title: '内容与工具', keys: ['memo', 'book', 'beauty', 'log'] }
  ];

  var SANDBOX =
    'allow-scripts allow-forms allow-modals allow-popups allow-downloads allow-pointer-lock';

  var state = {
    tab: 'mine',
    apps: [],
    loading: true,
    root: null,
    body: null,
    player: null,
    frame: null,
    spinner: null,
    current: null,
    saveTimer: 0,
    pendingStorage: null,
    importing: false
  };

  function $(sel, root) {
    return (root || document).querySelector(sel);
  }

  function esc(s) {
    return String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function toast(msg) {
    if (global.miyaChatApp && typeof global.miyaChatApp.toast === 'function') {
      global.miyaChatApp.toast(msg);
    }
  }

  function fmtSize(n) {
    var v = Number(n) || 0;
    if (v >= 1024 * 1024) return (v / (1024 * 1024)).toFixed(1) + ' MB';
    if (v >= 1024) return Math.round(v / 1024) + ' KB';
    return v + ' B';
  }

  function fmtDate(ts) {
    try {
      return new Date(Number(ts) || Date.now()).toLocaleDateString('zh-CN');
    } catch (e) {
      return '';
    }
  }

  function registry() {
    if (typeof global.miyaAppRegistry !== 'function') return [];
    return (global.miyaAppRegistry() || []).filter(function (item) {
      return item && item.key && item.key !== 'apps';
    });
  }

  /* ---------------- 我的应用 ---------------- */

  function renderMine() {
    var apps = state.apps;
    var cards = apps.map(function (app) {
      return (
        '<article class="ma-card" data-ma-id="' + esc(app.id) + '">' +
          '<button type="button" class="ma-card__open" data-ma-play="' + esc(app.id) + '">' +
            '<span class="ma-card__glyph">' + esc(String(app.name || 'A').slice(0, 1)) + '</span>' +
            '<span class="ma-card__name">' + esc(app.name) + '</span>' +
            '<span class="ma-card__meta">' + esc(fmtSize(app.size)) + ' · ' + esc(fmtDate(app.createdAt)) + '</span>' +
          '</button>' +
          '<div class="ma-card__acts">' +
            '<button type="button" data-ma-rename="' + esc(app.id) + '">改名</button>' +
            '<button type="button" data-ma-export="' + esc(app.id) + '">导出</button>' +
            '<button type="button" data-ma-del="' + esc(app.id) + '">删除</button>' +
          '</div>' +
        '</article>'
      );
    }).join('');

    return (
      '<section class="ma-sec">' +
        '<div class="ma-repo-head">' +
          '<p class="ma-repo-count">我的应用 · ' + apps.length + ' 个</p>' +
          '<button type="button" class="ma-import" data-ma-import>' +
            (state.importing ? '导入中…' : '＋ 导入 HTML') +
          '</button>' +
        '</div>' +
        '<p class="ma-repo-hint">只支持单文件 .html；在沙箱里运行，读不到 Miya 的聊天与 API Key。存档按应用单独保存。</p>' +
        (state.loading
          ? '<div class="ma-empty"><p>读取中…</p></div>'
          : apps.length
            ? '<div class="ma-grid">' + cards + '</div>'
            : '<div class="ma-empty">' +
                '<p class="ma-empty__script">Empty Shelf</p>' +
                '<p>还没有导入应用。</p>' +
                '<p class="ma-empty__hint">群里下载的单文件小游戏、小交互都可以放进来。</p>' +
                '<button type="button" class="ma-import ma-import--big" data-ma-import>＋ 导入第一个 HTML</button>' +
              '</div>') +
      '</section>'
    );
  }

  /* ---------------- 系统应用 ---------------- */

  function systemItem(item) {
    var icon = item.icon
      ? '<span class="ma-sys__icon">' + item.icon + '</span>'
      : '<span class="ma-sys__icon ma-sys__icon--glyph">' +
        esc(String(item.label || item.key).slice(0, 1)) +
        '</span>';
    return (
      '<button type="button" class="ma-sys" data-ma-sys="' + esc(item.key) + '">' +
        icon +
        '<span class="ma-sys__label">' + esc(item.label || item.key) + '</span>' +
      '</button>'
    );
  }

  function renderSystem() {
    var all = registry();
    var byKey = {};
    all.forEach(function (item) {
      byKey[item.key] = item;
    });
    var used = {};
    var html = '';
    GROUPS.forEach(function (group) {
      var items = [];
      group.keys.forEach(function (key) {
        if (used[key] || !byKey[key]) return;
        used[key] = 1;
        items.push(byKey[key]);
      });
      if (!items.length) return;
      html +=
        '<section class="ma-sys-group">' +
          '<h3 class="ma-sys-title">' + esc(group.title) + '</h3>' +
          '<div class="ma-sys-grid">' + items.map(systemItem).join('') + '</div>' +
        '</section>';
    });
    var rest = all.filter(function (item) {
      return !used[item.key];
    });
    if (rest.length) {
      html +=
        '<section class="ma-sys-group">' +
          '<h3 class="ma-sys-title">更多</h3>' +
          '<div class="ma-sys-grid">' + rest.map(systemItem).join('') + '</div>' +
        '</section>';
    }
    return '<section class="ma-sec">' + (html || '<div class="ma-empty"><p>没有系统应用</p></div>') + '</section>';
  }

  function render() {
    if (!state.body) return;
    var keepTop = state.body.scrollTop;
    state.body.innerHTML = state.tab === 'system' ? renderSystem() : renderMine();
    var tabs = state.root.querySelectorAll('[data-ma-tab]');
    Array.prototype.forEach.call(tabs, function (btn) {
      btn.classList.toggle('is-active', btn.getAttribute('data-ma-tab') === state.tab);
    });
    state.body.scrollTop = keepTop;
  }

  function loadApps() {
    state.loading = true;
    if (state.root && !state.root.hidden) render();
    var api = global.miyaHtmlApps;
    if (!api) {
      state.loading = false;
      return Promise.resolve();
    }
    return api
      .list()
      .then(function (rows) {
        state.apps = rows || [];
      })
      .catch(function () {
        state.apps = [];
        toast('读取应用仓库失败');
      })
      .then(function () {
        state.loading = false;
        if (state.root && !state.root.hidden) render();
      });
  }

  /* ---------------- 导入 / 改名 / 导出 / 删除 ---------------- */

  function importFiles(files) {
    if (!files || !files.length || state.importing) return;
    var api = global.miyaHtmlApps;
    if (!api) {
      toast('应用仓库模块未加载');
      return;
    }
    var arr = Array.prototype.slice.call(files);
    state.importing = true;
    render();
    toast('正在导入 ' + arr.length + ' 个文件…');
    (async function () {
      var ok = 0;
      var fail = 0;
      var firstErr = '';
      for (var i = 0; i < arr.length; i++) {
        try {
          await api.add(arr[i]);
          ok += 1;
        } catch (e) {
          fail += 1;
          if (!firstErr) firstErr = (e && e.message) || String(e);
        }
      }
      state.importing = false;
      await loadApps();
      if (fail) {
        toast('导入完成：成功 ' + ok + '，失败 ' + fail + (firstErr ? '（' + firstErr + '）' : ''));
      } else {
        toast('已导入 ' + ok + ' 个应用');
      }
    })();
  }

  function findApp(id) {
    return state.apps.filter(function (app) {
      return app.id === id;
    })[0];
  }

  function renameApp(id) {
    var app = findApp(id);
    var api = global.miyaHtmlApps;
    if (!app || !api) return;
    if (!global.miyaDialog || typeof global.miyaDialog.prompt !== 'function') {
      toast('无法打开输入框');
      return;
    }
    global.miyaDialog
      .prompt({ title: '重命名应用', defaultValue: app.name, placeholder: '应用名称' })
      .then(function (val) {
        if (val == null) return;
        api
          .rename(id, val)
          .then(function () {
            return loadApps();
          })
          .then(function () {
            toast('已改名');
          })
          .catch(function () {
            toast('改名失败');
          });
      });
  }

  function exportApp(id) {
    var app = findApp(id);
    var api = global.miyaHtmlApps;
    if (!app || !api) return;
    api
      .get(id)
      .then(function (rec) {
        if (!rec || !rec.html) {
          toast('读取文件失败');
          return;
        }
        var blob = new Blob([rec.html], { type: 'text/html;charset=utf-8' });
        var url = URL.createObjectURL(blob);
        var a = document.createElement('a');
        a.href = url;
        a.download = (rec.meta.name || 'app') + '.html';
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(function () {
          URL.revokeObjectURL(url);
        }, 1500);
      })
      .catch(function () {
        toast('导出失败');
      });
  }

  function deleteApp(id) {
    var app = findApp(id);
    var api = global.miyaHtmlApps;
    if (!app || !api) return;
    var run = function () {
      api
        .remove(id)
        .then(function () {
          return loadApps();
        })
        .then(function () {
          toast('已删除');
        })
        .catch(function () {
          toast('删除失败');
        });
    };
    if (global.miyaDialog && typeof global.miyaDialog.confirm === 'function') {
      global.miyaDialog
        .confirm({
          title: '删除应用',
          message: '删除「' + app.name + '」？该应用的存档也会一起清掉，无法恢复。'
        })
        .then(function (ok) {
          if (ok) run();
        });
    } else {
      run();
    }
  }

  /* ---------------- 沙箱播放器 ---------------- */

  function buildShim(id, storage) {
    var initial = (storage && storage.local) || {};
    var json = JSON.stringify({ local: initial }).replace(/</g, '\\u003c');
    var script =
      '<meta charset="utf-8">' +
      '<script>(function(){' +
      'var APP_ID=' + JSON.stringify(id) + ';' +
      'var initial=' + json + ';' +
      'var localData=initial.local||{};' +
      'var sessionData={};' +
      'function notify(){try{parent.postMessage({type:"miya-htmlapp-storage",id:APP_ID,data:{local:localData}},"*");}catch(e){}}' +
      'function make(data,persist){' +
      'var api={' +
      'getItem:function(k){k=String(k);return Object.prototype.hasOwnProperty.call(data,k)?String(data[k]):null;},' +
      'setItem:function(k,v){data[String(k)]=String(v);if(persist)notify();},' +
      'removeItem:function(k){delete data[String(k)];if(persist)notify();},' +
      'clear:function(){data={};if(persist)notify();},' +
      'key:function(i){var ks=Object.keys(data);return i>=0&&i<ks.length?ks[i]:null;}' +
      '};' +
      'Object.defineProperty(api,"length",{get:function(){return Object.keys(data).length;}});' +
      'return api;}' +
      'var localApi=make(localData,true);' +
      'var sessionApi=make(sessionData,false);' +
      'try{Object.defineProperty(window,"localStorage",{configurable:true,get:function(){return localApi;}});}catch(e){}' +
      'try{Object.defineProperty(window,"sessionStorage",{configurable:true,get:function(){return sessionApi;}});}catch(e){}' +
      '})();<\/script>';
    return script;
  }

  function injectShim(html, shim) {
    if (/<head[^>]*>/i.test(html)) {
      return html.replace(/<head[^>]*>/i, function (m) {
        return m + shim;
      });
    }
    if (/<html[^>]*>/i.test(html)) {
      return html.replace(/<html[^>]*>/i, function (m) {
        return m + '<head>' + shim + '</head>';
      });
    }
    return '<head>' + shim + '</head>' + html;
  }

  function buildDocument(html, storage, id) {
    return injectShim(String(html || ''), buildShim(id, storage));
  }

  function flushStorage() {
    if (state.saveTimer) {
      clearTimeout(state.saveTimer);
      state.saveTimer = 0;
    }
    if (!state.current || !state.pendingStorage) return Promise.resolve();
    var id = state.current.meta.id;
    var data = state.pendingStorage;
    state.pendingStorage = null;
    state.current.storage = data;
    if (!global.miyaHtmlApps) return Promise.resolve();
    return global.miyaHtmlApps.saveStorage(id, data).catch(function () {});
  }

  function scheduleSave(data) {
    state.pendingStorage = data;
    if (state.saveTimer) clearTimeout(state.saveTimer);
    state.saveTimer = setTimeout(function () {
      state.saveTimer = 0;
      flushStorage();
    }, 400);
  }

  function openPlayer(id) {
    var api = global.miyaHtmlApps;
    if (!api) {
      toast('应用仓库模块未加载');
      return;
    }
    toast('正在打开…');
    api
      .get(id)
      .then(function (rec) {
        if (!rec || !rec.html) {
          toast('应用文件不存在');
          return;
        }
        state.current = rec;
        state.player.hidden = false;
        state.player.querySelector('[data-ma-player-title]').textContent = rec.meta.name || '应用';
        state.spinner.hidden = false;
        state.frame.srcdoc = buildDocument(rec.html, rec.storage, rec.meta.id);
      })
      .catch(function (e) {
        toast('打开失败：' + ((e && e.message) || e));
      });
  }

  function closePlayer() {
    if (!state.player || state.player.hidden) return;
    flushStorage();
    state.player.hidden = true;
    state.current = null;
    state.frame.removeAttribute('srcdoc');
  }

  function reloadPlayer() {
    if (!state.current) return;
    flushStorage().then(function () {
      if (!state.current) return;
      state.spinner.hidden = false;
      state.frame.srcdoc = buildDocument(
        state.current.html,
        state.current.storage,
        state.current.meta.id
      );
    });
  }

  /* ---------------- 框架 ---------------- */

  function ensureRoot() {
    if (state.root) return state.root;
    var root = document.createElement('div');
    root.className = 'ma-app';
    root.hidden = true;
    root.innerHTML =
      '<header class="ma-head">' +
        '<button type="button" class="ma-back" data-ma-close aria-label="关闭">←</button>' +
        '<div class="ma-head__main">' +
          '<p class="ma-kicker">APPLICATIONS</p>' +
          '<h1 class="ma-title">应用</h1>' +
        '</div>' +
      '</header>' +
      '<nav class="ma-tabs" aria-label="应用分类">' +
        '<button type="button" class="ma-tab is-active" data-ma-tab="mine">我的应用</button>' +
        '<button type="button" class="ma-tab" data-ma-tab="system">系统应用</button>' +
      '</nav>' +
      '<main class="ma-body"></main>' +
      '<input type="file" accept=".html,.htm,text/html" multiple hidden data-ma-file>' +
      '<div class="ma-player" data-ma-player hidden>' +
        '<header class="ma-player__head">' +
          '<button type="button" class="ma-player__back" data-ma-player-close aria-label="关闭">←</button>' +
          '<strong class="ma-player__title" data-ma-player-title></strong>' +
          '<button type="button" class="ma-player__reload" data-ma-player-reload aria-label="刷新">↻</button>' +
        '</header>' +
        '<div class="ma-player__stage">' +
          '<iframe class="ma-player__frame" data-ma-frame title="HTML 应用" ' +
            'sandbox="' + SANDBOX + '" allow="autoplay; fullscreen; clipboard-write" ' +
            'allowfullscreen referrerpolicy="no-referrer"></iframe>' +
          '<div class="ma-player__loading" data-ma-player-loading>载入中…</div>' +
        '</div>' +
      '</div>';
    document.body.appendChild(root);
    state.root = root;
    state.body = root.querySelector('.ma-body');
    state.player = root.querySelector('[data-ma-player]');
    state.frame = root.querySelector('[data-ma-frame]');
    state.spinner = root.querySelector('[data-ma-player-loading]');

    state.frame.addEventListener('load', function () {
      if (state.current) state.spinner.hidden = true;
    });

    window.addEventListener('message', function (e) {
      if (!state.frame || e.source !== state.frame.contentWindow) return;
      var d = e.data;
      if (!d || d.type !== 'miya-htmlapp-storage') return;
      if (!state.current || d.id !== state.current.meta.id) return;
      var local = (d.data && d.data.local && typeof d.data.local === 'object') ? d.data.local : {};
      try {
        if (JSON.stringify(local).length > 2 * 1024 * 1024) return;
      } catch (e) {
        return;
      }
      scheduleSave({ local: local });
    });

    window.addEventListener('beforeunload', function () {
      flushStorage();
    });

    root.addEventListener('click', function (e) {
      var t = e.target;
      if (!t || !t.closest) return;

      if (t.closest('[data-ma-player-close]')) {
        closePlayer();
        return;
      }
      if (t.closest('[data-ma-player-reload]')) {
        reloadPlayer();
        return;
      }
      if (t.closest('[data-ma-close]')) {
        if (state.player && !state.player.hidden) closePlayer();
        else close();
        return;
      }
      var tab = t.closest('[data-ma-tab]');
      if (tab) {
        state.tab = tab.getAttribute('data-ma-tab');
        render();
        return;
      }
      if (t.closest('[data-ma-import]')) {
        var input = root.querySelector('[data-ma-file]');
        if (input) input.click();
        return;
      }
      var play = t.closest('[data-ma-play]');
      if (play) {
        openPlayer(play.getAttribute('data-ma-play'));
        return;
      }
      var rename = t.closest('[data-ma-rename]');
      if (rename) {
        renameApp(rename.getAttribute('data-ma-rename'));
        return;
      }
      var exp = t.closest('[data-ma-export]');
      if (exp) {
        exportApp(exp.getAttribute('data-ma-export'));
        return;
      }
      var del = t.closest('[data-ma-del]');
      if (del) {
        deleteApp(del.getAttribute('data-ma-del'));
        return;
      }
      var sys = t.closest('[data-ma-sys]');
      if (sys) {
        var key = sys.getAttribute('data-ma-sys');
        close();
        setTimeout(function () {
          if (typeof global.miyaLaunchApp === 'function') global.miyaLaunchApp(key);
        }, 120);
      }
    });

    root.addEventListener('change', function (e) {
      if (e.target && e.target.matches && e.target.matches('[data-ma-file]')) {
        importFiles(e.target.files);
        e.target.value = '';
      }
    });

    document.addEventListener('keydown', function (e) {
      if (e.key !== 'Escape') return;
      if (state.player && !state.player.hidden) closePlayer();
      else if (state.root && !state.root.hidden) close();
    });

    return root;
  }

  function open() {
    ensureRoot();
    state.root.hidden = false;
    state.tab = 'mine';
    requestAnimationFrame(function () {
      state.root.classList.add('is-open');
    });
    render();
    loadApps();
  }

  function close() {
    if (!state.root || state.root.hidden) return;
    if (state.player && !state.player.hidden) closePlayer();
    state.root.classList.remove('is-open');
    setTimeout(function () {
      state.root.hidden = true;
    }, 180);
  }

  global.miyaAppsApp = {
    open: open,
    close: close,
    _buildDocument: buildDocument
  };
})(window);
