'use strict';

const BaseProvider = require('./base');
const { GENRE_MAP, parseGenreFilter } = require('../genres');
const { getJson, stripHtml, mapImageUrl, parseEpNum, qualityFromText, cached } = require('../utils');
const { CONFIG } = require('../config');

// Nguồn KKphim — API công khai tại https://phimapi.com
// Search items có sẵn imdb.id nên khớp IMDb ID trực tiếp, rất chính xác.

// Các danh mục catalog của KKphim -> endpoint
const CATALOG_ENDPOINTS = {
  'popular-movie': { path: '/v1/api/danh-sach/phim-chieu-rap', type: 'movie' },
  'trending-movie': { path: '/v1/api/danh-sach/phim-le', type: 'movie', sortField: 'modified.time', sortType: 'desc' },
  'popular-series': { path: '/v1/api/danh-sach/phim-bo', type: 'series', sortField: 'year', sortType: 'desc' },
  'trending-series': { path: '/v1/api/danh-sach/phim-bo', type: 'series', sortField: 'modified.time', sortType: 'desc' },
  'phim-le': { path: '/v1/api/danh-sach/phim-le', type: 'movie' },
  'chieu-rap': { path: '/v1/api/danh-sach/phim-chieu-rap', type: 'movie' },
  'long-tieng-le': { path: '/v1/api/danh-sach/phim-le', type: 'movie', sortLang: 'long-tieng' },
  'viet-nam-le': { path: '/v1/api/danh-sach/phim-le', type: 'movie', country: 'viet-nam' },
  'phim-bo': { path: '/v1/api/danh-sach/phim-bo', type: 'series' },
  'hoat-hinh': { path: '/v1/api/danh-sach/hoat-hinh', type: 'series' },
  'long-tieng-bo': { path: '/v1/api/danh-sach/phim-bo', type: 'series', sortLang: 'long-tieng' },
  'viet-nam-bo': { path: '/v1/api/danh-sach/phim-bo', type: 'series', country: 'viet-nam' }
};

class KKphimProvider extends BaseProvider {
  normalizeItem(item, fallbackType = 'movie') {
    let type = fallbackType;
    if (item.type === 'single' || item.tmdb?.type === 'movie') type = 'movie';
    else if (['series', 'hoathinh', 'tvshows'].includes(item.type) || item.tmdb?.type === 'series') type = 'series';
    return {
      slug: item.slug,
      name: item.name,
      originalName: item.origin_name,
      year: item.year,
      type,
      poster: mapImageUrl(item.poster_url, this.cfg.cdnImage),
      background: mapImageUrl(item.thumb_url, this.cfg.cdnImage),
      imdbId: item.imdb?.id || null,
      quality: item.quality,
      lang: item.lang,
      countries: Array.isArray(item.country) ? item.country.map((c) => c && c.slug).filter(Boolean) : []
    };
  }

  toMeta(it) {
    return {
      id: `${this.prefix}${it.slug}`,
      type: it.type === 'series' ? 'series' : 'movie',
      name: it.name || it.originalName,
      poster: it.poster,
      posterShape: 'poster',
      background: it.background,
      releaseInfo: [it.quality, it.lang, it.year].filter(Boolean).join(' · ') || (it.year ? String(it.year) : undefined),
      year: it.year,
      imdbId: it.imdbId || undefined
    };
  }

  async search(q) {
    if (!q) return [];
    return cached(`kk:search:${q}`, 10 * 60 * 1000, async () => {
      const data = await this.request(
        `${this.cfg.apiUrl}/v1/api/tim-kiem?keyword=${encodeURIComponent(q)}&page=1&limit=24`
      );
      const items = (data && data.data && data.data.items) || [];
      return items.map((i) => this.normalizeItem(i, 'movie'));
    });
  }

  async listCatalog(kind, extra = {}) {
    const page = Math.max(1, Math.floor((parseInt(extra.skip, 10) || 0) / 20) + 1);
    const ep = CATALOG_ENDPOINTS[kind] || (extra.genre ? CATALOG_ENDPOINTS['phim-le'] : null);
    if (extra.search) {
      let items = await this.search(extra.search);
      if (ep && ep.sortLang === 'long-tieng') {
        items = items.filter((i) => /l[oồ]ng\s*ti[eế]ng/i.test(i.lang || ''));
      }
      if (ep && ep.country) {
        items = items.filter((i) => Array.isArray(i.countries) && i.countries.includes(ep.country));
      }
      return items.map((i) => this.toMeta(i));
    }
    if (!ep) return [];

    const params = new URLSearchParams({ page: String(page), limit: '20' });
    if (ep.sortField) {
      params.set('sort_field', ep.sortField);
      params.set('sort_type', ep.sortType || 'desc');
    }
    if (ep.sortLang) params.set('sort_lang', ep.sortLang);
    if (ep.country) params.set('country', ep.country);
    if (extra.genre) {
      const gf = parseGenreFilter(extra.genre);
      if (gf.kind === 'lang') params.set('sort_lang', gf.value);
      else if (gf.kind === 'country') params.set('country', gf.value);
      else params.set('category', gf.value);
    }
    const data = await this.request(`${this.cfg.apiUrl}${ep.path}?${params.toString()}`);
    const items = (data && data.data && data.data.items) || [];
    return items.map((i) => this.toMeta(this.normalizeItem(i, ep.type)));
  }

  async detail(slug) {
    return cached(`kk:detail:${slug}`, 60 * 60 * 1000, async () => {
      const data = await this.request(`${this.cfg.apiUrl}/phim/${encodeURIComponent(slug)}`);
      if (!data || !data.status || !data.movie) return null;
      const m = data.movie;
      const servers = (data.episodes || []).map((s) => ({
        serverName: s.server_name || 'Vietsub',
        items: (s.server_data || []).map((e) => ({
          name: e.name,
          slug: e.slug,
          filename: e.filename || '',
          m3u8: e.link_m3u8 || null,
          embed: e.link_embed || null
        }))
      }));
      return {
        slug: m.slug,
        name: m.name,
        originalName: m.origin_name,
        year: m.year,
        type: ['series', 'hoathinh', 'tvshows'].includes(m.type) ? 'series' : 'movie',
        quality: m.quality,
        lang: m.lang,
        time: m.time,
        poster: mapImageUrl(m.poster_url, this.cfg.cdnImage),
        background: mapImageUrl(m.thumb_url, this.cfg.cdnImage),
        description: stripHtml(m.content),
        genres: Array.isArray(m.category) ? m.category.map((c) => c.name || c.slug) : [],
        cast: Array.isArray(m.actor) ? m.actor : undefined,
        director: Array.isArray(m.director) ? m.director : undefined,
        imdbId: m.imdb?.id || null,
        servers,
        videos: this.videosFromServers(servers, `${this.prefix}${m.slug}`)
      };
    });
  }

  extractStreamItem(ep) {
    if (ep.m3u8) return { url: ep.m3u8 };
    if (ep.embed) {
      try {
        const u = new URL(ep.embed);
        const v = u.searchParams.get('url');
        if (v && /^https?:/i.test(v)) return { url: v };
      } catch { /* ignore */ }
      return { externalUrl: ep.embed };
    }
    return null;
  }

  async streamsFromSlug(slug, type, season, episode) {
    const d = await this.detail(slug);
    if (!d) return [];
    return this.streamsFromDetail(d, { season, episode });
  }
}

module.exports = { KKphimProvider, GENRE_MAP };
