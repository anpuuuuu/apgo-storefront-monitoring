import assert from 'node:assert/strict';
import test from 'node:test';
import { timingSafeEqual } from 'node:crypto';
import { reportResult, coreReceipt } from '../scripts/report-core-result.mjs';
import { checkCoreHealth, coreHealthRow } from '../workers/error-monitor/core-health.mjs';
import { runScheduledUptime } from '../workers/error-monitor/uptime.mjs';
import worker from '../workers/error-monitor/index.mjs';
import { sampleRecentCommerce } from '../scripts/recent-commerce.mjs';
import { hourlyReview, evaluateCheckout, recentCommerce } from '../workers/shopify-completion.mjs';
import { operations, heartbeatLoss, orderLoss } from '../scripts/phase3/operations.mjs';
import { payments, sensitivity } from '../scripts/phase3/payments.mjs';
import { auditCadence, auditEarlyFlow, auditExposure } from '../scripts/phase3/timing.mjs';
import { analytics } from '../scripts/phase3/ga4.mjs';
import { base, hour, half, withLab } from '../scripts/phase3/lab.mjs';

// Assert working protections and the integrity of the fixtures. Observed
// misses are reported separately so that fixing one does not fail CI.
test('the lab blocks unknown requests and restores process state, even on error', async () => {
  const before = { Date, fetch, exit: process.exit, log: console.log, token: process.env.TELEGRAM_BOT_TOKEN };
  await assert.rejects(withLab(async () => {
    await assert.rejects(withLab(async () => {}), /serially/);
    await fetch('https://unexpected.invalid/');
  }), /No outbound access/);
  assert.deepEqual({ Date, fetch, exit: process.exit, log: console.log, token: process.env.TELEGRAM_BOT_TOKEN }, before);
});

test('the scheduled MY heartbeat retires old homepage state without a recovery or extra fetch', async () => {
  await withLab(async lab => {
    lab.put('layer1:affected',{ ids:['apgo-my:homepage'], notified:true });
    const calls=[];
    lab.shop = path => { calls.push(path); return Response.json({item_count:0,items:[]}); };
    for (const layer of ['layer2','layer3','layer4','watch']) {
      lab.sql.prepare('INSERT INTO monitor_heartbeats(layer,source,observed_at) VALUES (?,?,?)')
        .run('apgo-my:'+layer,'test',new Date().toISOString());
    }
    const tick = await runScheduledUptime(lab.env,Date.now());
    assert.deepEqual(calls,['/cart.js']);
    assert.equal(tick.samples[0].ok,true);
    assert.deepEqual(lab.get('layer1:affected'),{ids:[],notified:false});
    const heartbeat=lab.sql.prepare("SELECT detail FROM monitor_heartbeats WHERE layer='apgo-my:layer1'").get();
    assert.deepEqual(JSON.parse(heartbeat.detail).samples.map(s=>s.id),['apgo-my:cart-api']);
    assert.deepEqual(lab.messages,[]);
  });
});

