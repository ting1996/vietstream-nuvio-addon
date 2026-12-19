'use strict';

const express = require('express');
const path = require('node:path');
const fs = require('node:fs');
const { CONFIG, PROVIDERS } = require('./config');
const defaultCinemeta = require('./cinemeta');
const { cached, getJson, getCache, setCache, getCacheSize, runWithRequestContext } = require('./utils');
const { router: hlsRouter, getBaseUrl, b64e } = require('./hls-proxy');
const { buildManifest, enabledProviders } = require('./manifest');
const { aggregateCatalog } = require('./catalog');
const { CircuitBreaker } = require('./circuit-breaker');

// ---------- Khởi tạo provider ----------
const CTORS = {
  kkphim: 'KKphimProvider',
  ophim: 'OphimProvider',
  nguonc: 'NguoncProvider',
  vnstream: 'VnstreamProvider',
  phim4k: 'Phim4kProvider',
  tophim: 'TophimProvider',
  k20: 'K20Provider',
  xem20: 'Xem20Provider'
};

const defaultProviders = {};
for (const cfg of enabledProviders()) {
  try {
    const mod = require(`./providers/${cfg.id}`);
    defaultProviders[cfg.id] = new mod[CTORS[cfg.id]](cfg);
  } catch (e) {
    console.warn(`[init] Không tải được nguồn ${cfg.id}:`, e.message);
  }
}

const defaultBreaker = new CircuitBreaker();

// ---------- Helpers ----------

function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function parseId(id, providers) {
  const parts = String(id).split(':').filter(Boolean);
  const head = parts[0] || '';
  if (/^tt\d+/.test(head)) {
    return { imdbId: head, season: parseInt(parts[1], 10) || 1, episode: parseInt(parts[2], 10) || 1 };
  }
  for (const p of Object.values(providers)) {
    if (head.startsWith(p.prefix)) {
      return { provider: p, slug: head.slice(p.prefix.length), season: parseInt(parts[1], 10) || 1, episode: parseInt(parts[2], 10) || 1 };
    }
  }
  return null;
}

// extra dạng "genre=Hành Động&skip=20" (phần path, có thể đuôi .json)
function parseExtra(str) {
  const extra = {};
  String(str || '')
    .replace(/\.json$/i, '')
    .split('&')
    .filter(Boolean)
    .forEach((pair) => {
      const idx = pair.indexOf('=');
      if (idx < 0) return;
      const k = decodeURIComponent(pair.slice(0, idx));
      const v = decodeURIComponent(pair.slice(idx + 1));
      if (['search', 'genre', 'skip'].includes(k)) extra[k] = v;
    });
  return extra;
}

function shouldProxy(providerId, proxyList = CONFIG.proxyProviders) {
  const cfg = PROVIDERS[providerId];
  if (!cfg || cfg.neverProxy) return false;
  const list = Array.isArray(proxyList) ? proxyList : [];
  if (list.includes('none')) return false;
  return list.includes('*') || list.includes(providerId);
}

function wrapProxy(stream, baseUrl, proxyList = CONFIG.proxyProviders) {
  const pid = stream._providerId;
  if (stream.url && shouldProxy(pid, proxyList)) {
    const cfg = PROVIDERS[pid];
    const h = (stream.behaviorHints && stream.behaviorHints.proxyHeaders && stream.behaviorHints.proxyHeaders.request) || {};
    const isDirectFile =
      (cfg && cfg.proxyMode === 'direct') || /\.(mkv|mp4|avi|webm)(\?|$)/i.test(stream.url);
    const endpoint = isDirectFile ? 'seg' : 'manifest.m3u8';
    return {
      ...stream,
      url: `${baseUrl}/hls/${endpoint}?url=${b64e(stream.url)}&ref=${b64e(h.Referer || '')}&origin=${b64e(h.Origin || '')}`
    };
  }
  return stream;
}

function dedupe(streams) {
  const byKey = new Map();
  for (const s of streams || []) {
    const k = s && (s.url || s.externalUrl);
    if (!k) continue;
    const existing = byKey.get(k);
    if (!existing || (!existing.url && s.url)) {
      byKey.set(k, s);
    }
  }
  return [...byKey.values()];
}

