'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const { createRouter, shouldProxy, dedupe, sortStreams } = require('../src/routes');
const { CircuitBreaker } = require('../src/circuit-breaker');
const { clearCache, recordTransport } = require('../src/utils');

function tag(stream, providerId) {
  Object.defineProperty(stream, '_providerId', { value: providerId, enumerable: false });
  return stream;
}

test('shouldProxy respects explicit list, wildcard, none, and xem20 neverProxy', () => {
  assert.equal(shouldProxy('nguonc', ['nguonc', 'phim4k']), true);
  assert.equal(shouldProxy('phim4k', ['nguonc', 'phim4k']), true);
  assert.equal(shouldProxy('kkphim', ['nguonc', 'phim4k']), false);
  assert.equal(shouldProxy('kkphim', ['nguonc', 'kkphim']), true);
  assert.equal(shouldProxy('kkphim', ['*']), true);
  assert.equal(shouldProxy('xem20', ['*']), false);
  assert.equal(shouldProxy('xem20', ['xem20']), false);
  assert.equal(shouldProxy('nguonc', ['none']), false);
});

test('dedupe merges duplicate raw URLs preferring direct url and sortStreams orders by playability then quality', () => {
  const raw = [
    tag({ name: 'Ext\n4K', title: 'Browser', externalUrl: 'https://a.example/play' }, 'kkphim'),
    tag({ name: 'Direct\nAuto', title: 'Auto', url: 'https://auto.example/m.m3u8' }, 'k20'),
    tag({ name: 'Direct\nHD', title: 'HD', url: 'https://hd.example/m.m3u8' }, 'nguonc'),
    tag({ name: 'Direct\n1080p', title: 'FHD', url: 'https://a.example/play' }, 'kkphim'),
    tag({ name: 'Direct\n4K', title: 'UHD', url: 'https://4k.example/m.m3u8' }, 'phim4k'),
    tag({ name: 'Dup\n4K', title: 'Dup', url: 'https://4k.example/m.m3u8' }, 'tophim')
  ];

  const deduped = dedupe(raw);
  assert.equal(deduped.length, 4);
  assert.equal(deduped[0].url, 'https://a.example/play');

  const sorted = sortStreams([
    { name: 'Ext\n4K', externalUrl: 'https://ext.example' },
    ...deduped
  ]);
  assert.deepEqual(
    sorted.map((s) => s.url || s.externalUrl),
    [
      'https://4k.example/m.m3u8',
      'https://a.example/play',
      'https://hd.example/m.m3u8',
      'https://auto.example/m.m3u8',
      'https://ext.example'
    ]
  );
});

test('createRouter enforces streamTimeout, opens circuit after repeated timeouts, deduplicates before proxy, and serves /health', async () => {
  clearCache();
  let slowCalls = 0;
  const breaker = new CircuitBreaker({ failureThreshold: 2, cooldownMs: 60000 });
  const fastProvider = {
    id: 'kkphim',
    name: 'Fast',
    prefix: 'kk_',
    cfg: { apiUrl: 'https://fast.local' },
    resolveStream: async () => {
      recordTransport(true);
      return [
        tag({ name: 'Fast\n1080p · Vietsub', title: 'Movie', url: 'https://shared.example/master.m3u8' }, 'kkphim')
      ];
    }
  };
  const proxiedDupProvider = {
    id: 'nguonc',
    name: 'NguonC',
    prefix: 'nc_',
    cfg: { apiUrl: 'https://nguonc.local' },
    resolveStream: async () => {
      recordTransport(true);
      return [
        tag({ name: 'NguonC\nHD · Vietsub', title: 'Movie', url: 'https://shared.example/master.m3u8' }, 'nguonc')
      ];
    }
  };
  const slowProvider = {
    id: 'vnstream',
    name: 'Slow',
    prefix: 'vn_',
    cfg: { apiUrl: 'https://slow.local' },
    resolveStream: async () => {
      slowCalls++;
      await new Promise((r) => setTimeout(r, 1500));
      return [tag({ name: 'Slow\nHD', title: 'Late', url: 'https://slow.example/m.m3u8' }, 'vnstream')];
    }
  };

  const app = express();
  app.use(createRouter({
    providers: { kkphim: fastProvider, nguonc: proxiedDupProvider, vnstream: slowProvider },
    breaker,
    cinemeta: { getMeta: async () => ({ name: 'Movie', year: 2024 }) },
    streamTimeout: 60,
    proxyProviders: ['nguonc']
  }));
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  try {
    // 1st request: slow times out (1st failure), fast returns, raw URL deduped before proxy
    const t0 = Date.now();
    const res1 = await fetch(`http://127.0.0.1:${port}/stream/movie/tt9000001.json`);
    const elapsed1 = Date.now() - t0;
    const body1 = await res1.json();
    assert.equal(res1.status, 200);
    assert.ok(elapsed1 < 500, `expected timeout <500ms, got ${elapsed1}ms`);
    assert.equal(body1.streams.length, 1);
    assert.equal(body1.streams[0].url, 'https://shared.example/master.m3u8');
    assert.equal(slowCalls, 1);

    // 2nd request (different IMDb ID): slow times out again -> circuit opens
    const res2 = await fetch(`http://127.0.0.1:${port}/stream/movie/tt9000002.json`);
    assert.equal(res2.status, 200);
    assert.equal(slowCalls, 2);

    // 3rd request: circuit is open, slowProvider is skipped immediately
    const t2 = Date.now();
    const res3 = await fetch(`http://127.0.0.1:${port}/stream/movie/tt9000003.json`);
    const elapsed3 = Date.now() - t2;
    assert.equal(res3.status, 200);
    assert.equal(slowCalls, 2);
    assert.ok(elapsed3 < 100, `expected open circuit fast skip (<100ms), got ${elapsed3}ms`);

    const prevCommit = process.env.RENDER_GIT_COMMIT;
    process.env.RENDER_GIT_COMMIT = 'abc123def456';
    try {
      const healthRes = await fetch(`http://127.0.0.1:${port}/health`);
      const health = await healthRes.json();
      assert.equal(healthRes.status, 200);
      assert.equal(health.status, 'ok');
      assert.equal(typeof health.version, 'string');
      assert.ok(health.version.length > 0);
      assert.equal(health.commit, 'abc123def456');
      assert.equal(health.providers.vnstream.state, 'open');
      assert.equal(health.providers.kkphim.state, 'closed');
      assert.equal(health.providers.nguonc.state, 'closed');
    } finally {
      if (prevCommit === undefined) delete process.env.RENDER_GIT_COMMIT;
      else process.env.RENDER_GIT_COMMIT = prevCommit;
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