test('outages, storefront probes and scheduler failures remain separate observations', async () => {
  const { uptime, watch, orders, orderMismatch, flow, github, heartbeat, layer4Loss, dispatcher, core } = await operations();
  const byName = rows => Object.fromEntries(rows.map(r => [r.name, r]));
  const u = byName(uptime);
  for (const name of ['outage', 'cart']) {
    assert.equal(u[name].messages[0].min, 10);
    assert.equal(u[name].messages.at(-1).min, 15);
    assert.ok(u[name].events.includes('down') && u[name].events.includes('recovery'));
  }
  assert.deepEqual(u.outage.messages.map(m => [m.min, m.silent]), [[10, false], [15, true]]);
  assert.ok(u.outage.samples.every(row => row.length === 2), 'one MY target per slot');
  assert.deepEqual(u['repeated-limits'].messages.map(m => [m.min, m.silent]), [[10, false], [60, true]]);
  assert.equal(u.throttle.events.includes('down'), false);
  assert.deepEqual(u.throttle.samples.filter(s => s[1] === 429).map(s => s[0]), [5, 20, 50]);
  assert.equal(u['down-then-limited'].messages.some(m => m.min === 15 && m.silent), false);
  const w = byName(watch);
  for (const name of ['add', 'empty', 'shipping']) {
    assert.deepEqual(w[name].rows.map(r => r.alert), [false, true, false]);
    assert.equal(w[name].rows[2].recovered, true);
  }
  for (const name of ['ok', 'limit', 'pending', 'one-sku']) {
    assert.ok(w[name].rows.every(r => !r.alert && !r.recovered));
  }
  assert.ok(w['partial-recovery'].rows.every(r => r.handles.join('/') === 'fixed/one'));
  assert.deepEqual(w.ok.rows[1].handles, ['fixed', 'two']);
  assert.deepEqual(w['partial-recovery'].rows.map(r => r.measured), [2, 2, 1, 2]);
  assert.equal(w['unmeasured-realert'].rows[2].measured, 0);
  assert.deepEqual(w['partial-recovery'].rows.map(r => r.recovered), [false, false, false, true]);
  assert.deepEqual(w['unmeasured-realert'].rows.map(r => r.alert), [false, true, false, false]);
  assert.deepEqual(u['down-then-limited'].messages.map(m => m.min), [10, 30]);
  assert.ok(orders.first.orders_push_stale < orders.first.orders_recovery);
  assert.equal(orderMismatch.first.orders_push_disagree, 50);
  assert.equal(orderMismatch.first.orders_gap, undefined);
  assert.equal(orderMismatch.first.orders_push_resumed, 1470);
  assert.equal(orderMismatch.messages.length, 1);
  assert.equal(orderMismatch.messages[0].silent, true);
  assert.deepEqual(flow.rows.map(r => r.status), ['normal', 'unknown', 'normal']);
  assert.deepEqual(github.alerts, [25]);
  assert.ok(heartbeat.first['blind_open:all'] < heartbeat.first['blind_close:all']);
  assert.ok(heartbeat.first['blind_open:all'] <= 60);
  assert.equal(layer4Loss.first['blind_open:all'], 60);
  assert.equal(layer4Loss.first['blind_close:all'], 110);
  assert.equal(dispatcher.first['core_gap:all'], 75);
  assert.equal(dispatcher.first['core_resumed:all'], 135);
  assert.deepEqual(dispatcher.coverage.map(c => c.status), ['passed', 'no_dispatch_record', 'no_dispatch_record', 'passed']);
  assert.deepEqual(dispatcher.messages, []);
  assert.equal(core.tick, 'dispatched');
  assert.equal(core.missingAfter60, 1);
  assert.deepEqual(core.slots, ['passed', 'missing', 'missing']);
  assert.equal(core.clustered.valid, 92);
  assert.equal(core.clustered.consecutiveMissing, 4);
  assert.equal(core.clustered.longestMinutes, 150);
  assert.equal(core.clustered.planAccepted, false);
  assert.equal(core.clustered.auditAccepted, false);
});

