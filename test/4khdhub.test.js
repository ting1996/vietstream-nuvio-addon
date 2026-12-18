'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildManifest } = require('../src/manifest');
const {
  rot13,
  decodeRedirectPayload,
  parseSearchCards,
  parseMovieDownloads,
  parseSeriesEpisodeDownloads,
  extractHubCloudLinks
} = require('../src/providers/4khdhub');

test('decodeRedirectPayload decodes base64 -> base64 -> rot13 -> base64 JSON', () => {
  const targetUrl = 'https://hubcloud.mov/drive/imx13ptkm3kyley';
  const json = JSON.stringify({ o: Buffer.from(targetUrl).toString('base64') });
  const step4 = Buffer.from(json).toString('base64');
  const step3 = rot13(step4);
  const step2 = Buffer.from(step3).toString('base64');
  const step1 = Buffer.from(step2).toString('base64');
  const html = `<script>s('o','${step1}',180*1000);</script>`;

  assert.equal(decodeRedirectPayload(html), targetUrl);
});

test('parseSearchCards parses movie and series cards', () => {
  const html = `
    <a class="movie-card" href="/the-dark-knight-movie-465/">
      <img data-src="/img/dk.jpg" />
      <div class="movie-card-title">The Dark Knight [4K]</div>
      <div class="movie-card-meta">2008</div>
      <span class="movie-card-format">2160p</span>
      <span class="movie-card-format">English</span>
      <span class="movie-card-format">Movies</span>
    </a>
    <a class="movie-card" href="/breaking-bad-series-1385/">
      <img src="https://cdn.example.com/bb.jpg" />
      <div class="movie-card-title">Breaking Bad</div>
      <div class="movie-card-meta">2008 • S01-S05</div>
      <span class="movie-card-format">1080p</span>
      <span class="movie-card-format">Series</span>
    </a>
  `;
  const cards = parseSearchCards(html, 'https://4khdhub.lol');
  assert.equal(cards.length, 2);
  assert.deepEqual(cards[0], {
    slug: 'the-dark-knight-movie-465',
    name: 'The Dark Knight',
    originalName: 'The Dark Knight',
    year: 2008,
    type: 'movie',
    poster: 'https://4khdhub.lol/img/dk.jpg',
    background: 'https://4khdhub.lol/img/dk.jpg',
    quality: '4K',
    lang: 'English'
  });
  assert.equal(cards[1].type, 'series');
  assert.equal(cards[1].slug, 'breaking-bad-series-1385');
  assert.equal(cards[1].quality, '1080p');
});

test('parseMovieDownloads and parseSeriesEpisodeDownloads extract exact items', () => {
  const movieHtml = `
    <div class="download-item">
      <div class="file-title">Movie.2024.2160p.WEB-DL.mkv</div>
      <span>12.5 GB</span>
      <a href="https://greenmotors.club/?id=abc">Download HubCloud</a>
      <a href="https://greenmotors.club/?id=def">Download HubDrive</a>
    </div>
  `;
  const movieEntries = parseMovieDownloads(movieHtml);
  assert.equal(movieEntries.length, 1);
  assert.equal(movieEntries[0].quality, '4K');
  assert.equal(movieEntries[0].size, '12.5 GB');
  assert.equal(movieEntries[0].hubCloudUrl, 'https://greenmotors.club/?id=abc');

  const seriesHtml = `
    <div class="season-item">
      <div class="episode-number">S05</div>
      <div class="episode-download-item">
        <div class="episode-file-title">Show S05E01 1080p.mkv</div>
        <span>1.8 GB</span>
        <a href="https://greenmotors.club/?id=s5e1">Download HubCloud</a>
      </div>
      <div class="episode-download-item">
        <div class="episode-file-title">Show S05E02 1080p.mkv</div>
        <span>1.9 GB</span>
        <a href="https://greenmotors.club/?id=s5e2">Download HubCloud</a>
      </div>
    </div>
  `;
  const epEntries = parseSeriesEpisodeDownloads(seriesHtml, 5, 2);
  assert.equal(epEntries.length, 1);
  assert.equal(epEntries[0].hubCloudUrl, 'https://greenmotors.club/?id=s5e2');
});

test('extractHubCloudLinks keeps direct R2/PixelServer links and drops IP-locked workers', () => {
  const html = `
    <title>Movie.2160p.mkv</title>
    <div id="size">20.5 GB</div>
    <a href="https://556138dca7367763ed46eecaa4284eca.r2.cloudflarestorage.com/hub3/Movie [2160p].mkv">Download [FSLv2 Server]</a>
    <a href="https://bsnl.server96.workers.dev/abc">Download File [20.5 GB]</a>
    <a href="https://play4u.pages.dev/?u=abc">Watch Online</a>
    <a href="https://pixeldrain.com/u/xyz123">PixelServer</a>
    <a href="https://hub.pyramid.surf/dead">Download File</a>
    <a href="https://t.me/hubcloudreport">@Telegram Group</a>
  `;
  const links = extractHubCloudLinks(html, { quality: '4K', size: '20.5 GB' });
  assert.deepEqual(
    links.map((l) => ({ server: l.server, url: l.url, quality: l.quality })),
    [
      {
        server: 'R2 Direct',
        url: 'https://556138dca7367763ed46eecaa4284eca.r2.cloudflarestorage.com/hub3/Movie%20[2160p].mkv',
        quality: '4K'
      },
      { server: 'PixelServer', url: 'https://pixeldrain.com/api/file/xyz123', quality: '4K' }
    ]
  );
});

test('4khdhub provider does not proxy streams through Render', () => {
  const { PROVIDERS } = require('../src/config');
  assert.equal(PROVIDERS['4khdhub'].proxy, false);
});

test('buildManifest exposes 4KHDHub movie and series catalogs', () => {
  const manifest = buildManifest('https://example.com');
  const mCat = manifest.catalogs.find((c) => c.id === '4khdhub-movies');
  const sCat = manifest.catalogs.find((c) => c.id === '4khdhub-series');
  assert.ok(mCat);
  assert.equal(mCat.type, 'movie');
  assert.equal(mCat.name, 'Movies 4K (4KHDHub)');
  assert.ok(sCat);
  assert.equal(sCat.type, 'series');
  assert.equal(sCat.name, 'Series 4K (4KHDHub)');
});
