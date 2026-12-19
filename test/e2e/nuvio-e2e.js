'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const vm = require('node:vm');
const path = require('node:path');
const { execFile } = require('node:child_process');
const express = require('express');

const ROOT = path.resolve(__dirname, '../..');
require(path.join(ROOT, 'src/env')).loadDotEnv(path.join(ROOT, '.env'));
const routes = require(path.join(ROOT, 'src/routes'));

const TMDB_FIXTURES = {
  '872586': { title: 'Oppenheimer', original_title: 'Oppenheimer', release_date: '2023-07-19' },
  '1399': { name: 'Game of Thrones', original_name: 'Game of Thrones', first_air_date: '2011-04-17' }
};

function redact(text) {
  return String(text == null ? '' : text)
    .replace(/\/x\/[a-f0-9]+/gi, '/x/<redacted>')
    .replace(/([?&](?:token|key|sig|signature|ticket)=)[^&\s"'<>]+/gi, '$1<redacted>');
}

function execFileAsync(cmd, args, timeoutMs = 30000) {
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ ok: true, code: 0, stdout: String(stdout || ''), stderr: redact(stderr) });
          return;
        }
        resolve({
          ok: false,
          code: typeof err.code === 'number' ? err.code : -1,
          stdout: String(stdout || ''),
          stderr: redact(stderr || err.message)
        });
      }
    );
  });
}

function buildFfmpegHeaderArgs(headers = {}) {
  const args = [];
  const otherLines = [];
  for (const [k, v] of Object.entries(headers || {})) {
    if (!v || typeof v !== 'string') continue;
    const trimmed = v.trim();
    if (!trimmed) continue;
    if (k.toLowerCase() === 'user-agent') {
      args.push('-user_agent', trimmed);
    } else {
      otherLines.push(`${k}: ${trimmed}`);
    }
  }
  if (otherLines.length) {
    args.push('-headers', `${otherLines.join('\r\n')}\r\n`);
  }
  return args;
}

async function probeAndDecode(url, headers = {}) {
  const headerArgs = buildFfmpegHeaderArgs(headers);
  const probe = await execFileAsync(
    'ffprobe',
    [
      '-v', 'error',
      '-rw_timeout', '15000000',
      '-print_format', 'json',
      '-show_format',
      '-show_streams',
      ...headerArgs,
      url
    ],
    30000
  );

  let videoCodec = null;
  let width = 0;
  let height = 0;
  let audioCodec = null;
  let formatName = null;
  let duration = null;
  let probeOk = false;
  let error = null;

  if (probe.ok) {
    try {
      const info = JSON.parse(probe.stdout);
      const streams = Array.isArray(info.streams) ? info.streams : [];
      const video = streams.find((s) => s.codec_type === 'video');
      const audio = streams.find((s) => s.codec_type === 'audio');
      videoCodec = video ? video.codec_name : null;
      width = video ? Number(video.width) || 0 : 0;
      height = video ? Number(video.height) || 0 : 0;
      audioCodec = audio ? audio.codec_name : null;
      formatName = info.format ? info.format.format_name : null;
      duration = info.format ? info.format.duration : null;
      probeOk = Boolean(video && width > 0 && height > 0);
      if (!probeOk) error = 'no valid video stream found';
    } catch (e) {
      error = redact(`ffprobe json parse error: ${e.message}`);
    }
  } else {
    error = probe.stderr.trim().split('\n')[0] || `ffprobe exited ${probe.code}`;
  }

  let decodeOk = false;
  if (probeOk) {
    const decode = await execFileAsync(
      'ffmpeg',
      [
        '-v', 'error',
        '-rw_timeout', '15000000',
        ...headerArgs,
        '-i', url,
        '-t', '1',
        '-map', '0:v:0',
        '-f', 'null',
        '-'
      ],
      30000
    );
    decodeOk = decode.ok;
    if (!decodeOk) {
      error = decode.stderr.trim().split('\n')[0] || `ffmpeg exited ${decode.code}`;
    }
  }

  return { probeOk, decodeOk, videoCodec, width, height, audioCodec, formatName, duration, error };
}

