// ==UserScript==
// @name         Draftmancer MTG 中文卡图与文本替换 (MTGCH)
// @namespace    https://github.com/claydeck/draftmancer-mtg-zh
// @version      1.0.0
// @description  通过 MTGCH (大学院废墟) v2 批量 API 将 draftmancer.com 上的万智牌卡图与 Alt 规则文本弹窗替换为简体中文（补全官方停印中文后的所有新系列）；支持双面牌、翻转牌、衍生品/关联卡、异画自动回退与 IndexedDB 本地缓存。
// @author       claydeck
// @license      MIT
// @homepageURL  https://github.com/claydeck/draftmancer-mtg-zh
// @supportURL   https://github.com/claydeck/draftmancer-mtg-zh/issues
// @match        https://draftmancer.com/*
// @connect      mtgch.com
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  // =========================================================================
  // 1. Constants & Settings
  // =========================================================================
  const API_BASE = 'https://mtgch.com/api/v2';
  const DB_NAME = 'draftmancer_mtgch_zhs_cache_v2';
  const DB_STORE = 'cards';

  const CACHE_TTL_OK_MS = 30 * 24 * 60 * 60 * 1000; // 30 days for valid entries
  const CACHE_TTL_EMPTY_MS = 3 * 24 * 60 * 60 * 1000; // 3 days for cards without Chinese data

  // Batch & Rate limit config:
  // A booster pack has ~14-15 cards -> 1 single batch request (~200ms) per pack!
  // MTGCH /api/v2/result allows 60 req/min/IP; 20 cards/req => up to 1,200 cards/min.
  const BATCH_SIZE = 20;
  const BATCH_DEBOUNCE_MS = 60;
  const MAX_CONCURRENT_HTTP = 2;
  const BURST_TOKENS = 4;
  const REFILL_PER_SEC = 0.85;

  // Draftmancer uses https://cards.scryfall.io/crop/(front|back)/a/b/<uuid>.webp?...
  // Match all full-card Scryfall sizes (excluding art/art_crop).
  const SCRYFALL_IMG_RE =
    /^https?:\/\/cards\.scryfall\.io\/(small|normal|large|png|border_crop|crop|thumb|grid|display)\/(front|back)\/[0-9a-f]\/[0-9a-f]\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(jpg|jpeg|png|webp)(?:\?.*)?$/i;

  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  const NON_CARD_IMG_SELECTOR = '.mana-symbol, .mana-icon, .split-icon, .split-left-icon, .wildcard-icon';

  const DEFAULT_SETTINGS = {
    enabled: true,
    translateAltText: true,
    allowFallback: true,
    quality: 'auto', // 'auto' | 'large'
    backquotePeek: true, // Hold ` (Backquote) to temporarily peek original image (does not conflict with Alt!)
  };

  function loadSettings() {
    try {
      const saved = GM_getValue('settings', null);
      if (saved && typeof saved === 'object') {
        return { ...DEFAULT_SETTINGS, ...saved };
      }
    } catch (_) {
      // ignore
    }
    return { ...DEFAULT_SETTINGS };
  }

  function saveSettings(next) {
    Object.assign(settings, next);
    try {
      GM_setValue('settings', { ...settings });
    } catch (_) {
      // ignore
    }
  }

  const settings = loadSettings();

  // =========================================================================
  // 2. IndexedDB + Memory Cache Layer
  // =========================================================================
  const memCache = new Map(); // scryfallId -> CacheRecord
  const cooldownUntil = new Map(); // scryfallId -> timestamp (transient failures only)

  let dbPromise = null;
  let cachedCount = 0;

  function openDB() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(DB_STORE)) {
          db.createObjectStore(DB_STORE, { keyPath: 'id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbPromise;
  }

  async function dbGetMany(ids) {
    const out = new Map();
    if (!ids.length) return out;
    try {
      const db = await openDB();
      await new Promise((resolve) => {
        const tx = db.transaction(DB_STORE, 'readonly');
        const store = tx.objectStore(DB_STORE);
        for (const id of ids) {
          const req = store.get(id);
          req.onsuccess = () => {
            if (req.result) out.set(id, req.result);
          };
        }
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
    } catch (_) {
      // ignore
    }
    return out;
  }

  async function dbPutMany(records) {
    if (!records.length) return;
    try {
      const db = await openDB();
      await new Promise((resolve) => {
        const tx = db.transaction(DB_STORE, 'readwrite');
        const store = tx.objectStore(DB_STORE);
        for (const rec of records) {
          store.put(rec);
        }
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
      refreshCacheCount();
    } catch (_) {
      // ignore
    }
  }

  async function dbClear() {
    memCache.clear();
    cooldownUntil.clear();
    try {
      const db = await openDB();
      await new Promise((resolve) => {
        const tx = db.transaction(DB_STORE, 'readwrite');
        tx.objectStore(DB_STORE).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
    } catch (_) {
      // ignore
    }
    cachedCount = 0;
    updateUIStats();
  }

  async function refreshCacheCount() {
    try {
      const db = await openDB();
      const count = await new Promise((resolve) => {
        const tx = db.transaction(DB_STORE, 'readonly');
        const req = tx.objectStore(DB_STORE).count();
        req.onsuccess = () => resolve(req.result || 0);
        req.onerror = () => resolve(cachedCount);
      });
      cachedCount = count;
      updateUIStats();
    } catch (_) {
      // ignore
    }
  }

  function isRecordFresh(rec) {
    if (!rec || !rec.updatedAt) return false;
    const age = Date.now() - rec.updatedAt;
    if (rec.status === 'ok') return age < CACHE_TTL_OK_MS;
    return age < CACHE_TTL_EMPTY_MS;
  }

  // =========================================================================
  // 3. Paced HTTP Client (GM_xmlhttpRequest) with 429 Auto-Retry
  // =========================================================================
  function gmGetJsonRaw(url) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'GET',
        url,
        headers: { Accept: 'application/json' },
        timeout: 20000,
        onload(res) {
          let json = null;
          try {
            json = res.responseText ? JSON.parse(res.responseText) : null;
          } catch (_) {
            json = null;
          }
          resolve({
            status: res.status,
            headers: res.responseHeaders || '',
            data: json,
          });
        },
        onerror(err) {
          reject(err || new Error('Network error'));
        },
        ontimeout() {
          reject(new Error('Request timeout'));
        },
      });
    });
  }

  function parseRetryAfterMs(rawHeaders) {
    if (!rawHeaders) return 0;
    const m = rawHeaders.match(/^retry-after:\s*(\d+)/im);
    if (!m) return 0;
    const sec = parseInt(m[1], 10);
    return Number.isFinite(sec) && sec > 0 ? sec * 1000 : 0;
  }

  let tokens = BURST_TOKENS;
  let lastRefill = Date.now();
  let activeHttp = 0;
  let globalBackoffUntil = 0;
  let consecutive429 = 0;
  let httpTimer = null;
  const httpQueue = []; // Array<{ url, priority, retries, resolve }>

  function refillTokens() {
    const now = Date.now();
    const elapsedSec = (now - lastRefill) / 1000;
    if (elapsedSec > 0) {
      tokens = Math.min(BURST_TOKENS, tokens + elapsedSec * REFILL_PER_SEC);
      lastRefill = now;
    }
  }

  function scheduleHttpDrain(delayMs) {
    if (httpTimer) return;
    httpTimer = setTimeout(() => {
      httpTimer = null;
      drainHttpQueue();
    }, Math.max(50, delayMs));
  }

  function drainHttpQueue() {
    updateUIStats();
    if (httpQueue.length === 0) return;

    const now = Date.now();
    if (now < globalBackoffUntil) {
      scheduleHttpDrain(globalBackoffUntil - now);
      return;
    }

    refillTokens();

    while (activeHttp < MAX_CONCURRENT_HTTP && tokens >= 1 && httpQueue.length > 0) {
      let bestIdx = 0;
      for (let i = 1; i < httpQueue.length; i++) {
        if (httpQueue[i].priority > httpQueue[bestIdx].priority) bestIdx = i;
      }
      const job = httpQueue.splice(bestIdx, 1)[0];
      tokens -= 1;
      activeHttp += 1;
      updateUIStats();

      gmGetJsonRaw(job.url)
        .then((res) => {
          if (res.status === 429 || res.status === 503) {
            consecutive429 += 1;
            const waitMs =
              parseRetryAfterMs(res.headers) ||
              Math.min(25000, 2500 * Math.pow(2, Math.min(consecutive429 - 1, 3)));
            globalBackoffUntil = Date.now() + waitMs;
            if (job.retries < 4) {
              job.retries += 1;
              httpQueue.push(job);
              scheduleHttpDrain(waitMs);
              return;
            }
          } else if (res.status >= 200 && res.status < 500) {
            consecutive429 = 0;
          }
          job.resolve(res);
        })
        .catch(() => {
          if (job.retries < 2) {
            job.retries += 1;
            httpQueue.push(job);
            scheduleHttpDrain(1500);
            return;
          }
          job.resolve({ status: 0, headers: '', data: null });
        })
        .finally(() => {
          activeHttp -= 1;
          updateUIStats();
          drainHttpQueue();
        });
    }

    if (httpQueue.length > 0 && activeHttp < MAX_CONCURRENT_HTTP) {
      const waitMs = Math.ceil(((1 - tokens) / REFILL_PER_SEC) * 1000);
      scheduleHttpDrain(waitMs);
    }
  }

  function pacedGetJson(url, priority = 50) {
    return new Promise((resolve) => {
      httpQueue.push({ url, priority, retries: 0, resolve });
      drainHttpQueue();
    });
  }

  // =========================================================================
  // 4. MTGCH Parsing (Images + Chinese Rules Text) & Batch Resolution
  // =========================================================================
  function pickUris(obj) {
    if (!obj || typeof obj !== 'object') return null;
    const small = obj.small || obj.normal || obj.large || null;
    const normal = obj.normal || obj.large || obj.small || null;
    const large = obj.large || obj.normal || obj.small || null;
    if (!small && !normal && !large) return null;
    return { small, normal, large };
  }

  function isZhsUrl(url) {
    return typeof url === 'string' && url.includes('/zhs/');
  }

  function extractFaceText(face) {
    if (!face || typeof face !== 'object') return null;
    const name = (face.name_atomic || face.name_zhs || '').trim();
    const typeLine = (face.type_line_atomic || face.type_line_zhs || '').trim();
    const oracleHtml = (face.oracle_text_atomic_html || face.oracle_text_zhs_html || '').trim();
    if (!name && !typeLine && !oracleHtml) return null;
    return { name, typeLine, oracleHtml };
  }

  function extractFacesFromResultItem(item) {
    if (!item || typeof item !== 'object') {
      return { front: null, back: null, face0Text: null, face1Text: null };
    }

    let front = pickUris(item.zhs_image_uris);
    if (!front && isZhsUrl(item.zhs_image_url)) {
      front = { small: item.zhs_image_url, normal: item.zhs_image_url, large: item.zhs_image_url };
    }
    const face0Text = extractFaceText(item);

    let back = null;
    let face1Text = null;
    if (Array.isArray(item.other_faces) && item.other_faces.length > 0) {
      const f1 = item.other_faces[0];
      if (f1) {
        back = pickUris(f1.zhs_image_uris);
        if (!back && isZhsUrl(f1.zhs_image_url)) {
          back = { small: f1.zhs_image_url, normal: f1.zhs_image_url, large: f1.zhs_image_url };
        }
        face1Text = extractFaceText(f1);
      }
    }

    return { front, back, face0Text, face1Text };
  }

  function findZhsInVersions(versions, isDfc) {
    let fallbackFront = null;
    let fallbackBack = null;
    if (!Array.isArray(versions)) return { fallbackFront, fallbackBack };

    for (const v of versions) {
      if (!v || !v.has_zhs_image) continue;
      if (!fallbackFront && v.image_uris) {
        const c = v.image_uris.normal || v.image_uris.large || v.image_uris.small;
        if (isZhsUrl(c)) fallbackFront = pickUris(v.image_uris);
      }
      if (isDfc && !fallbackBack && v.back_image_uris) {
        const c = v.back_image_uris.normal || v.back_image_uris.large || v.back_image_uris.small;
        if (isZhsUrl(c)) fallbackBack = pickUris(v.back_image_uris);
      }
      if (fallbackFront && (!isDfc || fallbackBack)) break;
    }

    return { fallbackFront, fallbackBack };
  }

  async function fetchSingleCardFallback(scryfallId, priority) {
    const url = `${API_BASE}/card?scryfall_id=${encodeURIComponent(scryfallId)}&view=1`;
    const res = await pacedGetJson(url, priority);

    if (res.status === 404 || res.status === 422) {
      return {
        id: scryfallId,
        status: 'not_found',
        exactFront: null,
        exactBack: null,
        fallbackFront: null,
        fallbackBack: null,
        face0Text: null,
        face1Text: null,
        cardName: '',
        updatedAt: Date.now(),
      };
    }

    if (res.status !== 200 || !res.data || typeof res.data !== 'object') {
      cooldownUntil.set(scryfallId, Date.now() + 15000);
      return null;
    }

    const data = res.data;
    const isDfc = Boolean(data.is_dfc) || (Array.isArray(data.faces) && data.faces.length > 1);
    const f0 = Array.isArray(data.faces) ? data.faces[0] : null;
    const f1 = Array.isArray(data.faces) ? data.faces[1] : null;
    const exactFront = f0 ? pickUris(f0.zhs_image_uris) : null;
    const exactBack = f1 ? pickUris(f1.zhs_image_uris) : null;
    const face0Text = extractFaceText(f0);
    const face1Text = extractFaceText(f1);
    let { fallbackFront, fallbackBack } = findZhsInVersions(data.versions, isDfc);

    if (!exactFront && !fallbackFront && data.oracle_id && data.versions_total > (data.versions?.length || 0)) {
      const vRes = await pacedGetJson(`${API_BASE}/versions?oracle_id=${encodeURIComponent(data.oracle_id)}`, priority);
      if (vRes.status === 200 && Array.isArray(vRes.data)) {
        const extra = findZhsInVersions(vRes.data, isDfc);
        if (!fallbackFront && extra.fallbackFront) fallbackFront = extra.fallbackFront;
        if (!fallbackBack && extra.fallbackBack) fallbackBack = extra.fallbackBack;
      }
    }

    const hasAny = Boolean(exactFront || exactBack || fallbackFront || fallbackBack || face0Text || face1Text);
    return {
      id: scryfallId,
      status: hasAny ? 'ok' : 'none',
      exactFront,
      exactBack,
      fallbackFront,
      fallbackBack,
      face0Text,
      face1Text,
      cardName: data.primary_name || face0Text?.name || f0?.name || '',
      updatedAt: Date.now(),
    };
  }

  // Batch collector & synchronous deduplication
  const inFlightIds = new Set();
  const pendingHigh = new Set();
  const pendingLow = new Set();
  let batchDebounceTimer = null;

  function enqueueCardId(scryfallId, highPriority) {
    if (!UUID_RE.test(scryfallId)) return;
    if (isRecordFresh(memCache.get(scryfallId))) return;
    const cd = cooldownUntil.get(scryfallId);
    if (cd && Date.now() < cd) return;

    if (inFlightIds.has(scryfallId)) {
      if (highPriority && pendingLow.has(scryfallId)) {
        pendingLow.delete(scryfallId);
        pendingHigh.add(scryfallId);
      }
      return;
    }

    inFlightIds.add(scryfallId);
    if (highPriority) {
      pendingHigh.add(scryfallId);
    } else {
      pendingLow.add(scryfallId);
    }

    updateUIStats();

    if (pendingHigh.size + pendingLow.size >= BATCH_SIZE) {
      if (batchDebounceTimer) {
        clearTimeout(batchDebounceTimer);
        batchDebounceTimer = null;
      }
      flushPendingIds();
    } else if (!batchDebounceTimer) {
      batchDebounceTimer = setTimeout(() => {
        batchDebounceTimer = null;
        flushPendingIds();
      }, BATCH_DEBOUNCE_MS);
    }
  }

  async function flushPendingIds() {
    if (pendingHigh.size === 0 && pendingLow.size === 0) return;

    const highList = Array.from(pendingHigh);
    const lowList = Array.from(pendingLow);
    pendingHigh.clear();
    pendingLow.clear();

    const ordered = [...highList, ...lowList];
    const highSet = new Set(highList);

    const storedMap = await dbGetMany(ordered);
    const needFetchHigh = [];
    const needFetchLow = [];

    for (const id of ordered) {
      const rec = storedMap.get(id);
      if (isRecordFresh(rec)) {
        memCache.set(id, rec);
        inFlightIds.delete(id);
        applyRecordToMatchingElements(id, rec);
      } else if (highSet.has(id)) {
        needFetchHigh.push(id);
      } else {
        needFetchLow.push(id);
      }
    }

    updateUIStats();

    const chunks = [];
    for (let i = 0; i < needFetchHigh.length; i += BATCH_SIZE) {
      chunks.push({ ids: needFetchHigh.slice(i, i + BATCH_SIZE), priority: 90 });
    }
    for (let i = 0; i < needFetchLow.length; i += BATCH_SIZE) {
      chunks.push({ ids: needFetchLow.slice(i, i + BATCH_SIZE), priority: 50 });
    }

    for (const chunk of chunks) {
      fetchBatchFromMTGCH(chunk.ids, chunk.priority);
    }
  }

  async function fetchBatchFromMTGCH(ids, priority) {
    if (!ids.length) return;
    const recordsToSave = [];

    try {
      const q = ids.map((id) => `scryfall_id:${id}`).join(' OR ');
      const url = `${API_BASE}/result?q=${encodeURIComponent(q)}&include_extras=true&unique=id&view=1&page_size=50`;
      const res = await pacedGetJson(url, priority);

      if (res.status !== 200 || !res.data || !Array.isArray(res.data.items)) {
        console.warn(`[Draftmancer MTGCH] Batch query returned HTTP ${res.status}; falling back per-card.`);
        for (const id of ids) {
          const rec = await fetchSingleCardFallback(id, priority);
          if (rec) {
            memCache.set(id, rec);
            recordsToSave.push(rec);
            applyRecordToMatchingElements(id, rec);
          }
          inFlightIds.delete(id);
        }
        await dbPutMany(recordsToSave);
        updateUIStats();
        return;
      }

      const byId = new Map();
      for (const item of res.data.items) {
        if (item && typeof item.id === 'string') {
          byId.set(item.id.toLowerCase(), item);
        }
      }

      const draftById = new Map();
      const missingIds = [];
      const oracleFallbackNeeded = new Map(); // oracleId -> Set<scryfallId>

      for (const id of ids) {
        const item = byId.get(id);
        if (!item) {
          missingIds.push(id);
          continue;
        }

        const isDfc = Boolean(item.is_double_faced) || (Array.isArray(item.other_faces) && item.other_faces.length > 0);
        const { front: exactFront, back: exactBack, face0Text, face1Text } = extractFacesFromResultItem(item);
        const oracleId = typeof item.oracle_id === 'string' ? item.oracle_id.toLowerCase() : '';

        const draft = {
          id,
          oracleId,
          isDfc,
          exactFront,
          exactBack,
          fallbackFront: null,
          fallbackBack: null,
          face0Text,
          face1Text,
          cardName: face0Text?.name || item.name || '',
        };
        draftById.set(id, draft);

        // Apply immediately if exact printing already has Chinese face image(s)
        if (exactFront && (!isDfc || exactBack)) {
          const rec = {
            id,
            status: 'ok',
            exactFront,
            exactBack,
            fallbackFront: null,
            fallbackBack: null,
            face0Text,
            face1Text,
            cardName: draft.cardName,
            updatedAt: Date.now(),
          };
          memCache.set(id, rec);
          recordsToSave.push(rec);
          inFlightIds.delete(id);
          applyRecordToMatchingElements(id, rec);
          draftById.delete(id);
        } else if (oracleId && UUID_RE.test(oracleId)) {
          if (!oracleFallbackNeeded.has(oracleId)) {
            oracleFallbackNeeded.set(oracleId, new Set());
          }
          oracleFallbackNeeded.get(oracleId).add(id);
        }
      }

      // Step 2: Single batched oracle_id fallback for cards missing exact-printing Chinese image
      if (oracleFallbackNeeded.size > 0) {
        const oracleIds = Array.from(oracleFallbackNeeded.keys());
        const oq = oracleIds.map((oid) => `oracle_id:${oid}`).join(' OR ');
        const fallbackUrl = `${API_BASE}/result?q=${encodeURIComponent(oq)}&include_extras=true&unique=oracle_id&prefer=default,chinese&view=1&page_size=50`;
        const fRes = await pacedGetJson(fallbackUrl, priority);

        if (fRes.status === 200 && fRes.data && Array.isArray(fRes.data.items)) {
          for (const item of fRes.data.items) {
            if (!item || typeof item.oracle_id !== 'string') continue;
            const targetIds = oracleFallbackNeeded.get(item.oracle_id.toLowerCase());
            if (!targetIds) continue;
            const { front, back, face0Text, face1Text } = extractFacesFromResultItem(item);
            for (const tid of targetIds) {
              const draft = draftById.get(tid);
              if (!draft) continue;
              if (!draft.fallbackFront && front) draft.fallbackFront = front;
              if (!draft.fallbackBack && back) draft.fallbackBack = back;
              if (!draft.face0Text && face0Text) draft.face0Text = face0Text;
              if (!draft.face1Text && face1Text) draft.face1Text = face1Text;
            }
          }
        }
      }

      // Finalize remaining drafts
      for (const [id, draft] of draftById.entries()) {
        const hasAny = Boolean(
          draft.exactFront || draft.exactBack || draft.fallbackFront || draft.fallbackBack || draft.face0Text || draft.face1Text
        );
        const rec = {
          id,
          status: hasAny ? 'ok' : 'none',
          exactFront: draft.exactFront,
          exactBack: draft.exactBack,
          fallbackFront: draft.fallbackFront,
          fallbackBack: draft.fallbackBack,
          face0Text: draft.face0Text,
          face1Text: draft.face1Text,
          cardName: draft.cardName,
          updatedAt: Date.now(),
        };
        memCache.set(id, rec);
        recordsToSave.push(rec);
        inFlightIds.delete(id);
        applyRecordToMatchingElements(id, rec);
      }

      // Step 3: For IDs not returned by /api/v2/result (e.g. official ZHS Scryfall UUIDs or extras), check /api/v2/card
      for (const id of missingIds) {
        const rec = await fetchSingleCardFallback(id, priority);
        if (rec) {
          memCache.set(id, rec);
          recordsToSave.push(rec);
          applyRecordToMatchingElements(id, rec);
        }
        inFlightIds.delete(id);
      }

      await dbPutMany(recordsToSave);
    } catch (err) {
      console.warn('[Draftmancer MTGCH] Batch error:', err);
      for (const id of ids) {
        if (inFlightIds.has(id)) {
          cooldownUntil.set(id, Date.now() + 10000);
          inFlightIds.delete(id);
        }
      }
    } finally {
      updateUIStats();
    }
  }

  // =========================================================================
  // 5. Image Inspection & Replacement
  // =========================================================================
  let isBackquotePeeking = false;
  let replacedOnPage = 0;
  let totalCardsOnPage = 0;

  function parseScryfallUrl(url) {
    if (!url || typeof url !== 'string') return null;
    const m = url.match(SCRYFALL_IMG_RE);
    if (!m) return null;
    return {
      size: m[1].toLowerCase(),
      side: m[2].toLowerCase(), // 'front' | 'back'
      id: m[3].toLowerCase(),
    };
  }

  function selectChineseUrl(rec, side, origSize, isZoomPopup) {
    if (!rec || rec.status !== 'ok') return null;
    const exactUris = side === 'back' ? rec.exactBack : rec.exactFront;
    const fallbackUris = side === 'back' ? rec.fallbackBack : rec.fallbackFront;
    const uris = exactUris || (settings.allowFallback ? fallbackUris : null);
    if (!uris) return null;

    if (settings.quality === 'large' || isZoomPopup) {
      return uris.large || uris.normal || uris.small;
    }
    if (origSize === 'small' || origSize === 'thumb') return uris.small || uris.normal || uris.large;
    if (origSize === 'large' || origSize === 'png') {
      return uris.large || uris.normal || uris.small;
    }
    return uris.normal || uris.large || uris.small;
  }

  function isZoomPopupImg(img) {
    return Boolean(img.closest && img.closest('.card-popup'));
  }

  function isHighPriorityImg(img) {
    if (img.closest && img.closest('.card-popup, .booster, .booster-card')) return true;
    const rect = img.getBoundingClientRect();
    return rect.width > 0 && rect.top < window.innerHeight + 250 && rect.bottom > -250;
  }

  function attachErrorFallback(img) {
    if (img.dataset.mtgchErrBound === '1') return;
    img.dataset.mtgchErrBound = '1';
    img.addEventListener('error', () => {
      const applied = img.dataset.mtgchAppliedSrc;
      const orig = img.dataset.mtgchOrigSrc;
      if (applied && orig && img.src === applied) {
        img.dataset.mtgchFailedSrc = applied;
        img.src = orig;
        recountReplaced();
      }
    });
  }

  function applyRecordToImg(img, rec) {
    if (!img || !img.isConnected) return;
    const origSrc = img.dataset.mtgchOrigSrc;
    if (!origSrc) return;

    const side = img.dataset.mtgchSide || 'front';
    const origSize = img.dataset.mtgchSize || 'crop';
    const zhUrl = selectChineseUrl(rec, side, origSize, isZoomPopupImg(img));

    if (!zhUrl || img.dataset.mtgchFailedSrc === zhUrl) {
      if (img.src !== origSrc) img.src = origSrc;
      delete img.dataset.mtgchAppliedSrc;
      return;
    }

    if (!settings.enabled || isBackquotePeeking) {
      if (img.src !== origSrc) img.src = origSrc;
      return;
    }

    attachErrorFallback(img);
    img.referrerPolicy = 'no-referrer';
    img.dataset.mtgchAppliedSrc = zhUrl;
    if (img.src !== zhUrl) {
      img.src = zhUrl;
    }
  }

  function processImg(img) {
    if (!img || img.tagName !== 'IMG') return;
    if (img.matches && img.matches(NON_CARD_IMG_SELECTOR)) return;

    const currentSrc = img.getAttribute('src') || img.src || '';
    const appliedSrc = img.dataset.mtgchAppliedSrc || '';
    const storedOrigSrc = img.dataset.mtgchOrigSrc || '';

    // Already showing our applied Chinese image
    if (appliedSrc && (currentSrc === appliedSrc || img.src === appliedSrc)) {
      if (!settings.enabled || isBackquotePeeking) {
        if (storedOrigSrc) img.src = storedOrigSrc;
      }
      return;
    }

    const parsed = parseScryfallUrl(currentSrc);
    if (!parsed) {
      if (storedOrigSrc && currentSrc !== storedOrigSrc) {
        delete img.dataset.mtgchOrigSrc;
        delete img.dataset.mtgchCardId;
        delete img.dataset.mtgchSide;
        delete img.dataset.mtgchSize;
        delete img.dataset.mtgchAppliedSrc;
        delete img.dataset.mtgchFailedSrc;
      }
      return;
    }

    // Track original Scryfall metadata (also used by Alt CardText translation!)
    if (storedOrigSrc !== currentSrc) {
      img.dataset.mtgchOrigSrc = currentSrc;
      img.dataset.mtgchCardId = parsed.id;
      img.dataset.mtgchSide = parsed.side;
      img.dataset.mtgchSize = parsed.size;
      delete img.dataset.mtgchAppliedSrc;
      delete img.dataset.mtgchFailedSrc;
    }

    if (!settings.enabled || isBackquotePeeking) return;

    const mem = memCache.get(parsed.id);
    if (isRecordFresh(mem)) {
      applyRecordToImg(img, mem);
      return;
    }

    enqueueCardId(parsed.id, isHighPriorityImg(img));
  }

  // =========================================================================
  // 6. Draftmancer Native Alt-Key CardText (.card-text-container) Translation
  // =========================================================================
  function symbolToScryfallCode(token) {
    const inner = token.replace(/^\{|\}$/g, '').trim().toUpperCase();
    if (inner === '1/2') return 'HALF';
    return inner.replace(/\//g, '');
  }

  function appendTextWithReminder(parent, text) {
    // Wrap fullwidth parenthetical reminder text （...） in Draftmancer's .oracle-reminder span
    const re = /(（[^）]*）)/g;
    let last = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      if (m.index > last) {
        parent.appendChild(document.createTextNode(text.slice(last, m.index)));
      }
      const span = document.createElement('span');
      span.className = 'oracle-reminder';
      span.textContent = m[1];
      parent.appendChild(span);
      last = re.lastIndex;
    }
    if (last < text.length) {
      parent.appendChild(document.createTextNode(text.slice(last)));
    }
  }

  function buildOracleFragmentFromMtgchHtml(oracleHtml) {
    const frag = document.createDocumentFragment();
    if (!oracleHtml) return frag;

    const doc = new DOMParser().parseFromString(`<div>${oracleHtml}</div>`, 'text/html');
    const root = doc.body.firstElementChild;
    if (!root) return frag;

    const paragraphs = root.querySelectorAll('p');
    const blocks = paragraphs.length > 0 ? Array.from(paragraphs) : [root];

    for (const block of blocks) {
      const lineDiv = document.createElement('div');
      for (const child of Array.from(block.childNodes)) {
        if (child.nodeType === Node.TEXT_NODE) {
          appendTextWithReminder(lineDiv, child.textContent || '');
        } else if (child.nodeType === Node.ELEMENT_NODE) {
          if (child.classList && child.classList.contains('chromana')) {
            const sym = (child.textContent || '').trim();
            const code = symbolToScryfallCode(sym);
            if (code) {
              const symImg = document.createElement('img');
              symImg.className = 'mana-symbol';
              symImg.alt = sym;
              symImg.src = `https://svgs.scryfall.io/card-symbols/${encodeURIComponent(code)}.svg`;
              lineDiv.appendChild(symImg);
            } else {
              lineDiv.appendChild(document.createTextNode(sym));
            }
          } else {
            appendTextWithReminder(lineDiv, child.textContent || '');
          }
        }
      }
      if (lineDiv.childNodes.length > 0) {
        frag.appendChild(lineDiv);
      }
    }

    return frag;
  }

  function resolveCardContextForTextBox(textBox) {
    // CardText and <img> are siblings inside <clazy-load> (.loaded / .flip-front / .flip-back / .card-individual-image)
    // or inside .carousel-item.related-card.
    const slot = textBox.closest('.card-individual-image, .flip-front, .flip-back, .related-card, .loaded');
    let img = slot ? slot.querySelector('img[data-mtgch-card-id]') : null;
    if (!img && slot) {
      // Fallback: maybe img hasn't been processed yet
      const candidate = slot.querySelector('img:not(.mana-symbol):not(.mana-icon)');
      if (candidate) {
        processImg(candidate);
        if (candidate.dataset.mtgchCardId) img = candidate;
      }
    }
    if (!img) {
      const cardRoot = textBox.closest('.card-image, .card');
      img = cardRoot ? cardRoot.querySelector('img[data-mtgch-card-id]') : null;
    }
    if (!img || !img.dataset.mtgchCardId) return null;

    const id = img.dataset.mtgchCardId;
    let faceIdx = img.dataset.mtgchSide === 'back' ? 1 : 0;

    // Special case from Draftmancer CardImage.vue: .fixed-layout.layout-flip renders two
    // .card-individual-image elements with the same Scryfall ID (index 0 = top face, index 1 = flipped face).
    const flipLayout = textBox.closest('.fixed-layout.layout-flip');
    if (flipLayout) {
      const individual = textBox.closest('.card-individual-image');
      if (individual) {
        const siblings = Array.from(flipLayout.querySelectorAll(':scope > .card-individual-image'));
        const idx = siblings.indexOf(individual);
        if (idx === 1) faceIdx = 1;
      }
    }

    return { id, faceIdx };
  }

  function restoreCardTextBox(textBox) {
    if (!textBox || !textBox.dataset.mtgchTextTranslated) return;
    const nameEl = textBox.querySelector('.card-name');
    const typeEl = textBox.querySelector('.card-type');
    const oracleEl = textBox.querySelector('.card-oracle');

    if (nameEl && nameEl.dataset.mtgchOrigText !== undefined) {
      nameEl.textContent = nameEl.dataset.mtgchOrigText;
    }
    if (typeEl && typeEl.dataset.mtgchOrigText !== undefined) {
      typeEl.textContent = typeEl.dataset.mtgchOrigText;
    }
    if (oracleEl && oracleEl.dataset.mtgchOrigHtml !== undefined) {
      oracleEl.innerHTML = oracleEl.dataset.mtgchOrigHtml;
    }
    delete textBox.dataset.mtgchTextTranslated;
  }

  function translateCardTextBox(textBox) {
    if (!textBox || !textBox.isConnected) return;
    if (!settings.enabled || !settings.translateAltText || isBackquotePeeking) {
      restoreCardTextBox(textBox);
      return;
    }

    const ctx = resolveCardContextForTextBox(textBox);
    if (!ctx) return;

    const rec = memCache.get(ctx.id);
    if (!isRecordFresh(rec)) {
      enqueueCardId(ctx.id, true);
      return;
    }

    const faceText = ctx.faceIdx === 1 ? rec.face1Text || rec.face0Text : rec.face0Text;
    if (!faceText) return;

    const sig = `${ctx.id}:${ctx.faceIdx}`;
    if (textBox.dataset.mtgchTextTranslated === sig) return;

    const nameEl = textBox.querySelector('.card-name');
    const typeEl = textBox.querySelector('.card-type');
    const oracleEl = textBox.querySelector('.card-oracle');

    if (nameEl && faceText.name) {
      if (nameEl.dataset.mtgchOrigText === undefined) {
        nameEl.dataset.mtgchOrigText = nameEl.textContent || '';
      }
      nameEl.textContent = faceText.name;
    }

    if (typeEl && faceText.typeLine) {
      if (typeEl.dataset.mtgchOrigText === undefined) {
        typeEl.dataset.mtgchOrigText = typeEl.textContent || '';
      }
      typeEl.textContent = faceText.typeLine;
    }

    if (oracleEl && faceText.oracleHtml) {
      if (oracleEl.dataset.mtgchOrigHtml === undefined) {
        oracleEl.dataset.mtgchOrigHtml = oracleEl.innerHTML;
      }
      oracleEl.replaceChildren(buildOracleFragmentFromMtgchHtml(faceText.oracleHtml));
    }

    textBox.dataset.mtgchTextTranslated = sig;
  }

  function scanAllCardTextBoxes() {
    const boxes = document.querySelectorAll('.card-text-container .card-text');
    for (const box of boxes) {
      translateCardTextBox(box);
    }
  }

  function applyRecordToMatchingElements(scryfallId, rec) {
    const imgs = document.querySelectorAll(`img[data-mtgch-card-id="${scryfallId}"]`);
    for (const img of imgs) {
      applyRecordToImg(img, rec);
    }
    if (settings.translateAltText) {
      scanAllCardTextBoxes();
    }
    recountReplaced();
  }

  function scanAllImages() {
    const imgs = document.querySelectorAll('img');
    for (const img of imgs) {
      processImg(img);
    }
    scanAllCardTextBoxes();
    recountReplaced();
  }

  function reapplyAllTrackedElements() {
    const imgs = document.querySelectorAll('img[data-mtgch-orig-src]');
    for (const img of imgs) {
      const orig = img.dataset.mtgchOrigSrc;
      const id = img.dataset.mtgchCardId;
      if (!orig || !id) continue;

      if (!settings.enabled || isBackquotePeeking) {
        if (img.src !== orig) img.src = orig;
        continue;
      }

      const mem = memCache.get(id);
      if (isRecordFresh(mem)) {
        applyRecordToImg(img, mem);
      } else {
        enqueueCardId(id, isHighPriorityImg(img));
      }
    }
    scanAllCardTextBoxes();
    recountReplaced();
  }

  let recountTimer = null;
  function recountReplaced() {
    if (recountTimer) return;
    recountTimer = setTimeout(() => {
      recountTimer = null;
      const tracked = document.querySelectorAll('img[data-mtgch-orig-src]');
      let replaced = 0;
      for (const img of tracked) {
        if (img.dataset.mtgchAppliedSrc && img.src === img.dataset.mtgchAppliedSrc) {
          replaced += 1;
        }
      }
      totalCardsOnPage = tracked.length;
      replacedOnPage = replaced;
      updateUIStats();
    }, 120);
  }

  // =========================================================================
  // 7. DOM MutationObserver, Safety Sweep & Backquote Peek Shortcut
  // =========================================================================
  const domObserver = new MutationObserver((mutations) => {
    let sawCardText = false;
    for (const m of mutations) {
      if (m.type === 'attributes' && m.target && m.target.tagName === 'IMG') {
        processImg(m.target);
      } else if (m.type === 'childList') {
        for (const node of m.addedNodes) {
          if (node.nodeType !== Node.ELEMENT_NODE) continue;
          if (node.tagName === 'IMG') {
            processImg(node);
          } else {
            if (node.classList && (node.classList.contains('card-text') || node.classList.contains('card-text-container'))) {
              sawCardText = true;
            }
            if (node.querySelectorAll) {
              const imgs = node.querySelectorAll('img');
              for (const img of imgs) processImg(img);
              if (!sawCardText && node.querySelector('.card-text-container .card-text')) {
                sawCardText = true;
              }
            }
          }
        }
      }
    }
    if (sawCardText) scanAllCardTextBoxes();
    recountReplaced();
  });

  function isEditableTarget(el) {
    if (!el) return false;
    const tag = el.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
  }

  function setupBackquotePeek() {
    window.addEventListener('keydown', (e) => {
      if (!settings.backquotePeek || !settings.enabled) return;
      if (isEditableTarget(e.target)) return;
      if (e.code === 'Backquote' && !e.ctrlKey && !e.metaKey && !e.altKey && !isBackquotePeeking) {
        isBackquotePeeking = true;
        reapplyAllTrackedElements();
        updateUIStats();
      }
    });

    const endPeek = () => {
      if (!isBackquotePeeking) return;
      isBackquotePeeking = false;
      reapplyAllTrackedElements();
      updateUIStats();
    };

    window.addEventListener('keyup', (e) => {
      if (e.code === 'Backquote') endPeek();
    });
    window.addEventListener('blur', endPeek);
  }

  // Lightweight periodic sweep to catch any async Vue clazy-load or language changes
  function startSafetySweep() {
    setInterval(() => {
      if (!settings.enabled || isBackquotePeeking) return;
      const imgs = document.querySelectorAll('img[src*="cards.scryfall.io"]');
      for (const img of imgs) {
        processImg(img);
      }
      if (settings.translateAltText) {
        scanAllCardTextBoxes();
      }
    }, 1200);
  }

  // =========================================================================
  // 8. Compact Floating Control Panel (Shadow DOM isolated)
  // =========================================================================
  let uiRefs = null;

  function createFloatingUI() {
    const host = document.createElement('div');
    host.id = 'draftmancer-mtgch-ui-host';
    host.style.cssText =
      'position:fixed;right:14px;bottom:14px;z-index:2147483640;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;';
    document.body.appendChild(host);

    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `
      <style>
        * { box-sizing: border-box; }
        .wrap { position: relative; display: flex; flex-direction: column; align-items: flex-end; gap: 8px; }
        .fab {
          display: inline-flex; align-items: center; gap: 6px;
          height: 34px; padding: 0 12px; border-radius: 999px;
          border: 1px solid rgba(255,255,255,0.18);
          background: rgba(20, 24, 34, 0.88); color: #f3f5f8;
          font-size: 12px; font-weight: 600; cursor: pointer;
          box-shadow: 0 4px 16px rgba(0,0,0,0.35);
          backdrop-filter: blur(8px);
          transition: transform .12s ease, background .15s ease;
          user-select: none;
        }
        .fab:hover { background: rgba(30, 36, 52, 0.96); transform: translateY(-1px); }
        .dot { width: 8px; height: 8px; border-radius: 50%; background: #34d399; flex-shrink: 0; }
        .dot.off { background: #94a3b8; }
        .dot.peek { background: #fbbf24; }
        .badge {
          display: none; padding: 1px 6px; border-radius: 999px;
          background: #2563eb; color: #fff; font-size: 11px; font-weight: 600;
        }
        .badge.show { display: inline-block; }

        .panel {
          display: none; width: 292px; padding: 14px;
          border-radius: 12px;
          border: 1px solid rgba(255,255,255,0.14);
          background: rgba(17, 21, 30, 0.96); color: #e5e7eb;
          box-shadow: 0 12px 32px rgba(0,0,0,0.5);
          backdrop-filter: blur(12px);
          font-size: 12px; line-height: 1.4;
        }
        .panel.open { display: block; }
        .title {
          display: flex; justify-content: space-between; align-items: center;
          margin-bottom: 10px; padding-bottom: 8px;
          border-bottom: 1px solid rgba(255,255,255,0.1);
          font-size: 13px; font-weight: 700; color: #fff;
        }
        .title small { font-weight: 400; color: #94a3b8; font-size: 11px; }
        .row {
          display: flex; justify-content: space-between; align-items: center;
          padding: 6px 0; gap: 8px;
        }
        .row label { color: #d1d5db; cursor: pointer; }
        input[type="checkbox"] { width: 15px; height: 15px; accent-color: #34d399; cursor: pointer; }
        select {
          background: #1f2937; color: #f3f4f6;
          border: 1px solid rgba(255,255,255,0.16); border-radius: 6px;
          padding: 3px 6px; font-size: 12px; outline: none;
        }
        .stats {
          margin: 8px 0 10px; padding: 8px; border-radius: 8px;
          background: rgba(255,255,255,0.05); color: #cbd5e1;
          display: grid; grid-template-columns: repeat(3, 1fr); gap: 4px; text-align: center;
        }
        .stats b { display: block; font-size: 13px; color: #fff; }
        .stats span { font-size: 10px; color: #94a3b8; }
        .actions { display: flex; gap: 8px; }
        .btn {
          flex: 1; padding: 6px 8px; border-radius: 7px; border: 1px solid rgba(255,255,255,0.14);
          background: rgba(255,255,255,0.07); color: #f3f4f6;
          font-size: 12px; cursor: pointer; transition: background .12s ease;
        }
        .btn:hover { background: rgba(255,255,255,0.15); }
        .btn.danger { color: #fca5a5; border-color: rgba(248,113,113,0.3); }
        .btn.danger:hover { background: rgba(248,113,113,0.15); }
        .hint { margin-top: 8px; font-size: 11px; color: #94a3b8; }
        kbd {
          padding: 1px 4px; border-radius: 3px;
          background: rgba(255,255,255,0.12); color: #f3f4f6;
          font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px;
        }
      </style>
      <div class="wrap">
        <div class="panel" id="panel">
          <div class="title">
            <span>Draftmancer 中文卡图</span>
            <small>v1.0.0 · MTGCH</small>
          </div>

          <div class="row">
            <label for="opt-enabled">启用中文卡图替换</label>
            <input type="checkbox" id="opt-enabled" />
          </div>

          <div class="row">
            <label for="opt-alt-text" title="按住 Alt 查看 Draftmancer 规则文本弹窗时自动翻译为中文">汉化 Alt 规则文本弹窗</label>
            <input type="checkbox" id="opt-alt-text" />
          </div>

          <div class="row">
            <label for="opt-fallback" title="当该印刷版本无中文卡图时，自动使用同牌其他有中文卡图的版本">无中文版自动回退异画</label>
            <input type="checkbox" id="opt-fallback" />
          </div>

          <div class="row">
            <label for="opt-quality">卡图清晰度</label>
            <select id="opt-quality">
              <option value="auto">标准 + 放大高清 (推荐)</option>
              <option value="large">全部强制高清 (large)</option>
            </select>
          </div>

          <div class="row">
            <label for="opt-peek">按住 <kbd>\`</kbd> 键临时看原图</label>
            <input type="checkbox" id="opt-peek" />
          </div>

          <div class="stats">
            <div><b id="st-replaced">0/0</b><span>本页已替换</span></div>
            <div><b id="st-cached">0</b><span>本地已缓存</span></div>
            <div><b id="st-queue">0</b><span>查询中</span></div>
          </div>

          <div class="actions">
            <button class="btn" id="btn-rescan">重新扫描</button>
            <button class="btn danger" id="btn-clear">清空缓存</button>
          </div>

          <div class="hint">右键/中键放大自动用高清图；按住 <kbd>Alt</kbd> 看中文纯文本；按住 <kbd>\`</kbd> 看英文原图。</div>
        </div>

        <button class="fab" id="fab" title="点击打开 Draftmancer 中文卡图设置">
          <span class="dot" id="fab-dot"></span>
          <span id="fab-label">中</span>
          <span class="badge" id="fab-badge">0</span>
        </button>
      </div>
    `;

    const $ = (id) => shadow.getElementById(id);
    const panel = $('panel');
    const fab = $('fab');
    const optEnabled = $('opt-enabled');
    const optAltText = $('opt-alt-text');
    const optFallback = $('opt-fallback');
    const optQuality = $('opt-quality');
    const optPeek = $('opt-peek');

    optEnabled.checked = settings.enabled;
    optAltText.checked = settings.translateAltText;
    optFallback.checked = settings.allowFallback;
    optQuality.value = settings.quality;
    optPeek.checked = settings.backquotePeek;

    fab.addEventListener('click', () => {
      panel.classList.toggle('open');
      if (panel.classList.contains('open')) refreshCacheCount();
    });

    optEnabled.addEventListener('change', () => {
      saveSettings({ enabled: optEnabled.checked });
      reapplyAllTrackedElements();
      if (settings.enabled) scanAllImages();
      updateUIStats();
    });

    optAltText.addEventListener('change', () => {
      saveSettings({ translateAltText: optAltText.checked });
      scanAllCardTextBoxes();
    });

    optFallback.addEventListener('change', () => {
      saveSettings({ allowFallback: optFallback.checked });
      reapplyAllTrackedElements();
    });

    optQuality.addEventListener('change', () => {
      saveSettings({ quality: optQuality.value });
      reapplyAllTrackedElements();
    });

    optPeek.addEventListener('change', () => {
      saveSettings({ backquotePeek: optPeek.checked });
      if (!settings.backquotePeek && isBackquotePeeking) {
        isBackquotePeeking = false;
        reapplyAllTrackedElements();
      }
      updateUIStats();
    });

    $('btn-rescan').addEventListener('click', () => {
      cooldownUntil.clear();
      scanAllImages();
    });

    $('btn-clear').addEventListener('click', async () => {
      await dbClear();
      const imgs = document.querySelectorAll('img[data-mtgch-orig-src]');
      for (const img of imgs) {
        const orig = img.dataset.mtgchOrigSrc;
        delete img.dataset.mtgchAppliedSrc;
        delete img.dataset.mtgchFailedSrc;
        if (orig) img.src = orig;
      }
      const boxes = document.querySelectorAll('.card-text-container .card-text');
      for (const box of boxes) restoreCardTextBox(box);
      recountReplaced();
      if (settings.enabled) scanAllImages();
    });

    uiRefs = {
      fabDot: $('fab-dot'),
      fabLabel: $('fab-label'),
      fabBadge: $('fab-badge'),
      stReplaced: $('st-replaced'),
      stCached: $('st-cached'),
      stQueue: $('st-queue'),
      optEnabled,
    };

    updateUIStats();
  }

  function updateUIStats() {
    if (!uiRefs) return;
    const active = settings.enabled;
    const pending = inFlightIds.size;

    uiRefs.fabDot.className = 'dot' + (isBackquotePeeking ? ' peek' : active ? '' : ' off');
    uiRefs.fabLabel.textContent = isBackquotePeeking ? 'EN(预览)' : active ? '中' : 'EN';
    uiRefs.fabBadge.textContent = String(pending);
    uiRefs.fabBadge.className = 'badge' + (pending > 0 ? ' show' : '');

    uiRefs.stReplaced.textContent = `${replacedOnPage}/${totalCardsOnPage}`;
    uiRefs.stCached.textContent = String(cachedCount);
    uiRefs.stQueue.textContent = String(pending);
    uiRefs.optEnabled.checked = settings.enabled;
  }

  function registerMenuCommands() {
    if (typeof GM_registerMenuCommand !== 'function') return;
    GM_registerMenuCommand('切换中文卡图开关', () => {
      saveSettings({ enabled: !settings.enabled });
      reapplyAllTrackedElements();
      if (settings.enabled) scanAllImages();
      updateUIStats();
    });
    GM_registerMenuCommand('清空中文卡图本地缓存', () => {
      dbClear();
    });
  }

  // =========================================================================
  // 9. Bootstrap
  // =========================================================================
  function init() {
    createFloatingUI();
    registerMenuCommands();
    setupBackquotePeek();
    refreshCacheCount();

    domObserver.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['src'],
    });

    scanAllImages();
    startSafetySweep();
  }

  if (document.body) {
    init();
  } else {
    window.addEventListener('DOMContentLoaded', init, { once: true });
  }
})();
