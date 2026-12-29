'use strict';

// Tests for the JSON-API Xem20 provider (src/providers/xem20.js).
// Deterministic: a mock fetch is injected, so no network / live credentials needed.
// Run: node --test test/xem20.test.js

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  Xem20Provider,
  encodeSlug,
  decodeSlug,
  cleanQuery,
  parseReleaseEpisode,
  deriveSignKey,
  signXem20Request,
  normalizeSignPath,
  randomNonce
} = require('../src/providers/xem20');

function makeCfg(over = {}) {
  return Object.assign({
    id: 'xem20', name: 'Xem20', prefix: 'x20_',
    apiUrl: 'https://xem20.net', referer: 'https://xem20.net/',
    login: 'tester@example.com', password: 'secret',
    relayUrl: '', relayToken: ''
  }, over);
}

function json(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body)
  };
}

// ---------------------------------------------------------------- pure helpers

test('encodeSlug/decodeSlug round-trips a slug', () => {
  const slug = 'phim-bo/mat-ma-song';
  assert.equal(decodeSlug(encodeSlug(slug)), slug);
  assert.equal(decodeSlug(encodeSlug('ma')), 'ma');
});

test('cleanQuery strips years and season/episode markers', () => {
  assert.equal(cleanQuery('Mật Mã Sống - Phần 2 (2026)'), 'Mật Mã Sống');
  assert.equal(cleanQuery('Nhà Ở Ma Cao (2026)'), 'Nhà Ở Ma Cao');
  assert.equal(cleanQuery('   '), '');
});

test('parseReleaseEpisode parses S/E and "Tập N" labels', () => {
  assert.deepEqual(parseReleaseEpisode('S2E3'), { season: 2, episode: 3 });
  assert.deepEqual(parseReleaseEpisode('Tập 12'), { season: 1, episode: 12 });
});

// ---------------------------------------------------------------- search

test('search normalizes API items and logs in once', async () => {
  const calls = [];
  const fetchMock = async (url, opts = {}) => {
    const method = (opts.method || 'GET').toUpperCase();
    calls.push({ url: String(url), method });
    if (String(url).includes('/login') && method === 'POST') {
      return json({ access_token: 'tok-search', token_type: 'Bearer', user: { id: 1 } });
    }
    if (String(url).includes('movies/search')) {
      return json({
        status: true,
        data: [{ slug: 'phim-tim-kiem', name: 'Phim Tìm Kiệm', origin_name: 'Phim Tim Kiem', year: 2026, type: 'single' }],
        pagination: { current_page: 1, total_pages: 1, per_page: 24, total_items: 1, has_next: false }
      });
    }
    return json({ status: true, data: [] }, 404);
  };
  const p = new Xem20Provider(makeCfg(), { fetch: fetchMock });
  const items = await p.search('Phim Tìm Kiệm');
  assert.equal(items.length, 1);
  assert.equal(items[0].nativeSlug, 'phim-tim-kiem');
  assert.equal(items[0].type, 'movie'); // 'single' -> movie
  assert.equal(items[0].year, 2026);
  assert.equal(calls.filter((c) => c.url.includes('/login') && c.method === 'POST').length, 1);
});

// ---------------------------------------------------------------- streams

