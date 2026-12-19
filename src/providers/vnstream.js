'use strict';

const BaseProvider = require('./base');
const { parseGenreFilter } = require('../genres');
const { getText, getJson, parseEpNum, detectAudio, cached, mapImageUrl } = require('../utils');
const { CONFIG } = require('../config');

// Nguồn VnStream — cobephim.biz:
//  - API nội bộ: /movies/search, /episodes/by-idMovie/{id}, /movies/hot
//  - Link xem: lấy m3u8 trực tiếp từ trang xem-phim (SSR React) hoặc giải mã embed (baseUrl + videoHash).

const UA = CONFIG.userAgent;

function unescapeSsr(body) {
  let b = String(body || '');
  while (b.includes('\\"')) {
    b = b.replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  return b;
}

// Ưu tiên server: Vietsub -> Phụ đề -> Thuyết minh -> Song ngữ -> còn lại
function serverScore(name) {
  const s = String(name || '');
  if (/vietsub/i.test(s)) return 0;
  if (/phụ đề|phu de/i.test(s)) return 1;
  if (/thuyết minh|thuyet minh/i.test(s)) return 2;
  if (/song ngữ|song ngu/i.test(s)) return 3;
  return 4;
}

class VnstreamProvider extends BaseProvider {
  async search(q) {
    if (!q) return [];
    return cached(`vn:search:${q}`, 10 * 60 * 1000, async () => {
      const data = await getJson(`${this.cfg.apiUrl}/movies/search?keyword=${encodeURIComponent(q)}`, {
        headers: { 'User-Agent': UA, Referer: this.cfg.referer }
      });
      const result = (data && data.result) || [];
      return result.map((it) => ({
        slug: it.slug,
        name: it.name,
        originalName: it.origin_name,
        year: it.publish_year || it.year || null,
        type: it.type === 'series' ? 'series' : 'movie',
        poster: mapImageUrl(it.poster || it.thumbnail, null),
        imdbId: it.imdb_id || it.imdbId || null,
        id: it.id
      }));
    });
  }

  toMeta(it) {
    return {
      id: `${this.prefix}${it.slug}`,
      type: it.type === 'series' ? 'series' : 'movie',
      name: it.name || it.originalName,
      poster: it.poster,
      posterShape: 'poster',
      background: it.poster,
      releaseInfo: it.year ? String(it.year) : undefined,
      year: it.year
    };
  }

  async listCatalog(kind, extra = {}) {
    const k = String(kind || '');
    const isSeries = /series|bo/.test(k);
    const page = Math.max(1, Math.floor((parseInt(extra.skip, 10) || 0) / 20) + 1);
    if (extra.search) return (await this.search(extra.search)).map((i) => this.toMeta(i));
    const gf = parseGenreFilter(extra.genre);
    if (gf && gf.kind === 'lang') return [];

    if (!gf && page === 1 && (k === 'moi' || k.startsWith('trending') || k.startsWith('popular'))) {
      const data = await getJson(`${this.cfg.apiUrl}/movies/hot`, {
        headers: { 'User-Agent': UA, Referer: this.cfg.referer }
      });
      const result = (data && data.result) || [];
      return result.slice(0, 40).map((it) =>
        this.toMeta({
          slug: it.slug,
          name: it.name,
          year: it.publish_year || it.year || null,
          poster: mapImageUrl(it.poster || it.thumbnail, null),
          type: it.type === 'series' ? 'series' : 'movie'
        })
      );
    }

    // Các mục còn lại scrape HTML danh sách (phim-le, phim-bo, the-loai/..., quoc-gia/...)
    const path = gf
      ? gf.kind === 'country'
        ? `${this.cfg.siteUrl}/quoc-gia/${encodeURIComponent(gf.value)}?page=${page}`
        : `${this.cfg.siteUrl}/the-loai/${encodeURIComponent(gf.value)}?page=${page}`
      : isSeries
        ? `${this.cfg.siteUrl}/phim-bo?page=${page}`
        : `${this.cfg.siteUrl}/phim-le?page=${page}`;
    return cached(`vn:cat:${path}`, 30 * 60 * 1000, async () => {
      let html = await getText(path, { headers: { 'User-Agent': UA, Referer: this.cfg.referer }, timeout: 10000 });
      if (!html) return [];
      html = unescapeSsr(html);
      const hostEsc = this.cfg.siteUrl.replace(/https?:\/\//, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(`"url":"https?://${hostEsc}/phim/([^"]+)","name":"([^"]+)"`, 'g');
      const seen = new Set();
      const out = [];
      let m;
      while ((m = re.exec(html)) && out.length < 40) {
        const slug = m[1];
        if (seen.has(slug)) continue;
        seen.add(slug);
        out.push(this.toMeta({ slug, name: m[2], type: isSeries ? 'series' : 'movie' }));
      }
      return out;
    });
  }

  // Scrape trang chi tiết (SSR) để lấy id + imdb_id + năm
  async detailFromSite(slug) {
    return cached(`vn:detail:${slug}`, 60 * 60 * 1000, async () => {
      let html = await getText(`${this.cfg.siteUrl}/phim/${encodeURIComponent(slug)}`, {
        headers: { 'User-Agent': UA, Referer: this.cfg.referer },
        timeout: 10000
      });
      if (!html) return null;
      html = unescapeSsr(html);
      const i = html.indexOf('"movie":{');
      if (i < 0) return null;
      const chunk = html.slice(i, i + 4000);
      const grab = (re) => {
        const m = chunk.match(re);
        return m ? m[1] : null;
      };
      const idM = chunk.match(/"id":(\d+)/);
      return {
        id: idM ? parseInt(idM[1], 10) : null,
        slug,
        name: grab(/"name":"([^"]+)"/),
        originalName: grab(/"origin_name":"([^"]+)"/),
        imdbId: grab(/"imdb_id":"([^"]+)"/),
        year: grab(/"publish_year":(\d+)/),
        type: /"type":"series"/.test(chunk) ? 'series' : 'movie',
        poster: mapImageUrl(grab(/"poster":"([^"]+)"/), null)
      };
    });
  }

  async detail(slug) {
    const d = await this.detailFromSite(slug);
    if (!d || !d.id) return null;
    const eps = await this.episodes(d.id);
    const videos = [];
    const seen = new Set();
    for (const e of eps) {
      const s = parseInt(e.season_number, 10) || 1;
      const num = parseEpNum(e.name) || videos.length + 1;
      const key = `${s}-${num}`;
      if (seen.has(key)) continue;
      seen.add(key);
      videos.push({
        id: `${this.prefix}${slug}:${s}:${num}`,
        title: `Tập ${num}`,
        season: s,
        episode: num,
        released: new Date().toISOString()
      });
    }
    return {
      slug,
      name: d.name,
      originalName: d.originalName,
      year: d.year ? parseInt(d.year, 10) : null,
      type: d.type,
      poster: d.poster,
      background: d.poster,
      description: '',
      imdbId: d.imdbId,
      servers: [],
      videos
    };
  }

  async episodes(movieId) {
    return cached(`vn:eps:${movieId}`, 30 * 60 * 1000, async () => {
      const data = await getJson(`${this.cfg.apiUrl}/episodes/by-idMovie/${movieId}`, {
        headers: { 'User-Agent': UA, Referer: this.cfg.referer }
      });
      return Array.isArray(data) ? data : [];
    });
  }

  // Lấy m3u8 từ trang xem phim của cobephim
  async watchM3u8(slug, epId) {
    const url = `${this.cfg.siteUrl}/xem-phim/${encodeURIComponent(slug)}.${epId}`;
    let html = await getText(url, {
      headers: { 'User-Agent': UA, Referer: `${this.cfg.siteUrl}/`, Accept: 'text/html' },
      timeout: 12000
    });
    if (!html) return null;

    // HTML React SSR có thể escape dấu quote
    let m = html.match(/"link"\s*:\s*\\?"(https?:\/\/[^"\\]+?\.m3u8[^"\\]*)\\?"/);
    if (m) return m[1];
    m = html.match(/"link"\s*:\s*"(https?:\/\/[^"]+?\.m3u8[^"]*)"/);
    if (m) return m[1];

    html = unescapeSsr(html);
    m = html.match(/"type":"([^"]+)","link":"([^"]+)"/);
    if (!m) return null;
    const [, typ, link] = m;
    if (/m3u8/i.test(typ)) return link;
    if (/embed/i.test(typ)) return this.resolveEmbed(link);
    return null;
  }

  async resolveEmbed(embedUrl) {
    const html = await getText(embedUrl, {
      headers: { 'User-Agent': UA, Referer: `${this.cfg.siteUrl}/` },
      timeout: 8000
    });
    if (!html) return null;
    const bm = html.match(/baseUrl\s*=\s*"([^"]+)"/);
    const vh = html.match(/videoHash\s*=\s*"([^"]+)"/);
    if (bm && vh) return `${bm[1]}/stream/${vh[1]}/master.m3u8`;
    const m = html.match(/https?:\/\/[^"'\s]+\.m3u8[^"'\s]*/i);
    return m ? m[0] : null;
  }

  async resolveStream({ imdbId, title, year, type, season, episode }) {
    const hits = await this.search(title);
    const cands = this.matchCandidates(hits, { title, year, imdbId, type, season });
    for (const it of cands.slice(0, 3)) {
      try {
        const streams = it.id
          ? await this.streamsFromMovie(it, type, season, episode)
          : await this.streamsFromSlug(it.slug, type, season, episode);
        if (streams.length) return streams;
      } catch { /* thử ứng viên kế tiếp */ }
    }
    return [];
  }

  async streamsFromMovie(movie, type, season, episode) {
    const isMovie = type !== 'series';
    if (!movie || !movie.id || !movie.slug) return [];
    const eps = await this.episodes(movie.id);
    if (!eps.length) return [];

    // chọn tập
    let pool = eps;
    if (!isMovie) {
      const s = parseInt(season, 10) || 1;
      const target = parseInt(episode, 10) || 1;
      const bySeason = eps.filter((e) => (parseInt(e.season_number, 10) || 1) === s);
      pool = bySeason.length ? bySeason : eps;
      const byNum = pool.filter((e) => parseEpNum(e.name) === target || parseEpNum(e.slug) === target);
      if (!byNum.length) return [];
      pool = byNum;
    } else {
      const full = eps.filter((e) => /full|tap-full/i.test(`${e.name} ${e.slug}`));
      pool = full.length ? full : eps;
    }
    if (!pool.length) return [];

    // mỗi server có bản ghi riêng cho cùng tập; sắp xếp theo mức ưu tiên audio và lấy song song
    const sorted = [...pool].sort((a, b) => serverScore(a.server) - serverScore(b.server));
    const picked = [];
    const used = new Set();
    for (const ep of sorted) {
      if (used.has(ep.server)) continue;
      used.add(ep.server);
      picked.push(ep);
      if (picked.length >= 3) break;
    }

    const settled = await Promise.allSettled(
      picked.map(async (ep) => {
        const m3u8 = await this.watchM3u8(movie.slug, ep.id);
        if (!m3u8) return null;
        return this.makeStream({
          movieName: movie.name,
          epLabel: isMovie ? 'Full' : `Tập ${parseEpNum(ep.name) || episode}`,
          audio: detectAudio(ep.server, 'Vietsub'),
          quality: 'HD',
          url: m3u8,
          headers: { 'User-Agent': UA, Referer: `${this.cfg.siteUrl}/` }
        });
      })
    );
    return settled
      .filter((r) => r.status === 'fulfilled' && r.value)
      .map((r) => r.value);
  }

  async streamsFromSlug(slug, type, season, episode) {
    const d = await this.detailFromSite(slug);
    if (!d || !d.id) return [];
    return this.streamsFromMovie(d, type, season, episode);
  }
}

module.exports = { VnstreamProvider };
