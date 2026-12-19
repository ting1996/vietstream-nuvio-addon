'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  getJson,
  withTimeout,
  getCache,
  setCache,
  clearCache,
  getCacheSize,
  setMaxCacheEntries,
  cached,
  runWithRequestContext
} = require('../src/utils');
const BaseProvider = require('../src/providers/base');

test('HTTP timeout remains active until fetch settles', async () => {
  const originalFetch = global.fetch;
  global.fetch = async (_url, options) => new Promise((_resolve, reject) => {
    options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  });

  const started = Date.now();
  try {
    const result = await getJson('https://timeout.test', { timeout: 25 });
    const elapsed = Date.now() - started;
    assert.equal(result, null);
    assert.ok(elapsed >= 15, `timeout fired too early: ${elapsed}ms`);
    assert.ok(elapsed < 500, `timeout did not fire: ${elapsed}ms`);
  } finally {
    global.fetch = originalFetch;
  }
});

test('withTimeout returns fast value and falls back on slow promise', async () => {
  const fast = await withTimeout(Promise.resolve('ok'), 100, 'fallback');
  assert.equal(fast, 'ok');

  const slow = await withTimeout(new Promise(() => {}), 25, []);
  assert.deepEqual(slow, []);
});

test('BaseProvider.streamsFromDetail extracts servers in parallel', async () => {
  const p = new BaseProvider({ id: 'test', name: 'Test', prefix: 't_', referer: 'https://test.local/' });
  p.extractStreamItem = async (ep) => {
    await new Promise((r) => setTimeout(r, 40));
    return { url: ep.m3u8 };
  };
  const detail = {
    name: 'Test Movie',
    type: 'movie',
    servers: [
      { serverName: 'S1', items: [{ name: 'Full', m3u8: 'https://a/1.m3u8' }] },
      { serverName: 'S2', items: [{ name: 'Full', m3u8: 'https://a/2.m3u8' }] },
      { serverName: 'S3', items: [{ name: 'Full', m3u8: 'https://a/3.m3u8' }] }
    ]
  };
  const started = Date.now();
  const streams = await p.streamsFromDetail(detail, {});
  const elapsed = Date.now() - started;
  assert.equal(streams.length, 3);
  assert.ok(elapsed < 100, `expected parallel extraction (<100ms), got ${elapsed}ms`);
});

test('setCache and getCache round-trip values and respect TTL expiry', async () => {
  setCache('test:roundtrip', { ok: true }, 200);
  assert.deepEqual(getCache('test:roundtrip'), { ok: true });

  setCache('test:expired', 'stale', 10);
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(getCache('test:expired'), null);
});

test('LRU cache evicts expired entries first and then least recently used entries', async () => {
  clearCache();
  setMaxCacheEntries(2);
  try {
    setCache('lru:expired', 'old', 10);
    setCache('lru:a', 'A', 5000);
    await new Promise((r) => setTimeout(r, 25));

    // Adding a 3rd entry prunes expired first, keeping lru:a
    setCache('lru:b', 'B', 5000);
    assert.equal(getCacheSize(), 2);
    // Refresh lru:a so lru:b becomes least recently used
    assert.equal(getCache('lru:a'), 'A');

    setCache('lru:c', 'C', 5000);
    assert.equal(getCacheSize(), 2);
    assert.equal(getCache('lru:b'), null);
    assert.equal(getCache('lru:a'), 'A');
    assert.equal(getCache('lru:c'), 'C');
  } finally {
    setMaxCacheEntries(800);
    clearCache();
  }
});

test('cached deduplicates concurrent in-flight calls and clears entry on rejection', async () => {
  clearCache();
  let calls = 0;
  const [r1, r2, r3] = await Promise.all([
    cached('inflight:ok', 5000, async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 30));
      return { value: 42 };
    }),
    cached('inflight:ok', 5000, async () => {
      calls++;
      return { value: 99 };
    }),
    cached('inflight:ok', 5000, async () => {
      calls++;
      return { value: 100 };
    })
  ]);
  assert.equal(calls, 1);
  assert.deepEqual(r1, { value: 42 });
  assert.deepEqual(r2, { value: 42 });
  assert.deepEqual(r3, { value: 42 });

  let errCalls = 0;
  const failRes = await cached('inflight:fail', 5000, async () => {
    errCalls++;
    throw new Error('boom');
  });
  assert.equal(failRes, null);
  const retryRes = await cached('inflight:fail', 5000, async () => {
    errCalls++;
    return 'recovered';
  });
  assert.equal(errCalls, 2);
  assert.equal(retryRes, 'recovered');
});

test('runWithRequestContext propagates parent AbortSignal and tracks transport outcomes', async () => {
  const originalFetch = global.fetch;
  try {
    global.fetch = async (_url, options) => new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(new Error('parent-aborted')), { once: true });
    });

    const ac = new AbortController();
    const errCtx = { signal: ac.signal, networkOk: 0, networkErr: 0 };
    const fetchPromise = runWithRequestContext(errCtx, () => getJson('https://abort.test', { timeout: 5000 }));
    setTimeout(() => ac.abort(new Error('cancel')), 20);
    const res = await fetchPromise;
    assert.equal(res, null);
    assert.equal(errCtx.networkOk, 0);
    assert.equal(errCtx.networkErr, 1);

    global.fetch = async () => new Response(JSON.stringify({ ok: true }), { status: 200 });
    const okCtx = { signal: new AbortController().signal, networkOk: 0, networkErr: 0 };
    const okRes = await runWithRequestContext(okCtx, () => getJson('https://ok.test', { timeout: 5000 }));
    assert.deepEqual(okRes, { ok: true });
    assert.equal(okCtx.networkOk, 1);
    assert.equal(okCtx.networkErr, 0);
  } finally {
    global.fetch = originalFetch;
  }
});
