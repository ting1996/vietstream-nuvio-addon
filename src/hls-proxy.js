'use strict';

const express = require('express');
const { Readable } = require('node:stream');
const { CONFIG } = require('./config');

// HLS proxy gọn nhẹ: bọc m3u8 + segment, gắn thêm User-Agent / Referer / Origin
// cho những nguồn chặn referer (VD link StreamC của NguonC).
//   /hls/manifest.m3u8?url=<b64>&ref=<b64>&origin=<b64>
//   /hls/seg?url=<b64>&ref=<b64>&origin=<b64>

const router = express.Router();

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_IEND = Buffer.from([0x49, 0x45, 0x4e, 0x44]);
const TS_PACKET_SIZE = 188;
const MAX_PROBE_BYTES = 16384;

/**
 * Find the byte offset of the first MPEG-TS sync byte (0x47) after a fake
 * PNG/image header prefix, returning -1 if the buffer already starts with TS
 * packets or no valid sync pattern is found.
 */
function findTsSyncOffset(buf) {
  if (!buf || buf.length < TS_PACKET_SIZE * 2 + 2) return -1;
  if (
    buf[0] === 0x47 &&
    buf[TS_PACKET_SIZE] === 0x47 &&
    buf[TS_PACKET_SIZE * 2] === 0x47
  ) {
    return -1;
  }

  let start = 1;
  if (buf.subarray(0, 8).equals(PNG_SIG)) {
    const iendIdx = buf.indexOf(PNG_IEND, 8);
    // Skip IEND chunk type (4B) + CRC (4B)
    start = iendIdx >= 0 ? iendIdx + 8 : 8;
  }

  for (let i = start; i + TS_PACKET_SIZE * 2 < buf.length; i++) {
    if (
      buf[i] === 0x47 &&
      buf[i + TS_PACKET_SIZE] === 0x47 &&
      buf[i + TS_PACKET_SIZE * 2] === 0x47
    ) {
      if (i + TS_PACKET_SIZE * 3 < buf.length && buf[i + TS_PACKET_SIZE * 3] !== 0x47) {
        continue;
      }
      return i;
    }
  }
  return -1;
}

async function* streamRest(firstChunk, reader) {
  try {
    if (firstChunk && firstChunk.length > 0) yield firstChunk;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value && value.length > 0) yield value;
    }
  } finally {
    reader.cancel().catch(() => {});
  }
}

function copyPassthroughHeaders(res, up) {
  res.status(up.status);
  for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
    const v = up.headers.get(h);
    if (v) res.set(h, v);
  }
  res.set('Cache-Control', 'no-cache');
}

function pipeStream(res, firstChunk, reader) {
  const stream = Readable.from(streamRest(firstChunk, reader));
  res.on('close', () => {
    if (!res.writableEnded) stream.destroy();
  });
  stream.on('error', () => {
    if (!res.headersSent) res.status(502).end('upstream error');
    else res.destroy();
  });
  stream.pipe(res);
}

function b64e(s) {
  return Buffer.from(String(s == null ? '' : s)).toString('base64url');
}

function b64d(s) {
  try {
    return Buffer.from(String(s || ''), 'base64url').toString('utf8');
  } catch {
    return '';
  }
}

function getBaseUrl(req) {
  if (process.env.PROXY_URL) return process.env.PROXY_URL.replace(/\/+$/, '');
  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http';
  const host = req.headers['x-forwarded-host'] || req.get('host') || `localhost:${CONFIG.port}`;
  return `${proto}://${host}`;
}

function upstreamHeaders(ref, origin, range) {
  const h = { 'User-Agent': CONFIG.userAgent, Accept: '*/*' };
  if (ref) h.Referer = ref;
  if (origin) h.Origin = origin;
  if (range) h.Range = range;
  return h;
}

function proxify(base, target, ref, origin, isManifest) {
  return `${base}/hls/${isManifest ? 'manifest.m3u8' : 'seg'}?url=${b64e(target)}&ref=${b64e(ref)}&origin=${b64e(origin)}`;
}

function resolveUrl(base, u) {
  try {
    return new URL(u, base).href;
  } catch {
    return null;
  }
}

// Chỉnh sửa playlist: mọi URI con (segment/key/variant) đều trỏ về proxy
function rewriteM3u8(text, targetUrl, ref, origin, base) {
  return text
    .split('\n')
    .map((line) => {
      const t = line.trim();
      if (!t) return line;
      if (t.startsWith('#')) {
        return line.replace(/URI="([^"]+)"/g, (m, uri) => {
          const abs = resolveUrl(targetUrl, uri);
          return abs ? `URI="${proxify(base, abs, ref, origin, /\.m3u8(\?|$)/i.test(uri))}"` : m;
        });
      }
      const abs = resolveUrl(targetUrl, t);
      if (!abs) return line;
      return proxify(base, abs, ref, origin, /\.m3u8(\?|$)/i.test(t));
    })
    .join('\n');
}

