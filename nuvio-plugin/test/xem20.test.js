'use strict';

// Unit + integration tests for the Xem20 provider inside the Nuvio plugin
// (nuvio-plugin/providers/vietstream.js). Deterministic: the integration test
// stubs global fetch, so it needs no network or live credentials.
//
// Run:  node --test nuvio-plugin/test/xem20.test.js

const test = require('node:test');
const assert = require('node:assert/strict');

const plugin = require('../providers/vietstream.js');

test('xem20CleanQuery strips years and season/episode markers', () => {
  assert.equal(plugin.xem20CleanQuery('Mật Mã Sống - Phần 2 (2026)'), 'Mật Mã Sống');
  assert.equal(plugin.xem20CleanQuery('Nhà Ở Ma Cao (2026)'), 'Nhà Ở Ma Cao');
  assert.equal(plugin.xem20CleanQuery('   '), '');
});

test('xem20Form urlencodes form fields', () => {
  assert.equal(
    plugin.xem20Form({ login: 'a@b.c', password: 'p w', 'force_refresh': 0 }),
    'login=a%40b.c&password=p%20w&force_refresh=0'
  );
});

test('xem20Credentials prefers SCRAPER_SETTINGS override; no hard-coded defaults', () => {
  const prev = globalThis.SCRAPER_SETTINGS;
  try {
    globalThis.SCRAPER_SETTINGS = { xem20User: 'over@ride.test', xem20Pass: 'secret' };
    const creds = plugin.xem20Credentials();
    assert.equal(creds.user, 'over@ride.test');
    assert.equal(creds.pass, 'secret');
  } finally {
    globalThis.SCRAPER_SETTINGS = prev;
  }
  const creds = plugin.xem20Credentials();
  assert.equal(creds.user, '', 'no hard-coded default user (secrets stay off GitHub)');
  assert.equal(creds.pass, '', 'no hard-coded default pass (secrets stay off GitHub)');
});

test('xem20PickFiles selects the exact requested series episode', () => {
  const detail = {
    watch_data: {
      is_series: true,
      units: [
        { key: 'ep-1', number: 1, season: 1, files: [{ id: 101 }] },
        { key: 'ep-2', number: 2, season: 1, files: [{ id: 102 }] }
      ]
    }
  };
  const files = plugin.xem20PickFiles(detail, true, 1, 2);
  assert.equal(files.length, 1);
  assert.equal(files[0].id, 102);
});

test('xem20PickFiles falls back to episode number when season mismatches', () => {
  const detail = {
    watch_data: {
      is_series: true,
      units: [{ key: 'ep-5', number: 5, season: 2, files: [{ id: 505 }] }]
    }
  };
  // asked S1E5 but only S2E5 exists -> relax to episode number
  const files = plugin.xem20PickFiles(detail, true, 1, 5);
  assert.equal(files.length, 1);
  assert.equal(files[0].id, 505);
});

test('xem20PickFiles returns the full unit for a movie', () => {
  const detail = {
    watch_data: {
      is_series: false,
      units: [{ key: 'full', number: 1, season: 1, files: [{ id: 201 }] }]
    }
  };
  const files = plugin.xem20PickFiles(detail, false, 1, 1);
  assert.equal(files.length, 1);
  assert.equal(files[0].id, 201);
});

