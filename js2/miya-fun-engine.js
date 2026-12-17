/**
 * miya-fun-engine.js — 娱乐 · 自定义玩法对局引擎
 *
 * 会话存储：kv key `miya-fun-sessions-v1`
 *   { version: 1, sessions: [GameSession, ...] }
 *
 * 规则快照随会话保存；即使规则卡之后被改名/删除，这局仍按开局时规则运行。
 *
 * 阶段语义：
 *   - actor: user / char / ai / all
 *     user / all 会停下来等玩家输入；char / ai 由宿主自动推进
 *   - 每回合按 phases 顺序执行；跑完最后一个阶段 → round + 1，从第 1 阶段重来
 *   - 规则没有 phases 时使用默认流程：玩家行动 → 角色回应 → 回合结算
 *
 * 宿主 host(ctx) 约定：
 *   返回 Promise<string | { text, updates, winner }>
 *   updates: [{ key, op: 'add'|'set', value }]
 *   winner: '' / 'user' / 'char' / 'draw'
 */
(function (global) {
  'use strict';

  var KEY = 'miya-fun-sessions-v1';
  var SCHEMA = 1;

  var DEFAULT_PHASES = [
    {
      id: 'action',
      name: '玩家行动',
      actor: 'user',
      input: 'text',
      instruction: '根据玩法目标行动；有可选行动时优先使用；输入你想做的事或想说的话。',
      choices: []
    },
    {
      id: 'char',
      name: '角色回应',
      actor: 'char',
      input: 'none',
      instruction: '以角色身份回应玩家的行动，遵守角色设定与安全边界。',
      choices: []
    },
    {
      id: 'judge',
      name: '回合结算',
      actor: 'ai',
      input: 'none',
      instruction: '以主持人身份结算这一回合：说明结果、更新变量，并推进到下一回合。',
      choices: []
    }
  ];

  var cache = null;
  var ready = null;
  var busy = {};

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

  function asInt(v, fallback) {
    var n = parseInt(v, 10);
    return Number.isFinite(n) ? n : fallback;
  }

  function rulesApi() {
    return global.miyaFunRules || null;
  }

  function getFlow(session) {
    var rule = session && session.rule;
    if (rule && Array.isArray(rule.phases) && rule.phases.length) return rule.phases;
    return DEFAULT_PHASES;
  }

  function currentPhase(session) {
    var flow = getFlow(session);
    return flow[session.phaseIndex] || null;
  }

  function normalizeSession(raw) {
    var s = raw && typeof raw === 'object' ? raw : {};
    var rule = s.rule && typeof s.rule === 'object' ? s.rule : {};
    var api = rulesApi();
    if (api && typeof api.normalizeRule === 'function' && rule.name) {
      try {
        rule = api.normalizeRule(rule);
      } catch (e) {}
    }
    return {
      schema: SCHEMA,
      id: asStr(s.id),
      ruleId: asStr(s.ruleId),
      rule: rule,
      flowSource: s.flowSource === 'rule' ? 'rule' : 'default',
      status: ['playing', 'won', 'lost', 'ended'].indexOf(s.status) >= 0 ? s.status : 'playing',
      round: Math.max(1, asInt(s.round, 1)),
      phaseIndex: Math.max(0, asInt(s.phaseIndex, 0)),
      turn: asStr(s.turn),
      vars: s.vars && typeof s.vars === 'object' ? s.vars : {},
      roles: s.roles && typeof s.roles === 'object' ? s.roles : {},
      log: Array.isArray(s.log) ? s.log : [],
      winner: asStr(s.winner),
      chatId: asStr(s.chatId),
      contactId: asStr(s.contactId),
      context: asStr(s.context),
      character: s.character,
      startedAt: asInt(s.startedAt, Date.now()),
      endedAt: asInt(s.endedAt, 0),
      createdAt: asInt(s.createdAt, Date.now()),
      updatedAt: asInt(s.updatedAt, Date.now())
    };
  }

  function ensure() {
    if (cache) return Promise.resolve(cache);
    if (ready) return ready;
    ready = new Promise(function (resolve) {
      function finish(raw) {
        var list = raw && Array.isArray(raw.sessions) ? raw.sessions : [];
        cache = list.map(normalizeSession);
        resolve(cache);
      }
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
    return ready;
  }

  function persistSessions(list) {
    cache = list;
    var payload = { version: 1, sessions: list };
    if (typeof global.miyaWriteLsJsonKey === 'function') {
      return global.miyaWriteLsJsonKey(KEY, payload).catch(function () {});
    }
    try {
      localStorage.setItem(KEY, JSON.stringify(payload));
    } catch (e) {}
    return Promise.resolve();
  }

  async function persistSession(session) {
    var list = await ensure();
    var idx = list.findIndex(function (s) {
      return s.id === session.id;
    });
    if (idx >= 0) list[idx] = session;
    else list.push(session);
    await persistSessions(list);
    return session;
  }

  function loadSession(id) {
    return ensure().then(function (list) {
      var found = list.find(function (s) {
        return s.id === id;
      });
      return found || null;
    });
  }

  function newId() {
    return 'ses_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
  }

  function addLog(session, role, text) {
    text = asStr(text);
    if (!text) return;
    var phase = currentPhase(session) || {};
    session.log = Array.isArray(session.log) ? session.log : [];
    session.log.push({
      at: Date.now(),
      round: session.round,
      phaseId: phase.id || '',
      role: role,
      text: text
    });
    session.updatedAt = Date.now();
  }

  function finish(session, status, winner, text) {
    if (session.status !== 'playing') return;
    session.status = status;
    session.winner = winner || '';
    session.endedAt = Date.now();
    session.updatedAt = Date.now();
    if (text) addLog(session, 'system', text);
  }

  function checkVars(session) {
    var vars = session.rule && Array.isArray(session.rule.vars) ? session.rule.vars : [];
    for (var i = 0; i < vars.length; i++) {
      var d = vars[i];
      var val = Number(session.vars && session.vars[d.key]);
      if (!Number.isFinite(val)) continue;
      if (d.winAt !== null && d.winAt !== undefined && val >= Number(d.winAt)) return 'user';
      if (d.loseAt !== null && d.loseAt !== undefined && val <= Number(d.loseAt)) return 'char';
    }
    return '';
  }

  function applyUpdates(session, updates) {
    if (!updates) return;
    var defs = {};
    var vars = session.rule && Array.isArray(session.rule.vars) ? session.rule.vars : [];
    vars.forEach(function (v) {
      defs[v.key] = v;
    });

    var list = [];
    if (Array.isArray(updates)) list = updates;
    else if (typeof updates === 'object') {
      Object.keys(updates).forEach(function (k) {
        list.push({ key: k, op: 'add', value: updates[k] });
      });
    }

    list.forEach(function (u) {
      if (!u || typeof u !== 'object') return;
      var key = asStr(u.key);
      var def = defs[key];
      if (!def) return;
      var value = Number(u.value);
      if (!Number.isFinite(value)) return;
      var cur = Number(session.vars[key]);
      if (!Number.isFinite(cur)) cur = Number(def.initial) || 0;
      if (u.op === 'set') cur = value;
      else cur = cur + value;
      if (def.min !== null && def.min !== undefined) cur = Math.max(Number(def.min), cur);
      if (def.max !== null && def.max !== undefined) cur = Math.min(Number(def.max), cur);
      session.vars[key] = cur;
    });
  }

  function advancePhase(session) {
    var flow = getFlow(session);
    session.phaseIndex = asInt(session.phaseIndex, 0) + 1;
    if (session.phaseIndex >= flow.length) {
      session.phaseIndex = 0;
      session.round = asInt(session.round, 1) + 1;
      var maxRounds = asInt(session.rule && session.rule.rounds, 0);
      if (maxRounds > 0 && session.round > maxRounds) {
        finish(session, 'ended', '', '回合用尽，本局结束');
        session.turn = '';
        return;
      }
    }
    var phase = currentPhase(session);
    session.turn = phase ? phase.actor : '';
    session.updatedAt = Date.now();
  }

  function normalizeHostResult(result) {
    if (typeof result === 'string') {
      return { text: result, updates: [], winner: '' };
    }
    if (!result || typeof result !== 'object') {
      return { text: '', updates: [], winner: '' };
    }
    var text = result.text != null ? result.text : result.narration != null ? result.narration : result.content;
    var updates = result.updates;
    if (!updates && result.vars && typeof result.vars === 'object') {
      updates = Object.keys(result.vars).map(function (k) {
        return { key: k, op: 'add', value: result.vars[k] };
      });
    }
    var winner = asStr(result.winner);
    if (['user', 'char', 'draw'].indexOf(winner) < 0) winner = '';
    return {
      text: asStr(text),
      updates: Array.isArray(updates) ? updates : [],
      winner: winner
    };
  }

  function parseHostText(raw) {
    if (raw && typeof raw === 'object') return normalizeHostResult(raw);
    var text = asStr(raw);
    if (!text) return { text: '', updates: [], winner: '' };
    var cleaned = text
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/, '')
      .trim();
    var obj = null;
    try {
      obj = JSON.parse(cleaned);
    } catch (e) {
      var a = cleaned.indexOf('{');
      var b = cleaned.lastIndexOf('}');
      if (a >= 0 && b > a) {
        try {
          obj = JSON.parse(cleaned.slice(a, b + 1));
        } catch (e2) {}
      }
    }
    if (obj && typeof obj === 'object') {
      if (
        obj.text !== undefined ||
        obj.narration !== undefined ||
        obj.content !== undefined ||
        obj.updates !== undefined ||
        obj.winner !== undefined
      ) {
        return normalizeHostResult(obj);
      }
    }
    return { text: text, updates: [], winner: '' };
  }

  function buildHostPrompt(ctx) {
    var session = ctx.session || {};
    var rule = ctx.rule || session.rule || {};
    var phase = ctx.phase || {};
    var lines = [];
    lines.push('你正在主持一场文字游戏，请严格作为这场游戏的 AI 主持与角色演出者。');
    lines.push('');
    lines.push('【玩法规则】');
    lines.push('名称：' + asStr(rule.name));
    if (rule.summary) lines.push('简介：' + rule.summary);
    if (rule.setting) lines.push('场景：' + rule.setting);
    if (rule.goal) lines.push('目标：' + rule.goal);
    if (rule.win) lines.push('胜利/结束条件：' + rule.win);
    if (rule.lose) lines.push('失败条件：' + rule.lose);
    lines.push('最多回合：' + (asInt(rule.rounds, 0) > 0 ? rule.rounds : '不限'));
    if (rule.char) {
      lines.push('角色职责：' + (rule.char.role || ''));
      lines.push('角色风格：' + (rule.char.style || ''));
      lines.push('角色可以做：' + (rule.char.allowed || ''));
      lines.push('角色不能做：' + (rule.char.forbidden || ''));
    }
    if (rule.safety) lines.push('内容边界：' + rule.safety);
    if (rule.prompt && rule.prompt.narrator) lines.push('主持附加提示：' + rule.prompt.narrator);
    if (rule.prompt && rule.prompt.char) lines.push('角色附加提示：' + rule.prompt.char);
    if (session.context) lines.push('附加背景：' + session.context);
    if (session.character) {
      lines.push('角色资料：' + (typeof session.character === 'string' ? session.character : JSON.stringify(session.character)));
    }

    var vars = Array.isArray(rule.vars) ? rule.vars : [];
    if (vars.length) {
      lines.push('');
      lines.push('【当前数值】');
      vars.forEach(function (v) {
        var val = session.vars && session.vars[v.key] !== undefined ? session.vars[v.key] : v.initial;
        lines.push(
          '- ' + (v.label || v.key) + '（' + v.key + '）=' + val +
          (v.winAt !== null && v.winAt !== undefined ? '，达到 ' + v.winAt + ' 玩家胜' : '') +
          (v.loseAt !== null && v.loseAt !== undefined ? '，低于等于 ' + v.loseAt + ' 角色胜' : '')
        );
      });
    }
    var actions = Array.isArray(rule.actions) ? rule.actions : [];
    if (actions.length) {
      lines.push('');
      lines.push('【可选行动】');
      actions.forEach(function (a) {
        lines.push('- ' + (a.label || a.id) + '：' + (a.desc || ''));
      });
    }
    var roles = Array.isArray(rule.roles) ? rule.roles : [];
    if (roles.length) {
      lines.push('');
      lines.push('【角色/身份】');
      roles.forEach(function (r) {
        lines.push('- ' + (r.name || r.id) + (r.team ? '（' + r.team + '）' : '') + '：' + (r.desc || ''));
      });
    }

    lines.push('');
    lines.push('【当前进度】第 ' + asInt(session.round, 1) + ' 回合，阶段：' + (phase.name || phase.id || '') + '（行动方：' + (phase.actor || '') + '）');
    if (phase.instruction) lines.push('阶段要求：' + phase.instruction);
    var hist = Array.isArray(ctx.history) ? ctx.history.slice(-12) : [];
    if (hist.length) {
      lines.push('【最近记录】');
      hist.forEach(function (item) {
        lines.push('[' + (item.role || '') + '] ' + (item.text || ''));
      });
    }
    if (ctx.userInput) lines.push('【玩家本次输入】' + ctx.userInput);

    lines.push('');
    lines.push('请只输出一个 JSON 对象，不要输出 markdown：');
    lines.push('{"text":"给玩家看的旁白/角色发言","updates":[{"key":"变量key","op":"add或set","value":数字}],"winner":""}');
    lines.push('要求：');
    lines.push('- text 用自然语言推进游戏；若当前是 char 阶段，用角色第一人称；若当前是 ai 阶段，用主持人口吻。');
    lines.push('- updates 只在确实有数值变化时填写；key 必须是上面列出的变量；没有变化就写 []。');
    lines.push('- winner 只能是 ""、user、char、draw；没有结论就留空。');
    lines.push('- 不要解释 JSON 协议，不要输出协议本身。');
    return lines.join('\n');
  }

  function defaultHost(ctx) {
    var bridge = global.miyaForumBridge;
    var systemHint =
      '你是一个严谨但会演戏的文字游戏主持。必须严格输出 JSON 对象，字段为 text、updates、winner；' +
      '不要输出 markdown 代码块，也不要输出 JSON 之外的任何解释。';
    var prompt = buildHostPrompt(ctx);
    var reqOpts = {
      skipUniversalWorldbook: true,
      skipLengthCheck: true,
      contentOnly: true,
      disableThinking: true,
      timeoutMs: 120000
    };
    var call = null;
    if (bridge && typeof bridge.callMainChatCompletionsRaw === 'function') {
      call = bridge.callMainChatCompletionsRaw.bind(bridge);
    } else if (bridge && typeof bridge.callChatCompletionsRaw === 'function') {
      call = bridge.callChatCompletionsRaw.bind(bridge);
    }
    if (!call) {
      return Promise.reject(new Error('AI 调用未就绪，请先配置 API'));
    }
    return call(systemHint, prompt, [], reqOpts).then(parseHostText);
  }

  async function runAuto(session, options) {
    options = options && typeof options === 'object' ? options : {};
    var host = typeof options.host === 'function' ? options.host : defaultHost;
    var guard = 0;
    while (session.status === 'playing' && guard++ < 50) {
      var phase = currentPhase(session);
      if (!phase) {
        finish(session, 'ended', '', '阶段配置为空');
        await persistSession(session);
        break;
      }
      if (phase.actor === 'user' || phase.actor === 'all') break;

      var result = await host({
        session: clone(session),
        rule: clone(session.rule),
        phase: clone(phase),
        history: clone(session.log || []),
        userInput: ''
      });
      var out = normalizeHostResult(result);
      if (out.text) addLog(session, phase.actor === 'char' ? 'char' : 'ai', out.text);
      applyUpdates(session, out.updates);

      if (out.winner === 'user') finish(session, 'won', 'user');
      else if (out.winner === 'char') finish(session, 'lost', 'char');
      else if (out.winner === 'draw') finish(session, 'ended', 'draw');
      else {
        var byVars = checkVars(session);
        if (byVars === 'user') finish(session, 'won', 'user');
        else if (byVars === 'char') finish(session, 'lost', 'char');
      }

      if (session.status === 'playing') advancePhase(session);
      await persistSession(session);
    }
    if (guard >= 50 && session.status === 'playing') {
      session.lastError = '自动阶段连续推进过多，已暂停在当前阶段';
      await persistSession(session);
    }
    return clone(session);
  }

  function withBusy(id, fn) {
    if (busy[id]) return Promise.reject(new Error('对局正在处理中，请稍候'));
    busy[id] = true;
    return Promise.resolve()
      .then(fn)
      .then(
        function (v) {
          delete busy[id];
          return v;
        },
        function (e) {
          delete busy[id];
          throw e;
        }
      );
  }

  async function startGame(ruleId, options) {
    options = options && typeof options === 'object' ? options : {};
    var api = rulesApi();
    if (!api || typeof api.getRule !== 'function') {
      throw new Error('玩法规则模块未加载');
    }
    var rule = await api.getRule(ruleId);
    if (!rule) throw new Error('玩法不存在');
    rule = typeof api.normalizeRule === 'function' ? api.normalizeRule(rule) : rule;

    var vars = {};
    (rule.vars || []).forEach(function (v) {
      vars[v.key] = Number(v.initial) || 0;
    });
    var now = Date.now();
    var session = {
      schema: SCHEMA,
      id: newId(),
      ruleId: rule.id,
      rule: clone(rule),
      flowSource: rule.phases && rule.phases.length ? 'rule' : 'default',
      status: 'playing',
      round: 1,
      phaseIndex: 0,
      turn: '',
      vars: vars,
      roles: {},
      log: [],
      winner: '',
      chatId: asStr(options.chatId),
      contactId: asStr(options.contactId),
      context: asStr(options.context),
      character: options.character === undefined ? undefined : clone(options.character),
      startedAt: now,
      endedAt: 0,
      createdAt: now,
      updatedAt: now
    };
    var phase = currentPhase(session);
    session.turn = phase ? phase.actor : '';

    var list = await ensure();
    list.push(session);
    await persistSessions(list);

    var initialWin = checkVars(session);
    if (initialWin === 'user') finish(session, 'won', 'user');
    else if (initialWin === 'char') finish(session, 'lost', 'char');
    if (session.status !== 'playing') {
      await persistSession(session);
      return clone(session);
    }
    if (options.auto === false) {
      await persistSession(session);
      return clone(session);
    }
    return runAuto(session, options);
  }

  async function submitInput(sessionId, input, options) {
    return withBusy(sessionId, async function () {
      var session = await loadSession(sessionId);
      if (!session) throw new Error('对局不存在');
      if (session.status !== 'playing') throw new Error('对局已结束');
      var phase = currentPhase(session);
      if (!phase) throw new Error('当前没有可执行阶段');
      if (phase.actor !== 'user' && phase.actor !== 'all') {
        throw new Error('当前不是你的行动阶段');
      }
      var text = '';
      if (input && typeof input === 'object') text = asStr(input.value != null ? input.value : input.text);
      else text = asStr(input);
      if (phase.input === 'choice' || phase.input === 'vote') {
        var choices = Array.isArray(phase.choices) ? phase.choices : [];
        if (choices.length && choices.indexOf(text) < 0) {
          throw new Error('请选择一个有效选项');
        }
      }
      if (phase.input !== 'none' && !text) throw new Error('请输入行动');
      if (text.length > 2000) throw new Error('输入过长（最多 2000 字）');

      addLog(session, 'user', text);
      advancePhase(session);
      await persistSession(session);
      if (session.status !== 'playing') return clone(session);
      return runAuto(session, options);
    });
  }

  async function resumeSession(sessionId, options) {
    return withBusy(sessionId, async function () {
      var session = await loadSession(sessionId);
      if (!session) throw new Error('对局不存在');
      if (session.status !== 'playing') return clone(session);
      return runAuto(session, options);
    });
  }

  async function endSession(sessionId, winner) {
    return withBusy(sessionId, async function () {
      var session = await loadSession(sessionId);
      if (!session) throw new Error('对局不存在');
      if (session.status === 'playing') {
        if (winner === 'user') finish(session, 'won', 'user', '玩家结束了本局');
        else if (winner === 'char') finish(session, 'lost', 'char', '玩家结束了本局');
        else finish(session, 'ended', '', '玩家结束了本局');
        await persistSession(session);
      }
      return clone(session);
    });
  }

  async function getSession(id) {
    var session = await loadSession(id);
    return session ? clone(session) : null;
  }

  async function listSessions(filter) {
    filter = filter && typeof filter === 'object' ? filter : {};
    var list = await ensure();
    return list
      .filter(function (s) {
        if (filter.status && s.status !== filter.status) return false;
        if (filter.chatId && s.chatId !== filter.chatId) return false;
        if (filter.contactId && s.contactId !== filter.contactId) return false;
        if (filter.ruleId && s.ruleId !== filter.ruleId) return false;
        return true;
      })
      .slice()
      .sort(function (a, b) {
        return (b.updatedAt || 0) - (a.updatedAt || 0);
      })
      .map(clone);
  }

  async function removeSession(id) {
    if (busy[id]) throw new Error('对局正在处理中，请稍候');
    var list = await ensure();
    var next = list.filter(function (s) {
      return s.id !== id;
    });
    if (next.length === list.length) return false;
    await persistSessions(next);
    return true;
  }

  global.miyaFunEngine = {
    KEY: KEY,
    SCHEMA: SCHEMA,
    DEFAULT_PHASES: DEFAULT_PHASES,
    normalizeSession: normalizeSession,
    getFlow: getFlow,
    currentPhase: currentPhase,
    parseHostText: parseHostText,
    buildHostPrompt: buildHostPrompt,
    defaultHost: defaultHost,
    startGame: startGame,
    submitInput: submitInput,
    resumeSession: resumeSession,
    endSession: endSession,
    getSession: getSession,
    listSessions: listSessions,
    removeSession: removeSession,
    whenReady: ensure
  };
})(window);
