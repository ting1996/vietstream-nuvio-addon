'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');

const BaseProvider = require('../src/providers/base');
const { NguoncProvider } = require('../src/providers/nguonc');
const { Phim4kProvider, extractVsmovMasterUrl } = require('../src/providers/phim4k');
const { extractVsmovMasterUrl: pluginExtractVsmovMasterUrl } = require('../nuvio-plugin/providers/vietstream.js');
const routes = require('../src/routes');

test('BaseProvider.makeStream sets notWebReady based on request headers', () => {
  const provider = new BaseProvider({ id: 'demo', name: 'Demo', prefix: 'd_', referer: 'https://demo.example/' });

  const withoutHeaders = provider.makeStream({
    movieName: 'Test Movie',
    epLabel: 'Full',
    audio: 'Vietsub',
    quality: 'HD',
    url: 'https://cdn.example/index.m3u8'
  });
  assert.equal(withoutHeaders.behaviorHints.notWebReady, false);
  assert.equal(withoutHeaders.behaviorHints.proxyHeaders, undefined);

  const withHeaders = provider.makeStream({
    movieName: 'Test Movie',
    epLabel: 'Full',
    audio: 'Vietsub',
    quality: 'HD',
    url: 'https://cdn.example/index.m3u8',
    headers: { Referer: 'https://demo.example/', Origin: 'https://demo.example' }
  });
  assert.equal(withHeaders.behaviorHints.notWebReady, true);
  assert.deepEqual(withHeaders.behaviorHints.proxyHeaders, {
    request: { Referer: 'https://demo.example/', Origin: 'https://demo.example' }
  });
});

test('NguoncProvider.streamsFromDetail returns direct URLs with client-side headers', async () => {
  const provider = new NguoncProvider({
    id: 'nguonc',
    name: 'NguonC',
    prefix: 'nc_',
    apiUrl: 'https://phim.nguonc.com/api',
    siteUrl: 'https://phim.nguonc.com',
    referer: 'https://phim.nguonc.com/'
  });

  const detail = {
    name: 'Demo NguonC',
    type: 'movie',
    quality: 'HD',
    lang: 'Vietsub',
    servers: [
      {
        serverName: 'Vietsub #1',
        items: [{ name: 'Full', slug: 'full', m3u8: 'https://cdn.nguonc.example/master.m3u8' }]
      }
    ]
  };

  const streams = await provider.streamsFromDetail(detail, {});
  assert.equal(streams.length, 1);
  assert.equal(streams[0].url, 'https://cdn.nguonc.example/master.m3u8');
  assert.equal(streams[0].behaviorHints.notWebReady, true);
  assert.equal(streams[0].behaviorHints.proxyHeaders.request.Referer, 'https://phim.nguonc.com/');
  assert.equal(streams[0].behaviorHints.proxyHeaders.request.Origin, 'https://phim.nguonc.com');
  assert.ok(streams[0].behaviorHints.proxyHeaders.request['User-Agent']);
});

test('Phim4kProvider.streamsFromDetail returns direct URLs with client-side headers', async () => {
  const provider = new Phim4kProvider({
    id: 'phim4k',
    name: 'Phim4K',
    prefix: 'p4k_',
    apiUrl: 'https://vsmov.com/api',
    siteUrl: 'https://vsmov.com',
    referer: 'https://vsmov.com/'
  });

  const detail = {
    name: 'Demo Phim4K',
    type: 'movie',
    quality: '4K',
    lang: 'Vietsub',
    servers: [
      {
        serverName: 'Vietsub 4K',
        items: [{ name: 'Full', slug: 'full', filename: 'Demo.2160p', m3u8: 'https://cdn.vsmov.example/master.m3u8' }]
      }
    ]
  };

  const streams = await provider.streamsFromDetail(detail, {});
  assert.equal(streams.length, 1);
  assert.equal(streams[0].url, 'https://cdn.vsmov.example/master.m3u8');
  assert.equal(streams[0].behaviorHints.notWebReady, true);
  assert.equal(streams[0].behaviorHints.proxyHeaders.request.Referer, 'https://vsmov.com/');
  assert.equal(streams[0].behaviorHints.proxyHeaders.request.Origin, 'https://vsmov.com');
  assert.ok(streams[0].behaviorHints.proxyHeaders.request['User-Agent']);
});

