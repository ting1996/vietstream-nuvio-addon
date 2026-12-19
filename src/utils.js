'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');
const { CONFIG } = require('./config');

// ---------- Request context & HTTP ----------

const _reqCtx = new AsyncLocalStorage();

function runWithRequestContext(ctx, fn) {
  return _reqCtx.run(ctx, fn);
}

function getRequestContext() {
  return _reqCtx.getStore() || null;
}

function recordTransport(ok) {
  const ctx = getRequestContext();
  if (!ctx) return;
  if (ok) ctx.networkOk = (ctx.networkOk || 0) + 1;
  else ctx.networkErr = (ctx.networkErr || 0) + 1;
}

function linkAbortSignals(controller, signals) {
  const cleanups = [];
  for (const sig of signals) {
    if (!sig) continue;
    if (sig.aborted) {
      controller.abort(sig.reason);
      break;
    }
    const onAbort = () => controller.abort(sig.reason);
    sig.addEventListener('abort', onAbort, { once: true });
    cleanups.push(() => sig.removeEventListener('abort', onAbort));
  }
  return () => {
    for (const fn of cleanups) fn();
  };
}

async function fetchWithTimeout(url, opts = {}, timeoutMs = CONFIG.timeout) {
  const ctrl = new AbortController();
  const ctx = getRequestContext();
  const cleanupSignals = linkAbortSignals(ctrl, [ctx && ctx.signal, opts.signal]);
  const t = setTimeout(() => ctrl.abort(new Error('timeout')), timeoutMs);
  try {
    const res = await fetch(url, { redirect: 'follow', ...opts, signal: ctrl.signal });
    recordTransport(res.status < 500);
    return res;
  } catch (err) {
    recordTransport(false);
    throw err;
  } finally {
    clearTimeout(t);
    cleanupSignals();
  }
}