test('xem20Streams resolves a play_url through login->search->detail->ticket (mocked)', async () => {
  const realFetch = global.fetch;
  const realSettings = globalThis.SCRAPER_SETTINGS;
  // no hard-coded defaults anymore -> inject test creds via settings
  globalThis.SCRAPER_SETTINGS = { xem20User: 'test@example.com', xem20Pass: 'test-pass' };
  const calls = [];
  const json = (s) => ({
    ok: true,
    status: 200,
    json: async () => s,
    text: async () => JSON.stringify(s)
  });
  global.fetch = async (url, opts = {}) => {
    const u = String(url);
    const method = (opts.method || 'GET').toUpperCase();
    calls.push({ url: u, method });
    if (u.includes('/login') && method === 'POST') {
      return json({ access_token: '***', token_type: 'Bearer', user: { id: 1 } });
    }
    if (u.includes('movies/search')) {
      return json({
        status: true,
        data: [{ slug: 'phim-mock', name: 'Phim Mock', origin_name: 'Phim Mock', year: 2026, type: 'series' }],
        pagination: { current_page: 1, total_pages: 1, per_page: 20, total_items: 1, has_next: false }
      });
    }
    if (u.includes('movies/phim-mock')) {
      return json({
        status: true,
        data: { name: 'Phim Mock', slug: 'phim-mock', type: 'series', download_links: [] },
        watch_data: {
          is_series: true,
          units: [{
            key: 'ep-1', number: 1, season: 1,
            files: [{ id: 9001, quality_label: '1080p', quality_tier: '1080P', language_label: 'Thuyết minh', file_name: 'Phim.Mock.1080p' }]
          }]
        }
      });
    }
    if (u.includes('watch-links/9001/ticket')) {
      return json({ ok: true, data: { play_url: 'https://dl.downfshare.top/x/mockhash123/play', coin_gate: { enabled: false } } });
    }
    return { ok: false, status: 404, json: async () => null, text: async () => '' };
  };
  try {
    const streams = await plugin.xem20Streams(
      { titles: ['Phim Mock'], year: 2026, mediaType: 'tv', tmdbId: 'mock' },
      'tv', 1, 1
    );
    assert.equal(streams.length, 1);
    assert.equal(streams[0].url, 'https://dl.downfshare.top/x/mockhash123/play');
    assert.equal(streams[0].provider, 'Xem20');
    assert.ok(streams[0].title.includes('Tập 1'));
    // exactly one login for the whole flow
    assert.equal(calls.filter((c) => c.url.endsWith('/login') && c.method === 'POST').length, 1);
  } finally {
    global.fetch = realFetch;
    globalThis.SCRAPER_SETTINGS = realSettings;
  }
});

test('xem20Streams skips coin-gated content the account cannot pay for (mocked)', async () => {
  const realFetch = global.fetch;
  const realSettings = globalThis.SCRAPER_SETTINGS;
  globalThis.SCRAPER_SETTINGS = { xem20User: 'test@example.com', xem20Pass: 'test-pass' };
  const json = (s) => ({ ok: true, status: 200, json: async () => s, text: async () => JSON.stringify(s) });
  global.fetch = async (url, opts = {}) => {
    const u = String(url);
    const method = (opts.method || 'GET').toUpperCase();
    if (u.includes('/login') && method === 'POST') return json({ access_token: '***' });
    if (u.includes('movies/search')) {
      return json({ status: true, data: [{ slug: 'phim-vip', name: 'Phim Vip', origin_name: 'Phim Vip', year: 2026, type: 'single' }], pagination: {} });
    }
    if (u.includes('movies/phim-vip')) {
      return json({
        status: true,
        data: { name: 'Phim Vip', slug: 'phim-vip', type: 'single', download_links: [] },
        watch_data: { is_series: false, units: [{ key: 'full', number: 1, season: 1, files: [{ id: 7001, quality_label: '1080p', language_label: 'Vietsub' }] }] }
      });
    }
    if (u.includes('watch-links/7001/ticket')) {
      return json({ ok: true, data: { play_url: 'https://dl.downfshare.top/x/vip/play', coin_gate: { enabled: true, already_paid: false, insufficient_coins: true } } });
    }
    return { ok: false, status: 404, json: async () => null, text: async () => '' };
  };
  try {
    const streams = await plugin.xem20Streams(
      { titles: ['Phim Vip'], year: 2026, mediaType: 'movie', tmdbId: 'mock' },
      'movie'
    );
    assert.equal(streams.length, 0, 'coin-gated + insufficient coins must yield no stream');
  } finally {
    global.fetch = realFetch;
    globalThis.SCRAPER_SETTINGS = realSettings;
  }
});

// ---------------------------------------------------------------- request signing (X-Xem14-*)
// The plugin runs in QuickJS (no Node crypto), so it carries a pure-JS SHA-256/HMAC.
// These tests cross-verify that implementation against Node's crypto and against the
// fixed vector confirmed live against xem20.net. See XEM20-API-NOTES.md.

const nodeCrypto = require('node:crypto');
const KNOWN_SIGN_KEY = 'f482fdc98b7381f324804a455b2cfd811d66da7a442f8ce15ba541b5c40e4ec5';

