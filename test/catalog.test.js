'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const { buildManifest } = require('../src/manifest');
const { GENRES, parseGenreFilter } = require('../src/genres');
const { UNIFIED_CATALOGS, dedupeAndRankMetas } = require('../src/catalog');
const { createRouter } = require('../src/routes');
const { CircuitBreaker } = require('../src/circuit-breaker');
const { clearCache } = require('../src/utils');

test('buildManifest exposes exactly 4 unified Popular/Trending catalogs with genres', () => {
  const manifest = buildManifest('https://example.com');
  assert.equal(manifest.catalogs.length, 4);
  assert.deepEqual(
    manifest.catalogs.map((c) => [c.type, c.id, c.name]),
    UNIFIED_CATALOGS.map((c) => [c.type, c.id, c.name])
  );
  const catalogRes = manifest.resources.find((r) => r.name === 'catalog');
  assert.deepEqual(catalogRes.idPrefixes, ['vietstream-']);

  for (const cat of manifest.catalogs) {
    assert.deepEqual(
      cat.extra.map((e) => e.name),
      ['genre', 'search', 'skip']
    );
    const genreExtra = cat.extra.find((e) => e.name === 'genre');
    assert.deepEqual(genreExtra.options, GENRES);
    assert.equal(genreExtra.options.length, 24);
    assert.ok(genreExtra.options.includes('Lồng Tiếng'));
    assert.ok(genreExtra.options.includes('Phim Việt'));
    assert.ok(genreExtra.options.includes('Hành Động'));
    assert.ok(genreExtra.options.includes('Kinh Dị'));
    assert.ok(genreExtra.options.includes('Hoạt Hình'));
  }
});

test('parseGenreFilter maps special lang/country filters and category slugs', () => {
  assert.equal(parseGenreFilter(''), null);
  assert.deepEqual(parseGenreFilter('Lồng Tiếng'), { kind: 'lang', value: 'long-tieng' });
  assert.deepEqual(parseGenreFilter('long tieng'), { kind: 'lang', value: 'long-tieng' });
  assert.deepEqual(parseGenreFilter('Phim Việt'), { kind: 'country', value: 'viet-nam' });
  assert.deepEqual(parseGenreFilter('viet nam'), { kind: 'country', value: 'viet-nam' });
  assert.deepEqual(parseGenreFilter('Hành Động'), { kind: 'category', value: 'hanh-dong' });
});

test('dedupeAndRankMetas merges across sources and ranks popular vs trending modes', () => {
  const results = [
    {
      providerId: 'nguonc',
      metas: [
        { id: 'nc_only-nc', type: 'movie', name: 'Only NguonC', year: 2025, poster: 'https://nc/1.jpg' },
        { id: 'nc_shared', type: 'movie', name: 'Shared Film', year: 2024, description: 'From NC' }
      ]
    },
    {
      providerId: 'kkphim',
      metas: [
        { id: 'kk_only-kk', type: 'movie', name: 'Only KK', year: 2025, poster: 'https://kk/1.jpg' },
        { id: 'kk_shared', type: 'movie', name: 'Shared Film', year: 2024, imdbId: 'tt1234567', poster: 'https://kk/s.jpg' },
        { id: 'kk_imdb-match', type: 'movie', name: 'Oppenheimer', year: 2023, imdbId: 'tt15398776', poster: 'https://kk/opp.jpg' }
      ]
    },
    {
      providerId: 'phim4k',
      metas: [
        { id: 'p4k_opp', type: 'movie', name: 'Oppenheimer (Bản 4K)', year: 2023, imdbId: 'tt15398776', poster: 'https://p4k/opp.jpg' }
      ]
    }
  ];

  const popular = dedupeAndRankMetas(results, { mode: 'popular' });
  assert.equal(popular.length, 4);
  // Both multi-source titles lead in popular mode; kkphim wins priority and merges description from nguonc
  assert.equal(popular[0].id, 'kk_imdb-match');
  assert.equal(popular[1].id, 'kk_shared');
  assert.equal(popular[1].poster, 'https://kk/s.jpg');
  assert.equal(popular[1].description, 'From NC');

  const trending = dedupeAndRankMetas(results, { mode: 'trending' });
  // Rank 0 items appear before rank 1 items; ties break by sourceCount DESC (kk_imdb-match is in 2 sources), then priority
  assert.deepEqual(
    trending.map((m) => m.id),
    ['kk_imdb-match', 'kk_only-kk', 'nc_only-nc', 'kk_shared']
  );
});

test('createRouter aggregates unified catalogs across providers with genre, skip, search, and failure isolation', async () => {
  clearCache();
  const seenCalls = [];
  const p1 = {
    id: 'kkphim',
    name: 'KKphim',
    prefix: 'kk_',
    cfg: { apiUrl: 'https://kk.local' },
    listCatalog: async (kind, extra) => {
      seenCalls.push({ id: 'kkphim', kind, extra });
      return [
        { id: 'kk_m1', type: 'movie', name: 'Movie One', year: 2025, poster: 'https://kk/m1.jpg' },
        { id: 'kk_s1', type: 'series', name: 'Wrong Type', year: 2025, poster: 'https://kk/s1.jpg' }
      ];
    }
  };
  const p2 = {
    id: 'phim4k',
    name: 'Phim4K',
    prefix: 'p4k_',
    cfg: { apiUrl: 'https://p4k.local' },
    listCatalog: async (kind, extra) => {
      seenCalls.push({ id: 'phim4k', kind, extra });
      return [
        { id: 'p4k_m1', type: 'movie', name: 'Movie One', year: 2025, poster: 'https://p4k/m1.jpg' },
        { id: 'p4k_m2', type: 'movie', name: 'Movie Two', year: 2024, poster: 'https://p4k/m2.jpg' }
      ];
    }
  };
  const pBroken = {
    id: 'ophim',
    name: 'OPhim',
    prefix: 'op_',
    cfg: { apiUrl: 'https://op.local' },
    listCatalog: async () => {
      throw new Error('upstream down');
    }
  };

  const app = express();
  app.use(createRouter({
    providers: { kkphim: p1, phim4k: p2, ophim: pBroken },
    breaker: new CircuitBreaker({ failureThreshold: 3, cooldownMs: 60000 })
  }));
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  try {
    const r1 = await fetch(`http://127.0.0.1:${port}/catalog/movie/vietstream-popular-movie.json`);
    assert.equal(r1.status, 200);
    const b1 = await r1.json();
    assert.deepEqual(
      b1.metas.map((m) => m.id),
      ['kk_m1', 'p4k_m2']
    );

    const r2 = await fetch(`http://127.0.0.1:${port}/catalog/movie/vietstream-popular-movie/genre=H%C3%A0nh%20%C4%90%E1%BB%99ng&skip=20.json`);
    assert.equal(r2.status, 200);
    const genreCall = seenCalls.find((c) => c.id === 'kkphim' && c.extra.genre);
    assert.deepEqual(genreCall.extra, { genre: 'Hành Động', skip: '20' });

    const r3 = await fetch(`http://127.0.0.1:${port}/catalog/movie/vietstream-popular-movie/search=Test.json`);
    assert.equal(r3.status, 200);
    const searchCall = seenCalls.find((c) => c.id === 'phim4k' && c.extra.search);
    assert.equal(searchCall.extra.search, 'Test');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