test('streamsFromSlug resolves play_url for the exact episode with one login', async () => {
  const calls = [];
  const fetchMock = async (url, opts = {}) => {
    const method = (opts.method || 'GET').toUpperCase();
    calls.push({ url: String(url), method });
    if (String(url).includes('/login') && method === 'POST') {
      return json({ access_token: 'tok-stream', token_type: 'Bearer', user: { id: 1 } });
    }
    if (String(url).includes('/movies/phim-dong-hoa')) {
      return json({
        status: true,
        data: { name: 'Phim Đồng Hóa', slug: 'phim-dong-hoa', type: 'series', year: 2026, language: 'vi', quality: 'HD' },
        watch_data: {
          is_series: true,
          units: [
            { key: 'ep-1', number: 1, season: 1, full_label: 'Tập 1', files: [{ id: 9001, quality_label: '1080p', quality_tier: '1080P', language_label: 'Thuyết minh', file_name: 'a.mkv' }] },
            { key: 'ep-2', number: 2, season: 1, full_label: 'Tập 2', files: [{ id: 9002, quality_label: '720p', language_label: 'Vietsub', file_name: 'b.mkv' }] }
          ]
        }
      });
    }
    if (String(url).includes('/watch-links/9001/ticket')) {
      return json({ ok: true, data: { play_url: 'https://dl.downfshare.top/x/aaa/play', coin_gate: { enabled: false } } });
    }
    if (String(url).includes('/watch-links/9002/ticket')) {
      return json({ ok: true, data: { play_url: 'https://dl.downfshare.top/x/bbb/play', coin_gate: { enabled: false } } });
    }
    return json({ status: true, data: [] }, 404);
  };
  const p = new Xem20Provider(makeCfg(), { fetch: fetchMock });
  const streams = await p.streamsFromSlug(encodeSlug('phim-dong-hoa'), 'series', 1, 1);

  assert.equal(streams.length, 1);
  assert.equal(streams[0].url, 'https://dl.downfshare.top/x/aaa/play');
  assert.equal(streams[0].behaviorHints.notWebReady, true);
  assert.ok(streams[0].behaviorHints.bingeGroup.includes('phim-dong-hoa'));
  // exactly one login for the whole flow
  assert.equal(calls.filter((c) => c.url.includes('/login') && c.method === 'POST').length, 1);
  // episode 1 ticket requested, episode 2 not
  assert.ok(calls.some((c) => c.url.includes('/watch-links/9001/ticket')));
  assert.ok(!calls.some((c) => c.url.includes('/watch-links/9002/ticket')));
});

test('streamsFromSlug skips coin-gated content the account cannot pay for', async () => {
  const fetchMock = async (url, opts = {}) => {
    const method = (opts.method || 'GET').toUpperCase();
    if (String(url).includes('/login') && method === 'POST') return json({ access_token: 'tok-vip' });
    if (String(url).includes('/movies/phim-vip')) {
      return json({
        status: true,
        data: { name: 'Phim Vip', slug: 'phim-vip', type: 'single', year: 2026 },
        watch_data: { is_series: false, units: [{ key: 'full', number: 1, season: 1, files: [{ id: 7001, quality_label: '1080p', language_label: 'Vietsub' }] }] }
      });
    }
    if (String(url).includes('/watch-links/7001/ticket')) {
      return json({ ok: true, data: { play_url: 'https://dl.downfshare.top/x/vip/play', coin_gate: { enabled: true, already_paid: false, insufficient_coins: true } } });
    }
    return json({ status: true, data: [] }, 404);
  };
  const p = new Xem20Provider(makeCfg(), { fetch: fetchMock });
  const streams = await p.streamsFromSlug(encodeSlug('phim-vip'), 'movie', 1, 1);
  assert.equal(streams.length, 0);
});

test('streamsFromSlug re-logins and retries once on 401', async () => {
  const calls = [];
  let ticketAttempts = 0;
  const fetchMock = async (url, opts = {}) => {
    const method = (opts.method || 'GET').toUpperCase();
    const auth = (opts.headers || {}).Authorization || '';
    calls.push({ url: String(url), method, auth });
    if (String(url).includes('/login') && method === 'POST') {
      return json({ access_token: calls.filter((c) => c.url.includes('/login')).length === 1 ? 'tok-1' : 'tok-2' });
    }
    if (String(url).includes('/movies/phim-401')) {
      return json({
        status: true,
        data: { name: 'Phim 401', slug: 'phim-401', type: 'single', year: 2026 },
        watch_data: { is_series: false, units: [{ key: 'full', number: 1, season: 1, files: [{ id: 5001, quality_label: '1080p', language_label: 'Vietsub' }] }] }
      });
    }
    if (String(url).includes('/watch-links/5001/ticket')) {
      ticketAttempts++;
      if (auth.includes('tok-1')) return json({ error: 'expired' }, 401); // first token rejected
      return json({ ok: true, data: { play_url: 'https://dl.downfshare.top/x/ok/play', coin_gate: { enabled: false } } });
    }
    return json({ status: true, data: [] }, 404);
  };
  const p = new Xem20Provider(makeCfg(), { fetch: fetchMock });
  const streams = await p.streamsFromSlug(encodeSlug('phim-401'), 'movie', 1, 1);
  assert.equal(streams.length, 1);
  assert.equal(streams[0].url, 'https://dl.downfshare.top/x/ok/play');
  assert.equal(ticketAttempts, 2); // retried once after re-login
  assert.equal(calls.filter((c) => c.url.includes('/login') && c.method === 'POST').length, 2); // logged in twice
});