test('plugin pure-JS SHA-256 matches Node crypto across vectors', () => {
  const vectors = ['', 'abc', 'hello world', 'a'.repeat(55), 'a'.repeat(64), 'a'.repeat(1000),
    'The quick brown fox jumps over the lazy dog', 'Phim Việt — тест 日本 🎉 ñéü'];
  for (const v of vectors) {
    const got = plugin.xem20BytesToHex(plugin.xem20Sha256(plugin.xem20Utf8Bytes(v)));
    const want = nodeCrypto.createHash('sha256').update(Buffer.from(v, 'utf8')).digest('hex');
    assert.equal(got, want, `sha256 mismatch for "${v.slice(0, 16)}"`);
  }
});

test('plugin pure-JS HMAC-SHA256 matches Node crypto across vectors', () => {
  const vectors = [
    ['', ''],
    ['key', 'The quick brown fox jumps over the lazy dog'],
    ['jefe', 'Hi there'],
    [KNOWN_SIGN_KEY, 'v1\nGET\n/api/app/v1/movies/search\n1798520756\na1b2c3d4e5f60718\nXem14AndroidTV/2.2.27'],
    ['a'.repeat(64), 'b'.repeat(200)],
    ['shortkey', 'c'.repeat(64)]
  ];
  for (const [k, m] of vectors) {
    const got = plugin.xem20BytesToHex(
      plugin.xem20HmacSha256(plugin.xem20Utf8Bytes(k), plugin.xem20Utf8Bytes(m))
    );
    const want = nodeCrypto.createHmac('sha256', k).update(m, 'utf8').digest('hex');
    assert.equal(got, want, `hmac mismatch for key="${k.slice(0, 8)}"`);
  }
});

test('plugin deriveSignKey reproduces the key embedded in XEM14-TV v2.2.27', () => {
  assert.equal(plugin.xem20DeriveSignKey(), KNOWN_SIGN_KEY);
});

test('plugin xem20SignRequest matches the cross-verified HMAC vector', () => {
  const sig = plugin.xem20SignRequest('/api/app/v1/movies/search', 'GET', 1798520756, 'a1b2c3d4e5f60718');
  assert.equal(sig, '7f89868839f813c9681dea033db3d3a683485f3435572681a4605e464aa7d239');
});

test('plugin xem20NormalizeSignPath keeps a single leading slash', () => {
  assert.equal(plugin.xem20NormalizeSignPath('/api/app/v1/movies/search'), '/api/app/v1/movies/search');
  assert.equal(plugin.xem20NormalizeSignPath('api/app/v1/login'), '/api/app/v1/login');
  assert.equal(plugin.xem20NormalizeSignPath('/'), '/');
  assert.equal(plugin.xem20NormalizeSignPath('///x///'), '/x');
});

test('plugin xem20RandomNonce returns 16 lowercase hex chars', () => {
  const n = plugin.xem20RandomNonce();
  assert.match(n, /^[0-9a-f]{16}$/);
  assert.notEqual(n, plugin.xem20RandomNonce());
});

test('plugin xem20BuildSignHeaders produces a verifiable X-Xem14 signature', () => {
  const h = plugin.xem20BuildSignHeaders('movies/search?q=ma&page=1', 'GET');
  assert.equal(h['X-Xem14-V'], '1');
  assert.match(h['X-Xem14-Nonce'], /^[0-9a-f]{16}$/);
  assert.match(h['X-Xem14-Sig'], /^[0-9a-f]{64}$/);
  const ts = Number(h['X-Xem14-Ts']);
  assert.ok(Number.isFinite(ts));
  assert.ok(Math.abs(ts - Math.floor(Date.now() / 1000)) < 300, 'ts within server tolerance window');
  // Independently recompute with Node crypto + known key (query string must NOT be signed).
  const message = `v1\nGET\n/api/app/v1/movies/search\n${ts}\n${h['X-Xem14-Nonce']}\nXem14AndroidTV/2.2.27`;
  const expected = nodeCrypto.createHmac('sha256', KNOWN_SIGN_KEY).update(message, 'utf8').digest('hex');
  assert.equal(h['X-Xem14-Sig'], expected);
});