test('checkout confirmation, delayed data, limited volume and channel-only exposure', async () => {
  const { scenarios, nextCron, diagnosticOnly } = await payments();
  for (const [i, row] of nextCron.entries()) {
    const reference = scenarios[i];
    assert.equal(row.name, reference.name);
    for (const field of ['reviews', 'alerts', 'checks']) {
      assert.deepEqual(row[field], reference[field].map(min => min + 4), row.name + '/' + field);
    }
    for (const field of ['detected', 'closed']) {
      assert.equal(row[field], reference[field] === null ? null : reference[field] + 4);
    }
  }
  const s = Object.fromEntries(scenarios.map(r => [r.name, r]));
  for (const name of ['stop', 'partial', 'unavailable-orders']) {
    const row = s[name];
    assert.equal(row.alerts.length, 1);
    assert.equal(row.alerts[0], 186);
    assert.ok(row.detected > 0 && row.detected <= 186);
    assert.ok(row.closed > 240 && row.closed <= 306);
  }
  for (const name of ['promotion', 'ads-paused', 'revision']) assert.deepEqual(s[name].alerts, []);
  assert.equal(s['one-hour-stop'].scenarioMinutes, 60);
  assert.equal(s['two-hour-stop'].scenarioMinutes, 120);
  for (const name of ['one-hour-stop', 'two-hour-stop', 'stop', 'stop-realtime']) assert.equal(s[name].reviewed, 96);
  assert.equal(s['unavailable-orders'].reviewed, null);
  assert.equal(s['two-hour-stop'].detected, 156);
  assert.deepEqual(s['two-hour-stop'].alerts, []);
  assert.equal(s['stop-realtime'].detected, 156);
  assert.equal(s.stop.detected, 156);
  assert.deepEqual(s.stop.checks, [156]);
  assert.deepEqual(s['stop-realtime'].alerts, [156]);
  assert.deepEqual(s['dual-lag'].checks, [156]);
  assert.deepEqual(s['dual-lag'].alerts, []);
  assert.deepEqual(s['dual-lag-realtime'].alerts, []);
  assert.equal(s['dual-lag-realtime'].reviewed, null);
  assert.ok(s['dual-lag-realtime'].transitions.some(r => r.reason === 'conflicting_sales'));
  assert.ok(s['quiet-stop'].transitions.some(t => t.reason === 'low_sample'));
  assert.ok(s['dual-lag'].transitions.at(-1).status === 'normal');
  assert.equal(s.channel.transitions.at(-1).active, false);
  assert.equal(diagnosticOnly.attemptsAvailable, false);
  assert.ok(diagnosticOnly.firstCandidateMinutes > 0 && diagnosticOnly.firstCandidateMinutes <= 480);
});

test('GA4 uses separate stale, incomplete, delayed and failed-request cases', async () => {
  const rows = await analytics();
  const [fast, slow, ads, fallback, gap, stuck, missing, http] = rows;
  assert.deepEqual(rows.map(r => r.name), ['button', 'button', 'ads', 'payment', 'gap', 'stuck', 'missing', 'http']);
  assert.equal(slow.messages[0].min - fast.messages[0].min, slow.lag);
  assert.ok(fallback.rules.some(([kind, rule]) => kind === 'business_alert' && rule === 'checkout_completion_drop'));
  assert.ok(ads.samples.some(s => s.judged.length > 0));
  assert.deepEqual(ads.messages, []);
  assert.equal(gap.recent.purchases, 1);
  assert.equal(ads.recent.unavailable, true);
  assert.equal(fast.recent.unavailable, true);
  assert.equal(stuck.samples.find(row => row.status === 'error').min, 60);
  assert.ok(gap.samples[0].retry.length && gap.samples[1].missing.length);
  assert.deepEqual(gap.messages, []);
  assert.equal(stuck.samples.at(-2).status, 'error');
  assert.equal(stuck.samples.at(-1).judged.length, 5);
  assert.deepEqual(missing.samples.map(s => s.status), ['error', 'error', 'ok']);
  assert.deepEqual(http.samples.slice(0, 2).map(s => s.notify), [false, true]);
});