// ---------------------------------------------------------------- catalog

test('listCatalog returns movie/series metas from the API', async () => {
  const fetchMock = async (url, opts = {}) => {
    const method = (opts.method || 'GET').toUpperCase();
    if (String(url).includes('/login') && method === 'POST') return json({ access_token: 'tok-cat' });
    if (String(url).includes('type=single')) {
      return json({
        status: true,
        data: [{ slug: 'phim-le-mock', name: 'Phim Lẻ Mock', origin_name: 'Phim Le Mock', year: 2026, type: 'single', poster_url: 'https://img.example/x.jpg' }],
        pagination: { current_page: 1, total_pages: 1, per_page: 20, total_items: 1, has_next: false }
      });
    }
    if (String(url).includes('type=series')) {
      return json({
        status: true,
        data: [{ slug: 'phim-bo-mock', name: 'Phim Bộ Mock', origin_name: 'Phim Bo Mock', year: 2026, type: 'series' }],
        pagination: { current_page: 1, total_pages: 1, per_page: 20, total_items: 1, has_next: false }
      });
    }
    return json({ status: true, data: [] }, 404);
  };
  const p = new Xem20Provider(makeCfg(), { fetch: fetchMock });

  const movies = await p.listCatalog('phim-le', {});
  assert.equal(movies.length, 1);
  assert.ok(movies[0].id.startsWith('x20_'));
  assert.equal(movies[0].type, 'movie');
  assert.equal(movies[0].name, 'Phim Lẻ Mock');

  const series = await p.listCatalog('phim-bo', {});
  assert.equal(series.length, 1);
  assert.equal(series[0].type, 'series');
});

// ---------------------------------------------------------------- resolveStream (addon path)

test('resolveStream finds a title by name and returns streams', async () => {
  const fetchMock = async (url, opts = {}) => {
    const method = (opts.method || 'GET').toUpperCase();
    if (String(url).includes('/login') && method === 'POST') return json({ access_token: 'tok-resolve' });
    if (String(url).includes('movies/search')) {
      return json({
        status: true,
        data: [{ slug: 'mat-ma-song-resolve', name: 'Mã Mã Sống Resolve', origin_name: 'Ma Ma Song Resolve', year: 2026, type: 'single' }],
        pagination: {}
      });
    }
    if (String(url).includes('/movies/mat-ma-song-resolve')) {
      return json({
        status: true,
        data: { name: 'Mã Mã Sống Resolve', slug: 'mat-ma-song-resolve', type: 'single', year: 2026 },
        watch_data: { is_series: false, units: [{ key: 'full', number: 1, season: 1, files: [{ id: 3001, quality_label: '1080p', language_label: 'Vietsub' }] }] }
      });
    }
    if (String(url).includes('/watch-links/3001/ticket')) {
      return json({ ok: true, data: { play_url: 'https://dl.downfshare.top/x/resolve/play', coin_gate: { enabled: false } } });
    }
    return json({ status: true, data: [] }, 404);
  };
  const p = new Xem20Provider(makeCfg(), { fetch: fetchMock });
  const streams = await p.resolveStream({ title: 'Mã Mã Sống Resolve', year: 2026, type: 'movie', season: 1, episode: 1 });
  assert.ok(streams.length >= 1);
  assert.equal(streams[0].url, 'https://dl.downfshare.top/x/resolve/play');
});

