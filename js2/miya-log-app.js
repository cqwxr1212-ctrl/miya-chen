/**
 * miya-log-app.js — 记录
 *
 * v1：
 *  - 收藏：聚合聊天「我的收藏」+ 论坛帖子收藏（只读展示、可删除、可跳回来源）
 *  - 今日：读取「行程轨迹」已有的一周行程，展示角色此刻/今日安排（不重复调 API）
 *  - 纪念日：先做基础展示（情侣空间在一起天数 + 固定节日倒计时），事件回放后续接
 *
 * 依赖：miyaChatStore、miyaForumStore（logUi 懒加载）、miyaItineraryStore、miyaCoupleStore
 */
(function (global) {
  'use strict';

  var state = {
    tab: 'fav',
    filter: 'all',
    contactId: '',
    open: false,
    selMode: false,
    selected: {},
    panels: {},
    busy: {},
    batch: null
  };
  var suppressClickUntil = 0;
  var root = null;
  var bodyEl = null;
  var timer = 0;

  var HOLIDAYS = [
    { md: '01-01', name: '元旦' },
    { md: '02-14', name: '情人节' },
    { md: '05-01', name: '劳动节' },
    { md: '06-01', name: '儿童节' },
    { md: '10-01', name: '国庆节' },
    { md: '12-24', name: '平安夜' },
    { md: '12-25', name: '圣诞节' },
    { md: '12-31', name: '跨年夜' }
  ];

  function $(id) {
    return document.getElementById(id);
  }

  function esc(s) {
    return String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function pad(n) {
    return n < 10 ? '0' + n : '' + n;
  }

  function todayIso() {
    var d = new Date();
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }

  function fmtDate(ts) {
    var d = new Date(Number(ts) || Date.now());
    return d.getFullYear() + '/' + pad(d.getMonth() + 1) + '/' + pad(d.getDate());
  }

  function daysAgo(ts) {
    var t = Number(ts);
    if (!t) return 0;
    var a = new Date();
    a.setHours(0, 0, 0, 0);
    var b = new Date(t);
    b.setHours(0, 0, 0, 0);
    return Math.max(0, Math.round((a - b) / 86400000));
  }

  function agoLabel(ts) {
    var n = daysAgo(ts);
    if (n <= 0) return '今天';
    if (n === 1) return '昨天';
    return n + ' 天前';
  }

  function store() {
    return global.miyaChatStore || null;
  }

  function forumStore() {
    return global.miyaForumStore || null;
  }

  function itineraryStore() {
    return global.miyaItineraryStore || null;
  }

  function coupleStore() {
    return global.miyaCoupleStore || null;
  }

  function contacts() {
    var st = store();
    if (!st || typeof st.getContacts !== 'function') return [];
    try {
      return (st.getContacts() || []).filter(function (c) {
        return c && c.id;
      });
    } catch (e) {
      return [];
    }
  }

  function contactById(id) {
    var list = contacts();
    for (var i = 0; i < list.length; i++) {
      if (list[i].id === id) return list[i];
    }
    return null;
  }

  function chatName(chatId) {
    var st = store();
    try {
      var chat = st && st.findChat ? st.findChat(chatId) : null;
      if (chat) {
        var c = st.findContact ? st.findContact(chat.contactId) : null;
        return c ? c.remarkName || c.name || '聊天' : '聊天';
      }
    } catch (e) {}
    return '聊天';
  }

  function chatPreview(item) {
    var snap = item.msgSnapshot || {};
    var type = String(item.msgType || snap.type || 'text');
    if (type === 'voice') {
      var vt = String(snap.voiceText || snap.content || '').trim();
      return vt ? '语音：' + vt : '[语音]';
    }
    if (type === 'image' || snap.imageDataKey) return '[图片]';
    if (type === 'sticker') return '[表情]';
    if (type === 'transfer' || snap.redPacket) return '[转账/红包]';
    if (type === 'location' || snap.locationCard) return '[位置]';
    if (type === 'takeout' || snap.takeoutOrder) return '[外卖]';
    if (type === 'html' || snap.renderAsHtml) {
      return String(snap.content || item.text || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() || '[卡片]';
    }
    return String(item.text || snap.content || '').trim() || '[消息]';
  }

  function chatItems() {
    var st = store();
    if (!st || typeof st.getSavedMessages !== 'function') return [];
    return (st.getSavedMessages() || []).map(function (entry) {
      return {
        source: 'chat',
        id: 'chat:' + entry.id,
        rawId: entry.id,
        chatId: entry.chatId || '',
        messageId: entry.messageId || '',
        title: entry.chatName || chatName(entry.chatId),
        text: chatPreview(entry),
        at: entry.savedAt || 0
      };
    });
  }

  function forumItems() {
    var fs = forumStore();
    if (!fs || typeof fs.listBookmarkedPosts !== 'function') return [];
    return (fs.listBookmarkedPosts() || []).map(function (post) {
      var text = String(post.text || '').trim();
      if (post.images && post.images.length) text = text + (text ? ' ' : '') + '[图片×' + post.images.length + ']';
      if (!text) text = '[帖子]';
      return {
        source: 'forum',
        id: 'forum:' + post.id,
        rawId: post.id,
        title: post.authorDisplay || '论坛',
        text: text,
        at: post.createdAt || 0,
        post: post
      };
    });
  }

  function allFavorites() {
    return chatItems().concat(forumItems()).sort(function (a, b) {
      return (b.at || 0) - (a.at || 0);
    });
  }

  function favoriteCounts() {
    var chat = 0;
    var forum = 0;
    allFavorites().forEach(function (item) {
      if (item.source === 'chat') chat += 1;
      else forum += 1;
    });
    return { chat: chat, forum: forum, total: chat + forum };
  }

  /* ---------------- 收藏 ---------------- */

  function renderFavorites() {
    var counts = favoriteCounts();
    var list = allFavorites().filter(function (item) {
      return state.filter === 'all' || item.source === state.filter;
    });
    var chips = [
      { key: 'all', label: '全部' },
      { key: 'chat', label: '聊天' },
      { key: 'forum', label: '论坛' }
    ].map(function (c) {
      return (
        '<button type="button" class="ml-chip' + (state.filter === c.key ? ' is-active' : '') +
        '" data-ml-filter="' + c.key + '">' + c.label + '</button>'
      );
    }).join('');
    var selCount = Object.keys(state.selected).length;

    return (
      '<section class="ml-sec">' +
        '<div class="ml-fav-head">' +
          '<p class="ml-fav-stat">共 ' + counts.total + ' 条 · 聊天 ' + counts.chat + ' · 论坛 ' + counts.forum + '</p>' +
          '<div class="ml-chips">' + chips +
            '<button type="button" class="ml-chip' + (state.selMode ? ' is-active' : '') +
            '" data-ml-select-mode>' + (state.selMode ? '退出多选' : '多选') + '</button>' +
          '</div>' +
        '</div>' +
        (list.length
          ? '<div class="ml-fav-list">' + list.map(favCard).join('') + '</div>'
          : '<div class="ml-empty"><p class="ml-empty__script">Empty</p><p>还没有收藏。聊天消息可在消息菜单里收藏，论坛帖子点书签。</p></div>') +
        (state.selMode
          ? '<div class="ml-selbar">' +
              '<span class="ml-selbar__count">已选 ' + selCount +
                (state.batch ? ' · ' + state.batch.done + '/' + state.batch.total + (state.batch.failed ? ' 失败 ' + state.batch.failed : '') : '') +
              '</span>' +
              '<button type="button" class="ml-selbar__btn" data-ml-sel-all>全选</button>' +
              '<button type="button" class="ml-selbar__btn" data-ml-sel-clear>清空</button>' +
              '<button type="button" class="ml-selbar__btn ml-selbar__btn--primary" data-ml-sel-gen' +
                (selCount && !state.batch ? '' : ' disabled') + '>生成段评</button>' +
            '</div>'
          : '') +
      '</section>'
    );
  }

  function panelHtml(label, body) {
    return (
      '<div class="ml-fav-panel">' +
        '<p class="ml-fav-panel__label">' + esc(label) + '</p>' +
        '<p class="ml-fav-panel__text">' + esc(body || '（暂无）').replace(/\n/g, '<br>') + '</p>' +
      '</div>'
    );
  }

  function favCard(item) {
    var sourceLabel = item.source === 'chat' ? '聊天' : '论坛';
    var day = daysAgo(item.at);
    var c = global.miyaLogComments ? global.miyaLogComments.get(item.id) : null;
    var busy = !!state.busy[item.id];
    var sel = !!state.selected[item.id];
    var panel = state.panels[item.id] || '';
    var actions;

    if (busy) {
      actions = '<span class="ml-fav-busy">生成中…</span>';
    } else if (c) {
      actions =
        '<button type="button" class="ml-fav-act' + (panel === 'comment' ? ' is-on' : '') +
          '" data-ml-panel="comment" data-ml-id="' + esc(item.id) + '">段评</button>' +
        '<button type="button" class="ml-fav-act' + (panel === 'scene' ? ' is-on' : '') +
          '" data-ml-panel="scene" data-ml-id="' + esc(item.id) + '">当时</button>' +
        '<button type="button" class="ml-fav-act ml-fav-act--ghost" data-ml-gen="' + esc(item.id) + '">重生成</button>';
    } else {
      actions =
        '<button type="button" class="ml-fav-act" data-ml-gen="' + esc(item.id) + '">生成段评</button>' +
        '<span class="ml-fav-longhint">长按也能生成</span>';
    }

    var panels = '';
    if (c && panel === 'comment') panels = panelHtml('段评', c.comment);
    if (c && panel === 'scene') panels = panelHtml('当时', c.scene);

    return (
      '<article class="ml-fav-card' + (state.selMode ? ' is-selecting' : '') + (sel ? ' is-selected' : '') +
        '" data-ml-open="' + esc(item.id) + '" data-ml-source="' + item.source + '">' +
        (state.selMode
          ? '<span class="ml-fav-check"><input type="checkbox" data-ml-check="' + esc(item.id) + '"' +
            (sel ? ' checked' : '') + '></span>'
          : '') +
        '<div class="ml-fav-rail">' +
          '<span class="ml-fav-day">' + (day <= 0 ? '今' : day) + '</span>' +
          '<span class="ml-fav-day-unit">' + (day <= 0 ? '' : '天前') + '</span>' +
        '</div>' +
        '<div class="ml-fav-main">' +
          '<div class="ml-fav-meta">' +
            '<span class="ml-fav-source ml-fav-source--' + item.source + '">' + sourceLabel + '</span>' +
            '<span class="ml-fav-who">' + esc(item.title) + '</span>' +
            '<time class="ml-fav-time">' + esc(fmtDate(item.at)) + ' · ' + esc(agoLabel(item.at)) + '</time>' +
          '</div>' +
          '<p class="ml-fav-text">' + esc(item.text).slice(0, 220) + '</p>' +
          '<div class="ml-fav-foot">' +
            '<div class="ml-fav-actions">' + actions + '</div>' +
            '<button type="button" class="ml-fav-del" data-ml-del="' + esc(item.id) + '" aria-label="取消收藏">×</button>' +
          '</div>' +
          panels +
        '</div>' +
      '</article>'
    );
  }

  function findFavorite(id) {
    return allFavorites().filter(function (item) {
      return item.id === id;
    })[0];
  }

  function generateOne(item) {
    if (!item || state.busy[item.id]) return;
    var api = global.miyaLogComments;
    if (!api) {
      toast('段评模块未加载，请刷新页面');
      return;
    }
    state.busy[item.id] = 1;
    state.panels[item.id] = '';
    renderBody();
    api.generate(item)
      .then(function () {
        toast('段评已生成');
      })
      .catch(function (e) {
        toast('生成失败：' + ((e && e.message) || e));
      })
      .finally(function () {
        delete state.busy[item.id];
        if (state.open) renderBody();
      });
  }

  function generateSelected() {
    if (state.batch) return;
    var items = allFavorites().filter(function (item) {
      return state.selected[item.id];
    });
    if (!items.length) {
      toast('先选几条收藏');
      return;
    }
    var api = global.miyaLogComments;
    if (!api) {
      toast('段评模块未加载，请刷新页面');
      return;
    }
    items.forEach(function (item) {
      state.busy[item.id] = 1;
    });
    state.batch = { done: 0, total: items.length, failed: 0 };
    renderBody();
    api.generateMany(items, function (p) {
      state.batch = { done: p.done, total: p.total, failed: p.failed };
      var countEl = bodyEl ? bodyEl.querySelector('.ml-selbar__count') : null;
      if (countEl) {
        countEl.textContent =
          '已选 ' + Object.keys(state.selected).length + ' · ' + p.done + '/' + p.total +
          (p.failed ? ' 失败 ' + p.failed : '');
      }
    })
      .then(function (r) {
        toast('段评完成：' + r.done + ' 条' + (r.failed ? '，失败 ' + r.failed : ''));
      })
      .catch(function (e) {
        toast('批量生成失败：' + ((e && e.message) || e));
      })
      .finally(function () {
        items.forEach(function (item) {
          delete state.busy[item.id];
        });
        state.batch = null;
        if (state.open) renderBody();
      });
  }

  function openFavorite(item) {
    if (!item) return;
    close();
    setTimeout(function () {
      if (item.source === 'chat') {
        var chat = global.miyaChatApp;
        /* openChatById 只负责进房间，不会自己把聊天 App 亮出来，必须先 open */
        if (chat && typeof chat.open === 'function' && typeof chat.openChatById === 'function') {
          Promise.resolve(chat.open())
            .then(function () {
              chat.openChatById(item.chatId);
            })
            .catch(function () {
              chat.openChatById(item.chatId);
            });
        } else if (chat && typeof chat.openChatById === 'function') {
          chat.openChatById(item.chatId);
        } else if (typeof global.miyaLaunchApp === 'function') {
          global.miyaLaunchApp('chat');
        }
      } else if (item.source === 'forum') {
        if (typeof global.miyaLaunchApp === 'function') global.miyaLaunchApp('memo');
      }
    }, 120);
  }

  function deleteFavorite(item) {
    if (!item) return;
    var done = function () {
      if (global.miyaLogComments && typeof global.miyaLogComments.remove === 'function') {
        global.miyaLogComments.remove(item.id);
      }
      renderBody();
      toast('已取消收藏');
    };
    if (item.source === 'chat') {
      var st = store();
      if (st && typeof st.removeSavedMessage === 'function') {
        st.removeSavedMessage(item.rawId).then(done).catch(function () {});
      }
      return;
    }
    var fs = forumStore();
    if (fs && typeof fs.setPostBookmarked === 'function' && item.post) {
      fs.setPostBookmarked(item.post, false);
      done();
    }
  }

  /* ---------------- 今日 ---------------- */

  function scheduleContacts() {
    var its = itineraryStore();
    if (!its || typeof its.getSchedule !== 'function') return [];
    return contacts().filter(function (c) {
      try {
        return !!its.getSchedule(c.id);
      } catch (e) {
        return false;
      }
    });
  }

  function ensureTodayContact() {
    var list = scheduleContacts();
    if (state.contactId && list.some(function (c) { return c.id === state.contactId; })) return;
    state.contactId = list.length ? list[0].id : (contacts()[0] && contacts()[0].id) || '';
  }

  function renderToday() {
    var its = itineraryStore();
    var list = scheduleContacts();
    var contact = contactById(state.contactId);
    var chips = list.map(function (c) {
      return (
        '<button type="button" class="ml-chip' + (state.contactId === c.id ? ' is-active' : '') +
        '" data-ml-contact="' + esc(c.id) + '">' + esc(c.remarkName || c.name || '角色') + '</button>'
      );
    }).join('');

    var sch = its && contact && typeof its.getSchedule === 'function' ? its.getSchedule(contact.id) : null;
    var slice = sch && its && typeof its.resolveCurrentItinerarySlice === 'function'
      ? its.resolveCurrentItinerarySlice(sch)
      : null;

    var head =
      '<div class="ml-fav-head">' +
        '<p class="ml-fav-stat">今天 ' + todayIso() + '</p>' +
        (list.length ? '<div class="ml-chips">' + chips + '</div>' : '') +
      '</div>';

    if (!contact) {
      return '<section class="ml-sec">' + head + emptyToday('还没有联系人') + '</section>';
    }
    if (!sch) {
      return (
        '<section class="ml-sec">' + head +
          '<div class="ml-empty">' +
            '<p class="ml-empty__script">No Schedule</p>' +
            '<p>' + esc(contact.remarkName || contact.name) + ' 还没有行程。</p>' +
            '<p class="ml-empty__hint">「今日」直接读取行程轨迹，不会重复调用 API。</p>' +
            '<button type="button" class="ml-btn ml-btn--primary" data-ml-open-itinerary>去行程轨迹生成</button>' +
          '</div>' +
        '</section>'
      );
    }
    if (its && typeof its.isScheduleExpired === 'function' && its.isScheduleExpired(sch)) {
      return (
        '<section class="ml-sec">' + head +
          '<div class="ml-empty">' +
            '<p class="ml-empty__script">Expired</p>' +
            '<p>这一周的行程已经过期。</p>' +
            '<p class="ml-empty__hint">去行程轨迹重新生成后，这里会自动显示今天。</p>' +
            '<button type="button" class="ml-btn ml-btn--primary" data-ml-open-itinerary>去行程轨迹</button>' +
          '</div>' +
        '</section>'
      );
    }

    var day = slice ? slice.day : null;
    var nowSlot = slice ? slice.slot : null;
    var todaySlots = day && day.slots ? day.slots : [];

    return (
      '<section class="ml-sec">' + head +
        '<div class="ml-today-head">' +
          '<div>' +
            '<p class="ml-today-kicker">' + esc(day ? day.weekday : '') + ' · ' + esc(sch.weekTheme || '') + '</p>' +
            '<h2 class="ml-today-title">' + esc(contact.remarkName || contact.name) + ' 的一天</h2>' +
            (day && day.dayMood ? '<p class="ml-today-mood">' + esc(day.dayMood) + '</p>' : '') +
          '</div>' +
          '<button type="button" class="ml-btn" data-ml-open-itinerary>完整行程</button>' +
        '</div>' +
        (nowSlot
          ? '<article class="ml-now">' +
              '<p class="ml-now__kicker">此刻 ' + esc((slice && slice.clock) || (nowSlot.timeStart || '')) + '</p>' +
              '<h3 class="ml-now__title">' + esc(nowSlot.title || nowSlot.activity || '') + '</h3>' +
              (nowSlot.location ? '<p class="ml-now__loc">' + esc(nowSlot.location) + '</p>' : '') +
              (nowSlot.detail ? '<p class="ml-now__text">' + esc(nowSlot.detail) + '</p>' : '') +
              (nowSlot.innerNote ? '<p class="ml-now__note">「' + esc(nowSlot.innerNote) + '」</p>' : '') +
            '</article>'
          : '<div class="ml-empty ml-empty--slim"><p>现在没有正在进行的安排。</p></div>') +
        '<div class="ml-timeline">' +
          todaySlots.map(function (slot) {
            var isNow = nowSlot && slot === nowSlot;
            return (
              '<article class="ml-slot' + (isNow ? ' is-now' : '') + '">' +
                '<span class="ml-slot__time">' + esc(slot.timeStart || '') + '</span>' +
                '<div class="ml-slot__body">' +
                  '<strong class="ml-slot__title">' + esc(slot.title || slot.activity || '') + '</strong>' +
                  (slot.location ? '<span class="ml-slot__loc">' + esc(slot.location) + '</span>' : '') +
                  (slot.detail ? '<p class="ml-slot__text">' + esc(slot.detail) + '</p>' : '') +
                '</div>' +
              '</article>'
            );
          }).join('') +
        '</div>' +
      '</section>'
    );
  }

  function emptyToday(text) {
    return '<div class="ml-empty"><p class="ml-empty__script">Archive</p><p>' + esc(text) + '</p></div>';
  }

  /* ---------------- 纪念日 ---------------- */

  function nextHolidays() {
    var today = new Date();
    today.setHours(0, 0, 0, 0);
    var year = today.getFullYear();
    var out = [];
    HOLIDAYS.forEach(function (h) {
      var parts = h.md.split('-');
      var d = new Date(year, Number(parts[0]) - 1, Number(parts[1]));
      if (d < today) d = new Date(year + 1, Number(parts[0]) - 1, Number(parts[1]));
      out.push({
        name: h.name,
        date: d,
        days: Math.round((d - today) / 86400000)
      });
    });
    return out.sort(function (a, b) { return a.days - b.days; }).slice(0, 4);
  }

  function renderAnniv() {
    var cs = coupleStore();
    var contact = contactById(state.contactId) || contacts()[0];
    var space = cs && contact && typeof cs.getSpace === 'function' ? cs.getSpace(contact.id) : null;
    var annivHtml = '';

    if (space && space.status === 'open' && space.annivDate) {
      var days = typeof cs.daysTogether === 'function' ? cs.daysTogether(space.annivDate) : 0;
      annivHtml =
        '<article class="ml-anniv-card">' +
          '<p class="ml-anniv-kicker">OUR DAYS</p>' +
          '<p class="ml-anniv-days"><strong>' + days + '</strong><span>天</span></p>' +
          '<p class="ml-anniv-meta">从 ' + esc(space.annivDate) + ' 开始</p>' +
        '</article>';
    } else {
      annivHtml =
        '<div class="ml-empty ml-empty--slim">' +
          '<p>还没有在一起的日子。</p>' +
          '<p class="ml-empty__hint">在情侣空间里设置纪念日后会显示在这里。</p>' +
        '</div>';
    }

    return (
      '<section class="ml-sec">' +
        '<div class="ml-fav-head"><p class="ml-fav-stat">纪念日与节日</p></div>' +
        annivHtml +
        '<div class="ml-holidays">' +
          nextHolidays().map(function (h) {
            return (
              '<article class="ml-holiday">' +
                '<span class="ml-holiday__name">' + esc(h.name) + '</span>' +
                '<span class="ml-holiday__days"><strong>' + h.days + '</strong> 天</span>' +
                '<span class="ml-holiday__date">' + (h.date.getMonth() + 1) + '/' + h.date.getDate() + '</span>' +
              '</article>'
            );
          }).join('') +
        '</div>' +
        '<p class="ml-note">回到某一天生成/回顾事件：下一步接入。固定节日之外的农历节日暂未列入。</p>' +
      '</section>'
    );
  }

  /* ---------------- 框架 ---------------- */

  function renderBody() {
    if (!bodyEl) return;
    var keepTop = bodyEl.scrollTop;
    if (state.tab === 'today') {
      ensureTodayContact();
      bodyEl.innerHTML = renderToday();
    } else if (state.tab === 'anniv') {
      ensureTodayContact();
      bodyEl.innerHTML = renderAnniv();
    } else {
      bodyEl.innerHTML = renderFavorites();
    }
    var tabs = root.querySelectorAll('[data-ml-tab]');
    Array.prototype.forEach.call(tabs, function (btn) {
      btn.classList.toggle('is-active', btn.getAttribute('data-ml-tab') === state.tab);
    });
    bodyEl.scrollTop = keepTop;
  }

  function ensureRoot() {
    if (root) return root;
    root = document.createElement('div');
    root.id = 'miya-log-app';
    root.className = 'ml-app';
    root.hidden = true;
    root.innerHTML =
      '<header class="ml-head">' +
        '<button type="button" class="ml-back" data-ml-close aria-label="关闭">←</button>' +
        '<div class="ml-head__main">' +
          '<p class="ml-kicker">ARCHIVE</p>' +
          '<h1 class="ml-title">记录</h1>' +
        '</div>' +
      '</header>' +
      '<nav class="ml-tabs" aria-label="记录分类">' +
        '<button type="button" class="ml-tab is-active" data-ml-tab="fav">收藏</button>' +
        '<button type="button" class="ml-tab" data-ml-tab="today">今日</button>' +
        '<button type="button" class="ml-tab" data-ml-tab="anniv">纪念日</button>' +
      '</nav>' +
      '<main class="ml-body"></main>';
    document.body.appendChild(root);
    bodyEl = root.querySelector('.ml-body');

    root.addEventListener('click', function (e) {
      var t = e.target;
      if (!t || !t.closest) return;

      if (t.closest('[data-ml-close]')) {
        close();
        return;
      }
      var tab = t.closest('[data-ml-tab]');
      if (tab) {
        state.tab = tab.getAttribute('data-ml-tab');
        renderBody();
        return;
      }
      var filter = t.closest('[data-ml-filter]');
      if (filter) {
        state.filter = filter.getAttribute('data-ml-filter');
        renderBody();
        return;
      }
      var contactBtn = t.closest('[data-ml-contact]');
      if (contactBtn) {
        state.contactId = contactBtn.getAttribute('data-ml-contact');
        renderBody();
        return;
      }
      if (t.closest('[data-ml-open-itinerary]')) {
        close();
        setTimeout(function () {
          if (typeof global.miyaLaunchApp === 'function') global.miyaLaunchApp('itinerary');
        }, 120);
        return;
      }
      if (t.closest('[data-ml-select-mode]')) {
        state.selMode = !state.selMode;
        if (!state.selMode) state.selected = {};
        renderBody();
        return;
      }
      var check = t.closest('[data-ml-check]');
      if (check) {
        e.stopPropagation();
        var cid = check.getAttribute('data-ml-check');
        if (state.selected[cid]) delete state.selected[cid];
        else state.selected[cid] = 1;
        renderBody();
        return;
      }
      if (t.closest('[data-ml-sel-all]')) {
        allFavorites().forEach(function (item) {
          if (state.filter === 'all' || item.source === state.filter) state.selected[item.id] = 1;
        });
        renderBody();
        return;
      }
      if (t.closest('[data-ml-sel-clear]')) {
        state.selected = {};
        renderBody();
        return;
      }
      if (t.closest('[data-ml-sel-gen]')) {
        generateSelected();
        return;
      }
      var panelBtn = t.closest('[data-ml-panel]');
      if (panelBtn) {
        e.stopPropagation();
        var pid = panelBtn.getAttribute('data-ml-id');
        var next = panelBtn.getAttribute('data-ml-panel');
        state.panels[pid] = state.panels[pid] === next ? '' : next;
        renderBody();
        return;
      }
      var genBtn = t.closest('[data-ml-gen]');
      if (genBtn) {
        e.stopPropagation();
        var gid = genBtn.getAttribute('data-ml-gen');
        var gitem = findFavorite(gid);
        if (gitem) generateOne(gitem);
        return;
      }
      var del = t.closest('[data-ml-del]');
      if (del) {
        e.stopPropagation();
        var id = del.getAttribute('data-ml-del');
        var target = findFavorite(id);
        if (!target) return;
        var run = function () { deleteFavorite(target); };
        if (global.miyaDialog && typeof global.miyaDialog.confirm === 'function') {
          global.miyaDialog
            .confirm({ title: '取消收藏', message: '从收藏夹移除这条？来源里的内容不会被删除。' })
            .then(function (ok) { if (ok) run(); });
        } else {
          run();
        }
        return;
      }
      var open = t.closest('[data-ml-open]');
      if (open) {
        if (Date.now() < suppressClickUntil) return;
        var oid = open.getAttribute('data-ml-open');
        var item = findFavorite(oid);
        if (!item) return;
        if (state.selMode) {
          if (state.selected[item.id]) delete state.selected[item.id];
          else state.selected[item.id] = 1;
          renderBody();
          return;
        }
        openFavorite(item);
      }
    });
    var pressTimer = 0;
    var pressItem = null;
    var pressX = 0;
    var pressY = 0;

    root.addEventListener('pointerdown', function (e) {
      if (!state.open || state.selMode) return;
      var card = e.target.closest('[data-ml-open]');
      if (!card) return;
      if (e.target.closest('button, input, .ml-fav-panel')) return;
      pressItem = card.getAttribute('data-ml-open');
      pressX = e.clientX;
      pressY = e.clientY;
      if (pressTimer) clearTimeout(pressTimer);
      pressTimer = setTimeout(function () {
        pressTimer = 0;
        var item = findFavorite(pressItem);
        if (!item || state.busy[item.id]) return;
        if (global.miyaLogComments && global.miyaLogComments.get(item.id)) return;
        suppressClickUntil = Date.now() + 600;
        generateOne(item);
      }, 650);
    });
    root.addEventListener('pointermove', function (e) {
      if (!pressTimer) return;
      if (Math.abs(e.clientX - pressX) > 8 || Math.abs(e.clientY - pressY) > 8) {
        clearTimeout(pressTimer);
        pressTimer = 0;
      }
    });
    root.addEventListener('pointerup', function () {
      if (pressTimer) {
        clearTimeout(pressTimer);
        pressTimer = 0;
      }
    });
    root.addEventListener('pointercancel', function () {
      if (pressTimer) {
        clearTimeout(pressTimer);
        pressTimer = 0;
      }
    });

    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && state.open) close();
    });
    return root;
  }

  function toast(msg) {
    if (global.miyaChatApp && typeof global.miyaChatApp.toast === 'function') {
      global.miyaChatApp.toast(msg);
    }
  }

  function open() {
    ensureRoot();
    state.open = true;
    state.tab = 'fav';
    state.filter = 'all';
    root.hidden = false;
    requestAnimationFrame(function () {
      root.classList.add('is-open');
    });
    renderBody();
    if (global.miyaLogComments && typeof global.miyaLogComments.ensure === 'function') {
      global.miyaLogComments.ensure().then(function () {
        if (state.open && state.tab === 'fav') renderBody();
      });
    }
    if (timer) clearInterval(timer);
    timer = setInterval(function () {
      if (state.tab === 'today') renderBody();
    }, 60000);
  }

  function close() {
    if (!root || !state.open) return;
    state.open = false;
    if (timer) {
      clearInterval(timer);
      timer = 0;
    }
    root.classList.remove('is-open');
    setTimeout(function () {
      root.hidden = true;
    }, 180);
  }

  global.miyaLogApp = {
    open: open,
    close: close
  };
})(window);

