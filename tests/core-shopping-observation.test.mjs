import assert from 'node:assert/strict';
import { test } from 'node:test';
import { trialStart, trialEnd } from '../workers/dispatcher/core-trial.mjs';
import { auditSlots, auditPeriod, trialSchedule, watchTotals, parseResultLog, parseSlot } from '../scripts/core-shopping-observation.mjs';

const start = '2026-12-13T07:15:00.000Z';
const time = (minutes) => new Date(Date.parse(start) + minutes * 60_000).toISOString();

function run(slot, id, extra = {}) {
  return {
    databaseId: id, displayTitle: `core-shopping ${slot}`, status: 'completed',
    conclusion: 'success', attempt: 1, ...extra,
  };
}

function attempt(offset, number = 1, extra = {}) {
  return {
    attempt: number, status: 'passed', classification: 'ok',
    startedAt: time(offset), finishedAt: time(offset + 1), ...extra,
  };
}

function failedAttempt(offset, number, classification, error) {
  return attempt(offset, number, { status: 'failed', classification, error });
}

test('requires an exact UTC slot and parses prefixed result-log lines', () => {
  assert.equal(parseSlot(start), parseSlot('2026-12-13T07:15:00Z'));
  assert.throws(() => parseSlot('2026-12-13T07:16:00Z'));
  assert.throws(() => parseSlot('2026-02-30T07:15:00Z'));
  const log = 'step {"layer2Result":{"slotId":"example"}}\nstep {"layer2Result":\n';
  assert.deepEqual(parseResultLog(log), { slotId: 'example' });
  assert.equal(parseResultLog('Runner setup failed'), null);
});

test('startup needs three on-time successful slots and ignores manual dispatches', () => {
  const runs = [run(start, 1), run(time(30), 2), run(time(60), 3), run('manual', 4, {
    displayTitle: 'core-shopping manual',
  })];
  const results = new Map(runs.slice(0, 3).map((entry, index) => {
    const offset = index * 30;
    return [entry.databaseId, { slotId: time(offset), finalStatus: 'passed', attempts: [attempt(offset + 1)] }];
  }));
  const partial = auditSlots({ start, slots: 3, runs: runs.slice(0, 2), results, now: Date.parse(time(60)) });
  assert.equal(partial.startupReady, false);
  assert.equal(partial.counts.pending, 1);
  const complete = auditSlots({ start, slots: 3, runs, results, now: Date.parse(time(65)) });
  assert.equal(complete.startupReady, true);
  assert.equal(complete.counts.passed, 3);
  assert.equal(complete.valid, 3);
});

test('does not allow late runs, reruns, duplicate slot claims, or missing results to inflate coverage', () => {
  const runs = [
    run(start, 1), run(time(30), 2, { attempt: 2 }),
    run(time(60), 3), run(time(60), 4),
    run(time(90), 5), run(time(120), 6, { startedAt: time(151), conclusion: 'skipped' }),
    run(time(150), 7, { status: 'queued' }), run(time(180), 8, { conclusion: 'failure' }),
  ];
  const results = new Map([[1, { slotId: start, finalStatus: 'passed', attempts: [attempt(29)] }]]);
  const report = auditSlots({ start, slots: 96, runs, results, expiredRuns: new Set([8]), now: Date.parse(time(190)) });
  assert.deepEqual(report.rows.slice(0, 8).map((row) => row.status), [
    'late', 'duplicate', 'duplicate', 'invalid', 'late', 'late', 'late', 'not_due',
  ]);
  assert.equal(report.counts.not_due, 89);
  assert.equal(report.valid, 0);
  assert.equal(report.meetsThreshold, null);
});

test('a probe that finished on time still needs the GitHub job to complete on time', () => {
  const report = auditSlots({
    start, slots: 3, now: Date.parse(time(32)),
    runs: [run(start, 1, { updatedAt: time(31) })],
    results: new Map([[1, { slotId: start, finalStatus: 'passed', attempts: [attempt(27)] }]]),
  });
  assert.equal(report.rows[0].status, 'late');
  assert.equal(report.startupReady, false);
});

test('distinguishes reproduced storefront failures from Shopify rate limits and unconfirmed errors', () => {
  const runs = [0, 30, 60, 90].map((slot, index) => run(time(slot), index + 1, { conclusion: 'failure' }));
  runs.push(run(time(120), 5));
  runs.push(run(time(150), 6, { conclusion: 'failure' }));
  const rateLimit = 'MONITOR_RATE_LIMIT: /cart.js remained rate limited after customer-like retries (HTTP 429)';
  const checkout = 'CHECKOUT_TOTAL_MISMATCH: cart RM65, checkout RM80';
  const results = new Map([
    [1, { slotId: start, finalStatus: 'failed', attempts: [
      failedAttempt(1, 1, 'storefront_failure', checkout),
      failedAttempt(3, 2, 'storefront_failure', checkout),
    ] }],
    [2, { slotId: time(30), finalStatus: 'failed', attempts: [
      failedAttempt(31, 1, 'MONITOR_RATE_LIMIT', rateLimit),
      failedAttempt(36, 2, 'MONITOR_RATE_LIMIT', rateLimit),
    ] }],
    [3, { slotId: time(60), finalStatus: 'failed', attempts: [
      failedAttempt(61, 1, 'storefront_failure', 'Browser launch failed'),
      failedAttempt(63, 2, 'storefront_failure', 'Browser launch failed'),
    ] }],
    [4, { slotId: time(90), finalStatus: 'failed', attempts: [
      failedAttempt(91, 1, 'storefront_failure', 'CHECKOUT_NOT_REACHED'),
      failedAttempt(93, 2, 'storefront_failure', checkout),
    ] }],
    [5, { slotId: time(120), finalStatus: 'transient', attempts: [
      failedAttempt(121, 1, 'MONITOR_RATE_LIMIT', rateLimit), attempt(123, 2),
    ] }],
    [6, { slotId: time(150), finalStatus: 'failed', attempts: [
      failedAttempt(151, 1, 'TEST_CONFIG_STALE', 'TEST_CONFIG_STALE: product example returned HTTP 429'),
      failedAttempt(153, 2, 'TEST_CONFIG_STALE', 'TEST_CONFIG_STALE: product example returned HTTP 429'),
    ] }],
  ]);
  const report = auditSlots({ start, slots: 96, runs, results, now: Date.parse(time(185)) });
  assert.deepEqual(report.rows.slice(0, 7).map((row) => row.status), [
    'storefront_failure', 'shopify_429', 'invalid', 'invalid', 'transient_pass', 'shopify_429', 'pending',
  ]);
  assert.equal(report.valid, 2);
  assert.equal(report.shopify429Attempts, 5);
  assert.equal(report.counts.shopify_429, 2);
});

