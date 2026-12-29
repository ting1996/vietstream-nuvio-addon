const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const DEFAULT_ALLOWED_HOSTS = ['vsmov.com', 'streamvsmov.com'];
const DEFAULT_XEM20_ORIGIN = 'https://xem20.net';

const PNG_SIG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_IEND = new Uint8Array([0x49, 0x45, 0x4e, 0x44]);
const TS_PACKET_SIZE = 188;
const MAX_PROBE_BYTES = 16384;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Range, Content-Type',
  'Access-Control-Expose-Headers': 'Content-Length, Content-Type, Content-Range, Accept-Ranges'
};

export function b64e(s) {
  const bytes = encoder.encode(String(s == null ? '' : s));
  let bin = '';
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function b64d(s) {
  try {
    const normalized = String(s || '').replace(/-/g, '+').replace(/_/g, '/');
    const pad = normalized.length % 4 ? '='.repeat(4 - (normalized.length % 4)) : '';
    const bin = atob(normalized + pad);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    return decoder.decode(bytes);
  } catch {
    return '';
  }
}

export function isAllowedHost(hostname, allowedHostsEnv) {
  const host = String(hostname || '').trim().toLowerCase().replace(/\.+$/, '');
  if (!host) return false;
  const list = typeof allowedHostsEnv === 'string' && allowedHostsEnv.trim()
    ? allowedHostsEnv
        .split(',')
        .map((item) => item.trim().toLowerCase().replace(/^\*\./, '').replace(/^\.+|\.+$/g, ''))
        .filter(Boolean)
    : DEFAULT_ALLOWED_HOSTS;
  return list.some((allowed) => host === allowed || host.endsWith(`.${allowed}`));
}

function indexOfBytes(haystack, needle, fromIndex = 0) {
  const limit = haystack.length - needle.length;
  for (let i = Math.max(0, fromIndex); i <= limit; i++) {
    let match = true;
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) {
        match = false;
        break;
      }
    }
    if (match) return i;
  }
  return -1;
}

function startsWithBytes(haystack, prefix) {
  if (haystack.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (haystack[i] !== prefix[i]) return false;
  }
  return true;
}

function concatBytes(chunks, total) {
  const out = new Uint8Array(total);
  let pos = 0;
  for (const chunk of chunks) {
    out.set(chunk, pos);
    pos += chunk.length;
  }
  return out;
}

/**
 * Find the byte offset of the first MPEG-TS sync byte (0x47) after a fake
 * PNG/image header prefix, returning -1 if the buffer already starts with TS
 * packets or no valid sync pattern is found.
 */
export function findTsSyncOffset(buf) {
  if (!buf || buf.length < TS_PACKET_SIZE * 2 + 2) return -1;
  if (
    buf[0] === 0x47 &&
    buf[TS_PACKET_SIZE] === 0x47 &&
    buf[TS_PACKET_SIZE * 2] === 0x47
  ) {
    return -1;
  }

  let start = 1;
  if (startsWithBytes(buf, PNG_SIG)) {
    const iendIdx = indexOfBytes(buf, PNG_IEND, 8);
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

function resolveUrl(base, u) {
  try {
    return new URL(u, base).href;
  } catch {
    return null;
  }
}

function proxify(base, target, ref, origin, isManifest) {
  return `${base}/${isManifest ? 'manifest.m3u8' : 'seg.ts'}?url=${b64e(target)}&ref=${b64e(ref)}&origin=${b64e(origin)}`;
}

export function rewriteM3u8(text, targetUrl, ref, origin, base) {
  return String(text || '')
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

function withCors(initHeaders = {}) {
  const headers = new Headers(initHeaders);
  for (const [k, v] of Object.entries(CORS_HEADERS)) {
    headers.set(k, v);
  }
  return headers;
}

function upstreamHeaders(ref, origin, range) {
  const h = { 'User-Agent': DEFAULT_UA, Accept: '*/*' };
  if (ref) h.Referer = ref;
  if (origin) h.Origin = origin;
  if (range) h.Range = range;
  return h;
}

function copyPassthroughHeaders(up) {
  const headers = withCors();
  for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
    const v = up.headers.get(h);
    if (v) headers.set(h, v);
  }
  headers.set('Cache-Control', 'no-cache');
  return headers;
}

function streamWithPrefix(firstChunk, reader) {
  return new ReadableStream({
    async start(controller) {
      if (firstChunk && firstChunk.length > 0) {
        controller.enqueue(firstChunk);
      }
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          if (value && value.length > 0) controller.enqueue(value);
        }
        controller.close();
      } catch (err) {
        controller.error(err);
      } finally {
        reader.cancel().catch(() => {});
      }
    },
    cancel() {
      reader.cancel().catch(() => {});
    }
  });
}

