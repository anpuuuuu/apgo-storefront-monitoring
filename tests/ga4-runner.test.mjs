import assert from 'node:assert/strict';
import test from 'node:test';
import { propertyMinuteNow } from '../scripts/ga4-anomaly-lib.mjs';

// Run the actual entry point against an in-memory report and D1. No network
// request, including a notification, may escape this test process.
const tz = 'Asia/Kuala_Lumpur';
const half = 1_800_000;
const latest = Date.parse('2026-12-13T00:30:00+08:00');
const stamp = (ms) => propertyMinuteNow(ms, tz);
const key = (tail) => 'apgo-my:ga4:realtime:' + tail;
const incident = key('checkout_completion_drop');
const orderKey = (tail) => 'apgo-my:orders:' + tail;
const exit = Symbol('exit');
let seq = 0;
Object.assign(process.env, {
  MONITOR_MODE: 'live', MONITOR_SITE_ID: 'apgo-my', GA4_PROPERTY_ID: 'test',
  GOOGLE_OAUTH_ACCESS_TOKEN: 'test', CF_API_TOKEN: 'test', CF_ACCOUNT_ID: 'test',
  MONITOR_HEARTBEAT_TOKEN: 'test', MONITOR_WORKER_URL: 'https://worker.invalid',
  TELEGRAM_BOT_TOKEN: 'test', TELEGRAM_CHAT_ID: 'test', SIMULATE_ZERO: 'false', VALIDATE_GA4: 'false',
});

function fixture(t, lag = 6) {
  const now = latest + 4 * half + 120_000;
  const state = {
    [key('cursor')]: { windowStartMs: latest - lag * half },
    [incident]: { active: true, notified: true, consecutive: 2, alertCount: 1, firstAlertedAt: new Date(now - 86_400_000).toISOString() },
    [orderKey('last')]: { checkedAt: new Date(now).toISOString() },
    [orderKey('log')]: { entries: [] },
  };
  const out = { state, reports: [], messages: [], alerts: [], beats: [], outputs: [], missing: [], starts: 5, purchases: 2 };
  t.mock.method(Date, 'now', () => now);
  t.mock.method(console, 'log', (str) => out.outputs.push(JSON.parse(str)));
  t.mock.method(console, 'error', () => {});
  t.mock.method(process, 'exit', (code) => { assert.equal(code, 0); throw exit; });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const body = options.body && JSON.parse(options.body);
    if (url.startsWith('https://analyticsdata.googleapis.com/')) {
      if (body.limit === '1') return Response.json({ rows: out.noFrontier ? [] : [{ dimensionValues: [{ value: out.frontier || stamp(now) }] }] });
      if (url.endsWith(':runRealtimeReport')) return Response.json({ rows: [{ metricValues: [{ value: '12' }] }] });
      out.reports.push(body);
      const rows = [];
      for (let day = 0; day <= 28; day++) {
        for (let index = 0; index < 14; index++) {
          const ms = latest - day * 86_400_000 - index * half;
          if (out.missing.includes(ms)) continue;
          const counts = { page_view: 100, add_to_cart: 10, begin_checkout: day ? 5 : out.starts, purchase: day ? 2 : out.purchases };
          for (const [name, count] of Object.entries(counts)) {
            if (count) rows.push({ dimensionValues: [{ value: stamp(ms) }, { value: name }], metricValues: [{ value: String(count) }] });
          }
        }
      }
      if (out.malformed) rows[0].metricValues = [];
      return Response.json({ rows, rowCount: rows.length + (out.truncated ? 1 : 0) });
    }
    if (url.startsWith('https://api.cloudflare.com/')) {
      let results = [];
      const [k, v] = body.params;
      if (body.sql.startsWith('SELECT')) {
        if (state[k]) results = [{ value: JSON.stringify(state[k]) }];
      } else if (body.sql.startsWith('INSERT INTO state')) {
        if (out.fail === k) throw new Error('simulated write failure');
        state[k] = JSON.parse(v);
      } else if (body.sql.startsWith('INSERT INTO alert_log')) out.alerts.push(v);
      else assert.fail('unexpected database write');
      return Response.json({ success: true, result: [{ results }] });
    }
    if (url === 'https://worker.invalid/health') return Response.json({ ok: true, heartbeats: [{ layer: 'layer1' }] });
    if (url === 'https://worker.invalid/heartbeat') {
      out.beats.push(body);
      return Response.json({ ok: true });
    }
    if (url === 'https://api.telegram.org/bottest/sendMessage') {
      out.messages.push(body.text);
      return Response.json({ ok: true, result:{message_id:out.messages.length} });
    }
    assert.fail('unexpected external request');
  });
  out.run = async () => {
    try { await import('../scripts/ga4-anomaly.mjs?test=' + ++seq); }
    catch (error) { if (error !== exit) throw error; }
  };
  return out;
}

