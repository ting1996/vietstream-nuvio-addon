/**
 * VietStream — Nuvio scraper provider (QuickJS)
 * Nguồn: KKphim (phimapi.com), OPhim, NguonC (phim.nguonc.com), Phim4K (vsmov.com), VnStream (cobephim.biz)
 * Đầu vào: TMDB ID + mediaType ("movie"/"tv") + season/episode.
 * Đầu ra: danh sách stream m3u8, ghi nhãn nguồn + audio (Vietsub / Lồng Tiếng / Thuyết Minh / Song Ngữ).
 *
 * Ràng buộc môi trường QuickJS: không Buffer (dùng atob), không setTimeout,
 * tổng thời gian 60s -> mọi nguồn chạy song song bằng Promise.allSettled.
 */

async function getStreams(tmdbId, mediaType, season, episode) {
  var streams = [];
  try {
    var type = mediaType === 'tv' || mediaType === 'series' || mediaType === 'show' ? 'tv' : 'movie';
    var info = await tmdbInfo(tmdbId, type);
    if (!info || (!info.titles || !info.titles.length)) {
      console.warn('VietStream: TMDB tra ve rong cho ' + tmdbId + ' (key=' + (globalThis.TMDB_API_KEY ? 'co' : 'THIEU') + ')');
      return streams;
    }
    console.log('VietStream: ' + type + ' ' + tmdbId + ' S' + (season || '-') + 'E' + (episode || '-') +
      ' | titles: ' + info.titles.join(' | ') + ' | year: ' + info.year);

    var seasonNum = parseInt(season, 10) || 1;
    var episodeNum = parseInt(episode, 10) || 1;

    var disabled = {};
    try {
      var st = globalThis.SCRAPER_SETTINGS || {};
      (st.disable || []).forEach(function (d) { disabled[String(d).toLowerCase()] = true; });
    } catch (e) { /* ignore */ }

    var providers = [];
    if (!disabled.kkphim) providers.push({ name: 'kkphim', fn: kkphimStreams });
    if (!disabled.ophim) providers.push({ name: 'ophim', fn: ophimStreams });
    if (!disabled.nguonc) providers.push({ name: 'nguonc', fn: nguoncStreams });
    if (!disabled.vnstream) providers.push({ name: 'vnstream', fn: vnstreamStreams });
    if (!disabled.phim4k) providers.push({ name: 'phim4k', fn: phim4kStreams });
    if (!disabled.xem20) providers.push({ name: 'xem20', fn: xem20Streams });

    var results = await Promise.allSettled(
      providers.map(function (p) {
        return p.fn(info, type, seasonNum, episodeNum).then(
          function (s) { console.log('VietStream [' + p.name + ']: ' + s.length + ' stream'); return s; },
          function (e) { console.warn('VietStream [' + p.name + '] loi: ' + (e && e.message)); return []; }
        );
      })
    );
    results.forEach(function (r) {
      if (r.status === 'fulfilled' && Array.isArray(r.value)) streams = streams.concat(r.value);
    });

    // khử trùng lặp theo url
    var seen = {};
    streams = streams.filter(function (s) {
      if (!s || !s.url || seen[s.url]) return false;
      seen[s.url] = true;
      return true;
    });
    console.log('VietStream: tong cong ' + streams.length + ' stream');
  } catch (e) {
    console.error('VietStream getStreams error: ' + (e && e.message));
  }
  return streams;
}

/* ---------------- TMDB: tmdbId -> tên phim + năm ---------------- */

async function tmdbInfo(tmdbId, type) {
  var key = globalThis.TMDB_API_KEY;
  if (!key) {
    console.warn('VietStream: TMDB_API_KEY không có sẵn');
    return null;
  }
  var data = await fetchJson(
    'https://api.themoviedb.org/3/' + type + '/' + tmdbId + '?api_key=' + key + '&language=vi-VN'
  );
  if (!data) return null;

  var viTitle = data.title || data.name || '';
  var original = data.original_title || data.original_name || '';
  var dateStr = data.release_date || data.first_air_date || '';
  var year = parseInt(String(dateStr).slice(0, 4), 10) || null;

  var titles = [];
  [viTitle, original].forEach(function (t) {
    var n = normTitle(t);
    if (t && n && titles.indexOf(t) < 0) titles.push(t);
  });
  return { titles: titles, year: year, mediaType: type, tmdbId: String(tmdbId) };
}

/* ---------------- Helper chung ---------------- */

var UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

async function fetchJson(url, headers) {
  try {
    var res = await fetch(url, { method: 'GET', headers: headers || { 'User-Agent': UA } });
    if (!res.ok) return null;
    return await res.json();
  } catch (e) {
    return null;
  }
}

async function fetchText(url, headers) {
  try {
    var res = await fetch(url, { method: 'GET', headers: headers || { 'User-Agent': UA } });
    if (!res.ok) return null;
    return await res.text();
  } catch (e) {
    return null;
  }
}

