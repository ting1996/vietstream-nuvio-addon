'use strict';

const crypto = require('crypto');
const BaseProvider = require('./base');
const { cached, detectAudio, qualityFromText, stripHtml } = require('../utils');

// ============================================================================
// Xem20 — dùng app JSON API chính thức của xem20.net (reverse-engine từ app
// XEM14-TV / net.xem14.tv). Base: <apiUrl>/api/app/v1/ (Laravel Sanctum).
//
// Luồng phát: POST login -> Bearer token -> GET movies/search -> GET movies/{slug}
//   (episodes nằm trong watch_data.units[]) -> POST watch-links/{fileId}/ticket
//   -> play_url (downfshare, video trực tiếp, hạn ~15 phút, không cần auth khi phát).
//
// Catalog: GET movies?type=single|series, GET movies-filter?category=..., search.
// Chi tiết API + bằng chứng: xem XEM20-API-NOTES.md ở gốc repo.
//
// KỶ YẾU 2.2.27: server bật bắt buộc chữ ký request (X-Xem14-*). Thiếu/sai
// signature -> HTTP 403 {code:"app_update_required"}. Xem mục "Request signing"
// trong XEM20-API-NOTES.md (reverse-engine từ XEM14-TV-v2.2.27.apk).
// ============================================================================

const XEM20_UA = 'Xem14AndroidTV/2.2.27';
const TOKEN_TTL_MS = 10 * 60 * 1000;   // cache Bearer token ~10 phút
const TICKET_TTL_MS = 10 * 60 * 1000;  // cache play_url < ticket TTL (15 phút)
const CLOCK_TTL_MS = 10 * 60 * 1000;   // cache lệch giờ máy so với server

// ---------------------------------------------------------------------------
// Request signing (X-Xem14-*) — reverse-engine từ app XEM14-TV v2.2.27.
// Server chặn mọi request /api/app/v1/* không có chữ ký hợp lệ bằng
// 403 {code:"app_update_required"}. Chữ ký = HMAC-SHA256(key, message) hex.
//   message = "v1\n{METHOD}\n{path}\n{ts}\n{nonce}\n{User-Agent}"
//   path     = API path không query, một dấu '/' đầu (VD /api/app/v1/movies)
//   ts       = epoch giây (đồng bộ theo giờ server, sai lệch cho phép ~±300s)
//   nonce    = 8 byte ngẫu nhiên -> 16 ký tự hex thường
//   key      = 32 byte suy ra từ 4 mảng XOR trong app, mã hóa thành chuỗi hex
//              64 ký tự rồi dùng chính chuỗi hex đó (UTF-8) làm khóa HMAC.
// ---------------------------------------------------------------------------
const SIGN_ARRAY_A = [243, 163, 63, 184, 252, 233, 108, 8, 237, 193, 83, 123, 43, 55, 250, 55];
const SIGN_ARRAY_B = [20, 25, 159, 243, 208, 86, 28, 237, 242, 33, 156, 148, 191, 239, 30, 136];
const SIGN_ARRAY_C = [193, 41, 35, 192, 242, 30, 191, 97, 178, 53, 140, 27, 16, 155, 238, 183];
const SIGN_ARRAY_D = [139, 195, 56, 76, 157, 81, 166, 74, 22, 164, 164, 48, 7, 157, 157, 0];

function deriveSignKey() {
  const raw = Buffer.alloc(32);
  for (let i = 0; i < 16; i++) raw[i] = (SIGN_ARRAY_A[i] ^ SIGN_ARRAY_B[i]) ^ ((i * 37 + 19) & 255);
  for (let i = 0; i < 16; i++) { const j = i + 16; raw[j] = (SIGN_ARRAY_C[i] ^ SIGN_ARRAY_D[i]) ^ ((j * 53 + 7) & 255); }
  return raw.toString('hex'); // 64-char hex string; chính nó (UTF-8) là khóa HMAC
}

const XEM20_SIGN_KEY = deriveSignKey();