test('one report crosses midnight, advances six real slots and recovers only at the latest', async (t) => {
  const f = fixture(t);
  await f.run();
  const report = f.reports[0];
  assert.deepEqual(report.dateRanges, [{ startDate: '2026-11-14', endDate: '2026-12-13' }]);
  assert.deepEqual(report.dimensionFilter.andGroup.expressions[1].filter.inListFilter.values, ['0', '20', '21', '22', '23']);
  assert.equal(f.state[key('coverage')].windowStarts.length, 6);
  assert.equal(f.state[key('coverage')].checkedAt.length, 1);
  assert.equal(f.state[key('cursor')].windowStartMs, latest);
  assert.equal(f.state[incident].active, false);
  assert.equal(f.state[incident].detail.baseline.sample_days, 28);
  assert.deepEqual(f.alerts, ['recovery']);
  assert.equal(f.messages.length, 1);
  assert.match(f.messages[0], /23:00–01:00/);
  await f.run();
  assert.equal(f.reports.length, 1);
  assert.equal(f.messages.length, 1);
  assert.equal(f.outputs.at(-1).event, 'no_new_slot');
});

test('a late batch and a low-volume latest sample keep the alert open and silent', async (t) => {
  const f = fixture(t, 8);
  await f.run();
  assert.equal(f.state[key('cursor')].windowStartMs, latest - 2 * half);
  assert.equal(f.state[key('last')], undefined);
  assert.equal(f.state[incident].active, true);
  f.starts = 3;
  await f.run();
  assert.equal(f.state[incident].status, 'unknown');
  assert.equal(f.state[incident].active, true);
  assert.equal(f.state[incident].consecutive, 0);
  assert.equal(f.state[incident].detail.reason, 'low_volume');
  assert.equal(f.state[key('coverage')].windowStarts.length, 8);
  assert.deepEqual(f.messages, []);
  assert.deepEqual(f.alerts, []);
});

test('a delayed slot retries before advancing, missing slots never count as coverage', async (t) => {
  const f = fixture(t, 4);
  f.missing = [latest - 2 * half, latest - half];
  await f.run();
  assert.equal(f.state[key('cursor')].windowStartMs, latest - 3 * half);
  assert.equal(f.state[key('coverage')].windowStarts.length, 1);
  f.missing = [latest - half];
  await f.run();
  assert.equal(f.state[key('cursor')].windowStartMs, latest);
  assert.equal(f.state[key('coverage')].windowStarts.length, 3);
  assert.deepEqual(f.outputs.at(-1).batch.missing, [stamp(latest - half)]);
  assert.equal(f.state[incident].detail.reason, 'incomplete_window');
  assert.equal(f.state[incident].active, true);
  assert.deepEqual(f.messages, []);
  assert.deepEqual(f.alerts, ['data_quality']);
});

test('frontier and truncation failures do not move the cursor or clear an incident', async (t) => {
  const f = fixture(t);
  f.noFrontier = true;
  await f.run();
  assert.equal(f.reports.length, 0);
  f.noFrontier = false;
  f.truncated = true;
  await f.run();
  f.truncated = false;
  f.malformed = true;
  await f.run();
  assert.deepEqual(f.beats.map(b => b.status), ['error', 'error', 'error']);
  assert.equal(f.state[key('cursor')].windowStartMs, latest - 6 * half);
  assert.equal(f.state[key('coverage')], undefined);
  assert.equal(f.state[incident].active, true);
  assert.deepEqual(f.messages, []);
});

test('a write failure retries without double counting or another recovery', async (t) => {
  const f = fixture(t);
  f.fail = key('coverage');
  await assert.rejects(f.run(), /simulated write failure/);
  assert.equal(f.state[key('cursor')].windowStartMs, latest - 6 * half);
  f.fail = null;
  await f.run();
  assert.equal(f.state[key('coverage')].windowStarts.length, 6);
  assert.deepEqual(f.alerts, ['recovery']);
  assert.equal(f.messages.length, 1);
});

test('only an online order placed within the measured slot is evidence for the tracking gap', async (t) => {
  const f = fixture(t, 1);
  f.purchases = 0;
  f.state[incident] = { active: false };
  f.state[orderKey('log')].entries = [{ at: latest }, { at: latest, source: 'pos' }, { at: latest + half, source: 'web' }];
  await f.run();
  assert.equal(f.state[key('purchase_tracking_gap')].status, 'unknown');
  f.state[key('cursor')].windowStartMs -= half;
  delete f.state[key('purchase_tracking_gap')];
  f.state[orderKey('log')].entries.push({ at: latest, source: 'web' });
  await f.run();
  assert.equal(f.state[key('purchase_tracking_gap')].status, 'abnormal');
  assert.deepEqual(f.messages, []);
});

