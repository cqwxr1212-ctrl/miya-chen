/**
 * miya-fun-rules.js — 娱乐 · 自定义玩法规则卡
 *
 * 存储：kv key `miya-fun-rules-v1`
 *   { version: 1, rules: [RuleCard, ...] }
 *
 * RuleCard 字段见 normalizeRule()：
 *   基础：name / summary / icon / tags / players / setting / goal / rounds / win / lose /
 *         char / safety / postGame
 *   高级：phases / vars / actions / roles / prompt
 *
 * 本模块只做「规则卡」的校验与存取；对局状态（GameSession）由之后的引擎模块维护。
 */
(function (global) {
  'use strict';

  var KEY = 'miya-fun-rules-v1';
  var SCHEMA = 1;
  var LIMITS = {
    name: 30,
    summary: 80,
    tags: 5,
    playersMin: 2,
    playersMax: 8,
    roundsMax: 50,
    phases: 12,
    vars: 8,
    actions: 10,
    roles: 8,
    text: 500
  };

  var cache = null;
  var ready = null;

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

  function asNum(v, fallback) {
    var n = Number(v);
    return Number.isFinite(n) ? n : fallback;
  }

  function asBool(v, fallback) {
    if (v === undefined || v === null) return fallback;
    return !!v;
  }

  function normalizeTags(v) {
    var raw = Array.isArray(v) ? v : String(v || '').split(/[,，、]/);
    var out = [];
    raw.forEach(function (t) {
      var s = asStr(t);
      if (s && out.indexOf(s) < 0) out.push(s);
    });
    return out;
  }

  function normalizePlayers(v) {
    var p = v && typeof v === 'object' ? v : {};
    return {
      min: asInt(p.min, 2),
      max: asInt(p.max, 8)
    };
  }

  function normalizePhase(v, i) {
    var p = v && typeof v === 'object' ? v : {};
    return {
      id: asStr(p.id) || 'phase_' + (i + 1),
      name: asStr(p.name),
      actor: asStr(p.actor) || 'ai',
      instruction: asStr(p.instruction),
      input: asStr(p.input) || 'none',
      choices: normalizeTags(p.choices)
    };
  }

  function normalizeVar(v, i) {
    var x = v && typeof v === 'object' ? v : {};
    return {
      key: asStr(x.key) || 'var_' + (i + 1),
      label: asStr(x.label),
      initial: asNum(x.initial, 0),
      min: x.min === undefined || x.min === null || x.min === '' ? null : asNum(x.min, 0),
      max: x.max === undefined || x.max === null || x.max === '' ? null : asNum(x.max, 0),
      winAt: x.winAt === undefined || x.winAt === null || x.winAt === '' ? null : asNum(x.winAt, 0),
      loseAt: x.loseAt === undefined || x.loseAt === null || x.loseAt === '' ? null : asNum(x.loseAt, 0)
    };
  }

  function normalizeAction(v, i) {
    var x = v && typeof v === 'object' ? v : {};
    return {
      id: asStr(x.id) || 'action_' + (i + 1),
      label: asStr(x.label),
      desc: asStr(x.desc),
      input: asStr(x.input) || 'text',
      choices: normalizeTags(x.choices)
    };
  }

  function normalizeRole(v, i) {
    var x = v && typeof v === 'object' ? v : {};
    return {
      id: asStr(x.id) || 'role_' + (i + 1),
      name: asStr(x.name),
      team: asStr(x.team),
      desc: asStr(x.desc)
    };
  }

  function normalizeRule(raw) {
    var r = raw && typeof raw === 'object' ? raw : {};
    var c = r.char && typeof r.char === 'object' ? r.char : {};
    var pg = r.postGame && typeof r.postGame === 'object' ? r.postGame : {};
    var pr = r.prompt && typeof r.prompt === 'object' ? r.prompt : {};
    return {
      schema: SCHEMA,
      id: asStr(r.id),
      source: r.source === 'builtin' ? 'builtin' : 'user',
      author: asStr(r.author),
      name: asStr(r.name),
      summary: asStr(r.summary),
      icon: asStr(r.icon) || '🎲',
      tags: normalizeTags(r.tags),
      players: normalizePlayers(r.players),
      setting: asStr(r.setting),
      goal: asStr(r.goal),
      rounds: asInt(r.rounds, 6),
      win: asStr(r.win),
      lose: asStr(r.lose),
      char: {
        role: asStr(c.role),
        style: asStr(c.style),
        allowed: asStr(c.allowed),
        forbidden: asStr(c.forbidden)
      },
      safety: asStr(r.safety),
      postGame: {
        summary: asBool(pg.summary, true),
        memory: asBool(pg.memory, false),
        moments: asBool(pg.moments, false)
      },
      phases: (Array.isArray(r.phases) ? r.phases : []).map(normalizePhase),
      vars: (Array.isArray(r.vars) ? r.vars : []).map(normalizeVar),
      actions: (Array.isArray(r.actions) ? r.actions : []).map(normalizeAction),
      roles: (Array.isArray(r.roles) ? r.roles : []).map(normalizeRole),
      prompt: {
        narrator: asStr(pr.narrator),
        char: asStr(pr.char)
      },
      createdAt: asInt(r.createdAt, 0),
      updatedAt: asInt(r.updatedAt, 0)
    };
  }

  function createDraft() {
    return normalizeRule({
      name: '',
      summary: '',
      icon: '🎲',
      tags: [],
      players: { min: 2, max: 8 },
      setting: '',
      goal: '',
      rounds: 6,
      win: '',
      lose: '',
      char: { role: '', style: '', allowed: '', forbidden: '' },
      safety: '',
      postGame: { summary: true, memory: false, moments: false },
      phases: [],
      vars: [],
      actions: [],
      roles: [],
      prompt: { narrator: '', char: '' }
    });
  }

  function validateRule(raw) {
    var r = normalizeRule(raw);
    var errors = [];

    if (!r.name) errors.push('玩法名称不能为空');
    else if (r.name.length > LIMITS.name) errors.push('玩法名称不能超过 ' + LIMITS.name + ' 字');
    if (r.summary.length > LIMITS.summary) errors.push('简介不能超过 ' + LIMITS.summary + ' 字');
    if (r.tags.length > LIMITS.tags) errors.push('标签最多 ' + LIMITS.tags + ' 个');

    if (!Number.isFinite(r.players.min) || !Number.isFinite(r.players.max)) {
      errors.push('玩家人数必须是数字');
    } else {
      if (r.players.min < LIMITS.playersMin || r.players.min > LIMITS.playersMax) {
        errors.push('最少人数需在 ' + LIMITS.playersMin + '–' + LIMITS.playersMax + ' 之间');
      }
      if (r.players.max < LIMITS.playersMin || r.players.max > LIMITS.playersMax) {
        errors.push('最多人数需在 ' + LIMITS.playersMin + '–' + LIMITS.playersMax + ' 之间');
      }
      if (r.players.min > r.players.max) errors.push('最少人数不能大于最多人数');
    }

    if (!Number.isFinite(r.rounds) || r.rounds < 0 || r.rounds > LIMITS.roundsMax) {
      errors.push('回合数需在 0–' + LIMITS.roundsMax + ' 之间');
    }

    if (r.phases.length > LIMITS.phases) errors.push('阶段最多 ' + LIMITS.phases + ' 个');
    r.phases.forEach(function (p, i) {
      var at = '阶段 ' + (i + 1);
      if (['user', 'char', 'ai', 'all'].indexOf(p.actor) < 0) {
        errors.push(at + ' 的行动方无效');
      }
      if (['none', 'text', 'choice', 'vote'].indexOf(p.input) < 0) {
        errors.push(at + ' 的输入类型无效');
      }
      if (p.input === 'choice' && !p.choices.length) {
        errors.push(at + ' 是 choice 输入，需要至少一个选项');
      }
    });

    if (r.vars.length > LIMITS.vars) errors.push('变量最多 ' + LIMITS.vars + ' 个');
    var varKeys = {};
    r.vars.forEach(function (v, i) {
      var at = '变量 ' + (i + 1);
      if (!v.key) errors.push(at + ' 缺少 key');
      else if (varKeys[v.key]) errors.push('变量 key 重复：' + v.key);
      varKeys[v.key] = 1;
      if (v.min !== null && v.max !== null && v.min > v.max) errors.push(at + ' 的最小值大于最大值');
    });

    if (r.actions.length > LIMITS.actions) errors.push('可选行动最多 ' + LIMITS.actions + ' 个');
    if (r.roles.length > LIMITS.roles) errors.push('角色/身份最多 ' + LIMITS.roles + ' 个');

    return { ok: errors.length === 0, errors: errors, rule: r };
  }

  function ensure() {
    if (cache) return Promise.resolve(cache);
    if (ready) return ready;
    ready = new Promise(function (resolve) {
      function finish(raw) {
        var list = [];
        if (raw && Array.isArray(raw.rules)) list = raw.rules;
        else if (Array.isArray(raw)) list = raw;
        cache = list.map(normalizeRule);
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

  function persist(list) {
    cache = list;
    var payload = { version: 1, rules: list };
    if (typeof global.miyaWriteLsJsonKey === 'function') {
      return global.miyaWriteLsJsonKey(KEY, payload).catch(function () {});
    }
    try {
      localStorage.setItem(KEY, JSON.stringify(payload));
    } catch (e) {}
    return Promise.resolve();
  }

  function newId() {
    return 'rule_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
  }

  async function listRules() {
    var list = await ensure();
    return list
      .slice()
      .sort(function (a, b) {
        if (a.source !== b.source) return a.source === 'builtin' ? -1 : 1;
        return (b.updatedAt || 0) - (a.updatedAt || 0);
      })
      .map(clone);
  }

  async function getRule(id) {
    var list = await ensure();
    var found = list.find(function (r) {
      return r.id === id;
    });
    return found ? clone(found) : null;
  }

  async function saveRule(raw) {
    var result = validateRule(raw);
    if (!result.ok) {
      var err = new Error(result.errors.join('；'));
      err.errors = result.errors;
      throw err;
    }
    var list = await ensure();
    var rule = result.rule;
    var now = Date.now();
    var existing = rule.id
      ? list.find(function (r) {
          return r.id === rule.id;
        })
      : null;
    if (!rule.id) rule.id = newId();
    if (!existing) {
      rule.createdAt = now;
      rule.source = 'user';
    }
    rule.schema = SCHEMA;
    rule.updatedAt = now;
    if (existing) rule.createdAt = existing.createdAt || now;

    var idx = list.findIndex(function (r) {
      return r.id === rule.id;
    });
    if (idx >= 0) list[idx] = rule;
    else list.push(rule);
    await persist(list);
    return clone(rule);
  }

  async function removeRule(id) {
    var list = await ensure();
    var found = list.find(function (r) {
      return r.id === id;
    });
    if (!found) return false;
    if (found.source === 'builtin') {
      var err = new Error('内置玩法不能删除');
      err.errors = ['内置玩法不能删除'];
      throw err;
    }
    await persist(
      list.filter(function (r) {
        return r.id !== id;
      })
    );
    return true;
  }

  async function duplicateRule(id) {
    var src = await getRule(id);
    if (!src) throw new Error('玩法不存在');
    var copy = clone(src);
    copy.id = '';
    copy.source = 'user';
    copy.name = (src.name + ' 副本').slice(0, LIMITS.name);
    copy.createdAt = 0;
    copy.updatedAt = 0;
    return saveRule(copy);
  }

  async function exportRule(id) {
    var rule = await getRule(id);
    if (!rule) throw new Error('玩法不存在');
    return JSON.stringify(rule, null, 2);
  }

  async function importRule(input) {
    var raw = input;
    if (typeof input === 'string') {
      try {
        raw = JSON.parse(input);
      } catch (e) {
        throw new Error('玩法 JSON 解析失败');
      }
    }
    if (!raw || typeof raw !== 'object') throw new Error('玩法数据无效');
    var copy = clone(raw);
    copy.id = '';
    copy.source = 'user';
    copy.createdAt = 0;
    copy.updatedAt = 0;
    return saveRule(copy);
  }

  global.miyaFunRules = {
    KEY: KEY,
    SCHEMA: SCHEMA,
    LIMITS: LIMITS,
    normalizeRule: normalizeRule,
    validateRule: validateRule,
    createDraft: createDraft,
    whenReady: ensure,
    listRules: listRules,
    getRule: getRule,
    saveRule: saveRule,
    removeRule: removeRule,
    duplicateRule: duplicateRule,
    exportRule: exportRule,
    importRule: importRule
  };
})(window);