// Chuẩn hoá path như app: trim '/' hai đầu rồi thêm một '/' (X0 + concat).
function normalizeSignPath(value) {
  const s = String(value || '').trim().replace(/^\/+/, '').replace(/\/+$/, '');
  return s.length ? `/${s}` : '/';
}

// Trả về chữ ký hex cho 1 request. `path` đã qua normalizeSignPath.
function signXem20Request({ path, method, ts, nonce, ua = XEM20_UA }) {
  const message = `v1\n${String(method).toUpperCase()}\n${path}\n${ts}\n${nonce}\n${ua}`;
  return crypto.createHmac('sha256', XEM20_SIGN_KEY).update(message, 'utf8').digest('hex');
}

// Nonce ngẫu nhiên 16 ký tự hex thường (8 byte), giống app.
function randomNonce() {
  return crypto.randomBytes(8).toString('hex');
}

// ---- slug encoding (base64url) — giữ nguyên từ phiên bản HTML cũ ----
function encodeSlug(slug) {
  return Buffer.from(String(slug || ''), 'utf8').toString('base64url');
}

function decodeSlug(value) {
  try {
    const slug = Buffer.from(String(value || ''), 'base64url').toString('utf8').trim();
    return slug && !slug.includes('\0') ? slug : null;
  } catch {
    return null;
  }
}

