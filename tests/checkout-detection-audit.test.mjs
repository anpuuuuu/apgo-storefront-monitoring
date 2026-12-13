import test from 'node:test';
import assert from 'node:assert/strict';
import { auditCheckout } from '../scripts/checkout-detection-audit.mjs';

const h = 3_600_000;
const from = Date.parse('2026-12-01T00:00:00+08:00');
const iso = t => new Date(t).toISOString();
const at = i => from + i * h;
const base = { sessions: 100, starts: 10, completed: 5, gateways: { Blue: 3, Green: 2 } };
const hour = (i, data) => ({ t: at(i), ...base, ...data });
const history = Array.from({ length: 696 }, (_, i) => hour(i - 696));
const repeat = (n, data) => Array.from({ length: n }, () => data);
const simulate = (...rows) => auditCheckout({
  from, until: at(rows.length), hours: [...history, ...rows.map((row, i) => hour(i, row))],
}).finalReportsOnly;

test('an interruption can leave a zero-completion signal before rate confirmation', () => {
  const full = simulate(...repeat(4, { completed: 0, gateways: {} }));
  assert.equal(full.zeroCompleted[0].windowEnd, iso(at(2)));
  assert.equal(full.zeroCompleted[0].created, null);
  assert.equal(full.min12[0].windowEnd, iso(at(3)));
  assert.equal(full.gateway.length, 0);
  const partial = simulate(...repeat(4, { completed: 1 }));
  assert.equal(partial.min12.length, 1);
  assert.equal(partial.zeroCompleted.length, 0);
});

test('healthy traffic spikes, an ad pause, and sparse overnight samples do not page', () => {
  const result = simulate(...repeat(4, { sessions: 400, starts: 100, completed: 50 }),
    ...repeat(4, { sessions: 18, starts: 2, completed: 0 }));
  assert.equal(result.min12.length, 0);
  assert.equal(result.zeroCompleted.length, 0);
  assert.equal(result.measuredOutageStarts, 7);
  assert.equal(result.sensitivity.find(r => r.minStarts === 12).eligible, 4);
});

test('one missing or invalid hour cannot confirm or clear a low rate', () => {
  const low = { completed: 0 };
  for (const invalid of [{ healthy: false }, { completed: null }, { completed: 11 }, { sessions: 0 }]) {
    const broken = simulate(low, low, invalid, low, low);
    assert.deepEqual(broken.min12, []);
    const held = simulate(low, low, low, invalid, low, low, low);
    assert.equal(held.min12.length, 1);
  }
  const input = { from, until: at(5), hours: [...history, ...[0, 1, 3, 4].map(t => hour(t, low))] };
  assert.equal(auditCheckout(input).finalReportsOnly.min12.length, 0);
  assert.equal(simulate(low, low, low, {}, {}, low, low, low).min12.length, 2);
});

test('a missing major gateway is visible even with normal store totals, regardless of provider', () => {
  for (const [missing, other] of [['Blue', 'Green'], ['Green', 'Blue']]) {
    const alternative = { gateways: { [other]: 5 } };
    const result = simulate(...repeat(8, alternative));
    assert.equal(result.gateway.length, 1);
    assert.equal(result.gateway[0].key, missing);
    assert.equal(result.gateway[0].windowEnd, iso(at(missing === 'Blue' ? 2 : 3)));
    assert.equal(result.min12.length, 0);
  }
});

test('missing telemetry, manual transactions and a mere mix change cannot prove a channel gap', () => {
  for (const gateways of [null, { Green: -1 }, { manual: 50 }, { Blue: 1, Green: 25 }]) {
    assert.equal(simulate(...repeat(7, { gateways })).gateway.length, 0);
  }
  const alt = { gateways: { Green: 5 } };
  assert.equal(simulate(alt, { healthy: false }, alt).gateway.length, 0);
  assert.equal(simulate(alt, alt, {}, alt, alt).gateway.length, 2);
});

test('hourly history must precede the evaluation and never uses later traffic', () => {
  const two = repeat(2, { gateways: { Green: 7 } });
  assert.deepEqual(simulate(...two).gateway, simulate(...two, ...repeat(4, {})).gateway);
  const empty = auditCheckout({ from, until: at(3), hours: two.map((r, i) => hour(i, r)) });
  assert.equal(empty.finalReportsOnly.gateway.length, 0);
  assert.equal(empty.finalReportsOnly.min12.length, 0);
  assert.throws(() => simulate({ t: at(0) }, { t: at(0) }), /Duplicate/);
});

const obs = (run, window, seen, extra) => ({
  run, window, availableAt: iso(at(seen)), started: 15, purchased: 1, slot: { begin_checkout: 4 },
  baselineStarted: 12, baselineRate: 0.4, abnormal: true, recorded: true, ...extra,
});
const first = '202611302300-202612010100';
const second = '202611302330-202612010130';

test('use the first observable publication, separate repeated notices, align Shopify by event time', () => {
  const observations = [obs(2, first, 7), obs(1, first, 6),
    obs(3, second, 7.5, { recorded: false, abnormal: false, started: 9 })];
  const orders = [-1, -0.5, 0, 0.5].map(t => ({ t: at(t), orders: t === 0 ? 1 : 0 }));
  const result = auditCheckout({ from, until: at(2), orders, observations }).observed;
  assert.equal(result.expected, 4);
  assert.equal(result.slots, 2);
  assert.equal(result.runtimeSlots, 0);
  assert.deepEqual(result.missingStreaks, [1, 1]);
  assert.equal(result.runs, 3);
  assert.equal(result.firstReadMinutes[1], 330);
  assert.equal(result.volumeEligibleAtMost, 1);
  assert.equal(result.alerts.length, 2);
  assert.equal(result.alerts[0].created, 1);
  assert.equal(result.alerts[0].createdInLastTwoFullHours, null);
  assert.deepEqual(result.episodes, [{ first: 1, clearedAtRun: 3, belowVolume: true, stillLow: true }]);
});

test('the day boundary, insufficient order data and invalid clocks are handled explicitly', () => {
  const out = observations => auditCheckout({ from, until: at(1), observations }).observed;
  const left = obs(1, '202611302200-202612010000', 4);
  const result = out([left, obs(2, first, 7)]);
  assert.equal(result.slots, 1);
  assert.equal(result.zeroOrderEpisodes, null);
  assert.throws(() => out([obs(1, first, 0)]), /Invalid observation/);
  assert.throws(() => out([obs(1, first, 7), obs(1, first, 8)]), /repeated/);
  assert.throws(() => out([obs(1, 'bad', 7)]), /Invalid MYT/);
});

test('the zero-completion screen keeps missing orders separate from measured zero', () => {
  const hours = [hour(0, { starts: 4, completed: 0 }), hour(1, { starts: 5, completed: 0 })];
  const orders = [0, 0.5, 1, 1.5].map(t => ({ t: at(t), orders: 0 }));
  const sensitivity = series => auditCheckout({ from, until: at(2), hours, orders: series })
    .finalReportsOnly.sensitivity.find(r => r.minStarts === 8);
  assert.deepEqual(sensitivity(orders), {
    minStarts: 8, eligible: 1, zeroCompleted: 1, alsoZeroOrders: 1, ordersUnknown: 0,
  });
  assert.equal(sensitivity(orders.slice(1)).ordersUnknown, 1);
  assert.equal(sensitivity(orders.slice(1)).alsoZeroOrders, 0);
  orders[0].orders = 1;
  assert.equal(sensitivity(orders).alsoZeroOrders, 0);
  assert.equal(sensitivity(orders).ordersUnknown, 0);
});
