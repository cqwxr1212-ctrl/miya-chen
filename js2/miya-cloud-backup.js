/**
 * miya-cloud-backup.js — 云端备份（GitHub 私有仓库 · 纯前端）
 *
 * 两种模式：
 *   1. 轻量（text）：只备份文字数据 —— localStorage（排除密钥）+ IndexedDB KV
 *      （对话、总结、角色记忆、世界书、设置）。单个 latest.json，每次一个提交。
 *   2. 完整（full）：文字 + 手机装饰（主题壁纸/图标/深入角色手机），可选聊天图片、
 *      本地音乐与提示音。使用 Git Data API + 内容寻址对象：
 *        <dir>/manifest.json            清单（含文字快照、索引、对象表）
 *        <dir>/objects/<sha256>         媒体对象（按内容去重，只上传新增/变化的）
 *      没有变化时不产生任何提交。
 *
 * 依赖（按需调用，加载顺序无关）：
 *   global.miyaKvIdbExportAllEntries / miyaKvIdbReplaceAllEntries   js2/miya-storage.js
 *   global.miyaKvExportNamedDbKv / miyaSerializeIdbBlobValueToMediaRef
 *   global.miyaImportNamedDbBlobsSequential                          js2/miya-storage.js
 *   global.miyaSettingsApp.restoreBackupPayload                      js2/miya-settings-app.js
 *   global.miyaDialog                                                js2/miya-dialog.js
 *
 * 用法：设置 → 数据管理 → 云端备份；或控制台 window.miyaCloudBackup.backupNow()
 */
