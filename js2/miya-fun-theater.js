/**
 * miya-fun-theater.js — 娱乐 · 小剧场
 *
 * 小剧场剧本存储：kv key `miya-fun-theaters-v1`
 *   { version: 1, scripts: [TheaterScript, ...] }
 *
 * 兼容社区里“关键词 + 规则 + HTML 模板”的文档：
 *   - 导入 .docx / .txt / .md / .html / .htm，或直接粘贴
 *   - 自动提取触发词
 *   - 生成时读取角色人设/世界书/记忆/近期对话（只读）
 *   - 结果只在独立沙箱 iframe 显示，不写聊天、不写记忆
 */
(function (global) {
  'use strict';

  var KEY = 'miya-fun-theaters-v1';
  var RESULTS_KEY = 'miya-fun-theater-results-v1';
  var SCHEMA = 1;
  var MAX_INSTRUCTION = 200000;
  var MAX_NAME = 60;
  var MAX_TRIGGER = 80;
  var MAX_RESULTS = 20;
  var MAX_RESULT_SIZE = 800000;

  var cache = null;
  var ready = null;
  var resultsCache = null;
  var resultsReady = null;

  function clone(v) {
    try {
      return JSON.parse(JSON.stringify(v));
    } catch (e) {
      return v;
    }
  }

  function asStr(v) {
    return String(v == null ? '' : v).trim();
  }

  function normalizeScript(raw) {
    var r = raw && typeof raw === 'object' ? raw : {};
    return {
      schema: SCHEMA,
      id: asStr(r.id),
      source: r.source === 'builtin' ? 'builtin' : 'user',
      name: asStr(r.name),
      trigger: asStr(r.trigger),
      instruction: String(r.instruction == null ? '' : r.instruction),
      icon: asStr(r.icon) || '🎭',
      createdAt: Number(r.createdAt) || 0,
      updatedAt: Number(r.updatedAt) || 0
    };
  }

  function validateScript(raw) {
    var r = normalizeScript(raw);
    var errors = [];
    if (!r.name) errors.push('剧本名称不能为空');
    else if (r.name.length > MAX_NAME) errors.push('剧本名称不能超过 ' + MAX_NAME + ' 字');
    if (r.trigger.length > MAX_TRIGGER) errors.push('触发词不能超过 ' + MAX_TRIGGER + ' 字');
    if (!r.instruction.trim()) errors.push('剧本内容不能为空');
    else if (r.instruction.length > MAX_INSTRUCTION) errors.push('剧本内容过长');
    return { ok: errors.length === 0, errors: errors, script: r };
  }

  function ensure() {
    if (cache) return Promise.resolve(cache);
    if (ready) return ready;
    ready = new Promise(function (resolve) {
      function finish(raw) {
        var list = raw && Array.isArray(raw.scripts) ? raw.scripts : [];
        cache = list.map(normalizeScript);
        resolve(cache);
      }
      if (typeof global.miyaReadLsJsonKey === 'function') {
        global.miyaReadLsJsonKey(KEY, null)
          .then(function (v) { finish(v); })
          .catch(function () { finish(null); });
      } else {
        try {
          finish(JSON.parse(localStorage.getItem(KEY) || 'null'));
        } catch (e) {
          finish(null);
        }
      }
    });
    return ready;
  }

  function persist(list) {
    cache = list;
    var payload = { version: 1, scripts: list };
    if (typeof global.miyaWriteLsJsonKey === 'function') {
      return global.miyaWriteLsJsonKey(KEY, payload).catch(function () {});
    }
    try {
      localStorage.setItem(KEY, JSON.stringify(payload));
    } catch (e) {}
    return Promise.resolve();
  }

  function newId() {
    return 'th_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
  }

  async function listScripts() {
    var list = await ensure();
    return list.slice().sort(function (a, b) {
      return (b.updatedAt || 0) - (a.updatedAt || 0);
    }).map(clone);
  }

  async function getScript(id) {
    var list = await ensure();
    var found = list.find(function (r) { return r.id === id; });
    return found ? clone(found) : null;
  }

  async function saveScript(raw) {
    var result = validateScript(raw);
    if (!result.ok) {
      var err = new Error(result.errors.join('；'));
      err.errors = result.errors;
      throw err;
    }
    var list = await ensure();
    var item = result.script;
    var now = Date.now();
    var existing = item.id ? list.find(function (r) { return r.id === item.id; }) : null;
    if (!item.id) item.id = newId();
    if (!existing) {
      item.createdAt = now;
      item.source = 'user';
    } else {
      item.createdAt = existing.createdAt || now;
    }
    item.updatedAt = now;
    var idx = list.findIndex(function (r) { return r.id === item.id; });
    if (idx >= 0) list[idx] = item;
    else list.push(item);
    await persist(list);
    return clone(item);
  }

  async function removeScript(id) {
    var list = await ensure();
    var found = list.find(function (r) { return r.id === id; });
    if (!found) return false;
    if (found.source === 'builtin') {
      var err = new Error('内置剧本不能删除');
      err.errors = ['内置剧本不能删除'];
      throw err;
    }
    await persist(list.filter(function (r) { return r.id !== id; }));
    return true;
  }

  /* ---------------- 演出记录（本地回顾，不写记忆） ---------------- */

  function normalizeResult(raw) {
    var r = raw && typeof raw === 'object' ? raw : {};
    var kind = r.kind === 'text' ? 'text' : 'html';
    var html = String(r.html || '');
    var text = String(r.text || '');
    if (!html && text) kind = 'text';
    if (html && !text) kind = 'html';
    return {
      schema: SCHEMA,
      id: asStr(r.id),
      scriptId: asStr(r.scriptId),
      scriptName: asStr(r.scriptName),
      trigger: asStr(r.trigger),
      characterId: asStr(r.characterId),
      characterName: asStr(r.characterName),
      kind: kind,
      html: html,
      text: text,
      excerpt: asStr(r.excerpt),
      createdAt: Number(r.createdAt) || 0
    };
  }

  function makeExcerpt(r) {
    var s = r.text || r.html || '';
    if (!r.text && r.html) {
      s = s
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<[^>]+>/g, ' ');
    }
    return String(s || '').replace(/\s+/g, ' ').trim().slice(0, 140);
  }

  function ensureResults() {
    if (resultsCache) return Promise.resolve(resultsCache);
    if (resultsReady) return resultsReady;
    resultsReady = new Promise(function (resolve) {
      function finish(raw) {
        var list = raw && Array.isArray(raw.results) ? raw.results : [];
        resultsCache = list.map(normalizeResult);
        resolve(resultsCache);
      }
      if (typeof global.miyaReadLsJsonKey === 'function') {
        global.miyaReadLsJsonKey(RESULTS_KEY, null)
          .then(function (v) { finish(v); })
          .catch(function () { finish(null); });
      } else {
        try {
          finish(JSON.parse(localStorage.getItem(RESULTS_KEY) || 'null'));
        } catch (e) {
          finish(null);
        }
      }
    });
    return resultsReady;
  }

  function persistResults(list) {
    resultsCache = list;
    var payload = { version: 1, results: list };
    if (typeof global.miyaWriteLsJsonKey === 'function') {
      return global.miyaWriteLsJsonKey(RESULTS_KEY, payload).catch(function () {});
    }
    try {
      localStorage.setItem(RESULTS_KEY, JSON.stringify(payload));
    } catch (e) {}
    return Promise.resolve();
  }

  async function listResults(filter) {
    filter = filter && typeof filter === 'object' ? filter : {};
    var list = await ensureResults();
    var out = list.slice().sort(function (a, b) {
      return (b.createdAt || 0) - (a.createdAt || 0);
    });
    if (filter.scriptId) {
      out = out.filter(function (r) { return r.scriptId === filter.scriptId; });
    }
    if (Number(filter.limit) > 0) out = out.slice(0, Number(filter.limit));
    return out.map(clone);
  }

  async function getResult(id) {
    var list = await ensureResults();
    var found = list.find(function (r) { return r.id === id; });
    return found ? clone(found) : null;
  }

  async function saveResult(raw) {
    var item = normalizeResult(raw);
    if (!item.html && !item.text) throw new Error('演出内容为空');
    if (item.html.length + item.text.length > MAX_RESULT_SIZE) throw new Error('演出结果过大，未保存');
    var list = await ensureResults();
    if (!item.id) item.id = 'thr_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
    if (!item.createdAt) item.createdAt = Date.now();
    if (!item.excerpt) item.excerpt = makeExcerpt(item);
    list.unshift(item);
    list.sort(function (a, b) { return (b.createdAt || 0) - (a.createdAt || 0); });
    if (list.length > MAX_RESULTS) list.length = MAX_RESULTS;
    await persistResults(list);
    return clone(item);
  }

  async function removeResult(id) {
    var list = await ensureResults();
    var next = list.filter(function (r) { return r.id !== id; });
    if (next.length === list.length) return false;
    await persistResults(next);
    return true;
  }

  /* ---------------- 社区文档兼容 ---------------- */

  function decodeXml(s) {
    return String(s || '')
      .replace(/&#(\d+);/g, function (m, n) {
        try { return String.fromCodePoint(Number(n)); } catch (e) { return m; }
      })
      .replace(/&#x([0-9a-f]+);/gi, function (m, n) {
        try { return String.fromCodePoint(parseInt(n, 16)); } catch (e) { return m; }
      })
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'");
  }

  function extractDocxText(xml) {
    var t = String(xml || '');
    t = t.replace(/<w:tab[^>]*\/>/g, '\t');
    t = t.replace(/<w:br[^>]*\/>/g, '\n');
    t = t.replace(/<\/w:p>/g, '\n');
    t = t.replace(/<[^>]+>/g, '');
    t = decodeXml(t);
    t = t.replace(/\r/g, '');
    t = t.replace(/\n{3,}/g, '\n\n');
    return t.trim();
  }

  function extractTrigger(text) {
    var t = String(text || '');
    var patterns = [
      /触发关键词\s*[：:]\s*[「【\[（("']?([^\n」】\]）)"']{1,80})/,
      /Trigger\s*word\s*[：:]\s*[「【\[（("']?([^\n」】\]）)"']{1,80})/i,
      /(?:触发词|关键词|Trigger)\s*[：:]\s*[「【\[（("']?([^\n」】\]）)"']{1,80})/i
    ];
    for (var i = 0; i < patterns.length; i++) {
      var m = t.match(patterns[i]);
      if (m && m[1]) {
        var v = m[1].trim().replace(/^[「【\[（("']+|[」】\]）)"']+$/g, '');
        if (v) return v;
      }
    }
    return '';
  }

  function defaultName(fileName, text) {
    var base = String(fileName || '').replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim();
    if (base) return base.slice(0, MAX_NAME);
    var lines = String(text || '').split(/\n/).map(function (s) { return s.trim(); }).filter(Boolean);
    return (lines[0] || '未命名小剧场').slice(0, MAX_NAME);
  }

  function parseImport(text, fileName) {
    var instruction = String(text == null ? '' : text).trim();
    return {
      name: defaultName(fileName, instruction),
      trigger: extractTrigger(instruction),
      instruction: instruction
    };
  }

  function readTextFile(file) {
    if (file && typeof file.text === 'function') return file.text();
    return new Promise(function (resolve, reject) {
      var fr = new FileReader();
      fr.onload = function () { resolve(String(fr.result || '')); };
      fr.onerror = function () { reject(new Error('文件读取失败')); };
      fr.readAsText(file);
    });
  }

  async function readFile(file) {
    if (!file) throw new Error('没有选择文件');
    var name = String(file.name || '');
    var ext = (name.match(/\.([^.]+)$/) || ['', ''])[1].toLowerCase();
    var text = '';
    if (ext === 'docx') {
      if (!global.JSZip || typeof global.JSZip.loadAsync !== 'function') {
        throw new Error('DOCX 解析组件未加载');
      }
      var buf = await file.arrayBuffer();
      var zip = await global.JSZip.loadAsync(buf);
      var entry = zip.file('word/document.xml');
      if (!entry) throw new Error('DOCX 中没有 document.xml');
      var xml = await entry.async('string');
      text = extractDocxText(xml);
    } else if (ext === 'txt' || ext === 'md' || ext === 'html' || ext === 'htm' || ext === '') {
      text = await readTextFile(file);
    } else {
      throw new Error('只支持 .docx / .txt / .md / .html');
    }
    return parseImport(text, name);
  }

  /* ---------------- 上下文与生成 ---------------- */

  function buildReadOnlyContext(contact, profileId) {
    var bridge = global.miyaFunSayGuessBridge;
    if (contact && bridge && typeof bridge.buildFullCharacterContext === 'function') {
      try {
        var ctx = bridge.buildFullCharacterContext(contact, profileId || '');
        if (ctx && ctx.text) return String(ctx.text);
      } catch (e) {}
    }
    if (!contact) return '';
    var parts = [];
    parts.push('【角色名】' + (contact.name || '角色'));
    if (contact.persona) parts.push('【角色人设】\n' + String(contact.persona).slice(0, 1500));
    if (contact.relationship) parts.push('【关系】' + contact.relationship);
    return parts.join('\n\n');
  }

  function fallbackNames(contact, profile) {
    return {
      char: (contact && contact.name) || '角色',
      user: (profile && profile.name) || '你'
    };
  }

  function replacePlaceholders(text, contact, profile) {
    var names = fallbackNames(contact, profile);
    return String(text || '')
      .replace(/\{\{\s*char\s*\}\}/gi, names.char)
      .replace(/\{\{\s*user\s*\}\}/gi, names.user)
      .replace(/\{\{\s*角色名字\s*\}\}/g, names.char);
  }

  function extractHtml(text) {
    var t = String(text || '').trim();
    if (!t) return '';
    var full = t.match(/<!DOCTYPE[\s\S]*<\/html>/i);
    if (full) return full[0];
    var html = t.match(/<html[\s\S]*<\/html>/i);
    if (html) return html[0];
    var start = t.search(/<(?:div|section|main|article)[\s>]/i);
    if (start < 0) return '';
    var headTag = t.slice(start + 1).match(/^[a-zA-Z0-9]+/);
    var tag = headTag ? headTag[0].toLowerCase() : 'div';
    var close = '</' + tag + '>';
    var end = t.toLowerCase().lastIndexOf(close);
    if (end <= start) return '';
    return t.slice(start, end + close.length);
  }

  function wrapHtml(html) {
    if (/<!DOCTYPE|<html[\s>]/i.test(html)) return html;
    return (
      '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8">' +
      '<meta name="viewport" content="width=device-width,initial-scale=1.0">' +
      '<style>html,body{margin:0;padding:0;background:transparent}</style>' +
      '</head><body>' + html + '</body></html>'
    );
  }

  function parseOutput(raw, contact, profile) {
    var rawText = String(raw == null ? '' : raw).trim();
    var cleaned = rawText.replace(/^```(?:html)?\s*/i, '').replace(/\s*```$/i, '').trim();
    cleaned = replacePlaceholders(cleaned, contact, profile);
    var html = extractHtml(cleaned);
    if (html) {
      return {
        kind: 'html',
        html: wrapHtml(html),
        text: '',
        raw: rawText
      };
    }
    return {
      kind: 'text',
      html: '',
      text: cleaned,
      raw: rawText
    };
  }

  function buildPrompt(script, options) {
    options = options && typeof options === 'object' ? options : {};
    var contact = options.contact || null;
    var profile = options.profile || null;
    var context = buildReadOnlyContext(contact, options.profileId || '');
    if (context.length > 20000) context = context.slice(0, 20000) + '\n…(上下文截断)';

    var parts = [];
    if (context) {
      parts.push(
        '【角色与用户背景（只读上下文，来自角色资料 / 世界书 / 记忆 / 近期对话）】\n' + context
      );
    }
    parts.push('【小剧场剧本（必须遵守）】\n' + String(script.instruction || ''));
    parts.push('【触发条件】\n用户已发送触发词 / 请求：' + (script.trigger || '开始小剧场'));
    if (options.extra) parts.push('【本次补充要求】\n' + String(options.extra));
    parts.push(
      '【执行要求】\n' +
      '现在直接执行上面的剧本。严格遵守剧本里的触发条件、内容规则和输出格式；' +
      '如果剧本要求 HTML，就只输出完整 HTML；如果要求文本，就只输出文本。' +
      '不要解释，不要输出代码块，不要把内容写入聊天或记忆。'
    );
    return parts.join('\n\n');
  }

  async function generate(script, options) {
    if (!script || !script.instruction) throw new Error('剧本内容为空');
    options = options && typeof options === 'object' ? options : {};
    var bridge = global.miyaForumBridge;
    var call = null;
    if (bridge && typeof bridge.callMainChatCompletionsRaw === 'function') {
      call = bridge.callMainChatCompletionsRaw.bind(bridge);
    } else if (bridge && typeof bridge.callChatCompletionsRaw === 'function') {
      call = bridge.callChatCompletionsRaw.bind(bridge);
    }
    if (!call) throw new Error('AI 调用未就绪，请先配置 API');

    var contact = options.contact || null;
    var profile = options.profile || null;
    if (!profile && contact && typeof global.miyaChatStore === 'object' && global.miyaChatStore) {
      try {
        var cs = global.miyaChatStore;
        var chat = cs.findChatByContact ? cs.findChatByContact(contact.id, '') : null;
        if (chat && chat.profileId && cs.getProfiles) {
          var profiles = cs.getProfiles() || [];
          profile = profiles.find(function (p) { return String(p.id) === String(chat.profileId); }) || null;
        }
      } catch (e) {}
    }

    var systemHint =
      '你是独立的“小剧场”生成器。严格遵循用户提供的剧本/世界书指令、触发条件和输出格式。' +
      '这是独立剧场：允许读取给定的角色与用户背景，但不要询问是否发送，不要把输出写入聊天、记忆或长期资料。' +
      '如果剧本要求 HTML，只输出 HTML；如果要求纯文本，只输出文本。不要解释，不要输出代码块。';
    var prompt = buildPrompt(script, {
      contact: contact,
      profile: profile,
      profileId: options.profileId || '',
      extra: options.extra || ''
    });
    var reqOpts = {
      max_tokens: Number(options.maxTokens) > 0 ? Number(options.maxTokens) : 8000,
      temperature: options.temperature != null ? Number(options.temperature) : 0.85,
      timeoutMs: 180000,
      skipUniversalWorldbook: true,
      skipLengthCheck: true,
      useEngineExtract: true,
      contentOnly: true,
      disableThinking: true
    };
    var raw = await call(systemHint, prompt, [], reqOpts);
    return parseOutput(raw, contact, profile);
  }

  global.miyaFunTheater = {
    KEY: KEY,
    RESULTS_KEY: RESULTS_KEY,
    SCHEMA: SCHEMA,
    normalizeScript: normalizeScript,
    validateScript: validateScript,
    listScripts: listScripts,
    getScript: getScript,
    saveScript: saveScript,
    removeScript: removeScript,
    listResults: listResults,
    getResult: getResult,
    saveResult: saveResult,
    removeResult: removeResult,
    extractTrigger: extractTrigger,
    extractDocxText: extractDocxText,
    parseImport: parseImport,
    readFile: readFile,
    buildReadOnlyContext: buildReadOnlyContext,
    buildPrompt: buildPrompt,
    parseOutput: parseOutput,
    generate: generate
  };
})(window);