test('the sixth unresolved empty slot is one quality incident even if the newest is awaiting retry', async (t) => {
  const f = fixture(t, 2);
  f.state[key('empty')] = { consecutive: 5, windowKey: stamp(latest - 2 * half), retry: [stamp(latest - half)] };
  f.missing = [latest - half, latest];
  await f.run();
  assert.deepEqual(f.outputs.at(-1).batch.retry, [stamp(latest)]);
  assert.equal(f.messages.length, 1);
  assert.match(f.messages[0], /GA4 報表連續 6 個時段/);
  await f.run();
  assert.equal(f.messages.length, 1);
  assert.equal(f.state[key('empty')].consecutive, 7);
  assert.equal(f.state[key('coverage')].windowStarts.length, 0);
  assert.equal(f.state[incident].active, true);
  assert.equal(f.state[incident].status, 'unknown');
});

test('a wholly historical outage cannot page when the newest window is normal', async (t) => {
  const f = fixture(t);
  f.state[key('empty')] = { consecutive: 5, retry: [stamp(latest - 5 * half)] };
  f.missing = [latest - 5 * half];
  f.state[incident] = { active: false };
  await f.run();
  assert.equal(f.state[key('cursor')].windowStartMs, latest);
  assert.equal(f.state[key('empty')].consecutive, 0);
  assert.equal(f.state[key('coverage')].windowStarts.length, 5);
  assert.deepEqual(f.messages, []);
});

test('a cursor stuck for over 90 minutes surfaces a data error without a fresh business result', async (t) => {
  const f = fixture(t, 0);
  f.state[key('cursor')].checkedAt = new Date(Date.now() - 91 * 60_000).toISOString();
  await f.run();
  assert.equal(f.outputs.at(-1).event, 'no_new_slot');
  assert.equal(f.beats[0].status, 'error');
  assert.equal(f.reports.length, 0);
  assert.equal(f.state[key('last')], undefined);
  assert.deepEqual(f.messages, []);
});

test('an initial empty slot is retried even after the frontier advances without a saved cursor', async (t) => {
  const f = fixture(t);
  delete f.state[key('cursor')];
  f.frontier = stamp(Date.now() - half);
  f.missing = [latest - half];
  await f.run();
  assert.equal(f.state[key('cursor')], undefined);
  assert.deepEqual(f.state[key('empty')].retry, [stamp(latest - half)]);
  f.missing = [];
  f.frontier = stamp(Date.now());
  await f.run();
  assert.deepEqual(f.outputs.at(-1).batch.judged, [stamp(latest - half), stamp(latest)]);
});

test('a stalled frontier cannot consume unsettled slots, even after many retries', async (t) => {
  const f = fixture(t, 2);
  f.frontier = stamp(Date.now() - 14 * half);
  await f.run();
  await f.run();
  assert.equal(f.state[key('cursor')].windowStartMs, latest - 2 * half);
  assert.deepEqual(f.beats.map(b => b.status), ['error', 'error']);
  assert.equal(f.state[incident].active, true);
  assert.deepEqual(f.messages, []);
  f.frontier = stamp(Date.now());
  await f.run();
  assert.deepEqual(f.outputs.at(-1).batch.judged, [stamp(latest - half), stamp(latest)]);
});

test('fresh Shopify evidence owns the completion rule without blocking GA4 monitoring or building a second alert streak', async t => {
  const f = fixture(t);
  const now = Date.now();
  f.state['apgo-my:shopify:checkout-completion'] = { status: 'normal', scheduledAt: new Date(now - 60_000).toISOString() };
  f.state[incident] = { active: false };
  f.purchases = 0;
  await f.run();
  assert.equal(f.state[incident].detail.primary, 'shopify');
  assert.equal(f.state[incident].consecutive, 0);
  assert.equal(f.state[key('last')].checkoutCompletion.abnormal, true);
  assert.equal(f.state[key('cursor')].windowStartMs, latest);
  assert.equal(f.messages.length, 0);
});

test('a stale inactive Shopify reading lets GA4 resume, but unresolved Shopify incidents prevent a false recovery', async t => {
  const f = fixture(t);
  f.state['apgo-my:shopify:checkout-completion'] = { active: true, status: 'unknown', scheduledAt: new Date(Date.now() - 3 * half).toISOString() };
  await f.run();
  assert.equal(f.state[incident].active, true);
  assert.equal(f.state[incident].status, 'unknown');
  assert.equal(f.messages.length, 0);
  f.state['apgo-my:shopify:checkout-completion'].active = false;
  f.state[incident].windowStartMs -= half;
  f.state[incident].windowKey = 'earlier';
  f.state[key('cursor')].windowStartMs -= half;
  await f.run();
  assert.equal(f.state[incident].active, false);
  assert.equal(f.messages.length, 1);
});
