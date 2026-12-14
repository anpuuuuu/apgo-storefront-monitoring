import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  BROKEN,
  OK,
  UNMEASURED,
  appendWatchLog,
  assessWatch,
  judgeProbe,
  judgeRun,
  nextWatchState,
  pickHandles,
  recoveryMessage,
  watchMessage,
} from '../scripts/storefront-watch-lib.mjs';

const okProbe = (overrides = {}) => ({
  handle: 'apgo-laundry',
  add: { status: 200, ok: true, error: null },
  cart: { itemCount: 1 },
  ratesStatus: 200,
  rates: [{ name: 'Standard', price: 0, currency: 'MYR' }],
  ratesError: null,
  rateLimited: false,
  error: null,
  ...overrides,
});

test('a healthy probe passes', () => {
  assert.equal(judgeProbe(okProbe()).status, OK);
});

test('a successful quote with no shipping methods is a broken store', () => {
  /* The 2026-09-15 shape. Every request returned 200 and the cart was fine;
     there was simply nothing the shopper could pick, so they could not check
     out. This is the case the whole probe exists for. */
  const judgement = judgeProbe(okProbe({ rates: [] }));
  assert.equal(judgement.status, BROKEN);
  assert.match(judgement.reasons[0], /结不了账/);
});

test('throttling is never reported as a broken store', () => {
  // 2026-09-15: a throttled runner made 7 of 8 products look dead while the
  // same probe from a home IP passed.
  assert.equal(judgeProbe(okProbe({ rateLimited: true, rates: [], ratesStatus: 429 })).status, UNMEASURED);
  assert.equal(judgeProbe(okProbe({ error: 'fetch failed' })).status, UNMEASURED);
});

test('a shipping quote still being calculated is slow, not broken', () => {
  assert.equal(judgeProbe(okProbe({ ratesStatus: 202, rates: null })).status, UNMEASURED);
});

test('a failed add and an empty cart are both broken', () => {
  assert.equal(judgeProbe(okProbe({ add: { status: 422, ok: false, error: 'sold out' } })).status, BROKEN);
  assert.equal(judgeProbe(okProbe({ cart: { itemCount: 0 } })).status, BROKEN);
});

test('a non-200 rates response is broken, a missing one is not measured', () => {
  assert.equal(judgeProbe(okProbe({ ratesStatus: 500, rates: null, ratesError: 'server error' })).status, BROKEN);
  assert.equal(judgeProbe(okProbe({ ratesStatus: null, rates: null })).status, BROKEN);
  assert.equal(judgeProbe(null).status, UNMEASURED);
});

test('unmeasured products are set aside, not counted as healthy', () => {
  const only = judgeRun([{ status: UNMEASURED }, { status: UNMEASURED }]);
  assert.equal(only.status, UNMEASURED, 'a run that measured nothing is not a pass');

  const mixed = judgeRun([{ status: UNMEASURED }, { status: BROKEN }]);
  assert.equal(mixed.status, BROKEN, 'the only product we could measure was broken');

  assert.equal(judgeRun([{ status: OK }, { status: BROKEN }]).status, 'degraded');
  assert.equal(judgeRun([{ status: OK }, { status: OK }]).status, OK);
});

test('two consecutive failures confirm, one does not', () => {
  const settings = { consecutive_failures: 2, realert_hours: 2 };
  const t0 = Date.parse('2026-09-21T10:00:00Z');
  const broken = { status: BROKEN, broken: 1, measured: 1 };

  const first = nextWatchState(null, broken, t0, settings);
  assert.equal(first.confirmed, false);
  assert.equal(first.shouldAlert, false);

  const second = nextWatchState(first.next, broken, t0 + 20 * 60_000, settings);
  assert.equal(second.confirmed, true);
  assert.equal(second.shouldAlert, true);
  assert.equal(second.next.alertCount, 1);
});

test('a run that measured nothing holds the streak instead of clearing it', () => {
  /* Otherwise a store that is broken AND throttling us would alternate
     broken / unmeasured forever and never reach two in a row. */
  const settings = { consecutive_failures: 2 };
  const t0 = Date.parse('2026-09-21T10:00:00Z');
  const first = nextWatchState(null, { status: BROKEN }, t0, settings);
  const blind = nextWatchState(first.next, { status: UNMEASURED }, t0 + 20 * 60_000, settings);
  assert.equal(blind.next.consecutive, 1, 'held, not cleared');
  assert.equal(blind.shouldAlert, false, 'and not advanced either');
  const third = nextWatchState(blind.next, { status: BROKEN }, t0 + 40 * 60_000, settings);
  assert.equal(third.shouldAlert, true);
});

