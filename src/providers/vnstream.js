'use strict';

const BaseProvider = require('./base');
const { getText, getJson, parseEpNum, detectAudio, cached, mapImageUrl } = require('../utils');
const { CONFIG } = require('../config');

// Nguồn VnStream — cobephim.help (Next.js) + API darkbytes.xyz:
//  - API công khai: /movies/search, /movies/by-slug/{slug}, /episodes/by-idMovie/{id},
//    /movies/hot, /movies/by-category/{slug}, /categories
//  - Link xem: trang embed {apiHost}/embed/{epId} (HTML, JSON nhúng trong <script>)
//    -> episode.playUrl (m3u8 HLS) + episode.subtitles (vtt).
//  Lịch sử: cobephim.biz đã chết (connection reset) -> cobephim.cfd -> redirect -> cobephim.help.
//  Trang xem-phim SSR cũ + cơ chế giải mã baseUrl/videoHash không còn dùng được;
//  mọi thứ giờ lấy qua API + trang embed (cùng host darkbytes, luôn truy cập được).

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
  // Trang embed player nằm ở gốc host của API (không nằm dưới /api/v1).
  get embedBase() {
    return String(this.cfg.apiUrl).replace(/\/api\/v1\/?$/, '').replace(/\/+$/, '');
  }

  async search(q) {
    if (!q) return [];
    return cached(`vn:search:${q}`, 10 * 60 * 1000, async () => {
      const data = await getJson(`${this.cfg.apiUrl}/movies/search?q=${encodeURIComponent(q)}`, {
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
    const page = Math.max(1, Math.floor((parseInt(extra.skip, 10) || 0) / 20) + 1);
    if (extra.search) return (await this.search(extra.search)).map((i) => this.toMeta(i));

    // "Mới nhất" — API /movies/hot
    if (kind === 'moi') {
      const data = await getJson(`${this.cfg.apiUrl}/movies/hot`, {
        headers: { 'User-Agent': UA, Referer: this.cfg.referer }
      });
      const result = (data && data.result) || [];
      return result.slice(0, 40).map((it) =>
        this.toMeta({ slug: it.slug, name: it.name, poster: mapImageUrl(it.poster || it.thumbnail, null), type: 'movie' })
      );
    }

    // Thể loại (hanh-dong, kinh-di, ...) — API /movies/by-category/{slug}
    if (kind !== 'bo') {
      return cached(`vn:cat:api:${kind}:${page}`, 30 * 60 * 1000, async () => {
        const data = await getJson(`${this.cfg.apiUrl}/movies/by-category/${encodeURIComponent(kind)}`, {
          headers: { 'User-Agent': UA, Referer: this.cfg.referer }
        });
        const arr = Array.isArray(data) ? data : (data && (data.result || data.data)) || [];
        return arr.slice(0, 40).map((it) =>
          this.toMeta({
            slug: it.slug,
            name: it.name,
            poster: mapImageUrl(it.poster || it.thumbnail, null),
            type: it.type === 'series' ? 'series' : 'movie'
          })
        );
      });
    }

    // "Phim bộ" (series): API không có mục riêng -> scrape cobephim.help/phim-bo
    // (trang Next.js nhúng dữ liệu dạng JSON escape, cùng mẫu với SSR cũ).
    const path = `${this.cfg.siteUrl}/phim-bo?page=${page}`;
    return cached(`vn:cat:${path}`, 30 * 60 * 1000, async () => {
      let html = await getText(path, { headers: { 'User-Agent': UA, Referer: this.cfg.referer }, timeout: 12000 });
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
        out.push(this.toMeta({ slug, name: m[2], type: 'series' }));
      }
      return out;
    });
  }

  // Chi tiết phim qua API /movies/by-slug/{slug} (thay cho scrape SSR cobephim.biz cũ)
  async detailFromApi(slug) {
    return cached(`vn:detail:${slug}`, 60 * 60 * 1000, async () => {
      const data = await getJson(`${this.cfg.apiUrl}/movies/by-slug/${encodeURIComponent(slug)}`, {
        headers: { 'User-Agent': UA, Referer: this.cfg.referer }
      });
      const m = (data && (data.movie || data.result || data)) || null;
      if (!m || !m.id) return null;
      return {
        id: m.id,
        slug,
        name: m.name || m.origin_name,
        originalName: m.origin_name,
        imdbId: m.imdb_id || m.imdbId || null,
        year: m.publish_year || m.year || null,
        type: m.type === 'series' ? 'series' : 'movie',
        poster: mapImageUrl(m.poster || m.thumbnail, null)
      };
    });
  }

  async detail(slug) {
    const d = await this.detailFromApi(slug);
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

  // Lấy link xem từ trang embed {apiHost}/embed/{epId}:
  // HTML nhúng JSON (escape) -> sau khi unescape lấy episode.playUrl (m3u8) + subtitles (vtt).
  // Không cache: playUrl có thể gắn hạn theo phiên, mỗi lần phát lấy mới.
  async embedVideo(epId) {
    const url = `${this.embedBase}/embed/${epId}`;
    let html = await getText(url, {
      headers: { 'User-Agent': UA, Referer: this.cfg.referer, Accept: 'text/html' },
      timeout: 10000
    });
    if (!html) return null;
    html = unescapeSsr(html);
    const m = html.match(/"playUrl"\s*:\s*"(https?:\/\/[^"]+?\.m3u8[^"]*)"/);
    if (!m) return null;
    const subtitles = [];
    const subBlock = html.match(/"subtitles"\s*:\s*\[([\s\S]*?)\]/);
    if (subBlock) {
      const subRe = /"url"\s*:\s*"(https?:\/\/[^"]+?\.(?:vtt|srt|m3u8)[^"]*)"/g;
      let s;
      while ((s = subRe.exec(subBlock[1])) && subtitles.length < 6) subtitles.push(s[1]);
    }
    return { m3u8: m[1], subtitles };
  }

  async streamsFromSlug(slug, type, season, episode) {
    const isMovie = type !== 'series';
    const d = await this.detailFromApi(slug);
    if (!d || !d.id) return [];
    let eps = await this.episodes(d.id);
    if (!eps.length) return [];

    // chọn tập
    let pool = eps;
    if (!isMovie) {
      const s = parseInt(season, 10) || 1;
      const target = parseInt(episode, 10) || 1;
      const bySeason = eps.filter((e) => (parseInt(e.season_number, 10) || 1) === s);
      pool = bySeason.length ? bySeason : eps;
      const byNum = pool.filter((e) => parseEpNum(e.name) === target || parseEpNum(e.slug) === target);
      pool = byNum.length ? byNum : pool;
    } else {
      pool = eps.filter((e) => /full|tap-full/i.test(`${e.name} ${e.slug}`)) || eps;
      if (!pool.length) pool = eps;
    }
    if (!pool.length) return [];

    // mỗi server có bản ghi riêng cho cùng tập; sắp xếp theo mức ưu tiên audio
    const sorted = [...pool].sort((a, b) => serverScore(a.server) - serverScore(b.server));
    const streams = [];
    const used = new Set();
    for (const ep of sorted.slice(0, 3)) {
      if (used.has(ep.server)) continue;
      used.add(ep.server);
      const vid = await this.embedVideo(ep.id);
      if (!vid || !vid.m3u8) continue;
      streams.push(
        this.makeStream({
          movieName: d.name,
          epLabel: isMovie ? 'Full' : `Tập ${parseEpNum(ep.name) || episode}`,
          audio: detectAudio(ep.server, 'Vietsub'),
          quality: 'HD',
          url: vid.m3u8,
          headers: { 'User-Agent': UA, Referer: `${this.cfg.siteUrl}/` }
        })
      );
    }
    return streams;
  }
}

module.exports = { VnstreamProvider };