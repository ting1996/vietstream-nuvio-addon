'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const { router, b64e, findTsSyncOffset } = require('../src/hls-proxy');

function makeTsPackets(count, fillBase = 0x10) {
  const packets = [];
  for (let p = 0; p < count; p++) {
    const pkt = Buffer.alloc(188, (fillBase + p) & 0xff);
    pkt[0] = 0x47;
    pkt[1] = 0x40;
    pkt[2] = 0x00;
    pkt[3] = 0x10 + (p % 16);
    packets.push(pkt);
  }
  return Buffer.concat(packets);
}

function makeFakePngPrefix(paddingBytes = 128) {
  const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.from([
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde
  ]);
  const idat = Buffer.from([0x00, 0x00, 0x00, 0x02, 0x49, 0x44, 0x41, 0x54, 0x78, 0xda, 0x00, 0x00, 0x00, 0x00]);
  const iend = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
  const pad = Buffer.alloc(paddingBytes, 0xff);
  return Buffer.concat([pngSig, ihdr, idat, iend, pad]);
}

test('findTsSyncOffset detects TS offset after fake PNG + padding', () => {
  const prefix = makeFakePngPrefix(135);
  const ts = makeTsPackets(4);
  const combined = Buffer.concat([prefix, ts]);
  assert.equal(findTsSyncOffset(combined), prefix.length);
});

test('findTsSyncOffset returns -1 for clean MPEG-TS starting at byte 0', () => {
  const ts = makeTsPackets(4);
  assert.equal(findTsSyncOffset(ts), -1);
});

test('findTsSyncOffset returns -1 for plain PNG without TS packets', () => {
  const png = makeFakePngPrefix(32);
  assert.equal(findTsSyncOffset(png), -1);
});