router.get('/hls/manifest.m3u8', async (req, res) => {
  const base = getBaseUrl(req);
  const target = b64d(req.query.url);
  const ref = b64d(req.query.ref);
  const origin = b64d(req.query.origin);
  if (!/^https?:/i.test(target)) return res.status(400).send('bad url');
  try {
    const up = await fetch(target, { headers: upstreamHeaders(ref, origin, req.headers.range), redirect: 'follow' });
    const ct = up.headers.get('content-type') || '';
    const text = await up.text();
    if (!text.trim().startsWith('#EXTM3U')) {
      // upstream trả về thứ không phải playlist -> trả nguyên bản
      res.status(up.status);
      if (ct) res.set('Content-Type', ct);
      return res.send(text);
    }
    res.set('Content-Type', 'application/vnd.apple.mpegurl');
    res.set('Cache-Control', 'no-cache');
    res.send(rewriteM3u8(text, up.url || target, ref, origin, base));
  } catch {
    res.status(502).send('upstream error');
  }
});

router.get('/hls/seg', async (req, res) => {
  const base = getBaseUrl(req);
  const target = b64d(req.query.url);
  const ref = b64d(req.query.ref);
  const origin = b64d(req.query.origin);
  if (!/^https?:/i.test(target)) return res.status(400).send('bad url');
  const mayBeImage = /\.(png|jpe?g|gif|webp)(\?|$)/i.test(target);
  const ac = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) ac.abort();
  });
  try {
    if (req.method === 'HEAD' && !mayBeImage) {
      const up = await fetch(target, {
        method: 'HEAD',
        headers: upstreamHeaders(ref, origin, req.headers.range),
        redirect: 'follow',
        signal: ac.signal
      });
      copyPassthroughHeaders(res, up);
      return res.end();
    }

    const up = await fetch(target, {
      headers: upstreamHeaders(ref, origin, mayBeImage ? undefined : req.headers.range),
      redirect: 'follow',
      signal: ac.signal
    });
    const ct = up.headers.get('content-type') || '';
    if (/mpegurl/i.test(ct) || /\.m3u8(\?|$)/i.test(target)) {
      // playlist biến thể lọt vào seg -> rewrite luôn
      const text = await up.text();
      res.set('Content-Type', 'application/vnd.apple.mpegurl');
      return res.send(rewriteM3u8(text, up.url || target, ref, origin, base));
    }
    if (!up.body) {
      copyPassthroughHeaders(res, up);
      return res.end();
    }

    const shouldProbe = mayBeImage || /^image\//i.test(ct);
    if (!shouldProbe) {
      copyPassthroughHeaders(res, up);
      const stream = Readable.fromWeb(up.body);
      res.on('close', () => {
        if (!res.writableEnded) stream.destroy();
      });
      stream.on('error', () => {
        if (!res.headersSent) res.status(502).end('upstream error');
        else res.destroy();
      });
      return stream.pipe(res);
    }

    const reader = up.body.getReader();
    const chunks = [];
    let total = 0;
    let headBuf = Buffer.alloc(0);
    let offset = -1;
    try {
      while (total < MAX_PROBE_BYTES) {
        const { value, done } = await reader.read();
        if (value && value.length > 0) {
          const buf = Buffer.from(value);
          chunks.push(buf);
          total += buf.length;
          headBuf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
          offset = findTsSyncOffset(headBuf);
          if (offset > 0) break;
        }
        if (done) break;
      }
    } catch (err) {
      reader.cancel().catch(() => {});
      throw err;
    }

    if (offset > 0) {
      res.status(up.status === 206 ? 200 : up.status);
      res.set('Content-Type', 'video/mp2t');
      const origLen = parseInt(up.headers.get('content-length'), 10);
      if (up.status === 200 && Number.isFinite(origLen) && origLen > offset) {
        res.set('Content-Length', String(origLen - offset));
      }
      res.set('Cache-Control', 'no-cache');
      return pipeStream(res, headBuf.subarray(offset), reader);
    }

    copyPassthroughHeaders(res, up);
    pipeStream(res, headBuf, reader);
  } catch {
    if (!res.headersSent) res.status(502).end('upstream error');
    else res.destroy();
  }
});

module.exports = { router, getBaseUrl, b64e, b64d, findTsSyncOffset };