function providerLabel(stream) {
  return String((stream && stream.name) || 'unknown').split('\n')[0].trim();
}

function assertSortedAndDeduped(streams) {
  const seen = new Set();
  let sawExternal = false;
  for (const s of streams) {
    assert.ok(s && typeof s.name === 'string' && s.name.length > 0, 'stream.name missing');
    assert.ok(typeof s.title === 'string' && s.title.length > 0, 'stream.title missing');
    assert.ok(s.behaviorHints && typeof s.behaviorHints === 'object', 'stream.behaviorHints missing');
    const key = s.url || s.externalUrl;
    assert.ok(key, 'stream missing url/externalUrl');
    assert.equal(seen.has(key), false, `duplicate stream URL: ${redact(key)}`);
    seen.add(key);
    if (s.externalUrl && !s.url) sawExternal = true;
    if (s.url) assert.equal(sawExternal, false, 'direct stream appeared after externalUrl stream');
  }
}

describe('Nuvio E2E verification', () => {
  let server;
  let baseUrl;
  let firstMovieId = null;
  let firstSeriesId = null;
  const collectedAddonStreams = [];

  before(async () => {
    const app = express();
    app.set('trust proxy', 1);
    app.use(routes);
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    if (!server) return;
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  it('Addon manifest, logo, and /health contract', async () => {
    const manifestRes = await fetch(`${baseUrl}/manifest.json`);
    assert.equal(manifestRes.status, 200);
    const manifest = await manifestRes.json();

    assert.ok(manifest.id);
    assert.ok(manifest.version);
    assert.ok(manifest.name);
    assert.ok(manifest.logo);
    assert.deepEqual(manifest.types, ['movie', 'series']);
    const resourceNames = manifest.resources.map((r) => r.name);
    assert.ok(resourceNames.includes('catalog'));
    assert.ok(resourceNames.includes('meta'));
    assert.ok(resourceNames.includes('stream'));
    const catalogRes = manifest.resources.find((r) => r.name === 'catalog');
    assert.deepEqual(catalogRes.idPrefixes, ['vietstream-']);
    assert.equal(manifest.catalogs.length, 4);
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
      assert.deepEqual(cat.extra.map((e) => e.name), ['genre', 'search', 'skip']);
      const genreExtra = cat.extra.find((e) => e.name === 'genre');
      assert.ok(Array.isArray(genreExtra.options) && genreExtra.options.length === 24);
      assert.ok(genreExtra.options.includes('Lồng Tiếng'));
      assert.ok(genreExtra.options.includes('Phim Việt'));
    }
    assert.ok(manifest.idPrefixes.includes('tt'));
    assert.ok(manifest.idPrefixes.includes('kk_'));
    if (process.env.XEM20_LOGIN && process.env.XEM20_PASSWORD) {
      assert.ok(manifest.idPrefixes.includes('x20_'));
    }

    const logoRes = await fetch(manifest.logo);
    assert.equal(logoRes.status, 200);
    assert.match(logoRes.headers.get('content-type') || '', /svg/i);
    assert.match(await logoRes.text(), /<svg/i);

    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.status, 'ok');
    assert.equal(typeof health.providers, 'object');
    assert.ok(health.providers !== null);
  });

  it('Catalog listing, pagination (skip), genre, and search', { timeout: 60000 }, async () => {
    const countPrefixes = (metas) => {
      const counts = {};
      for (const m of metas) {
        const prefix = String(m.id || '').split('_')[0];
        counts[prefix] = (counts[prefix] || 0) + 1;
      }
      return counts;
    };

    const popMovieRes = await fetch(`${baseUrl}/catalog/movie/vietstream-popular-movie.json`);
    assert.equal(popMovieRes.status, 200);
    const popMovie = await popMovieRes.json();
    assert.ok(Array.isArray(popMovie.metas) && popMovie.metas.length > 0, 'popular movie catalog empty');
    assert.ok(popMovie.metas.every((m) => m.id && m.type === 'movie'));
    firstMovieId = popMovie.metas[0].id;
    console.log('[e2e:catalog] popular-movie:', popMovie.metas.length, JSON.stringify(countPrefixes(popMovie.metas)));

    const trendMovieRes = await fetch(`${baseUrl}/catalog/movie/vietstream-trending-movie.json`);
    assert.equal(trendMovieRes.status, 200);
    const trendMovie = await trendMovieRes.json();
    assert.ok(Array.isArray(trendMovie.metas) && trendMovie.metas.length > 0, 'trending movie catalog empty');
    assert.ok(trendMovie.metas.every((m) => m.id && m.type === 'movie'));
    console.log('[e2e:catalog] trending-movie:', trendMovie.metas.length, JSON.stringify(countPrefixes(trendMovie.metas)));

    const popSeriesRes = await fetch(`${baseUrl}/catalog/series/vietstream-popular-series.json`);
    assert.equal(popSeriesRes.status, 200);
    const popSeries = await popSeriesRes.json();
    assert.ok(Array.isArray(popSeries.metas) && popSeries.metas.length > 0, 'popular series catalog empty');
    assert.ok(popSeries.metas.every((m) => m.id && m.type === 'series'));
    firstSeriesId = popSeries.metas[0].id;
    console.log('[e2e:catalog] popular-series:', popSeries.metas.length, JSON.stringify(countPrefixes(popSeries.metas)));

    const trendSeriesRes = await fetch(`${baseUrl}/catalog/series/vietstream-trending-series.json`);
    assert.equal(trendSeriesRes.status, 200);
    const trendSeries = await trendSeriesRes.json();
    assert.ok(Array.isArray(trendSeries.metas) && trendSeries.metas.length > 0, 'trending series catalog empty');
    assert.ok(trendSeries.metas.every((m) => m.id && m.type === 'series'));
    console.log('[e2e:catalog] trending-series:', trendSeries.metas.length, JSON.stringify(countPrefixes(trendSeries.metas)));

    const page2Res = await fetch(`${baseUrl}/catalog/movie/vietstream-popular-movie/skip=20.json`);
    assert.equal(page2Res.status, 200);
    const page2 = await page2Res.json();
    assert.ok(Array.isArray(page2.metas) && page2.metas.length > 0, 'page 2 movie catalog empty');
    const page1Ids = new Set(popMovie.metas.map((m) => m.id));
    assert.ok(page2.metas.some((m) => !page1Ids.has(m.id)), 'skip=20 returned identical items to page 1');

    const genreMovieRes = await fetch(`${baseUrl}/catalog/movie/vietstream-popular-movie/genre=H%C3%A0nh%20%C4%90%E1%BB%99ng.json`);
    assert.equal(genreMovieRes.status, 200);
    const genreMovie = await genreMovieRes.json();
    assert.ok(Array.isArray(genreMovie.metas) && genreMovie.metas.length > 0, 'genre movie catalog empty');
    assert.ok(genreMovie.metas.every((m) => m.type === 'movie'));
    console.log('[e2e:catalog] genre movie Hành Động:', genreMovie.metas.length, JSON.stringify(countPrefixes(genreMovie.metas)));

    const genreSeriesRes = await fetch(`${baseUrl}/catalog/series/vietstream-popular-series/genre=H%C3%A0nh%20%C4%90%E1%BB%99ng.json`);
    assert.equal(genreSeriesRes.status, 200);
    const genreSeries = await genreSeriesRes.json();
    assert.ok(Array.isArray(genreSeries.metas) && genreSeries.metas.length > 0, 'genre series catalog empty');
    assert.ok(genreSeries.metas.every((m) => m.type === 'series'));
    console.log('[e2e:catalog] genre series Hành Động:', genreSeries.metas.length, JSON.stringify(countPrefixes(genreSeries.metas)));

    const genreLtRes = await fetch(`${baseUrl}/catalog/movie/vietstream-popular-movie/genre=L%E1%BB%93ng%20Ti%E1%BA%BFng.json`);
    assert.equal(genreLtRes.status, 200);
    const genreLt = await genreLtRes.json();
    assert.ok(Array.isArray(genreLt.metas) && genreLt.metas.length > 0, 'genre movie Lồng Tiếng empty');
    assert.ok(genreLt.metas.every((m) => m.type === 'movie'));
    console.log('[e2e:catalog] genre movie Lồng Tiếng:', genreLt.metas.length, JSON.stringify(countPrefixes(genreLt.metas)));

    const genreVnRes = await fetch(`${baseUrl}/catalog/movie/vietstream-popular-movie/genre=Phim%20Vi%E1%BB%87t.json`);
    assert.equal(genreVnRes.status, 200);
    const genreVn = await genreVnRes.json();
    assert.ok(Array.isArray(genreVn.metas) && genreVn.metas.length > 0, 'genre movie Phim Việt empty');
    assert.ok(genreVn.metas.every((m) => m.type === 'movie'));
    console.log('[e2e:catalog] genre movie Phim Việt:', genreVn.metas.length, JSON.stringify(countPrefixes(genreVn.metas)));

    const searchRes = await fetch(`${baseUrl}/catalog/movie/vietstream-popular-movie/search=Oppenheimer.json`);
    assert.equal(searchRes.status, 200);
    const search = await searchRes.json();
    assert.ok(Array.isArray(search.metas) && search.metas.length > 0, 'search catalog empty');
    console.log('[e2e:catalog] search Oppenheimer:', search.metas.length, JSON.stringify(countPrefixes(search.metas)));
  });

  it('Meta + episode picking + direct slug streams', { timeout: 60000 }, async () => {
    assert.ok(firstMovieId, 'firstMovieId missing from catalog test');
    assert.ok(firstSeriesId, 'firstSeriesId missing from catalog test');

    const movieMetaRes = await fetch(`${baseUrl}/meta/movie/${encodeURIComponent(firstMovieId)}.json`);
    assert.equal(movieMetaRes.status, 200);
    const movieMeta = (await movieMetaRes.json()).meta;
    assert.equal(movieMeta.id, firstMovieId);
    assert.ok(movieMeta.name);

    const movieStreamRes = await fetch(`${baseUrl}/stream/movie/${encodeURIComponent(firstMovieId)}.json`);
    assert.equal(movieStreamRes.status, 200);
    const movieStreams = (await movieStreamRes.json()).streams;
    assert.ok(Array.isArray(movieStreams) && movieStreams.length > 0, 'direct movie slug returned no streams');

    const seriesMetaRes = await fetch(`${baseUrl}/meta/series/${encodeURIComponent(firstSeriesId)}.json`);
    assert.equal(seriesMetaRes.status, 200);
    const seriesMeta = (await seriesMetaRes.json()).meta;
    assert.equal(seriesMeta.id, firstSeriesId);
    assert.ok(Array.isArray(seriesMeta.videos) && seriesMeta.videos.length > 0, 'series meta missing videos[]');
    const firstEp = seriesMeta.videos[0];
    assert.ok(firstEp.id && firstEp.season && firstEp.episode && firstEp.title);

    const epStreamRes = await fetch(`${baseUrl}/stream/series/${encodeURIComponent(firstEp.id)}.json`);
    assert.equal(epStreamRes.status, 200);
    const epStreams = (await epStreamRes.json()).streams;
    assert.ok(Array.isArray(epStreams) && epStreams.length > 0, 'direct episode slug returned no streams');
  });

  it('IMDb movie & series stream resolution, sorting, deduplication, and cache speed', { timeout: 60000 }, async () => {
    const movieColdRes = await fetch(`${baseUrl}/stream/movie/tt15398776.json`);
    assert.equal(movieColdRes.status, 200);
    const movieCold = (await movieColdRes.json()).streams;
    assert.ok(Array.isArray(movieCold) && movieCold.length >= 1, 'Oppenheimer returned no streams');
    assertSortedAndDeduped(movieCold);

    const tMovieWarm = Date.now();
    const movieWarmRes = await fetch(`${baseUrl}/stream/movie/tt15398776.json`);
    const movieWarmMs = Date.now() - tMovieWarm;
    assert.equal(movieWarmRes.status, 200);
    const movieWarm = (await movieWarmRes.json()).streams;
    assert.equal(movieWarm.length, movieCold.length);
    assert.ok(movieWarmMs < 100, `expected warm movie cache <100ms, got ${movieWarmMs}ms`);

    const seriesColdRes = await fetch(`${baseUrl}/stream/series/tt0944947:1:1.json`);
    assert.equal(seriesColdRes.status, 200);
    const seriesCold = (await seriesColdRes.json()).streams;
    assert.ok(Array.isArray(seriesCold) && seriesCold.length >= 1, 'Game of Thrones S1E1 returned no streams');
    assertSortedAndDeduped(seriesCold);

    const tSeriesWarm = Date.now();
    const seriesWarmRes = await fetch(`${baseUrl}/stream/series/tt0944947:1:1.json`);
    const seriesWarmMs = Date.now() - tSeriesWarm;
    assert.equal(seriesWarmRes.status, 200);
    const seriesWarm = (await seriesWarmRes.json()).streams;
    assert.equal(seriesWarm.length, seriesCold.length);
    assert.ok(seriesWarmMs < 100, `expected warm series cache <100ms, got ${seriesWarmMs}ms`);

    console.log(`[e2e] IMDb streams: Oppenheimer=${movieCold.length} (warm ${movieWarmMs}ms), GoT S1E1=${seriesCold.length} (warm ${seriesWarmMs}ms)`);
    collectedAddonStreams.push(...movieCold, ...seriesCold);
  });

  it('Real playback & HLS proxy decode verification (ffprobe + ffmpeg)', { timeout: 120000 }, async () => {
    const byProvider = new Map();
    for (const s of collectedAddonStreams) {
      if (!s.url) continue;
      const prov = providerLabel(s);
      if (!byProvider.has(prov)) byProvider.set(prov, s);
    }
    assert.ok(byProvider.size >= 1, 'no direct playable streams collected from addon');

    const proxiedStream = [...byProvider.values()].find((s) => s.url.includes('/hls/manifest.m3u8'));
    if (proxiedStream) {
      const m3u8Res = await fetch(proxiedStream.url);
      assert.equal(m3u8Res.status, 200, 'proxied manifest.m3u8 returned non-200');
      assert.match(m3u8Res.headers.get('content-type') || '', /mpegurl/i);
      const text = await m3u8Res.text();
      assert.ok(text.trim().startsWith('#EXTM3U'), 'proxied manifest did not start with #EXTM3U');
      assert.ok(text.includes('/hls/'), 'proxied manifest did not rewrite URLs to /hls/');
    }

    const results = [];
    for (const [provider, stream] of byProvider.entries()) {
      const headers = (stream.behaviorHints && stream.behaviorHints.proxyHeaders && stream.behaviorHints.proxyHeaders.request) || {};
      const report = await probeAndDecode(stream.url, headers);
      results.push({ provider, url: redact(stream.url), ...report });
      console.log('[e2e:addon]', JSON.stringify({
        provider,
        probeOk: report.probeOk,
        decodeOk: report.decodeOk,
        videoCodec: report.videoCodec,
        width: report.width,
        height: report.height,
        audioCodec: report.audioCodec,
        error: report.error
      }));
    }

    for (const r of results) {
      assert.equal(r.probeOk, true, `addon ${r.provider} failed ffprobe: ${r.error}`);
      assert.equal(r.decodeOk, true, `addon ${r.provider} failed ffmpeg 1s decode: ${r.error}`);
    }
    assert.ok(results.length >= Math.min(2, byProvider.size));
  });

  it('Standalone nuvio-plugin QuickJS-sandbox E2E + playback decode', { timeout: 120000 }, async () => {
    const manifestRes = await fetch(`${baseUrl}/nuvio-plugin/manifest.json`);
    assert.equal(manifestRes.status, 200);
    const manifest = await manifestRes.json();
    const scraper = (manifest.scrapers || []).find((s) => s.id === 'vietstream');
    assert.ok(scraper, 'vietstream scraper missing in plugin manifest');
    assert.equal(scraper.filename, 'providers/vietstream.js');

    const logoRes = await fetch(scraper.logo);
    assert.equal(logoRes.status, 200);
    assert.match(logoRes.headers.get('content-type') || '', /svg/i);
    assert.match(await logoRes.text(), /<svg/i);

    const scriptRes = await fetch(`${baseUrl}/nuvio-plugin/${scraper.filename}`);
    assert.equal(scriptRes.status, 200);
    const source = await scriptRes.text();

    const realFetch = global.fetch;
    const sandboxFetch = async (url, opts = {}) => {
      if (opts && opts.headers) {
        for (const [k, v] of Object.entries(opts.headers)) {
          assert.equal(typeof v, 'string', `plugin sent non-string header "${k}" to ${redact(url)}`);
        }
      }
      const u = String(url);
      if (u.includes('api.themoviedb.org')) {
        const match = u.match(/\/(?:movie|tv)\/(\d+)\?/);
        const body = match ? TMDB_FIXTURES[match[1]] : null;
        return {
          ok: Boolean(body),
          status: body ? 200 : 404,
          json: async () => body || {},
          text: async () => JSON.stringify(body || {})
        };
      }
      return realFetch(url, opts);
    };

    const sandbox = {
      fetch: sandboxFetch,
      atob: globalThis.atob,
      URL: globalThis.URL,
      URLSearchParams: globalThis.URLSearchParams,
      encodeURIComponent,
      decodeURIComponent,
      console: {
        log: () => {},
        warn: (...args) => console.log('[plugin:warn]', redact(args.join(' '))),
        error: (...args) => console.log('[plugin:err]', redact(args.join(' ')))
      },
      TMDB_API_KEY: 'e2e-mock-key',
      SCRAPER_SETTINGS: {}
    };
    const context = vm.createContext(sandbox);
    vm.runInContext(source, context, { filename: 'providers/vietstream.js', timeout: 10000 });
    assert.equal(typeof sandbox.getStreams, 'function', 'plugin did not register getStreams');
    assert.equal(typeof sandbox.Buffer, 'undefined');
    assert.equal(typeof sandbox.setTimeout, 'undefined');
    assert.equal(typeof sandbox.require, 'undefined');
    assert.equal(typeof sandbox.process, 'undefined');

    const movieStreams = await sandbox.getStreams('872586', 'movie');
    const tvStreams = await sandbox.getStreams('1399', 'tv', 1, 1);
    assert.ok(Array.isArray(movieStreams) && movieStreams.length >= 1, 'plugin Oppenheimer returned no streams');
    assert.ok(Array.isArray(tvStreams) && tvStreams.length >= 1, 'plugin GoT S1E1 returned no streams');

    const allPluginStreams = [...movieStreams, ...tvStreams];
    for (const s of allPluginStreams) {
      assert.ok(s.name && s.title && s.url && s.quality, 'plugin stream missing required fields');
      assert.equal(s.type, 'hls');
      assert.ok(s.headers && typeof s.headers['User-Agent'] === 'string' && typeof s.headers.Referer === 'string');
    }

    const byProvider = new Map();
    for (const s of allPluginStreams) {
      if (!byProvider.has(s.provider)) byProvider.set(s.provider, s);
    }

    const reports = [];
    for (const [provider, stream] of byProvider.entries()) {
      const report = await probeAndDecode(stream.url, stream.headers);
      reports.push({ provider, ...report });
      console.log('[e2e:plugin]', JSON.stringify({
        provider,
        probeOk: report.probeOk,
        decodeOk: report.decodeOk,
        videoCodec: report.videoCodec,
        width: report.width,
        height: report.height,
        audioCodec: report.audioCodec,
        error: report.error
      }));
    }

    const nonPhim4k = reports.filter((r) => String(r.provider).toLowerCase() !== 'phim4k');
    for (const r of nonPhim4k) {
      assert.equal(r.probeOk, true, `plugin ${r.provider} failed ffprobe: ${r.error}`);
      assert.equal(r.decodeOk, true, `plugin ${r.provider} failed ffmpeg 1s decode: ${r.error}`);
    }
    assert.ok(reports.some((r) => r.probeOk && r.decodeOk), 'expected at least 1 plugin stream to decode');
  });
});