function resolutionRank(stream) {
  const hay = `${(stream && stream.name) || ''} ${(stream && stream.title) || ''}`;
  if (/\b(4k|2160p|uhd)\b/i.test(hay)) return 4;
  if (/\b(1080p|fhd|full\s*hd)\b/i.test(hay)) return 3;
  if (/\b(720p|hd)\b/i.test(hay)) return 2;
  if (/\b(sd|480p|360p)\b/i.test(hay)) return 1;
  return 0;
}

function sortStreams(streams) {
  return [...(streams || [])].sort((a, b) => {
    const aDirect = a && a.url ? 1 : 0;
    const bDirect = b && b.url ? 1 : 0;
    if (aDirect !== bDirect) return bDirect - aDirect;
    return resolutionRank(b) - resolutionRank(a);
  });
}

async function runProviderTask(breaker, provider, timeoutMs, fn, { checkCircuit = true } = {}) {
  if (checkCircuit && !breaker.canAttempt(provider.id)) return [];
  const ac = new AbortController();
  const ctx = { signal: ac.signal, networkOk: 0, networkErr: 0 };
  const started = Date.now();
  const TIMED_OUT = Symbol('timeout');
  let timer;
  try {
    const timeoutPromise = new Promise((resolve) => {
      timer = setTimeout(() => {
        ac.abort(new Error('stream timeout'));
        resolve(TIMED_OUT);
      }, timeoutMs);
    });
    const taskPromise = runWithRequestContext(ctx, () => Promise.resolve().then(fn)).then(
      (value) => ({ ok: true, value }),
      (err) => ({ ok: false, err })
    );
    const outcome = await Promise.race([taskPromise, timeoutPromise]);
    const elapsed = Date.now() - started;
    if (outcome === TIMED_OUT) {
      breaker.recordFailure(provider.id, 'timeout', elapsed);
      return [];
    }
    if (!outcome.ok) {
      breaker.recordFailure(provider.id, (outcome.err && outcome.err.message) || 'error', elapsed);
      return [];
    }
    if (ctx.networkOk > 0) {
      breaker.recordSuccess(provider.id, elapsed);
    } else if (ctx.networkErr > 0) {
      breaker.recordFailure(provider.id, 'upstream_unreachable', elapsed);
    }
    return outcome.value;
  } finally {
    clearTimeout(timer);
  }
}

// ---------- Host plugin Nuvio trên chính server này ----------
// (tránh phụ thuộc raw.githubusercontent.com — hay bị chặn ở Việt Nam)
const PLUGIN_DIR = path.join(__dirname, '..', 'nuvio-plugin');