// ---------------------------------------------------------------- request signing (X-Xem14-*)
// Scheme reverse-engineered from XEM14-TV-v2.2.27.apk; the fixed vector below was
// cross-verified against the live xem20.net server (HTTP 200) and an independent
// Python HMAC implementation. See XEM20-API-NOTES.md "Request signing".

const KNOWN_SIGN_KEY = 'f482fdc98b7381f324804a455b2cfd811d66da7a442f8ce15ba541b5c40e4ec5';

test('deriveSignKey reproduces the key embedded in XEM14-TV v2.2.27', () => {
  assert.equal(deriveSignKey(), KNOWN_SIGN_KEY);
});

test('signXem20Request matches the cross-verified HMAC vector', () => {
  const sig = signXem20Request({
    path: '/api/app/v1/movies/search',
    method: 'GET',
    ts: 1798520756,
    nonce: 'a1b2c3d4e5f60718',
    ua: 'Xem14AndroidTV/2.2.27'
  });
  assert.equal(sig, '7f89868839f813c9681dea033db3d3a683485f3435572681a4605e464aa7d239');
});

test('normalizeSignPath keeps a single leading slash', () => {
  assert.equal(normalizeSignPath('/api/app/v1/movies/search'), '/api/app/v1/movies/search');
  assert.equal(normalizeSignPath('api/app/v1/login'), '/api/app/v1/login');
  assert.equal(normalizeSignPath('/'), '/');
  assert.equal(normalizeSignPath('///x///'), '/x');
});

test('randomNonce returns 16 lowercase hex chars', () => {
  const n = randomNonce();
  assert.match(n, /^[0-9a-f]{16}$/);
  assert.notEqual(n, randomNonce());
});

test('rawFetch signs API requests with a valid X-Xem14 signature', async () => {
  const crypto = require('node:crypto');
  const captured = [];
  const fetchMock = async (url, opts = {}) => {
    captured.push({ url: String(url), opts });
    if (String(url).includes('/config')) {
      // clock-sync endpoint: return a Date header so the offset stays ~0
      const now = new Date().toUTCString();
      return { ok: true, status: 200, headers: { get: (h) => (String(h).toLowerCase() === 'date' ? now : null) }, json: async () => ({ status: true }) };
    }
    return json({ status: true, data: [] });
  };
  const p = new Xem20Provider(makeCfg(), { fetch: fetchMock });
  await p.rawFetch('movies/search?q=ma&page=1&limit=3', {});

  // last captured call is the signed API request (first is the clock-sync /config)
  const apiCall = captured[captured.length - 1];
  assert.ok(apiCall.url.includes('/api/app/v1/movies/search'), 'request hit the API path');
  const h = apiCall.opts.headers;
  assert.equal(h['X-Xem14-V'], '1');
  assert.match(h['X-Xem14-Nonce'], /^[0-9a-f]{16}$/);
  assert.match(h['X-Xem14-Sig'], /^[0-9a-f]{64}$/);

  const ts = Number(h['X-Xem14-Ts']);
  assert.ok(Number.isFinite(ts));
  assert.ok(Math.abs(ts - Math.floor(Date.now() / 1000)) < 300, 'ts within server tolerance window');

  // Independently recompute the signature with the known key (NOT via the provider)
  // to prove rawFetch signs the correct method/path/ts/nonce/UA.
  const message = `v1\nGET\n/api/app/v1/movies/search\n${ts}\n${h['X-Xem14-Nonce']}\nXem14AndroidTV/2.2.27`;
  const expected = crypto.createHmac('sha256', KNOWN_SIGN_KEY).update(message, 'utf8').digest('hex');
  assert.equal(h['X-Xem14-Sig'], expected);
});