function validateTarget(reqUrl, env) {
  const target = b64d(reqUrl.searchParams.get('url'));
  let parsed;
  try {
    parsed = new URL(target);
  } catch {
    return { error: new Response('bad url', { status: 400, headers: withCors() }) };
  }
  if (!/^https?:$/i.test(parsed.protocol)) {
    return { error: new Response('bad url', { status: 400, headers: withCors() }) };
  }
  if (!isAllowedHost(parsed.hostname, env && env.ALLOWED_HOSTS)) {
    return { error: new Response('forbidden host', { status: 403, headers: withCors() }) };
  }
  return {
    target: parsed.href,
    ref: b64d(reqUrl.searchParams.get('ref')),
    origin: b64d(reqUrl.searchParams.get('origin'))
  };
}

export function stripCookieDomain(setCookieValue) {
  return String(setCookieValue || '').replace(/;\s*domain=[^;]*/gi, '');
}

export function rewriteXem20Location(location, targetOrigin, relayPrefixUrl) {
  if (!location) return location;
  try {
    const parsed = new URL(location, targetOrigin);
    if (parsed.origin === targetOrigin && /^https?:\/\//i.test(location)) {
      return `${relayPrefixUrl}${parsed.pathname}${parsed.search}${parsed.hash}`;
    }
    return location;
  } catch {
    return location;
  }
}

function mapXem20Referer(refererHeader, targetOrigin) {
  if (!refererHeader) return `${targetOrigin}/`;
  try {
    const parsed = new URL(refererHeader);
    let pathname = parsed.pathname || '/';
    if (pathname === '/xem20') pathname = '/';
    else if (pathname.startsWith('/xem20/')) pathname = pathname.slice('/xem20'.length) || '/';
    return `${targetOrigin}${pathname}${parsed.search}`;
  } catch {
    return `${targetOrigin}/`;
  }
}

