'use strict';

class CircuitBreaker {
  constructor({
    failureThreshold = parseInt(process.env.CB_FAILURE_THRESHOLD, 10) || 3,
    cooldownMs = parseInt(process.env.CB_COOLDOWN_MS, 10) || 3 * 60 * 1000
  } = {}) {
    this.failureThreshold = failureThreshold;
    this.cooldownMs = cooldownMs;
    this._entries = new Map();
  }

  _get(id) {
    let entry = this._entries.get(id);
    if (!entry) {
      entry = {
        state: 'closed',
        failures: 0,
        openedAt: 0,
        lastError: null,
        lastSuccessAt: 0,
        lastDurationMs: null
      };
      this._entries.set(id, entry);
    }
    return entry;
  }

  canAttempt(id, now = Date.now()) {
    const entry = this._get(id);
    if (entry.state === 'closed') return true;
    if (entry.state === 'open') {
      if (now - entry.openedAt >= this.cooldownMs) {
        entry.state = 'half_open';
        return true;
      }
      return false;
    }
    // half_open: allow only one in-flight probe at a time
    return false;
  }

  recordSuccess(id, durationMs = null, now = Date.now()) {
    const entry = this._get(id);
    entry.state = 'closed';
    entry.failures = 0;
    entry.openedAt = 0;
    entry.lastError = null;
    entry.lastSuccessAt = now;
    entry.lastDurationMs = durationMs;
  }

  recordFailure(id, reason = 'error', durationMs = null, now = Date.now()) {
    const entry = this._get(id);
    entry.failures += 1;
    entry.lastError = reason ? String(reason) : 'error';
    entry.lastDurationMs = durationMs;
    if (entry.state === 'half_open' || entry.failures >= this.failureThreshold) {
      entry.state = 'open';
      entry.openedAt = now;
    }
  }

  status(id, now = Date.now()) {
    const entry = this._get(id);
    const retryInMs = entry.state === 'open'
      ? Math.max(0, this.cooldownMs - (now - entry.openedAt))
      : 0;
    return {
      state: entry.state,
      failures: entry.failures,
      retryInMs,
      lastError: entry.lastError,
      lastDurationMs: entry.lastDurationMs,
      lastSuccessAt: entry.lastSuccessAt
    };
  }

  snapshot(ids, now = Date.now()) {
    const out = {};
    for (const id of ids) out[id] = this.status(id, now);
    return out;
  }
}

module.exports = { CircuitBreaker };
