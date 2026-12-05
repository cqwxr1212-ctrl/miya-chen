/**
 * miya-chat-vector-memory.js — 记忆向量索引
 *
 * 索引对象：分镜（summaryList）+ 角色记忆（charMemoryList）。
 * 合卷（megaSummaryList）是多事件混合体，不进索引。
 *
 * 存储：kv key `miya-vec-index-v1:<chatId>`（走 miyaWriteLsJsonKey，自动落 IndexedDB）
 *   { v:1, model, dim, updatedAt, rows: { [rowId]: { kind:'sum'|'cmem', hash, v: base64(Float32) } } }
 *
 * 能力：
 *   - status(chatId)：已索引 / 待索引统计
 *   - backfill(chatId, {batchSize, onProgress})：旧记忆批量「补课」，每批一次 /embeddings，
 *     可按批停止（当前批次写完才停）
 *   - indexRows(chatId, kind, rows)：新增分镜/角色记忆后增量入索引
 *   - stop(chatId) / resetIndex(chatId)
 *
 * 注意：本轮只负责建索引，不参与聊天注入；召回在下一步接入。
 */
(function (global) {
  'use strict';

  var PREFIX = 'miya-vec-index-v1:';
  var DEFAULT_BATCH = 20;
  var MAX_BATCH = 50;
  var MAX_TEXT_CHARS = 4000;
  var EMBED_TIMEOUT_MS = 60000;

  var stopFlags = Object.create(null);
  var DEFAULT_TOPK = 6;
  var DEFAULT_MIN_SCORE = 0.3;
  var RECALL_MAX_CHARS = 1800;
  var RECALL_TIMEOUT_MS = 3000;
  var queryCache = Object.create(null);
  var lastRecall = Object.create(null);

  function markRecall(chatId, data) {
    lastRecall[String(chatId)] = Object.assign({ at: Date.now() }, data || {});
  }

  function cfg() {
    if (typeof global.miyaGetApiConfigCached === 'function') {
      return global.miyaGetApiConfigCached() || {};
    }
    return {};
  }

  function resolveEmbedding() {
    var c = cfg();
    return {
      baseUrl: String(c.embeddingBaseUrl || '').trim() || String(c.baseUrl || '').trim(),
      apiKey: String(c.embeddingApiKey || '').trim() || String(c.apiKey || '').trim(),
      model: String(c.embeddingModel || '').trim(),
      dedicated: !!(c.embeddingBaseUrl || c.embeddingApiKey || c.embeddingModel)
    };
  }

  function isConfigured() {
    var ec = resolveEmbedding();
    return !!(ec.baseUrl && ec.apiKey && ec.model);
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

  function hashText(text) {
    var s = String(text || '');
    var h = 2166136261;
    for (var i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(36) + '-' + s.length;
  }

  function normalizeTags(v) {
    var raw = Array.isArray(v) ? v : String(v || '').split(/[,，、;；]+/);
    var out = [];
    raw.forEach(function (t) {
      var s = String(t || '').trim();
      if (s && out.indexOf(s) < 0) out.push(s);
    });
    return out;
  }

  /** 向量输入 = 正文 + 标签；改正文或标签都会改变 hash，从而触发重算 */
  function rowEmbedText(row) {
    var content = String((row && row.content) || '').trim();
    var tags = normalizeTags(row && row.tags);
    return tags.length ? content + '\n标签：' + tags.join('、') : content;
  }

  function f32ToB64(f32) {
    var bytes = new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength);
    var CHUNK = 0x8000;
    var parts = [];
    for (var i = 0; i < bytes.length; i += CHUNK) {
      parts.push(String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK)));
    }
    return btoa(parts.join(''));
  }

  function b64ToF32(b64) {
    var bin = atob(String(b64 || '').replace(/\s+/g, ''));
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    var copy = new Uint8Array(bytes.length);
    copy.set(bytes);
    return new Float32Array(copy.buffer, 0, Math.floor(copy.byteLength / 4));
  }

  function store() {
    return global.miyaChatStore || null;
  }

  function chatSettings(chatId) {
    var st = store();
    if (!st || !chatId) return {};
    try {
      return st.getChatSettings(chatId) || {};
    } catch (e) {
      return {};
    }
  }

  function collectRows(chatId) {
    var s = chatSettings(chatId);
    var sums = (Array.isArray(s.summaryList) ? s.summaryList : []).filter(function (r) {
      return r && r.id && String(r.content || '').trim();
    });
    var cmems = (Array.isArray(s.charMemoryList) ? s.charMemoryList : []).filter(function (r) {
      return r && r.id && String(r.content || '').trim();
    });
    return { sums: sums, cmems: cmems };
  }

  async function readIndex(chatId) {
    var key = PREFIX + chatId;
    var raw = null;
    if (typeof global.miyaReadLsJsonKey === 'function') {
      try {
        raw = await global.miyaReadLsJsonKey(key, null);
      } catch (e) {
        raw = null;
      }
    }
    if (!raw) {
      try {
        raw = JSON.parse(localStorage.getItem(key) || 'null');
      } catch (e2) {
        raw = null;
      }
    }
    if (!raw || typeof raw !== 'object') {
      return { v: 1, model: '', dim: 0, updatedAt: 0, rows: {} };
    }
    if (!raw.rows || typeof raw.rows !== 'object') raw.rows = {};
    return raw;
  }

  async function writeIndex(chatId, idx) {
    idx.v = 1;
    idx.updatedAt = Date.now();
    var key = PREFIX + chatId;
    if (typeof global.miyaWriteLsJsonKey === 'function') {
      try {
        await global.miyaWriteLsJsonKey(key, idx);
        return;
      } catch (e) {}
    }
    try {
      localStorage.setItem(key, JSON.stringify(idx));
    } catch (e2) {}
  }

  async function embedTexts(texts) {
    var ec = resolveEmbedding();
    if (!ec.baseUrl || !ec.apiKey || !ec.model) {
      throw new Error('未配置向量 API（网关/密钥/模型）');
    }
    var base = normalizeBase(ec.baseUrl);
    var input = (texts || []).map(function (t) {
      return String(t || '').slice(0, MAX_TEXT_CHARS);
    });
    if (!input.length) return [];

    var ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    var timer = 0;
    var init = {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + ec.apiKey
      },
      body: JSON.stringify({ model: ec.model, input: input })
    };
    if (ctrl) {
      init.signal = ctrl.signal;
      timer = setTimeout(function () {
        try {
          ctrl.abort();
        } catch (e) {}
      }, EMBED_TIMEOUT_MS);
    }
    var res;
    try {
      res = await fetch(base + '/embeddings', init);
    } catch (e) {
      if (timer) clearTimeout(timer);
      throw new Error(e && e.name === 'AbortError' ? '向量请求超时' : '向量请求失败（网络/CORS）');
    }
    if (timer) clearTimeout(timer);
    if (!res.ok) {
      var detail = '';
      try {
        detail = await res.text();
      } catch (e2) {}
      throw new Error('向量 HTTP ' + res.status + (detail ? '：' + detail.slice(0, 160) : ''));
    }
    var data = await res.json();
    var arr = data && data.data;
    if (!Array.isArray(arr) || !arr.length) throw new Error('向量返回为空');
    var out = new Array(input.length);
    arr.forEach(function (item, i) {
      var idx = item && Number.isFinite(item.index) ? item.index : i;
      var vec = item && (item.embedding || item.vector);
      if (Array.isArray(vec) && idx >= 0 && idx < out.length) out[idx] = vec;
    });
    for (var k = 0; k < out.length; k++) {
      if (!out[k] || !out[k].length) throw new Error('向量返回数量不匹配');
    }
    return out;
  }

  function applyVector(idx, row, hash, vec) {
    var f32 = vec instanceof Float32Array ? vec : new Float32Array(vec);
    if (!idx.dim) idx.dim = f32.length;
    else if (idx.dim !== f32.length) {
      throw new Error('向量维度不一致：索引 ' + idx.dim + '，返回 ' + f32.length + '（换过模型？请清空重建）');
    }
    idx.rows[row.id] = { kind: row.kind, hash: hash, v: f32ToB64(f32) };
  }

  async function indexRows(chatId, kind, rows) {
    var list = (rows || []).filter(function (r) {
      return r && r.id && String(r.content || '').trim();
    });
    if (!list.length || !isConfigured()) return false;
    var ec = resolveEmbedding();
    try {
      var idx = await readIndex(chatId);
      if (idx.model && idx.model !== ec.model) {
        idx.rows = {};
        idx.dim = 0;
      }
      idx.model = ec.model;
      var vecs = await embedTexts(list.map(rowEmbedText));
      list.forEach(function (row, i) {
        applyVector(idx, { id: row.id, kind: kind }, hashText(rowEmbedText(row)), vecs[i]);
      });
      await writeIndex(chatId, idx);
      return true;
    } catch (e) {
      return false;
    }
  }

  async function status(chatId) {
    var idx = await readIndex(chatId);
    var rows = collectRows(chatId);
    var settings = chatSettings(chatId);
    var ec = resolveEmbedding();
    var configured = !!(ec.baseUrl && ec.apiKey && ec.model);
    var model = String(idx.model || '');
    var modelChanged = !!(model && ec.model && model !== ec.model);

    var total = rows.sums.length + rows.cmems.length;
    var indexed = 0;
    function count(list, kind) {
      list.forEach(function (row) {
        var e = idx.rows[row.id];
        if (!e) return;
        if (e.kind !== kind) return;
        if (modelChanged) return;
        if (e.hash !== hashText(rowEmbedText(row))) return;
        indexed += 1;
      });
    }
    count(rows.sums, 'sum');
    count(rows.cmems, 'cmem');

    return {
      configured: configured,
      model: ec.model,
      indexModel: model,
      modelChanged: modelChanged,
      dim: idx.dim || 0,
      total: total,
      indexed: indexed,
      pending: Math.max(0, total - indexed),
      recallEnabled: !!(settings && settings.vectorMemoryEnabled),
      recallTopK: Math.min(20, Math.max(1, parseInt(settings && settings.vectorTopK, 10) || DEFAULT_TOPK)),
      updatedAt: idx.updatedAt || 0
    };
  }

  /** 每条记忆的向量状态：ok / stale / none */
  async function rowStatuses(chatId) {
    var idx = await readIndex(chatId);
    var rows = collectRows(chatId);
    var ec = resolveEmbedding();
    var modelChanged = !!(idx.model && ec.model && idx.model !== ec.model);
    var out = {};
    function mark(list, kind) {
      list.forEach(function (row) {
        var e = idx.rows[row.id];
        if (!e || e.kind !== kind) {
          out[row.id] = 'none';
          return;
        }
        if (modelChanged) {
          out[row.id] = 'stale';
          return;
        }
        out[row.id] = e.hash === hashText(rowEmbedText(row)) ? 'ok' : 'stale';
      });
    }
    mark(rows.sums, 'sum');
    mark(rows.cmems, 'cmem');
    return out;
  }

  function clampNum(v, lo, hi, fallback) {
    var n = Number(v);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(hi, Math.max(lo, n));
  }

  function cosine(a, b) {
    var dot = 0;
    var na = 0;
    var nb = 0;
    var n = Math.min(a.length, b.length);
    for (var i = 0; i < n; i++) {
      var x = a[i];
      var y = b[i];
      dot += x * y;
      na += x * x;
      nb += y * y;
    }
    if (!na || !nb) return 0;
    return dot / (Math.sqrt(na) * Math.sqrt(nb));
  }

  function trimBody(value, max) {
    var s = String(value || '').trim();
    if (!s) return '';
    return s.length > max ? s.slice(0, max) + '…' : s;
  }

  function buildQueryText(chatId, opts) {
    if (opts && opts.queryText) return String(opts.queryText).trim().slice(0, 1200);
    var st = store();
    if (!st || typeof st.getMessages !== 'function') return '';
    var msgs = [];
    try {
      msgs = st.getMessages(chatId) || [];
    } catch (e) {
      return '';
    }
    var picked = [];
    for (var i = msgs.length - 1; i >= 0 && picked.length < 4; i--) {
      var m = msgs[i];
      if (!m || m.deleted) continue;
      if (m.role !== 'user' && m.role !== 'assistant') continue;
      var body = String(m.content || '').trim();
      if (!body) continue;
      picked.push((m.role === 'user' ? '用户：' : '角色：') + body);
    }
    picked.reverse();
    return picked.join('\n').slice(-1200);
  }

  function formatRecallBlock(settings, rows, picked) {
    var latestShot = null;
    rows.sums.forEach(function (row) {
      if (!latestShot || (Number(row.startIndex) || 0) >= (Number(latestShot.startIndex) || 0)) {
        latestShot = row;
      }
    });
    var megaList = Array.isArray(settings.megaSummaryList) ? settings.megaSummaryList : [];
    var latestMega = null;
    megaList.forEach(function (row) {
      if (row && String(row.content || '').trim()) latestMega = row;
    });

    var seen = Object.create(null);
    var selected = [];
    function add(kind, row, maxLen, priority, score) {
      if (!row || !row.id || seen[row.id]) return;
      var body = trimBody(row.content, maxLen);
      if (!body) return;
      seen[row.id] = 1;
      var label = kind === 'cmem' ? '角色记忆' : kind === 'mega' ? '合卷' : '分镜';
      selected.push({
        order: Number(row.startIndex) || 0,
        priority: priority,
        score: score || 0,
        text:
          '【' +
          label +
          ' · 消息' +
          String(row.startIndex || '?') +
          '-' +
          String(row.endIndex || '?') +
          '】\n' +
          body
      });
    }

    /* 先保最近一条分镜，再按相关度补召回，最后才是合卷背景 */
    add('sum', latestShot, 500, 0, 0);
    (picked || []).forEach(function (item) {
      add(item.kind, item.row, 500, 1, item.score);
    });
    add('mega', latestMega, 700, 2, 0);

    if (!selected.length) return '';
    selected.sort(function (a, b) {
      return a.priority - b.priority || b.score - a.score;
    });

    var header =
      '【长期记忆·按需召回】\n以下是根据当前对话从长期记忆中挑选的相关片段（按时间顺序）；与下方「上下文对话」衔接，勿与近期原文重复叙述。\n\n';
    var chosen = [];
    var total = header.length;
    selected.forEach(function (item) {
      if (total + item.text.length > RECALL_MAX_CHARS && chosen.length) return;
      chosen.push(item);
      total += item.text.length + 2;
    });
    if (!chosen.length) return '';
    chosen.sort(function (a, b) {
      return a.order - b.order;
    });
    return header + chosen.map(function (item) { return item.text; }).join('\n\n');
  }

  /**
   * 按当前对话召回相关记忆块。
   * 返回 { ok:true, block, hits } 表示可以替换全量注入；
   * ok:false 时调用方应回退到原来的全量注入。
   */
  async function retrieve(chatId, opts) {
    opts = opts && typeof opts === 'object' ? opts : {};
    var settings = chatSettings(chatId);
    if (!settings.vectorMemoryEnabled) {
      markRecall(chatId, { ok: false, reason: 'disabled' });
      return { ok: false, reason: 'disabled' };
    }
    if (!isConfigured()) {
      markRecall(chatId, { ok: false, reason: 'not_configured' });
      return { ok: false, reason: 'not_configured' };
    }

    var ec = resolveEmbedding();
    var idx = await readIndex(chatId);
    if (!idx.dim || !idx.rows || !Object.keys(idx.rows).length) {
      markRecall(chatId, { ok: false, reason: 'empty_index' });
      return { ok: false, reason: 'empty_index' };
    }
    if (idx.model && ec.model && idx.model !== ec.model) {
      markRecall(chatId, { ok: false, reason: 'model_changed' });
      return { ok: false, reason: 'model_changed' };
    }

    var queryText = buildQueryText(chatId, opts);
    if (!queryText) {
      markRecall(chatId, { ok: false, reason: 'no_query' });
      return { ok: false, reason: 'no_query' };
    }

    var qKey = chatId + '|' + ec.model + '|' + hashText(queryText);
    var now = Date.now();
    var cached = queryCache[qKey];
    var qVec = cached && now - cached.at < 60000 ? cached.v : null;
    if (!qVec) {
      var timer = 0;
      try {
        var vecs = await Promise.race([
          embedTexts([queryText]),
          new Promise(function (resolve, reject) {
            timer = setTimeout(function () {
              reject(new Error('recall_timeout'));
            }, RECALL_TIMEOUT_MS);
          })
        ]);
        qVec = new Float32Array(vecs[0]);
        if (Object.keys(queryCache).length > 40) queryCache = Object.create(null);
        queryCache[qKey] = { v: qVec, at: now };
      } catch (e) {
        markRecall(chatId, { ok: false, reason: 'embed_failed' });
        return { ok: false, reason: 'embed_failed' };
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    if (qVec.length !== idx.dim) {
      markRecall(chatId, { ok: false, reason: 'dim_mismatch' });
      return { ok: false, reason: 'dim_mismatch' };
    }

    var topK = Math.min(20, Math.max(1, parseInt(settings.vectorTopK, 10) || DEFAULT_TOPK));
    var minScore = clampNum(settings.vectorMinScore, 0, 1, DEFAULT_MIN_SCORE);
    var rows = collectRows(chatId);
    var candidates = [];

    function scoreList(list, kind) {
      list.forEach(function (row) {
        var e = idx.rows[row.id];
        if (!e || e.kind !== kind) return;
        if (e.hash !== hashText(rowEmbedText(row))) return;
        var vec;
        try {
          vec = b64ToF32(e.v);
        } catch (err) {
          return;
        }
        if (vec.length !== qVec.length) return;
        var score = cosine(qVec, vec);
        if (score < minScore) return;
        candidates.push({ kind: kind, row: row, score: score });
      });
    }
    scoreList(rows.sums, 'sum');
    if (settings.memoryInterop !== false) scoreList(rows.cmems, 'cmem');

    candidates.sort(function (a, b) {
      return b.score - a.score;
    });
    var picked = candidates.slice(0, topK);
    var block = formatRecallBlock(settings, rows, picked);
    markRecall(chatId, { ok: true, hits: picked.length, chars: block.length });
    return { ok: true, block: block, hits: picked.length, total: candidates.length };
  }

  function stop(chatId) {
    if (!chatId) return false;
    stopFlags[chatId] = true;
    return true;
  }

  async function backfill(chatId, opts) {
    opts = opts && typeof opts === 'object' ? opts : {};
    var batchSize = Math.min(MAX_BATCH, Math.max(1, parseInt(opts.batchSize, 10) || DEFAULT_BATCH));
    /* 单次点击最多补多少条；到上限会在当前批次写完后再停 */
    var maxRows = Math.max(0, parseInt(opts.maxRows, 10) || 0);
    var onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : function () {};
    var ec = resolveEmbedding();
    if (!ec.baseUrl || !ec.apiKey || !ec.model) {
      throw new Error('未配置向量 API（网关/密钥/模型）');
    }

    var idx = await readIndex(chatId);
    if (idx.model && idx.model !== ec.model) {
      /* 换模型：旧向量维度/语义都不可用，直接清空 */
      idx.rows = {};
      idx.dim = 0;
    }
    idx.model = ec.model;

    var rows = collectRows(chatId);
    var valid = Object.create(null);
    var queue = [];
    function push(list, kind) {
      list.forEach(function (row) {
        var h = hashText(rowEmbedText(row));
        valid[row.id] = 1;
        var e = idx.rows[row.id];
        if (e && e.kind === kind && e.hash === h) return;
        queue.push({ kind: kind, row: row, hash: h });
      });
    }
    push(rows.sums, 'sum');
    push(rows.cmems, 'cmem');

    /* 清掉已被删除/不再是记忆的行 */
    Object.keys(idx.rows).forEach(function (id) {
      if (!valid[id]) delete idx.rows[id];
    });

    var total = queue.length;
    var done = 0;
    var failed = 0;
    var stopped = false;
    var capped = false;
    stopFlags[chatId] = false;

    onProgress({ phase: 'start', total: total, done: 0, failed: 0, stopped: false });

    while (queue.length) {
      if (stopFlags[chatId]) {
        stopped = true;
        break;
      }
      if (maxRows && done >= maxRows) {
        capped = true;
        break;
      }
      var batch = queue.splice(0, batchSize);
      var vecs = null;
      try {
        vecs = await embedTexts(
          batch.map(function (item) {
            return rowEmbedText(item.row);
          })
        );
      } catch (e) {
        var msg = String((e && e.message) || e);
        /* 鉴权/模型错误：逐条重试没有意义，直接抛出 */
        if (/HTTP (401|403|404|422)/.test(msg)) {
          await writeIndex(chatId, idx);
          throw e;
        }
        for (var i = 0; i < batch.length; i++) {
          if (stopFlags[chatId]) {
            stopped = true;
            break;
          }
          try {
            var one = await embedTexts([rowEmbedText(batch[i].row)]);
            applyVector(idx, { id: batch[i].row.id, kind: batch[i].kind }, batch[i].hash, one[0]);
            done += 1;
          } catch (e2) {
            failed += 1;
          }
          onProgress({
            phase: 'progress',
            total: total,
            done: done,
            failed: failed,
            stopped: false
          });
        }
        await writeIndex(chatId, idx);
        if (stopped) break;
        continue;
      }

      for (var j = 0; j < batch.length; j++) {
        applyVector(idx, { id: batch[j].row.id, kind: batch[j].kind }, batch[j].hash, vecs[j]);
      }
      done += batch.length;
      await writeIndex(chatId, idx);
      onProgress({
        phase: 'progress',
        total: total,
        done: done,
        failed: failed,
        stopped: false
      });
    }

    await writeIndex(chatId, idx);
    onProgress({
      phase: 'done',
      total: total,
      done: done,
      failed: failed,
      stopped: stopped,
      capped: capped
    });
    return { total: total, done: done, failed: failed, stopped: stopped, capped: capped };
  }

  async function resetIndex(chatId) {
    var idx = { v: 1, model: '', dim: 0, updatedAt: 0, rows: {} };
    await writeIndex(chatId, idx);
    return true;
  }

  global.miyaChatVectorMemory = {
    DEFAULT_BATCH: DEFAULT_BATCH,
    MAX_BATCH: MAX_BATCH,
    resolveEmbedding: resolveEmbedding,
    isConfigured: isConfigured,
    normalizeBase: normalizeBase,
    hashText: hashText,
    status: status,
    retrieve: retrieve,
    getLastRecall: function (chatId) {
      return lastRecall[String(chatId)] || null;
    },
    cosine: cosine,
    rowStatuses: rowStatuses,
    rowEmbedText: rowEmbedText,
    normalizeTags: normalizeTags,
    backfill: backfill,
    indexRows: indexRows,
    stop: stop,
    resetIndex: resetIndex
  };
})(window);

