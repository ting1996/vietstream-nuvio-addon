'use strict';

const fs = require('node:fs');
const path = require('node:path');

const KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function parseDotEnv(content) {
  const parsed = {};
  for (const rawLine of String(content || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    const eqIdx = line.indexOf('=');
    if (eqIdx < 0) continue;

    let key = line.slice(0, eqIdx).trim();
    if (key.startsWith('export ')) key = key.slice(7).trim();
    if (!KEY_RE.test(key)) continue;

    let value = line.slice(eqIdx + 1).trim();
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }

    parsed[key] = value;
  }
  return parsed;
}

function loadDotEnv(filePath = path.join(__dirname, '..', '.env'), targetEnv = process.env) {
  if (!fs.existsSync(filePath)) return {};
  const parsed = parseDotEnv(fs.readFileSync(filePath, 'utf8'));
  for (const [key, value] of Object.entries(parsed)) {
    if (targetEnv[key] === undefined) targetEnv[key] = value;
  }
  return parsed;
}

module.exports = { parseDotEnv, loadDotEnv };