test('a healthy run clears the streak and recovers an open alert', () => {
  const settings = { consecutive_failures: 2 };
  const t0 = Date.parse('2026-09-21T10:00:00Z');
  let state = nextWatchState(null, { status: BROKEN }, t0, settings);
  state = nextWatchState(state.next, { status: BROKEN }, t0 + 20 * 60_000, settings);
  assert.equal(state.next.active, true);

  const healed = nextWatchState(state.next, { status: OK, measured: 2 }, t0 + 40 * 60_000, settings);
  assert.equal(healed.next.consecutive, 0);
  assert.equal(healed.recovered, true);
  assert.equal(healed.next.active, false);
  assert.equal(healed.next.alertCount, 0);
});

test('degraded does not page unless asked to', () => {
  const t0 = Date.parse('2026-09-21T10:00:00Z');
  const degraded = { status: 'degraded', broken: 1, measured: 2 };
  let quiet = nextWatchState(null, degraded, t0, { consecutive_failures: 2 });
  quiet = nextWatchState(quiet.next, degraded, t0 + 20 * 60_000, { consecutive_failures: 2 });
  assert.equal(quiet.shouldAlert, false, 'one product of two is the investigator\'s job, not a page');

  let loud = nextWatchState(null, degraded, t0, { consecutive_failures: 2, alert_on_degraded: true });
  loud = nextWatchState(loud.next, degraded, t0 + 20 * 60_000, { consecutive_failures: 2, alert_on_degraded: true });
  assert.equal(loud.shouldAlert, true);
});

test('a confirmed alert does not repeat until the realert window passes', () => {
  const settings = { consecutive_failures: 2, realert_hours: 2 };
  const t0 = Date.parse('2026-09-21T10:00:00Z');
  const broken = { status: BROKEN };
  let state = nextWatchState(null, broken, t0, settings);
  state = nextWatchState(state.next, broken, t0 + 20 * 60_000, settings);
  assert.equal(state.shouldAlert, true);

  const soon = nextWatchState(state.next, broken, t0 + 40 * 60_000, settings);
  assert.equal(soon.shouldAlert, false, 'still broken 20 minutes later is not news');

  const later = nextWatchState(state.next, broken, t0 + 3 * 3_600_000, settings);
  assert.equal(later.shouldAlert, true);
  assert.equal(later.next.alertCount, 2);
});

test('recovery rechecks the affected products, never a substitute or a retired handle', () => {
  const result = (handle, status = OK) => ({ handle, judgement: { status } });
  const failed = [result('a', BROKEN), result('b', BROKEN)];
  const first = assessWatch(null, failed, 1);
  const open = assessWatch(first.next, failed, 2);
  assert.equal(open.shouldAlert, true);
  assert.deepEqual(pickHandles(['c', 'd'], open.next), ['a', 'b']);
  const unrelated = assessWatch(open.next, [result('a'), result('c')], 3);
  assert.equal(unrelated.recovered, false);
  assert.equal(unrelated.next.active, true);
  const short = assessWatch(open.next, [result('a')], 4);
  assert.equal(short.verdict.status, UNMEASURED);
  assert.equal(short.recovered, false);
  const partial = assessWatch(open.next, [result('a'), result('b', BROKEN)], 5);
  assert.equal(partial.recovered, false);
  assert.deepEqual(partial.next.recheck, ['a', 'b']);
  const done = assessWatch(partial.next, [result('a'), result('b')], 6);
  assert.equal(done.recovered, true);
  assert.deepEqual(done.next.recheck, []);
  const retiring = assessWatch(open.next, [result('a'), result('b', UNMEASURED)], 7, {}, ['b']);
  assert.equal(retiring.next.active, true);
  assert.deepEqual(retiring.next.recheck, ['a']);
  const changed = assessWatch(retiring.next, [result('a'), result('c')], 8);
  assert.equal(changed.next.active, false);
  assert.equal(changed.recovered, false);
  assert.equal(changed.coverageChanged, true);
});

test('handles: the canary is always probed, the rest rotate', () => {
  const all = ['canary', 'a', 'b', 'c'];
  assert.deepEqual(pickHandles(all, { canaries: 1, rotating: 1, runIndex: 0 }), ['canary', 'a']);
  assert.deepEqual(pickHandles(all, { canaries: 1, rotating: 1, runIndex: 1 }), ['canary', 'b']);
  assert.deepEqual(pickHandles(all, { canaries: 1, rotating: 1, runIndex: 3 }), ['canary', 'a'], 'wraps around');
  // A break in the storefront shows on any product, so the canary must never
  // be rotated out; a break in one product is found by the rotation.
  for (let run = 0; run < 10; run += 1) {
    assert.equal(pickHandles(all, { canaries: 1, rotating: 1, runIndex: run })[0], 'canary');
  }
});

