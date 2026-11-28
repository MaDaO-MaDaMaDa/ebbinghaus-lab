(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.OfflineStore = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var DB_NAME = 'ebbinghaus_lab_offline_v1';
  var DB_VERSION = 1;
  var STORE_USER_STATE = 'user_state';
  var STORE_OUTBOX = 'outbox';
  var CACHED_USER_KEY = 'ebbinghaus_cached_user';
  var LS_STATE_PREFIX = 'ebbinghaus_offline_state_';
  var LS_OUTBOX_PREFIX = 'ebbinghaus_offline_outbox_';

  var seqCounter = 0;

  function generateUuid() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
    var bytes = new Uint8Array(16);
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
      crypto.getRandomValues(bytes);
    } else {
      for (var i = 0; i < 16; i++) {
        bytes[i] = Math.floor(Math.random() * 256);
      }
    }
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    var hex = Array.from(bytes).map(function (b) {
      return b.toString(16).padStart(2, '0');
    }).join('');
    return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16) + '-' + hex.slice(16, 20) + '-' + hex.slice(20);
  }

  function nextSeq(existingOps) {
    seqCounter = (seqCounter + 1) % 1000;
    var base = Date.now() * 1000 + seqCounter;
    var maxSeq = 0;
    for (var i = 0; i < existingOps.length; i++) {
      var s = Number(existingOps[i].seq || 0);
      if (s > maxSeq) maxSeq = s;
    }
    return base > maxSeq ? base : maxSeq + 1;
  }

  function hasIndexedDB() {
    return typeof indexedDB !== 'undefined' && indexedDB !== null;
  }

  function hasLocalStorage() {
    try {
      return typeof localStorage !== 'undefined' && localStorage !== null;
    } catch (_e) {
      return false;
    }
  }

  var dbPromise = null;

  function openDatabase() {
    if (!hasIndexedDB()) return Promise.resolve(null);
    if (dbPromise) return dbPromise;

    dbPromise = new Promise(function (resolve) {
      try {
        var req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = function (event) {
          var db = event.target.result;
          if (!db.objectStoreNames.contains(STORE_USER_STATE)) {
            db.createObjectStore(STORE_USER_STATE, { keyPath: 'user_id' });
          }
          if (!db.objectStoreNames.contains(STORE_OUTBOX)) {
            var outboxStore = db.createObjectStore(STORE_OUTBOX, { keyPath: 'op_id' });
            outboxStore.createIndex('by_user_id', 'user_id', { unique: false });
          }
        };
        req.onsuccess = function (event) {
          var db = event.target.result;
          db.onversionchange = function () {
            db.close();
            dbPromise = null;
          };
          resolve(db);
        };
        req.onerror = function () {
          dbPromise = null;
          resolve(null);
        };
        req.onblocked = function () {
          resolve(null);
        };
      } catch (_e) {
        dbPromise = null;
        resolve(null);
      }
    });
    return dbPromise;
  }

  function idbReq(request) {
    return new Promise(function (resolve, reject) {
      request.onsuccess = function () { resolve(request.result); };
      request.onerror = function () { reject(request.error || new Error('IndexedDB request failed')); };
    });
  }

  function idbTxDone(tx) {
    return new Promise(function (resolve, reject) {
      tx.oncomplete = function () { resolve(); };
      tx.onerror = function () { reject(tx.error || new Error('IndexedDB transaction failed')); };
      tx.onabort = function () { reject(tx.error || new Error('IndexedDB transaction aborted')); };
    });
  }

  function getCachedUser() {
    if (!hasLocalStorage()) return null;
    try {
      var raw = localStorage.getItem(CACHED_USER_KEY);
      if (!raw) return null;
      var parsed = JSON.parse(raw);
      if (parsed && typeof parsed.id === 'string' && typeof parsed.username === 'string') {
        return parsed;
      }
      return null;
    } catch (_e) {
      return null;
    }
  }

  function setCachedUser(user) {
    if (!hasLocalStorage() || !user || typeof user.id !== 'string') return;
    try {
      localStorage.setItem(CACHED_USER_KEY, JSON.stringify({
        id: user.id,
        username: user.username || '',
        is_admin: Boolean(user.is_admin === true || user.is_admin === 1),
        created_at: user.created_at || null
      }));
    } catch (_e) {}
  }

  function clearCachedUser() {
    if (!hasLocalStorage()) return;
    try {
      localStorage.removeItem(CACHED_USER_KEY);
    } catch (_e) {}
  }

  function cloneState(state, fallbackUserId) {
    if (!state || typeof state !== 'object') {
      return {
        user_id: fallbackUserId,
        user: null,
        items: [],
        last_synced_at: null,
        updated_locally_at: null
      };
    }
    return {
      user_id: state.user_id || fallbackUserId,
      user: state.user || null,
      items: Array.isArray(state.items) ? state.items.slice() : [],
      last_synced_at: state.last_synced_at || null,
      updated_locally_at: state.updated_locally_at || null
    };
  }

  function readLsJson(key, fallback) {
    if (!hasLocalStorage()) return fallback;
    try {
      var raw = localStorage.getItem(key);
      if (!raw) return fallback;
      return JSON.parse(raw);
    } catch (_e) {
      return fallback;
    }
  }

  function writeLsJson(key, value) {
    if (!hasLocalStorage()) return;
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch (_e) {}
  }

  async function loadUserState(userId) {
    if (!userId) return cloneState(null, '');
    var db = await openDatabase();
    if (db) {
      try {
        var tx = db.transaction(STORE_USER_STATE, 'readonly');
        var record = await idbReq(tx.objectStore(STORE_USER_STATE).get(userId));
        if (record) return cloneState(record, userId);
      } catch (_e) {}
    }
    return cloneState(readLsJson(LS_STATE_PREFIX + userId, null), userId);
  }

  async function saveUserState(userId, partialState) {
    if (!userId) return null;
    var existing = await loadUserState(userId);
    var nextState = {
      user_id: userId,
      user: partialState.user !== undefined ? partialState.user : existing.user,
      items: partialState.items !== undefined ? partialState.items.slice() : existing.items,
      last_synced_at: partialState.last_synced_at !== undefined ? partialState.last_synced_at : existing.last_synced_at,
      updated_locally_at: new Date().toISOString()
    };

    if (nextState.user) {
      setCachedUser(nextState.user);
    }

    writeLsJson(LS_STATE_PREFIX + userId, nextState);

    var db = await openDatabase();
    if (db) {
      try {
        var tx = db.transaction(STORE_USER_STATE, 'readwrite');
        tx.objectStore(STORE_USER_STATE).put(nextState);
        await idbTxDone(tx);
      } catch (_e) {}
    }
    return nextState;
  }

  async function loadOutbox(userId) {
    if (!userId) return [];
    var db = await openDatabase();
    if (db) {
      try {
        var tx = db.transaction(STORE_OUTBOX, 'readonly');
        var store = tx.objectStore(STORE_OUTBOX);
        var idx = store.index('by_user_id');
        var rows = await idbReq(idx.getAll(userId));
        if (Array.isArray(rows) && rows.length > 0) {
          return rows.slice().sort(function (a, b) {
            return (a.seq || 0) - (b.seq || 0);
          });
        }
        var lsRows = readLsJson(LS_OUTBOX_PREFIX + userId, []);
        if (Array.isArray(lsRows) && lsRows.length > 0) {
          return lsRows.slice().sort(function (a, b) {
            return (a.seq || 0) - (b.seq || 0);
          });
        }
        return [];
      } catch (_e) {}
    }
    var fallback = readLsJson(LS_OUTBOX_PREFIX + userId, []);
    return Array.isArray(fallback)
      ? fallback.slice().sort(function (a, b) { return (a.seq || 0) - (b.seq || 0); })
      : [];
  }

  async function replaceUserOutbox(userId, ops) {
    var sorted = ops.slice().sort(function (a, b) {
      return (a.seq || 0) - (b.seq || 0);
    });

    writeLsJson(LS_OUTBOX_PREFIX + userId, sorted);

    var db = await openDatabase();
    if (db) {
      try {
        var tx = db.transaction(STORE_OUTBOX, 'readwrite');
        var store = tx.objectStore(STORE_OUTBOX);
        var idx = store.index('by_user_id');
        var existingRows = await idbReq(idx.getAllKeys(userId));
        for (var i = 0; i < existingRows.length; i++) {
          store.delete(existingRows[i]);
        }
        for (var j = 0; j < sorted.length; j++) {
          store.put(sorted[j]);
        }
        await idbTxDone(tx);
      } catch (_e) {}
    }
    return sorted;
  }

  function compactOutbox(existingOps, userId, newOp) {
    var ops = existingOps.slice();
    var opId = newOp.op_id || generateUuid();
    var itemId = newOp.item_id;
    var type = newOp.type;
    var payload = newOp.payload || {};
    var clientTimestamp = newOp.client_timestamp;

    if (type === 'create') {
      var hasCreate = ops.some(function (o) { return o.item_id === itemId && o.type === 'create'; });
      if (!hasCreate) {
        ops.push({
          op_id: opId,
          user_id: userId,
          seq: nextSeq(ops),
          type: 'create',
          item_id: itemId,
          payload: { topic: payload.topic, memo: payload.memo ?? null },
          client_timestamp: clientTimestamp
        });
      }
      return ops;
    }

    if (type === 'update') {
      var createIdx = ops.findIndex(function (o) { return o.item_id === itemId && o.type === 'create'; });
      if (createIdx !== -1) {
        ops[createIdx] = Object.assign({}, ops[createIdx], {
          payload: { topic: payload.topic, memo: payload.memo ?? null }
        });
        return ops.filter(function (o) {
          return !(o.item_id === itemId && o.type === 'update');
        });
      }

      var updateIdx = ops.findIndex(function (o) { return o.item_id === itemId && o.type === 'update'; });
      if (updateIdx !== -1) {
        ops[updateIdx] = {
          op_id: opId,
          user_id: userId,
          seq: nextSeq(ops),
          type: 'update',
          item_id: itemId,
          payload: { topic: payload.topic, memo: payload.memo ?? null },
          client_timestamp: clientTimestamp
        };
        return ops;
      }

      ops.push({
        op_id: opId,
        user_id: userId,
        seq: nextSeq(ops),
        type: 'update',
        item_id: itemId,
        payload: { topic: payload.topic, memo: payload.memo ?? null },
        client_timestamp: clientTimestamp
      });
      return ops;
    }

    if (type === 'review') {
      var hasDelete = ops.some(function (o) { return o.item_id === itemId && o.type === 'delete'; });
      if (!hasDelete) {
        ops.push({
          op_id: opId,
          user_id: userId,
          seq: nextSeq(ops),
          type: 'review',
          item_id: itemId,
          payload: {},
          client_timestamp: clientTimestamp
        });
      }
      return ops;
    }

    if (type === 'delete') {
      var pendingCreate = ops.some(function (o) { return o.item_id === itemId && o.type === 'create'; });
      if (pendingCreate) {
        // Offset offline-created + offline-deleted item completely
        return ops.filter(function (o) { return o.item_id !== itemId; });
      }
      var withoutPriorUpdates = ops.filter(function (o) {
        return !(o.item_id === itemId && (o.type === 'update' || o.type === 'review'));
      });
      var alreadyDeleted = withoutPriorUpdates.some(function (o) {
        return o.item_id === itemId && o.type === 'delete';
      });
      if (!alreadyDeleted) {
        withoutPriorUpdates.push({
          op_id: opId,
          user_id: userId,
          seq: nextSeq(withoutPriorUpdates),
          type: 'delete',
          item_id: itemId,
          payload: {},
          client_timestamp: clientTimestamp
        });
      }
      return withoutPriorUpdates;
    }

    return ops;
  }

  var queueChain = Promise.resolve();

  function serialized(fn) {
    var next = queueChain.then(fn, fn);
    queueChain = next.catch(function () {});
    return next;
  }

  function enqueueOperation(userId, newOp) {
    if (!userId) return Promise.resolve([]);
    return serialized(async function () {
      var existing = await loadOutbox(userId);
      var compacted = compactOutbox(existing, userId, newOp);
      return replaceUserOutbox(userId, compacted);
    });
  }

  function removeOperationsByIds(userId, opIds) {
    if (!userId) return Promise.resolve([]);
    var removeSet = new Set(opIds || []);
    return serialized(async function () {
      var existing = await loadOutbox(userId);
      if (removeSet.size === 0) return existing;
      var remaining = existing.filter(function (o) { return !removeSet.has(o.op_id); });
      return replaceUserOutbox(userId, remaining);
    });
  }

  async function clearUserData(userId) {
    clearCachedUser();
    if (!userId) return;
    if (hasLocalStorage()) {
      try {
        localStorage.removeItem(LS_STATE_PREFIX + userId);
        localStorage.removeItem(LS_OUTBOX_PREFIX + userId);
      } catch (_e) {}
    }
    var db = await openDatabase();
    if (db) {
      try {
        var tx = db.transaction([STORE_USER_STATE, STORE_OUTBOX], 'readwrite');
        tx.objectStore(STORE_USER_STATE).delete(userId);
        var outboxStore = tx.objectStore(STORE_OUTBOX);
        var keys = await idbReq(outboxStore.index('by_user_id').getAllKeys(userId));
        for (var i = 0; i < keys.length; i++) {
          outboxStore.delete(keys[i]);
        }
        await idbTxDone(tx);
      } catch (_e) {}
    }
  }

  return {
    generateUuid: generateUuid,
    getCachedUser: getCachedUser,
    setCachedUser: setCachedUser,
    clearCachedUser: clearCachedUser,
    loadUserState: loadUserState,
    saveUserState: saveUserState,
    loadOutbox: loadOutbox,
    enqueueOperation: enqueueOperation,
    removeOperationsByIds: removeOperationsByIds,
    clearUserData: clearUserData,
    _compactOutbox: compactOutbox
  };
});