(function (global) {
  'use strict';

  /* ================================================================== *
   * 常量与配置
   * ================================================================== */

  var CFG_KEY = 'miya-cloud-backup-config-v1';
  var API_ROOT = 'https://api.github.com';

  /** 文字快照上限（GitHub 单文件 100MB，留出 base64 膨胀与请求体积余量） */
  var MAX_TEXT_BYTES = 30 * 1024 * 1024;
  /** 完整备份总体积上限（GitHub 仓库 1GB 建议值 / 5GB 硬限制） */
  var MAX_FULL_BYTES = 1500 * 1024 * 1024;
  var WARN_FULL_BYTES = 800 * 1024 * 1024;
  /** 单个媒体文件上限（避免单文件顶到 GitHub 100MB 限制） */
  var MAX_OBJECT_BYTES = 60 * 1024 * 1024;
  /** 一次提交里最多新增的对象数（GitHub 5000 请求/小时） */
  var MAX_NEW_OBJECTS = 2500;

  /** 打包模式：单卷大小 / 整包上限 / 提醒阈值 */
  var PACK_PART_BYTES = 10 * 1024 * 1024;
  var MAX_PACK_BYTES = 120 * 1024 * 1024;
  var WARN_PACK_BYTES = 60 * 1024 * 1024;

  /** GitHub 请求并发度（上传/下载） */
  var IO_CONCURRENCY = 3;

  var FETCH_TIMEOUT_MS = 30000;
  var UPLOAD_TIMEOUT_MS = 180000;
  /** 原始文件下载：允许慢速，但连续这么久没有任何数据才判超时 */
  var DOWNLOAD_IDLE_MS = 120000;
  var AUTO_TICK_MS = 60 * 1000;
  var TEXT_ITER = 180000;
  var MEDIA_ITER = 120000;

  var STORE_SPECS = {
    theme: [
      { db: 'miya-theme-media', store: 'blobs', kind: 'blob', label: '主题素材' },
      { db: 'miya-deep-phone-v1', store: 'phones', kind: 'json', label: '深入角色手机' }
    ],
    chat: [{ db: 'miya-chat-media', store: 'blobs', kind: 'blob', label: '聊天图片' }],
    media: [
      { db: 'miya-music-local-audio-v1', store: 'blobs', kind: 'blob', label: '本地音乐' },
      { db: 'miya-msg-sound-v1', store: 'blobs', kind: 'blob', label: '提示音' }
    ]
  };

  var DEFAULTS = {
    repo: '',
    branch: 'main',
    path: 'miya-backup/latest.json',
    fullPath: 'miya-backup/full/manifest.json',
    packPath: 'miya-backup/pack/manifest.json',
    token: '',
    passphrase: '',
    autoMin: 0,
    mode: 'text',
    scopeTheme: true,
    scopeChat: false,
    scopeMedia: false,
    lastHash: '',
    lastBackupAt: 0,
    lastSize: 0,
    lastSha: '',
    lastFullHash: '',
    lastFullAt: 0,
    lastFullBytes: 0,
    lastFullObjects: 0,
    lastPackHash: '',
    lastPackAt: 0,
    lastPackBytes: 0,
    lastPackParts: 0
  };

  var state = {
    busy: false,
    bound: false,
    autoTimer: 0,
    probing: false,
    remoteNote: '',
    lastError: ''
  };

  var mediaKeyCache = { key: null, pass: '', iter: 0 };

  /* ================================================================== *
   * 基础工具
   * ================================================================== */

  function $(id) {
    return document.getElementById(id);
  }

  function toast(msg) {
    var app = global.miyaSettingsApp;
    if (app && typeof app.toast === 'function') {
      app.toast(msg);
      return;
    }
    if (global.miyaDialog && typeof global.miyaDialog.alert === 'function') {
      global.miyaDialog.alert({ message: String(msg || '') });
    }
  }

  function confirmDialog(opts) {
    opts = opts || {};
    if (global.miyaDialog && typeof global.miyaDialog.confirm === 'function') {
      return global.miyaDialog.confirm(opts);
    }
    return Promise.resolve(global.confirm ? !!global.confirm(opts.message || '') : false);
  }

  function promptDialog(opts) {
    opts = opts || {};
    if (global.miyaDialog && typeof global.miyaDialog.prompt === 'function') {
      return global.miyaDialog.prompt(opts).then(function (v) {
        return v == null ? '' : String(v);
      });
    }
    return Promise.resolve(global.prompt ? String(global.prompt(opts.message || '') || '') : '');
  }

  function fmtSize(bytes) {
    var n = Number(bytes) || 0;
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / (1024 * 1024)).toFixed(2) + ' MB';
  }

  function fmtTime(ts) {
    var n = Number(ts) || 0;
    if (!n) return '';
    try {
      return new Date(n).toLocaleString('zh-CN');
    } catch (e) {
      return '';
    }
  }

  function safeErr(e) {
    if (!e) return '未知错误';
    return String(e.message || e);
  }

  function tick(ms) {
    return new Promise(function (r) {
      setTimeout(r, ms == null ? 0 : ms);
    });
  }

  /** 并发受限的 map：结果保持顺序，附带进度回调 */
  async function mapLimit(items, limit, worker, onProgress) {
    var list = Array.isArray(items) ? items : [];
    var out = new Array(list.length);
    var next = 0;
    var done = 0;
    var lanes = Math.max(1, Math.min(limit || 1, list.length || 1));

    async function lane() {
      while (next < list.length) {
        var i = next++;
        out[i] = await worker(list[i], i);
        done += 1;
        if (onProgress) onProgress(done, list.length);
      }
    }

    var runners = [];
    for (var k = 0; k < lanes; k++) runners.push(lane());
    await Promise.all(runners);
    return out;
  }

  /** 失败重试（指数退避），用于慢/抖动的网络下载 */
  async function withRetry(fn, attempts) {
    var lastErr = null;
    var total = Math.max(1, attempts || 1);
    for (var i = 0; i < total; i++) {
      try {
        return await fn(i);
      } catch (e) {
        lastErr = e;
        if (i < total - 1) await tick(700 * (i + 1));
      }
    }
    throw lastErr || new Error('重试失败');
  }

  function normPath(p) {
    var s = String(p || '')
      .trim()
      .replace(/\\/g, '/')
      .replace(/^\/+/, '')
      .replace(/\/+$/, '')
      .replace(/\/{2,}/g, '/');
    if (!s || s.indexOf('..') >= 0) return '';
    return s;
  }

  function loadCfg() {
    var out = {};
    Object.keys(DEFAULTS).forEach(function (k) {
      out[k] = DEFAULTS[k];
    });
    try {
      var raw = localStorage.getItem(CFG_KEY);
      if (raw) {
        var obj = JSON.parse(raw);
        if (obj && typeof obj === 'object') {
          Object.keys(DEFAULTS).forEach(function (k) {
            if (obj[k] !== undefined && obj[k] !== null) out[k] = obj[k];
          });
        }
      }
    } catch (e) {}
    out.repo = String(out.repo || '').trim();
    out.branch = String(out.branch || 'main').trim() || 'main';
    out.path = normPath(out.path) || DEFAULTS.path;
    out.fullPath = normPath(out.fullPath) || DEFAULTS.fullPath;
    out.packPath = normPath(out.packPath) || DEFAULTS.packPath;
    out.token = String(out.token || '').trim();
    out.passphrase = String(out.passphrase || '');
    out.autoMin = Math.max(0, parseInt(out.autoMin, 10) || 0);
    out.mode = out.mode === 'full' || out.mode === 'pack' ? out.mode : 'text';
    out.scopeTheme = out.scopeTheme !== false;
    out.scopeChat = out.scopeChat === true;
    out.scopeMedia = out.scopeMedia === true;
    out.lastBackupAt = Number(out.lastBackupAt) || 0;
    out.lastSize = Number(out.lastSize) || 0;
    out.lastHash = String(out.lastHash || '');
    out.lastSha = String(out.lastSha || '');
    out.lastFullAt = Number(out.lastFullAt) || 0;
    out.lastFullBytes = Number(out.lastFullBytes) || 0;
    out.lastFullObjects = Number(out.lastFullObjects) || 0;
    out.lastFullHash = String(out.lastFullHash || '');
    out.lastPackAt = Number(out.lastPackAt) || 0;
    out.lastPackBytes = Number(out.lastPackBytes) || 0;
    out.lastPackParts = Number(out.lastPackParts) || 0;
    out.lastPackHash = String(out.lastPackHash || '');
    return out;
  }

  function saveCfg(patch) {
    var next = loadCfg();
    if (patch && typeof patch === 'object') {
      Object.keys(patch).forEach(function (k) {
        next[k] = patch[k];
      });
    }
    try {
      localStorage.setItem(CFG_KEY, JSON.stringify(next));
    } catch (e) {}
    return next;
  }

  function isConfigured(cfg) {
    var c = cfg || loadCfg();
    return !!(/^[^\/\s]+\/[^\/\s]+$/.test(c.repo) && c.token);
  }

  function repoApiPath(cfg) {
    return (
      '/' +
      cfg.repo
        .split('/')
        .map(function (s) {
          return encodeURIComponent(s);
        })
        .join('/')
    );
  }

  function encodePath(p) {
    return String(p || '')
      .split('/')
      .filter(Boolean)
      .map(encodeURIComponent)
      .join('/');
  }

  function dirOf(pathStr) {
    var parts = String(pathStr || '').split('/').filter(Boolean);
    parts.pop();
    return parts.join('/');
  }

  function objectPath(cfg, sha) {
    var dir = dirOf(cfg.fullPath);
    return (dir ? dir + '/' : '') + 'objects/' + sha;
  }

  function objectsDir(cfg) {
    var dir = dirOf(cfg.fullPath);
    return (dir ? dir + '/' : '') + 'objects';
  }

  /* ================================================================== *
   * 编解码 / 哈希
   * ================================================================== */

  function textToBytes(text) {
    return new TextEncoder().encode(String(text == null ? '' : text));
  }

  function bytesToText(bytes) {
    return new TextDecoder('utf-8').decode(bytes || new Uint8Array(0));
  }

  function bytesToBase64(bytes) {
    var CHUNK = 0x8000;
    var parts = [];
    for (var i = 0; i < bytes.length; i += CHUNK) {
      parts.push(String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK)));
    }
    return btoa(parts.join(''));
  }

  function base64ToBytes(b64) {
    var clean = String(b64 || '').replace(/\s+/g, '');
    var bin = atob(clean);
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function hexFromBuffer(buf) {
    var u8 = new Uint8Array(buf);
    var out = '';
    for (var i = 0; i < u8.length; i++) out += ('0' + u8[i].toString(16)).slice(-2);
    return out;
  }

  /** FNV-1a 32 位 + 长度：判断「内容有没有变」，同步、无依赖 */
  function fingerprint(text) {
    var s = String(text || '');
    var h = 2166136261;
    for (var i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(36) + '-' + s.length;
  }

  function subtleOk() {
    return !!(global.crypto && global.crypto.subtle && global.crypto.getRandomValues);
  }

  /** 内容哈希：优先 SHA-256；非安全上下文降级为 FNV（仍可去重，但强度低） */
  async function contentSha(bytes) {
    if (subtleOk()) {
      var digest = await global.crypto.subtle.digest('SHA-256', bytes);
      return hexFromBuffer(digest);
    }
    var h = 2166136261;
    for (var i = 0; i < bytes.length; i++) {
      h ^= bytes[i];
      h = Math.imul(h, 16777619);
    }
    return 'f' + (h >>> 0).toString(16) + '-' + bytes.length.toString(16);
  }

  /* ================================================================== *
   * 加密
   * ================================================================== */

  async function deriveAesKey(pass, salt, iter) {
    var base = await global.crypto.subtle.importKey(
      'raw',
      textToBytes(pass),
      'PBKDF2',
      false,
      ['deriveKey']
    );
    return global.crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt: salt, iterations: iter, hash: 'SHA-256' },
      base,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
  }

  async function encryptText(plain, pass) {
    if (!subtleOk()) throw new Error('当前环境不支持加密（需 HTTPS 或 localhost）');
    var salt = global.crypto.getRandomValues(new Uint8Array(16));
    var iv = global.crypto.getRandomValues(new Uint8Array(12));
    var key = await deriveAesKey(pass, salt, TEXT_ITER);
    var ct = await global.crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: iv },
      key,
      textToBytes(plain)
    );
    return {
      alg: 'AES-GCM',
      kdf: 'PBKDF2-SHA256',
      iter: TEXT_ITER,
      salt: bytesToBase64(salt),
      iv: bytesToBase64(iv),
      data: bytesToBase64(new Uint8Array(ct))
    };
  }

  async function decryptText(cipher, pass) {
    if (!subtleOk()) throw new Error('当前环境不支持解密（需 HTTPS 或 localhost）');
    if (!cipher || !cipher.salt || !cipher.iv || !cipher.data) throw new Error('加密数据不完整');
    var salt = base64ToBytes(cipher.salt);
    var iv = base64ToBytes(cipher.iv);
    var key = await deriveAesKey(pass, salt, parseInt(cipher.iter, 10) || TEXT_ITER);
    var pt = await global.crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: iv },
      key,
      base64ToBytes(cipher.data)
    );
    return bytesToText(new Uint8Array(pt));
  }

  /** 媒体加密：salt 由口令确定性派生、IV 由明文哈希派生，保证同样内容得到同样密文（可去重） */
  async function getMediaKey(pass, iter) {
    if (!subtleOk()) throw new Error('当前环境不支持媒体加密（需 HTTPS 或 localhost）');
    if (mediaKeyCache.key && mediaKeyCache.pass === pass && mediaKeyCache.iter === iter) {
      return mediaKeyCache.key;
    }
    var saltBytes = textToBytes('miya-cloud-media-v1|' + pass);
    var saltDigest = await global.crypto.subtle.digest('SHA-256', saltBytes);
    var salt = new Uint8Array(saltDigest).slice(0, 16);
    var key = await deriveAesKey(pass, salt, iter);
    mediaKeyCache = { key: key, pass: pass, iter: iter };
    return key;
  }

  function ivFromSha(sha) {
    var hex = String(sha || '').replace(/[^0-9a-f]/gi, '').slice(0, 24);
    while (hex.length < 24) hex += '0';
    var out = new Uint8Array(12);
    for (var i = 0; i < 12; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16) || 0;
    return out;
  }

  async function encryptMediaBytes(pass, bytes, sha) {
    var key = await getMediaKey(pass, MEDIA_ITER);
    var ct = await global.crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: ivFromSha(sha) },
      key,
      bytes
    );
    return new Uint8Array(ct);
  }

  async function decryptMediaBytes(pass, bytes, sha) {
    var key = await getMediaKey(pass, MEDIA_ITER);
    var pt = await global.crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: ivFromSha(sha) },
      key,
      bytes
    );
    return new Uint8Array(pt);
  }

  async function mediaTagOf(pass) {
    if (!pass) return '';
    if (!subtleOk()) return 'plain';
    var digest = await global.crypto.subtle.digest('SHA-256', textToBytes('miya-media-tag|' + pass));
    return hexFromBuffer(digest).slice(0, 16);
  }

  /* ================================================================== *
   * 文字快照
   * ================================================================== */

  function collectLocalStorage() {
    var out = {};
    try {
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i);
        if (!k) continue;
        if (k.indexOf('miya-cloud-backup-') === 0) continue;
        var raw = localStorage.getItem(k);
        if (global.miyaLsIsIdbPlaceholder && global.miyaLsIsIdbPlaceholder(raw)) continue;
        out[k] = raw;
      }
    } catch (e) {}
    return out;
  }

  async function buildPayload() {
    var kv = {};
    if (typeof global.miyaKvIdbExportAllEntries === 'function') {
      try {
        kv = await global.miyaKvIdbExportAllEntries();
      } catch (e) {
        kv = {};
      }
    }
    /* payload 里不要放时间戳，否则「无变化跳过」永远失效 */
    return {
      format: 'miya-cloud-backup',
      v: 1,
      app: 'miya-mini-phone',
      kind: 'text-only',
      localStorage: collectLocalStorage(),
      indexedDB_kv: kv && typeof kv === 'object' ? kv : {}
    };
  }

  async function buildTextEnvelope(cfg) {
    var payload = await buildPayload();
    var plain = JSON.stringify(payload);
    var bytes = textToBytes(plain).length;
    if (bytes > MAX_TEXT_BYTES) {
      throw new Error(
        '文字数据约 ' +
          fmtSize(bytes) +
          '，超过 ' +
          fmtSize(MAX_TEXT_BYTES) +
          ' 上限；请先在「导出数据」做本地备份，或精简聊天记录后再试'
      );
    }
    var env = {
      format: 'miya-cloud-backup',
      v: 1,
      app: 'miya-mini-phone',
      exportedAt: new Date().toISOString(),
      encrypted: false,
      payload: payload
    };
    if (cfg.passphrase) {
      env.encrypted = true;
      env.payload = null;
      env.cipher = await encryptText(plain, cfg.passphrase);
    }
    return {
      env: env,
      bytes: bytes,
      hash: fingerprint(plain + '|' + (cfg.passphrase || ''))
    };
  }

  async function decryptEnvelopeInteractive(env, cfg) {
    if (!env || !env.cipher) throw new Error('加密数据缺失');
    var pass = cfg.passphrase || '';
    if (!pass) {
      pass = await promptDialog({
        title: '输入备份口令',
        message: '该云端备份已加密，请输入当时设置的备份口令。',
        placeholder: '备份口令',
        confirmText: '解密'
      });
    }
    if (!pass) throw new Error('未输入口令');
    try {
      var parsed = JSON.parse(await decryptText(env.cipher, pass));
      /* 记住真正可用的口令：完整模式的媒体解密要用同一个 */
      cfg.passphrase = pass;
      return parsed;
    } catch (e) {
      var again = await promptDialog({
        title: '口令可能不正确',
        message: '解密失败，请重新输入备份口令。',
        placeholder: '备份口令',
        confirmText: '再试一次'
      });
      if (!again) throw new Error('已取消');
      var parsed2 = JSON.parse(await decryptText(env.cipher, again));
      cfg.passphrase = again;
      return parsed2;
    }
  }

  async function resolveTextPayload(env, cfg) {
    if (!env) throw new Error('缺少文字快照');
    if (env.encrypted) return decryptEnvelopeInteractive(env, cfg);
    if (env.payload) return env.payload;
    if (env.localStorage) return env;
    throw new Error('备份格式不正确');
  }

  /* ================================================================== *
   * GitHub REST
   * ================================================================== */

  async function friendlyHttpError(res) {
    var detail = '';
    try {
      var j = await res.json();
      if (j && j.message) detail = String(j.message);
    } catch (e) {}
    var hint = '';
    if (res.status === 401) hint = '令牌无效或已过期';
    else if (res.status === 403) hint = '权限不足或触发限流';
    else if (res.status === 404) hint = '仓库/分支/路径不存在，或令牌无权访问该私有仓库';
    else if (res.status === 409) hint = '仓库为空或与远端冲突，请稍后重试';
    else if (res.status === 413) hint = '文件过大';
    else if (res.status === 422) hint = '内容校验失败（文件可能过大）';
    return 'HTTP ' + res.status + (hint ? ' · ' + hint : '') + (detail ? '（' + detail + '）' : '');
  }

  async function request(cfg, path, opts) {
    opts = opts || {};
    var ctrl = null;
    var timer = 0;
    var init = {
      method: opts.method || 'GET',
      headers: Object.assign(
        {
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          Authorization: 'Bearer ' + cfg.token
        },
        opts.headers || {}
      )
    };
    if (opts.body != null) init.body = opts.body;
    if (typeof AbortController === 'function') {
      ctrl = new AbortController();
      init.signal = ctrl.signal;
      timer = setTimeout(function () {
        try {
          ctrl.abort();
        } catch (e) {}
      }, opts.timeout || FETCH_TIMEOUT_MS);
    }
    var res;
    try {
      res = await fetch(API_ROOT + path, init);
    } catch (e) {
      if (timer) clearTimeout(timer);
      if (e && e.name === 'AbortError') throw new Error('请求超时');
      throw new Error('网络错误（检查网络，或该浏览器拦截了跨域请求）');
    }
    if (timer) clearTimeout(timer);
    if (res.ok) return res;
    if (opts.allow404 && res.status === 404) return res;
    throw new Error(await friendlyHttpError(res));
  }

  async function ghJson(cfg, path, opts) {
    var res = await request(cfg, path, opts);
    return res.json();
  }

  async function getContentsMeta(cfg, filePath) {
    var res = await request(
      cfg,
      '/repos' +
        repoApiPath(cfg) +
        '/contents/' +
        encodePath(filePath) +
        '?ref=' +
        encodeURIComponent(cfg.branch),
      { allow404: true }
    );
    if (res.status === 404) return null;
    return res.json();
  }

  async function readMetaBytes(cfg, meta) {
    if (meta.content && meta.encoding === 'base64') {
      return base64ToBytes(meta.content);
    }
    if (meta.sha) {
      var blobJson = await ghJson(cfg, '/repos' + repoApiPath(cfg) + '/git/blobs/' + meta.sha);
      return base64ToBytes(blobJson.content || '');
    }
    if (meta.download_url) {
      var raw = await fetch(meta.download_url, {
        headers: cfg.token ? { Authorization: 'Bearer ' + cfg.token } : {}
      });
      if (!raw.ok) throw new Error('下载失败 HTTP ' + raw.status);
      return new Uint8Array(await raw.arrayBuffer());
    }
    return new Uint8Array(0);
  }

  async function downloadFileBytes(cfg, filePath) {
    var meta = await getContentsMeta(cfg, filePath);
    if (!meta) return null;
    return readMetaBytes(cfg, meta);
  }

  async function downloadFileText(cfg, filePath) {
    var meta = await getContentsMeta(cfg, filePath);
    if (!meta) return null;
    var text = bytesToText(await readMetaBytes(cfg, meta));
    if (!text) throw new Error('云端文件为空');
    return { meta: meta, text: text };
  }

  /**
   * 直接取原始二进制（Accept: raw），避免 base64 膨胀。
   * 流式读取 + 空闲超时（慢速网络不误杀）+ 进度回调。
   */
  async function downloadRawBytes(cfg, filePath, onProgress) {
    var url =
      API_ROOT +
      '/repos' +
      repoApiPath(cfg) +
      '/contents/' +
      encodePath(filePath) +
      '?ref=' +
      encodeURIComponent(cfg.branch);
    var ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    var idleTimer = 0;
    var aborted = false;

    function bumpIdle() {
      if (!ctrl) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(function () {
        aborted = true;
        try {
          ctrl.abort();
        } catch (e) {}
      }, DOWNLOAD_IDLE_MS);
    }
    function stopIdle() {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = 0;
      }
    }

    var init = {
      headers: {
        Authorization: 'Bearer ' + cfg.token,
        Accept: 'application/vnd.github.raw',
        'X-GitHub-Api-Version': '2022-11-28'
      }
    };
    if (ctrl) init.signal = ctrl.signal;

    bumpIdle();
    var res;
    try {
      res = await fetch(url, init);
    } catch (e) {
      stopIdle();
      throw new Error(
        aborted
          ? '下载超时（' + Math.round(DOWNLOAD_IDLE_MS / 1000) + ' 秒无数据）'
          : '下载失败：网络错误或连接被中断'
      );
    }
    if (!res.ok) {
      stopIdle();
      throw new Error('下载失败 HTTP ' + res.status);
    }

    var total = 0;
    try {
      total = Number(res.headers && res.headers.get ? res.headers.get('content-length') : 0) || 0;
    } catch (e) {}

    /* 不支持流式的环境：退回一次性读取 */
    if (!res.body || typeof res.body.getReader !== 'function') {
      var whole;
      try {
        whole = new Uint8Array(await res.arrayBuffer());
      } catch (e2) {
        stopIdle();
        throw new Error(aborted ? '下载超时' : '读取响应失败');
      }
      stopIdle();
      if (onProgress) onProgress(whole.length, total || whole.length);
      return whole;
    }

    var reader = res.body.getReader();
    var chunks = [];
    var received = 0;
    for (;;) {
      var step;
      try {
        step = await reader.read();
      } catch (e3) {
        stopIdle();
        throw new Error(
          aborted ? '下载超时（长时间无数据）' : '下载中断：' + (e3 && e3.message ? e3.message : '网络错误')
        );
      }
      if (step.done) break;
      if (step.value && step.value.length) {
        chunks.push(step.value);
        received += step.value.length;
        bumpIdle();
        if (onProgress) onProgress(received, total);
      }
    }
    stopIdle();

    var out = new Uint8Array(received);
    var off = 0;
    for (var i = 0; i < chunks.length; i++) {
      out.set(chunks[i], off);
      off += chunks[i].length;
    }
    return out;
  }

  async function putFileText(cfg, filePath, text, sha, message) {
    var body = {
      message: message || 'miya cloud backup · ' + new Date().toLocaleString('zh-CN'),
      content: bytesToBase64(textToBytes(text)),
      branch: cfg.branch
    };
    if (sha) body.sha = sha;
    var res = await request(cfg, '/repos' + repoApiPath(cfg) + '/contents/' + encodePath(filePath), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      timeout: UPLOAD_TIMEOUT_MS
    });
    return res.json();
  }

  /* ================================================================== *
   * Git Data API（完整模式）
   * ================================================================== */

  async function getCommitInfo(cfg, commitSha, branch) {
    var commit = await ghJson(cfg, '/repos' + repoApiPath(cfg) + '/git/commits/' + commitSha);
    var treeSha = commit && commit.tree && commit.tree.sha ? commit.tree.sha : '';
    var paths = new Set();
    var blobs = new Map();
    if (treeSha) {
      var tree = await ghJson(
        cfg,
        '/repos' + repoApiPath(cfg) + '/git/trees/' + treeSha + '?recursive=1'
      );
      (tree && tree.tree ? tree.tree : []).forEach(function (entry) {
        if (!entry || !entry.path) return;
        paths.add(entry.path);
        if (entry.type === 'blob' && entry.sha) blobs.set(entry.path, entry.sha);
      });
    }
    return {
      branch: branch,
      commitSha: commitSha,
      treeSha: treeSha,
      paths: paths,
      blobs: blobs,
      empty: false
    };
  }

  /** 解析分支头；分支不存在时尝试仓库默认分支；空仓库返回 empty */
  async function resolveHead(cfg) {
    var base = '/repos' + repoApiPath(cfg);
    var res = await request(cfg, base + '/git/ref/heads/' + encodeURIComponent(cfg.branch), {
      allow404: true
    });
    if (res.status !== 404) {
      var ref = await res.json();
      var sha = ref && ref.object && ref.object.sha ? ref.object.sha : '';
      if (sha) return getCommitInfo(cfg, sha, cfg.branch);
    }

    /* 可能默认分支叫 master：跟随仓库默认分支，避免造出孤立根提交 */
    var repoRes = await request(cfg, base, { allow404: true });
    var defaultBranch = '';
    if (repoRes.status === 200) {
      var repo = await repoRes.json();
      defaultBranch = repo && repo.default_branch ? String(repo.default_branch) : '';
    }
    if (defaultBranch && defaultBranch !== cfg.branch) {
      var res2 = await request(cfg, base + '/git/ref/heads/' + encodeURIComponent(defaultBranch), {
        allow404: true
      });
      if (res2.status === 200) {
        var ref2 = await res2.json();
        var sha2 = ref2 && ref2.object && ref2.object.sha ? ref2.object.sha : '';
        if (sha2) return getCommitInfo(cfg, sha2, defaultBranch);
      }
    }
    return { branch: cfg.branch, commitSha: '', treeSha: '', paths: new Set(), empty: true };
  }

  async function createBlob(cfg, bytes) {
    var json = await ghJson(cfg, '/repos' + repoApiPath(cfg) + '/git/blobs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: bytesToBase64(bytes), encoding: 'base64' }),
      timeout: UPLOAD_TIMEOUT_MS
    });
    if (!json || !json.sha) throw new Error('创建 blob 失败');
    return json.sha;
  }

  async function createTree(cfg, baseTree, entries) {
    var body = { tree: entries };
    if (baseTree) body.base_tree = baseTree;
    var json = await ghJson(cfg, '/repos' + repoApiPath(cfg) + '/git/trees', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      timeout: UPLOAD_TIMEOUT_MS
    });
    if (!json || !json.sha) throw new Error('创建 tree 失败');
    return json.sha;
  }

  async function createCommit(cfg, treeSha, parents, message) {
    var body = { message: message, tree: treeSha };
    if (parents && parents.length) body.parents = parents;
    var json = await ghJson(cfg, '/repos' + repoApiPath(cfg) + '/git/commits', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      timeout: UPLOAD_TIMEOUT_MS
    });
    if (!json || !json.sha) throw new Error('创建 commit 失败');
    return json.sha;
  }

  async function updateRef(cfg, branch, sha, force) {
    var base = '/repos' + repoApiPath(cfg);
    var res = await request(cfg, base + '/git/refs/heads/' + encodeURIComponent(branch), {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sha: sha, force: !!force }),
      timeout: UPLOAD_TIMEOUT_MS,
      allow404: true
    });
    if (res.status !== 404) return true;
    /* 分支还不存在：创建 */
    await ghJson(cfg, base + '/git/refs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ref: 'refs/heads/' + branch, sha: sha }),
      timeout: UPLOAD_TIMEOUT_MS
    });
    return true;
  }

  async function readFullManifest(cfg) {
    var got = await downloadFileText(cfg, cfg.fullPath);
    if (!got) return null;
    try {
      return JSON.parse(got.text);
    } catch (e) {
      throw new Error('远端 manifest 解析失败（可能上传中断）');
    }
  }

  /* ================================================================== *
   * 目录清理 / 提交
   * ================================================================== */

  function isUnder(path, dir) {
    return !!(dir && path && path.indexOf(dir + '/') === 0);
  }

  function isBackupPath(cfg, path) {
    if (!path) return false;
    if (path === cfg.path) return true;
    if (isUnder(path, dirOf(cfg.fullPath))) return true;
    if (isUnder(path, dirOf(cfg.packPath))) return true;
    return false;
  }

  /** 删除 dir 下不在 keep 里的文件（keep 为 path 集合） */
  function pruneEntries(head, dir, keep) {
    var out = [];
    if (!dir || !head || !head.blobs) return out;
    head.blobs.forEach(function (sha, path) {
      if (!isUnder(path, dir)) return;
      if (keep[path]) return;
      out.push({ path: path, mode: '100644', type: 'blob', sha: null });
    });
    return out;
  }

  async function commitEntries(cfg, head, entries, message) {
    var treeSha = await createTree(cfg, head.treeSha || '', entries);
    var commitSha = await createCommit(
      cfg,
      treeSha,
      head.commitSha ? [head.commitSha] : [],
      message
    );
    await updateRef(cfg, head.branch, commitSha, false);
    return { treeSha: treeSha, commitSha: commitSha };
  }

  /**
   * 重置云端备份：删除三套备份目录下的所有文件。
   * opts.orphan=true 时用「无父提交 + 强制推送」重写分支，让旧对象变成不可达（GitHub 之后会回收），
   * 其他非备份文件的内容保留，但它们的历史提交也会一并消失。
   */
  async function resetRemote(cfg, opts) {
    opts = opts && typeof opts === 'object' ? opts : {};
    var head = await resolveHead(cfg);
    if (!head.commitSha) {
      toast('云端还没有任何备份提交');
      return false;
    }
    var effCfg = Object.assign({}, cfg, { branch: head.branch });
    var keep = [];
    var deletions = [];
    head.blobs.forEach(function (sha, path) {
      if (isBackupPath(effCfg, path)) {
        deletions.push({ path: path, mode: '100644', type: 'blob', sha: null });
      } else {
        keep.push({ path: path, mode: '100644', type: 'blob', sha: sha });
      }
    });
    if (!deletions.length && !opts.orphan) {
      toast('云端没有需要清理的备份文件');
      return false;
    }

    if (opts.orphan) {
      /* 全新根提交：树 = 非备份文件 + 空备份目录，历史被丢弃 */
      var treeSha = await createTree(effCfg, '', keep);
      var rootCommit = await createCommit(
        effCfg,
        treeSha,
        [],
        'miya cloud backup · reset (history dropped) · ' + new Date().toLocaleString('zh-CN')
      );
      await updateRef(effCfg, head.branch, rootCommit, true);
    } else {
      await commitEntries(
        effCfg,
        head,
        deletions,
        'miya cloud backup · clean ' +
          deletions.length +
          ' files · ' +
          new Date().toLocaleString('zh-CN')
      );
    }

    saveCfg({
      lastHash: '',
      lastSha: '',
      lastFullHash: '',
      lastFullAt: 0,
      lastPackHash: '',
      lastPackAt: 0,
      lastBackupAt: 0
    });
    state.remoteNote = '';
    refreshStatus();
    return true;
  }

  /* ================================================================== *
   * 收集媒体（完整模式）
   * ================================================================== */

  function solveSpecs(cfg) {
    var list = [];
    if (cfg.scopeTheme !== false) list = list.concat(STORE_SPECS.theme);
    if (cfg.scopeChat === true) list = list.concat(STORE_SPECS.chat);
    if (cfg.scopeMedia === true) list = list.concat(STORE_SPECS.media);
    return list;
  }

  async function collectFull(cfg, remoteManifest, remotePaths, mediaTag, onProgress) {
    if (
      typeof global.miyaKvExportNamedDbKv !== 'function' ||
      typeof global.miyaSerializeIdbBlobValueToMediaRef !== 'function'
    ) {
      throw new Error('存储模块未加载，请刷新页面后重试');
    }

    var specs = solveSpecs(cfg);
    var stores = {};
    var objects = {};
    var pending = [];
    var skipped = [];
    var totalBytes = 0;
    var canReuseCrypto =
      (remoteManifest && String(remoteManifest.mediaTag || '')) === String(mediaTag || '');

    for (var s = 0; s < specs.length; s++) {
      var spec = specs[s];
      var raw = {};
      try {
        raw = await global.miyaKvExportNamedDbKv(spec.db, spec.store);
      } catch (e) {
        raw = {};
      }
      var keys = Object.keys(raw || {});
      var remoteStore =
        remoteManifest && remoteManifest.stores ? remoteManifest.stores[spec.db] : null;

      if (spec.kind === 'json') {
        stores[spec.db] = {
          store: spec.store,
          kind: 'json',
          label: spec.label,
          data: raw
        };
        onProgress('已读取' + spec.label + '（' + keys.length + ' 条）');
        continue;
      }

      var index = {};
      for (var i = 0; i < keys.length; i++) {
        var key = keys[i];
        var captured = null;
        var entry;
        try {
          entry = await global.miyaSerializeIdbBlobValueToMediaRef(
            raw[key],
            'pending/' + encodeURIComponent(key),
            function (p, blob) {
              captured = blob;
            }
          );
        } catch (e) {
          skipped.push({ store: spec.label, key: key, reason: '读取失败' });
          continue;
        }

        if (!captured) {
          /* 非二进制记录（极少见）：原样内联，恢复时按普通对象写回 */
          index[key] = entry;
          continue;
        }

        var size = Number(entry && entry.size) || captured.size || 0;
        if (size > MAX_OBJECT_BYTES) {
          skipped.push({ store: spec.label, key: key, reason: '超过 ' + fmtSize(MAX_OBJECT_BYTES) });
          continue;
        }

        var remoteRef = remoteStore && remoteStore.index ? remoteStore.index[key] : null;
        var reused =
          canReuseCrypto &&
          remoteRef &&
          remoteRef.sha &&
          Number(remoteRef.size) === size &&
          remotePaths.has(objectPath(cfg, remoteRef.sha));

        if (reused) {
          entry.sha = remoteRef.sha;
          entry.mediaPath = remoteRef.mediaPath || objectPath(cfg, remoteRef.sha);
          entry.gitSha = remoteRef.gitSha || '';
          entry.mime = entry.mime || remoteRef.mime || 'application/octet-stream';
          if (!objects[remoteRef.sha]) {
            objects[remoteRef.sha] = {
              sha: remoteRef.sha,
              size: size,
              mime: entry.mime,
              gitSha: entry.gitSha,
              exists: true
            };
          }
          totalBytes += size;
          index[key] = entry;
          continue;
        }

        var buf;
        try {
          buf = await captured.arrayBuffer();
        } catch (e) {
          skipped.push({ store: spec.label, key: key, reason: '无法读取字节' });
          continue;
        }
        var bytes = new Uint8Array(buf);
        var sha = await contentSha(bytes);
        entry.sha = sha;
        entry.mediaPath = objectPath(cfg, sha);
        entry.mime = entry.mime || captured.type || 'application/octet-stream';
        index[key] = entry;

        if (!objects[sha]) {
          objects[sha] = { sha: sha, size: size, mime: entry.mime };
          /* 加密状态变化时必须重传：路径相同但远端还是旧密文/旧明文 */
          if (!remotePaths.has(entry.mediaPath) || !canReuseCrypto) {
            pending.push({ sha: sha, blob: captured, mime: entry.mime });
          }
        }
        totalBytes += size;
        if (i % 20 === 0) {
          onProgress('正在计算' + spec.label + ' ' + (i + 1) + '/' + keys.length);
          await tick();
        }
      }
      stores[spec.db] = {
        store: spec.store,
        kind: 'blob',
        label: spec.label,
        index: index
      };
      onProgress('已整理' + spec.label + '（' + keys.length + ' 项）');
    }

    return {
      stores: stores,
      objects: objects,
      pending: pending,
      skipped: skipped,
      totalBytes: totalBytes
    };
  }

  /* ================================================================== *
   * 完整模式：备份
   * ================================================================== */

  async function backupFull(cfg, opts) {
    var silent = !!opts.silent;
    var mediaTag = await mediaTagOf(cfg.passphrase);
    if (cfg.passphrase && !subtleOk()) {
      throw new Error('当前环境不支持媒体加密（需 HTTPS 或 localhost），请清空口令');
    }

    setStatus('正在连接 GitHub…');
    var head = await resolveHead(cfg);
    var effCfg = Object.assign({}, cfg, { branch: head.branch });
    var remoteManifest = await readFullManifest(effCfg);

    setStatus('正在整理文字快照…');
    var text = await buildTextEnvelope(effCfg);

    setStatus('正在整理手机装饰…');
    var collected = await collectFull(effCfg, remoteManifest, head.paths, mediaTag, setStatus);

    var totalBytes = collected.totalBytes;
    if (totalBytes > MAX_FULL_BYTES) {
      throw new Error(
        '选中的媒体约 ' + fmtSize(totalBytes) + '，超过 ' + fmtSize(MAX_FULL_BYTES) + ' 上限；请取消勾选聊天图片/音乐后再试'
      );
    }
    if (!silent && totalBytes > WARN_FULL_BYTES) {
      var goOn = await confirmDialog({
        title: '体积较大',
        message:
          '本次完整备份约 ' + fmtSize(totalBytes) + '，接近或超过 GitHub 建议的仓库体积（1GB）。继续吗？',
        confirmText: '继续备份',
        cancelText: '取消'
      });
      if (!goOn) return false;
    }
    if (collected.pending.length > MAX_NEW_OBJECTS) {
      throw new Error(
        '本次要新增 ' + collected.pending.length + ' 个文件，超过单次上限 ' + MAX_NEW_OBJECTS + '；请分批勾选或先减少图片'
      );
    }

    var scope = {
      theme: cfg.scopeTheme !== false,
      chat: cfg.scopeChat === true,
      media: cfg.scopeMedia === true
    };
    var prevScope = remoteManifest && remoteManifest.scope ? remoteManifest.scope : null;
    var scopeChanged = JSON.stringify(prevScope || {}) !== JSON.stringify(scope);
    var textChanged =
      !remoteManifest || String(remoteManifest.textHash || '') !== String(text.hash);

    if (!collected.pending.length && !textChanged && !scopeChanged) {
      setStatus('没有变化，无需更新。');
      if (!silent) toast('没有变化，无需更新');
      saveCfg({ lastFullAt: Date.now(), lastFullHash: text.hash, lastFullObjects: Object.keys(collected.objects).length, lastFullBytes: totalBytes });
      refreshStatus();
      return 'nochange';
    }

    /* 先把所有对象的 git blob 准备好（只处理新增/变化的） */
    var manifest = {
      format: 'miya-cloud-backup-full',
      v: 1,
      app: 'miya-mini-phone',
      exportedAt: new Date().toISOString(),
      scope: scope,
      mediaEnc: cfg.passphrase
        ? { alg: 'AES-GCM', kdf: 'PBKDF2-SHA256', iter: MEDIA_ITER }
        : null,
      mediaTag: mediaTag,
      textHash: text.hash,
      textBytes: text.bytes,
      text: text.env,
      stores: collected.stores,
      objects: [],
      skipped: collected.skipped.map(function (x) {
        return { store: x.store, key: x.key, reason: x.reason };
      }),
      stats: { bytes: totalBytes, objects: Object.keys(collected.objects).length }
    };

    var entries = [];
    var uploaded = 0;
    var uploadResults = await mapLimit(
      collected.pending,
      IO_CONCURRENCY,
      async function (item) {
        var rawBytes = new Uint8Array(await item.blob.arrayBuffer());
        var payloadBytes = cfg.passphrase
          ? await encryptMediaBytes(cfg.passphrase, rawBytes, item.sha)
          : rawBytes;
        var gitSha = await createBlob(effCfg, payloadBytes);
        rawBytes = null;
        payloadBytes = null;
        uploaded += 1;
        setStatus(
          '正在上传 ' + uploaded + '/' + collected.pending.length + '（' + fmtSize(item.blob.size) + '）…'
        );
        return { sha: item.sha, gitSha: gitSha };
      }
    );
    uploadResults.forEach(function (r) {
      entries.push({
        path: objectPath(effCfg, r.sha),
        mode: '100644',
        type: 'blob',
        sha: r.gitSha
      });
      if (collected.objects[r.sha]) collected.objects[r.sha].gitSha = r.gitSha;
    });

    /* 对象表（含复用的对象） */
    manifest.objects = Object.keys(collected.objects).map(function (sha) {
      var o = collected.objects[sha];
      return {
        sha: sha,
        path: objectPath(effCfg, sha),
        gitSha: o.gitSha || '',
        size: o.size || 0,
        mime: o.mime || 'application/octet-stream'
      };
    });
    manifest.uploaded = uploaded;

    setStatus('正在写入清单…');
    var manifestBytes = textToBytes(JSON.stringify(manifest));
    var manifestGitSha = await createBlob(effCfg, manifestBytes);
    entries.push({
      path: effCfg.fullPath,
      mode: '100644',
      type: 'blob',
      sha: manifestGitSha
    });

    /* 自动清理：本目录下已不被清单引用的旧对象（只影响 HEAD） */
    var keepMap = {};
    keepMap[effCfg.fullPath] = true;
    manifest.objects.forEach(function (o) {
      keepMap[o.path] = true;
    });
    var stale = pruneEntries(head, objectsDir(effCfg), keepMap);
    if (stale.length) Array.prototype.push.apply(entries, stale);

    setStatus('正在提交…');
    var treeSha = await createTree(effCfg, head.treeSha || '', entries);
    var commitSha = await createCommit(
      effCfg,
      treeSha,
      head.commitSha ? [head.commitSha] : [],
      'miya full backup · ' + new Date().toLocaleString('zh-CN') + ' · ' + uploaded + ' new / ' + manifest.objects.length + ' objects'
    );
    await updateRef(effCfg, head.branch, commitSha);

    saveCfg({
      lastFullAt: Date.now(),
      lastFullBytes: totalBytes,
      lastFullObjects: manifest.objects.length,
      lastFullHash: text.hash
    });
    state.remoteNote =
      '云端清单：' + manifest.objects.length + ' 个文件 · ' + fmtSize(totalBytes);
    var skippedNote = collected.skipped.length
      ? '；' + collected.skipped.length + ' 个文件因过大被跳过'
      : '';
    setStatus(
      '完整备份完成 · 新增 ' +
        uploaded +
        ' 个文件 · 共 ' +
        manifest.objects.length +
        ' 个（' +
        fmtSize(totalBytes) +
        '）' +
        skippedNote
    );
    refreshStatus();
    scheduleAuto();
    if (!silent) {
      toast(uploaded ? '完整备份完成（新增 ' + uploaded + ' 个文件）' : '完整备份已更新清单');
      if (collected.skipped.length) {
        toast('有 ' + collected.skipped.length + ' 个文件超过单文件上限，未备份');
      }
    }
    return true;
  }

  /* ================================================================== *
   * 完整模式：恢复
   * ================================================================== */

  async function fetchMediaBlob(cfg, manifest, mediaPath) {
    var obj = null;
    (manifest.objects || []).forEach(function (o) {
      if (o && o.path === mediaPath) obj = o;
    });
    if (!obj) throw new Error('清单里找不到对象：' + mediaPath);
    var bytes = null;
    /* 优先走 raw 通道（无 base64 膨胀、可流式），失败再回退到 git blob */
    try {
      bytes = await withRetry(function () {
        return downloadRawBytes(cfg, mediaPath);
      }, 2);
    } catch (eRaw) {
      if (!obj.gitSha) throw eRaw;
      var j = await ghJson(
        cfg,
        '/repos' + repoApiPath(cfg) + '/git/blobs/' + obj.gitSha,
        { timeout: UPLOAD_TIMEOUT_MS }
      );
      bytes = base64ToBytes(j.content || '');
    }
    if (manifest.mediaEnc) {
      if (!cfg.passphrase) throw new Error('该备份的媒体已加密，请先填写口令');
      bytes = await decryptMediaBytes(cfg.passphrase, bytes, obj.sha);
    }
    return new Blob([bytes], { type: obj.mime || 'application/octet-stream' });
  }

  /**
   * 恢复后核对条目数：防止「清空后只写进去一部分」被当成成功。
   */
  async function verifyStoreCount(dbName, st) {
    if (typeof global.miyaCountIdbStoreEntries !== 'function') return;
    var expected =
      st && st.kind === 'json'
        ? Object.keys(st.data || {}).length
        : Object.keys(st.index || {}).length;
    if (!expected) return;
    var got = 0;
    try {
      got = await global.miyaCountIdbStoreEntries(dbName, st.store);
    } catch (e) {
      return;
    }
    if (Number(got) < expected) {
      throw new Error(
        (st.label || dbName) + ' 恢复后条目不足（' + got + ' / ' + expected + '）'
      );
    }
  }

  /**
   * 媒体预取器：按并发窗口提前下载，resolveMedia 被调用时通常已经下好。
   * 恢复时能把 N 次串行请求压成「几个并发窗口」。
   */
  function createMediaPrefetcher(cfg, manifest, mediaPaths, limit, onProgress) {
    var queue = [];
    var seen = Object.create(null);
    (mediaPaths || []).forEach(function (p) {
      if (!p || seen[p]) return;
      seen[p] = true;
      queue.push(p);
    });
    var total = queue.length;
    var cache = Object.create(null);
    var active = 0;
    var done = 0;

    function pump() {
      while (active < limit && queue.length) {
        var path = queue.shift();
        active += 1;
        var p = fetchMediaBlob(cfg, manifest, path).then(
          function (blob) {
            active -= 1;
            done += 1;
            if (onProgress) onProgress(done, total);
            pump();
            return blob;
          },
          function (err) {
            active -= 1;
            pump();
            throw err;
          }
        );
        /* 防止因为导入提前失败而留下未处理的 rejection */
        p.catch(function () {});
        cache[path] = p;
      }
    }

    pump();

    return function resolve(path) {
      var p = cache[path];
      if (!p) {
        p = fetchMediaBlob(cfg, manifest, path);
        p.catch(function () {});
        cache[path] = p;
      }
      return p.then(function (blob) {
        delete cache[path];
        return blob;
      });
    };
  }

  async function restoreFull(cfg) {
    setStatus('正在读取云端清单…');
    var head = await resolveHead(cfg);
    var effCfg = Object.assign({}, cfg, { branch: head.branch });
    var manifest = await readFullManifest(effCfg);
    if (!manifest || !manifest.text) {
      setStatus('云端还没有完整备份。');
      toast('云端还没有完整备份');
      return false;
    }
    if (manifest.mediaEnc && !cfg.passphrase) {
      var pass = await promptDialog({
        title: '输入备份口令',
        message: '该完整备份的媒体已加密，请输入备份口令。',
        placeholder: '备份口令',
        confirmText: '继续'
      });
      if (!pass) return false;
      cfg = Object.assign({}, cfg, { passphrase: pass });
    }

    var payload = await resolveTextPayload(manifest.text, cfg);
    if (!payload || !payload.localStorage || typeof payload.localStorage !== 'object') {
      throw new Error('文字快照格式不正确');
    }

    var restore = global.miyaSettingsApp && global.miyaSettingsApp.restoreBackupPayload;
    if (typeof restore !== 'function') throw new Error('设置模块未就绪，请刷新页面后重试');

    var snapshot = null;
    try {
      snapshot = localStorage.getItem(CFG_KEY);
    } catch (e) {}
    function restoreCfgSnapshot() {
      if (!snapshot) return;
      try {
        localStorage.setItem(CFG_KEY, snapshot);
      } catch (e2) {}
    }

    setStatus('正在恢复文字数据…');
    try {
      await restore(payload, function (pct, st) {
        var p = Math.max(0, Math.min(100, Math.round(Number(pct) || 0)));
        setStatus((st || '正在恢复文字') + ' ' + p + '%');
      });
    } finally {
      restoreCfgSnapshot();
    }

    try {
      var storeNames = Object.keys(manifest.stores || {});
      if (storeNames.length) toast('文字已恢复，正在恢复素材…');
      for (var i = 0; i < storeNames.length; i++) {
        var dbName = storeNames[i];
        var st = manifest.stores[dbName];
        if (!st) continue;
        if (typeof global.miyaImportNamedDbBlobsSequential !== 'function') {
          throw new Error('存储模块未加载，请刷新页面后重试');
        }
        setStatus('正在恢复' + (st.label || dbName) + '…');
        if (st.kind === 'json') {
          await global.miyaImportNamedDbBlobsSequential(
            dbName,
            st.store,
            st.data || {},
            null,
            function (done, total) {
              setStatus('正在恢复' + (st.label || dbName) + ' ' + done + '/' + total);
            }
          );
        } else {
          var mediaPaths = [];
          Object.keys(st.index || {}).forEach(function (k) {
            var entry = st.index[k];
            if (entry && entry.mediaPath) mediaPaths.push(entry.mediaPath);
          });
          var prefetch = createMediaPrefetcher(cfg, manifest, mediaPaths, 4, function (done, total) {
            setStatus('正在下载' + (st.label || dbName) + ' ' + done + '/' + total);
          });
          await global.miyaImportNamedDbBlobsSequential(
            dbName,
            st.store,
            st.index || {},
            prefetch,
            function (done, total) {
              setStatus('正在恢复' + (st.label || dbName) + ' ' + done + '/' + total);
            }
          );
        }
        await verifyStoreCount(dbName, st);
      }
    } catch (eMedia) {
      restoreCfgSnapshot();
      var msgMedia = safeErr(eMedia);
      state.lastError = msgMedia;
      setStatus('文字已恢复，素材失败：' + msgMedia);
      var reloadPartial = await confirmDialog({
        title: '文字已恢复，素材失败',
        message:
          '对话 / 设置 / 世界书等文字数据已恢复。\n手机装饰素材没有恢复成功：' +
          msgMedia +
          '\n\n可以刷新后重试「从云端恢复」；装饰类图片会缺失。',
        confirmText: '刷新页面',
        cancelText: '暂不刷新'
      });
      if (reloadPartial) global.location.reload();
      return false;
    }

    restoreCfgSnapshot();
    setStatus('恢复完成。');
    toast('云端完整备份已恢复');
    var reload = await confirmDialog({
      title: '恢复完成',
      message: '需要刷新页面才能让恢复的数据生效。现在刷新吗？',
      confirmText: '立即刷新',
      cancelText: '稍后手动刷新'
    });
    if (reload) global.location.reload();
    return true;
  }

  /* ================================================================== *
   * 打包模式（全量 ZIP，分卷上传）
   * ================================================================== */

  function pad2(n) {
    return (n < 10 ? '0' : '') + n;
  }

  function packDir(cfg) {
    return dirOf(cfg.packPath);
  }

  function packPartsDir(cfg) {
    var dir = packDir(cfg);
    return (dir ? dir + '/' : '') + 'parts';
  }

  function zipEntryPath(dbName, key) {
    var enc = global.miyaEncodeBackupMediaKey
      ? global.miyaEncodeBackupMediaKey(key)
      : encodeURIComponent(String(key)).replace(/%/g, '_');
    return 'media/' + dbName + '/' + enc + '.bin';
  }

  async function readJsonFile(cfg, filePath) {
    var got = await downloadFileText(cfg, filePath);
    if (!got) return null;
    try {
      return JSON.parse(got.text);
    } catch (e) {
      throw new Error('云端 JSON 解析失败：' + filePath);
    }
  }

  /**
   * 收集媒体元数据：算内容哈希，但先不打包（用于「无变化」快速判断）。
   * 返回 { stores, blobs(路径→Blob), totalBytes, skipped }
   */
  async function collectPackMedia(cfg, onStatus) {
    if (
      typeof global.miyaKvExportNamedDbKv !== 'function' ||
      typeof global.miyaSerializeIdbBlobValueToMediaRef !== 'function'
    ) {
      throw new Error('存储模块未加载，请刷新页面后重试');
    }
    var specs = solveSpecs(cfg);
    var stores = {};
    var blobs = new Map();
    var totalBytes = 0;
    var skipped = [];

    for (var s = 0; s < specs.length; s++) {
      var spec = specs[s];
      var raw = {};
      try {
        raw = await global.miyaKvExportNamedDbKv(spec.db, spec.store);
      } catch (e) {
        raw = {};
      }
      var keys = Object.keys(raw || {});

      if (spec.kind === 'json') {
        stores[spec.db] = { store: spec.store, kind: 'json', label: spec.label, data: raw };
        onStatus('已读取' + spec.label + '（' + keys.length + ' 条）');
        continue;
      }

      var index = {};
      for (var i = 0; i < keys.length; i++) {
        var key = keys[i];
        var zipPath = zipEntryPath(spec.db, key);
        var captured = null;
        var entry;
        try {
          entry = await global.miyaSerializeIdbBlobValueToMediaRef(raw[key], zipPath, function (p, blob) {
            captured = blob;
          });
        } catch (e) {
          skipped.push({ store: spec.label, key: key, reason: '读取失败' });
          continue;
        }
        if (!captured) {
          index[key] = entry;
          continue;
        }
        var size = Number(entry && entry.size) || captured.size || 0;
        if (size > MAX_OBJECT_BYTES) {
          skipped.push({ store: spec.label, key: key, reason: '超过 ' + fmtSize(MAX_OBJECT_BYTES) });
          continue;
        }
        var bytes = new Uint8Array(await captured.arrayBuffer());
        entry.sha = await contentSha(bytes);
        entry.size = size;
        entry.mime = entry.mime || captured.type || 'application/octet-stream';
        entry.mediaPath = zipPath;
        index[key] = entry;
        blobs.set(zipPath, captured);
        totalBytes += size;
        bytes = null;
        if (i % 10 === 0) {
          onStatus('正在计算' + spec.label + ' ' + (i + 1) + '/' + keys.length);
          await tick();
        }
      }
      stores[spec.db] = { store: spec.store, kind: 'blob', label: spec.label, index: index };
    }

    return { stores: stores, blobs: blobs, totalBytes: totalBytes, skipped: skipped };
  }

  function packSignature(scope, stores, encTag) {
    var parts = [];
    Object.keys(stores)
      .sort()
      .forEach(function (db) {
        var st = stores[db];
        if (!st) return;
        if (st.kind === 'json') {
          parts.push(db + ':json:' + Object.keys(st.data || {}).length);
          return;
        }
        var rows = Object.keys(st.index || {})
          .sort()
          .map(function (k) {
            var e = st.index[k] || {};
            return k + '|' + (e.sha || '') + '|' + (e.size || 0) + '|' + (e.mime || '');
          });
        parts.push(db + ':' + rows.join(','));
      });
    /* 不含文字：文字变化只更新清单，不重传压缩包 */
    return fingerprint(JSON.stringify(scope || {}) + '|' + (encTag || '') + '|' + parts.join(';'));
  }

  async function buildPackArchive(collected, cfg, onStatus) {
    var JSZipCtor = global.JSZip || null;
    if (JSZipCtor) {
      var zip = new JSZipCtor();
      var paths = Array.from(collected.blobs.keys());
      for (var i = 0; i < paths.length; i++) {
        var blob = collected.blobs.get(paths[i]);
        zip.file(paths[i], await blob.arrayBuffer(), { binary: true });
        if (i % 10 === 0) {
          onStatus('正在打包 ' + (i + 1) + '/' + paths.length);
          await tick();
        }
      }
      onStatus('正在生成压缩包…');
      var u8 = await zip.generateAsync({
        type: 'uint8array',
        compression: 'STORE',
        mimeType: 'application/zip'
      });
      return new Blob([u8], { type: 'application/zip' });
    }
    if (typeof global.miyaZipCreateStoreBuilder === 'function') {
      var builder = global.miyaZipCreateStoreBuilder();
      for (var p of collected.blobs) {
        await builder.addFile(p[0], p[1]);
      }
      return await builder.finish();
    }
    throw new Error('压缩组件未加载，请刷新页面后重试');
  }

  async function openArchive(blob) {
    if (typeof global.miyaZipOpenFromBlob === 'function') {
      try {
        var fast = await global.miyaZipOpenFromBlob(blob);
        if (fast && !fast.needsJszip) return fast;
      } catch (e) {}
    }
    if (global.JSZip) {
      try {
        return await global.JSZip.loadAsync(blob);
      } catch (e2) {
        /* 某些环境（如 Node）JSZip 不认 Blob，退回 ArrayBuffer */
        var buf = await blob.arrayBuffer();
        return await global.JSZip.loadAsync(buf);
      }
    }
    throw new Error('无法解压：缺少解压组件');
  }

  async function derivePackKey(pass, saltBytes, iter) {
    return deriveAesKey(pass, saltBytes, iter);
  }

  async function encryptPackPart(key, bytes) {
    var iv = global.crypto.getRandomValues(new Uint8Array(12));
    var ct = await global.crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv }, key, bytes);
    var out = new Uint8Array(12 + ct.byteLength);
    out.set(iv, 0);
    out.set(new Uint8Array(ct), 12);
    return out;
  }

  async function decryptPackPart(key, bytes) {
    if (!bytes || bytes.length < 13) throw new Error('加密分卷损坏');
    var iv = bytes.slice(0, 12);
    var ct = bytes.slice(12);
    var pt = await global.crypto.subtle.decrypt({ name: 'AES-GCM', iv: iv }, key, ct);
    return new Uint8Array(pt);
  }

  async function backupPack(cfg, opts) {
    var silent = !!opts.silent;
    if (cfg.passphrase && !subtleOk()) {
      throw new Error('当前环境不支持加密（需 HTTPS 或 localhost），请清空口令');
    }

    setStatus('正在连接 GitHub…');
    var head = await resolveHead(cfg);
    var effCfg = Object.assign({}, cfg, { branch: head.branch });
    var prev = await readJsonFile(effCfg, effCfg.packPath).catch(function () {
      return null;
    });

    setStatus('正在整理文字快照…');
    var text = await buildTextEnvelope(effCfg);
    setStatus('正在读取手机装饰…');
    var collected = await collectPackMedia(effCfg, setStatus);

    var scope = {
      theme: cfg.scopeTheme !== false,
      chat: cfg.scopeChat === true,
      media: cfg.scopeMedia === true
    };
    var encTag = cfg.passphrase ? await mediaTagOf(cfg.passphrase) : '';
    var mediaSignature = packSignature(scope, collected.stores, encTag);
    var sameMedia = !!(prev && prev.mediaSignature === mediaSignature && prev.archive);
    var sameText = !!(prev && String(prev.textHash || '') === String(text.hash));
    var sameScope = !!(prev && JSON.stringify(prev.scope || {}) === JSON.stringify(scope));

    if (sameMedia && sameText && sameScope) {
      setStatus('没有变化，无需更新。');
      saveCfg({
        lastPackAt: Date.now(),
        lastPackHash: text.hash,
        lastPackBytes: Number(prev.archive && prev.archive.bytes) || 0,
        lastPackParts: prev.archive && prev.archive.parts ? prev.archive.parts.length : 0
      });
      refreshStatus();
      if (!silent) toast('没有变化，无需更新');
      return 'nochange';
    }

    var archiveMeta = null;
    var partsMeta = [];
    var entries = [];
    var archiveBytes = 0;

    if (sameMedia) {
      /* 媒体完全没变：只重写清单里的文字快照，不重传压缩包 */
      archiveMeta = prev.archive;
      partsMeta = Array.isArray(archiveMeta.parts) ? archiveMeta.parts : [];
      archiveBytes = Number(archiveMeta.bytes) || 0;
      setStatus('素材没有变化，只更新文字快照…');
    } else {
      setStatus('正在生成压缩包…');
      var archive = await buildPackArchive(collected, effCfg, setStatus);
      archiveBytes = archive.size;
      if (archive.size > MAX_PACK_BYTES) {
        throw new Error(
          '压缩包约 ' + fmtSize(archive.size) + '，超过 ' + fmtSize(MAX_PACK_BYTES) +
            ' 上限；请改用「完整（增量）」模式，或缩小备份范围'
        );
      }
      if (!silent && archive.size > WARN_PACK_BYTES) {
        var goOn = await confirmDialog({
          title: '压缩包较大',
          message:
            '本次打包约 ' + fmtSize(archive.size) + '，上传和恢复都会比较久。继续吗？',
          confirmText: '继续',
          cancelText: '取消'
        });
        if (!goOn) return false;
      }

      var packSalt = null;
      var packKey = null;
      if (cfg.passphrase) {
        packSalt = global.crypto.getRandomValues(new Uint8Array(16));
        packKey = await derivePackKey(cfg.passphrase, packSalt, MEDIA_ITER);
      }

      /* 分卷 */
      setStatus('正在分卷…');
      var parts = [];
      for (var offset = 0; offset < archive.size; offset += PACK_PART_BYTES) {
        var slice = archive.slice(offset, Math.min(offset + PACK_PART_BYTES, archive.size));
        var bytes = new Uint8Array(await slice.arrayBuffer());
        if (packKey) bytes = await encryptPackPart(packKey, bytes);
        parts.push({
          path: packPartsDir(effCfg) + '/part-' + pad2(parts.length) + '.bin',
          bytes: bytes,
          size: bytes.length
        });
        bytes = null;
        await tick();
      }

      var uploaded = 0;
      var gitShas = await mapLimit(
        parts,
        IO_CONCURRENCY,
        async function (part) {
          var sha = await createBlob(effCfg, part.bytes);
          uploaded += 1;
          setStatus(
            '正在上传分卷 ' + uploaded + '/' + parts.length + '（' + fmtSize(part.size) + '）…'
          );
          part.bytes = null;
          return sha;
        }
      );

      archiveMeta = {
        kind: 'zip',
        bytes: archive.size,
        parts: parts.map(function (p, i) {
          return { path: p.path, size: p.size, gitSha: gitShas[i] };
        }),
        enc: packKey
          ? {
              alg: 'AES-GCM',
              kdf: 'PBKDF2-SHA256',
              iter: MEDIA_ITER,
              salt: bytesToBase64(packSalt)
            }
          : null
      };
      partsMeta = archiveMeta.parts;
      partsMeta.forEach(function (p) {
        entries.push({ path: p.path, mode: '100644', type: 'blob', sha: p.gitSha });
      });
    }

    var manifest = {
      format: 'miya-cloud-backup-pack',
      v: 1,
      app: 'miya-mini-phone',
      exportedAt: new Date().toISOString(),
      scope: scope,
      mediaSignature: mediaSignature,
      encTag: encTag,
      textHash: text.hash,
      text: text.env,
      stores: collected.stores,
      skipped: collected.skipped,
      archive: archiveMeta
    };

    setStatus('正在写入清单…');
    var manifestGitSha = await createBlob(effCfg, textToBytes(JSON.stringify(manifest)));
    entries.push({ path: effCfg.packPath, mode: '100644', type: 'blob', sha: manifestGitSha });

    var keep = {};
    keep[effCfg.packPath] = true;
    partsMeta.forEach(function (p) {
      keep[p.path] = true;
    });
    var stale = pruneEntries(head, packPartsDir(effCfg) + '/', keep);
    Array.prototype.push.apply(entries, stale);

    setStatus('正在提交…');
    var treeSha = await createTree(effCfg, head.treeSha || '', entries);
    var commitSha = await createCommit(
      effCfg,
      treeSha,
      head.commitSha ? [head.commitSha] : [],
      'miya pack backup · ' +
        new Date().toLocaleString('zh-CN') +
        ' · ' +
        (sameMedia ? 'manifest only' : partsMeta.length + ' part(s)')
    );
    await updateRef(effCfg, head.branch, commitSha, false);

    saveCfg({
      lastPackAt: Date.now(),
      lastPackBytes: archiveBytes,
      lastPackParts: partsMeta.length,
      lastPackHash: text.hash
    });
    state.remoteNote =
      '云端压缩包：' + fmtSize(archiveBytes) + ' · ' + partsMeta.length + ' 卷';
    setStatus(
      sameMedia
        ? '打包备份完成 · 素材无变化，只更新了文字快照'
        : '打包备份完成 · ' +
            partsMeta.length +
            ' 卷 · ' +
            fmtSize(archiveBytes) +
            '（' +
            partsMeta.length +
            ' 个请求）'
    );
    refreshStatus();
    scheduleAuto();
    if (!silent) {
      toast(
        sameMedia
          ? '已更新文字快照（素材无变化，未重传压缩包）'
          : '打包备份完成（' + partsMeta.length + ' 卷）'
      );
    }
    return true;
  }

  async function restorePack(cfg) {
    setStatus('正在读取云端清单…');
    var head = await resolveHead(cfg);
    var effCfg = Object.assign({}, cfg, { branch: head.branch });
    var manifest = await readJsonFile(effCfg, effCfg.packPath);
    if (!manifest || !manifest.text || !manifest.archive) {
      setStatus('云端还没有打包备份。');
      toast('云端还没有打包备份');
      return false;
    }

    var snapshot = null;
    try {
      snapshot = localStorage.getItem(CFG_KEY);
    } catch (e) {}
    function restoreCfgSnapshot() {
      if (!snapshot) return;
      try {
        localStorage.setItem(CFG_KEY, snapshot);
      } catch (e2) {}
    }

    var payload = await resolveTextPayload(manifest.text, cfg);
    if (!payload || !payload.localStorage || typeof payload.localStorage !== 'object') {
      throw new Error('文字快照格式不正确');
    }
    var restore = global.miyaSettingsApp && global.miyaSettingsApp.restoreBackupPayload;
    if (typeof restore !== 'function') throw new Error('设置模块未就绪，请刷新页面后重试');

    setStatus('正在恢复文字数据…');
    try {
      await restore(payload, function (pct, st) {
        var p = Math.max(0, Math.min(100, Math.round(Number(pct) || 0)));
        setStatus((st || '正在恢复文字') + ' ' + p + '%');
      });
    } finally {
      /* 恢复会清空 localStorage：立刻写回云端配置，避免后续失败时配置丢失 */
      restoreCfgSnapshot();
    }

    try {
      var archiveMeta = manifest.archive;
      var parts = Array.isArray(archiveMeta.parts) ? archiveMeta.parts : [];
      if (!parts.length) throw new Error('清单里没有压缩分卷');
      toast('文字已恢复，正在下载素材（' + parts.length + ' 卷）');

      var packKey = null;
      if (archiveMeta.enc) {
        if (!cfg.passphrase) throw new Error('该备份已加密，请先填写口令');
        packKey = await derivePackKey(
          cfg.passphrase,
          base64ToBytes(archiveMeta.enc.salt),
          parseInt(archiveMeta.enc.iter, 10) || MEDIA_ITER
        );
      }

      var totalBytes = 0;
      parts.forEach(function (p) {
        totalBytes += Number(p.size) || 0;
      });
      var gotMap = Object.create(null);
      var lastPaint = 0;
      function paintProgress(force) {
        var now = Date.now();
        if (!force && now - lastPaint < 250) return;
        lastPaint = now;
        var sum = 0;
        Object.keys(gotMap).forEach(function (k) {
          sum += gotMap[k] || 0;
        });
        setStatus(
          '正在下载压缩包 ' +
            fmtSize(sum) +
            (totalBytes ? ' / ' + fmtSize(totalBytes) : '') +
            '…'
        );
      }
      paintProgress(true);

      var blobs = await mapLimit(parts, IO_CONCURRENCY, async function (part) {
        var bytes = await withRetry(function () {
          return downloadRawBytes(effCfg, part.path, function (got) {
            gotMap[part.path] = got;
            paintProgress(false);
          });
        }, 2);
        gotMap[part.path] = bytes.length;
        paintProgress(true);
        if (packKey) bytes = await decryptPackPart(packKey, bytes);
        return new Blob([bytes], { type: 'application/zip' });
      });

      setStatus('正在解压…');
      var zip = await openArchive(new Blob(blobs));
      blobs = null;

      /* 导入会先清空 IDB store：先确认素材齐全，避免「清空后失败」留下空装饰 */
      var names = null;
      if (zip && typeof zip.list === 'function') names = zip.list();
      else if (zip && zip.files) names = Object.keys(zip.files);
      if (names) {
        var nameSet = new Set(names);
        var missing = [];
        Object.keys(manifest.stores || {}).forEach(function (db) {
          var st0 = manifest.stores[db];
          if (!st0 || st0.kind !== 'blob') return;
          Object.keys(st0.index || {}).forEach(function (k) {
            var entry = st0.index[k];
            if (entry && entry.mediaPath && !nameSet.has(entry.mediaPath)) {
              missing.push(entry.mediaPath);
            }
          });
        });
        if (missing.length) {
          throw new Error(
            '压缩包里缺少 ' + missing.length + ' 个素材（可能下载不完整或版本不匹配）'
          );
        }
      }

      var storeNames = Object.keys(manifest.stores || {});
      for (var i = 0; i < storeNames.length; i++) {
        var dbName = storeNames[i];
        var st = manifest.stores[dbName];
        if (!st) continue;
        if (typeof global.miyaImportNamedDbBlobsSequential !== 'function') {
          throw new Error('存储模块未加载，请刷新页面后重试');
        }
        setStatus('正在恢复' + (st.label || dbName) + '…');
        if (st.kind === 'json') {
          await global.miyaImportNamedDbBlobsSequential(
            dbName,
            st.store,
            st.data || {},
            null,
            function (done, total) {
              setStatus('正在恢复' + (st.label || dbName) + ' ' + done + '/' + total);
            }
          );
        } else {
          await global.miyaImportNamedDbBlobsSequential(
            dbName,
            st.store,
            st.index || {},
            function (mediaPath) {
              var f = zip && zip.file ? zip.file(mediaPath) : null;
              if (!f) throw new Error('压缩包里缺少素材：' + mediaPath);
              return f.async('blob');
            },
            function (done, total) {
              setStatus('正在恢复' + (st.label || dbName) + ' ' + done + '/' + total);
            }
          );
        }
        await verifyStoreCount(dbName, st);
      }
    } catch (eMedia) {
      /* 文字已经恢复成功：保留它，并明确告诉用户素材失败的原因 */
      restoreCfgSnapshot();
      var msgMedia = safeErr(eMedia);
      state.lastError = msgMedia;
      setStatus('文字已恢复，素材失败：' + msgMedia);
      var reloadPartial = await confirmDialog({
        title: '文字已恢复，素材失败',
        message:
          '对话 / 设置 / 世界书等文字数据已恢复。\n手机装饰素材没有恢复成功：' +
          msgMedia +
          '\n\n可以刷新后重试「从云端恢复」；装饰类图片会缺失。',
        confirmText: '刷新页面',
        cancelText: '暂不刷新'
      });
      if (reloadPartial) global.location.reload();
      return false;
    }

    restoreCfgSnapshot();
    setStatus('恢复完成。');
    toast('云端打包备份已恢复');
    var reload = await confirmDialog({
      title: '恢复完成',
      message: '需要刷新页面才能让恢复的数据生效。现在刷新吗？',
      confirmText: '立即刷新',
      cancelText: '稍后手动刷新'
    });
    if (reload) global.location.reload();
    return true;
  }

  /* ================================================================== *
   * 轻量模式：备份 / 恢复
   * ================================================================== */

  async function backupText(cfg, opts) {
    var silent = !!opts.silent;
    setStatus('正在打包本机数据…');
    var built = await buildTextEnvelope(cfg);
    if (silent && built.hash === cfg.lastHash && cfg.lastSha) {
      setStatus('自上次备份后没有变化，已跳过。');
      return true;
    }
    setStatus('正在读取远端信息…');
    var meta = await getContentsMeta(cfg, cfg.path);
    setStatus('正在上传 ' + fmtSize(built.bytes) + '…');
    var put = await putFileText(cfg, cfg.path, JSON.stringify(built.env), meta && meta.sha ? meta.sha : '');
    var sha = put && put.content && put.content.sha ? String(put.content.sha) : '';
    saveCfg({
      lastHash: built.hash,
      lastBackupAt: Date.now(),
      lastSize: built.bytes,
      lastSha: sha
    });
    state.remoteNote = '远端文件：' + fmtSize(built.bytes) + (sha ? ' · sha ' + sha.slice(0, 7) : '');
    setStatus('备份完成。');
    refreshStatus();
    scheduleAuto();
    if (!silent) toast('已备份到 GitHub');
    return true;
  }

  async function restoreText(cfg) {
    setStatus('正在读取云端备份…');
    var got = await downloadFileText(cfg, cfg.path);
    if (!got) {
      setStatus('云端还没有备份文件。');
      toast('云端还没有备份文件');
      return false;
    }
    setStatus('正在解析备份（' + fmtSize(got.meta && got.meta.size) + '）…');
    var env;
    try {
      env = JSON.parse(got.text);
    } catch (e) {
      throw new Error('云端文件不是有效的备份 JSON（可能上传中断或被截断）');
    }
    var payload = await resolveTextPayload(env, cfg);
    if (!payload || !payload.localStorage || typeof payload.localStorage !== 'object') {
      throw new Error('备份格式不正确');
    }
    var restore = global.miyaSettingsApp && global.miyaSettingsApp.restoreBackupPayload;
    if (typeof restore !== 'function') throw new Error('设置模块未就绪，请刷新页面后重试');

    var snapshot = null;
    try {
      snapshot = localStorage.getItem(CFG_KEY);
    } catch (e) {}
    try {
      await restore(payload, function (pct, st) {
        var p = Math.max(0, Math.min(100, Math.round(Number(pct) || 0)));
        setStatus((st || '正在恢复') + ' ' + p + '%');
      });
    } finally {
      if (snapshot) {
        try {
          localStorage.setItem(CFG_KEY, snapshot);
        } catch (e2) {}
      }
    }
    setStatus('恢复完成。');
    toast('云端备份已恢复');
    var reload = await confirmDialog({
      title: '恢复完成',
      message: '需要刷新页面才能让恢复的数据生效。现在刷新吗？',
      confirmText: '立即刷新',
      cancelText: '稍后手动刷新'
    });
    if (reload) global.location.reload();
    return true;
  }

  /* ================================================================== *
   * 对外动作
   * ================================================================== */

  async function backupNow(opts) {
    opts = opts && typeof opts === 'object' ? opts : {};
    var silent = !!opts.silent;
    var cfg = loadCfg();
    if (!isConfigured(cfg)) {
      if (!silent) toast('请先填写仓库与访问令牌');
      return false;
    }
    if (state.busy) {
      if (!silent) toast('正在处理上一项任务，请稍候');
      return false;
    }
    state.busy = true;
    setBusyUi(true);
    try {
      if (cfg.mode === 'full') return await backupFull(cfg, opts);
      if (cfg.mode === 'pack') return await backupPack(cfg, opts);
      return await backupText(cfg, opts);
    } catch (e) {
      var msg = safeErr(e);
      state.lastError = msg;
      setStatus('备份失败：' + msg);
      if (!silent) toast('备份失败：' + msg);
      return false;
    } finally {
      state.busy = false;
      setBusyUi(false);
    }
  }

  async function restoreNow() {
    var cfg = loadCfg();
    if (!isConfigured(cfg)) {
      toast('请先填写仓库与访问令牌');
      return false;
    }
    var mode = cfg.mode;
    var ok = await confirmDialog({
      title: mode === 'pack' ? '从云端恢复（打包）' : mode === 'full' ? '从云端恢复（完整）' : '从云端恢复',
      message:
        mode === 'pack'
          ? '将用云端打包备份覆盖本机：文字数据 + 压缩包里的手机装饰等内容。建议先做一次本地导出再继续。'
          : mode === 'full'
            ? '将用云端完整备份覆盖本机：文字数据 + 清单里包含的手机装饰等内容。建议先做一次本地导出再继续。'
            : '将用云端备份覆盖本机文字数据（对话、总结、世界书、设置等），并清空本地现有内容。建议先做一次本地导出再继续。',
      confirmText: '继续恢复',
      cancelText: '取消'
    });
    if (!ok) return false;
    if (state.busy) {
      toast('正在处理上一项任务，请稍候');
      return false;
    }
    state.busy = true;
    setBusyUi(true);
    try {
      if (mode === 'pack') return await restorePack(cfg);
      if (mode === 'full') return await restoreFull(cfg);
      return await restoreText(cfg);
    } catch (e) {
      var msg = safeErr(e);
      state.lastError = msg;
      setStatus('恢复失败：' + msg);
      toast('恢复失败：' + msg);
      return false;
    } finally {
      state.busy = false;
      setBusyUi(false);
    }
  }

  /** 重置云端备份（按钮）：删除三套备份目录；可选丢弃历史以回收体积 */
  async function resetNow() {
    var cfg = loadCfg();
    if (!isConfigured(cfg)) {
      toast('请先填写仓库与访问令牌');
      return false;
    }
    if (state.busy) {
      toast('正在处理上一项任务，请稍候');
      return false;
    }
    var ok = await confirmDialog({
      title: '重置云端备份',
      message:
        '将删除云端三套备份文件（轻量 / 完整 / 打包）。仓库里的其他文件不受影响。此操作不可撤销。',
      confirmText: '删除备份文件',
      cancelText: '取消'
    });
    if (!ok) return false;

    var drop = await confirmDialog({
      title: '是否同时丢弃历史？',
      message:
        '选择「丢弃历史」会重写该分支（强制推送），让旧文件真正变成不可访问、便于 GitHub 回收体积；其他文件的内容会保留，但它们的历史提交也会消失。分支若受保护会失败。\n\n如果只是想清理当前文件，选「保留历史」。',
      confirmText: '丢弃历史并重置',
      cancelText: '保留历史'
    });

    state.busy = true;
    setBusyUi(true);
    try {
      setStatus('正在重置云端备份…');
      var done = await resetRemote(cfg, { orphan: !!drop });
      if (!done) {
        setStatus('没有可清理的内容。');
        return false;
      }
      setStatus(drop ? '已重置并丢弃历史。' : '已删除云端备份文件。');
      toast(drop ? '云端已重置（历史已丢弃）' : '云端备份文件已删除');
      state.remoteNote = '';
      refreshStatus();
      return true;
    } catch (e) {
      var msg = safeErr(e);
      setStatus('重置失败：' + msg);
      toast('重置失败：' + msg);
      return false;
    } finally {
      state.busy = false;
      setBusyUi(false);
    }
  }

  /* ================================================================== *
   * 自动备份
   * ================================================================== */

  function scheduleAuto() {
    if (state.autoTimer) {
      clearInterval(state.autoTimer);
      state.autoTimer = 0;
    }
    var cfg = loadCfg();
    if (!isConfigured(cfg) || !(cfg.autoMin > 0)) return;
    state.autoTimer = setInterval(function () {
      var c = loadCfg();
      if (!isConfigured(c) || !(c.autoMin > 0)) return;
      if (state.busy) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      var lastAt =
        c.mode === 'full' ? c.lastFullAt : c.mode === 'pack' ? c.lastPackAt : c.lastBackupAt;
      if (Date.now() - (lastAt || 0) < c.autoMin * 60000) return;
      backupNow({ silent: true });
    }, AUTO_TICK_MS);
  }

  /* ================================================================== *
   * 面板 UI
   * ================================================================== */

  function setStatus(text) {
    var el = $('miya-cb-status');
    if (el) el.textContent = String(text || '');
  }

  function refreshStatus() {
    var el = $('miya-cb-status');
    if (!el) return;
    var cfg = loadCfg();
    if (!cfg.repo) {
      el.textContent = '未配置云端备份。';
      return;
    }
    var mode = cfg.mode;
    var lines = [];
    lines.push(
      '模式：' +
        (mode === 'full'
          ? '完整（文字 + 手机装饰，增量）'
          : mode === 'pack'
            ? '打包（全量 ZIP，恢复快）'
            : '轻量（仅文字）')
    );
    lines.push('仓库：' + cfg.repo + ' · 分支 ' + cfg.branch);
    lines.push(
      '路径：' + (mode === 'full' ? cfg.fullPath : mode === 'pack' ? cfg.packPath : cfg.path)
    );
    if (mode === 'full') {
      if (cfg.lastFullAt) {
        lines.push(
          '上次完整备份：' +
            fmtTime(cfg.lastFullAt) +
            ' · ' +
            (cfg.lastFullObjects || 0) +
            ' 个文件 · ' +
            fmtSize(cfg.lastFullBytes)
        );
      } else {
        lines.push('上次完整备份：从未');
      }
      var scope = [];
      if (cfg.scopeTheme !== false) scope.push('手机装饰');
      if (cfg.scopeChat === true) scope.push('聊天图片');
      if (cfg.scopeMedia === true) scope.push('音乐/提示音');
      lines.push('备份范围：' + (scope.length ? scope.join(' + ') : '（未选择）'));
    } else if (mode === 'pack') {
      if (cfg.lastPackAt) {
        lines.push(
          '上次打包：' +
            fmtTime(cfg.lastPackAt) +
            ' · ' +
            (cfg.lastPackParts || 0) +
            ' 卷 · ' +
            fmtSize(cfg.lastPackBytes)
        );
      } else {
        lines.push('上次打包：从未');
      }
      var scope2 = [];
      if (cfg.scopeTheme !== false) scope2.push('手机装饰');
      if (cfg.scopeChat === true) scope2.push('聊天图片');
      if (cfg.scopeMedia === true) scope2.push('音乐/提示音');
      lines.push('备份范围：' + (scope2.length ? scope2.join(' + ') : '（未选择）'));
    } else if (cfg.lastBackupAt) {
      lines.push('上次备份：' + fmtTime(cfg.lastBackupAt) + ' · ' + fmtSize(cfg.lastSize));
    } else {
      lines.push('上次备份：从未');
    }
    if (cfg.autoMin > 0) lines.push('自动备份：每 ' + cfg.autoMin + ' 分钟检查一次（有变化才上传）');
    if (cfg.passphrase) lines.push('加密：已开启（AES-GCM）');
    if (state.remoteNote) lines.push(state.remoteNote);
    el.textContent = lines.join('\n');
  }

  function setBusyUi(on) {
    ['miya-cb-save', 'miya-cb-now', 'miya-cb-restore', 'miya-cb-clear', 'miya-cb-reset'].forEach(
      function (id) {
        var el = $(id);
        if (el) el.disabled = !!on;
      }
    );
  }

  function readVal(id) {
    var el = $(id);
    return el && el.value != null ? String(el.value) : '';
  }

  function switchOn(id) {
    var el = $(id);
    return !!(el && el.classList.contains('is-on'));
  }

  function setSwitch(id, on) {
    var el = $(id);
    if (!el) return;
    el.classList.toggle('is-on', !!on);
    el.setAttribute('aria-checked', on ? 'true' : 'false');
  }

  function bindSwitchButton(id) {
    var el = $(id);
    if (!el || el.__miyaBound) return;
    el.__miyaBound = true;
    el.addEventListener('click', function () {
      var on = !el.classList.contains('is-on');
      el.classList.toggle('is-on', on);
      el.setAttribute('aria-checked', on ? 'true' : 'false');
    });
  }

  function readMode() {
    var m = readVal('miya-cb-mode');
    return m === 'full' || m === 'pack' ? m : 'text';
  }

  function syncModeUi() {
    var mode = readMode();
    var fullBox = $('miya-cb-full-opts');
    var packBox = $('miya-cb-pack-opts');
    if (fullBox) fullBox.hidden = mode !== 'full';
    if (packBox) packBox.hidden = mode !== 'pack';
  }

  function fillForm(cfg) {
    function setVal(id, v) {
      var el = $(id);
      if (el) el.value = v == null ? '' : String(v);
    }
    setVal('miya-cb-repo', cfg.repo);
    setVal('miya-cb-branch', cfg.branch);
    setVal('miya-cb-path', cfg.path);
    setVal('miya-cb-full-path', cfg.fullPath);
    setVal('miya-cb-pack-path', cfg.packPath);
    setVal('miya-cb-token', cfg.token);
    setVal('miya-cb-pass', cfg.passphrase);
    setVal('miya-cb-mode', cfg.mode === 'full' || cfg.mode === 'pack' ? cfg.mode : 'text');
    setSwitch('miya-cb-scope-theme', cfg.scopeTheme !== false);
    setSwitch('miya-cb-scope-chat', cfg.scopeChat === true);
    setSwitch('miya-cb-scope-media', cfg.scopeMedia === true);
    var sel = $('miya-cb-auto');
    if (sel) {
      var v = String(cfg.autoMin || 0);
      var has = false;
      for (var i = 0; i < sel.options.length; i++) {
        if (sel.options[i].value === v) {
          has = true;
          break;
        }
      }
      if (!has) {
        var opt = document.createElement('option');
        opt.value = v;
        opt.textContent = '每 ' + v + ' 分钟（自定义）';
        sel.appendChild(opt);
      }
      sel.value = v;
    }
    syncModeUi();
  }

  function saveFromForm() {
    var repo = readVal('miya-cb-repo')
      .trim()
      .replace(/^https?:\/\/github\.com\//i, '')
      .replace(/\.git$/i, '')
      .replace(/\/+$/, '')
      .replace(/\s+/g, '');
    var token = readVal('miya-cb-token').trim();
    var branch = readVal('miya-cb-branch').trim() || 'main';
    var path = normPath(readVal('miya-cb-path')) || DEFAULTS.path;
    var fullPath = normPath(readVal('miya-cb-full-path')) || DEFAULTS.fullPath;
    var packPath = normPath(readVal('miya-cb-pack-path')) || DEFAULTS.packPath;
    var passphrase = readVal('miya-cb-pass');
    var autoMin = Math.max(0, parseInt(readVal('miya-cb-auto'), 10) || 0);
    var mode = readMode();
    var scopeTheme = switchOn('miya-cb-scope-theme');
    var scopeChat = switchOn('miya-cb-scope-chat');
    var scopeMedia = switchOn('miya-cb-scope-media');

    if (repo && !/^[^\/\s]+\/[^\/\s]+$/.test(repo)) {
      toast('仓库请填 owner/repo，例如 your-name/miya-backup');
      return null;
    }
    if (passphrase) {
      if (!subtleOk()) {
        toast('当前环境不支持加密（需 HTTPS 或 localhost），请清空口令');
        return null;
      }
      if (passphrase.length < 6) {
        toast('口令至少 6 位');
        return null;
      }
    }
    if (mode !== 'text' && !scopeTheme && !scopeChat && !scopeMedia) {
      toast('完整/打包模式至少要选一项备份范围');
      return null;
    }

    var prev = loadCfg();
    var patch = {
      repo: repo,
      branch: branch,
      path: path,
      fullPath: fullPath,
      packPath: packPath,
      token: token,
      passphrase: passphrase,
      autoMin: autoMin,
      mode: mode,
      scopeTheme: scopeTheme,
      scopeChat: scopeChat,
      scopeMedia: scopeMedia
    };
    if (prev.repo !== repo || prev.branch !== branch || prev.path !== path) {
      patch.lastHash = '';
      patch.lastSha = '';
    }
    if (prev.repo !== repo || prev.branch !== branch || prev.fullPath !== fullPath) {
      patch.lastFullHash = '';
    }
    if (prev.repo !== repo || prev.branch !== branch || prev.packPath !== packPath) {
      patch.lastPackHash = '';
    }
    var next = saveCfg(patch);
    state.remoteNote = '';
    fillForm(next);
    refreshStatus();
    scheduleAuto();
    return next;
  }

  async function probeRemote() {
    var cfg = loadCfg();
    if (!isConfigured(cfg) || state.probing) return;
    state.probing = true;
    try {
      var mode = cfg.mode;
      var target = mode === 'full' ? cfg.fullPath : mode === 'pack' ? cfg.packPath : cfg.path;
      var meta = await getContentsMeta(cfg, target);
      var label = mode === 'full' ? '完整备份' : mode === 'pack' ? '打包备份' : '备份文件';
      if (!meta) {
        state.remoteNote = '远端：还没有' + label;
      } else {
        state.remoteNote =
          '远端' + label + '：' + fmtSize(meta.size || 0) + ' · sha ' + String(meta.sha || '').slice(0, 7);
      }
    } catch (e) {
      state.remoteNote = '远端检查失败：' + safeErr(e);
    } finally {
      state.probing = false;
      refreshStatus();
    }
  }

  function bindPanel() {
    var panel = $('miya-st-panel-cloud');
    if (!panel) return;
    if (!state.bound) {
      state.bound = true;

      ['miya-cb-scope-theme', 'miya-cb-scope-chat', 'miya-cb-scope-media'].forEach(bindSwitchButton);

      var modeSel = $('miya-cb-mode');
      if (modeSel) {
        modeSel.addEventListener('change', function () {
          syncModeUi();
          state.remoteNote = '';
          refreshStatus();
        });
      }

      var saveBtn = $('miya-cb-save');
      if (saveBtn) {
        saveBtn.addEventListener('click', function () {
          var cfg = saveFromForm();
          if (!cfg) return;
          toast('云端备份配置已保存');
          probeRemote();
        });
      }

      var nowBtn = $('miya-cb-now');
      if (nowBtn) {
        nowBtn.addEventListener('click', function () {
          var cfg = saveFromForm();
          if (!cfg) return;
          backupNow({ silent: false });
        });
      }

      var restoreBtn = $('miya-cb-restore');
      if (restoreBtn) {
        restoreBtn.addEventListener('click', function () {
          var cfg = saveFromForm();
          if (!cfg) return;
          restoreNow();
        });
      }

      var clearBtn = $('miya-cb-clear');
      if (clearBtn) {
        clearBtn.addEventListener('click', async function () {
          var ok = await confirmDialog({
            title: '清空云端配置',
            message: '将删除本机保存的仓库、令牌与口令（不会删除 GitHub 上的备份文件）。',
            confirmText: '清空',
            cancelText: '取消'
          });
          if (!ok) return;
          try {
            localStorage.removeItem(CFG_KEY);
          } catch (e) {}
          state.remoteNote = '';
          fillForm(loadCfg());
          refreshStatus();
          scheduleAuto();
          toast('云端配置已清空');
        });
      }

      var resetBtn = $('miya-cb-reset');
      if (resetBtn) {
        resetBtn.addEventListener('click', function () {
          var cfg = saveFromForm();
          if (!cfg) return;
          resetNow();
        });
      }
    }
    fillForm(loadCfg());
    refreshStatus();
  }

  function onPanelOpen() {
    bindPanel();
    probeRemote();
  }

  /* ================================================================== *
   * 启动
   * ================================================================== */

  function init() {
    bindPanel();
    scheduleAuto();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  global.miyaCloudBackup = {
    onPanelOpen: onPanelOpen,
    backupNow: backupNow,
    restoreNow: restoreNow,
    resetNow: resetNow,
    buildPayload: buildPayload,
    loadConfig: loadCfg,
    saveConfig: saveCfg,
    isConfigured: isConfigured,
    getLastError: function () { return state.lastError || ''; },
    _state: state
  };
})(window);