test('handles: duplicates, blanks and short lists do not break the pick', () => {
  assert.deepEqual(pickHandles(['a', 'a', '', null, 'b'], { canaries: 1, rotating: 1 }), ['a', 'b']);
  assert.deepEqual(pickHandles(['only'], { canaries: 1, rotating: 1 }), ['only']);
  assert.deepEqual(pickHandles([], { canaries: 1, rotating: 1 }), []);
  assert.deepEqual(pickHandles(['a', 'b', 'c'], { canaries: 2, rotating: 0 }), ['a', 'b']);
});

test('the alert says what a shopper would have hit, and names the product', () => {
  const results = [
    { handle: 'apgo-laundry', title: 'APGO Laundry Salt', probe: okProbe({ rates: [] }), judgement: judgeProbe(okProbe({ rates: [] })) },
    { handle: 'apgo-mold', title: 'APGO Mold Remover', probe: okProbe(), judgement: judgeProbe(okProbe()) },
  ];
  const text = watchMessage({
    results,
    verdict: { status: BROKEN },
    alertCount: 1,
    brokenSince: new Date(Date.parse('2026-09-21T10:00:00Z')).toISOString(),
    nowMs: Date.parse('2026-09-21T10:40:00Z'),
    siteLabel: 'APGO MY',
    runUrl: 'https://example.test/run',
  });
  assert.match(text, /APGO Laundry Salt/);
  assert.match(text, /结不了账/);
  assert.match(text, /已持续约 40 分钟/);
  // The message has to say the probe never checks out, because someone will
  // eventually ask whether the monitor is placing orders.
  assert.match(text, /不会打开结账页或付款/);
  assert.match(text, /example\.test\/run/);
});

test('recovery names how long it was broken', () => {
  const results = [{ handle: 'h', title: 'APGO Laundry Salt', probe: okProbe(), judgement: judgeProbe(okProbe()) }];
  const text = recoveryMessage({
    results,
    brokenSince: new Date(Date.parse('2026-09-21T10:00:00Z')).toISOString(),
    nowMs: Date.parse('2026-09-21T11:00:00Z'),
  });
  assert.match(text, /又能结账了/);
  assert.match(text, /60 分钟/);
});

test('the watch was armed on evidence, and the probe address is the investigator one', async () => {
  const config = JSON.parse(await readFile(new URL('../config/alerts-config.json', import.meta.url), 'utf8'));
  const watch = config.storefront_watch;
  // Armed 2026-10-15 after 24 days and 1,759 observed runs without one
  // confirmed failure: arm it on evidence, not on the day it was written.
  if (watch.mode === 'armed') {
    const observedDays = (Date.parse(watch.armed_since) - Date.parse(watch.observe_since)) / 86_400_000;
    assert.ok(observedDays >= 14, `armed after only ${observedDays} days in observe`);
  } else {
    assert.equal(watch.mode, 'observe');
  }
  assert.equal(watch.consecutive_failures, 2);
  // It shares the investigator's address rather than defining a second one:
  // two postcodes drifting apart would make the two probes disagree.
  assert.ok(config.investigator.address.zip, 'the watch reads investigator.address');
});

test('the site catalog lets the watch write a heartbeat', async () => {
  /* The heartbeat endpoint rejects any layer the site does not declare, so
     without this the watch runs, passes, and silently reports nothing --
     and the Dispatcher never schedules it. */
  const catalog = await readFile(new URL('../workers/site-catalog.generated.mjs', import.meta.url), 'utf8');
  assert.match(catalog, /"watch"/);
});

test('the rolling log keeps a window-sized history and drops the rest', () => {
  /* Layer 4 judges a slot that closed up to 2.5 hours ago, so the log has to
     reach back further than that; 12 hours does, without growing forever. */
  const hour = 3_600_000;
  const now = Date.parse('2026-09-24T12:00:00Z');
  let log = null;
  for (let i = 40; i >= 0; i -= 1) {
    log = appendWatchLog(log, { at: now - i * 20 * 60_000, status: 'ok' });
  }
  assert.ok(log.entries.length > 7, 'must still cover a window from 2.5 hours ago');
  assert.equal(log.entries.at(-1).at, now);
  assert.ok(log.entries.every((row) => now - row.at <= 12 * hour));

  // An entry older than the cap is dropped, not kept forever.
  const withAncient = appendWatchLog({ entries: [{ at: now - 30 * hour, status: 'broken' }] }, { at: now, status: 'ok' });
  assert.deepEqual(withAncient.entries.map((row) => row.status), ['ok']);
});

test('the log tolerates junk rather than throwing inside a monitor', () => {
  const now = Date.parse('2026-09-24T12:00:00Z');
  const log = appendWatchLog({ entries: [{ at: 'nonsense' }, null, { status: 'ok' }] }, { at: now, status: 'ok' });
  assert.deepEqual(log.entries, [{ at: now, status: 'ok' }]);
  assert.deepEqual(appendWatchLog(undefined, { at: now, status: 'ok' }).entries.length, 1);
});
