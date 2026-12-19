'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildManifest } = require('../src/manifest');
const { KKphimProvider } = require('../src/providers/kkphim');
const { PROVIDERS } = require('../src/config');

test('buildManifest exposes unified Popular/Trending catalogs with genre options', () => {
  const manifest = buildManifest('https://example.com');
  assert.deepEqual(
    manifest.catalogs.map((c) => c.id),
    [
      'vietstream-popular-movie',
      'vietstream-trending-movie',
      'vietstream-popular-series',
      'vietstream-trending-series'
    ]
  );
  for (const cat of manifest.catalogs) {
    assert.deepEqual(
      cat.extra.map((e) => e.name),
      ['genre', 'search', 'skip']
    );
  }
});

test('KKphimProvider.listCatalog supports unified popular/trending movie and series kinds with genre', async () => {
  const provider = new KKphimProvider(PROVIDERS.kkphim);
  const requested = [];
  provider.request = async (url) => {
    requested.push(url);
    return {
      data: {
        items: [
          { slug: 'phim-hot', name: 'Phim Hot', year: 2025, type: 'single' }
        ]
      }
    };
  };

  await provider.listCatalog('popular-movie', { genre: 'Hành Động' });
  const popMovie = new URL(requested[0]);
  assert.equal(popMovie.pathname, '/v1/api/danh-sach/phim-chieu-rap');
  assert.equal(popMovie.searchParams.get('category'), 'hanh-dong');

  await provider.listCatalog('trending-movie');
  const trendMovie = new URL(requested[1]);
  assert.equal(trendMovie.pathname, '/v1/api/danh-sach/phim-le');
  assert.equal(trendMovie.searchParams.get('sort_field'), 'modified.time');
  assert.equal(trendMovie.searchParams.get('sort_type'), 'desc');

  await provider.listCatalog('popular-series', { skip: 20 });
  const popSeries = new URL(requested[2]);
  assert.equal(popSeries.pathname, '/v1/api/danh-sach/phim-bo');
  assert.equal(popSeries.searchParams.get('sort_field'), 'year');
  assert.equal(popSeries.searchParams.get('page'), '2');

  await provider.listCatalog('trending-series', { genre: 'Kinh Dị' });
  const trendSeries = new URL(requested[3]);
  assert.equal(trendSeries.pathname, '/v1/api/danh-sach/phim-bo');
  assert.equal(trendSeries.searchParams.get('sort_field'), 'modified.time');
  assert.equal(trendSeries.searchParams.get('category'), 'kinh-di');

  await provider.listCatalog('popular-movie', { genre: 'Lồng Tiếng' });
  const ltMovie = new URL(requested[4]);
  assert.equal(ltMovie.pathname, '/v1/api/danh-sach/phim-chieu-rap');
  assert.equal(ltMovie.searchParams.get('sort_lang'), 'long-tieng');
  assert.equal(ltMovie.searchParams.get('category'), null);

  await provider.listCatalog('popular-series', { genre: 'Phim Việt' });
  const vnSeries = new URL(requested[5]);
  assert.equal(vnSeries.pathname, '/v1/api/danh-sach/phim-bo');
  assert.equal(vnSeries.searchParams.get('country'), 'viet-nam');
  assert.equal(vnSeries.searchParams.get('category'), null);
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