test('historical study excludes truncated horizons, deduplicates early candidates and rejects missing coverage', () => {
  const history = {
    from: base, until: base + 10 * hour,
    hours: Array.from({ length: 28 * 24 + 11 }, (_, i) => ({
      t: base + (i - 28 * 24 - 1) * hour, sessions: 80, starts: 10, completed: 4,
    })),
    orders: Array.from({ length: 22 }, (_, i) => ({ t: base + (i - 2) * half, orders: 2 })),
  };
  const report = sensitivity(history);
  assert.equal(report.all.starts, 5);
  assert.deepEqual(report.control, { hours: 5, eligible: 5, reviews: 0, followedBySales: 0 });
  assert.equal(report.all.by180, 5);
  assert.equal(report.withReviews.by100, 5);
  assert.equal(report.withReviews.by120, 5);
  assert.equal(report.urgentOnly.by100, 0);
  assert.equal(report.withoutRealtime.by180, 5);
  assert.equal(report.urgentOnly.by180, 0);
  assert.equal(report.withoutRealtime.by360, 5);
  assert.equal(report.atLeastEight.starts, 5);
  assert.equal(report.oneHour.find(row => row.minStarts === 8).combinedBy120, 5);
  assert.ok(report.oneHour.every(row => !row.observedZero));
  const reviewTraffic = history.hours.slice(-10).map(({ t }) => ({ t, starts: 7 }));
  const split = sensitivity(history, { reviewTraffic });
  assert.equal(split.withReviews.by100, 0);
  assert.equal(split.withReviews.by120, 0);
  assert.deepEqual(split.withoutRealtime, report.withoutRealtime);
  assert.deepEqual(split.urgentOnly, report.urgentOnly);
  assert.throws(() => sensitivity(history, { reviewTraffic: reviewTraffic.slice(1) }), /review exposure/);
  assert.throws(() => sensitivity(history, { reviewTraffic: [...reviewTraffic, reviewTraffic[0]] }), /Duplicate/);
  for (const row of history.hours.filter(h => h.t >= base - hour)) row.completed = 0;
  for (const row of history.orders) row.orders = 0;
  const check = sensitivity(history);
  assert.deepEqual(check.control, { hours: 5, eligible: 5, reviews: 5, followedBySales: 0 });
  const zero = check.oneHour.find(row => row.minStarts === 8);
  assert.equal(zero.combinedBy120, 5);
  assert.equal(zero.observedZero, 5);
  assert.equal(zero.zeroClusters, 1);
  assert.equal(zero.additional, 0);
  assert.throws(() => sensitivity({ ...history, hours: history.hours.slice(1) }), /exposure/);
  assert.throws(() => sensitivity({ ...history, orders: history.orders.slice(1) }), /order coverage/);
});