async function getJson(url, { headers = {}, timeout } = {}) {
  try {
    const res = await fetchWithTimeout(
      url,
      { headers: { 'User-Agent': CONFIG.userAgent, Accept: 'application/json, text/plain, */*', ...headers } },
      timeout || CONFIG.timeout
    );
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function getText(url, { headers = {}, timeout } = {}) {
  try {
    const res = await fetchWithTimeout(
      url,
      { headers: { 'User-Agent': CONFIG.userAgent, ...headers } },
      timeout || CONFIG.timeout
    );
    if (!res.ok) return null;
    return await res.text();
  } catch {
    return null;
  }
}

// ---------- Chuẩn hoá tên phim ----------

// "Harry Potter và Hòn Đá Phù Thủy" -> "harry potter va hon da phu thuy"
function normTitle(str) {
  if (!str) return '';
  return String(str)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function stripHtml(str) {
  if (!str) return '';
  return String(str).replace(/<[^>]*>?/gm, '').replace(/\s+/g, ' ').trim();
}

// "Tập 12" / "tap-12" / "Full" -> 12 / null
function parseEpNum(v) {
  const m = String(v == null ? '' : v).match(/\d+/);
  return m ? parseInt(m[0], 10) : null;
}

// Nhận diện nhãn audio từ tên server / trường lang
function detectAudio(text, fallback = 'Vietsub') {
  const s = String(text || '').toLowerCase();
  if (!s) return fallback;
  if (/song\s*ng[ữu]/.test(s)) return 'Song Ngữ';
  if (/thuy[ếe]t\s*minh|\btm\b/.test(s)) return 'Thuyết Minh';
  if (/l[ồo]ng\s*ti[ếe]ng/.test(s)) return 'Lồng Tiếng';
  if (/vietsub|ph[ụu]\s*[dđ][êe]|\bvs\b/.test(s)) return 'Vietsub';
  return fallback;
}

function audioKey(audio) {
  return String(audio || 'vietsub')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '');
}

function qualityFromText(text, fallback) {
  const s = String(text || '');
  if (/2160|4k/i.test(s)) return '4K';
  const m = s.match(/(\d{3,4})p/i);
  if (m) return `${m[1]}p`;
  return fallback;
}

function mapImageUrl(url, cdn) {
  if (!url || typeof url !== 'string') return undefined;
  const u = url.trim();
  if (!u) return undefined;
  if (u.startsWith('//')) return 'https:' + u;
  if (/^https?:\/\//i.test(u)) return u.replace(/^http:\/\//i, 'https://');
  if (u.startsWith('/')) return cdn ? `${cdn.replace(/\/+$/, '')}${u}` : undefined;
  return cdn ? `${cdn.replace(/\/+$/, '')}/${u}` : undefined;
}

// Link embed kiểu "https://player.../player/?url=https%3A%2F%2F....m3u8" -> m3u8
function extractUrlParam(embedUrl) {
  if (!embedUrl || typeof embedUrl !== 'string') return null;
  try {
    const u = new URL(embedUrl);
    for (const key of ['url', 'v', 'id']) {
      const v = u.searchParams.get(key);
      if (v && /^https?:\/\//i.test(v)) return v;
    }
  } catch { /* ignore */ }
  return null;
}

function m3u8FromText(text) {
  const m = String(text || '').match(/https?:\/\/[^\s"'<>\\]+?\.m3u8[^\s"'<>\\]*/i);
  return m ? m[0] : null;
}

// ---------- Cache in-memory LRU với TTL + dedup request đang chạy ----------

let _maxCacheEntries = parseInt(process.env.CACHE_MAX_ENTRIES, 10) || 800;
const _cache = new Map();
const _inflight = new Map();

function getCache(key) {
  const hit = _cache.get(key);
  if (!hit) return null;
  if (hit.exp <= Date.now()) {
    _cache.delete(key);
    return null;
  }
  _cache.delete(key);
  _cache.set(key, hit);
  return hit.value;
}

function setCache(key, value, ttlMs) {
  if (value === null || value === undefined) return;
  const now = Date.now();
  if (_cache.has(key)) _cache.delete(key);
  _cache.set(key, { value, exp: now + ttlMs });
  if (_cache.size > _maxCacheEntries) {
    for (const [k, v] of _cache) {
      if (v.exp <= now) _cache.delete(k);
    }
    while (_cache.size > _maxCacheEntries) {
      const oldest = _cache.keys().next().value;
      if (oldest === undefined) break;
      _cache.delete(oldest);
    }
  }
}

function clearCache() {
  _cache.clear();
  _inflight.clear();
}

function getCacheSize() {
  return _cache.size;
}

function setMaxCacheEntries(n) {
  const parsed = parseInt(n, 10);
  if (Number.isFinite(parsed) && parsed > 0) _maxCacheEntries = parsed;
}

function cached(key, ttlMs, fn) {
  const hit = getCache(key);
  if (hit !== null) return Promise.resolve(hit);
  const pending = _inflight.get(key);
  if (pending) return pending;
  const p = Promise.resolve()
    .then(fn)
    .then((value) => {
      setCache(key, value, ttlMs);
      return value;
    })
    .catch(() => null)
    .finally(() => {
      _inflight.delete(key);
    });
  _inflight.set(key, p);
  return p;
}

function withTimeout(promise, ms, fallback = null) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
  });
  return Promise.race([
    Promise.resolve(promise).catch(() => fallback),
    timeout
  ]).finally(() => clearTimeout(timer));
}

module.exports = {
  getJson,
  getText,
  withTimeout,
  runWithRequestContext,
  getRequestContext,
  recordTransport,
  linkAbortSignals,
  getCache,
  setCache,
  clearCache,
  getCacheSize,
  setMaxCacheEntries,
  normTitle,
  stripHtml,
  parseEpNum,
  detectAudio,
  audioKey,
  qualityFromText,
  mapImageUrl,
  extractUrlParam,
  m3u8FromText,
  cached
};
