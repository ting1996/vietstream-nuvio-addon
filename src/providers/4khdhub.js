'use strict';

const cheerio = require('cheerio');
const BaseProvider = require('./base');
const { getJson, getText, cached, qualityFromText, withTimeout } = require('../utils');
const { CONFIG } = require('../config');

const DEAD_HUBCLOUD_RE = /hubcloud\.(ink|dad|cx|lol|top|rocks|site|buzz)/gi;
const SKIP_LINK_RE = /gpdl|pixel\.hubcloud\.ist|pixeldrain\.dev|mega\.nz|gamerxyt\.com|telegram|t\.me|tinyurl|hub\.pyramid\.surf|\/drive\/admin|\.workers\.dev(?:\/|$)|play4u\.pages\.dev|\/tg\/go/i;

function rot13(str) {
  return String(str || '').replace(/[a-zA-Z]/g, (c) => {
    const base = c <= 'Z' ? 90 : 122;
    const code = c.charCodeAt(0) + 13;
    return String.fromCharCode(code <= base ? code : code - 26);
  });
}

function b64Decode(str) {
  return Buffer.from(String(str || ''), 'base64').toString('utf8');
}

function decodeRedirectPayload(html) {
  if (!html) return null;
  const match = String(html).match(/'o'\s*,\s*'([^']+)'/);
  if (!match) return null;
  try {
    const step1 = b64Decode(match[1]);
    const step2 = b64Decode(step1);
    const step3 = rot13(step2);
    const step4 = b64Decode(step3);
    const parsed = JSON.parse(step4);
    if (parsed && parsed.o) return b64Decode(parsed.o);
  } catch {
    return null;
  }
  return null;
}

function extractSize(text) {
  const m = String(text || '').match(/(\d+(?:\.\d+)?\s*(?:GB|MB|TB))/i);
  return m ? m[1].replace(/\s+/g, ' ').toUpperCase() : '';
}

function extractQuality(text) {
  const s = String(text || '');
  if (/\b(?:2160p|4k|uhd)\b/i.test(s)) return '4K';
  if (/\b(?:1080p|fhd)\b/i.test(s)) return '1080p';
  if (/\b(?:720p|hd)\b/i.test(s)) return '720p';
  if (/\b(?:480p|sd)\b/i.test(s)) return '480p';
  return qualityFromText(s) || 'HD';
}