test('Phim4kProvider.streamsFromDetail uses PHIM4K_WORKER_URL without client-side proxyHeaders', async () => {
  const provider = new Phim4kProvider({
    id: 'phim4k',
    name: 'Phim4K',
    prefix: 'p4k_',
    apiUrl: 'https://vsmov.com/api',
    siteUrl: 'https://vsmov.com',
    referer: 'https://vsmov.com/',
    workerUrl: 'https://vietstream-phim4k-proxy.example.workers.dev/'
  });

  const detail = {
    name: 'Demo Phim4K Worker',
    type: 'movie',
    quality: '4K',
    lang: 'Vietsub',
    servers: [
      {
        serverName: 'Vietsub 4K',
        items: [{ name: 'Full', slug: 'full', filename: 'Demo.2160p', m3u8: 'https://v10.streamvsmov.com/stream/demo/master.m3u8' }]
      }
    ]
  };

  const streams = await provider.streamsFromDetail(detail, {});
  assert.equal(streams.length, 1);
  assert.ok(streams[0].url.startsWith('https://vietstream-phim4k-proxy.example.workers.dev/manifest.m3u8?url='));
  assert.equal(streams[0].behaviorHints.notWebReady, false);
  assert.equal(streams[0].behaviorHints.proxyHeaders, undefined);

  const parsed = new URL(streams[0].url);
  assert.equal(
    Buffer.from(parsed.searchParams.get('url'), 'base64url').toString('utf8'),
    'https://v10.streamvsmov.com/stream/demo/master.m3u8'
  );
  assert.equal(
    Buffer.from(parsed.searchParams.get('ref'), 'base64url').toString('utf8'),
    'https://vsmov.com/'
  );
  assert.equal(
    Buffer.from(parsed.searchParams.get('origin'), 'base64url').toString('utf8'),
    'https://vsmov.com'
  );
});

