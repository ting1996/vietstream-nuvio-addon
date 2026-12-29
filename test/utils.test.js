'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { getJson, withTimeout, getCache, setCache } = require('../src/utils');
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
