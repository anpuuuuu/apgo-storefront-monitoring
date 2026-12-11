import test from 'node:test';
import assert from 'node:assert/strict';
import { replayCompletion } from '../scripts/checkout-completion-replay.mjs';

const base = Date.parse('2026-12-01T00:00:00Z');
const iso = (minutes) => new Date(base + minutes * 60_000).toISOString();
const window = (end, started, completed, lag = 45, more = {}) => ({
  end: iso(end), availableAt: iso(end + lag), started, completed, ...more,
});
const replay = (...windows) => replayCompletion({ baselineRate: 0.5, windows });

test('complete and partial payment failure alert on two mature windows, even while some still buy', () => {
  for (const paid of [0, 3]) {
    const result = replay(window(30, 20, paid), window(60, 20, paid), window(90, 20, paid));
    assert.equal(result.firstAlertAt, iso(105));
    assert.equal(result.evaluations.filter((item) => item.alert).length, 1);
  }
});

test('normal low traffic and a surge with proportional purchases do not alert', () => {
  const result = replay(window(30, 2, 0), window(60, 100, 49), window(90, 0, 0), window(120, 20, 10));
  assert.deepEqual(result.evaluations.map((item) => item.status), ['insufficient', 'normal', 'insufficient', 'normal']);
  assert.equal(result.firstAlertAt, null);
});

test('a failed payment segment can be hidden in an otherwise normal store-wide result', () => {
  const store = replay(window(30, 40, 18), window(60, 40, 17));
  const affected = replay(window(30, 16, 0), window(60, 17, 0));
  assert.equal(store.firstAlertAt, null);
  assert.equal(affected.firstAlertAt, iso(105));
});

test('late data, missing source and skipped windows cannot manufacture consecutive failures', () => {
  const result = replay(window(30, 20, 0), window(90, 20, 0),
    window(120, 20, 0, 45, { sourceHealthy: false }), window(150, 20, 0, 95), window(210, 20, 0));
  assert.deepEqual(result.evaluations.map((item) => item.status), ['abnormal', 'abnormal', 'unmeasured', 'unmeasured', 'abnormal']);
  assert.equal(result.firstAlertAt, null);
});

test('a stale older snapshot that arrives after a newer cohort cannot reopen it', () => {
  const result = replay(window(30, 20, 0, 120), window(60, 20, 10), window(90, 20, 10));
  assert.equal(result.evaluations.length, 2);
  assert.equal(result.firstAlertAt, null);
});

test('in-progress checkout and repeated snapshots cannot inflate the streak', () => {
  const result = replay(window(30, 20, 0, 5), window(30, 20, 10), window(30, 20, 0, 50),
    window(60, 20, 0), window(60, 20, 0, 55));
  assert.deepEqual(result.evaluations.map((item) => item.status), ['normal', 'abnormal']);
  assert.equal(result.firstAlertAt, null);
});

test('impossible counts and missing telemetry remain unmeasured', () => {
  const result = replay(window(30, 20, 21), window(60, null, null));
  assert.deepEqual(result.evaluations.map((item) => item.status), ['unmeasured', 'unmeasured']);
});
