'use strict';

const { normTitle } = require('./utils');

const UNIFIED_CATALOGS = [
  { type: 'movie', id: 'vietstream-popular-movie', kind: 'popular-movie', name: 'Popular · Phim lẻ' },
  { type: 'movie', id: 'vietstream-trending-movie', kind: 'trending-movie', name: 'Trending · Phim lẻ' },
  { type: 'series', id: 'vietstream-popular-series', kind: 'popular-series', name: 'Popular · Phim bộ' },
  { type: 'series', id: 'vietstream-trending-series', kind: 'trending-series', name: 'Trending · Phim bộ' }
];

const PROVIDER_PRIORITY = ['kkphim', 'xem20', 'phim4k', 'k20', 'nguonc', 'ophim', 'vnstream', 'tophim'];

function priorityOf(providerId) {
  const idx = PROVIDER_PRIORITY.indexOf(providerId);
  return idx >= 0 ? idx : PROVIDER_PRIORITY.length;
}

function cleanMeta(m) {
  const out = {};
  for (const k of ['id', 'type', 'name', 'poster', 'posterShape', 'background', 'description', 'releaseInfo', 'year', 'imdbId']) {
    if (m[k] !== undefined) out[k] = m[k];
  }
  return out;
}

function dedupeAndRankMetas(providerResults, { mode = 'popular', limit = 40 } = {}) {
  const entries = [];
  const byImdb = new Map();
  const byTitleYear = new Map();
  const byTitleOnly = new Map();

  for (const { providerId, metas } of providerResults || []) {
    const priority = priorityOf(providerId);
    const list = Array.isArray(metas) ? metas : [];
    for (let idx = 0; idx < list.length; idx++) {
      const m = list[idx];
      if (!m || !m.id) continue;

      const imdbKey = m.imdbId && /^tt\d+$/i.test(String(m.imdbId))
        ? String(m.imdbId).toLowerCase()
        : null;
      const t = normTitle(m.name);
      const yr = parseInt(m.year, 10) || null;
      const tyKey = t && yr ? `${t}:${yr}` : null;

      let entry = (imdbKey && byImdb.get(imdbKey)) || (tyKey && byTitleYear.get(tyKey)) || null;
      if (!entry && t) {
        const candidates = byTitleOnly.get(t);
        if (candidates) {
          entry = candidates.find((e) => !yr || !e.year || e.year === yr) || null;
        }
      }

      if (!entry) {
        entry = {
          meta: cleanMeta(m),
          priority,
          hasPoster: Boolean(m.poster),
          sources: new Set([providerId]),
          minRank: idx,
          year: yr
        };
        entries.push(entry);
      } else {
        entry.sources.add(providerId);
        if (idx < entry.minRank) entry.minRank = idx;
        if (!entry.year && yr) entry.year = yr;

        const mHasPoster = Boolean(m.poster);
        const replacePrimary =
          (mHasPoster && !entry.hasPoster) ||
          (mHasPoster === entry.hasPoster && priority < entry.priority);

        if (replacePrimary) {
          const prev = entry.meta;
          entry.meta = {
            ...cleanMeta(m),
            poster: m.poster || prev.poster,
            background: m.background || prev.background,
            description: m.description || prev.description,
            releaseInfo: m.releaseInfo || prev.releaseInfo,
            year: m.year || prev.year,
            imdbId: m.imdbId || prev.imdbId
          };
          entry.priority = priority;
          entry.hasPoster = mHasPoster || entry.hasPoster;
        } else {
          if (!entry.meta.poster && m.poster) { entry.meta.poster = m.poster; entry.hasPoster = true; }
          if (!entry.meta.background && m.background) entry.meta.background = m.background;
          if (!entry.meta.description && m.description) entry.meta.description = m.description;
          if (!entry.meta.releaseInfo && m.releaseInfo) entry.meta.releaseInfo = m.releaseInfo;
          if (!entry.meta.year && m.year) entry.meta.year = m.year;
          if (!entry.meta.imdbId && m.imdbId) entry.meta.imdbId = m.imdbId;
        }
      }

      if (imdbKey && !byImdb.has(imdbKey)) byImdb.set(imdbKey, entry);
      if (tyKey && !byTitleYear.has(tyKey)) byTitleYear.set(tyKey, entry);
      if (t) {
        let bucket = byTitleOnly.get(t);
        if (!bucket) { bucket = []; byTitleOnly.set(t, bucket); }
        if (!bucket.includes(entry)) bucket.push(entry);
      }
    }
  }

  entries.sort((a, b) => {
    if (mode === 'trending') {
      if (a.minRank !== b.minRank) return a.minRank - b.minRank;
      if (a.sources.size !== b.sources.size) return b.sources.size - a.sources.size;
      return a.priority - b.priority;
    }
    if (a.sources.size !== b.sources.size) return b.sources.size - a.sources.size;
    if (a.minRank !== b.minRank) return a.minRank - b.minRank;
    return a.priority - b.priority;
  });

  return entries.slice(0, limit).map((e) => e.meta);
}

async function aggregateCatalog({ kind, type, extra = {}, providers = {}, runTask, timeoutMs = 6000, limit = 40 }) {
  const list = Object.values(providers || {});
  const exec = runTask || ((_p, _ms, fn) => Promise.resolve().then(fn));
  const settled = await Promise.allSettled(
    list.map((p) =>
      exec(p, timeoutMs, () => p.listCatalog(kind, extra)).then((metas) => ({
        providerId: p.id,
        metas: (Array.isArray(metas) ? metas : []).filter((m) => m && m.id && (!m.type || m.type === type))
      }))
    )
  );
  const providerResults = settled
    .filter((r) => r.status === 'fulfilled' && r.value)
    .map((r) => r.value);
  const mode = String(kind || '').startsWith('trending') ? 'trending' : 'popular';
  return dedupeAndRankMetas(providerResults, { mode, limit });
}

module.exports = {
  UNIFIED_CATALOGS,
  PROVIDER_PRIORITY,
  dedupeAndRankMetas,
  aggregateCatalog
};