test('only the matching dispatch can fill a core slot and manual or missing runs cannot hide gaps', async t => {
  Object.defineProperty(crypto.subtle, 'timingSafeEqual', { configurable: true, value: timingSafeEqual });
  t.after(() => { delete crypto.subtle.timingSafeEqual; });
  await withLab(async lab => {
    const stamp = min => new Date(base + min * 60_000).toISOString();
    const slot = stamp(15);
    const env = { ...lab.env, CORE_SHOPPING_HEALTH: 'observe', MONITOR_HEARTBEAT_TOKEN: 'test',
      MONITOR_WORKER_URL: 'https://worker.invalid', MONITOR_SLOT_ID: slot, GITHUB_RUN_ID: '81',
      GITHUB_RUN_ATTEMPT: '1', GITHUB_REF: 'refs/heads/main', CORE_STEP_OUTCOME: 'success' };
    const result = { slotId: slot, finalStatus: 'passed', attempts: [
      { status: 'passed', classification: 'ok', startedAt: stamp(16), finishedAt: stamp(17), attempt: 1 },
    ] };
    const send = (url, opts) => worker.fetch(new Request(url, opts), env);
    await checkCoreHealth(env, base);
    lab.minute = 20;
    assert.deepEqual(coreReceipt(result, env), { slot, runId: 81, status: 'passed' });
    assert.equal(coreReceipt(null, env).status, 'invalid');
    assert.equal(coreReceipt(result, { ...env, GITHUB_RUN_ATTEMPT: '2' }).status, 'duplicate');
    assert.equal(coreReceipt(result, { ...env, CORE_STEP_OUTCOME: 'failure' }).status, 'invalid');
    await reportResult(result, { ...env, MONITOR_SLOT_ID: '' }, () => assert.fail('manual'));
    await assert.rejects(reportResult(result, env, send), /409/);
    lab.put('core-shopping:slot:' + slot, { state: 'accepted', runId: 81 });
    await assert.rejects(reportResult(result, { ...env, MONITOR_HEARTBEAT_TOKEN: 'wrong' }, send), /401/);
    await assert.rejects(reportResult(result, { ...env, GITHUB_RUN_ID: '82' }, send), /409/);
    await reportResult(result, env, send);
    await reportResult(null, env, send);
    lab.minute = 45;
    await checkCoreHealth(env, Date.now());
    assert.equal((await coreHealthRow(env, Date.now())).reason, 'passed');
    const health = async () => (await worker.fetch(new Request('https://worker.invalid/health'), env)).json();
    assert.equal((await health()).sites[0].layers.at(-1).status, 'ok');
    lab.put('core-shopping:slot:' + stamp(45), { state: 'accepted', runId: 82 });
    lab.minute = 75;
    await checkCoreHealth(env, Date.now());
    assert.equal((await health()).sites[0].layers.at(-1).reason, 'no_result');
    lab.minute = 105;
    lab.put('core-shopping:slot:' + stamp(75), { state: 'unconfirmed' });
    await checkCoreHealth(env, Date.now());
    assert.equal((await coreHealthRow(env, Date.now())).reason, 'dispatch_unconfirmed');
    for (const [i, status] of ['late', 'invalid', 'shopify_429', 'storefront_failure'].entries()) {
      const key = stamp(105 + i * 30);
      lab.put('core-shopping:slot:' + key, { state: 'accepted', runId: 83 + i });
      lab.put('core-shopping:receipt:' + key, { status, runId: 83 + i, receivedAt: stamp(106 + i * 30) });
      lab.minute += 30;
      await checkCoreHealth(env, Date.now());
      const row = await coreHealthRow(env, Date.now());
      assert.equal(row.reason, status);
      assert.equal(row.stale, status !== 'storefront_failure');
      if (!row.stale) assert.equal(row.status, 'error');
    }
    assert.equal((await coreHealthRow(env, Date.now() + hour)).reason, 'check_overdue');
    assert.equal(lab.logs().filter(r => r.kind === 'core_resumed').length, 1);
    assert.deepEqual(lab.messages, []);
  });
});

test('review needs two timely, independent deliveries, a closed hour, 8 starts and measured zero orders', () => {
  const iso = t => new Date(t).toISOString();
  const read = (min, starts = 8, completed = 0, arrival = min) => ({
    scheduledAt: iso(base + min * 60_000), receivedAt: iso(base + arrival * 60_000),
    hours: [{ t: base - hour, starts, completed, sessions: 120 }],
  });
  const first = hourlyReview(null, read(5), 0, base + 6 * 60_000);
  const now = base + 36 * 60_000;
  assert.equal(first.status, 'pending');
  assert.equal(hourlyReview(first, read(35), 0, now).status, 'review');
  assert.equal(hourlyReview(first, read(5), 0, now).status, 'pending');
  assert.equal(hourlyReview(first, read(35, 7), 0, now), null);
  assert.equal(hourlyReview(first, read(35, 10, 1), 0, now), null);
  assert.equal(hourlyReview(first, read(35), 1, now), null);
  assert.equal(hourlyReview(first, read(35), null, now), null);
  assert.equal(hourlyReview(first, read(35), 0, now + hour), null);
  assert.equal(hourlyReview(first, read(65), 0, now + hour), null);
  const delayed = hourlyReview(null, read(5, 8, 0, 29), 0, now);
  assert.equal(hourlyReview(delayed, read(35), 0, now).status, 'pending');
});