function normTitle(str) {
  if (!str) return '';
  return String(str)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function parseEpNum(v) {
  var m = String(v == null ? '' : v).match(/\d+/);
  return m ? parseInt(m[0], 10) : null;
}

function detectAudio(text, fallback) {
  var s = String(text || '').toLowerCase();
  if (!s) return fallback || 'Vietsub';
  if (/song\s*ng[ữu]/.test(s)) return 'Song Ngữ';
  if (/thuy[ếe]t\s*minh|\btm\b/.test(s)) return 'Thuyết Minh';
  if (/l[ồo]ng\s*ti[ếe]ng/.test(s)) return 'Lồng Tiếng';
  if (/vietsub|ph[ụu]\s*[dđ][êe]|\bvs\b/.test(s)) return 'Vietsub';
  return fallback || 'Vietsub';
}

function qualityFromText(text, fallback) {
  var s = String(text || '');
  if (/2160|4k/i.test(s)) return '4K';
  var m = s.match(/(\d{3,4})p/i);
  if (m) return m[1] + 'p';
  return fallback || 'HD';
}

function extractUrlParam(embedUrl) {
  if (!embedUrl) return null;
  try {
    var u = new URL(embedUrl);
    var keys = ['url', 'v', 'id'];
    for (var i = 0; i < keys.length; i++) {
      var v = u.searchParams.get(keys[i]);
      if (v && /^https?:/i.test(v)) return v;
    }
  } catch (e) { /* ignore */ }
  return null;
}

// Chấm điểm ứng viên: khớp tuyệt đối 100/90, một phần 10, năm ±1 +20 (lệch xa -50),
// "Phần N/Season N" đúng mùa +25, sai mùa -40.
function seasonMarker(item) {
  var hay = String((item.name || '') + ' ' + (item.originalName || '')).toLowerCase();
  var m = hay.match(/(?:phần|season|part)\s*(\d+)/);
  if (m) return parseInt(m[1], 10);
  m = hay.match(/\bs\s*(\d{1,2})\b/);
  if (m) return parseInt(m[1], 10);
  return null;
}

function scoreItem(item, titles, year, season, isSeries) {
  var best = -Infinity;
  for (var ti = 0; ti < titles.length; ti++) {
    var q = normTitle(titles[ti]);
    if (!q) continue;
    var score = 0;
    var key = normTitle(item.originalName || item.name);
    var nameKey = normTitle(item.name);
    if (key && key === q) score += 100;
    else if (nameKey && nameKey === q) score += 90;
    else if (key && Math.min(q.length, key.length) > 6 && (q.indexOf(key) >= 0 || key.indexOf(q) >= 0)) score += 10;
    else continue;

    var yr = parseInt(year, 10);
    var itY = parseInt(item.year, 10);
    if (itY && yr) score += Math.abs(itY - yr) <= 1 ? 20 : -50;

    var sn = seasonMarker(item);
    if (sn != null) score += isSeries && sn === (parseInt(season, 10) || 1) ? 25 : -40;

    if (score > best) best = score;
  }
  return best;
}

function rankCandidates(items, titles, year, season, isSeries) {
  var cands = [];
  (items || []).forEach(function (it) {
    if (!it || !it.slug) return;
    var score = scoreItem(it, titles, year, season, isSeries);
    if (score >= 10) cands.push({ it: it, score: score });
  });
  cands.sort(function (a, b) { return b.score - a.score; });
  return cands.slice(0, 2).map(function (c) { return c.it; });
}

function pickEpisode(items, epNum, isMovie) {
  if (!items || !items.length) return null;
  if (isMovie) {
    for (var i = 0; i < items.length; i++) {
      if (/full/i.test(String(items[i].name || '') + ' ' + String(items[i].slug || ''))) return items[i];
    }
    return items[0];
  }
  var target = parseInt(epNum, 10) || 1;
  var pool = items.filter(function (e) {
    return parseEpNum(e.name) === target || parseEpNum(e.slug) === target;
  });
  if (!pool.length && target >= 1 && target <= items.length) pool = [items[target - 1]];
  return pool[0] || null;
}

function makeStream(provName, referer, movieName, epLabel, audio, quality, url) {
  return {
    name: 'VietStream · ' + provName,
    title: [epLabel, audio, quality].filter(Boolean).join(' • ') + (movieName ? ' • ' + movieName : ''),
    url: url,
    quality: quality || 'HD',
    type: 'hls',
    language: 'vi',
    provider: provName,
    headers: { 'User-Agent': UA, Referer: referer }
  };
}

function buildStreams(provName, referer, detail, epNum, isMovie) {
  var out = [];
  var servers = (detail && detail.servers) || [];
  for (var i = 0; i < servers.length; i++) {
    var server = servers[i];
    var ep = pickEpisode(server.items, epNum, isMovie);
    if (!ep) continue;
    var src = ep.m3u8 || extractUrlParam(ep.embed) || null;
    if (!src) continue;
    out.push(
      makeStream(
        provName,
        referer,
        detail.name,
        isMovie ? ep.name || 'Full' : 'Tập ' + epNum,
        detectAudio(server.serverName, detectAudio(detail.lang, 'Vietsub')),
        qualityFromText(ep.filename || ep.name, detail.quality),
        src
      )
    );
  }
  return out;
}

/* ---------------- Nguồn 1: KKphim (phimapi.com) ---------------- */

async function kkphimStreams(info, type, season, episode) {
  var api = 'https://phimapi.com';
  var referer = 'https://phimapi.com/';
  var headers = { 'User-Agent': UA, Referer: referer };
  var isSeries = type === 'tv';

  var searchResults = await Promise.all(
    info.titles.map(function (t) {
      return fetchJson(api + '/v1/api/tim-kiem?keyword=' + encodeURIComponent(t) + '&page=1&limit=20', headers);
    })
  );
  var items = [];
  searchResults.forEach(function (d) {
    var arr = (d && d.data && d.data.items) || [];
    arr.forEach(function (i) {
      if (i && i.slug) items.push({
        slug: i.slug,
        name: i.name,
        originalName: i.origin_name,
        year: i.year
      });
    });
  });

  var cands = rankCandidates(items, info.titles, info.year, season, isSeries);
  for (var c = 0; c < cands.length; c++) {
    var d = await fetchJson(api + '/phim/' + encodeURIComponent(cands[c].slug), headers);
    if (!d || !d.status || !d.movie) continue;
    var m = d.movie;
    var detail = {
      name: m.name,
      lang: m.lang,
      quality: m.quality,
      type: ['series', 'hoathinh', 'tvshows'].indexOf(m.type) >= 0 ? 'series' : 'movie',
      servers: (d.episodes || []).map(function (s) {
        return {
          serverName: s.server_name || 'Vietsub',
          items: (s.server_data || []).map(function (e) {
            return { name: e.name, slug: e.slug, filename: e.filename, m3u8: e.link_m3u8 || null, embed: e.link_embed || null };
          })
        };
      })
    };
    var isMovie = detail.type !== 'series';
    var streams = buildStreams('KKphim', referer, detail, isMovie ? null : episode, isMovie);
    if (streams.length) return streams;
  }
  return [];
}

/* ---------------- Nguồn 2: OPhim (ophim.live, format /v1/api) ---------------- */

async function ophimStreams(info, type, season, episode) {
  var api = 'https://www.ophim.live';
  var referer = 'https://www.ophim.live/';
  var headers = { 'User-Agent': UA, Referer: referer };
  var isSeries = type === 'tv';

  var searchResults = await Promise.all(
    info.titles.map(function (t) {
      return fetchJson(api + '/v1/api/tim-kiem?keyword=' + encodeURIComponent(t) + '&page=1&limit=20', headers);
    })
  );
  var items = [];
  searchResults.forEach(function (d) {
    var arr = (d && d.data && d.data.items) || (d && d.items) || [];
    arr.forEach(function (i) {
      if (i && i.slug) items.push({ slug: i.slug, name: i.name, originalName: i.origin_name, year: i.year });
    });
  });

  var cands = rankCandidates(items, info.titles, info.year, season, isSeries);
  for (var c = 0; c < cands.length; c++) {
    var d = await fetchJson(api + '/v1/api/phim/' + encodeURIComponent(cands[c].slug), headers);
    var body = d && d.data;
    if (!body) continue;
    var m = body.item || body.movie || {};
    var eps = body.episodes || m.episodes || [];
    var detail = {
      name: m.name,
      lang: m.lang,
      quality: m.quality,
      type: ['series', 'hoathinh', 'tvshows'].indexOf(m.type) >= 0 ? 'series' : 'movie',
      servers: eps.map(function (s) {
        return {
          serverName: s.server_name || 'Vietsub',
          items: (s.items || s.server_data || []).map(function (e) {
            return { name: e.name, slug: e.slug, m3u8: e.link_m3u8 || e.m3u8 || null, embed: e.link_embed || e.embed || null };
          })
        };
      })
    };
    var isMovie = detail.type !== 'series';
    var streams = buildStreams('OPhim', referer, detail, isMovie ? null : episode, isMovie);
    if (streams.length) return streams;
  }
  return [];
}

/* ---------------- Nguồn 3: NguonC (phim.nguonc.com) ---------------- */

function b64Decode(b64) {
  try { return atob(b64); } catch (e) { return null; }
}

function unpackDeanEdwards(packed) {
  var m = packed.match(/eval\(function\(p,a,c,k,e,d\)[\s\S]*?\}\('([\s\S]*?)',(\d+),(\d+),'([\s\S]*?)'\.split\('\|'\)/);
  if (!m) return packed;
  var p = m[1], a = parseInt(m[2], 10), c = parseInt(m[3], 10);
  var keys = m[4].split('|');
  function e(cVal) {
    return (cVal < a ? '' : e(Math.floor(cVal / a))) + ((cVal = cVal % a) > 35 ? String.fromCharCode(cVal + 29) : cVal.toString(36));
  }
  while (c--) {
    if (keys[c]) p = p.replace(new RegExp('\\b' + e(c) + '\\b', 'g'), keys[c]);
  }
  return p;
}

// Giải mã link embed StreamC -> m3u8 (data-obf / Dean Edwards / regex)
async function extractStreamC(embedUrl, referer) {
  try {
    var origin = new URL(embedUrl).origin;
    var html = await fetchText(embedUrl, { 'User-Agent': UA, Referer: referer, Origin: 'https://phim.nguonc.com' });
    if (!html) return null;

    var obf = html.match(/data-obf=["']([^"']+)["']/i);
    if (obf) {
      var decoded = b64Decode(obf[1]);
      if (decoded) {
        try {
          var obj = JSON.parse(decoded);
          if (obj && obj.sUb) return origin + '/' + obj.sUb;
        } catch (e) { /* ignore */ }
      }
    }
    if (html.indexOf('eval(function(p,a,c,k,e,d)') >= 0) {
      var unpacked = unpackDeanEdwards(html);
      var sub = unpacked.match(/["'](eyJoIjoi[^"']+)["']/);
      if (sub) return origin + '/' + sub[1];
      var direct = unpacked.match(/(https?:\/\/[^"'\s)]+\.m3u8[^"'\s)]*)/i);
      if (direct) return direct[1];
    }
    var plain = html.match(/(https?:\/\/[^"'\s)]+\.m3u8[^"'\s)]*)/i);
    if (plain) return plain[1];
  } catch (e) { /* ignore */ }
  return null;
}

async function nguoncStreams(info, type, season, episode) {
  var api = 'https://phim.nguonc.com/api';
  var referer = 'https://phim.nguonc.com/';
  var headers = { 'User-Agent': UA, Referer: referer };
  var isSeries = type === 'tv';

  var searchResults = await Promise.all(
    info.titles.map(function (t) {
      return fetchJson(api + '/films/search?keyword=' + encodeURIComponent(t) + '&page=1', headers);
    })
  );
  var items = [];
  searchResults.forEach(function (d) {
    var arr = (d && d.items) || [];
    arr.forEach(function (i) {
      if (i && i.slug) items.push({ slug: i.slug, name: i.name, originalName: i.original_name, year: i.year });
    });
  });

  var cands = rankCandidates(items, info.titles, info.year, season, isSeries);
  for (var c = 0; c < cands.length; c++) {
    var d = await fetchJson(api + '/film/' + encodeURIComponent(cands[c].slug), headers);
    var m = d && (d.movie || d);
    if (!m || (!m.name && !m.slug)) continue;
    var isMovie = !(parseInt(m.total_episodes, 10) > 1 || (m.current_episode && !/full/i.test(String(m.current_episode))));
    var epNum = isMovie ? null : episode;
    var streams = [];
    var servers = m.episodes || [];
    for (var i = 0; i < servers.length; i++) {
      var server = servers[i];
      var ep = pickEpisode(server.items || [], epNum, isMovie);
      if (!ep) continue;
      var audio = detectAudio(server.server_name, detectAudio(m.language, 'Vietsub'));
      var url = ep.m3u8 || null;
      if (!url && ep.embed) url = await extractStreamC(ep.embed, referer);
      if (!url) continue;
      streams.push(
        makeStream(
          'NguonC', referer, m.name,
          isMovie ? ep.name || 'Full' : 'Tập ' + (epNum || 1),
          audio, m.quality || 'HD', url
        )
      );
    }
    if (streams.length) return streams;
  }
  return [];
}

/* ---------------- Nguồn 4: VnStream (cobephim.biz) ---------------- */

function unescapeSsr(body) {
  var b = String(body || '');
  while (b.indexOf('\\"') >= 0) {
    b = b.replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  return b;
}

function serverScore(name) {
  var s = String(name || '');
  if (/vietsub/i.test(s)) return 0;
  if (/phụ đề|phu de/i.test(s)) return 1;
  if (/thuyết minh|thuyet minh/i.test(s)) return 2;
  if (/song ngữ|song ngu/i.test(s)) return 3;
  return 4;
}

async function vnstreamStreams(info, type, season, episode) {
  var api = 'https://egluy2hhb21vaw5ndw9pbmhl.darkbytes.xyz/api/v1';
  var site = 'https://cobephim.biz';
  var referer = 'https://cobephim.biz/';
  var headers = { 'User-Agent': UA, Referer: referer };
  var isMovie = type !== 'tv';

  var searchResults = await Promise.all(
    info.titles.map(function (t) {
      return fetchJson(api + '/movies/search?q=' + encodeURIComponent(t), headers);
    })
  );
  var items = [];
  searchResults.forEach(function (d) {
    var arr = (d && d.result) || [];
    arr.forEach(function (i) {
      if (i && i.slug) items.push({ slug: i.slug, name: i.name, originalName: i.origin_name, year: i.publish_year || i.year, id: i.id });
    });
  });
  var cands = rankCandidates(items, info.titles, info.year, season, !isMovie);
  if (!cands.length) return [];
  var movie = cands[0];
  if (!movie.id) return [];

  var eps = await fetchJson(api + '/episodes/by-idMovie/' + movie.id, headers);
  if (!Array.isArray(eps) || !eps.length) return [];

  var pool = eps;
  if (!isMovie) {
    var s = parseInt(season, 10) || 1;
    var target = parseInt(episode, 10) || 1;
    var bySeason = eps.filter(function (e) { return (parseInt(e.season_number, 10) || 1) === s; });
    pool = bySeason.length ? bySeason : eps;
    var byNum = pool.filter(function (e) {
      return parseEpNum(e.name) === target || parseEpNum(e.slug) === target;
    });
    pool = byNum.length ? byNum : pool;
  } else {
    var full = eps.filter(function (e) { return /full|tap-full/i.test(String(e.name) + ' ' + String(e.slug)); });
    pool = full.length ? full : eps;
  }
  if (!pool.length) return [];

  var sorted = pool.slice().sort(function (a, b) { return serverScore(a.server) - serverScore(b.server); });
  var streams = [];
  var usedServers = {};
  for (var i = 0; i < sorted.length && streams.length < 3; i++) {
    var ep = sorted[i];
    if (usedServers[ep.server]) continue;
    usedServers[ep.server] = true;
    var url = await vnstreamWatch(site, referer, headers, movie.slug, ep.id);
    if (!url) continue;
    streams.push(
      makeStream(
        'VnStream', referer, movie.name,
        isMovie ? 'Full' : 'Tập ' + (parseEpNum(ep.name) || episode),
        detectAudio(ep.server, 'Vietsub'), 'HD', url
      )
    );
  }
  return streams;
}

async function vnstreamWatch(site, referer, headers, slug, epId) {
  var html = await fetchText(site + '/xem-phim/' + encodeURIComponent(slug) + '.' + epId, headers);
  if (!html) return null;

  var m = html.match(/"link"\s*:\s*\\?"(https?:\/\/[^"\\]+?\.m3u8[^"\\]*)\\?"/);
  if (m) return m[1];
  m = html.match(/"link"\s*:\s*"(https?:\/\/[^"]+?\.m3u8[^"]*)"/);
  if (m) return m[1];

  html = unescapeSsr(html);
  m = html.match(/"type":"([^"]+)","link":"([^"]+)"/);
  if (!m) return null;
  if (/m3u8/i.test(m[1])) return m[2];
  if (/embed/i.test(m[1])) {
    var embedHtml = await fetchText(m[2], headers);
    var resolved = extractVsmovMasterUrl(embedHtml);
    if (resolved) return resolved;
  }
  return null;
}

/* ---------------- Nguồn 5: Phim4K (vsmov.com/api) ---------------- */

async function phim4kStreams(info, type, season, episode) {
  var api = 'https://vsmov.com/api';
  var referer = 'https://vsmov.com/';
  var headers = { 'User-Agent': UA, Referer: referer };
  var isSeries = type === 'tv';

  var searchResults = await Promise.all(
    info.titles.map(function (t) {
      return fetchJson(api + '/tim-kiem?keyword=' + encodeURIComponent(t) + '&page=1', headers);
    })
  );
  var items = [];
  searchResults.forEach(function (d) {
    var arr = (d && d.items) || (d && d.data && d.data.items) || [];
    arr.forEach(function (i) {
      if (i && i.slug) items.push({ slug: i.slug, name: i.name, originalName: i.origin_name, year: i.year });
    });
  });

  var cands = rankCandidates(items, info.titles, info.year, season, isSeries);
  for (var c = 0; c < cands.length; c++) {
    var d = await fetchJson(api + '/phim/' + encodeURIComponent(cands[c].slug), headers);
    if (!d) continue;
    var m = d.movie || (d.data && d.data.movie);
    if (!m) continue;
    var eps = d.episodes || (d.data && d.data.episodes) || [];
    var detail = {
      name: m.name,
      lang: m.lang,
      quality: m.quality,
      type: ['series', 'hoathinh', 'tvshows'].indexOf(m.type) >= 0 ? 'series' : 'movie',
      servers: eps.map(function (s) {
        return {
          serverName: s.server_name || 'Vietsub',
          items: (s.server_data || s.items || []).map(function (e) {
            return { name: e.name, slug: e.slug, filename: e.filename, m3u8: e.link_m3u8 || e.m3u8 || null, embed: e.link_embed || e.embed || null };
          })
        };
      })
    };
    var isMovie = detail.type !== 'series';

    // embed streamvsmov cần giải mã baseUrl + videoHash -> master.m3u8
    var streams = [];
    var servers = detail.servers;
    var epNum = isMovie ? null : episode;
    for (var i = 0; i < servers.length; i++) {
      var server = servers[i];
      var ep = pickEpisode(server.items, epNum, isMovie);
      if (!ep) continue;
      var url = ep.m3u8 || null;
      if (!url && ep.embed) {
        var inner = extractUrlParam(ep.embed);
        if (inner) url = inner;
        else url = await resolveVsmovEmbed(ep.embed, referer);
      }
      if (!url) continue;
      streams.push(
        makeStream(
          'Phim4K', referer, detail.name,
          isMovie ? ep.name || 'Full' : 'Tập ' + (epNum || 1),
          detectAudio(server.serverName, detectAudio(detail.lang, 'Vietsub')),
          qualityFromText(ep.filename || ep.name, detail.quality),
          url
        )
      );
    }
    if (streams.length) return streams;
  }
  return [];
}

function extractVsmovMasterUrl(html) {
  if (!html) return null;
  var bm = html.match(/baseUrl\s*=\s*["']([^"']+)["']/);
  var vh = html.match(/videoHash\s*=\s*["']([^"']+)["']/);
  var signedDisabled = /enableSignedUrl\s*:\s*false\b/.test(html);
  if (!signedDisabled) {
    var sm = html.match(/signedMasterUrl\s*:\s*["']([^"']+)["']/);
    if (sm && sm[1]) {
      var raw = sm[1].replace(/\\\//g, '/').trim().replace(/&amp;/g, '&');
      if (/^https?:\/\//i.test(raw)) return raw;
      if (raw.charAt(0) === '/' && bm) return bm[1].replace(/\/+$/, '') + raw;
    }
    var signedM3u8 = html.match(/https?:\/\/[^"'\s<>\\]+\.m3u8\?[^"'\s<>\\]+/i);
    if (signedM3u8) return signedM3u8[0].replace(/&amp;/g, '&');
  }
  if (bm && vh) return bm[1].replace(/\/+$/, '') + '/stream/' + vh[1] + '/master.m3u8';
  var m = html.match(/https?:\/\/[^"'\s<>\\]+\.m3u8[^"'\s<>\\]*/i);
  return m ? m[0].replace(/&amp;/g, '&') : null;
}

async function resolveVsmovEmbed(embedUrl, referer) {
  var html = await fetchText(embedUrl, { 'User-Agent': UA, Referer: referer });
  return extractVsmovMasterUrl(html);
}

/* ---------------- Nguồn 6: Xem20 (xem20.net — app JSON API chính thức) ---------------- */
/* Reverse-engineered từ app XEM14-TV (net.xem14.tv). Base: https://xem20.net/api/app/v1/ (Laravel Sanctum).
 * Luồng: POST login -> Bearer token -> GET movies/search -> GET movies/{slug} -> POST watch-links/{id}/ticket -> play_url.
 * play_url là link ký (downfshare) phát trực tiếp, hiệu lực ~15 phút, KHÔNG cần header xác thực khi phát.
 * Ràng buộc QuickJS: không Buffer/setTimeout/URLSearchParams — form body tự nối bằng encodeURIComponent.
 * Chi tiết API: xem XEM20-API-NOTES.md ở gốc repo. */

var XEM20_API = 'https://xem20.net/api/app/v1/';
var XEM20_SITE = 'https://xem20.net';
var XEM20_UA = 'Xem14AndroidTV/2.2.27';
// Tài khoản mặc định — KHÔNG hard-code giá trị thật (tránh lộ credential lên GitHub).
// Cấu hình qua SCRAPER_SETTINGS.xem20User / xem20Pass; nếu để trống, nguồn Xem20 tự tắt.
var XEM20_DEFAULT_USER = '';
var XEM20_DEFAULT_PASS = '';

var xem20TokenCache = { value: null, exp: 0 };

/* ---- Pure-JS SHA-256 + HMAC-SHA256 (QuickJS không có crypto/Buffer/WebCrypto) ----
 * Đối chiếu với Node crypto + server thật xem20.net: xem nuvio-plugin/test/xem20.test.js.
 * Message chữ ký & khóa HMAC đều ASCII nên utf8Bytes inline là an toàn. */
var XEM20_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
];
function xem20Rotr(x, n) { return ((x >>> n) | (x << (32 - n))) >>> 0; }
function xem20Sha256(msg) {
  var H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  var l = msg.length;
  var withOne = l + 1;
  var k = (56 - (withOne % 64) + 64) % 64;
  var total = withOne + k + 8;
  var buf = new Uint8Array(total);
  buf.set(msg);
  buf[l] = 0x80;
  var bitLenHi = Math.floor((l * 8) / 0x100000000);
  var bitLenLo = (l * 8) >>> 0;
  buf[total - 8] = (bitLenHi >>> 24) & 255; buf[total - 7] = (bitLenHi >>> 16) & 255;
  buf[total - 6] = (bitLenHi >>> 8) & 255; buf[total - 5] = bitLenHi & 255;
  buf[total - 4] = (bitLenLo >>> 24) & 255; buf[total - 3] = (bitLenLo >>> 16) & 255;
  buf[total - 2] = (bitLenLo >>> 8) & 255; buf[total - 1] = bitLenLo & 255;
  var w = new Uint32Array(64);
  for (var off = 0; off < total; off += 64) {
    var i;
    for (i = 0; i < 16; i++) {
      var j = off + i * 4;
      w[i] = ((buf[j] << 24) | (buf[j + 1] << 16) | (buf[j + 2] << 8) | buf[j + 3]) >>> 0;
    }
    for (i = 16; i < 64; i++) {
      var x15 = w[i - 15], x2 = w[i - 2];
      var s0 = (xem20Rotr(x15, 7) ^ xem20Rotr(x15, 18) ^ (x15 >>> 3)) >>> 0;
      var s1 = (xem20Rotr(x2, 17) ^ xem20Rotr(x2, 19) ^ (x2 >>> 10)) >>> 0;
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    var a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
    for (i = 0; i < 64; i++) {
      var S1 = (xem20Rotr(e, 6) ^ xem20Rotr(e, 11) ^ xem20Rotr(e, 25)) >>> 0;
      var ch = ((e & f) ^ (~e & g)) >>> 0;
      var t1 = (h + S1 + ch + XEM20_K[i] + w[i]) >>> 0;
      var S0 = (xem20Rotr(a, 2) ^ xem20Rotr(a, 13) ^ xem20Rotr(a, 22)) >>> 0;
      var maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
      var t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0; H[2] = (H[2] + c) >>> 0; H[3] = (H[3] + d) >>> 0;
    H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0; H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + h) >>> 0;
  }
  var out = new Uint8Array(32);
  for (var o = 0; o < 8; o++) {
    out[o * 4] = (H[o] >>> 24) & 255; out[o * 4 + 1] = (H[o] >>> 16) & 255;
    out[o * 4 + 2] = (H[o] >>> 8) & 255; out[o * 4 + 3] = H[o] & 255;
  }
  return out;
}
function xem20ConcatBytes(arrs) {
  var total = 0, i;
  for (i = 0; i < arrs.length; i++) total += arrs[i].length;
  var out = new Uint8Array(total), pos = 0;
  for (i = 0; i < arrs.length; i++) { out.set(arrs[i], pos); pos += arrs[i].length; }
  return out;
}
function xem20HmacSha256(key, msg) {
  var block = 64;
  var kb = key.length > block ? xem20Sha256(key) : key;
  if (kb.length < block) { var p = new Uint8Array(block); p.set(kb); kb = p; }
  var oKey = new Uint8Array(block), iKey = new Uint8Array(block);
  for (var i = 0; i < block; i++) { oKey[i] = kb[i] ^ 0x5c; iKey[i] = kb[i] ^ 0x36; }
  var inner = xem20Sha256(xem20ConcatBytes([iKey, msg]));
  return xem20Sha256(xem20ConcatBytes([oKey, inner]));
}
var XEM20_HEX = '0123456789abcdef';
function xem20BytesToHex(bytes) {
  var s = '';
  for (var i = 0; i < bytes.length; i++) s += XEM20_HEX[(bytes[i] >>> 4) & 15] + XEM20_HEX[bytes[i] & 15];
  return s;
}
function xem20Utf8Bytes(str) {
  var s = String(str == null ? '' : str);
  var bytes = [];
  for (var i = 0; i < s.length; i++) {
    var c = s.charCodeAt(i);
    if (c < 0x80) bytes.push(c);
    else if (c < 0x800) bytes.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      var c2 = s.charCodeAt(i + 1);
      if (c2 >= 0xdc00 && c2 <= 0xdfff) {
        var cp = 0x10000 + ((c - 0xd800) << 10) + (c2 - 0xdc00);
        bytes.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
        i++;
      } else bytes.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
    } else bytes.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
  }
  return new Uint8Array(bytes);
}

/* ---- Chữ ký request X-Xem14-* (bắt buộc từ app 2.2.27; thiếu/sai -> 403 app_update_required) ----
 * sig = HMAC-SHA256(key, "v1\n{METHOD}\n{path}\n{ts}\n{nonce}\n{UA}") hex.
 * key = 32 byte từ 4 mảng XOR -> chuỗi hex 64 ký tự (UTF-8) làm khóa. Chi tiết: XEM20-API-NOTES.md. */
var XEM20_SIGN_A = [243, 163, 63, 184, 252, 233, 108, 8, 237, 193, 83, 123, 43, 55, 250, 55];
var XEM20_SIGN_B = [20, 25, 159, 243, 208, 86, 28, 237, 242, 33, 156, 148, 191, 239, 30, 136];
var XEM20_SIGN_C = [193, 41, 35, 192, 242, 30, 191, 97, 178, 53, 140, 27, 16, 155, 238, 183];
var XEM20_SIGN_D = [139, 195, 56, 76, 157, 81, 166, 74, 22, 164, 164, 48, 7, 157, 157, 0];
function xem20DeriveSignKey() {
  var raw = new Uint8Array(32);
  for (var i = 0; i < 16; i++) raw[i] = (XEM20_SIGN_A[i] ^ XEM20_SIGN_B[i]) ^ ((i * 37 + 19) & 255);
  for (var i = 0; i < 16; i++) { var j = i + 16; raw[j] = (XEM20_SIGN_C[i] ^ XEM20_SIGN_D[i]) ^ ((j * 53 + 7) & 255); }
  return xem20BytesToHex(raw);
}
var XEM20_SIGN_KEY = xem20DeriveSignKey();
function xem20NormalizeSignPath(value) {
  var s = String(value == null ? '' : value).trim().replace(/^\/+/, '').replace(/\/+$/, '');
  return s.length ? '/' + s : '/';
}
function xem20RandomNonce() {
  var s = '';
  for (var i = 0; i < 16; i++) s += XEM20_HEX[Math.floor(Math.random() * 16)];
  return s;
}
function xem20SignRequest(path, method, ts, nonce) {
  var message = 'v1\n' + String(method).toUpperCase() + '\n' + path + '\n' + ts + '\n' + nonce + '\n' + XEM20_UA;
  return xem20BytesToHex(xem20HmacSha256(xem20Utf8Bytes(XEM20_SIGN_KEY), xem20Utf8Bytes(message)));
}

/* ---- Đồng bộ giờ với server cho ts (server cho phép lệch ~±300s) ---- */
var xem20Clock = { offsetSec: 0, syncedAt: 0, syncing: null };
function xem20AbsorbClock(res) {
  try {
    var dateHdr = res && res.headers && typeof res.headers.get === 'function' ? res.headers.get('date') : null;
    if (!dateHdr) return;
    var serverSec = Math.floor(new Date(dateHdr).getTime() / 1000);
    var localSec = Math.floor(Date.now() / 1000);
    if (serverSec > 1700000000 && serverSec < 4102444801) xem20Clock.offsetSec = serverSec - localSec;
  } catch (e) { /* bỏ qua */ }
}
async function xem20EnsureClockSync(force) {
  if (!force && xem20Clock.syncedAt && Date.now() - xem20Clock.syncedAt < 10 * 60 * 1000) return xem20Clock.offsetSec;
  if (xem20Clock.syncing) return xem20Clock.syncing;
  xem20Clock.syncing = (async function () {
    try {
      var res = await fetch(XEM20_API + 'config', { method: 'GET', headers: { 'Accept': 'application/json', 'User-Agent': XEM20_UA } });
      xem20AbsorbClock(res);
    } catch (e) { /* giữ offset cũ */ }
    xem20Clock.syncedAt = Date.now();
    xem20Clock.syncing = null;
    return xem20Clock.offsetSec;
  })();
  return xem20Clock.syncing;
}

function xem20Credentials() {
  var user = XEM20_DEFAULT_USER;
  var pass = XEM20_DEFAULT_PASS;
  try {
    var st = globalThis.SCRAPER_SETTINGS || {};
    if (st.xem20User) user = String(st.xem20User);
    if (st.xem20Pass) pass = String(st.xem20Pass);
  } catch (e) { /* ignore */ }
  return { user: String(user).trim(), pass: String(pass).trim() };
}

function xem20HasCredentials(creds) {
  return !!(creds && creds.user && creds.pass);
}

function xem20Form(obj) {
  var parts = [];
  for (var k in obj) {
    if (Object.prototype.hasOwnProperty.call(obj, k)) {
      parts.push(encodeURIComponent(k) + '=' + encodeURIComponent(obj[k]));
    }
  }
  return parts.join('&');
}

// Gắn 4 header chữ ký X-Xem14-* vào 1 request. Gọi SAU khi đã ensureClockSync.
function xem20BuildSignHeaders(relPath, method) {
  var signPath = xem20NormalizeSignPath('/api/app/v1/' + String(relPath == null ? '' : relPath).split('?')[0]);
  var ts = Math.floor(Date.now() / 1000) + xem20Clock.offsetSec;
  var nonce = xem20RandomNonce();
  var sig = xem20SignRequest(signPath, method, ts, nonce);
  return {
    'X-Xem14-V': '1',
    'X-Xem14-Ts': String(ts),
    'X-Xem14-Nonce': nonce,
    'X-Xem14-Sig': sig
  };
}

async function xem20Login(creds) {
  await xem20EnsureClockSync(false);
  var headers = {
    'Accept': 'application/json',
    'Content-Type': 'application/x-www-form-urlencoded',
    'User-Agent': XEM20_UA,
    'Origin': XEM20_SITE,
    'Referer': XEM20_SITE + '/'
  };
  var sign = xem20BuildSignHeaders('login', 'POST');
  for (var sk in sign) headers[sk] = sign[sk];
  var res = await fetch(XEM20_API + 'login', {
    method: 'POST',
    headers: headers,
    body: xem20Form({ login: creds.user, password: creds.pass })
  });
  xem20AbsorbClock(res);
  if (!res.ok) throw new Error('xem20 login HTTP ' + res.status);
  var data = await res.json();
  var token = data && (data.access_token || (data.data && data.data.access_token));
  if (!token) throw new Error('xem20 login: thieu access_token');
  xem20TokenCache.value = token;
  xem20TokenCache.exp = Date.now() + 10 * 60 * 1000; // dung token ~10 phut
  return token;
}

async function xem20GetToken(creds, force) {
  if (!force && xem20TokenCache.value && xem20TokenCache.exp > Date.now()) return xem20TokenCache.value;
  return xem20Login(creds);
}

// Goi API xem20; tu dong dan Bearer token + chu ky X-Xem14-*, retry 1 lan sau khi
// re-login neu 401, retry 1 lan sau khi dong bo gio lai neu 403 signature_expired.
async function xem20Api(path, creds, opts) {
  opts = opts || {};
  await xem20EnsureClockSync(false);
  function buildInit(token) {
    var method = opts.method || 'GET';
    var headers = {
      'Accept': 'application/json',
      'User-Agent': XEM20_UA,
      'Referer': XEM20_SITE + '/'
    };
    if (token) headers['Authorization'] = 'Bearer ' + token;
    var sign = xem20BuildSignHeaders(path, method);
    for (var sk in sign) headers[sk] = sign[sk];
    var init = { method: method, headers: headers };
    if (opts.body) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      init.body = opts.body;
    }
    return init;
  }
  var token = opts.auth ? await xem20GetToken(creds, false) : null;
  var res = await fetch(XEM20_API + path, buildInit(token));
  xem20AbsorbClock(res);
  if (res.status === 401 && opts.auth) {
    token = await xem20GetToken(creds, true);
    res = await fetch(XEM20_API + path, buildInit(token));
    xem20AbsorbClock(res);
  }
  if (res.status === 403) {
    var bodyText = '';
    try { bodyText = await res.text(); } catch (e) { bodyText = ''; }
    if (/signature_expired/i.test(bodyText)) {
      await xem20EnsureClockSync(true);
      res = await fetch(XEM20_API + path, buildInit(token));
      xem20AbsorbClock(res);
    } else {
      return { ok: false, status: res.status, json: null };
    }
  }
  if (!res.ok) return { ok: false, status: res.status, json: null };
  var json = null;
  try { json = await res.json(); } catch (e) { json = null; }
  return { ok: true, status: res.status, json: json };
}

function xem20CleanQuery(raw) {
  return String(raw || '')
    .replace(/\((19|20)\d{2}\)/g, '')
    .replace(/\b(19|20)\d{2}\b/g, '')
    .replace(/\b(season|ss|phần|tập)\s*\d+/gi, '')
    .replace(/[:\-–—_/,.?!#@+*]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

async function xem20Search(creds, query) {
  var r = await xem20Api('movies/search?q=' + encodeURIComponent(query) + '&page=1&limit=20', creds, { auth: true });
  if (!r.ok || !r.json) return [];
  var items = r.json.data || [];
  var out = [];
  for (var i = 0; i < items.length; i++) {
    var m = items[i];
    if (!m || !m.slug) continue;
    out.push({
      slug: m.slug,
      name: m.name || '',
      originalName: m.origin_name || m.name || '',
      year: m.year || null
    });
  }
  return out;
}

async function xem20Detail(creds, slug) {
  var r = await xem20Api('movies/' + encodeURIComponent(slug), creds, { auth: true });
  if (!r.ok || !r.json) return null;
  return r.json;
}

// Chon file playable cho season/episode dang yeu cau (hoac toan bo phim cho movie).
function xem20PickFiles(detail, isSeries, season, episode) {
  var wd = detail && detail.watch_data;
  var units = (wd && wd.units) || [];
  if (!units.length) return [];
  if (!isSeries) {
    for (var i = 0; i < units.length; i++) {
      if (units[i].key === 'full') return units[i].files || [];
    }
    return units[0].files || [];
  }
  var targetSeason = parseInt(season, 10) || 1;
  var targetEp = parseInt(episode, 10) || 1;
  var matched = units.filter(function (u) { return u.season === targetSeason && u.number === targetEp; });
  if (!matched.length) matched = units.filter(function (u) { return u.number === targetEp; });
  if (!matched.length) return [];
  var files = [];
  matched.forEach(function (u) {
    (u.files || []).forEach(function (f) { files.push(f); });
  });
  return files;
}

// Du phong: data.download_links (phim khong co watch_data.units).
function xem20DownloadLinks(detail) {
  var data = detail && detail.data;
  var links = (data && data.download_links) || [];
  return links.filter(function (dl) { return dl && dl.id && dl.can_watch_online !== false; });
}

async function xem20Ticket(creds, downloadLinkId) {
  var r = await xem20Api('watch-links/' + downloadLinkId + '/ticket', creds, {
    method: 'POST',
    body: xem20Form({ force_refresh: 0 }),
    auth: true
  });
  if (!r.ok || !r.json || !r.json.ok) return null;
  var d = r.json.data || {};
  var gate = d.coin_gate;
  // Pay-per-view ma tai khoan chua thanh toan + khong du coin -> bo qua.
  if (gate && gate.enabled && !gate.already_paid && gate.insufficient_coins) return null;
  return d.play_url || null;
}

async function xem20Streams(info, type, season, episode) {
  var creds = xem20Credentials();
  if (!xem20HasCredentials(creds)) return [];
  var isSeries = type === 'tv';

  // 1) Dang nhap (token cache ~10 phut, tu re-login khi 401)
  try {
    await xem20GetToken(creds, false);
  } catch (e) {
    console.warn('VietStream [xem20] dang nhap that bai: ' + (e && e.message));
    return [];
  }

  // 2) Tim kiem + cham diem ung vien (tai dung rankCandidates cua plugin)
  var queries = [];
  (info.titles || []).forEach(function (t) {
    var c = xem20CleanQuery(t);
    if (c && queries.indexOf(c) < 0) queries.push(c);
  });
  if (!queries.length) return [];

  var hits = [];
  var seenSlug = {};
  for (var qi = 0; qi < queries.length; qi++) {
    try {
      var found = await xem20Search(creds, queries[qi].toLowerCase());
      for (var fi = 0; fi < found.length; fi++) {
        if (!seenSlug[found[fi].slug]) {
          seenSlug[found[fi].slug] = true;
          hits.push(found[fi]);
        }
      }
    } catch (e) { /* bo qua query nay */ }
  }
  if (!hits.length) return [];

  var cands = rankCandidates(hits, info.titles, info.year, season, isSeries);
  var targetYear = parseInt(info.year, 10);
  if (targetYear) {
    var yearMatch = null;
    for (var yi = 0; yi < hits.length; yi++) {
      if (hits[yi].year && Math.abs(parseInt(hits[yi].year, 10) - targetYear) <= 1) { yearMatch = hits[yi]; break; }
    }
    if (yearMatch && cands.every(function (c) { return c.slug !== yearMatch.slug; })) cands.push(yearMatch);
  }
  if (hits[0] && cands.every(function (c) { return c.slug !== hits[0].slug; })) cands.push(hits[0]);

  // 3) Moi ung vien: detail -> chon tap -> ticket -> play_url
  for (var ci = 0; ci < Math.min(cands.length, 3); ci++) {
    var detail;
    try {
      detail = await xem20Detail(creds, cands[ci].slug);
    } catch (e) { continue; }
    if (!detail) continue;

    var data = detail.data || {};
    var movieName = data.name || cands[ci].name || '';
    var files = xem20PickFiles(detail, isSeries, season, episode);
    if (!files.length) {
      files = xem20DownloadLinks(detail).map(function (dl) {
        return { id: dl.id, quality_label: dl.quality, language_label: dl.language_label, file_name: dl.name };
      });
    }
    if (!files.length) continue;

    var streams = [];
    var maxFiles = Math.min(files.length, 3);
    for (var fi2 = 0; fi2 < maxFiles; fi2++) {
      var f = files[fi2];
      if (!f || !f.id) continue;
      var url;
      try {
        url = await xem20Ticket(creds, f.id);
      } catch (e) { url = null; }
      if (!url) continue;
      var audio = detectAudio((f.language_label || '') + ' ' + (f.file_name || ''), 'Vietsub');
      var quality = qualityFromText((f.quality_label || '') + ' ' + (f.quality_tier || ''), 'Auto');
      var epLabel = isSeries ? ('Tập ' + (episode || 1)) : 'Full';
      streams.push({
        name: 'VietStream · Xem20',
        title: [epLabel, audio, quality].filter(Boolean).join(' • ') + (movieName ? ' • ' + movieName : ''),
        url: url,
        quality: quality || 'Auto',
        type: 'mp4',
        language: 'vi',
        provider: 'Xem20',
        headers: { 'User-Agent': XEM20_UA, Referer: XEM20_SITE + '/' }
      });
    }
    if (streams.length) return streams;
  }
  return [];
}

/* ---------------- Xuất hàm cho runtime Nuvio ---------------- */

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    getStreams: getStreams,
    xem20Streams: xem20Streams,
    xem20CleanQuery: xem20CleanQuery,
    xem20Form: xem20Form,
    xem20PickFiles: xem20PickFiles,
    xem20Credentials: xem20Credentials,
    extractVsmovMasterUrl: extractVsmovMasterUrl,
    // Request signing (XEM20-API-NOTES.md) — xuất ra để test đối chiếu với Node crypto.
    xem20Sha256: xem20Sha256,
    xem20HmacSha256: xem20HmacSha256,
    xem20BytesToHex: xem20BytesToHex,
    xem20Utf8Bytes: xem20Utf8Bytes,
    xem20DeriveSignKey: xem20DeriveSignKey,
    xem20SignRequest: xem20SignRequest,
    xem20NormalizeSignPath: xem20NormalizeSignPath,
    xem20RandomNonce: xem20RandomNonce,
    xem20BuildSignHeaders: xem20BuildSignHeaders
  };
}
if (typeof globalThis !== 'undefined') globalThis.getStreams = getStreams;
if (typeof global !== 'undefined') global.getStreams = getStreams;
if (typeof self !== 'undefined') self.getStreams = getStreams;