function createRouter(options = {}) {
  const providers = options.providers || defaultProviders;
  const breaker = options.breaker || defaultBreaker;
  const cinemeta = options.cinemeta || defaultCinemeta;
  const hasCustomStreamTimeout = options.streamTimeout !== undefined;
  const streamTimeout = hasCustomStreamTimeout ? options.streamTimeout : CONFIG.streamTimeout;
  const proxyProviders = options.proxyProviders !== undefined ? options.proxyProviders : CONFIG.proxyProviders;
  const resolveTimeout = (p) =>
    hasCustomStreamTimeout ? streamTimeout : Math.max(streamTimeout, (p && p.cfg && p.cfg.streamTimeout) || 0);

  const router = express.Router();
  router.use(hlsRouter);

  router.get('/manifest.json', (req, res) => {
    res.json(buildManifest(getBaseUrl(req)));
  });

  router.get('/health', (req, res) => {
    const payload = {
      status: 'ok',
      version: CONFIG.manifest.version,
      uptimeSec: Math.floor(process.uptime()),
      cacheSize: getCacheSize(),
      providers: breaker.snapshot(Object.keys(providers))
    };
    if (process.env.RENDER_GIT_COMMIT) payload.commit = process.env.RENDER_GIT_COMMIT;
    res.json(payload);
  });

  router.get('/logo.svg', (req, res) => {
    res.type('image/svg+xml').send(
      `<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256" viewBox="0 0 256 256">
        <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stop-color="#ff4d4d"/><stop offset="1" stop-color="#ffb347"/>
        </linearGradient></defs>
        <rect width="256" height="256" rx="52" fill="#12141c"/>
        <circle cx="128" cy="128" r="74" fill="url(#g)"/>
        <path d="M108 92 L172 128 L108 164 Z" fill="#12141c"/>
      </svg>`
    );
  });

  router.get('/nuvio-plugin/manifest.json', (req, res) => {
    const base = getBaseUrl(req);
    try {
      const m = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'manifest.json'), 'utf8'));
      (m.scrapers || []).forEach((s) => {
        if (s.logo) s.logo = `${base}/nuvio-plugin/logo.svg`;
      });
      res.json(m);
    } catch (e) {
      res.status(500).json({ err: 'plugin manifest missing' });
    }
  });

  router.use('/nuvio-plugin', express.static(PLUGIN_DIR));

  router.get('/', (req, res) => {
    const base = getBaseUrl(req);
    const rows = Object.values(providers)
      .map((p) => {
        const st = breaker.status(p.id);
        const latency = st.lastDurationMs != null ? ` · ${st.lastDurationMs}ms` : '';
        const proxied = shouldProxy(p.id, proxyProviders) ? ' (qua proxy)' : '';
        return `<li><b>${escapeHtml(p.name)}</b> <code>${escapeHtml(p.cfg.apiUrl)}</code>${proxied} — <span>${escapeHtml(st.state)}${escapeHtml(latency)}</span></li>`;
      })
      .join('');
    res.type('html').send(
      `<!doctype html><html lang="vi"><head><meta charset="utf-8"><title>VietStream Addon</title>
       <style>body{font-family:system-ui;background:#12141c;color:#eee;max-width:680px;margin:48px auto;padding:0 16px}
       a{color:#ffb347}code{background:#1e2230;padding:2px 6px;border-radius:6px}</style></head><body>
       <h1>🎬 VietStream — Addon phim Việt cho Nuvio / Stremio</h1>
       <p>Cài addon bằng manifest URL:</p>
       <p><code>${escapeHtml(base)}/manifest.json</code></p>
       <h3>Nguồn đang bật</h3><ul>${rows}</ul>
       <p>Nguồn khác (đã tắt hoặc chết sẽ tự bỏ qua, không ảnh hưởng addon).</p>
       </body></html>`
    );
  });

  // /stream/movie/tt123.json hoặc /stream/series/tt123:1:2.json
  router.get('/stream/:type/:id.json', async (req, res) => {
    const type = req.params.type === 'series' ? 'series' : 'movie';
    const parsed = parseId(req.params.id, providers);
    const base = getBaseUrl(req);
    let streams = [];
    try {
      if (parsed && parsed.provider) {
        const key = `streams:${parsed.provider.id}:${type}:${parsed.slug}:${parsed.season || ''}:${parsed.episode || ''}`;
        const hit = getCache(key);
        if (hit) {
          streams = hit;
        } else {
          const list = await runProviderTask(
            breaker,
            parsed.provider,
            resolveTimeout(parsed.provider),
            () => parsed.provider.streamsFromSlug(parsed.slug, type, parsed.season, parsed.episode),
            { checkCircuit: false }
          );
          if (Array.isArray(list) && list.length) {
            streams = list;
            setCache(key, list, 5 * 60 * 1000);
          }
        }
      } else if (parsed) {
        const key = `streams:imdb:${type}:${parsed.imdbId}:${parsed.season || ''}:${parsed.episode || ''}`;
        const hit = getCache(key);
        if (hit) {
          streams = hit;
        } else {
          const meta = await cinemeta.getMeta(type, parsed.imdbId);
          if (meta) {
            const results = await Promise.allSettled(
              Object.values(providers).map((p) =>
                runProviderTask(
                  breaker,
                  p,
                  resolveTimeout(p),
                  () => p.resolveStream({
                    imdbId: parsed.imdbId,
                    title: meta.name,
                    year: meta.year,
                    type,
                    season: parsed.season,
                    episode: parsed.episode
                  }),
                  { checkCircuit: true }
                )
              )
            );
            for (const r of results) {
              if (r.status === 'fulfilled' && Array.isArray(r.value) && r.value.length) {
                streams.push(...r.value);
              }
            }
            if (streams.length) setCache(key, streams, 5 * 60 * 1000);
          }
        }
      }
    } catch (e) {
      console.warn('[stream] lỗi:', e.message);
    }
    streams = sortStreams(dedupe(streams)).map((s) => wrapProxy(s, base, proxyProviders));
    res.json({ streams, cacheMaxAge: 600 });
  });

  async function catalogSend(req, res) {
    const type = req.params.type === 'series' ? 'series' : 'movie';
    const catalogId = String(req._catalogId || '').replace(/\.json$/i, '');
    const dash = catalogId.indexOf('-');
    const providerId = dash > 0 ? catalogId.slice(0, dash) : catalogId;
    const kind = dash > 0 ? catalogId.slice(dash + 1) : '';
    const extra = req._extra || {};
    if (process.env.DEBUG) console.log('[catalog]', providerId, kind, JSON.stringify(extra));

    if (providerId === 'vietstream') {
      const key = `cat:vietstream:${kind}:${type}:${extra.search || ''}|${extra.genre || ''}|${extra.skip || 0}`;
      const hit = getCache(key);
      let metas;
      if (hit !== null) {
        metas = hit;
      } else {
        metas = await aggregateCatalog({
          kind,
          type,
          extra,
          providers,
          runTask: (p, ms, fn) => runProviderTask(breaker, p, ms, fn, { checkCircuit: true }),
          timeoutMs: Math.min(CONFIG.timeout, 6000)
        });
        if (metas.length) setCache(key, metas, 10 * 60 * 1000);
      }
      if (process.env.DEBUG) console.log('[catalog] unified:', metas.length);
      return res.json({ metas, cacheMaxAge: 600 });
    }

    const p = providers[providerId];
    if (!p) return res.json({ metas: [] });

    const key = `cat:${providerId}:${kind}:${type}:${extra.search || ''}|${extra.genre || ''}|${extra.skip || 0}`;
    const hit = getCache(key);
    let metas;
    if (hit !== null) {
      metas = hit;
    } else {
      const result = await runProviderTask(
        breaker,
        p,
        CONFIG.timeout + 2000,
        () => p.listCatalog(kind, extra),
        { checkCircuit: false }
      );
      metas = Array.isArray(result) ? result : [];
      if (metas.length) setCache(key, metas, 10 * 60 * 1000);
    }
    const filtered = (metas || [])
      .filter((m) => m && m.id)
      .filter((m) => !m.type || m.type === type);
    if (process.env.DEBUG) console.log('[catalog] raw:', (metas || []).length, '-> filtered:', filtered.length);
    res.json({ metas: filtered, cacheMaxAge: 600 });
  }

  // /catalog/movie/kkphim-phim-le.json và /catalog/movie/kkphim-phim-le/genre=X&skip=20.json
  router.get('/catalog/:type/:id.json', (req, res, next) => {
    req._catalogId = req.params.id;
    req._extra = { ...req.query };
    next();
  }, catalogSend);

  router.get('/catalog/:type/:id/:extra', (req, res) => {
    req._catalogId = req.params.id;
    const fromPath = parseExtra(req.params.extra);
    req._extra = { ...req.query, ...fromPath };
    catalogSend(req, res);
  });

  // /meta/series/kk_slug.json
  router.get('/meta/:type/:id.json', async (req, res) => {
    const type = req.params.type === 'series' ? 'series' : 'movie';
    const parsed = parseId(req.params.id, providers);
    if (!parsed) return res.status(404).json({ err: 'not found' });

    if (parsed.provider) {
      const d = await cached(`meta:${parsed.provider.id}:${parsed.slug}`, 30 * 60 * 1000, () =>
        parsed.provider.detail(parsed.slug)
      );
      if (!d) return res.status(404).json({ err: 'not found' });
      const meta = parsed.provider.buildMeta(d, { withVideos: true });
      if (meta) meta.type = type === 'series' || d.type === 'series' ? 'series' : 'movie';
      return res.json({ meta, cacheMaxAge: 1800 });
    }

    // IMDb ID -> trả nguyên meta Cinemeta (dùng khi app chưa có Cinemeta)
    const raw = await cached(`cinemetaRaw:${type}:${parsed.imdbId}`, 6 * 3600 * 1000, () =>
      getJson(`${CONFIG.cinemetaUrl}/meta/${type}/${parsed.imdbId}.json`)
    );
    if (raw && raw.meta) return res.json({ meta: raw.meta, cacheMaxAge: 1800 });
    res.status(404).json({ err: 'not found' });
  });

  return router;
}

function warmUp() {
  if (defaultProviders.xem20 && typeof defaultProviders.xem20.ensureLoggedIn === 'function') {
    defaultProviders.xem20.ensureLoggedIn().catch((e) => {
      console.warn('[warmUp] xem20:', e.message);
    });
  }
}

const defaultRouter = createRouter();
defaultRouter.createRouter = createRouter;
defaultRouter.shouldProxy = shouldProxy;
defaultRouter.dedupe = dedupe;
defaultRouter.sortStreams = sortStreams;
defaultRouter.warmUp = warmUp;

module.exports = defaultRouter;