function cleanQuery(raw) {
  return String(raw || '')
    .replace(/\((19|20)\d{2}\)/g, '')
    .replace(/\b(19|20)\d{2}\b/g, '')
    .replace(/\b(season|ss|phần|tập)\s*\d+/gi, '')
    .replace(/[:\-–—_/,.?!#@+*]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function absoluteUrl(value, baseUrl) {
  if (!value) return undefined;
  try {
    return new URL(value, `${baseUrl}/`).href;
  } catch {
    return undefined;
  }
}

// "S2E3" / "Tập 12" -> { season, episode }
function parseReleaseEpisode(name) {
  const text = String(name || '');
  let match = text.match(/\bS(\d+)E(\d+)\b/i);
  if (match) return { season: parseInt(match[1], 10) || 1, episode: parseInt(match[2], 10) || null };
  match = text.match(/[Tt]ập\s*(\d+)/i) || text.match(/\bE(\d+)\b/i);
  return { season: 1, episode: match ? parseInt(match[1], 10) || null : null };
}

class Xem20Provider extends BaseProvider {
  constructor(cfg, options = {}) {
    super(cfg);
    this.token = null;
    this.tokenExp = 0;
    this.loginPromise = null;
    this.fetchImpl = options.fetch || globalThis.fetch;
    // Đồng bộ giờ với server cho chữ ký request (ts). serverTime - localTime.
    this.clockOffsetSec = 0;
    this.clockSyncedAt = 0;
    this.clockSyncPromise = null;
  }

  // Base URL cho API: relay (nếu cấu hình) nếu không thì direkt xem20.net
  get requestBaseUrl() {
    return (this.cfg.relayUrl || this.cfg.apiUrl).replace(/\/+$/, '');
  }

  // ---- Đồng bộ giờ máy với server (chữ ký dùng ts; server cho phép lệch ~±300s) ----
  // Đọc header Date của response bất kỳ để hiệu chỉnh lệch giờ, giống app làm.
  absorbClockFromResponse(res) {
    try {
      const dateHdr = res && res.headers && typeof res.headers.get === 'function'
        ? res.headers.get('date')
        : null;
      if (!dateHdr) return;
      const serverSec = Math.floor(new Date(dateHdr).getTime() / 1000);
      const localSec = Math.floor(Date.now() / 1000);
      if (serverSec > 1700000000 && serverSec < 4102444801) {
        this.clockOffsetSec = serverSec - localSec;
      }
    } catch { /* bỏ qua */ }
  }

  // Đồng bộ giờ (cache ~10 phút). Gọi endpoint config (không cần chữ ký) để
  // đọc header Date. Lỗi mạng -> giữ offset hiện tại, không ném exception.
  async ensureClockSync(force = false) {
    if (!force && this.clockSyncedAt && Date.now() - this.clockSyncedAt < CLOCK_TTL_MS) {
      return this.clockOffsetSec;
    }
    if (this.clockSyncPromise) return this.clockSyncPromise;
    this.clockSyncPromise = (async () => {
      try {
        const res = await this.fetchImpl(`${this.cfg.apiUrl}/api/app/v1/config`, {
          method: 'GET',
          headers: { Accept: 'application/json', 'User-Agent': XEM20_UA }
        });
        this.absorbClockFromResponse(res);
      } catch { /* giữ offset cũ */ }
      this.clockSyncedAt = Date.now();
      this.clockSyncPromise = null;
      return this.clockOffsetSec;
    })();
    return this.clockSyncPromise;
  }

  // ---- HTTP tầng thấp (không tự xử lý auth) ----
  async rawFetch(path, opts = {}, token = null) {
    const method = (opts.method || 'GET').toUpperCase();
    await this.ensureClockSync();
    const url = `${this.requestBaseUrl}/api/app/v1/${path}`;
    const headers = {
      Accept: 'application/json',
      'User-Agent': XEM20_UA,
      Referer: `${this.cfg.apiUrl}/`
    };
    if (this.cfg.relayToken) headers['X-Relay-Token'] = this.cfg.relayToken;
    if (token) headers.Authorization = `Bearer ${token}`;
    // Chữ ký request X-Xem14-* (bắt buộc từ app 2.2.27; thiếu/sai -> 403).
    const signPath = normalizeSignPath(`/api/app/v1/${String(path).split('?')[0]}`);
    const ts = Math.floor(Date.now() / 1000) + this.clockOffsetSec;
    const nonce = randomNonce();
    headers['X-Xem14-V'] = '1';
    headers['X-Xem14-Ts'] = String(ts);
    headers['X-Xem14-Nonce'] = nonce;
    headers['X-Xem14-Sig'] = signXem20Request({ path: signPath, method, ts, nonce });
    const init = { method, headers };
    if (opts.body) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      init.body = opts.body;
    }
    const res = await this.fetchImpl(url, init);
    this.absorbClockFromResponse(res);
    return res;
  }

  async login() {
    const body = `login=${encodeURIComponent(this.cfg.login)}&password=${encodeURIComponent(this.cfg.password)}`;
    const res = await this.rawFetch('login', { method: 'POST', body });
    if (!res.ok) throw new Error(`Xem20 login HTTP ${res.status}`);
    const data = await res.json();
    const token = data && (data.access_token || (data.data && data.data.access_token));
    if (!token) throw new Error('Xem20 login: thieu access_token');
    this.token = token;
    this.tokenExp = Date.now() + TOKEN_TTL_MS;
    return token;
  }

  // Trả về Bearer token (cache) hoặc null nếu không đăng nhập được.
  // Nếu XEM20_BEARER_TOKEN được set -> dùng thẳng token tĩnh đó, bỏ qua login
  // (tránh gọi /login -> không dính rate limit 10 lần/giờ). Token hết hạn thì
  // phải thay bằng token mới trong .env.
  async ensureLoggedIn(force = false) {
    if (this.cfg.bearerToken) return this.cfg.bearerToken;
    if (!force && this.token && this.tokenExp > Date.now()) return this.token;
    if (!this.cfg.login || !this.cfg.password) return null;
    if (this.loginPromise) return this.loginPromise;
    this.loginPromise = this.login()
      .catch(() => null)
      .finally(() => { this.loginPromise = null; });
    return this.loginPromise;
  }

  // ---- HTTP có auth: gắn Bearer, retry 1 lần sau khi re-login nếu 401 ----
  async apiFetch(path, opts = {}) {
    let token = opts.auth ? await this.ensureLoggedIn() : null;
    let res = await this.rawFetch(path, opts, token);
    if (res.status === 401 && opts.auth) {
      token = await this.ensureLoggedIn(true);
      res = await this.rawFetch(path, opts, token);
    }
    // 403 signature_expired: đồng hồ lệch quá ngưỡng -> ép đồng bộ giờ rồi thử lại
    // 1 lần (mô phỏng đúng hành vi app). app_update_required (chữ ký sai/thiếu)
    // thì retry vô ích -> trả về luôn.
    if (res.status === 403) {
      let bodyText = '';
      try { bodyText = await res.text(); } catch { bodyText = ''; }
      if (/signature_expired/i.test(bodyText)) {
        await this.ensureClockSync(true);
        res = await this.rawFetch(path, opts, token);
      } else {
        return { ok: false, status: res.status, json: null };
      }
    }
    if (!res.ok) return { ok: false, status: res.status, json: null };
    let json = null;
    try { json = await res.json(); } catch { json = null; }
    return { ok: true, status: res.status, json };
  }

  // ---- Chuẩn hoá 1 item kết quả tìm kiếm/danh mục ----
  normalizeItem(item, fallbackType = 'movie') {
    if (!item || !item.slug) return null;
    let type;
    if (item.type === 'series') type = 'series';
    else if (item.type === 'single') type = 'movie';
    else type = fallbackType === 'series' ? 'series' : 'movie';
    return {
      slug: encodeSlug(item.slug),
      nativeSlug: item.slug,
      name: item.name || '',
      originalName: item.origin_name || item.name || '',
      year: item.year || null,
      type,
      poster: absoluteUrl(item.poster_url, this.cfg.apiUrl),
      background: absoluteUrl(item.thumb_url || item.poster_url, this.cfg.apiUrl),
      imdbId: null // API chỉ trả điểm IMDb (số), không trả mã tt...
    };
  }

  toMeta(it) {
    return {
      id: `${this.prefix}${it.slug}`,
      type: it.type === 'series' ? 'series' : 'movie',
      name: it.name || it.originalName,
      poster: it.poster,
      posterShape: 'poster',
      background: it.background || it.poster,
      description: it.description,
      releaseInfo: it.year ? String(it.year) : undefined,
      year: it.year || undefined
    };
  }

  // ---- Tìm kiếm ----
  async search(query) {
    const clean = cleanQuery(query);
    if (!clean) return [];
    return cached(`x20:search:${clean.toLowerCase()}`, 30 * 60 * 1000, async () => {
      const r = await this.apiFetch(
        `movies/search?q=${encodeURIComponent(clean.toLowerCase())}&page=1&limit=24`,
        { auth: true }
      );
      if (!r.ok || !r.json) {
        console.warn(`[xem20] search HTTP ${r.status}`);
        return [];
      }
      const items = (r.json.data || []).map((m) => this.normalizeItem(m)).filter(Boolean);
      if (!items.length || process.env.DEBUG) {
        console.log(`[xem20] search "${clean}" -> ${items.length} hits`);
      }
      return items;
    }) || [];
  }

  // ---- Danh mục (catalog) ----
  // kind: 'phim-le' | 'phim-bo' | '<genre>'
  async listCatalog(kind, extra = {}) {
    const page = Math.max(1, Math.floor((parseInt(extra.skip, 10) || 0) / 20) + 1);

    // Tìm kiếm trong catalog
    if (extra.search) {
      const items = await this.search(extra.search);
      return items.map((i) => this.toMeta(i));
    }

    let path;
    if (kind === 'phim-le') {
      path = `movies?page=${page}&limit=20&type=single`;
    } else if (kind === 'phim-bo') {
      path = `movies?page=${page}&limit=20&type=series`;
    } else if (extra.genre) {
      // thể loại -> movies-filter (có tham số category + type)
      const g = encodeURIComponent(String(extra.genre).toLowerCase().replace(/\s+/g, '-'));
      const t = /bo|series/i.test(String(kind)) ? 'series' : 'single';
      path = `movies-filter?category=${g}&type=${t}&sort=update&page=${page}&limit=20`;
    } else {
      return [];
    }

    const r = await this.apiFetch(path, { auth: true });
    if (!r.ok || !r.json) {
      console.warn(`[xem20] catalog "${kind}" HTTP ${r.status}`);
      return [];
    }
    const items = (r.json.data || [])
      .map((m) => this.normalizeItem(m, kind === 'phim-bo' ? 'series' : 'movie'))
      .filter(Boolean);
    return items.map((i) => this.toMeta(i));
  }

  // ---- Chi tiết phim: map MovieDetailDto + watch_data ----
  async fetchDetail(nativeSlug, retryAuth = true) {
    const r = await this.apiFetch(`movies/${encodeURIComponent(nativeSlug)}`, { auth: true });
    if (!r.ok || !r.json) {
      if (retryAuth && r.status === 401) {
        await this.ensureLoggedIn(true);
        return this.fetchDetail(nativeSlug, false);
      }
      console.warn(`[xem20] detail "${nativeSlug}" HTTP ${r.status}`);
      return null;
    }
    const env = r.json;
    const m = env.data || {};
    const wd = env.watch_data || {};
    const units = Array.isArray(wd.units) ? wd.units : [];
    const isSeries = wd.is_series === true || m.type === 'series' || nativeSlug.includes('phim-bo');

    const encoded = encodeSlug(nativeSlug);
    const metaId = `${this.prefix}${encoded}`;

    // videos (danh sách tập cho series) — 1 mục mỗi unit (tập)
    const videos = [];
    // releases (nguồn để lấy play_url) — 1 mục mỗi file trong unit
    const releases = [];
    for (const u of units) {
      const season = parseInt(u.season, 10) || 1;
      const epNum = parseInt(u.number, 10) || null;
      if (isSeries && epNum != null) {
        videos.push({
          id: `${metaId}:${season}:${epNum}`,
          title: u.full_label || u.short_label || `Tập ${epNum}`,
          season,
          episode: epNum,
          released: new Date().toISOString()
        });
      }
      for (const f of (u.files || [])) {
        if (!f || f.id == null) continue;
        // Phim lẻ: unit "full" có number=1 nhưng không phải tập -> episode=null,
        // để pickReleases (nhánh movie) lọc đúng. Series: episode = số tập thật.
        const isMovieRel = !isSeries;
        releases.push({
          downloadLinkId: String(f.id),
          name: isMovieRel ? 'Full' : (u.full_label || `Tập ${epNum}`),
          metaText: [f.quality_label, f.language_label, f.size_label].filter(Boolean).join(' · '),
          season: isMovieRel ? 1 : season,
          episode: isMovieRel ? null : epNum,
          quality: f.quality_label || f.quality_tier || '',
          audio: f.language_label || ''
        });
      }
    }
    videos.sort((a, b) => a.season - b.season || a.episode - b.episode);

    // fallback: phim không có watch_data.units nhưng có download_links
    if (!releases.length && Array.isArray(m.download_links)) {
      for (const dl of m.download_links) {
        if (!dl || dl.id == null || dl.can_watch_online === false) continue;
        releases.push({
          downloadLinkId: String(dl.id),
          name: dl.name || m.name || 'Full',
          metaText: [dl.quality, dl.language_label, dl.raw_quality].filter(Boolean).join(' · '),
          season: 1,
          episode: null,
          quality: dl.raw_quality || dl.quality || '',
          audio: dl.language_label || ''
        });
      }
    }

    return {
      slug: encoded,
      nativeSlug,
      name: m.name || nativeSlug,
      originalName: m.origin_name || m.name || '',
      year: m.year || null,
      type: isSeries ? 'series' : 'movie',
      quality: m.quality || '',
      lang: m.language || '',
      poster: absoluteUrl(m.poster_url, this.cfg.apiUrl),
      background: absoluteUrl(m.thumb_url || m.poster_url, this.cfg.apiUrl),
      description: stripHtml(m.content || ''),
      genres: Array.isArray(m.categories) ? m.categories.map((c) => c && c.name).filter(Boolean) : [],
      cast: Array.isArray(m.actors) ? m.actors : (Array.isArray(m.cast) ? m.cast.map((c) => c && c.name).filter(Boolean) : undefined),
      director: Array.isArray(m.directors) ? m.directors : undefined,
      videos: videos.length ? videos : undefined,
      releases
    };
  }

  async detail(slug) {
    const nativeSlug = decodeSlug(slug);
    if (!nativeSlug) return null;
    return (await cached(`x20:detail:${nativeSlug}`, 30 * 60 * 1000, () => this.fetchDetail(nativeSlug))) || null;
  }

  // ---- Chọn các bản phát (release) đúng mùa/tập đang yêu cầu ----
  pickReleases(detail, type, season, episode) {
    const releases = (detail && detail.releases) || [];
    if (type !== 'series' && detail.type !== 'series') {
      return releases.filter((r) => r.episode === null);
    }
    const targetSeason = parseInt(season, 10) || 1;
    const targetEpisode = parseInt(episode, 10) || 1;
    let picked = releases.filter((r) => r.season === targetSeason && r.episode === targetEpisode);
    if (!picked.length) picked = releases.filter((r) => r.episode === targetEpisode);
    return picked;
  }

  // ---- Lấy play_url (downfshare) cho 1 download link ----
  async accessRelease(release) {
    return cached(`x20:ticket:${release.downloadLinkId}`, TICKET_TTL_MS, async () => {
      const r = await this.apiFetch(`watch-links/${release.downloadLinkId}/ticket`, {
        method: 'POST',
        body: 'force_refresh=0',
        auth: true
      });
      if (!r.ok || !r.json || !r.json.ok) {
        console.warn(`[xem20] ticket ${release.downloadLinkId} HTTP ${r.status}`);
        return null;
      }
      const d = r.json.data || {};
      const gate = d.coin_gate;
      // pay-per-view mà tài khoản chưa trả + không đủ coin -> bỏ qua
      if (gate && gate.enabled && !gate.already_paid && gate.insufficient_coins) {
        console.log(`[xem20] ticket ${release.downloadLinkId} bị khóa coin`);
        return null;
      }
      return d.play_url || null;
    });
  }

  async streamsFromSlug(slug, type, season, episode) {
    const detail = await this.detail(slug);
    if (!detail) return [];
    const releases = this.pickReleases(detail, type, season, episode).slice(0, 4);
    const results = await Promise.allSettled(
      releases.map(async (release) => {
        const url = await this.accessRelease(release);
        if (!url) return null;
        const audio = detectAudio(`${release.audio || ''} ${release.metaText || ''}`, 'Vietsub');
        const quality = qualityFromText(`${release.quality || ''} ${release.metaText || ''}`, 'Auto');
        const stream = this.makeStream({
          movieName: detail.name,
          epLabel: detail.type === 'series' ? `Tập ${release.episode || episode}` : (release.name || 'Full'),
          audio,
          quality,
          url,
          headers: { 'User-Agent': XEM20_UA, Referer: `${this.cfg.apiUrl}/` }
        });
        stream.behaviorHints.notWebReady = true;
        stream.behaviorHints.bingeGroup = `xem20-${detail.nativeSlug}-${release.season}-${release.episode || 'movie'}`;
        return stream;
      })
    );
    return results.filter((r) => r.status === 'fulfilled' && r.value).map((r) => r.value);
  }

  // ---- Luồng chuẩn: tìm -> xếp hạng -> thử từng ứng viên ----
  async resolveStream({ title, year, type = 'movie', season = 1, episode = 1 } = {}) {
    const hits = await this.search(title);
    const ranked = this.matchCandidates(hits, { title, year, type, season });
    const targetYear = parseInt(year, 10);
    const yearMatch = targetYear
      ? hits.find((item) => item.year && Math.abs(parseInt(item.year, 10) - targetYear) <= 1)
      : null;
    const candidates = [...ranked];
    for (const fallback of [yearMatch, hits[0]]) {
      if (fallback && !candidates.some((item) => item.slug === fallback.slug)) candidates.push(fallback);
    }
    for (const candidate of candidates.slice(0, 3)) {
      const streams = await this.streamsFromSlug(candidate.slug, type, season, episode);
      if (streams.length) return streams;
    }
    return [];
  }
}

module.exports = {
  Xem20Provider,
  encodeSlug,
  decodeSlug,
  cleanQuery,
  parseReleaseEpisode,
  // Request signing (XEM20-API-NOTES.md "Request signing") — xuất ra để test.
  deriveSignKey,
  signXem20Request,
  normalizeSignPath,
  randomNonce
};