/**
 * miya-html-apps.js — 本地 HTML 小应用仓库
 *
 * IndexedDB：miya-html-apps-v1
 *   meta    { id, name, fileName, size, createdAt, updatedAt }
 *   files   { id, html }
 *   storage { id, data:{ local:{...} } }
 *
 * 只存单文件 HTML；执行在沙箱 iframe 中，不碰 Miya 自身存储。
 */
(function (global) {
  'use strict';

  var DB_NAME = 'miya-html-apps-v1';
  var DB_VERSION = 1;
  var MAX_SIZE = 12 * 1024 * 1024;
  var ICON_KEYS = [
    'chat', 'contacts', 'memory', 'notes', 'music', 'itinerary', 'weather',
    'cstore', 'store', 'pet', 'log', 'couple', 'theater', 'match', 'fun',
    'deep', 'pen', 'memo', 'book', 'beauty', 'set'
  ];
  function randomIconKey() {
    return ICON_KEYS[Math.floor(Math.random() * ICON_KEYS.length)] || 'chat';
  }
  var dbPromise = null;

  function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise(function (resolve, reject) {
      if (typeof indexedDB === 'undefined') {
        reject(new Error('当前浏览器不支持 IndexedDB'));
        return;
      }
      var req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = function () {
        var db = req.result;
        if (!db.objectStoreNames.contains('meta')) {
          db.createObjectStore('meta', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('files')) {
          db.createObjectStore('files', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('storage')) {
          db.createObjectStore('storage', { keyPath: 'id' });
        }
      };
      req.onsuccess = function () {
        resolve(req.result);
      };
      req.onerror = function () {
        reject(req.error || new Error('打开应用仓库失败'));
      };
    });
    return dbPromise;
  }

  function read(storeName, method, arg) {
    return openDb().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(storeName, 'readonly');
        var store = tx.objectStore(storeName);
        var req = arg === undefined ? store[method]() : store[method](arg);
        req.onsuccess = function () {
          resolve(req.result);
        };
        req.onerror = function () {
          reject(req.error);
        };
      });
    });
  }

  function write(storeName, method, arg) {
    return openDb().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(storeName, 'readwrite');
        var store = tx.objectStore(storeName);
        var req = arg === undefined ? store[method]() : store[method](arg);
        tx.oncomplete = function () {
          resolve(req.result);
        };
        tx.onerror = function () {
          reject(tx.error);
        };
        tx.onabort = function () {
          reject(tx.error || new Error('写入应用仓库失败'));
        };
      });
    });
  }

  function uid() {
    return 'app_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
  }

  function readFileText(file) {
    if (file && typeof file.text === 'function') return file.text();
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () {
        resolve(String(reader.result || ''));
      };
      reader.onerror = function () {
        reject(reader.error || new Error('读取文件失败'));
      };
      reader.readAsText(file, 'utf-8');
    });
  }

  function isHtmlFile(file) {
    var name = String((file && file.name) || '').toLowerCase();
    if (/\.(html?|xhtml)$/.test(name)) return true;
    return !!(file && /text\/html/i.test(String(file.type || '')));
  }

  function cleanName(name) {
    return (
      String(name || '')
        .replace(/\.(html?|xhtml)$/i, '')
        .replace(/[\\/:*?"<>|]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 48) || '未命名应用'
    );
  }

  async function list() {
    var rows = await read('meta', 'getAll');
    return (rows || []).sort(function (a, b) {
      return (b.createdAt || 0) - (a.createdAt || 0);
    });
  }

  async function add(file) {
    if (!file) throw new Error('没有文件');
    if (!isHtmlFile(file)) throw new Error('只支持 .html / .htm 文件');
    if (file.size > MAX_SIZE) throw new Error('文件超过 12MB');
    var html = await readFileText(file);
    if (!String(html || '').trim()) throw new Error('文件是空的');
    var id = uid();
    var now = Date.now();
    var meta = {
      id: id,
      name: cleanName(file.name),
      fileName: String(file.name || 'app.html'),
      size: file.size || html.length,
      iconKey: randomIconKey(),
      createdAt: now,
      updatedAt: now
    };
    await write('meta', 'put', meta);
    try {
      await write('files', 'put', { id: id, html: html });
    } catch (e) {
      await write('meta', 'delete', id).catch(function () {});
      throw e;
    }
    return meta;
  }

  async function get(id) {
    var meta = await read('meta', 'get', id);
    if (!meta) return null;
    var fileRec = await read('files', 'get', id);
    var storageRec = await read('storage', 'get', id);
    return {
      meta: meta,
      html: (fileRec && fileRec.html) || '',
      storage: (storageRec && storageRec.data) || { local: {} }
    };
  }

  async function rename(id, name) {
    var meta = await read('meta', 'get', id);
    if (!meta) return null;
    meta.name = cleanName(name);
    meta.updatedAt = Date.now();
    await write('meta', 'put', meta);
    return meta;
  }

  async function setIcon(id, patch) {
    var meta = await read('meta', 'get', id);
    if (!meta) return null;
    patch = patch && typeof patch === 'object' ? patch : {};
    if (patch.iconKey !== undefined) meta.iconKey = String(patch.iconKey || '').trim();
    if (patch.iconData !== undefined) meta.iconData = String(patch.iconData || '');
    meta.updatedAt = Date.now();
    await write('meta', 'put', meta);
    return meta;
  }

  async function remove(id) {
    await write('files', 'delete', id).catch(function () {});
    await write('storage', 'delete', id).catch(function () {});
    await write('meta', 'delete', id);
  }

  async function getStorage(id) {
    var rec = await read('storage', 'get', id);
    return (rec && rec.data) || { local: {} };
  }

  async function saveStorage(id, data) {
    var local = (data && data.local && typeof data.local === 'object') ? data.local : {};
    await write('storage', 'put', { id: id, data: { local: local } });
  }

  global.miyaHtmlApps = {
    MAX_SIZE: MAX_SIZE,
    list: list,
    add: add,
    get: get,
    rename: rename,
    setIcon: setIcon,
    ICON_KEYS: ICON_KEYS,
    remove: remove,
    getStorage: getStorage,
    saveStorage: saveStorage
  };
})(window);