test('GET /hls/seg strips fake PNG header and rewrites headers/content-length', async () => {
  const tsPayload = makeTsPackets(6, 0x20);
  const fakePng = Buffer.concat([makeFakePngPrefix(135), tsPayload]);

  const upstream = http.createServer((req, res) => {
    if (req.url === '/seg.png') {
      res.writeHead(200, {
        'Content-Type': 'image/png',
        'Content-Length': String(fakePng.length)
      });
      res.end(fakePng);
      return;
    }
    if (req.url === '/seg.ts') {
      res.writeHead(200, {
        'Content-Type': 'video/mp2t',
        'Content-Length': String(tsPayload.length)
      });
      res.end(tsPayload);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upPort = upstream.address().port;

  const app = express();
  app.use('/', router);
  const proxyServer = http.createServer(app);
  await new Promise((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
  const proxyPort = proxyServer.address().port;

  try {
    const pngTarget = `http://127.0.0.1:${upPort}/seg.png`;
    const pngRes = await fetch(`http://127.0.0.1:${proxyPort}/hls/seg?url=${b64e(pngTarget)}&ref=&origin=`);
    assert.equal(pngRes.status, 200);
    assert.equal(pngRes.headers.get('content-type'), 'video/mp2t');
    assert.equal(pngRes.headers.get('content-length'), String(tsPayload.length));
    const pngBody = Buffer.from(await pngRes.arrayBuffer());
    assert.deepEqual(pngBody, tsPayload);
    assert.equal(pngBody[0], 0x47);

    const tsTarget = `http://127.0.0.1:${upPort}/seg.ts`;
    const tsRes = await fetch(`http://127.0.0.1:${proxyPort}/hls/seg?url=${b64e(tsTarget)}&ref=&origin=`);
    assert.equal(tsRes.status, 200);
    assert.equal(tsRes.headers.get('content-type'), 'video/mp2t');
    assert.equal(tsRes.headers.get('content-length'), String(tsPayload.length));
    const tsBody = Buffer.from(await tsRes.arrayBuffer());
    assert.deepEqual(tsBody, tsPayload);
  } finally {
    await new Promise((resolve) => proxyServer.close(resolve));
    await new Promise((resolve) => upstream.close(resolve));
  }
});

test('GET and HEAD /hls/seg support Range requests for direct MKV files', async () => {
  const mkvData = Buffer.concat([
    Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0xa3, 0x42, 0x86, 0x81]),
    Buffer.alloc(248, 0x55)
  ]);

  const upstream = http.createServer((req, res) => {
    if (req.url === '/movie.mkv') {
      if (req.method === 'HEAD') {
        res.writeHead(200, {
          'Content-Type': 'video/x-matroska',
          'Content-Length': String(mkvData.length),
          'Accept-Ranges': 'bytes'
        });
        res.end();
        return;
      }
      const range = req.headers.range;
      if (range === 'bytes=0-63') {
        const slice = mkvData.subarray(0, 64);
        res.writeHead(206, {
          'Content-Type': 'video/x-matroska',
          'Content-Length': String(slice.length),
          'Content-Range': `bytes 0-63/${mkvData.length}`,
          'Accept-Ranges': 'bytes'
        });
        res.end(slice);
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'video/x-matroska',
        'Content-Length': String(mkvData.length),
        'Accept-Ranges': 'bytes'
      });
      res.end(mkvData);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upPort = upstream.address().port;

  const app = express();
  app.use('/', router);
  const proxyServer = http.createServer(app);
  await new Promise((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
  const proxyPort = proxyServer.address().port;

  try {
    const mkvTarget = `http://127.0.0.1:${upPort}/movie.mkv`;
    const headRes = await fetch(`http://127.0.0.1:${proxyPort}/hls/seg?url=${b64e(mkvTarget)}&ref=&origin=`, {
      method: 'HEAD'
    });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get('content-type'), 'video/x-matroska');
    assert.equal(headRes.headers.get('accept-ranges'), 'bytes');
    assert.equal(headRes.headers.get('content-length'), String(mkvData.length));

    const rangeRes = await fetch(`http://127.0.0.1:${proxyPort}/hls/seg?url=${b64e(mkvTarget)}&ref=&origin=`, {
      headers: { Range: 'bytes=0-63' }
    });
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers.get('content-type'), 'video/x-matroska');
    assert.equal(rangeRes.headers.get('content-range'), `bytes 0-63/${mkvData.length}`);
    const body = Buffer.from(await rangeRes.arrayBuffer());
    assert.deepEqual(body, mkvData.subarray(0, 64));
  } finally {
    await new Promise((resolve) => proxyServer.close(resolve));
    await new Promise((resolve) => upstream.close(resolve));
  }
});

test('GET /hls/manifest.m3u8 rewrites segment extensions and /hls/seg.ts strips fake PNG headers', async () => {
  const tsPayload = makeTsPackets(5, 0x30);
  const fakePng = Buffer.concat([makeFakePngPrefix(120), tsPayload]);
  const playlist = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-KEY:METHOD=AES-128,URI="enc.key"',
    '#EXTINF:4.0,',
    'segment1.png',
    '#EXTINF:4.0,',
    'segment2',
    '#EXTINF:4.0,',
    'segment3.m4s',
    '#EXTINF:4.0,',
    'segment4.mp4',
    '#EXT-X-STREAM-INF:BANDWIDTH=1000',
    'variant.m3u8'
  ].join('\n');

  const upstream = http.createServer((req, res) => {
    if (req.url === '/master.m3u8') {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      res.end(playlist);
      return;
    }
    if (req.url === '/segment1.png') {
      res.writeHead(200, {
        'Content-Type': 'image/png',
        'Content-Length': String(fakePng.length)
      });
      res.end(fakePng);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upPort = upstream.address().port;

  const app = express();
  app.use('/', router);
  const proxyServer = http.createServer(app);
  await new Promise((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
  const proxyPort = proxyServer.address().port;

  try {
    const m3u8Target = `http://127.0.0.1:${upPort}/master.m3u8`;
    const res = await fetch(`http://127.0.0.1:${proxyPort}/hls/manifest.m3u8?url=${b64e(m3u8Target)}&ref=&origin=`);
    assert.equal(res.status, 200);
    const rewritten = await res.text();
    const lines = rewritten.split('\n');

    const keyLine = lines.find((l) => l.startsWith('#EXT-X-KEY:'));
    assert.match(keyLine, /URI="http:\/\/127\.0\.0\.1:\d+\/hls\/seg\?url=/);

    const pngLine = lines[lines.indexOf('segment1.png') >= 0 ? -1 : 4];
    assert.match(pngLine, /\/hls\/seg\.ts\?url=/);
    assert.match(lines[6], /\/hls\/seg\.ts\?url=/);
    assert.match(lines[8], /\/hls\/seg\.m4s\?url=/);
    assert.match(lines[10], /\/hls\/seg\.mp4\?url=/);
    assert.match(lines[12], /\/hls\/manifest\.m3u8\?url=/);

    const segRes = await fetch(pngLine);
    assert.equal(segRes.status, 200);
    assert.equal(segRes.headers.get('content-type'), 'video/mp2t');
    assert.equal(segRes.headers.get('content-length'), String(tsPayload.length));
    const segBody = Buffer.from(await segRes.arrayBuffer());
    assert.deepEqual(segBody, tsPayload);
  } finally {
    await new Promise((resolve) => proxyServer.close(resolve));
    await new Promise((resolve) => upstream.close(resolve));
  }
});