test('recent events stay separate from settled data and cannot prove a recovery', async () => {
  const row = (event, ago, count) => ({
    dimensionValues: [{ value: event }, { value: ago }], metricValues: [{ value: String(count) }],
  });
  const sample = (rows, extra) => sampleRecentCommerce(async (method, body) => {
    assert.equal(method, 'runRealtimeReport');
    assert.deepEqual(body.dimensions.map(d => d.name), ['eventName', 'minutesAgo']);
    return { rowCount: rows.length, rows, ...extra };
  }, base);
  const good = await sample([row('purchase', '05', 1), row('begin_checkout', '12', 5)]);
  assert.equal(recentCommerce(good, base, base - hour), 'purchase');
  assert.equal(recentCommerce(good, base + hour, base - hour), 'unknown');
  assert.equal(recentCommerce(good, base, base), 'unknown');
  assert.equal(await sample([]), null);
  assert.equal(await sample([row('purchase', '00', 1)]), null);
  assert.equal(await sample([row('begin_checkout', '12', 5)], { rowCount: 2 }), null);
  assert.equal(await sample([row('begin_checkout', '12', 5)], { metadata: { subjectToThresholding: true } }), null);
  assert.equal(recentCommerce(await sample([row('begin_checkout', '12', 2)]), base, base - hour), 'unknown');
  assert.equal(recentCommerce(await sample([row('begin_checkout', '12', 5)]), base, base - hour),
    'activity_without_purchase');
  const s = { status: 'abnormal', reason: 'zero_with_no_orders', end: base, starts: 12, completed: 0, orders: 0 };
  const snap = { scheduledAt: new Date(base).toISOString(), receivedAt: new Date(base).toISOString() };
  const previous = { ...s, active: true, openedAt: new Date(base - hour).toISOString(),
    scheduledAt: new Date(base - half).toISOString(), receivedAt: new Date(base - half).toISOString() };
  for (const evidence of [{ recent: good }, { newerOrder: true }]) {
    const next = evaluateCheckout(previous, snap, s, base, evidence);
    assert.equal(next.reason, 'conflicting_sales');
    assert.equal(next.active, true);
  }
  const pending = { ...previous, end: base - hour, awaitingVerification: true };
  assert.equal(evaluateCheckout(pending, snap, s, base).awaitingVerification, false);
  for (const changed of [{ status: 'unknown' }, { end: base - 2 * hour },
    { scheduledAt: new Date(base - hour).toISOString() }, { receivedAt: new Date(base - 60_000).toISOString() }]) {
    const next = evaluateCheckout({ ...pending, ...changed }, snap, s, base);
    assert.equal(next.active, true);
    assert.equal(next.awaitingVerification, true);
  }
  assert.equal(evaluateCheckout(previous, { ...snap, partial: { completed: 1 } }, s, base).status, 'unknown');
});

test('cadence study counts co-dispatch, observed execution and shifted time separately', () => {
  const iso = min => new Date(base + min * 60_000).toISOString();
  const input = { from: base, until: base + 2 * hour,
    watches: [-5, 15, 35, 55, 75, 95, 115].map(t => ({ createdAt: iso(t + .5), updatedAt: iso(t + 1.2) })),
    core: [{ slot: base + 15 * 60_000, start: base + 16 * 60_000, finish: base + 16.5 * 60_000 }],
    batches: [{ start: base, finish: base + 60_000 }] };
  const study = auditCadence(input);
  assert.deepEqual(study.actual, { slots: 1, sameTick: 1, watchOverlap: 1, batchOverlap: 0 });
  const fixed = study.candidates.find(v => !v.stagger && v.step === 20 && v.offset === 15);
  const moved = study.candidates.at(-1);
  assert.equal(fixed.simultaneous, 6);
  assert.equal(moved.simultaneous, 0);
  assert.equal(moved.deferred, 1);
  assert.equal(moved.minGap, 20);
  assert.equal(moved.slots, 5);
  assert.throws(() => auditCadence({ ...input, watches: input.watches.slice(1) }), /prior completed/);
  assert.throws(() => auditCadence({ ...input, core: [...input.core, input.core[0]] }), /Duplicate/);
});

