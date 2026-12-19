'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseDotEnv, loadDotEnv } = require('../src/env');

const configPath = path.resolve(__dirname, '../src/config.js');

function readConfig(extraEnv = {}) {
  const env = { ...process.env, ...extraEnv };
  delete env.XEM20_LOGIN;
  delete env.XEM20_PASSWORD;
  Object.assign(env, extraEnv);
  const script = `const {PROVIDERS}=require(${JSON.stringify(configPath)}); process.stdout.write(JSON.stringify({enabled:PROVIDERS.xem20.enabled,login:PROVIDERS.xem20.login,password:PROVIDERS.xem20.password}))`;
  const result = spawnSync(process.execPath, ['-e', script], { env, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test('Xem20 is hidden when credentials are absent', () => {
  assert.deepEqual(readConfig(), { enabled: false, login: '', password: '' });
});

test('Xem20 is enabled only when both credentials are provided', () => {
  assert.deepEqual(readConfig({ XEM20_LOGIN: 'user', XEM20_PASSWORD: 'pass' }), {
    enabled: true,
    login: 'user',
    password: 'pass'
  });
  assert.equal(readConfig({ XEM20_LOGIN: 'user' }).enabled, false);
});

test('parseDotEnv handles plain, special chars, quotes, export, comments and blanks', () => {
  const input = [
    '# comment line',
    '',
    '   # indented comment',
    'PLAIN=value',
    'PASSWORD=pass!#with=special',
    'DOUBLE_QUOTED="hello # world"',
    "SINGLE_QUOTED='single ! val'",
    'export EXPORTED_KEY=exported_val',
    'INVALID-KEY=ignored',
    'NO_EQUALS_LINE'
  ].join('\n');

  assert.deepEqual(parseDotEnv(input), {
    PLAIN: 'value',
    PASSWORD: 'pass!#with=special',
    DOUBLE_QUOTED: 'hello # world',
    SINGLE_QUOTED: 'single ! val',
    EXPORTED_KEY: 'exported_val'
  });
});

test('loadDotEnv loads missing keys without overwriting existing ones and handles missing files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vietstream-env-test-'));
  const envFile = path.join(dir, '.env');
  const missingFile = path.join(dir, 'missing.env');
  try {
    fs.writeFileSync(envFile, 'A=from_file\nB=from_file\nEMPTY=\n', 'utf8');
    const target = { A: 'existing', C: undefined };
    const loaded = loadDotEnv(envFile, target);

    assert.deepEqual(loaded, { A: 'from_file', B: 'from_file', EMPTY: '' });
    assert.deepEqual(target, { A: 'existing', C: undefined, B: 'from_file', EMPTY: '' });
    assert.deepEqual(loadDotEnv(missingFile, target), {});
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
