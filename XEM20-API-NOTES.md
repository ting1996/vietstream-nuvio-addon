# XEM20 / XEM14 App API — Reverse-Engineering Notes

Source: `XEM14-TV-v2.2.26.apk` (package `net.xem14.tv`), decompiled with jadx 1.5.7.
The official XEM20 Android app does **not** scrape HTML — it talks to a clean Laravel JSON API.
This is a much more reliable foundation than the HTML/CSRF/cookie flow in `src/providers/xem20.js`.

## Base

- Base URL: `https://xem20.net/api/app/v1/`
- Auth: **Laravel Sanctum** bearer token. Header: `Authorization: Bearer <access_token>`
- App UA: `Xem14AndroidTV/<version>` (e.g. `Xem14AndroidTV/2.2.27`)
- Request interceptor also sets `Accept: application/json`.
- Timeouts in app: connect 15s, read/write 20s.
- **Wire format is snake_case** (the Kotlin DTO field names are camelCase; the JSON is snake_case).

## Request signing (X-Xem14-*) — REQUIRED since app v2.2.27

> **This is the fix for `HTTP 403 {"code":"app_update_required"}`.** The server now
> rejects every `/api/app/v1/*` request that does not carry a valid HMAC request
> signature. Bumping the UA version alone does **not** help — the gate is the
> signature, not the version string. Reverse-engineered from
> `XEM14-TV-v2.2.27.apk` (package `net.xem14.tv`, jadx), verified live 2026-12-29.

The app's OkHttp interceptor (`p106t4.l` / `p106t4.n` in the decompiled source) signs
every request whose path starts with `/api/app/v1/`:

| Header | Value |
|---|---|
| `X-Xem14-V` | `1` (signature scheme version) |
| `X-Xem14-Ts` | epoch **seconds**, server-synced (see clock sync below) |
| `X-Xem14-Nonce` | 8 random bytes → 16 lowercase hex chars |
| `X-Xem14-Sig` | `HMAC-SHA256(key, message)` → lowercase hex (64 chars) |

**Message** (fields joined by `\n`, in this exact order):
```
v1
{METHOD uppercase}
{path}            <- encoded path ONLY, no query string, single leading "/"
{ts}
{nonce}
{User-Agent}      <- e.g. Xem14AndroidTV/2.2.27
```
Example: `v1\nGET\n/api/app/v1/movies/search\n1798520756\na1b2c3d4e5f60718\nXem14AndroidTV/2.2.27`

**Key** (`p106t4.n` static init + `D4.C0225n` case 9): four `int[16]` arrays are XOR'd
with a per-index constant, then the resulting 32 bytes are **hex-encoded** and that
64-char hex string (its UTF-8 bytes) is the HMAC key:
```
A = f17233f = [243,163,63,184,252,233,108,8,237,193,83,123,43,55,250,55]
B = g       = [20,25,159,243,208,86,28,237,242,33,156,148,191,239,30,136]
C = f17234h = [193,41,35,192,242,30,191,97,178,53,140,27,16,155,238,183]
D = f17235i = [139,195,56,76,157,81,166,74,22,164,164,48,7,157,157,0]
raw[i]    = (A[i] ^ B[i]) ^ ((i*37 + 19) & 255)          for i in 0..15
raw[i+16] = (C[i] ^ D[i]) ^ (((i+16)*53 + 7) & 255)      for i in 0..15
key = hex(raw)   // 64-char string; used as UTF-8 bytes for HMAC-SHA256
```
Derived key (v2.2.27): `f482fdc98b7381f324804a455b2cfd811d66da7a442f8ce15ba541b5c40e4ec5`

**Clock sync / tolerance:** the server accepts `ts` within roughly **±300s** of its
time (verified: ±300s → 200, ±600s → 403). The app keeps its clock aligned by reading
the `Date` response header of every response (`offset = serverTime - localTime`) and,
on a `403` whose body contains `signature_expired`, extracts `server_time` from the
JSON body (regex `"server_time"\s*:\s*(\d{9,12})`), corrects the offset and retries
once. The `/api/app/v1/config` endpoint is **exempt** from signing and returns a
`Date` header + `server_time`, so it is the natural sync source.

