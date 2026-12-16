'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildManifest } = require('../src/manifest');
const { KKphimProvider } = require('../src/providers/kkphim');
const { PROVIDERS } = require('../src/config');

test('buildManifest exposes Lồng tiếng movie and series catalogs', () => {
  const manifest = buildManifest('https://example.com');
  const movieCat = manifest.catalogs.find((c) => c.id === 'kkphim-long-tieng-le');
  const seriesCat = manifest.catalogs.find((c) => c.id === 'kkphim-long-tieng-bo');

  assert.ok(movieCat);
  assert.equal(movieCat.type, 'movie');
  assert.equal(movieCat.name, 'Lồng tiếng (KKphim)');
  assert.deepEqual(
    movieCat.extra.map((e) => e.name),
    ['genre', 'search', 'skip']
  );

  assert.ok(seriesCat);
  assert.equal(seriesCat.type, 'series');
  assert.equal(seriesCat.name, 'Lồng tiếng (KKphim)');
  assert.deepEqual(
    seriesCat.extra.map((e) => e.name),
    ['genre', 'search', 'skip']
  );
});

test('KKphimProvider.listCatalog queries sort_lang=long-tieng and supports genre/skip', async () => {
  const provider = new KKphimProvider(PROVIDERS.kkphim);
  const requested = [];
  provider.request = async (url) => {
    requested.push(url);
    return {
      data: {
        items: [
          { slug: 'phim-lt', name: 'Phim LT', year: 2025, type: 'single', lang: 'Lồng Tiếng' }
        ]
      }
    };
  };

  const movieMetas = await provider.listCatalog('long-tieng-le');
  assert.equal(movieMetas.length, 1);
  assert.equal(movieMetas[0].id, 'kk_phim-lt');
  const movieUrl = new URL(requested[0]);
  assert.equal(movieUrl.pathname, '/v1/api/danh-sach/phim-le');
  assert.equal(movieUrl.searchParams.get('sort_lang'), 'long-tieng');
  assert.equal(movieUrl.searchParams.get('page'), '1');

  await provider.listCatalog('long-tieng-bo', { genre: 'Hành Động', skip: 20 });
  const seriesUrl = new URL(requested[1]);
  assert.equal(seriesUrl.pathname, '/v1/api/danh-sach/phim-bo');
  assert.equal(seriesUrl.searchParams.get('sort_lang'), 'long-tieng');
  assert.equal(seriesUrl.searchParams.get('category'), 'hanh-dong');
  assert.equal(seriesUrl.searchParams.get('page'), '2');
});

test('KKphimProvider.listCatalog filters search results to Lồng tiếng items', async () => {
  const provider = new KKphimProvider(PROVIDERS.kkphim);
  provider.search = async () => [
    { slug: 'dub', name: 'Dubbed Film', year: 2024, type: 'movie', lang: 'Vietsub + Lồng Tiếng' },
    { slug: 'sub', name: 'Subbed Film', year: 2024, type: 'movie', lang: 'Vietsub' }
  ];

  const metas = await provider.listCatalog('long-tieng-le', { search: 'test' });
  assert.deepEqual(
    metas.map((m) => m.id),
    ['kk_dub']
  );
});

test('buildManifest exposes Vietnam movie and series catalogs', () => {
  const manifest = buildManifest('https://example.com');
  const movieCat = manifest.catalogs.find((c) => c.id === 'kkphim-viet-nam-le');
  const seriesCat = manifest.catalogs.find((c) => c.id === 'kkphim-viet-nam-bo');

  assert.ok(movieCat);
  assert.equal(movieCat.type, 'movie');
  assert.equal(movieCat.name, 'Vietnam (KKphim)');
  assert.deepEqual(
    movieCat.extra.map((e) => e.name),
    ['genre', 'search', 'skip']
  );

  assert.ok(seriesCat);
  assert.equal(seriesCat.type, 'series');
  assert.equal(seriesCat.name, 'Vietnam (KKphim)');
  assert.deepEqual(
    seriesCat.extra.map((e) => e.name),
    ['genre', 'search', 'skip']
  );
});

test('KKphimProvider.listCatalog queries country=viet-nam and filters search results', async () => {
  const provider = new KKphimProvider(PROVIDERS.kkphim);
  const requested = [];
  provider.request = async (url) => {
    requested.push(url);
    return {
      data: {
        items: [
          { slug: 'phim-vn', name: 'Phim VN', year: 2025, type: 'single', country: [{ slug: 'viet-nam' }] }
        ]
      }
    };
  };

  const movieMetas = await provider.listCatalog('viet-nam-le');
  assert.deepEqual(
    movieMetas.map((m) => m.id),
    ['kk_phim-vn']
  );
  const movieUrl = new URL(requested[0]);
  assert.equal(movieUrl.pathname, '/v1/api/danh-sach/phim-le');
  assert.equal(movieUrl.searchParams.get('country'), 'viet-nam');
  assert.equal(movieUrl.searchParams.get('page'), '1');

  await provider.listCatalog('viet-nam-bo', { genre: 'Kinh Dị', skip: 20 });
  const seriesUrl = new URL(requested[1]);
  assert.equal(seriesUrl.pathname, '/v1/api/danh-sach/phim-bo');
  assert.equal(seriesUrl.searchParams.get('country'), 'viet-nam');
  assert.equal(seriesUrl.searchParams.get('category'), 'kinh-di');
  assert.equal(seriesUrl.searchParams.get('page'), '2');

  provider.search = async () => [
    { slug: 'vn', name: 'VN Film', year: 2024, type: 'movie', countries: ['viet-nam'] },
    { slug: 'us', name: 'US Film', year: 2024, type: 'movie', countries: ['au-my'] }
  ];
  const searched = await provider.listCatalog('viet-nam-le', { search: 'test' });
  assert.deepEqual(
    searched.map((m) => m.id),
    ['kk_vn']
  );
});
