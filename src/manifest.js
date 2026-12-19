'use strict';

const { CONFIG, PROVIDERS } = require('./config');
const { GENRES } = require('./genres');
const { UNIFIED_CATALOGS } = require('./catalog');

function enabledProviders() {
  return Object.values(PROVIDERS).filter((p) => p.enabled);
}

function buildManifest(baseUrl) {
  const on = enabledProviders();
  const prefixes = on.map((p) => p.prefix);

  const catalogs = UNIFIED_CATALOGS.map((def) => ({
    type: def.type,
    id: def.id,
    name: def.name,
    extra: [
      { name: 'genre', options: GENRES },
      { name: 'search' },
      { name: 'skip' }
    ]
  }));

  const names = on.map((p) => p.name).join(' · ');
  return {
    id: CONFIG.manifest.id,
    version: CONFIG.manifest.version,
    name: CONFIG.manifest.name,
    description: `${CONFIG.manifest.description}\nNguồn: ${names}`,
    logo: `${baseUrl}/logo.svg`,
    resources: [
      { name: 'catalog', types: ['movie', 'series'], idPrefixes: ['vietstream-'] },
      { name: 'meta', types: ['movie', 'series'], idPrefixes: prefixes },
      { name: 'stream', types: ['movie', 'series'], idPrefixes: ['tt', ...prefixes] }
    ],
    types: ['movie', 'series'],
    catalogs,
    idPrefixes: ['tt', ...prefixes],
    behaviorHints: { configurable: false }
  };
}

module.exports = { buildManifest, enabledProviders };