**Error codes (all HTTP 403):**
- `app_update_required` — signature missing/invalid (wrong key, or headers stripped,
  e.g. by a relay that does not forward them). Retrying does not help.
- `signature_expired` — `ts` outside the tolerance window. Re-sync clock and retry once.

**Implementation in this repo:**
- Server addon: `src/providers/xem20.js` (`deriveSignKey`, `signXem20Request`, clock
  sync in `rawFetch`, `signature_expired` retry in `apiFetch`). Uses Node `crypto`.
- Nuvio plugin (QuickJS, no crypto module): `nuvio-plugin/providers/vietstream.js`
  carries a pure-JS SHA-256/HMAC (`xem20Sha256`/`xem20HmacSha256`), cross-verified
  against Node crypto in `nuvio-plugin/test/xem20.test.js`.
- Relay: `cloudflare-worker/phim4k-proxy.mjs` must forward `authorization` +
  `x-xem14-*` (and the upstream `Date`) or signed requests fail at the origin.

## Endpoints (from Retrofit interface `p106t4.m`)

| Method | Path | Params | Returns |
|---|---|---|---|
| POST | `login` | form: `login`, `password` | `AuthResponse` |
| POST | `logout` | — | `ActionMessageResponse` |
| GET | `movies` | query: `page`, `limit`, `type`, `theater` | `PaginatedMoviesResponse` |
| GET | `movies/{slug}` | path: `slug` | `MovieDetailEnvelope` |
| GET | `movies/search` | query: `q`, `page`, `limit` | `PaginatedMoviesResponse` |
| GET | `movies-filter` | query: `q`,`type`,`category`,`region`,`year`,`actor`,`tag`,`sort`,`page`,`limit` | `PaginatedMoviesResponse` |
| GET | `movies/trending` | query: `limit` | `PaginatedMoviesResponse` |
| GET | `categories/{slug}` | path + `page`,`limit` | `PaginatedMoviesResponse` |
| **POST** | `watch-links/{downloadLinkId}/ticket` | form: `force_refresh` (int) | `WatchTicketResponse` |
| GET | `user/favorites`, `user/history`, `user/summary`, `checkin`, ... | | (account features) |

Auth-required (401 without token): `watch-links/*/ticket`, `user/*`, `checkin`, `profile`.
`movies/search` returned 200 **without** a token in testing (public), but ticket is gated.

## Response shapes (snake_case wire names)

### AuthResponse (login)
```
{ access_token, token_type: "Bearer", user: UserDto, ... }
```
Token format: `<id>|<plain>` (Sanctum). Stored by app in SharedPreferences key `sanctum_bearer_token`.

### PaginatedMoviesResponse
```
{ status: true, data: [MovieListItemDto], pagination: { current_page, per_page, total_items, total_pages, has_next } }
```

### MovieListItemDto (search/list item)
```
{ id (string), slug, name, origin_name, type ("single"|"series"), year, quality, language,
  badge_quality, badge_language, poster_url, thumb_url, imdb, download_link_id, episode_id,
  episode_current, episode_total, status, view_total, ... }
```
Note: `type` uses `"single"` for movies and `"series"` for TV — **not** "movie"/"tv".

### MovieDetailEnvelope (`GET movies/{slug}`)
```
{ status, data: MovieDetailDto, episodes: [ServerEpisodesDto], watch_data: WatchDataDto,
  related_movies, history, is_favorite, tv_vip_locked, playback_preferences }
```

### MovieDetailDto (`data`)
```
{ id, slug, name, origin_name, type, year, quality, language, poster_url, thumb_url,
  imdb, tmdb_rating, display_rating, content, categories, regions, cast, directors,
  download_links: [DownloadLinkDto], trailer_url, episode_current, episode_total, ... }
```

### DownloadLinkDto
```
{ id, name, quality ("HD · 1080P"), raw_quality ("1080P"), language ("vi"), language_label ("Thuyết minh"),
  link ("https://xem20.net/download-links/<id>/access"), file_size, is_cam, can_watch_online,
  episode_id, source_provider ("downfshare"), video_codec }
```

