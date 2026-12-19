'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { CircuitBreaker } = require('../src/circuit-breaker');

test('CircuitBreaker opens after threshold, blocks during cooldown, and recovers on half-open success', () => {
  const cb = new CircuitBreaker({ failureThreshold: 3, cooldownMs: 1000 });
  assert.equal(cb.canAttempt('p1', 0), true);

  cb.recordFailure('p1', 'timeout', 100, 10);
  cb.recordFailure('p1', 'timeout', 100, 20);
  assert.equal(cb.canAttempt('p1', 30), true);
  assert.equal(cb.status('p1', 30).state, 'closed');

  cb.recordFailure('p1', 'timeout', 100, 40);
  assert.equal(cb.status('p1', 50).state, 'open');
  assert.equal(cb.canAttempt('p1', 50), false);
  assert.equal(cb.status('p1', 50).retryInMs, 990);

  // Cooldown elapsed -> allow exactly one half_open probe
  assert.equal(cb.canAttempt('p1', 1040), true);
  assert.equal(cb.status('p1', 1040).state, 'half_open');
  assert.equal(cb.canAttempt('p1', 1041), false);

  cb.recordSuccess('p1', 42, 1050);
  assert.deepEqual(cb.status('p1', 1050), {
    state: 'closed',
    failures: 0,
    retryInMs: 0,
    lastError: null,
    lastDurationMs: 42,
    lastSuccessAt: 1050
  });
});

test('CircuitBreaker re-opens on half-open failure and exposes snapshot', () => {
  const cb = new CircuitBreaker({ failureThreshold: 1, cooldownMs: 500 });
  cb.recordFailure('bad', 'err', 120, 0);
  assert.equal(cb.canAttempt('bad', 100), false);
  assert.equal(cb.canAttempt('bad', 500), true);

  cb.recordFailure('bad', 'still_down', 200, 510);
  assert.equal(cb.status('bad', 520).state, 'open');
  assert.equal(cb.status('bad', 520).retryInMs, 490);

  const snap = cb.snapshot(['bad', 'good'], 520);
  assert.equal(snap.bad.state, 'open');
  assert.equal(snap.good.state, 'closed');
  assert.equal(snap.good.failures, 0);
});
