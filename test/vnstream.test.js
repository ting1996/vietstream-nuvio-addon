'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { VnstreamProvider } = require('../src/providers/vnstream');

const cfg = {
  id: 'vnstream',
  name: 'VnStream',
  prefix: 'vn_',
  apiUrl: 'https://vn.api.test',
  siteUrl: 'https://vn.site.test',
  referer: 'https://vn.site.test/'
};

test('VnstreamProvider.resolveStream skips detailFromSite when search returns id and extracts servers in parallel', async () => {
  const provider = new VnstreamProvider(cfg);
  let detailCalls = 0;
  provider.search = async () => [
    { id: 77, slug: 'test-movie', name: 'Test Movie', originalName: 'Test Movie', year: 2024, type: 'movie' }
  ];
  provider.detailFromSite = async () => {
    detailCalls++;
    throw new Error('detailFromSite should not be called');
  };
  provider.episodes = async () => [
    { id: 1, name: 'Full', slug: 'full', server: 'Thuyết Minh' },
    { id: 2, name: 'Full', slug: 'full', server: 'Vietsub' },
    { id: 3, name: 'Full', slug: 'full', server: 'Song Ngữ' }
  ];
  provider.watchM3u8 = async (_slug, epId) => {
    await new Promise((r) => setTimeout(r, 40));
    return `https://cdn.test/${epId}.m3u8`;
  };

  const started = Date.now();
  const streams = await provider.resolveStream({ title: 'Test Movie', year: 2024, type: 'movie' });
  const elapsed = Date.now() - started;

  assert.equal(detailCalls, 0);
  assert.equal(streams.length, 3);
  assert.ok(elapsed < 100, `expected parallel watchM3u8 (<100ms), got ${elapsed}ms`);
  // Audio priority order preserved: Vietsub -> Thuyết Minh -> Song Ngữ
  assert.deepEqual(
    streams.map((s) => s.url),
    ['https://cdn.test/2.m3u8', 'https://cdn.test/1.m3u8', 'https://cdn.test/3.m3u8']
  );
});

test('VnstreamProvider returns empty array when requested series episode does not exist', async () => {
  const provider = new VnstreamProvider(cfg);
  provider.search = async () => [
    { id: 88, slug: 'test-show', name: 'Test Show', originalName: 'Test Show', year: 2024, type: 'series' }
  ];
  provider.episodes = async () => [
    { id: 10, season_number: 1, name: 'Tập 1', slug: 'tap-1', server: 'Vietsub' }
  ];
  provider.watchM3u8 = async () => {
    throw new Error('must not fetch episode 1 for missing episode 5');
  };

  const streams = await provider.resolveStream({
    title: 'Test Show', year: 2024, type: 'series', season: 1, episode: 5
  });
  assert.deepEqual(streams, []);
});

test('VnstreamProvider.search uses keyword query parameter and normalizes results', async () => {
  const originalFetch = global.fetch;
  let requestedUrl = null;
  global.fetch = async (url) => {
    requestedUrl = String(url);
    return new Response(JSON.stringify({
      status: true,
      result: [
        {
          id: 27272,
          slug: 'oppenheimer',
          name: 'Oppenheimer',
          origin_name: 'Oppenheimer',
          publish_year: 2023,
          type: 'single',
          poster: 'https://img.test/opp.jpg',
          imdb_id: 'tt15398776'
        }
      ]
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  try {
    const provider = new VnstreamProvider(cfg);
    const hits = await provider.search('Oppenheimer');
    assert.ok(requestedUrl, 'expected fetch to be called');
    const parsed = new URL(requestedUrl);
    assert.equal(parsed.pathname, '/movies/search');
    assert.equal(parsed.searchParams.get('keyword'), 'Oppenheimer');
    assert.equal(parsed.searchParams.get('q'), null);
    assert.deepEqual(hits, [
      {
        slug: 'oppenheimer',
        name: 'Oppenheimer',
        originalName: 'Oppenheimer',
        year: 2023,
        type: 'movie',
        poster: 'https://img.test/opp.jpg',
        imdbId: 'tt15398776',
        id: 27272
      }
    ]);
  } finally {
    global.fetch = originalFetch;
  }
});
