'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const configPath = path.resolve(__dirname, '../src/config.js');

function readConfig(extraEnv = {}) {
  const env = { ...process.env, ...extraEnv };
  delete env.XEM20_LOGIN;
  delete env.XEM20_PASSWORD;
  delete env.XEM20_BEARER_TOKEN;
  delete env.PHIM4K_WORKER_URL;
  delete env.XEM20_RELAY_URL;
  Object.assign(env, extraEnv);
  const script = `const {PROVIDERS}=require(${JSON.stringify(configPath)}); process.stdout.write(JSON.stringify({enabled:PROVIDERS.xem20.enabled,login:PROVIDERS.xem20.login,password:PROVIDERS.xem20.password,bearerToken:PROVIDERS.xem20.bearerToken,relayUrl:PROVIDERS.xem20.relayUrl}))`;
  const result = spawnSync(process.execPath, ['-e', script], { env, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test('Xem20 is hidden when credentials are absent', () => {
  assert.deepEqual(readConfig(), { enabled: false, login: '', password: '', bearerToken: '', relayUrl: '' });
});

test('Xem20 is enabled only when both credentials are provided', () => {
  assert.deepEqual(readConfig({ XEM20_LOGIN: 'user', XEM20_PASSWORD: 'pass' }), {
    enabled: true,
    login: 'user',
    password: 'pass',
    bearerToken: '',
    relayUrl: ''
  });
  assert.equal(readConfig({ XEM20_LOGIN: 'user' }).enabled, false);
});

test('Xem20 is enabled when XEM20_BEARER_TOKEN is provided without login/password', () => {
  assert.deepEqual(readConfig({ XEM20_BEARER_TOKEN: '  eyJhbGciOiJIUzI1Ni.token  ' }), {
    enabled: true,
    login: '',
    password: '',
    bearerToken: 'eyJhbGciOiJIUzI1Ni.token',
    relayUrl: ''
  });
  assert.equal(readConfig({ XEM20_BEARER_TOKEN: '   ' }).enabled, false);
});

test('Xem20 relayUrl defaults to PHIM4K_WORKER_URL/xem20 and respects XEM20_RELAY_URL=none', () => {
  assert.equal(
    readConfig({ PHIM4K_WORKER_URL: 'https://worker.example.workers.dev/' }).relayUrl,
    'https://worker.example.workers.dev/xem20'
  );
  assert.equal(
    readConfig({
      PHIM4K_WORKER_URL: 'https://worker.example.workers.dev',
      XEM20_RELAY_URL: 'https://custom-relay.example/'
    }).relayUrl,
    'https://custom-relay.example'
  );
  assert.equal(
    readConfig({
      PHIM4K_WORKER_URL: 'https://worker.example.workers.dev',
      XEM20_RELAY_URL: 'none'
    }).relayUrl,
    ''
  );
});
