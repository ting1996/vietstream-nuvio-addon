'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const workerUrl = pathToFileURL(path.resolve(__dirname, '../cloudflare-worker/phim4k-proxy.mjs')).href;

function makeTsPackets(count, fillBase = 0x10) {
  const packets = [];
  for (let p = 0; p < count; p++) {
    const pkt = new Uint8Array(188);
    pkt.fill((fillBase + p) & 0xff);
    pkt[0] = 0x47;
    pkt[1] = 0x40;
    pkt[2] = 0x00;
    pkt[3] = 0x10 + (p % 16);
    packets.push(pkt);
  }
  const out = new Uint8Array(packets.length * 188);
  let pos = 0;
  for (const pkt of packets) {
    out.set(pkt, pos);
    pos += pkt.length;
  }
  return out;
}

function makeFakePngPrefix(paddingBytes = 128) {
  const pngSig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = new Uint8Array([
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde
  ]);
  const idat = new Uint8Array([0x00, 0x00, 0x00, 0x02, 0x49, 0x44, 0x41, 0x54, 0x78, 0xda, 0x00, 0x00, 0x00, 0x00]);
  const iend = new Uint8Array([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
  const pad = new Uint8Array(paddingBytes);
  pad.fill(0xff);
  const total = pngSig.length + ihdr.length + idat.length + iend.length + pad.length;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const part of [pngSig, ihdr, idat, iend, pad]) {
    out.set(part, pos);
    pos += part.length;
  }
  return out;
}

function concatUint8(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

test('phim4k worker findTsSyncOffset detects fake PNG prefix and ignores clean TS / plain PNG', async () => {
  const { findTsSyncOffset } = await import(workerUrl);
  const prefix = makeFakePngPrefix(135);
  const ts = makeTsPackets(4);
  assert.equal(findTsSyncOffset(concatUint8(prefix, ts)), prefix.length);
  assert.equal(findTsSyncOffset(ts), -1);
  assert.equal(findTsSyncOffset(makeFakePngPrefix(32)), -1);
});

test('phim4k worker isAllowedHost enforces default and custom allowlists', async () => {
  const { isAllowedHost } = await import(workerUrl);
  assert.equal(isAllowedHost('vsmov.com'), true);
  assert.equal(isAllowedHost('v10.streamvsmov.com'), true);
  assert.equal(isAllowedHost('p25.streamvsmov.com'), true);
  assert.equal(isAllowedHost('evil.com'), false);
  assert.equal(isAllowedHost('streamvsmov.com.evil.com'), false);
  assert.equal(isAllowedHost('127.0.0.1'), false);
  assert.equal(isAllowedHost('cdn.example.com', 'example.com,*.other.net'), true);
  assert.equal(isAllowedHost('sub.other.net', 'example.com,*.other.net'), true);
  assert.equal(isAllowedHost('v10.streamvsmov.com', 'example.com'), false);
});

test('phim4k worker handles health, CORS, validation, manifest rewrite, and fake-PNG stripping', async () => {
  const mod = await import(workerUrl);
  const worker = mod.default;
  const { b64e } = mod;

  const tsPayload = makeTsPackets(6, 0x20);
  const fakePng = concatUint8(makeFakePngPrefix(135), tsPayload);
  const playlist = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXTINF:6.0,',
    'https://p25.streamvsmov.com/file/demo/seg_1.png',
    '#EXTINF:6.0,',
    'nested/sub.m3u8'
  ].join('\n');

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const s = String(url);
    if (s === 'https://v10.streamvsmov.com/stream/demo/master.m3u8') {
      assert.equal(init.headers.Referer, 'https://vsmov.com/');
      assert.equal(init.headers.Origin, 'https://vsmov.com');
      return new Response(playlist, {
        status: 200,
        headers: { 'Content-Type': 'application/vnd.apple.mpegurl' }
      });
    }
    if (s === 'https://p25.streamvsmov.com/file/demo/seg_1.png') {
      return new Response(fakePng, {
        status: 200,
        headers: {
          'Content-Type': 'image/png',
          'Content-Length': String(fakePng.length)
        }
      });
    }
    return new Response('not found', { status: 404 });
  };

  try {
    const base = 'https://phim4k-proxy.example.workers.dev';

    const healthRes = await worker.fetch(new Request(`${base}/`));
    assert.equal(healthRes.status, 200);
    assert.deepEqual(await healthRes.json(), {
      ok: true,
      service: 'vietstream-worker',
      routes: ['/manifest.m3u8', '/seg.ts', '/seg', '/xem20/*']
    });
    assert.equal(healthRes.headers.get('access-control-allow-origin'), '*');

    const optRes = await worker.fetch(new Request(`${base}/seg`, { method: 'OPTIONS' }));
    assert.equal(optRes.status, 204);
    assert.equal(optRes.headers.get('access-control-allow-origin'), '*');

    const badRes = await worker.fetch(new Request(`${base}/manifest.m3u8?url=${b64e('not-a-url')}`));
    assert.equal(badRes.status, 400);

    const forbiddenRes = await worker.fetch(new Request(`${base}/seg?url=${b64e('https://evil.example/seg.png')}`));
    assert.equal(forbiddenRes.status, 403);

    const m3u8Url = 'https://v10.streamvsmov.com/stream/demo/master.m3u8';
    const mRes = await worker.fetch(
      new Request(`${base}/manifest.m3u8?url=${b64e(m3u8Url)}&ref=${b64e('https://vsmov.com/')}&origin=${b64e('https://vsmov.com')}`)
    );
    assert.equal(mRes.status, 200);
    assert.match(mRes.headers.get('content-type') || '', /mpegurl/i);
    assert.equal(mRes.headers.get('access-control-allow-origin'), '*');
    const rewritten = await mRes.text();
    const segLine = rewritten.split('\n').find((line) => line.includes('/seg.ts?url='));
    const subLine = rewritten.split('\n').find((line) => line.includes('/manifest.m3u8?url='));
    assert.ok(segLine && segLine.startsWith(`${base}/seg.ts?url=`));
    assert.ok(subLine && subLine.startsWith(`${base}/manifest.m3u8?url=`));

    const headRes = await worker.fetch(new Request(segLine, { method: 'HEAD' }));
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get('content-type'), 'video/mp2t');
    assert.equal(headRes.headers.get('content-length'), String(tsPayload.length));
    assert.equal((await headRes.arrayBuffer()).byteLength, 0);

    const getRes = await worker.fetch(new Request(segLine));
    assert.equal(getRes.status, 200);
    assert.equal(getRes.headers.get('content-type'), 'video/mp2t');
    assert.equal(getRes.headers.get('content-length'), String(tsPayload.length));
    assert.equal(getRes.headers.get('access-control-allow-origin'), '*');
    const body = new Uint8Array(await getRes.arrayBuffer());
    assert.deepEqual(body, tsPayload);
    assert.equal(body[0], 0x47);

    const legacySegRes = await worker.fetch(new Request(segLine.replace('/seg.ts?', '/seg?')));
    assert.equal(legacySegRes.status, 200);
    assert.equal(legacySegRes.headers.get('content-type'), 'video/mp2t');
    assert.deepEqual(new Uint8Array(await legacySegRes.arrayBuffer()), tsPayload);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('unified worker /xem20/* relay handles health, token auth, method check, header/cookie forwarding, and redirects', async () => {
  const mod = await import(workerUrl);
  const worker = mod.default;
  const { stripCookieDomain, rewriteXem20Location } = mod;

  assert.equal(
    stripCookieDomain('phimhdchill-session=abc; Path=/; Domain=.xem20.net; HttpOnly; SameSite=Lax'),
    'phimhdchill-session=abc; Path=/; HttpOnly; SameSite=Lax'
  );
  assert.equal(
    rewriteXem20Location('https://xem20.net/login?next=/tim-kiem', 'https://xem20.net', 'https://worker.example.workers.dev/xem20'),
    'https://worker.example.workers.dev/xem20/login?next=/tim-kiem'
  );
  assert.equal(
    rewriteXem20Location('https://dl.downfshare.top/x/abc123/play', 'https://xem20.net', 'https://worker.example.workers.dev/xem20'),
    'https://dl.downfshare.top/x/abc123/play'
  );

  const origFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, init = {}) => {
    const h = new Headers(init.headers || {});
    seen.push({
      url: String(url),
      method: init.method,
      cookie: h.get('cookie'),
      origin: h.get('origin'),
      referer: h.get('referer'),
      redirect: init.redirect
    });
    if (String(url).includes('/tim-kiem?')) {
      const headers = new Headers({ 'content-type': 'text/html; charset=utf-8' });
      headers.append('set-cookie', 'XSRF-TOKEN=newtok; Path=/; Domain=.xem20.net; Secure');
      headers.append('set-cookie', 'phimhdchill-session=newsess; Path=/; Domain=xem20.net; HttpOnly');
      return new Response('<html>ok</html>', { status: 200, headers });
    }
    if (String(url).includes('/redirect-login')) {
      return new Response('', {
        status: 302,
        headers: { location: 'https://xem20.net/login' }
      });
    }
    if (String(url).includes('/download-links/42/access')) {
      return new Response('', {
        status: 302,
        headers: { location: 'https://dl.downfshare.top/x/deadbeef/play' }
      });
    }
    return new Response('not found', { status: 404 });
  };

  try {
    const base = 'https://worker.example.workers.dev';
    const env = { RELAY_TOKEN: 'secret-token' };

    const health = await worker.fetch(new Request(`${base}/xem20/__health`), env);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true, service: 'xem20-relay' });

    const unauth = await worker.fetch(new Request(`${base}/xem20/tim-kiem?keyword=test`), env);
    assert.equal(unauth.status, 401);

    const badToken = await worker.fetch(
      new Request(`${base}/xem20/tim-kiem?keyword=test`, { headers: { 'X-Relay-Token': 'wrong' } }),
      env
    );
    assert.equal(badToken.status, 401);

    const badMethod = await worker.fetch(
      new Request(`${base}/xem20/tim-kiem`, { method: 'DELETE', headers: { 'X-Relay-Token': 'secret-token' } }),
      env
    );
    assert.equal(badMethod.status, 405);

    const searchRes = await worker.fetch(
      new Request(`${base}/xem20/tim-kiem?keyword=oppenheimer`, {
        headers: {
          'X-Relay-Token': 'secret-token',
          Cookie: 'phimhdchill-session=abc',
          Referer: `${base}/xem20/`
        }
      }),
      env
    );
    assert.equal(searchRes.status, 200);
    assert.equal(await searchRes.text(), '<html>ok</html>');
    assert.equal(seen[0].url, 'https://xem20.net/tim-kiem?keyword=oppenheimer');
    assert.equal(seen[0].cookie, 'phimhdchill-session=abc');
    assert.equal(seen[0].origin, 'https://xem20.net');
    assert.equal(seen[0].referer, 'https://xem20.net/');
    assert.equal(seen[0].redirect, 'manual');
    const cookies = searchRes.headers.getSetCookie();
    assert.equal(cookies.length, 2);
    assert.ok(cookies.every((c) => !/domain=/i.test(c)));

    const loginRedir = await worker.fetch(
      new Request(`${base}/xem20/redirect-login`, { headers: { 'X-Relay-Token': 'secret-token' } }),
      env
    );
    assert.equal(loginRedir.status, 302);
    assert.equal(loginRedir.headers.get('location'), `${base}/xem20/login`);

    const ticketRedir = await worker.fetch(
      new Request(`${base}/xem20/download-links/42/access`, {
        method: 'POST',
        headers: { 'X-Relay-Token': 'secret-token', Referer: `${base}/xem20/oppenheimer` },
        body: '_token=abc'
      }),
      env
    );
    assert.equal(ticketRedir.status, 302);
    assert.equal(ticketRedir.headers.get('location'), 'https://dl.downfshare.top/x/deadbeef/play');
    assert.equal(seen[2].referer, 'https://xem20.net/oppenheimer');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('xem20 relay forwards authorization + X-Xem14 signature headers and upstream Date', async () => {
  const mod = await import(workerUrl);
  const worker = mod.default;

  const origFetch = globalThis.fetch;
  let forwardedUrl = null;
  let forwarded = null;
  globalThis.fetch = async (url, init = {}) => {
    forwardedUrl = String(url);
    forwarded = new Headers(init.headers || {});
    return new Response('{"status":true,"data":[]}', {
      status: 200,
      headers: { 'content-type': 'application/json', date: new Date().toUTCString() }
    });
  };

  try {
    const base = 'https://worker.example.workers.dev';
    const env = { RELAY_TOKEN: 'secret-token' };
    const res = await worker.fetch(
      new Request(`${base}/xem20/api/app/v1/movies/search?q=ma&page=1`, {
        headers: {
          'X-Relay-Token': 'secret-token',
          'Authorization': 'Bearer ***',
          'X-Xem14-V': '1',
          'X-Xem14-Ts': '1798520756',
          'X-Xem14-Nonce': 'a1b2c3d4e5f60718',
          'X-Xem14-Sig': 'deadbeef',
          'User-Agent': 'Xem14AndroidTV/2.2.27',
          Referer: `${base}/xem20/`
        }
      }),
      env
    );
    assert.equal(res.status, 200);
    assert.ok(forwarded, 'relay made an upstream request');
    // API path + query preserved for the signature to remain valid
    assert.equal(forwardedUrl, 'https://xem20.net/api/app/v1/movies/search?q=ma&page=1');
    // Auth + signing headers must reach xem20.net or it returns 403 app_update_required
    assert.equal(forwarded.get('authorization'), 'Bearer ***');
    assert.equal(forwarded.get('x-xem14-v'), '1');
    assert.equal(forwarded.get('x-xem14-ts'), '1798520756');
    assert.equal(forwarded.get('x-xem14-nonce'), 'a1b2c3d4e5f60718');
    assert.equal(forwarded.get('x-xem14-sig'), 'deadbeef');
    assert.equal(forwarded.get('user-agent'), 'Xem14AndroidTV/2.2.27');
    // Upstream Date is passed through so the client can sync its clock for signing
    assert.ok(res.headers.get('date'), 'relay forwards upstream Date header');
  } finally {
    globalThis.fetch = origFetch;
  }
});