function normalizeHref(href, baseUrl) {
  if (!href) return '';
  if (/^https?:\/\//i.test(href)) return href;
  if (href.startsWith('//')) return `https:${href}`;
  const base = String(baseUrl || '').replace(/\/+$/, '');
  return `${base}${href.startsWith('/') ? '' : '/'}${href}`;
}

function parseSearchCards(html, baseUrl) {
  if (!html) return [];
  const $ = cheerio.load(html);
  const items = [];
  $('a.movie-card').each((_, el) => {
    const rawHref = $(el).attr('href') || '';
    const absHref = normalizeHref(rawHref, baseUrl);
    let slug = rawHref;
    try {
      slug = new URL(absHref).pathname.replace(/^\/+|\/+$/g, '');
    } catch {
      slug = rawHref.replace(/^\/+|\/+$/g, '');
    }
    if (!slug) return;

    const name = $(el).find('.movie-card-title').text().replace(/\[.*?\]/g, '').trim();
    if (!name) return;

    const metaText = $(el).find('.movie-card-meta').text().trim();
    const yearMatch = metaText.match(/\b(19\d{2}|20\d{2})\b/);
    const year = yearMatch ? parseInt(yearMatch[1], 10) : null;

    const formats = $(el)
      .find('.movie-card-format')
      .map((__, f) => $(f).text().trim())
      .get();
    const isSeries =
      formats.some((f) => /series/i.test(f)) ||
      /-series-\d+/i.test(slug) ||
      /\bS\d{1,2}\b/i.test(metaText);

    const poster = normalizeHref(
      $(el).find('img').attr('data-src') || $(el).find('img').attr('src') || '',
      baseUrl
    );

    items.push({
      slug,
      name,
      originalName: name,
      year,
      type: isSeries ? 'series' : 'movie',
      poster: poster || undefined,
      background: poster || undefined,
      quality: extractQuality(formats.join(' ')),
      lang: formats.filter((f) => /english|hindi|dual|multi|viet/i.test(f)).join(' / ') || 'Multi'
    });
  });
  return items;
}

function extractEntryLinks($, el) {
  const localHtml = $(el).html() || '';
  const title = $(el).find('.file-title, .episode-file-title').first().text().trim();
  const size = extractSize(localHtml) || extractSize(title);
  const quality = extractQuality(`${title} ${localHtml}`);

  let hubCloudUrl = null;
  let hubDriveUrl = null;
  $(el)
    .find('a[href]')
    .each((_, a) => {
      const text = $(a).text().trim();
      const href = $(a).attr('href') || '';
      if (!href || !/^https?:\/\//i.test(href)) return;
      if (!hubCloudUrl && (/hubcloud/i.test(text) || /hubcloud[./]/i.test(href))) {
        hubCloudUrl = href;
      } else if (!hubDriveUrl && (/hubdrive/i.test(text) || /hubdrive[./]/i.test(href))) {
        hubDriveUrl = href;
      }
    });

  if (!hubCloudUrl && !hubDriveUrl) return null;
  return { title, size, quality, hubCloudUrl, hubDriveUrl };
}

function parseMovieDownloads(html) {
  if (!html) return [];
  const $ = cheerio.load(html);
  const entries = [];
  $('.download-item').each((_, el) => {
    const entry = extractEntryLinks($, el);
    if (entry) entries.push(entry);
  });
  return entries;
}

function parseSeriesEpisodeDownloads(html, season, episode) {
  if (!html) return [];
  const $ = cheerio.load(html);
  const targetS = parseInt(season, 10) || 1;
  const targetE = parseInt(episode, 10) || 1;
  const sTag = `s0*${targetS}\\b`;
  const seRe = new RegExp(`s0*${targetS}\\s*e0*${targetE}(?!\\d)`, 'i');
  const epOnlyRe = new RegExp(`(?:^|\\b)(?:e|ep|episode)\\s*0*${targetE}(?!\\d)`, 'i');
  const seasonRe = new RegExp(sTag, 'i');

  const entries = [];
  $('.season-item').each((_, sEl) => {
    const seasonLabel = $(sEl).find('.episode-number, .season-title').first().text().trim();
    if (seasonLabel && !seasonRe.test(seasonLabel)) return;

    $(sEl)
      .find('.episode-download-item')
      .each((__, eEl) => {
        const title = $(eEl).find('.episode-file-title, .file-title').first().text().trim();
        const epNumText = $(eEl).find('.episode-number').first().text().trim();
        const hay = `${epNumText} ${title}`;
        if (!seRe.test(hay) && !(seasonLabel && seasonRe.test(seasonLabel) && epOnlyRe.test(hay))) {
          return;
        }
        const entry = extractEntryLinks($, eEl);
        if (entry) entries.push(entry);
      });
  });

  return entries;
}

function extractHubCloudLinks(html, meta = {}) {
  if (!html) return [];
  const $ = cheerio.load(html);
  const size = extractSize($('#size').text()) || meta.size || '';
  const pageTitle = $('title').text().trim();
  const title = meta.title || pageTitle || '';
  const results = [];
  const seen = new Set();

  $('a[href]').each((_, el) => {
    const text = $(el).text().trim();
    let href = $(el).attr('href') || '';
    if (!href || !/^https?:\/\//i.test(href) || SKIP_LINK_RE.test(href)) return;

    if (href.includes('pixeldrain.com/u/')) {
      href = href.replace('pixeldrain.com/u/', 'pixeldrain.com/api/file/');
    }
    if (seen.has(href)) return;

    let server = null;
    if (/pixelserver|pixeldrain/i.test(text) || /pixeldrain\.com/i.test(href)) {
      server = 'PixelServer';
    } else if (/r2\.cloudflarestorage\.com|r2\.dev/i.test(href)) {
      server = 'R2 Direct';
    } else if (/\bfslv?2?\b/i.test(text)) {
      server = 'FSL';
    } else if (/download file/i.test(text)) {
      server = 'Direct';
    } else if (/zipdisk/i.test(text)) {
      server = 'ZipDisk';
    }

    if (!server) return;
    try {
      href = new URL(href).href;
    } catch {}
    if (seen.has(href)) return;
    seen.add(href);
    results.push({
      server,
      url: href,
      title,
      size: extractSize(text) || size,
      quality: meta.quality || extractQuality(title)
    });
  });

  return results;
}

function qualityRank(q) {
  if (q === '4K') return 4;
  if (q === '1080p') return 3;
  if (q === '720p') return 2;
  return 1;
}

class KhdhubProvider extends BaseProvider {
  get htmlHeaders() {
    return {
      'User-Agent': CONFIG.userAgent,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
    };
  }

  async getSiteUrl() {
    return (process.env.KHDHUB_SITE_URL || this._siteUrlOverride || this.cfg.apiUrl).replace(/\/+$/, '');
  }

  async refreshSiteUrl() {
    if (process.env.KHDHUB_SITE_URL || !this.cfg.domainsUrl) return null;
    const next = await cached('4khdhub:domain', 6 * 3600 * 1000, async () => {
      const data = await getJson(this.cfg.domainsUrl, { timeout: 4000 });
      if (data && typeof data['4khdhub'] === 'string' && /^https?:\/\//i.test(data['4khdhub'])) {
        return data['4khdhub'].replace(/\/+$/, '');
      }
      return null;
    });
    if (next) this._siteUrlOverride = next;
    return next;
  }

  async fetchPageHtml(pathAndQuery) {
    const siteUrl = await this.getSiteUrl();
    let html = await getText(`${siteUrl}${pathAndQuery}`, {
      headers: { ...this.htmlHeaders, Referer: `${siteUrl}/` },
      timeout: this.cfg.timeout || 6500
    });
    if (html) return { html, siteUrl };
    const refreshed = await this.refreshSiteUrl();
    if (refreshed && refreshed !== siteUrl) {
      html = await getText(`${refreshed}${pathAndQuery}`, {
        headers: { ...this.htmlHeaders, Referer: `${refreshed}/` },
        timeout: this.cfg.timeout || 6500
      });
      if (html) return { html, siteUrl: refreshed };
    }
    return { html: null, siteUrl };
  }

  toMeta(it) {
    return {
      id: `${this.prefix}${it.slug}`,
      type: it.type === 'series' ? 'series' : 'movie',
      name: it.name,
      poster: it.poster,
      posterShape: 'poster',
      background: it.background || it.poster,
      releaseInfo: [it.quality, it.year].filter(Boolean).join(' · ') || undefined,
      year: it.year || undefined
    };
  }

  async search(q) {
    if (!q) return [];
    const siteUrl = await this.getSiteUrl();
    return cached(`4kh:search:${siteUrl}:${q.toLowerCase()}`, 10 * 60 * 1000, async () => {
      const { html, siteUrl: activeUrl } = await this.fetchPageHtml(`/?s=${encodeURIComponent(q)}`);
      return parseSearchCards(html, activeUrl);
    });
  }

  async listCatalog(kind, extra = {}) {
    if (extra.search) return (await this.search(extra.search)).map((i) => this.toMeta(i));
    const page = Math.max(1, Math.floor((parseInt(extra.skip, 10) || 0) / 20) + 1);
    const cat = kind === 'series' ? 'series' : 'movies';
    const path = page > 1 ? `/category/${cat}/page/${page}/` : `/category/${cat}/`;
    const { html, siteUrl } = await this.fetchPageHtml(path);
    return parseSearchCards(html, siteUrl).map((i) => this.toMeta(i));
  }

  async fetchDetailHtml(slug) {
    const siteUrl = await this.getSiteUrl();
    const cleanSlug = String(slug || '').replace(/^\/+|\/+$/g, '');
    if (!cleanSlug) return null;
    return cached(`4kh:html:${siteUrl}:${cleanSlug}`, 30 * 60 * 1000, async () => {
      const { html } = await this.fetchPageHtml(`/${cleanSlug}/`);
      return html;
    });
  }

  async detail(slug) {
    const html = await this.fetchDetailHtml(slug);
    if (!html) return null;
    const $ = cheerio.load(html);
    const name = $('h1.page-title, h1').first().text().trim() || slug;
    const poster = $('meta[property="og:image"]').attr('content') || undefined;
    const description = $('meta[name="description"]').attr('content') || '';
    const isSeries = $('.season-item').length > 0 || /-series-\d+/i.test(slug);
    return {
      slug,
      name,
      originalName: name,
      type: isSeries ? 'series' : 'movie',
      poster,
      background: poster,
      description,
      servers: [],
      videos: []
    };
  }

  async resolveRedirectUrl(url) {
    if (!url) return null;
    if (/hubcloud\.|hubdrive\./i.test(url)) return url;
    return cached(`4kh:redir:${url}`, 30 * 60 * 1000, async () => {
      const html = await getText(url, { headers: this.htmlHeaders, timeout: 6500 });
      return decodeRedirectPayload(html) || null;
    });
  }

  async resolveEntryToHubCloud(entry) {
    if (entry.hubCloudUrl) {
      const resolved = await this.resolveRedirectUrl(entry.hubCloudUrl);
      return resolved && /hubcloud\./i.test(resolved) ? resolved : null;
    }
    if (entry.hubDriveUrl) {
      const resolvedDrive = await this.resolveRedirectUrl(entry.hubDriveUrl);
      if (resolvedDrive) {
        const html = await getText(resolvedDrive, { headers: this.htmlHeaders, timeout: 6500 });
        if (html) {
          const $ = cheerio.load(html);
          const inner = $('a[href]')
            .filter((_, a) => /hubcloud/i.test($(a).text()) || /hubcloud[./]/i.test($(a).attr('href') || ''))
            .first()
            .attr('href');
          if (inner) return inner;
        }
      }
    }
    return null;
  }

  async resolveHubCloud(hubCloudUrl, meta) {
    if (!hubCloudUrl) return [];
    const fixedUrl = hubCloudUrl.replace(DEAD_HUBCLOUD_RE, 'hubcloud.ist');
    return cached(`4kh:hc:${fixedUrl}`, 5 * 60 * 1000, async () => {
      const redirectHtml = await getText(fixedUrl, {
        headers: { ...this.htmlHeaders, Referer: fixedUrl },
        timeout: 6500
      });
      if (!redirectHtml) return [];
      const match = redirectHtml.match(/var\s+url\s*=\s*'([^']+)'/);
      if (!match) return [];
      const finalUrl = match[1].replace(DEAD_HUBCLOUD_RE, 'hubcloud.ist');
      const linksHtml = await getText(finalUrl, {
        headers: { ...this.htmlHeaders, Referer: fixedUrl },
        timeout: 6500
      });
      return extractHubCloudLinks(linksHtml, meta);
    });
  }

  async resolveEntries(entries, movieName, maxEntries = 6) {
    if (!Array.isArray(entries) || !entries.length) return [];
    const sorted = [...entries]
      .sort((a, b) => qualityRank(b.quality) - qualityRank(a.quality))
      .slice(0, maxEntries);

    const settled = await Promise.allSettled(
      sorted.map((entry) =>
        withTimeout(
          (async () => {
            const hcUrl = await this.resolveEntryToHubCloud(entry);
            if (!hcUrl) return [];
            return this.resolveHubCloud(hcUrl, entry);
          })(),
          5500,
          []
        )
      )
    );

    const streams = [];
    for (const r of settled) {
      if (r.status !== 'fulfilled' || !Array.isArray(r.value)) continue;
      for (const link of r.value) {
        const q = link.quality || 'HD';
        const stream = {
          name: `${this.name}\n${q} · ${link.server}`,
          title: [link.title || movieName, link.size].filter(Boolean).join(' • '),
          behaviorHints: {
            notWebReady: true,
            bingeGroup: `${this.id}-${q.toLowerCase()}`
          },
          url: link.url
        };
        Object.defineProperty(stream, '_providerId', { value: this.id, enumerable: false });
        streams.push(stream);
      }
    }
    return streams;
  }

  async streamsFromSlug(slug, type, season, episode) {
    const html = await this.fetchDetailHtml(slug);
    if (!html) return [];
    const entries =
      type === 'series' ? parseSeriesEpisodeDownloads(html, season, episode) : parseMovieDownloads(html);
    return this.resolveEntries(entries, slug);
  }

  async resolveStream({ imdbId, title, year, type, season, episode }) {
    if (!title) return [];
    const found = await this.search(title);
    const sameType = found.filter((i) => !type || i.type === type);
    const candidates = this.matchCandidates(sameType.length ? sameType : found, {
      title,
      year,
      imdbId,
      type,
      season
    });
    const best = candidates[0];
    if (!best) return [];
    const html = await this.fetchDetailHtml(best.slug);
    if (!html) return [];
    const entries =
      type === 'series' ? parseSeriesEpisodeDownloads(html, season, episode) : parseMovieDownloads(html);
    return this.resolveEntries(entries, best.name || title);
  }
}

module.exports = {
  KhdhubProvider,
  rot13,
  decodeRedirectPayload,
  parseSearchCards,
  parseMovieDownloads,
  parseSeriesEpisodeDownloads,
  extractHubCloudLinks
};