test('routes do not mount removed /hls/* endpoints', async () => {
  const app = express();
  app.use(routes);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    const manifestRes = await fetch(`http://127.0.0.1:${port}/hls/manifest.m3u8?url=abc`);
    const segRes = await fetch(`http://127.0.0.1:${port}/hls/seg?url=abc`);
    assert.equal(manifestRes.status, 404);
    assert.equal(segRes.status, 404);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('extractVsmovMasterUrl prefers signedMasterUrl and signed m3u8 URLs over baseUrl/videoHash', () => {
  const signedHtml = `
    <script>
      const playerOptions = {
        enableSignedUrl: true,
        signedMasterUrl: "https://v1.streamvsmov.com/stream/abc/master.m3u8?expires=1798519780&signature=deadbeef"
      };
      const baseUrl = "https://v1.streamvsmov.com";
      const videoHash = "abc";
    </script>
  `;
  const signedExpected = 'https://v1.streamvsmov.com/stream/abc/master.m3u8?expires=1798519780&signature=deadbeef';
  assert.equal(extractVsmovMasterUrl(signedHtml), signedExpected);
  assert.equal(pluginExtractVsmovMasterUrl(signedHtml), signedExpected);

  const relativeSignedHtml = `
    <script>
      const playerOptions = {
        enableSignedUrl: true,
        signedMasterUrl: "/stream/abc/master.m3u8?expires=123&signature=xyz"
      };
      const baseUrl = "https://v1.streamvsmov.com/";
      const videoHash = "abc";
    </script>
  `;
  const relativeExpected = 'https://v1.streamvsmov.com/stream/abc/master.m3u8?expires=123&signature=xyz';
  assert.equal(extractVsmovMasterUrl(relativeSignedHtml), relativeExpected);
  assert.equal(pluginExtractVsmovMasterUrl(relativeSignedHtml), relativeExpected);

  const unsignedHtml = `
    <script>
      const playerOptions = {
        enableSignedUrl: true,
        signedMasterUrl: ""
      };
      const baseUrl = "https://v5.streamvsmov.com";
      const videoHash = "abc";
    </script>
  `;
  const unsignedExpected = 'https://v5.streamvsmov.com/stream/abc/master.m3u8';
  assert.equal(extractVsmovMasterUrl(unsignedHtml), unsignedExpected);
  assert.equal(pluginExtractVsmovMasterUrl(unsignedHtml), unsignedExpected);

  const disabledHtml = `
    <script>
      const playerOptions = {
        enableSignedUrl: false,
        signedMasterUrl: "https://v5.streamvsmov.com/stream/abc/master.m3u8?expires=1&signature=stale"
      };
      const baseUrl = "https://v5.streamvsmov.com";
      const videoHash = "abc";
    </script>
  `;
  assert.equal(extractVsmovMasterUrl(disabledHtml), unsignedExpected);
  assert.equal(pluginExtractVsmovMasterUrl(disabledHtml), unsignedExpected);

  const inlineSignedHtml = `
    <script>
      const baseUrl = "https://v2.streamvsmov.com";
      const videoHash = "abc";
      const fallback = "https://v2.streamvsmov.com/stream/abc/master.m3u8?expires=999&amp;signature=cafebabe";
    </script>
  `;
  const inlineExpected = 'https://v2.streamvsmov.com/stream/abc/master.m3u8?expires=999&signature=cafebabe';
  assert.equal(extractVsmovMasterUrl(inlineSignedHtml), inlineExpected);
  assert.equal(pluginExtractVsmovMasterUrl(inlineSignedHtml), inlineExpected);

  const directOnlyHtml = '<script>var src = "https://cdn.example/video/index.m3u8";</script>';
  const directExpected = 'https://cdn.example/video/index.m3u8';
  assert.equal(extractVsmovMasterUrl(directOnlyHtml), directExpected);
  assert.equal(pluginExtractVsmovMasterUrl(directOnlyHtml), directExpected);

  assert.equal(extractVsmovMasterUrl(null), null);
  assert.equal(pluginExtractVsmovMasterUrl(''), null);
});

test('Phim4kProvider.resolveEmbed and streamsFromDetail preserve signed query params', async () => {
  const signedUrl = 'https://v1.streamvsmov.com/stream/abc/master.m3u8?expires=1798519780&signature=deadbeef';
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`
      <script>
        const playerOptions = {
          signedMasterUrl: "${signedUrl}"
        };
        const baseUrl = "https://v1.streamvsmov.com";
        const videoHash = "abc";
      </script>
    `);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const embedUrl = `http://127.0.0.1:${port}/video/abc`;

  try {
    const provider = new Phim4kProvider({
      id: 'phim4k',
      name: 'Phim4K',
      prefix: 'p4k_',
      apiUrl: 'https://vsmov.com/api',
      siteUrl: 'https://vsmov.com',
      referer: 'https://vsmov.com/',
      workerUrl: 'https://vietstream-phim4k-proxy.example.workers.dev'
    });

    const resolved = await provider.resolveEmbed(embedUrl);
    assert.equal(resolved, signedUrl);

    const streams = await provider.streamsFromDetail({
      name: 'Signed 4K Demo',
      type: 'movie',
      quality: '4K',
      lang: 'Vietsub',
      servers: [
        {
          serverName: '4K',
          items: [{ name: 'Full', slug: 'full', filename: 'Full', embed: embedUrl }]
        }
      ]
    }, {});

    assert.equal(streams.length, 1);
    const parsed = new URL(streams[0].url);
    assert.equal(Buffer.from(parsed.searchParams.get('url'), 'base64url').toString('utf8'), signedUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