### WatchDataDto (`watch_data`) — the modern watch structure
```
{ is_series, active_season, active_unit, active_file, resume_seconds,
  history_download_link_id, history_episode_id,
  seasons: [WatchSeasonDto], units: [WatchUnitDto] }
```

### WatchSeasonDto
```
{ season (int), label ("Mùa 1"), units: [WatchUnitDto] }
```

### WatchUnitDto (one episode, or the "full" movie)
```
{ key ("ep-<episode_id>" or "full"), number (episode #), display_number, season, slug ("season-1-tap-1"),
  episode_id, short_label ("Tập 1"), full_label, episode_title, file_count, has_4k, has_vi_audio,
  files: [WatchFileVariantDto] }
```

### WatchFileVariantDto (a playable file inside a unit)
```
{ id  <-- this is the downloadLinkId for the ticket endpoint,
  file_name, quality_label ("1080p"), quality_tier ("1080P"), codec_label,
  language_key, language_label ("Thuyết minh"), size_label, size_bytes,
  source_tag, chip_title, chip_meta, is_cam, is_remux, watch_score }
```

### WatchTicketResponse (`POST watch-links/{downloadLinkId}/ticket`)
```
{ ok: true, code, message, data: {
    download_link_id, play_url, media_info_url, remux_url, download_url, ticket_url,
    file_name, file_size, expires_at, ticket_ttl_minutes, resume_ttl_minutes, coin_gate } }
```

## The watch flow (what the app does to play a video)

1. `POST login` (form `login`,`password`) → `access_token`.
2. `GET movies/search?q=...` (or browse `movies`/`categories/{slug}`) → pick a `slug`.
3. `GET movies/{slug}` → `watch_data.units[]` (episodes) → each unit's `files[].id`.
   - For a movie: `units[0].key == "full"`, one file.
   - For a series: one unit per episode (`number` = episode #, `season` = season #).
4. `POST watch-links/{file.id}/ticket` (form `force_refresh=0`, Bearer auth) → `data.play_url`.
5. Play `play_url`.

## Verified live (2026-12-28, account ting1996)

- `play_url` = `https://dl.downfshare.top/x/<40+ hex>/play` — **the exact same downfshare URL**
  the current HTML-scraping provider builds, but obtained via clean JSON instead of CSRF+HTML.
- `play_url` plays **without any Authorization header** (self-contained signed URL):
  `GET play_url` → `200 video/x-matroska`, `accept-ranges: bytes`, ~555 MB, seekable.
- **It is a progressive MKV/MP4 file, NOT HLS/m3u8.** (`video/x-matroska`.)
- `ticket_ttl_minutes: 15` → the play_url is only valid ~15 minutes. **Do not cache it long.**
  (`resume_ttl_minutes: 720` is for resume/progress, not the play URL.)
- `coin_gate`: `{ enabled, cost_coins, already_paid, paid_until, user_coins, insufficient_coins }`.
  Tested titles had `enabled:false` (free). Some content may be pay-per-view (coins).
- Ticket endpoint returns **401 `Unauthenticated`** without a Bearer token.
- `movies/search` works without a token (public).
- Series `Nhà Ở Ma Cao`: `watch_data.is_series=true`, 1 season, 11 units (`Tập 1`..`Tập 11`),
  each unit `files[0].id` → ticket → play_url works.

## Implications for the addon/plugin

- The stream is a **direct progressive video file** (MKV/MP4), not HLS. Stream `type` should not be
  `"hls"`. The reverted nuvio-plugin commit used `type: "mp4"`; the server provider set
  `behaviorHints.notWebReady: true`.
- Because play_url needs no auth at playback time, whoever obtains the ticket (server or plugin)
  can hand the URL to the player directly.
- Ticket must be fetched **fresh per playback** (15-min TTL) — do not reuse cached stream URLs.
- Auth (login) is only needed to mint tickets; the player itself needs no token.