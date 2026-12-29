'use strict';

const BaseProvider = require('./base');
const { stripHtml, mapImageUrl, cached, extractUrlParam, getText } = require('../utils');
const { CONFIG } = require('../config');

// Nguồn Phim4K — hệ VSMOV (vsmov.com/api), format tương tự OPhim.
// Domain có thể thay đổi -> cấu hình qua PHIM4K_API_URL. Chất lượng chủ đạo 4K/UHD.

function extractVsmovMasterUrl(html) {
  if (!html) return null;
  const bm = html.match(/baseUrl\s*=\s*["']([^"']+)["']/);
  const vh = html.match(/videoHash\s*=\s*["']([^"']+)["']/);
  const signedDisabled = /enableSignedUrl\s*:\s*false\b/.test(html);
  if (!signedDisabled) {
    const sm = html.match(/signedMasterUrl\s*:\s*["']([^"']+)["']/);
    if (sm && sm[1]) {
      const raw = sm[1].replace(/\\\//g, '/').trim().replace(/&amp;/g, '&');
      if (/^https?:\/\//i.test(raw)) return raw;
      if (raw.startsWith('/') && bm) return `${bm[1].replace(/\/+$/, '')}${raw}`;
    }
    const signedM3u8 = html.match(/https?:\/\/[^"'\s<>\\]+\.m3u8\?[^"'\s<>\\]+/i);
    if (signedM3u8) return signedM3u8[0].replace(/&amp;/g, '&');
  }
  if (bm && vh) return `${bm[1].replace(/\/+$/, '')}/stream/${vh[1]}/master.m3u8`;
  const m = html.match(/https?:\/\/[^"'\s<>\\]+\.m3u8[^"'\s<>\\]*/i);
  return m ? m[0].replace(/&amp;/g, '&') : null;
}

class Phim4kProvider extends BaseProvider {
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
      poster: mapImageUrl(item.poster_url, null),
      background: mapImageUrl(item.thumb_url, null),
      imdbId: item.imdb?.id || null,
      quality: item.quality,
      lang: item.lang,
      description: stripHtml(item.content)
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
    return cached(`p4k:search:${q}`, 10 * 60 * 1000, async () => {
      const data = await this.request(`${this.cfg.apiUrl}/tim-kiem?keyword=${encodeURIComponent(q)}&page=1`);
      const items = (data && data.items) || (data && data.data && data.data.items) || [];
      return items.map((i) => this.normalizeItem(i, 'movie'));
    });
  }

  async listCatalog(kind, extra = {}) {
    const page = Math.max(1, Math.floor((parseInt(extra.skip, 10) || 0) / 20) + 1);
    if (extra.search) return (await this.search(extra.search)).map((i) => this.toMeta(i));
    const path = kind === 'phim-bo' ? 'phim-bo' : 'phim-le';
    const type = kind === 'phim-bo' ? 'series' : 'movie';
    const data = await this.request(`${this.cfg.apiUrl}/danh-sach/${path}?page=${page}&limit=20`);
    const items = (data && data.items) || (data && data.data && data.data.items) || [];
    return items.map((i) => this.toMeta(this.normalizeItem(i, type)));
  }

  async detail(slug) {
    return cached(`p4k:detail:${slug}`, 60 * 60 * 1000, async () => {
      const data = await this.request(`${this.cfg.apiUrl}/phim/${encodeURIComponent(slug)}`);
      if (!data) return null;
      const m = data.movie || (data.data && data.data.movie);
      if (!m) return null;
      const eps = data.episodes || (data.data && data.data.episodes) || [];
      const servers = eps.map((s) => ({
        serverName: s.server_name || 'Vietsub',
        items: (s.server_data || s.items || []).map((e) => ({
          name: e.name,
          slug: e.slug,
          filename: e.filename || '',
          m3u8: e.link_m3u8 || e.m3u8 || extractUrlParam(e.link_embed || e.embed) || null,
          embed: e.link_embed || e.embed || null
        }))
      }));
      return {
        slug: m.slug || slug,
        name: m.name,
        originalName: m.origin_name,
        year: m.year,
        type: ['series', 'hoathinh', 'tvshows'].includes(m.type) ? 'series' : 'movie',
        quality: m.quality,
        lang: m.lang,
        time: m.time,
        poster: mapImageUrl(m.poster_url, null),
        background: mapImageUrl(m.thumb_url, null),
        description: stripHtml(m.content),
        genres: Array.isArray(m.category) ? m.category.map((c) => c.name || c.slug) : [],
        imdbId: m.imdb?.id || null,
        servers,
        videos: this.videosFromServers(servers, `${this.prefix}${m.slug || slug}`)
      };
    });
  }

  // Embed của hệ streamvsmov ưu tiên signedMasterUrl (có expires/signature) trước khi ghép baseUrl + videoHash
  async resolveEmbed(embedUrl) {
    const html = await getText(embedUrl, {
      headers: { 'User-Agent': CONFIG.userAgent, Referer: this.cfg.referer },
      timeout: 8000
    });
    return extractVsmovMasterUrl(html);
  }

  wrapWorkerUrl(url, headers) {
    const workerUrl = this.cfg.workerUrl && String(this.cfg.workerUrl).trim().replace(/\/+$/, '');
    if (!workerUrl) return { url, headers };
    const b64e = (val) => Buffer.from(String(val == null ? '' : val), 'utf8').toString('base64url');
    const ref = (headers && headers.Referer) || '';
    const origin = (headers && headers.Origin) || '';
    return {
      url: `${workerUrl}/manifest.m3u8?url=${b64e(url)}&ref=${b64e(ref)}&origin=${b64e(origin)}`,
      headers: null,
      notWebReady: false
    };
  }

  async extractStreamItem(ep) {
    const headers = { 'User-Agent': CONFIG.userAgent, Referer: this.cfg.referer, Origin: this.cfg.siteUrl };
    if (ep.m3u8) return this.wrapWorkerUrl(ep.m3u8, headers);
    if (ep.embed) {
      const inner = extractUrlParam(ep.embed);
      if (inner) return this.wrapWorkerUrl(inner, headers);
      const resolved = await this.resolveEmbed(ep.embed);
      if (resolved) return this.wrapWorkerUrl(resolved, headers);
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

module.exports = { Phim4kProvider, extractVsmovMasterUrl };
