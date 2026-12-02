import { test } from 'node:test'
import assert from 'node:assert/strict'

import { computeReconnectDelay, defaultTimings } from '../src/transport.ts'

/** With zero jitter the delay is exactly the exponential base: it doubles per
 * retry and stops growing at the maximum. */
test('reconnect delay doubles per retry and caps at the maximum', () => {
  const timings = {
    reconnectMinMs: 1000,
    reconnectMaxMs: 5000,
    reconnectVarianceMs: 0,
    destroyGraceMs: 0,
  }
  assert.equal(computeReconnectDelay(0, timings), 1000)
  assert.equal(computeReconnectDelay(1, timings), 2000)
  assert.equal(computeReconnectDelay(2, timings), 4000)
  assert.equal(computeReconnectDelay(3, timings), 5000)
  assert.equal(computeReconnectDelay(10, timings), 5000)
})

/** Jitter adds a non-negative offset strictly below the variance and never
 * moves the base. */
test('reconnect jitter stays within [0, variance)', () => {
  const timings = {
    reconnectMinMs: 1000,
    reconnectMaxMs: 60000,
    reconnectVarianceMs: 500,
    destroyGraceMs: 0,
  }
  for (let i = 0; i < 1000; i++) {
    const delay = computeReconnectDelay(0, timings)
    assert.ok(delay >= 1000 && delay < 1500, `delay ${delay} out of [1000,1500)`)
  }
})

/** The production defaults are the documented 10 s floor, 1 h ceiling and
 * 5 min jitter; the values are hardcoded so a wrong default fails here. */
test('default timings match the documented backoff', () => {
  assert.equal(defaultTimings.reconnectMinMs, 10_000)
  assert.equal(defaultTimings.reconnectMaxMs, 3_600_000)
  assert.equal(defaultTimings.reconnectVarianceMs, 300_000)
  const first = computeReconnectDelay(0, defaultTimings)
  assert.ok(first >= 10_000 && first < 310_000, `first delay ${first} out of range`)
})
