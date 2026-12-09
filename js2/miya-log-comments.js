/**
 * miya-log-comments.js — 收藏段评/当时
 *
 * 一条收藏调用一次模型，同时生成：
 *   comment：角色对这条回忆的「段评」
 *   scene：角色「当时」在做什么
 * 结果存 miya-log-comments-v1（kv，自动落 IndexedDB）
 */
(function (global) {
  'use strict';

  var KEY = 'miya-log-comments-v1';
  var cache = null;
  var loading = null;

  function cfg() {
    if (typeof global.miyaGetApiConfigCached === 'function') {
      return global.miyaGetApiConfigCached() || {};
    }
    return {};
  }

  function resolveApi() {
    var c = cfg();
    var base = String(c.summaryBaseUrl || '').trim() || String(c.baseUrl || '').trim();
    var key = String(c.summaryApiKey || '').trim() || String(c.apiKey || '').trim();
    var model = String(c.summaryModel || '').trim() || String(c.model || '').trim();
    return { base: base, key: key, model: model };
  }

  function normalizeBase(base) {
    var t = String(base || '').trim().replace(/\/+$/, '');
    if (!t) return '';
    try {
      var u = new URL(t);
      var path = (u.pathname || '/').replace(/\/+$/, '');
      var segs = path.split('/').filter(Boolean);
      if (segs.length && segs[segs.length - 1].toLowerCase() === 'v1') return u.origin + path;
      if (!path || path === '/') return u.origin + '/v1';
      return u.origin + path + '/v1';
    } catch (e) {
      return t.toLowerCase().endsWith('/v1') ? t : t + '/v1';
    }
  }

  function load() {
    if (cache) return Promise.resolve(cache);
    if (loading) return loading;
    loading = new Promise(function (resolve) {
      var finish = function (v) {
        cache = v && typeof v === 'object' ? v : {};
        resolve(cache);
      };
      if (typeof global.miyaReadLsJsonKey === 'function') {
        global.miyaReadLsJsonKey(KEY, null)
          .then(function (v) {
            finish(v);
          })
          .catch(function () {
            finish(null);
          });
      } else {
        try {
          finish(JSON.parse(localStorage.getItem(KEY) || 'null'));
        } catch (e) {
          finish(null);
        }
      }
    });
    return loading;
  }

  function save() {
    if (typeof global.miyaWriteLsJsonKey === 'function') {
      return global.miyaWriteLsJsonKey(KEY, cache || {}).catch(function () {});
    }
    try {
      localStorage.setItem(KEY, JSON.stringify(cache || {}));
    } catch (e) {}
    return Promise.resolve();
  }

  function get(id) {
    return (cache && cache[id]) || null;
  }

  function remove(id) {
    if (!cache || !cache[id]) return Promise.resolve();
    delete cache[id];
    return save();
  }

  function fmtDate(ts) {
    var d = new Date(Number(ts) || Date.now());
    var p = function (n) {
      return n < 10 ? '0' + n : '' + n;
    };
    return d.getFullYear() + '/' + p(d.getMonth() + 1) + '/' + p(d.getDate());
  }

  function buildContext(item) {
    var ctx = {
      charName: '',
      userName: '',
      relation: '',
      when: fmtDate(item.at),
      body: item.text || '',
      before: ''
    };
    var st = global.miyaChatStore;
    if (!st) return ctx;
    try {
      var profile = st.getActiveProfile ? st.getActiveProfile() : null;
      ctx.userName = (profile && (profile.name || profile.nickname)) || '用户';
      if (item.source === 'chat' && item.chatId) {
        var chat = st.findChat ? st.findChat(item.chatId) : null;
        var contact = chat && st.findContact ? st.findContact(chat.contactId) : null;
        ctx.charName = contact ? contact.remarkName || contact.name || '角色' : item.title || '角色';
        var msgs = st.getMessages ? st.getMessages(item.chatId) || [] : [];
        var idx = -1;
        for (var i = 0; i < msgs.length; i++) {
          if (msgs[i] && item.messageId && msgs[i].id === item.messageId) {
            idx = i;
            break;
          }
        }
        if (idx < 0) {
          for (var j = msgs.length - 1; j >= 0; j--) {
            if (msgs[j] && String(msgs[j].content || '').trim() === String(item.text || '').trim()) {
              idx = j;
              break;
            }
          }
        }
        if (idx >= 0) {
          var start = Math.max(0, idx - 6);
          var end = Math.min(msgs.length, idx + 7);
          var lines = [];
          for (var k = start; k < end; k++) {
            var m = msgs[k];
            if (!m || m.deleted) continue;
            if (m.role !== 'user' && m.role !== 'assistant') continue;
            var who = m.role === 'user' ? ctx.userName : ctx.charName;
            var body = String(m.content || '').trim();
            if (!body) continue;
            lines.push(who + '：' + body.slice(0, 260));
          }
          ctx.before = lines.join('\n').slice(0, 1800);
        }
      } else if (item.source === 'forum' && item.post) {
        ctx.charName = item.post.authorDisplay || item.title || '角色';
        ctx.body = String(item.post.text || item.text || '').trim();
        ctx.before = '';
      }
    } catch (e) {}
    return ctx;
  }

  function buildPrompt(item, ctx) {
    var charName = ctx.charName || '这个角色';
    var userName = ctx.userName || '用户';
    var source = item.source === 'chat' ? '聊天收藏' : '论坛收藏';
    return (
      '你正在扮演「' + charName + '」。\n' +
      '下面是 ' + userName + ' 收藏的一段回忆（' + source + '，' + ctx.when + '）。\n' +
      (ctx.before ? '【当时的上下文】\n' + ctx.before + '\n' : '') +
      '【这条收藏】\n' + String(ctx.body || '').slice(0, 800) + '\n\n' +
      '请以「' + charName + '」的第一人称，直接输出两段，不要解释、不要加标题以外的内容：\n' +
      '【段评】20-60 字。像在回忆旁边写的一句旁批，写出你此刻看到这条收藏时的情绪、在意或嘴硬，不要复述原文。\n' +
      '【当时】30-80 字。写这件事发生时你正在做什么、在哪里、心情如何；只能根据上下文合理推断，不要编造新的重大事件。'
    );
  }

  function parseBlocks(text) {
    var t = String(text || '').trim();
    var clean = t.replace(/\*\*/g, '').replace(/^#{1,6}\s*/gm, '').trim();
    var comment = '';
    var scene = '';
    var mc = clean.match(/【\s*段评\s*】([\s\S]*?)(?=【\s*当时\s*】|$)/);
    if (mc) comment = String(mc[1] || '').trim();
    var ms = clean.match(/【\s*当时\s*】([\s\S]*)$/);
    if (ms) scene = String(ms[1] || '').trim();
    if (!comment && !scene) {
      var mc2 = clean.match(/段评\s*[:：]\s*([\s\S]*?)(?=当时\s*[:：]|$)/);
      if (mc2) comment = String(mc2[1] || '').trim();
      var ms2 = clean.match(/当时\s*[:：]\s*([\s\S]*)$/);
      if (ms2) scene = String(ms2[1] || '').trim();
    }
    if (!comment && !scene) comment = clean;
    comment = comment.replace(/^[「『"']+|[」』"']+$/g, '').trim();
    scene = scene.replace(/^[「『"']+|[」』"']+$/g, '').trim();
    return { comment: comment, scene: scene };
  }

  function request(item) {
    var api = resolveApi();
    if (!api.base || !api.key || !api.model) {
      return Promise.reject(new Error('请先配置 API（记忆 API 或聊天 API）'));
    }
    var ctx = buildContext(item);
    var prompt = buildPrompt(item, ctx);
    var base = normalizeBase(api.base);
    var ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    var timer = 0;
    var init = {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + api.key
      },
      body: JSON.stringify({
        model: api.model,
        temperature: 0.8,
        messages: [{ role: 'user', content: prompt }]
      })
    };
    if (ctrl) {
      init.signal = ctrl.signal;
      timer = setTimeout(function () {
        try {
          ctrl.abort();
        } catch (e) {}
      }, 60000);
    }
    return fetch(base + '/chat/completions', init)
      .then(function (r) {
        if (timer) clearTimeout(timer);
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      })
      .then(function (data) {
        var text = '';
        if (data && data.choices && data.choices[0] && data.choices[0].message) {
          text = String(data.choices[0].message.content || '').trim();
        }
        if (!text) throw new Error('模型返回为空');
        var parsed = parseBlocks(text);
        if (!parsed.comment && !parsed.scene) throw new Error('没有解析到内容');
        return parsed;
      })
      .catch(function (e) {
        if (timer) clearTimeout(timer);
        throw new Error((e && e.message) || '生成失败');
      });
  }

  async function generate(item) {
    await load();
    var parsed = await request(item);
    cache[item.id] = {
      comment: parsed.comment,
      scene: parsed.scene,
      at: Date.now(),
      model: resolveApi().model
    };
    await save();
    return cache[item.id];
  }

  async function generateMany(items, onProgress) {
    await load();
    var total = (items || []).length;
    var done = 0;
    var failed = 0;
    for (var i = 0; i < total; i++) {
      try {
        await generate(items[i]);
        done += 1;
      } catch (e) {
        failed += 1;
      }
      if (typeof onProgress === 'function') {
        onProgress({ done: done, failed: failed, total: total, index: i, item: items[i] });
      }
    }
    return { done: done, failed: failed, total: total };
  }

  global.miyaLogComments = {
    KEY: KEY,
    ensure: load,
    get: get,
    generate: generate,
    generateMany: generateMany,
    remove: remove,
    _parseBlocks: parseBlocks
  };
})(window);