test('requires at least 92/96 observed windows with no duplicate execution', () => {
  const runs = Array.from({ length: 92 }, (_, index) => run(time(index * 30), index + 1));
  const results = new Map(runs.map((entry, index) => [entry.databaseId, {
    slotId: time(index * 30), finalStatus: 'passed', attempts: [attempt(index * 30 + 1)],
  }]));
  const options = { start, slots: 96, runs, results, now: Date.parse(time(96 * 30)) };
  const gaps = auditSlots(options);
  assert.equal(gaps.meetsThreshold, false);
  assert.equal(gaps.maxConsecutiveMissing, 4);
  assert.equal(gaps.longestGapMinutes, 148);
  for (const i of [92, 93, 94, 95]) {
    runs.push(run(time(i * 30), i + 1));
    results.set(i + 1, { slotId: time(i * 30), finalStatus: 'passed', attempts: [attempt(i * 30 + 1)] });
  }
  options.runs = runs.filter(row => ![7, 12, 38, 70].includes(row.databaseId));
  const scattered = auditSlots(options);
  assert.equal(scattered.valid, 92);
  assert.equal(scattered.maxConsecutiveMissing, 1);
  assert.equal(scattered.longestGapMinutes, 60);
  assert.equal(scattered.meetsThreshold, true);
  assert.equal(auditSlots({ ...options, runs: options.runs.slice(1) }).meetsThreshold, false);
  assert.equal(auditSlots({ ...options, runs: [...runs, run(time(2_820), 100), run(time(2_820), 101)] }).meetsThreshold, false);
});

test('a measured transient 429 cannot override a pass or promote an unrelated failure', () => {
  const http429 = { responses: 5, stages: { add: { hits: 2, recovered: 1 } } };
  const bad = i => ({ ...failedAttempt(60 + i * 2, i, 'storefront_failure', 'unknown'), http429 });
  const runs = [run(start, 1), run(time(30), 2), run(time(60), 3, { conclusion: 'failure' })];
  const results = new Map([
    [1, { slotId: start, finalStatus: 'passed', attempts: [attempt(1, 1, { http429 })] }],
    [2, { slotId: time(30), finalStatus: 'passed', attempts: [attempt(31)] }],
    [3, { slotId: time(60), finalStatus: 'failed', attempts: [bad(1), bad(2)] }],
  ]);
  const report = auditSlots({ start, slots: 3, runs, results, now: Date.parse(time(90)) });
  assert.deepEqual(report.rows.map(r => r.status), ['passed', 'passed', 'invalid']);
  assert.equal(report.rows[1].observed429Responses, null);
  assert.equal(report.http429.completeRuns, 2);
  assert.equal(report.http429.partialOrLegacyRuns, 1);
  assert.equal(report.http429.passedWith429, 1);
  assert.equal(report.http429.affectedRuns, 2);
  assert.equal(report.http429.observedResponses, 6);
  assert.equal(report.shopify429Attempts, 3);
  assert.equal(report.http429.terminalAttempts, 0);
});

test('comparison requires the complete plan and counts the actual variable deadlines', () => {
  const min = 60_000;
  const slots = [trialStart, trialStart + 25 * min, trialStart + 50 * min, trialStart + 75 * min,
    ...Array.from({ length: 67 }, (_, i) => trialStart + (100 + 20 * i) * min)];
  assert.equal(trialSchedule({ slots }).length, 71);
  assert.throws(() => trialSchedule({ slots: slots.slice(0, -1) }), /incomplete/);
  assert.throws(() => trialSchedule({ slots: [slots[0], ...slots] }), /invalid/);
  const report = auditPeriod({ runs: [], now: trialEnd }, slots, trialEnd);
  assert.equal(report.counts.missing, 71);
  assert.equal(report.rows[0].deadline, new Date(slots[1]).toISOString());
  assert.equal(report.minimumValid, 68);
  assert.equal(report.http429.affectedPer100, null);
  const hit = { responses: 10, stages: { product: { hits: 2, recovered: 1 } } };
  const watch = watchTotals([{ complete: true, measured: 2, http429: hit }, { complete: false },
    { complete: true, measured: 1, http429: { responses: 6, stages: {} } }]);
  assert.deepEqual(watch, { runs: 3, metered: 2, affected: 1, failedOrUnreadable: 1,
    bothProducts: 1, hits: 2, per100: 50 });
  assert.equal(watchTotals([]).per100, null);
});
