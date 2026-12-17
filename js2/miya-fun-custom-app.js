/**
 * miya-fun-custom-app.js — 娱乐 · 自定义玩法（规则卡编辑器 + 牌桌）
 *
 * 依赖：miyaFunRules（规则卡存取）、miyaFunEngine（对局引擎）
 */
(function (global) {
  'use strict';

  var $ = function (id) {
    return document.getElementById(id);
  };

  var state = {
    bound: false,
    page: 'list',
    loading: true,
    rules: [],
    sessions: [],
    theaters: [],
    characters: [],
    theater: null,
    theaterDraft: null,
    theaterId: '',
    theaterCharacterId: '',
    theaterExtra: '',
    theaterResult: null,
    theaterResults: [],
    theaterViewResult: null,
    focusTheater: false,
    ruleId: '',
    rule: null,
    draft: null,
    advOpen: false,
    formError: '',
    characterId: '',
    context: '',
    session: null,
    sessionId: '',
    inputText: '',
    busy: false,
    busyMsg: '',
    autoScroll: false,
    toastMsg: '',
    toastOn: false,
    toastTimer: 0,
    modal: null,
    modalText: '',
    modalReadonly: false
  };

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function qsa(sel, root) {
    return Array.prototype.slice.call((root || document).querySelectorAll(sel));
  }

  function toast(msg) {
    state.toastMsg = String(msg || '');
    state.toastOn = true;
    var el = $('fc-toast');
    if (el) {
      el.textContent = state.toastMsg;
      el.classList.add('is-show');
    }
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(function () {
      state.toastOn = false;
      var t = $('fc-toast');
      if (t) t.classList.remove('is-show');
    }, 2400);
  }

  function statusLabel(s) {
    if (s === 'playing') return '进行中';
    if (s === 'won') return '玩家胜';
    if (s === 'lost') return '角色胜';
    return '已结束';
  }

  function resultTitle(s) {
    if (s.status === 'won') return '你赢了';
    if (s.status === 'lost') return '角色赢了';
    if (s.winner === 'draw') return '平局';
    return '本局结束';
  }

  function ruleApi() {
    return global.miyaFunRules || null;
  }

  function engineApi() {
    return global.miyaFunEngine || null;
  }

  function theaterApi() {
    return global.miyaFunTheater || null;
  }

  function fmtDate(ts) {
    try {
      var d = new Date(Number(ts) || Date.now());
      return (d.getMonth() + 1) + '/' + d.getDate();
    } catch (e) {
      return '';
    }
  }

  function loadCharacters() {
    state.characters = [];
    var cs = global.miyaChatStore;
    if (!cs || typeof cs.getContacts !== 'function') return;
    try {
      state.characters = (cs.getContacts() || []).filter(function (c) {
        return c && !c.isGroup && c.id;
      });
    } catch (e) {
      state.characters = [];
    }
  }

  /* ---------------- 渲染：列表 ---------------- */

  function renderRuleCard(r) {
    var tags = (r.tags || [])
      .map(function (t) {
        return '<span class="fc-tag">' + esc(t) + '</span>';
      })
      .join('');
    var players = r.players ? r.players.min + '–' + r.players.max + ' 人' : '2–8 人';
    var rounds = Number(r.rounds) > 0 ? r.rounds + ' 回合' : '不限回合';
    return (
      '<article class="fc-rule">' +
        '<div class="fc-rule__head">' +
          '<span class="fc-rule__icon">' + esc(r.icon || '🎲') + '</span>' +
          '<div class="fc-rule__copy">' +
            '<h3>' + esc(r.name || '未命名玩法') + '</h3>' +
            '<p>' + esc(r.summary || '还没有简介') + '</p>' +
          '</div>' +
          '<span class="fc-rule__meta">' + esc(players) + ' · ' + esc(rounds) + '</span>' +
        '</div>' +
        (tags ? '<div class="fc-tags">' + tags + '</div>' : '') +
        '<div class="fc-rule__acts">' +
          '<button type="button" class="fc-btn fc-btn--primary fc-btn--sm" data-fc-start="' + esc(r.id) + '">开一局</button>' +
          '<button type="button" class="fc-btn fc-btn--sm" data-fc-edit="' + esc(r.id) + '">编辑</button>' +
          '<button type="button" class="fc-btn fc-btn--sm" data-fc-dup="' + esc(r.id) + '">复制</button>' +
          '<button type="button" class="fc-btn fc-btn--sm" data-fc-export="' + esc(r.id) + '">导出</button>' +
          '<button type="button" class="fc-btn fc-btn--quiet fc-btn--sm" data-fc-del-rule="' + esc(r.id) + '">删除</button>' +
        '</div>' +
      '</article>'
    );
  }

  function renderSessionCard(s) {
    var name = (s.rule && s.rule.name) || '未命名玩法';
    var char = s.character && s.character.name ? ' · ' + s.character.name : '';
    var status = statusLabel(s.status);
    return (
      '<article class="fc-session">' +
        '<div class="fc-session__copy">' +
          '<h3>' + esc(name) + '</h3>' +
          '<p>' + esc(status) + ' · 第 ' + esc(s.round) + ' 回合' + esc(char) + ' · ' + esc(fmtDate(s.updatedAt)) + '</p>' +
        '</div>' +
        '<div class="fc-session__acts">' +
          '<button type="button" class="fc-btn fc-btn--sm" data-fc-resume="' + esc(s.id) + '">' +
            (s.status === 'playing' ? '继续' : '查看') +
          '</button>' +
          '<button type="button" class="fc-btn fc-btn--quiet fc-btn--sm" data-fc-del-session="' + esc(s.id) + '">删除</button>' +
        '</div>' +
      '</article>'
    );
  }

  function renderList() {
    var header =
      '<header class="fc-top">' +
        '<button type="button" class="fc-icon" data-fc-close aria-label="关闭">×</button>' +
        '<div class="fc-top__grow">' +
          '<p class="fc-kicker">Play · custom</p>' +
          '<h1 class="fc-title">自定义游戏</h1>' +
        '</div>' +
      '</header>';

    var body = '<div class="fc-scroll">';
    body +=
      '<section class="fc-hero">' +
        '<p class="fc-hero__lead">写一条规则，和 TA 开一局。</p>' +
        '<p class="fc-hero__desc">不是上传 HTML，而是把玩法、回合和胜负交给 AI 主持。</p>' +
        '<div class="fc-hero__acts">' +
          '<button type="button" class="fc-btn fc-btn--primary" data-fc-new>＋ 新建玩法</button>' +
          '<button type="button" class="fc-btn" data-fc-import-open>导入 JSON</button>' +
        '</div>' +
      '</section>';

    body += '<div class="fc-sec-head"><h2>我的玩法</h2><span>' + state.rules.length + '</span></div>';
    if (state.loading) {
      body += '<div class="fc-empty"><p>读取中…</p></div>';
    } else if (!state.rules.length) {
      body +=
        '<div class="fc-empty">' +
          '<p class="fc-empty__script">No rules yet</p>' +
          '<p>还没有自定义玩法。</p>' +
          '<button type="button" class="fc-btn fc-btn--primary" data-fc-new>创建第一条规则</button>' +
        '</div>';
    } else {
      body += state.rules.map(renderRuleCard).join('');
    }

    body += '<section id="fc-theater-section"><div class="fc-sec-head"><h2>小剧场</h2><span>' + (state.theaters || []).length + '</span></div>';
    body += '<div class="fc-theater-toolbar">' +
      '<p>关键词触发的独立短剧，读取记忆，不写记忆。</p>' +
      '<button type="button" class="fc-btn fc-btn--sm" data-fc-theater-new>＋ 导入剧本</button>' +
      '</div>';
    if (state.loading) {
      body += '<div class="fc-empty fc-empty--small"><p>读取中…</p></div>';
    } else if (!state.theaters || !state.theaters.length) {
      body += '<div class="fc-empty fc-empty--small"><p>还没有小剧场。导入 .docx 或粘贴关键词剧本。</p></div>';
    } else {
      body += state.theaters.map(renderTheaterCard).join('');
    }

    body += '<div class="fc-sec-head"><h2>演出记录</h2><span>' + (state.theaterResults || []).length + '</span></div>';
    body += '<p class="fc-theater-record-hint">仅保存在本地小剧场记录，可随时删除；不写入角色记忆。</p>';
    if (!state.theaterResults || !state.theaterResults.length) {
      body += '<div class="fc-empty fc-empty--small"><p>还没有演出记录。开演一次后会自动保存在这里。</p></div>';
    } else {
      body += state.theaterResults.map(renderTheaterResultCard).join('');
    }

    body += '</section>' +
      '<div class="fc-sec-head"><h2>最近对局</h2><span>' + state.sessions.length + '</span></div>';
    if (!state.sessions.length) {
      body += '<div class="fc-empty fc-empty--small"><p>还没有对局。选一条玩法开一局。</p></div>';
    } else {
      body += state.sessions.map(renderSessionCard).join('');
    }
    body += '</div>';
    return '<div class="fc-shell">' + header + body + '</div>';
  }

  /* ---------------- 渲染：编辑器 ---------------- */

  function field(label, id, value, placeholder, type, extra) {
    return (
      '<label class="fc-field">' +
        '<span>' + esc(label) + '</span>' +
        '<input id="' + id + '" type="' + (type || 'text') + '" value="' + esc(value) + '" placeholder="' + esc(placeholder || '') + '"' +
        (extra || '') + '>' +
      '</label>'
    );
  }

  function area(label, id, value, placeholder, rows) {
    return (
      '<label class="fc-field">' +
        '<span>' + esc(label) + '</span>' +
        '<textarea id="' + id + '" rows="' + (rows || 3) + '" placeholder="' + esc(placeholder || '') + '">' + esc(value) + '</textarea>' +
      '</label>'
    );
  }

  function selectOptions(list, current) {
    return list
      .map(function (o) {
        return '<option value="' + esc(o[0]) + '"' + (String(current) === String(o[0]) ? ' selected' : '') + '>' + esc(o[1]) + '</option>';
      })
      .join('');
  }

  function renderPhaseRow(p, i) {
    return (
      '<div class="fc-row" data-fc-phase data-id="' + esc(p.id || '') + '">' +
        '<div class="fc-row__head">' +
          '<strong>阶段 ' + (i + 1) + '</strong>' +
          '<button type="button" class="fc-mini" data-fc-del-phase="' + i + '">删除</button>' +
        '</div>' +
        '<div class="fc-grid2">' +
          '<label class="fc-field"><span>阶段名</span><input data-field="name" value="' + esc(p.name) + '" placeholder="例如：出题"></label>' +
          '<label class="fc-field"><span>行动方</span><select data-field="actor">' +
            selectOptions([['user', '玩家'], ['char', '角色'], ['ai', '主持人'], ['all', '所有人']], p.actor || 'ai') +
          '</select></label>' +
        '</div>' +
        '<label class="fc-field"><span>阶段指示</span><textarea data-field="instruction" rows="2" placeholder="这个阶段要做什么">' + esc(p.instruction) + '</textarea></label>' +
        '<div class="fc-grid2">' +
          '<label class="fc-field"><span>输入类型</span><select data-field="input">' +
            selectOptions([['none', '不需要输入'], ['text', '文本'], ['choice', '选择'], ['vote', '投票']], p.input || 'none') +
          '</select></label>' +
          '<label class="fc-field"><span>选项（逗号分隔）</span><input data-field="choices" value="' + esc((p.choices || []).join('，')) + '" placeholder="仅 choice/vote 需要"></label>' +
        '</div>' +
      '</div>'
    );
  }

  function renderVarRow(v, i) {
    return (
      '<div class="fc-row" data-fc-var data-id="' + esc(v.key || '') + '">' +
        '<div class="fc-row__head">' +
          '<strong>变量 ' + (i + 1) + '</strong>' +
          '<button type="button" class="fc-mini" data-fc-del-var="' + i + '">删除</button>' +
        '</div>' +
        '<div class="fc-grid3">' +
          '<label class="fc-field"><span>key</span><input data-field="key" value="' + esc(v.key) + '" placeholder="score"></label>' +
          '<label class="fc-field"><span>显示名</span><input data-field="label" value="' + esc(v.label) + '" placeholder="默契分"></label>' +
          '<label class="fc-field"><span>初始值</span><input data-field="initial" type="number" step="any" value="' + (v.initial == null ? '' : esc(v.initial)) + '"></label>' +
        '</div>' +
        '<div class="fc-grid3">' +
          '<label class="fc-field"><span>最小值</span><input data-field="min" type="number" step="any" value="' + (v.min == null ? '' : esc(v.min)) + '"></label>' +
          '<label class="fc-field"><span>最大值</span><input data-field="max" type="number" step="any" value="' + (v.max == null ? '' : esc(v.max)) + '"></label>' +
          '<label class="fc-field"><span>达标判胜</span><input data-field="winAt" type="number" step="any" value="' + (v.winAt == null ? '' : esc(v.winAt)) + '"></label>' +
        '</div>' +
        '<label class="fc-field"><span>低于等于判负</span><input data-field="loseAt" type="number" step="any" value="' + (v.loseAt == null ? '' : esc(v.loseAt)) + '"></label>' +
      '</div>'
    );
  }

  function renderActionRow(a, i) {
    return (
      '<div class="fc-row" data-fc-action data-id="' + esc(a.id || '') + '">' +
        '<div class="fc-row__head">' +
          '<strong>行动 ' + (i + 1) + '</strong>' +
          '<button type="button" class="fc-mini" data-fc-del-action="' + i + '">删除</button>' +
        '</div>' +
        '<div class="fc-grid2">' +
          '<label class="fc-field"><span>名称</span><input data-field="label" value="' + esc(a.label) + '" placeholder="猜一个"></label>' +
          '<label class="fc-field"><span>输入类型</span><select data-field="input">' +
            selectOptions([['text', '文本'], ['choice', '选择']], a.input || 'text') +
          '</select></label>' +
        '</div>' +
        '<label class="fc-field"><span>说明</span><input data-field="desc" value="' + esc(a.desc) + '" placeholder="消耗一回合"></label>' +
        '<label class="fc-field"><span>选项（逗号分隔）</span><input data-field="choices" value="' + esc((a.choices || []).join('，')) + '"></label>' +
      '</div>'
    );
  }

  function renderRoleRow(r, i) {
    return (
      '<div class="fc-row" data-fc-role data-id="' + esc(r.id || '') + '">' +
        '<div class="fc-row__head">' +
          '<strong>身份 ' + (i + 1) + '</strong>' +
          '<button type="button" class="fc-mini" data-fc-del-role="' + i + '">删除</button>' +
        '</div>' +
        '<div class="fc-grid3">' +
          '<label class="fc-field"><span>名称</span><input data-field="name" value="' + esc(r.name) + '" placeholder="卧底"></label>' +
          '<label class="fc-field"><span>阵营</span><input data-field="team" value="' + esc(r.team) + '" placeholder="bad"></label>' +
          '<label class="fc-field"><span>说明</span><input data-field="desc" value="' + esc(r.desc) + '" placeholder="隐藏身份"></label>' +
        '</div>' +
      '</div>'
    );
  }

  function renderAdvanced(d) {
    var out = '';
    out += '<div class="fc-adv-sec">';
    out += '<div class="fc-adv-head"><h3>回合阶段</h3><span>不填则走默认：玩家行动 → 角色回应 → 结算</span></div>';
    out += (d.phases || []).map(renderPhaseRow).join('');
    out += '<button type="button" class="fc-btn fc-btn--sm" data-fc-add-phase>＋ 添加阶段</button>';
    out += '</div>';

    out += '<div class="fc-adv-sec">';
    out += '<div class="fc-adv-head"><h3>数值变量</h3><span>本地记录分数/筹码；达标可直接判胜负</span></div>';
    out += (d.vars || []).map(renderVarRow).join('');
    out += '<button type="button" class="fc-btn fc-btn--sm" data-fc-add-var>＋ 添加变量</button>';
    out += '</div>';

    out += '<div class="fc-adv-sec">';
    out += '<div class="fc-adv-head"><h3>可选行动</h3><span>提示玩家可以做什么</span></div>';
    out += (d.actions || []).map(renderActionRow).join('');
    out += '<button type="button" class="fc-btn fc-btn--sm" data-fc-add-action>＋ 添加行动</button>';
    out += '</div>';

    out += '<div class="fc-adv-sec">';
    out += '<div class="fc-adv-head"><h3>角色 / 身份</h3><span>卧底、阵营类玩法用</span></div>';
    out += (d.roles || []).map(renderRoleRow).join('');
    out += '<button type="button" class="fc-btn fc-btn--sm" data-fc-add-role>＋ 添加身份</button>';
    out += '</div>';

    out += '<div class="fc-adv-sec"><div class="fc-adv-head"><h3>主持 / 角色附加提示</h3></div>';
    out += '<div class="fc-grid2">' +
      area('主持附加提示', 'fc-prompt-narrator', (d.prompt && d.prompt.narrator) || '', '可选', 2) +
      area('角色附加提示', 'fc-prompt-char', (d.prompt && d.prompt.char) || '', '可选', 2) +
      '</div></div>';
    return out;
  }

  function renderEditor() {
    var d = state.draft || (ruleApi() && ruleApi().createDraft()) || {};
    var isNew = !state.ruleId;
    var header =
      '<header class="fc-top">' +
        '<button type="button" class="fc-icon" data-fc-back aria-label="返回">←</button>' +
        '<div class="fc-top__grow">' +
          '<p class="fc-kicker">Rule card</p>' +
          '<h1 class="fc-title">' + (isNew ? '新建玩法' : '编辑玩法') + '</h1>' +
        '</div>' +
        '<button type="button" class="fc-btn fc-btn--primary fc-btn--sm" data-fc-save-rule>保存</button>' +
      '</header>';

    var body = '<div class="fc-scroll">';
    if (state.formError) {
      var errs = Array.isArray(state.formError) ? state.formError : [state.formError];
      body += '<div class="fc-errors">' + errs.map(function (e) { return '<p>' + esc(e) + '</p>'; }).join('') + '</div>';
    }
    body += '<div class="fc-form">';
    body += '<div class="fc-grid2">' +
      field('玩法名称 *', 'fc-name', d.name, '例如：默契问答') +
      field('一句话简介', 'fc-summary', d.summary, '答对得分，看谁更懂对方') +
      '</div>';
    body += '<div class="fc-grid3">' +
      field('图标', 'fc-icon', d.icon, '🎲') +
      field('标签（逗号分隔）', 'fc-tags', (d.tags || []).join('，'), '派对，推理') +
      field('最多回合', 'fc-rounds', d.rounds, '6', 'number', ' min="0" max="50"') +
      '</div>';
    body += '<div class="fc-grid2">' +
      field('最少人数（含你和角色）', 'fc-players-min', d.players ? d.players.min : 2, '2', 'number', ' min="2" max="8"') +
      field('最多人数', 'fc-players-max', d.players ? d.players.max : 8, '8', 'number', ' min="2" max="8"') +
      '</div>';
    body += area('场景 / 前提', 'fc-setting', d.setting, '深夜便利店；你们被困在最后一班地铁里…', 3);
    body += area('目标 / 怎么算赢', 'fc-goal', d.goal, '在 6 回合内拿到 5 分', 2);
    body += '<div class="fc-grid2">' +
      area('胜利 / 结束条件', 'fc-win', d.win, '达到目标分数或完成指定任务', 2) +
      area('失败 / 提前结束条件', 'fc-lose', d.lose, '犯规、超时或生命耗尽', 2) +
      '</div>';

    body += '<div class="fc-section-title">角色怎么玩</div>';
    body += '<div class="fc-grid2">' +
      area('角色职责', 'fc-char-role', d.char ? d.char.role : '', '例如：扮演便利店员，暗中帮你', 2) +
      area('角色风格', 'fc-char-style', d.char ? d.char.style : '', '认真 / 耍赖 / 毒舌 / 护短', 2) +
      '</div>';
    body += '<div class="fc-grid2">' +
      area('角色可以做', 'fc-char-allowed', d.char ? d.char.allowed : '', '可以给提示、可以拒绝', 2) +
      area('角色不能做', 'fc-char-forbidden', d.char ? d.char.forbidden : '', '不能直接说出答案', 2) +
      '</div>';
    body += area('内容边界 / 安全', 'fc-safety', d.safety, '不写血腥、不涉及现实伤害', 2);

    body += '<div class="fc-checks">' +
      '<label><input type="checkbox" id="fc-post-summary"' + (d.postGame && d.postGame.summary ? ' checked' : '') + '> 赛后生成战报</label>' +
      '<label><input type="checkbox" id="fc-post-memory"' + (d.postGame && d.postGame.memory ? ' checked' : '') + '> 写入角色记忆</label>' +
      '<label><input type="checkbox" id="fc-post-moments"' + (d.postGame && d.postGame.moments ? ' checked' : '') + '> 可发朋友圈</label>' +
      '</div>';

    body += '<details class="fc-adv"' + (state.advOpen ? ' open' : '') + '>' +
      '<summary>高级设置（阶段 / 变量 / 行动 / 角色）</summary>' +
      '<div class="fc-adv-body">' + renderAdvanced(d) + '</div>' +
      '</details>';

    body += '<div class="fc-form-actions">' +
      '<button type="button" class="fc-btn fc-btn--primary" data-fc-save-rule>保存玩法</button>' +
      '<button type="button" class="fc-btn" data-fc-cancel>取消</button>' +
      '</div>';
    body += '</div></div>';
    return '<div class="fc-shell">' + header + body + '</div>';
  }

  /* ---------------- 渲染：开局 ---------------- */

  function renderSetup() {
    var rule = state.rule || {};
    var header =
      '<header class="fc-top">' +
        '<button type="button" class="fc-icon" data-fc-back aria-label="返回">←</button>' +
        '<div class="fc-top__grow">' +
          '<p class="fc-kicker">Setup</p>' +
          '<h1 class="fc-title">开一局</h1>' +
        '</div>' +
      '</header>';

    var body = '<div class="fc-scroll">';
    body += '<div class="fc-setup-rule"><span class="fc-rule__icon">' + esc(rule.icon || '🎲') + '</span>' +
      '<div><h2>' + esc(rule.name || '未命名玩法') + '</h2><p>' + esc(rule.summary || '') + '</p></div></div>';

    body += '<div class="fc-sec-head"><h2>和谁玩</h2><span>可选</span></div>';
    if (!state.characters.length) {
      body += '<div class="fc-empty fc-empty--small"><p>没有可选角色。也可以不指定角色，直接让 AI 主持。</p></div>';
    }
    body += '<div class="fc-chars">';
    body += '<button type="button" class="fc-char' + (!state.characterId ? ' is-active' : '') + '" data-fc-char="">' +
      '<span class="fc-char__avatar">✦</span><span class="fc-char__copy"><strong>不指定角色</strong><small>AI 主持人推进</small></span></button>';
    state.characters.forEach(function (c) {
      var persona = String(c.persona || '').trim().replace(/\s+/g, ' ').slice(0, 60);
      body += '<button type="button" class="fc-char' + (String(state.characterId) === String(c.id) ? ' is-active' : '') + '" data-fc-char="' + esc(c.id) + '">' +
        '<span class="fc-char__avatar">' + esc(String(c.name || '角').slice(0, 1)) + '</span>' +
        '<span class="fc-char__copy"><strong>' + esc(c.name || '未命名角色') + '</strong><small>' + esc(persona || '点击选择') + '</small></span></button>';
    });
    body += '</div>';

    body += '<label class="fc-field fc-field--context"><span>这一局的补充背景（可选）</span>' +
      '<textarea id="fc-context" rows="3" placeholder="比如：这一局在雨夜，角色刚输了比赛，心情不太好…">' + esc(state.context) + '</textarea></label>';

    body += '<div class="fc-setup-note">' +
      '<p>最多 ' + (Number(rule.rounds) > 0 ? rule.rounds : '不限') + ' 回合 · ' +
      (rule.players ? rule.players.min + '–' + rule.players.max : '2–8') + ' 人</p>' +
      '<button type="button" class="fc-btn fc-btn--primary" data-fc-start-game>开始对局</button>' +
      '</div></div>';
    return '<div class="fc-shell">' + header + body + '</div>';
  }

  /* ---------------- 渲染：牌桌 ---------------- */

  function logRole(item) {
    if (item.role === 'user') return '你';
    if (item.role === 'char') return '角色';
    if (item.role === 'system') return '系统';
    return '主持';
  }

  function renderLogEntry(item) {
    return (
      '<div class="fc-log__item fc-log__item--' + esc(item.role || 'ai') + '">' +
        '<span class="fc-log__who">' + esc(logRole(item)) + '</span>' +
        '<div class="fc-log__text">' + esc(item.text || '') + '</div>' +
      '</div>'
    );
  }

  function renderTableInput(s, phase) {
    var input = phase.input || 'text';
    if (input === 'choice' || input === 'vote') {
      var choices = Array.isArray(phase.choices) ? phase.choices : [];
      if (choices.length) {
        return '<div class="fc-choices">' + choices.map(function (c) {
          return '<button type="button" class="fc-choice" data-fc-choice="' + esc(c) + '">' + esc(c) + '</button>';
        }).join('') + '</div>';
      }
    }
    if (input === 'none') {
      return '<button type="button" class="fc-btn fc-btn--primary" data-fc-continue>继续</button>';
    }
    return (
      '<div class="fc-compose">' +
        '<textarea id="fc-input" rows="2" placeholder="输入你的行动…">' + esc(state.inputText) + '</textarea>' +
        '<button type="button" class="fc-btn fc-btn--primary" data-fc-send>发送</button>' +
      '</div>'
    );
  }

  function renderTable() {
    var s = state.session;
    if (!s) return renderList();
    var rule = s.rule || {};
    var phase = engineApi() ? engineApi().currentPhase(s) : null;
    var charName = s.character && s.character.name ? s.character.name : 'AI 主持';
    var header =
      '<header class="fc-top">' +
        '<button type="button" class="fc-icon" data-fc-back aria-label="返回">←</button>' +
        '<div class="fc-top__grow">' +
          '<p class="fc-kicker">' + esc(charName) + '</p>' +
          '<h1 class="fc-title">' + esc(rule.name || '对局') + '</h1>' +
        '</div>' +
        '<button type="button" class="fc-icon" data-fc-close aria-label="关闭">×</button>' +
      '</header>';

    var body = '<div class="fc-scroll" id="fc-table-scroll">';
    body += '<section class="fc-table-head">' +
      '<div class="fc-table-meta">' +
        '<span>第 ' + esc(s.round) + ' 回合</span>' +
        (Number(rule.rounds) > 0 ? '<span>/ ' + esc(rule.rounds) + '</span>' : '') +
        '<span class="fc-status fc-status--' + esc(s.status) + '">' + esc(statusLabel(s.status)) + '</span>' +
      '</div>';
    if (rule.vars && rule.vars.length) {
      body += '<div class="fc-vars">' + rule.vars.map(function (v) {
        var val = s.vars && s.vars[v.key] !== undefined ? s.vars[v.key] : v.initial;
        return '<span class="fc-var"><em>' + esc(v.label || v.key) + '</em><strong>' + esc(val) + '</strong></span>';
      }).join('') + '</div>';
    }
    body += '</section>';

    body += '<div class="fc-log" id="fc-log">' +
      (s.log && s.log.length
        ? s.log.map(renderLogEntry).join('')
        : '<div class="fc-log__empty">对局还没开始记录。</div>') +
      '</div>';

    if (s.status === 'playing') {
      if (phase) {
        body += '<section class="fc-actionbox">';
        body += '<div class="fc-phase-head"><strong>' + esc(phase.name || '你的行动') + '</strong>' +
          '<span>' + esc(phase.actor === 'char' ? '角色' : phase.actor === 'ai' ? '主持' : '你的回合') + '</span></div>';
        if (phase.instruction) body += '<p class="fc-phase-inst">' + esc(phase.instruction) + '</p>';
        if (phase.actor === 'user' || phase.actor === 'all') {
          body += renderTableInput(s, phase);
        } else {
          body += '<button type="button" class="fc-btn fc-btn--primary" data-fc-resume-auto>继续推进</button>';
          body += '<p class="fc-hint">等待 AI 继续。</p>';
        }
        body += '<div class="fc-action-foot"><button type="button" class="fc-link" data-fc-end>结束本局</button></div>';
        body += '</section>';
      } else {
        body += '<section class="fc-actionbox"><p>当前阶段不可用。</p></section>';
      }
    } else {
      body += '<section class="fc-result">' +
        '<p class="fc-result__kicker">Result</p>' +
        '<h2>' + esc(resultTitle(s)) + '</h2>' +
        '<p>' + esc((s.log || []).length ? '共记录 ' + s.log.length + ' 条对局内容' : '本局已结束') + '</p>' +
        '<div class="fc-result__acts">' +
          '<button type="button" class="fc-btn fc-btn--primary" data-fc-restart>再来一局</button>' +
          '<button type="button" class="fc-btn" data-fc-back>返回列表</button>' +
        '</div>' +
        '</section>';
    }
    body += '</div>';
    return '<div class="fc-shell">' + header + body + '</div>';
  }

  /* ---------------- 渲染：弹层与外壳 ---------------- */

  function renderTheaterCard(t) {
    var snippet = String(t.instruction || '').replace(/\s+/g, ' ').slice(0, 140);
    return (
      '<article class="fc-rule fc-theater-card">' +
        '<div class="fc-rule__head">' +
          '<span class="fc-rule__icon">🎭</span>' +
          '<div class="fc-rule__copy">' +
            '<h3>' + esc(t.name || '未命名小剧场') + '</h3>' +
            '<p class="fc-theater-trigger">' + (t.trigger ? '触发词：' + esc(t.trigger) : '未设置触发词') + '</p>' +
          '</div>' +
        '</div>' +
        '<p class="fc-theater-snippet">' + esc(snippet || '没有剧本内容') + '</p>' +
        '<div class="fc-rule__acts">' +
          '<button type="button" class="fc-btn fc-btn--primary fc-btn--sm" data-fc-theater-start="' + esc(t.id) + '">开演</button>' +
          '<button type="button" class="fc-btn fc-btn--sm" data-fc-theater-edit="' + esc(t.id) + '">编辑</button>' +
          '<button type="button" class="fc-btn fc-btn--quiet fc-btn--sm" data-fc-theater-del="' + esc(t.id) + '">删除</button>' +
        '</div>' +
      '</article>'
    );
  }

  function renderTheaterEdit() {
    var d = state.theaterDraft || { name: '', trigger: '', instruction: '' };
    var header =
      '<header class="fc-top">' +
        '<button type="button" class="fc-icon" data-fc-back aria-label="返回">←</button>' +
        '<div class="fc-top__grow">' +
          '<p class="fc-kicker">Theater script</p>' +
          '<h1 class="fc-title">' + (state.theaterId ? '编辑小剧场' : '导入小剧场') + '</h1>' +
        '</div>' +
        '<button type="button" class="fc-btn fc-btn--primary fc-btn--sm" data-fc-theater-save>保存</button>' +
      '</header>';

    var body = '<div class="fc-scroll">';
    if (state.formError) {
      var errs = Array.isArray(state.formError) ? state.formError : [state.formError];
      body += '<div class="fc-errors">' + errs.map(function (e) { return '<p>' + esc(e) + '</p>'; }).join('') + '</div>';
    }
    body += '<div class="fc-theater-tip">支持 .docx / .txt / .md / .html，或直接粘贴社区里的关键词剧本。会自动提取触发词，不会把它当 HTML 应用运行。</div>';
    body += '<div class="fc-form">';
    body += '<div class="fc-grid2">' +
      field('剧本名称 *', 'ft-name', d.name, '例如：五个死亡结局') +
      field('触发词', 'ft-trigger', d.trigger, '例如：查看死亡结局') +
      '</div>';
    body += '<div class="fc-theater-filebar">' +
      '<button type="button" class="fc-btn fc-btn--sm" data-fc-theater-file>从文件读取</button>' +
      '<span>或直接把全文粘贴到下面</span>' +
      '</div>';
    body += '<label class="fc-field"><span>剧本内容（触发词、规则、HTML 模板）</span>' +
      '<textarea id="ft-instruction" rows="16" placeholder="粘贴社区里的世界书 / 关键词玩法全文…">' + esc(d.instruction) + '</textarea></label>';
    body += '<div class="fc-form-actions">' +
      '<button type="button" class="fc-btn fc-btn--primary" data-fc-theater-save>保存小剧场</button>' +
      '<button type="button" class="fc-btn" data-fc-theater-cancel>取消</button>' +
      '</div>';
    body += '</div></div>';
    return '<div class="fc-shell">' + header + body + '</div>';
  }

  function renderTheaterStage() {
    var s = state.theater;
    if (!s) return renderList();
    var header =
      '<header class="fc-top">' +
        '<button type="button" class="fc-icon" data-fc-back aria-label="返回">←</button>' +
        '<div class="fc-top__grow">' +
          '<p class="fc-kicker">Small theater</p>' +
          '<h1 class="fc-title">' + esc(s.name || '小剧场') + '</h1>' +
        '</div>' +
        '<button type="button" class="fc-icon" data-fc-close aria-label="关闭">×</button>' +
      '</header>';

    var body = '<div class="fc-scroll">';
    body += '<div class="fc-setup-rule"><span class="fc-rule__icon">🎭</span><div>' +
      '<h2>' + esc(s.name || '小剧场') + '</h2>' +
      '<p>' + (s.trigger ? '触发词：' + esc(s.trigger) : '未设置触发词') + '</p></div></div>';
    body += '<p class="fc-theater-note">读取角色人设、世界书、记忆与近期对话（只读）；生成结果只在下方沙箱显示，不写入聊天或记忆。</p>';

    body += '<div class="fc-sec-head"><h2>和谁演</h2><span>可选</span></div>';
    body += '<div class="fc-chars">';
    body += '<button type="button" class="fc-char' + (!state.theaterCharacterId ? ' is-active' : '') + '" data-fc-tchar="">' +
      '<span class="fc-char__avatar">✦</span><span class="fc-char__copy"><strong>不指定角色</strong><small>只按剧本生成</small></span></button>';
    state.characters.forEach(function (c) {
      var persona = String(c.persona || '').trim().replace(/\s+/g, ' ').slice(0, 60);
      body += '<button type="button" class="fc-char' + (String(state.theaterCharacterId) === String(c.id) ? ' is-active' : '') + '" data-fc-tchar="' + esc(c.id) + '">' +
        '<span class="fc-char__avatar">' + esc(String(c.name || '角').slice(0, 1)) + '</span>' +
        '<span class="fc-char__copy"><strong>' + esc(c.name || '未命名角色') + '</strong><small>' + esc(persona || '点击选择') + '</small></span></button>';
    });
    body += '</div>';

    body += '<label class="fc-field fc-field--context"><span>本次补充（可选）</span>' +
      '<textarea id="ft-extra" rows="2" placeholder="比如：想看轻松一点；用另一个结局；把场景放在雨天…">' + esc(state.theaterExtra) + '</textarea></label>';
    body += '<div class="fc-theater-run">' +
      '<button type="button" class="fc-btn fc-btn--primary" data-fc-theater-go>开演</button>' +
      '<p>会额外读取当前角色的记忆和近期对话；结果不会进入聊天记录。</p>' +
      '</div>';

    if (state.theaterResult) {
      body += '<div class="fc-sec-head"><h2>演出结果</h2><span>本地临时</span></div>';
      if (state.theaterResult.kind === 'html') {
        body += '<div class="fc-theater-stage"><iframe class="fc-theater-frame" title="小剧场" sandbox="allow-scripts allow-forms allow-modals allow-popups allow-downloads" allow="autoplay; fullscreen" allowfullscreen referrerpolicy="no-referrer" srcdoc="' + esc(state.theaterResult.html) + '"></iframe></div>';
      } else {
        body += '<pre class="fc-theater-text">' + esc(state.theaterResult.text || '') + '</pre>';
      }
      if (state.theaterResult.savedId) body += '<p class="fc-theater-saved">已保存到「演出记录」，关闭后仍可回顾。</p>';
    } else {
      body += '<div class="fc-empty fc-empty--small"><p>点「开演」生成小剧场。</p></div>';
    }
    body += '</div>';
    return '<div class="fc-shell">' + header + body + '</div>';
  }

  function renderTheaterResultCard(r) {
    var meta = (r.characterName || '未指定角色') + ' · ' + fmtDate(r.createdAt);
    return (
      '<article class="fc-rule fc-theater-result-card">' +
        '<div class="fc-rule__head">' +
          '<span class="fc-rule__icon">🎬</span>' +
          '<div class="fc-rule__copy">' +
            '<h3>' + esc(r.scriptName || '小剧场') + '</h3>' +
            '<p>' + esc(meta) + '</p>' +
          '</div>' +
          '<span class="fc-rule__meta">' + (r.kind === 'html' ? 'HTML' : '文本') + '</span>' +
        '</div>' +
        '<p class="fc-theater-snippet">' + esc(r.excerpt || '') + '</p>' +
        '<div class="fc-rule__acts">' +
          '<button type="button" class="fc-btn fc-btn--primary fc-btn--sm" data-fc-result-open="' + esc(r.id) + '">查看</button>' +
          '<button type="button" class="fc-btn fc-btn--quiet fc-btn--sm" data-fc-result-del="' + esc(r.id) + '">删除</button>' +
        '</div>' +
      '</article>'
    );
  }

  function renderTheaterResult() {
    var r = state.theaterViewResult;
    if (!r) return renderList();
    var header =
      '<header class="fc-top">' +
        '<button type="button" class="fc-icon" data-fc-back aria-label="返回">←</button>' +
        '<div class="fc-top__grow">' +
          '<p class="fc-kicker">Theater archive</p>' +
          '<h1 class="fc-title">演出回顾</h1>' +
        '</div>' +
        '<button type="button" class="fc-icon" data-fc-close aria-label="关闭">×</button>' +
      '</header>';

    var body = '<div class="fc-scroll">';
    body += '<div class="fc-setup-rule"><span class="fc-rule__icon">🎬</span><div>' +
      '<h2>' + esc(r.scriptName || '小剧场') + '</h2>' +
      '<p>' + esc((r.characterName || '未指定角色') + ' · ' + fmtDate(r.createdAt)) + '</p></div></div>';
    body += '<p class="fc-theater-note">这是本地保存的演出记录，不会写入角色记忆或聊天记录。</p>';
    if (r.kind === 'html') {
      body += '<div class="fc-theater-stage"><iframe class="fc-theater-frame" title="小剧场回顾" sandbox="allow-scripts allow-forms allow-modals allow-popups allow-downloads" allow="autoplay; fullscreen" allowfullscreen referrerpolicy="no-referrer" srcdoc="' + esc(r.html || '') + '"></iframe></div>';
    } else {
      body += '<pre class="fc-theater-text">' + esc(r.text || '') + '</pre>';
    }
    body += '<div class="fc-form-actions fc-theater-result-actions">' +
      '<button type="button" class="fc-btn fc-btn--quiet" data-fc-result-del="' + esc(r.id) + '">删除这条记录</button>' +
      '<button type="button" class="fc-btn" data-fc-back>返回列表</button>' +
      '</div>';
    body += '</div>';
    return '<div class="fc-shell">' + header + body + '</div>';
  }

  function renderModal() {
    if (!state.modal) return '';
    var isImport = state.modal.type === 'import';
    return (
      '<div class="fc-modal" data-fc-modal-backdrop>' +
        '<div class="fc-modal__card">' +
          '<h3>' + (isImport ? '导入玩法 JSON' : '导出玩法 JSON') + '</h3>' +
          '<p class="fc-modal__desc">' + (isImport ? '粘贴一段玩法规则 JSON，导入后会新建为「我的玩法」。' : '复制这段 JSON 保存或发给别人。') + '</p>' +
          '<textarea id="fc-modal-text" rows="10"' + (isImport ? '' : ' readonly') + ' placeholder="粘贴 JSON…">' + esc(state.modalText) + '</textarea>' +
          '<div class="fc-modal__acts">' +
            '<button type="button" class="fc-btn" data-fc-modal-close>取消</button>' +
            (isImport
              ? '<button type="button" class="fc-btn fc-btn--primary" data-fc-import-do>导入</button>'
              : '<button type="button" class="fc-btn fc-btn--primary" data-fc-copy>复制</button>') +
          '</div>' +
        '</div>' +
      '</div>'
    );
  }

  function render() {
    var el = $('miya-fun-custom');
    if (!el) return;
    var page = state.page;
    var html = '<div class="fc-atmos" aria-hidden="true"></div>';
    if (page === 'editor') html += renderEditor();
    else if (page === 'setup') html += renderSetup();
    else if (page === 'table') html += renderTable();
    else if (page === 'theaterEdit') html += renderTheaterEdit();
    else if (page === 'theaterStage') html += renderTheaterStage();
    else if (page === 'theaterResult') html += renderTheaterResult();
    else html += renderList();
    if (state.busy) {
      html += '<div class="fc-busy"><div class="fc-busy__card"><div class="fc-busy__spin"></div><p>' + esc(state.busyMsg || '处理中…') + '</p></div></div>';
    }
    if (state.modal) html += renderModal();
    html += '<div class="fc-toast' + (state.toastOn ? ' is-show' : '') + '" id="fc-toast" role="status">' + esc(state.toastMsg) + '</div>';
    el.innerHTML = html;

    if (state.autoScroll && (page === 'table' || page === 'theaterStage')) {
      state.autoScroll = false;
      requestAnimationFrame(function () {
        var sc = page === 'table' ? $('fc-table-scroll') : document.querySelector('#miya-fun-custom .fc-scroll');
        if (sc) sc.scrollTop = sc.scrollHeight;
      });
    }
  }

  /* ---------------- 数据加载 ---------------- */

  async function reloadData() {
    state.loading = true;
    render();
    var api = ruleApi();
    var eng = engineApi();
    try {
      var rules = api ? await api.listRules() : [];
      var sessions = eng ? await eng.listSessions() : [];
      var theater = theaterApi();
      var theaters = theater ? await theater.listScripts() : [];
      var theaterResults = theater ? await theater.listResults() : [];
      state.rules = rules || [];
      state.sessions = sessions || [];
      state.theaters = theaters || [];
      state.theaterResults = theaterResults || [];
    } catch (e) {
      state.rules = [];
      state.sessions = [];
      state.theaters = [];
      state.theaterResults = [];
      toast('读取玩法失败：' + ((e && e.message) || e));
    }
    state.loading = false;
    render();
    if (state.focusTheater) {
      state.focusTheater = false;
      requestAnimationFrame(function () {
        var sec = document.getElementById('fc-theater-section');
        if (sec && sec.scrollIntoView) sec.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    }
  }

  function openNew() {
    var api = ruleApi();
    if (!api) {
      toast('玩法模块未加载');
      return;
    }
    state.draft = api.createDraft();
    state.ruleId = '';
    state.formError = '';
    state.advOpen = false;
    state.page = 'editor';
    render();
  }

  async function openEdit(id) {
    var api = ruleApi();
    if (!api) return;
    try {
      var rule = await api.getRule(id);
      if (!rule) throw new Error('玩法不存在');
      state.draft = rule;
      state.ruleId = rule.id;
      state.formError = '';
      state.advOpen = false;
      state.page = 'editor';
      render();
    } catch (e) {
      toast('读取玩法失败：' + ((e && e.message) || e));
    }
  }

  async function openSetup(id) {
    var api = ruleApi();
    if (!api) return;
    state.busy = true;
    state.busyMsg = '读取玩法…';
    render();
    try {
      var rule = await api.getRule(id);
      if (!rule) throw new Error('玩法不存在');
      state.rule = rule;
      state.ruleId = rule.id;
      state.characterId = '';
      state.context = '';
      state.inputText = '';
      loadCharacters();
      state.page = 'setup';
    } catch (e) {
      toast('读取玩法失败：' + ((e && e.message) || e));
      state.page = 'list';
    }
    state.busy = false;
    render();
  }

  function goList() {
    state.page = 'list';
    state.modal = null;
    state.formError = '';
    state.theaterViewResult = null;
    state.autoScroll = false;
    reloadData();
  }

  /* ---------------- 编辑表单读取 / 保存 ---------------- */

  function readEditorForm() {
    var d = state.draft || {};
    function val(id) {
      var el = $(id);
      return el ? el.value : '';
    }
    function rowVal(row, name) {
      var el = row.querySelector('[data-field="' + name + '"]');
      return el ? el.value : '';
    }
    function split(v) {
      return String(v || '').split(/[,，、]/).map(function (s) { return s.trim(); }).filter(Boolean);
    }
    d.name = val('fc-name');
    d.summary = val('fc-summary');
    d.icon = val('fc-icon');
    d.tags = split(val('fc-tags'));
    d.players = { min: val('fc-players-min'), max: val('fc-players-max') };
    d.rounds = val('fc-rounds');
    d.setting = val('fc-setting');
    d.goal = val('fc-goal');
    d.win = val('fc-win');
    d.lose = val('fc-lose');
    d.char = {
      role: val('fc-char-role'),
      style: val('fc-char-style'),
      allowed: val('fc-char-allowed'),
      forbidden: val('fc-char-forbidden')
    };
    d.safety = val('fc-safety');
    d.postGame = {
      summary: !!($('fc-post-summary') && $('fc-post-summary').checked),
      memory: !!($('fc-post-memory') && $('fc-post-memory').checked),
      moments: !!($('fc-post-moments') && $('fc-post-moments').checked)
    };
    d.phases = qsa('[data-fc-phase]').map(function (row) {
      return {
        id: row.getAttribute('data-id') || '',
        name: rowVal(row, 'name'),
        actor: rowVal(row, 'actor'),
        instruction: rowVal(row, 'instruction'),
        input: rowVal(row, 'input'),
        choices: split(rowVal(row, 'choices'))
      };
    });
    d.vars = qsa('[data-fc-var]').map(function (row) {
      var initial = rowVal(row, 'initial');
      var min = rowVal(row, 'min');
      var max = rowVal(row, 'max');
      var winAt = rowVal(row, 'winAt');
      var loseAt = rowVal(row, 'loseAt');
      return {
        key: rowVal(row, 'key'),
        label: rowVal(row, 'label'),
        initial: initial,
        min: min === '' ? null : min,
        max: max === '' ? null : max,
        winAt: winAt === '' ? null : winAt,
        loseAt: loseAt === '' ? null : loseAt
      };
    });
    d.actions = qsa('[data-fc-action]').map(function (row) {
      return {
        id: row.getAttribute('data-id') || '',
        label: rowVal(row, 'label'),
        desc: rowVal(row, 'desc'),
        input: rowVal(row, 'input'),
        choices: split(rowVal(row, 'choices'))
      };
    });
    d.roles = qsa('[data-fc-role]').map(function (row) {
      return {
        id: row.getAttribute('data-id') || '',
        name: rowVal(row, 'name'),
        team: rowVal(row, 'team'),
        desc: rowVal(row, 'desc')
      };
    });
    d.prompt = {
      narrator: val('fc-prompt-narrator'),
      char: val('fc-prompt-char')
    };
    state.draft = d;
    return d;
  }

  async function saveDraft() {
    if (state.busy) return;
    var api = ruleApi();
    if (!api) {
      toast('玩法模块未加载');
      return;
    }
    var draft = readEditorForm();
    var checked = api.validateRule(draft);
    if (!checked.ok) {
      state.formError = checked.errors;
      if (checked.errors.some(function (e) { return /阶段|变量|行动|角色|choice/.test(e); })) state.advOpen = true;
      render();
      toast(checked.errors[0] || '请检查填写内容');
      return;
    }
    state.busy = true;
    state.busyMsg = '保存中…';
    state.formError = '';
    render();
    try {
      await api.saveRule(draft);
      state.busy = false;
      state.draft = null;
      state.ruleId = '';
      state.page = 'list';
      await reloadData();
      toast('玩法已保存');
    } catch (e) {
      state.busy = false;
      state.formError = [((e && e.message) || e)];
      render();
      toast((e && e.message) || '保存失败');
    }
  }

  function editAdvanced(mutator) {
    var draft = readEditorForm();
    if (!Array.isArray(draft.phases)) draft.phases = [];
    if (!Array.isArray(draft.vars)) draft.vars = [];
    if (!Array.isArray(draft.actions)) draft.actions = [];
    if (!Array.isArray(draft.roles)) draft.roles = [];
    mutator(draft);
    state.advOpen = true;
    state.formError = '';
    render();
  }

  /* ---------------- 对局操作 ---------------- */

  function contactById(id) {
    for (var i = 0; i < state.characters.length; i++) {
      if (String(state.characters[i].id) === String(id)) return state.characters[i];
    }
    return null;
  }

  async function beginGame() {
    if (state.busy) return;
    var eng = engineApi();
    var api = ruleApi();
    if (!eng || !api) {
      toast('对局模块未加载');
      return;
    }
    state.busy = true;
    state.busyMsg = '正在开局…';
    render();
    try {
      var rule = state.rule || (await api.getRule(state.ruleId));
      if (!rule) throw new Error('玩法不存在');
      var contact = contactById(state.characterId);
      var character = contact
        ? {
            id: contact.id,
            name: contact.name || '角色',
            persona: String(contact.persona || '').slice(0, 1500),
            relationship: contact.relationship || ''
          }
        : null;
      var session = await eng.startGame(rule.id, {
        character: character,
        context: state.context || '',
        contactId: contact ? contact.id : ''
      });
      state.session = session;
      state.sessionId = session.id;
      state.rule = session.rule;
      state.ruleId = session.ruleId;
      state.inputText = '';
      state.page = 'table';
      state.autoScroll = true;
    } catch (e) {
      toast('开局失败：' + ((e && e.message) || e));
    }
    state.busy = false;
    render();
  }

  async function submitValue(value) {
    if (state.busy) return;
    var eng = engineApi();
    if (!eng || !state.sessionId) return;
    var text = value == null ? state.inputText || '' : String(value);
    var phase = eng.currentPhase(state.session);
    if (!phase) {
      toast('当前没有可执行阶段');
      return;
    }
    if (phase.input !== 'none' && !String(text).trim()) {
      toast('请输入内容');
      return;
    }
    state.busy = true;
    state.busyMsg = 'AI 正在回应…';
    render();
    try {
      state.session = await eng.submitInput(state.sessionId, text);
      state.inputText = '';
      state.autoScroll = true;
    } catch (e) {
      toast('推进失败：' + ((e && e.message) || e));
      try {
        state.session = await eng.getSession(state.sessionId);
      } catch (e2) {}
    }
    state.busy = false;
    render();
  }

  async function resumeCurrent() {
    if (state.busy) return;
    var eng = engineApi();
    if (!eng) return;
    state.busy = true;
    state.busyMsg = 'AI 正在继续…';
    render();
    try {
      if (state.session && state.session.status === 'playing') {
        state.session = await eng.resumeSession(state.sessionId);
        state.autoScroll = true;
      }
    } catch (e) {
      toast('继续失败：' + ((e && e.message) || e));
    }
    state.busy = false;
    render();
  }

  async function openSession(id) {
    if (state.busy) return;
    var eng = engineApi();
    if (!eng) return;
    state.busy = true;
    state.busyMsg = '读取对局…';
    render();
    try {
      var session = await eng.getSession(id);
      if (!session) throw new Error('对局不存在');
      state.session = session;
      state.sessionId = session.id;
      state.rule = session.rule;
      state.ruleId = session.ruleId;
      state.page = 'table';
      state.inputText = '';
      if (session.status === 'playing') {
        state.busyMsg = 'AI 正在继续…';
        render();
        state.session = await eng.resumeSession(id);
      }
      state.autoScroll = true;
    } catch (e) {
      toast('读取对局失败：' + ((e && e.message) || e));
      if (state.session) state.page = 'table';
    }
    state.busy = false;
    render();
  }

  async function endCurrent() {
    if (state.busy) return;
    if (!global.confirm('结束本局？当前进度会保留在记录里。')) return;
    var eng = engineApi();
    if (!eng) return;
    state.busy = true;
    state.busyMsg = '结束中…';
    render();
    try {
      state.session = await eng.endSession(state.sessionId, '');
      state.autoScroll = true;
    } catch (e) {
      toast('结束失败：' + ((e && e.message) || e));
    }
    state.busy = false;
    render();
  }

  /* ---------------- 导入 / 导出 ---------------- */

  function openImport() {
    state.modal = { type: 'import' };
    state.modalText = '';
    render();
  }

  async function openExport(id) {
    var api = ruleApi();
    if (!api) return;
    try {
      var text = await api.exportRule(id);
      state.modal = { type: 'export' };
      state.modalText = text;
      render();
    } catch (e) {
      toast('导出失败：' + ((e && e.message) || e));
    }
  }

  async function doImport() {
    if (state.busy) return;
    var api = ruleApi();
    if (!api) return;
    var text = state.modalText;
    if (!text.trim()) {
      toast('先粘贴 JSON');
      return;
    }
    state.busy = true;
    state.busyMsg = '导入中…';
    render();
    try {
      await api.importRule(text);
      state.modal = null;
      state.modalText = '';
      state.busy = false;
      state.page = 'list';
      await reloadData();
      toast('已导入玩法');
    } catch (e) {
      state.busy = false;
      render();
      toast('导入失败：' + ((e && e.message) || e));
    }
  }

  async function copyExport() {
    var text = state.modalText || '';
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        toast('已复制');
        return;
      }
    } catch (e) {}
    try {
      var ta = $('fc-modal-text');
      if (ta) {
        ta.select();
        document.execCommand('copy');
        toast('已复制');
        return;
      }
    } catch (e2) {}
    toast('复制失败，请手动选择文本');
  }

  /* ---------------- 小剧场 ---------------- */

  function readTheaterForm() {
    var d = state.theaterDraft || {};
    function val(id) {
      var el = $(id);
      return el ? el.value : '';
    }
    d.name = val('ft-name');
    d.trigger = val('ft-trigger');
    d.instruction = val('ft-instruction');
    state.theaterDraft = d;
    return d;
  }

  async function openTheaterEdit(id) {
    state.formError = '';
    if (!id) {
      state.theaterDraft = { name: '', trigger: '', instruction: '' };
      state.theaterId = '';
      state.page = 'theaterEdit';
      render();
      return;
    }
    var api = theaterApi();
    if (!api) {
      toast('小剧场模块未加载');
      return;
    }
    try {
      var script = await api.getScript(id);
      if (!script) throw new Error('小剧场不存在');
      state.theaterDraft = script;
      state.theaterId = script.id;
      state.page = 'theaterEdit';
      render();
    } catch (e) {
      toast('读取小剧场失败：' + ((e && e.message) || e));
    }
  }

  async function openTheaterStage(id) {
    if (state.busy) return;
    var api = theaterApi();
    if (!api) {
      toast('小剧场模块未加载');
      return;
    }
    state.busy = true;
    state.busyMsg = '读取小剧场…';
    render();
    try {
      var script = await api.getScript(id);
      if (!script) throw new Error('小剧场不存在');
      state.theater = script;
      state.theaterId = script.id;
      state.theaterCharacterId = '';
      state.theaterExtra = '';
      state.theaterResult = null;
      loadCharacters();
      state.page = 'theaterStage';
    } catch (e) {
      toast('读取小剧场失败：' + ((e && e.message) || e));
      state.page = 'list';
    }
    state.busy = false;
    render();
  }

  function pickTheaterFile() {
    var api = theaterApi();
    if (!api) {
      toast('小剧场模块未加载');
      return;
    }
    var input = document.createElement('input');
    input.type = 'file';
    input.accept = '.docx,.txt,.md,.html,.htm,text/plain';
    input.style.display = 'none';
    input.onchange = async function () {
      var file = input.files && input.files[0];
      if (input.parentNode) input.parentNode.removeChild(input);
      if (!file || state.busy) return;
      state.theaterDraft = readTheaterForm();
      state.busy = true;
      state.busyMsg = '读取剧本…';
      render();
      try {
        var parsed = await api.readFile(file);
        var d = state.theaterDraft || {};
        if (!d.name) d.name = parsed.name;
        if (parsed.trigger) d.trigger = parsed.trigger;
        d.instruction = parsed.instruction;
        state.theaterDraft = d;
        state.formError = '';
        toast('已读取' + (parsed.trigger ? ' · 触发词：' + parsed.trigger : ''));
      } catch (e) {
        toast('读取失败：' + ((e && e.message) || e));
      }
      state.busy = false;
      render();
    };
    document.body.appendChild(input);
    input.click();
  }

  async function saveTheaterDraft() {
    if (state.busy) return;
    var api = theaterApi();
    if (!api) {
      toast('小剧场模块未加载');
      return;
    }
    var d = readTheaterForm();
    if (!d.trigger) {
      var auto = api.extractTrigger(d.instruction);
      if (auto) d.trigger = auto;
      state.theaterDraft = d;
    }
    var checked = api.validateScript(d);
    if (!checked.ok) {
      state.formError = checked.errors;
      render();
      toast(checked.errors[0] || '请检查小剧场内容');
      return;
    }
    state.busy = true;
    state.busyMsg = '保存中…';
    state.formError = '';
    render();
    try {
      await api.saveScript(d);
      state.busy = false;
      state.theaterDraft = null;
      state.theaterId = '';
      state.page = 'list';
      await reloadData();
      toast('小剧场已保存');
    } catch (e) {
      state.busy = false;
      state.formError = [((e && e.message) || e)];
      render();
      toast((e && e.message) || '保存失败');
    }
  }

  async function openTheaterResult(id) {
    if (state.busy) return;
    var api = theaterApi();
    if (!api) return;
    state.busy = true;
    state.busyMsg = '读取演出记录…';
    render();
    try {
      var r = await api.getResult(id);
      if (!r) throw new Error('演出记录不存在');
      state.theaterViewResult = r;
      state.page = 'theaterResult';
    } catch (e) {
      toast('读取记录失败：' + ((e && e.message) || e));
    }
    state.busy = false;
    render();
  }

  function removeTheaterResult(id) {
    var api = theaterApi();
    if (!api) return;
    if (!global.confirm('删除这条演出记录？')) return;
    api.removeResult(id).then(function () {
      state.theaterResults = (state.theaterResults || []).filter(function (r) { return r.id !== id; });
      if (state.theaterViewResult && state.theaterViewResult.id === id) {
        state.theaterViewResult = null;
        state.page = 'list';
        reloadData();
      } else if (state.page === 'list') {
        render();
      } else {
        reloadData();
      }
      toast('演出记录已删除');
    }).catch(function (err) {
      toast((err && err.message) || '删除失败');
    });
  }

  async function generateTheater() {
    if (state.busy) return;
    var api = theaterApi();
    if (!api) {
      toast('小剧场模块未加载');
      return;
    }
    if (!state.theater) return;
    var contact = contactById(state.theaterCharacterId);
    state.busy = true;
    state.busyMsg = '小剧场生成中…';
    render();
    try {
      var result = await api.generate(state.theater, {
        contact: contact,
        extra: state.theaterExtra
      });
      state.theaterResult = result;
      try {
        var saved = await api.saveResult({
          scriptId: state.theater.id || '',
          scriptName: state.theater.name || '',
          trigger: state.theater.trigger || '',
          characterId: contact ? contact.id : '',
          characterName: contact ? contact.name : '',
          kind: result.kind,
          html: result.html || '',
          text: result.text || ''
        });
        state.theaterResult = Object.assign({}, result, { savedId: saved.id });
        state.theaterResults = await api.listResults();
      } catch (saveErr) {
        toast('结果已生成，但保存记录失败：' + ((saveErr && saveErr.message) || saveErr));
      }
      state.autoScroll = true;
    } catch (e) {
      toast('生成失败：' + ((e && e.message) || e));
    }
    state.busy = false;
    render();
  }

  /* ---------------- 事件 ---------------- */

  function bindEvents() {
    if (state.bound) return;
    var root = $('miya-fun-custom');
    if (!root) return;
    state.bound = true;

    root.addEventListener('click', function (e) {
      var t = e.target;
      if (!t || !t.closest) return;

      if (t.closest('[data-fc-modal-backdrop]') && t.hasAttribute('data-fc-modal-backdrop')) {
        state.modal = null;
        render();
        return;
      }
      if (t.closest('[data-fc-modal-close]')) {
        state.modal = null;
        render();
        return;
      }
      if (t.closest('[data-fc-import-do]')) {
        doImport();
        return;
      }
      if (t.closest('[data-fc-copy]')) {
        copyExport();
        return;
      }
      if (t.closest('[data-fc-close]')) {
        close();
        return;
      }
      if (t.closest('[data-fc-back]')) {
        goList();
        return;
      }
      if (t.closest('[data-fc-new]')) {
        openNew();
        return;
      }
      if (t.closest('[data-fc-import-open]')) {
        openImport();
        return;
      }
      if (t.closest('[data-fc-cancel]')) {
        goList();
        return;
      }
      var delRule = t.closest('[data-fc-del-rule]');
      if (delRule) {
        var rid = delRule.getAttribute('data-fc-del-rule');
        if (global.confirm('删除这条玩法？已开始的对局仍会保留规则快照。')) {
          ruleApi().removeRule(rid).then(function () {
            toast('玩法已删除');
            reloadData();
          }).catch(function (err) {
            toast((err && err.message) || '删除失败');
          });
        }
        return;
      }
      if (t.closest('[data-fc-theater-new]')) {
        openTheaterEdit('');
        return;
      }
      var theaterEdit = t.closest('[data-fc-theater-edit]');
      if (theaterEdit) {
        openTheaterEdit(theaterEdit.getAttribute('data-fc-theater-edit'));
        return;
      }
      var theaterDel = t.closest('[data-fc-theater-del]');
      if (theaterDel) {
        var tid = theaterDel.getAttribute('data-fc-theater-del');
        if (global.confirm('删除这个小剧场剧本？')) {
          theaterApi().removeScript(tid).then(function () {
            toast('小剧场已删除');
            reloadData();
          }).catch(function (err) {
            toast((err && err.message) || '删除失败');
          });
        }
        return;
      }
      if (t.closest('[data-fc-theater-file]')) {
        pickTheaterFile();
        return;
      }
      if (t.closest('[data-fc-theater-save]')) {
        saveTheaterDraft();
        return;
      }
      if (t.closest('[data-fc-theater-cancel]')) {
        goList();
        return;
      }
      var theaterStart = t.closest('[data-fc-theater-start]');
      if (theaterStart) {
        openTheaterStage(theaterStart.getAttribute('data-fc-theater-start'));
        return;
      }
      var tchar = t.closest('[data-fc-tchar]');
      if (tchar) {
        state.theaterCharacterId = tchar.getAttribute('data-fc-tchar') || '';
        render();
        return;
      }
      if (t.closest('[data-fc-theater-go]')) {
        generateTheater();
        return;
      }
      var resultOpen = t.closest('[data-fc-result-open]');
      if (resultOpen) {
        openTheaterResult(resultOpen.getAttribute('data-fc-result-open'));
        return;
      }
      var resultDel = t.closest('[data-fc-result-del]');
      if (resultDel) {
        removeTheaterResult(resultDel.getAttribute('data-fc-result-del'));
        return;
      }
      var edit = t.closest('[data-fc-edit]');
      if (edit) {
        openEdit(edit.getAttribute('data-fc-edit'));
        return;
      }
      var dup = t.closest('[data-fc-dup]');
      if (dup) {
        ruleApi().duplicateRule(dup.getAttribute('data-fc-dup')).then(function () {
          toast('已复制玩法');
          reloadData();
        }).catch(function (err) {
          toast((err && err.message) || '复制失败');
        });
        return;
      }
      var exp = t.closest('[data-fc-export]');
      if (exp) {
        openExport(exp.getAttribute('data-fc-export'));
        return;
      }
      var start = t.closest('[data-fc-start]');
      if (start) {
        openSetup(start.getAttribute('data-fc-start'));
        return;
      }
      var resume = t.closest('[data-fc-resume]');
      if (resume) {
        openSession(resume.getAttribute('data-fc-resume'));
        return;
      }
      var delSession = t.closest('[data-fc-del-session]');
      if (delSession) {
        if (global.confirm('删除这条对局记录？')) {
          var sid = delSession.getAttribute('data-fc-del-session');
          engineApi().removeSession(sid).then(function () {
            toast('对局已删除');
            reloadData();
          }).catch(function (err) {
            toast((err && err.message) || '删除失败');
          });
        }
        return;
      }
      if (t.closest('[data-fc-save-rule]')) {
        saveDraft();
        return;
      }
      var addPhase = t.closest('[data-fc-add-phase]');
      if (addPhase) {
        editAdvanced(function (d) {
          d.phases.push({ id: '', name: '', actor: 'ai', instruction: '', input: 'none', choices: [] });
        });
        return;
      }
      var delPhase = t.closest('[data-fc-del-phase]');
      if (delPhase) {
        var pi = Number(delPhase.getAttribute('data-fc-del-phase'));
        editAdvanced(function (d) { d.phases.splice(pi, 1); });
        return;
      }
      var addVar = t.closest('[data-fc-add-var]');
      if (addVar) {
        editAdvanced(function (d) {
          d.vars.push({ key: '', label: '', initial: 0, min: null, max: null, winAt: null, loseAt: null });
        });
        return;
      }
      var delVar = t.closest('[data-fc-del-var]');
      if (delVar) {
        var vi = Number(delVar.getAttribute('data-fc-del-var'));
        editAdvanced(function (d) { d.vars.splice(vi, 1); });
        return;
      }
      var addAction = t.closest('[data-fc-add-action]');
      if (addAction) {
        editAdvanced(function (d) {
          d.actions.push({ id: '', label: '', desc: '', input: 'text', choices: [] });
        });
        return;
      }
      var delAction = t.closest('[data-fc-del-action]');
      if (delAction) {
        var ai = Number(delAction.getAttribute('data-fc-del-action'));
        editAdvanced(function (d) { d.actions.splice(ai, 1); });
        return;
      }
      var addRole = t.closest('[data-fc-add-role]');
      if (addRole) {
        editAdvanced(function (d) {
          d.roles.push({ id: '', name: '', team: '', desc: '' });
        });
        return;
      }
      var delRole = t.closest('[data-fc-del-role]');
      if (delRole) {
        var ri = Number(delRole.getAttribute('data-fc-del-role'));
        editAdvanced(function (d) { d.roles.splice(ri, 1); });
        return;
      }
      var char = t.closest('[data-fc-char]');
      if (char) {
        state.characterId = char.getAttribute('data-fc-char') || '';
        render();
        return;
      }
      if (t.closest('[data-fc-start-game]')) {
        beginGame();
        return;
      }
      var choice = t.closest('[data-fc-choice]');
      if (choice) {
        submitValue(choice.getAttribute('data-fc-choice'));
        return;
      }
      if (t.closest('[data-fc-continue]')) {
        submitValue('');
        return;
      }
      if (t.closest('[data-fc-send]')) {
        submitValue(state.inputText);
        return;
      }
      if (t.closest('[data-fc-end]')) {
        endCurrent();
        return;
      }
      if (t.closest('[data-fc-resume-auto]')) {
        resumeCurrent();
        return;
      }
      if (t.closest('[data-fc-restart]')) {
        var r = state.session && state.session.rule;
        if (r) {
          state.rule = r;
          state.ruleId = r.id || '';
          state.characterId = '';
          state.context = '';
          loadCharacters();
          state.page = 'setup';
          render();
        }
        return;
      }
    });

    root.addEventListener('input', function (e) {
      var t = e.target;
      if (!t) return;
      if (t.id === 'fc-context') state.context = t.value;
      else if (t.id === 'fc-input') state.inputText = t.value;
      else if (t.id === 'ft-extra') state.theaterExtra = t.value;
      else if (t.matches && t.matches('#fc-modal-text')) state.modalText = t.value;
    });

    root.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && state.modal) {
        state.modal = null;
        render();
        return;
      }
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && e.target && e.target.id === 'fc-input') {
        e.preventDefault();
        submitValue(state.inputText);
      }
    });
  }

  function close() {
    var el = $('miya-fun-custom');
    if (!el) return;
    el.classList.remove('is-open');
    el.setAttribute('hidden', '');
    el.setAttribute('aria-hidden', 'true');
    state.modal = null;
    state.busy = false;
    if (
      !document.querySelector('.miya-beautify-app.is-open') &&
      !document.querySelector('.miya-settings-app.is-open') &&
      !document.querySelector('.miya-worldbook-app.is-open') &&
      !document.querySelector('.miya-contacts-app.is-open') &&
      !document.querySelector('#miya-music-app.is-open') &&
      !document.querySelector('#miya-chat-app.is-open') &&
      !document.querySelector('#miya-memory-app.is-open') &&
      !document.querySelector('#miya-diary-app.is-open') &&
      !document.querySelector('#miya-theater-app.is-open') &&
      !document.querySelector('#miya-offline-app.is-open') &&
      !document.querySelector('#miya-typewriter-app.is-open') &&
      !document.querySelector('#miya-forum-app.is-open') &&
      !document.querySelector('.miya-cstore-app.is-open') &&
      !document.querySelector('.miya-itinerary-app.is-open') &&
      !document.querySelector('.miya-couple-app.is-open') &&
      !document.querySelector('.miya-weather-app.is-open') &&
      !document.querySelector('.miya-match-app.is-open') &&
      !document.querySelector('#miya-fun-app.is-open') &&
      !document.querySelector('#miya-fun-sayguess.is-open') &&
      !document.querySelector('#miya-deep-app.is-open')
    ) {
      document.body.classList.remove('miya-app-open');
    }
  }

  function openTheater() {
    state.focusTheater = true;
    open();
  }

  function open() {
    var el = $('miya-fun-custom');
    if (!el) return;
    el.removeAttribute('hidden');
    el.classList.add('is-open');
    el.setAttribute('aria-hidden', 'false');
    document.body.classList.add('miya-app-open');
    if (global.miyaArmOpenClickGuard) global.miyaArmOpenClickGuard(el);
    bindEvents();
    state.page = 'list';
    state.modal = null;
    state.busy = false;
    state.formError = '';
    state.theater = null;
    state.theaterDraft = null;
    state.theaterId = '';
    state.theaterCharacterId = '';
    state.theaterExtra = '';
    state.theaterResult = null;
    state.theaterViewResult = null;
    state.loading = true;
    render();
    reloadData();
  }

  global.miyaFunCustomApp = {
    open: open,
    openTheater: openTheater,
    close: close,
    openEditor: openNew,
    openSetup: openSetup,
    openSession: openSession
  };
})(window);