test('Flow audit uses the next available cron, does not infer a second capture or next-day truth', () => {
  const t = minute => base + minute * 60_000;
  const snap = (min, completed, lag = 1000) => ({
    scheduledAt: new Date(t(min)).toISOString(), receivedAt: new Date(t(min) + lag).toISOString(),
    hours: Array.from({ length: 48 }, (_, i) => ({
      t: base + (i - 48 + Math.floor(min / 60)) * hour, sessions: 80, starts: 12, completed,
    })),
  });
  const plan = { from: base, asOf: t(41), snapshots: [snap(5, 1), snap(35, 2)],
    ticks: [t(5) + 52_000, t(35) + 52_000, t(40) + 52_000] };
  const inTime = auditEarlyFlow(plan);
  assert.equal(inTime.timingBy100, 1);
  assert.equal(inTime.comparisons[0].injectedSeconds, 5752);
  assert.equal(inTime.revised, 1);
  assert.equal(inTime.zeroPairs, 0);
  assert.equal(inTime.references, 0);
  const late = auditEarlyFlow({ ...plan, snapshots: [snap(5, 0), snap(35, 2, 53_000)] });
  assert.equal(late.lateZero, 1);
  assert.equal(late.timingEligible, 1);
  assert.equal(late.timingBy100, 0);
  const early = auditEarlyFlow({ ...plan, asOf: t(35) });
  assert.equal(early.delivered, 1);
  assert.equal(early.pairs, 0);
  assert.equal(early.timingEligible, 0);
  const incomplete = auditEarlyFlow({ ...plan, ticks: [t(40)] });
  assert.equal(incomplete.pairs, 1);
  assert.equal(incomplete.timingEligible, 0);
  const nextDay = auditEarlyFlow({ ...plan, asOf: t(24 * 60 + 6),
    snapshots: [snap(5, 0), snap(35, 0), snap(24 * 60 + 5, 1)] });
  assert.equal(nextDay.zeroPairsWithReference, 1);
  assert.equal(nextDay.zeroAfterSecond, 1);
  assert.throws(() => auditEarlyFlow({ ...plan, snapshots: [snap(5, 0), snap(5, 0)] }), /Duplicate/);
  assert.throws(() => auditEarlyFlow({ ...plan, snapshots: [snap(10, 0)] }), /Expected/);
});

test('human starts filter reviews without discarding a completion, or inferring a missing order count', () => {
  const row = (starts, completed = 0) => ({ t: base, sessions: starts + 1, starts, completed });
  const input = { all: [{ ...row(12), sessions: 14 }], human: [row(4)], bots: [row(8)],
    orders: [{ t: base, orders: 0 }, { t: base + half, orders: 0 }] };
  const study = auditExposure(input);
  assert.equal(study.thresholds[0].zeroNoOrders, 1);
  assert.equal(study.thresholds.at(-1).eligible, 0);
  assert.equal(study.priorReviewHours.length, 1);
  assert.equal(auditExposure({ ...input, orders: input.orders.slice(1) }).thresholds[0].zeroNoOrders, null);
  assert.throws(() => auditExposure({ ...input, bots: [row(7)] }), /Segment/);
  const paid = auditExposure({ ...input, all: [{ ...row(12, 1), sessions: 14 }], human: [row(10)], bots: [row(2, 1)] });
  assert.equal(paid.thresholds.at(-1).zeroNoOrders, 0);
  assert.equal(paid.botSalesHours, 1);
});

test('observe records early heartbeat and push discrepancies without sending a message or orphan recovery',async()=>{
  const silent=await heartbeatLoss('quiet-layer4',false,'layer4','observe');
  assert.equal(silent.first['preview_blind_open:all'],60);
  assert.equal(silent.first['preview_blind_close:all'],110);
  assert.deepEqual(silent.messages,[]);
  const legacy=await heartbeatLoss('late-watch',false,'watch','observe');
  assert.equal(legacy.first['preview_blind_open:all'],60);
  assert.deepEqual(legacy.messages.map(m=>m.min),[95,110]);
  const mismatch=await orderLoss(true,'observe');
  assert.equal(mismatch.first.orders_push_disagree,50);
  assert.deepEqual(mismatch.messages,[]);
});
