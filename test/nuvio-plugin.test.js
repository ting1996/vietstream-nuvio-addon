'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const plugin = require('../nuvio-plugin/providers/vietstream.js');

function htmlRes(html) {
  return { ok: true, status: 200, text: async () => html, json: async () => ({}) };
}

function jsonRes(body) {
  return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
}

test('Nuvio plugin Tophim passes flat headers, parses 4K quality, and short-circuits on TMDB fast path', async () => {
  const originalFetch = global.fetch;
  const originalKey = globalThis.TMDB_API_KEY;
  const originalSettings = globalThis.SCRAPER_SETTINGS;

  let tophimHeaders = null;
  let tophimSearchCalled = false;

  globalThis.TMDB_API_KEY = 'mock-key';
  globalThis.SCRAPER_SETTINGS = { disable: ['kkphim', 'ophim', 'nguonc', 'vnstream', 'phim4k'] };
  global.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes('api.themoviedb.org')) {
      return jsonRes({ title: 'Oppenheimer', original_title: 'Oppenheimer', release_date: '2023-07-19' });
    }
    if (u.includes('tophim.top/phim/movie-872586')) {
      tophimHeaders = opts.headers;
      return htmlRes(
        '<title>Xem Phim Oppenheimer (Oppenheimer) (2023) 4K Vietsub | Tô Phim</title>' +
        '"#Vietsub","name":"Full","slug":"full","video_url":"https://tp.cdn.test/master.m3u8"'
      );
    }
    if (u.includes('tophim.top/api/search/suggestions')) {
      tophimSearchCalled = true;
      return jsonRes({ movies: [] });
    }
    return { ok: false, status: 404, json: async () => ({}), text: async () => '' };
  };

  try {
    const streams = await plugin.getStreams('872586', 'movie');
    assert.equal(streams.length, 1);
    assert.equal(streams[0].provider, 'Tophim');
    assert.equal(streams[0].quality, '4K');
    assert.equal(streams[0].url, 'https://tp.cdn.test/master.m3u8');
    assert.equal(tophimSearchCalled, false);
    assert.ok(tophimHeaders && typeof tophimHeaders['User-Agent'] === 'string');
    assert.equal(tophimHeaders.Referer, 'https://tophim.top/');
    assert.equal(tophimHeaders.headers, undefined);
  } finally {
    global.fetch = originalFetch;
    globalThis.TMDB_API_KEY = originalKey;
    globalThis.SCRAPER_SETTINGS = originalSettings;
  }
});

test('Nuvio plugin extracts NguonC and Phim4K servers in parallel', async () => {
  const originalFetch = global.fetch;
  const originalKey = globalThis.TMDB_API_KEY;
  const originalSettings = globalThis.SCRAPER_SETTINGS;

  globalThis.TMDB_API_KEY = 'mock-key';
  globalThis.SCRAPER_SETTINGS = { disable: ['kkphim', 'ophim', 'vnstream', 'tophim'] };
  global.fetch = async (url) => {
    const u = String(url);
    if (u.includes('api.themoviedb.org')) {
      return jsonRes({ title: 'Parallel Test', original_title: 'Parallel Test', release_date: '2024-01-01' });
    }
    if (u.includes('nguonc.com/api/films/search')) {
      return jsonRes({ items: [{ slug: 'parallel-test', name: 'Parallel Test', original_name: 'Parallel Test', year: 2024 }] });
    }
    if (u.includes('nguonc.com/api/film/parallel-test')) {
      return jsonRes({
        movie: {
          name: 'Parallel Test',
          total_episodes: 1,
          quality: 'HD',
          episodes: [
            { server_name: 'Vietsub', items: [{ name: 'Full', embed: 'https://nc1.embed/e1' }] },
            { server_name: 'Thuyết Minh', items: [{ name: 'Full', embed: 'https://nc2.embed/e2' }] }
          ]
        }
      });
    }
    if (u.includes('nc1.embed') || u.includes('nc2.embed')) {
      await new Promise((r) => setTimeout(r, 60));
      return htmlRes(`<script>var x = "${u}.m3u8";</script>`);
    }
    if (u.includes('vsmov.com/api/tim-kiem')) {
      return jsonRes({ items: [{ slug: 'parallel-test', name: 'Parallel Test', origin_name: 'Parallel Test', year: 2024 }] });
    }
    if (u.includes('vsmov.com/api/phim/parallel-test')) {
      return jsonRes({
        movie: { name: 'Parallel Test', type: 'single', quality: '4K' },
        episodes: [
          { server_name: 'Vietsub', server_data: [{ name: 'Full', link_embed: 'https://p4k1.embed/e1' }] },
          { server_name: 'Thuyết Minh', server_data: [{ name: 'Full', link_embed: 'https://p4k2.embed/e2' }] }
        ]
      });
    }
    if (u.includes('p4k1.embed') || u.includes('p4k2.embed')) {
      await new Promise((r) => setTimeout(r, 60));
      return htmlRes(`baseUrl = "https://cdn.p4k"; videoHash = "${u.includes('p4k1') ? 'h1' : 'h2'}";`);
    }
    return { ok: false, status: 404, json: async () => ({}), text: async () => '' };
  };

  try {
    const started = Date.now();
    const streams = await plugin.getStreams('999', 'movie');
    const elapsed = Date.now() - started;
    assert.equal(streams.length, 4);
    assert.ok(elapsed < 180, `expected parallel server extraction (<180ms), got ${elapsed}ms`);
  } finally {
    global.fetch = originalFetch;
    globalThis.TMDB_API_KEY = originalKey;
    globalThis.SCRAPER_SETTINGS = originalSettings;
  }
});

test('Nuvio plugin VnStream queries /movies/search with keyword parameter', async () => {
  const originalFetch = global.fetch;
  const originalKey = globalThis.TMDB_API_KEY;
  const originalSettings = globalThis.SCRAPER_SETTINGS;
  const searchUrls = [];

  globalThis.TMDB_API_KEY = 'mock-key';
  globalThis.SCRAPER_SETTINGS = { disable: ['kkphim', 'ophim', 'nguonc', 'phim4k', 'tophim'] };
  global.fetch = async (url) => {
    const u = String(url);
    if (u.includes('api.themoviedb.org')) {
      return jsonRes({ title: 'Oppenheimer', original_title: 'Oppenheimer', release_date: '2023-07-19' });
    }
    if (u.includes('/movies/search')) {
      searchUrls.push(u);
      return jsonRes({ result: [] });
    }
    return { ok: false, status: 404, json: async () => ({}), text: async () => '' };
  };

  try {
    await plugin.getStreams('872586', 'movie');
    assert.ok(searchUrls.length >= 1, 'expected VnStream search request');
    for (const u of searchUrls) {
      const parsed = new URL(u);
      assert.equal(parsed.searchParams.get('keyword'), 'Oppenheimer');
      assert.equal(parsed.searchParams.get('q'), null);
    }
  } finally {
    global.fetch = originalFetch;
    globalThis.TMDB_API_KEY = originalKey;
    globalThis.SCRAPER_SETTINGS = originalSettings;
  }
});