async function handleXem20Relay(request, reqUrl, env) {
  const targetOrigin = (env.XEM20_TARGET_ORIGIN || DEFAULT_XEM20_ORIGIN).replace(/\/+$/, '');
  const subPath = reqUrl.pathname.slice('/xem20'.length) || '/';

  if (subPath === '/__health') {
    return new Response(JSON.stringify({ ok: true, service: 'xem20-relay' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json; charset=utf-8' }
    });
  }

  if (env.RELAY_TOKEN && request.headers.get('x-relay-token') !== env.RELAY_TOKEN) {
    return new Response('unauthorized', { status: 401 });
  }

  if (!['GET', 'HEAD', 'POST'].includes(request.method)) {
    return new Response('method not allowed', { status: 405 });
  }

  const upstreamUrl = `${targetOrigin}${subPath}${reqUrl.search}`;
  const headers = new Headers();
  // Forward auth + X-Xem14 request-signing headers too: xem20.net rejects unsigned
  // /api/app/v1/* requests with 403 app_update_required, and ticket/user endpoints
  // need the Bearer token. (Reverse-engineered from XEM14-TV v2.2.27.)
  for (const name of [
    'cookie', 'user-agent', 'accept', 'accept-language', 'content-type',
    'authorization', 'x-xem14-v', 'x-xem14-ts', 'x-xem14-nonce', 'x-xem14-sig'
  ]) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  if (!headers.has('user-agent')) headers.set('user-agent', DEFAULT_UA);
  headers.set('origin', targetOrigin);
  headers.set('referer', mapXem20Referer(request.headers.get('referer'), targetOrigin));

  try {
    const up = await fetch(upstreamUrl, {
      method: request.method,
      headers,
      body: request.method === 'POST' ? await request.arrayBuffer() : undefined,
      redirect: 'manual'
    });

    const outHeaders = new Headers();
    const ct = up.headers.get('content-type');
    if (ct) outHeaders.set('content-type', ct);

    // Pass the upstream Date through so the client can sync its clock for signing.
    const upDate = up.headers.get('date');
    if (upDate) outHeaders.set('date', upDate);

    const loc = up.headers.get('location');
    if (loc) outHeaders.set('location', rewriteXem20Location(loc, targetOrigin, `${reqUrl.origin}/xem20`));

    const setCookies = typeof up.headers.getSetCookie === 'function'
      ? up.headers.getSetCookie()
      : (up.headers.get('set-cookie') ? [up.headers.get('set-cookie')] : []);
    for (const sc of setCookies) {
      outHeaders.append('set-cookie', stripCookieDomain(sc));
    }

    return new Response(request.method === 'HEAD' ? null : up.body, {
      status: up.status,
      headers: outHeaders
    });
  } catch {
    return new Response('upstream error', { status: 502 });
  }
}

export default {
  async fetch(request, env = {}) {
    const reqUrl = new URL(request.url);

    if (reqUrl.pathname === '/xem20' || reqUrl.pathname.startsWith('/xem20/')) {
      return handleXem20Relay(request, reqUrl, env);
    }

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: withCors() });
    }

    const base = reqUrl.origin;

    if (reqUrl.pathname === '/') {
      return new Response(
        JSON.stringify({ ok: true, service: 'vietstream-worker', routes: ['/manifest.m3u8', '/seg.ts', '/seg', '/xem20/*'] }),
        {
          status: 200,
          headers: withCors({ 'Content-Type': 'application/json; charset=utf-8' })
        }
      );
    }

    if (reqUrl.pathname === '/manifest.m3u8') {
      const checked = validateTarget(reqUrl, env);
      if (checked.error) return checked.error;
      const { target, ref, origin } = checked;
      try {
        const up = await fetch(target, {
          headers: upstreamHeaders(ref, origin, request.headers.get('range')),
          redirect: 'follow'
        });
        const ct = up.headers.get('content-type') || '';
        const text = await up.text();
        if (!text.trim().startsWith('#EXTM3U')) {
          const headers = withCors();
          if (ct) headers.set('Content-Type', ct);
          return new Response(text, { status: up.status, headers });
        }
        const headers = withCors({
          'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
          'Cache-Control': 'no-cache'
        });
        return new Response(rewriteM3u8(text, up.url || target, ref, origin, base), {
          status: 200,
          headers
        });
      } catch {
        return new Response('upstream error', { status: 502, headers: withCors() });
      }
    }

    if (reqUrl.pathname === '/seg' || reqUrl.pathname === '/seg.ts') {
      const checked = validateTarget(reqUrl, env);
      if (checked.error) return checked.error;
      const { target, ref, origin } = checked;
      const mayBeImage = /\.(png|jpe?g|gif|webp)(\?|$)/i.test(target);
      try {
        if (request.method === 'HEAD' && !mayBeImage) {
          const up = await fetch(target, {
            method: 'HEAD',
            headers: upstreamHeaders(ref, origin, request.headers.get('range')),
            redirect: 'follow'
          });
          return new Response(null, { status: up.status, headers: copyPassthroughHeaders(up) });
        }

        const up = await fetch(target, {
          headers: upstreamHeaders(ref, origin, mayBeImage ? null : request.headers.get('range')),
          redirect: 'follow'
        });
        const ct = up.headers.get('content-type') || '';
        if (/mpegurl/i.test(ct) || /\.m3u8(\?|$)/i.test(target)) {
          const text = await up.text();
          return new Response(rewriteM3u8(text, up.url || target, ref, origin, base), {
            status: 200,
            headers: withCors({
              'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
              'Cache-Control': 'no-cache'
            })
          });
        }
        if (!up.body) {
          return new Response(null, { status: up.status, headers: copyPassthroughHeaders(up) });
        }

        const shouldProbe = mayBeImage || /^image\//i.test(ct);
        if (!shouldProbe) {
          return new Response(up.body, { status: up.status, headers: copyPassthroughHeaders(up) });
        }

        const reader = up.body.getReader();
        const chunks = [];
        let total = 0;
        let headBuf = new Uint8Array(0);
        let offset = -1;
        try {
          while (total < MAX_PROBE_BYTES) {
            const { value, done } = await reader.read();
            if (value && value.length > 0) {
              const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
              chunks.push(chunk);
              total += chunk.length;
              headBuf = chunks.length === 1 ? chunks[0] : concatBytes(chunks, total);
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
          const status = up.status === 206 ? 200 : up.status;
          const headers = withCors({
            'Content-Type': 'video/mp2t',
            'Cache-Control': 'public, max-age=3600'
          });
          const origLen = parseInt(up.headers.get('content-length'), 10);
          if (up.status === 200 && Number.isFinite(origLen) && origLen > offset) {
            headers.set('Content-Length', String(origLen - offset));
          }
          if (request.method === 'HEAD') {
            reader.cancel().catch(() => {});
            return new Response(null, { status, headers });
          }
          return new Response(streamWithPrefix(headBuf.subarray(offset), reader), { status, headers });
        }

        const headers = copyPassthroughHeaders(up);
        if (request.method === 'HEAD') {
          reader.cancel().catch(() => {});
          return new Response(null, { status: up.status, headers });
        }
        return new Response(streamWithPrefix(headBuf, reader), { status: up.status, headers });
      } catch {
        return new Response('upstream error', { status: 502, headers: withCors() });
      }
    }

    return new Response('not found', { status: 404, headers: withCors() });
  }
};
