import assert from 'node:assert/strict';
import { withLab, at, iso, minute, cfg } from './lab.mjs';
import { runScheduledUptime } from '../../workers/error-monitor/uptime.mjs';
import { siteById, ORDER_LIMITS } from '../../workers/error-monitor/config.mjs';
import { runOrderHeartbeat } from '../../workers/error-monitor/orders.mjs';
import { runShopifyMonitor } from '../../workers/error-monitor/shopify-monitor.mjs';
import { CHECKOUT_PREFIX } from '../../workers/error-monitor/shopify-checkout-hours.mjs';
import { runCoreShoppingTick } from '../../workers/dispatcher/core-shopping.mjs';
import { runSchedulerTick } from '../../workers/dispatcher/scheduler.mjs';
import { createStorefrontClient, probeProduct } from '../checkout-probe-lib.mjs';
import { assessWatch, judgeProbe, pickHandles } from '../storefront-watch-lib.mjs';
import { coreHealthRow } from '../../workers/error-monitor/core-health.mjs';
import { auditSlots } from '../core-shopping-observation.mjs';

const shop = siteById('apgo-my');
const watch = cfg.storefront_watch;
const ok = { item_count: 1, items: [{ variant_id: 1, quantity: 1 }], total_price: 6500 };
const up = path => path === '/' ? new Response('<html>APGO</html>')
  : path === '/cart.js' ? Response.json(ok) : null;

function beats(lab, age) {
  for (const layer of shop.enabledLayers.filter(l => l !== 'layer1')) {
    lab.sql.prepare('INSERT OR REPLACE INTO monitor_heartbeats(layer,source,status,observed_at) VALUES (?,?,?,?)')
      .run('apgo-my:' + layer, 'fixture', 'ok', iso(at(lab.minute - age(layer))));
  }
}

// Run both configured URLs, real validators and the actual alert send path.
// t=0 is the last known good sample. A fault starts immediately afterwards.
async function uptime(name, pathStatus, duration = 15) {
  return withLab(async lab => {
    lab.shop = path => {
      const status = pathStatus(path, lab.minute);
      return status === 200 ? up(path) : new Response(null, { status });
    };
    const samples = [];
    for (let n = 0; n <= duration; n += 5) {
      lab.minute = n;
      beats(lab, () => 0);
      const step = await runScheduledUptime(lab.env, at(n));
      samples.push([n, ...step.samples.map(s => s.skipped ? '-' : s.status)]);
    }
    return { name, samples, messages: lab.messages, events: lab.logs().map(l => l.kind) };
  });
}

async function probe(fault) {
  const requests = [];
  let waits = 0;
  const sleep = async ms => { waits += ms; };
  const client = createStorefrontClient({
    baseUrl: 'https://shop.invalid', sleep,
    fetchImpl: async (url, init) => {
      const { pathname, origin } = new URL(url);
      assert.equal(origin, 'https://shop.invalid');
      requests.push(init.method + ' ' + pathname);
      if (pathname === '/cart/clear.js') return Response.json({});
      if (pathname === '/cart/add.js') {
        if (fault === 'limit') return new Response(null, { status: 429 });
        if (fault === 'add') return new Response(null, { status: 503 });
        return Response.json({ items: ok.items });
      }
      if (pathname === '/cart.js') return Response.json(fault === 'empty' ? { item_count: 0, items: [] } : ok);
      if (pathname === '/cart/shipping_rates.json') {
        if (fault === 'pending') return new Response(null, { status: 202 });
        return Response.json({ shipping_rates: fault === 'shipping' ? [] : [{ name: 'MY', price: '5.00' }] });
      }
      throw new Error('Unknown fixture');
    },
  });
  const product = { handle: 'canary', variants: [{ id: 1, available: true }] };
  const p = await probeProduct(client, product, cfg.investigator.address, { sleep });
  if (fault === 'limit') assert.deepEqual(requests, ['POST /cart/add.js']);
  else assert.equal(requests.at(-1), 'POST /cart/clear.js');
  return { ...judgeProbe(p), waits, requests: requests.length };
}

async function cartWatch(name, sequence) {
  const rows = [];
  let state;
  for (const [min, first, second = first] of sequence) {
    const probes = await Promise.all([probe(first), probe(second)]);
    const handles = pickHandles(['fixed', 'one', 'two'], { runIndex: state?.runIndex, recheck: state?.recheck });
    const results = probes.map((judgement, i) => ({ judgement, handle: handles[i] }));
    const step = assessWatch(state, results, at(min), watch);
    const { verdict } = step;
    rows.push({ min, handles, products: probes.map(p => p.status), status: verdict.status,
      measured: verdict.measured, waitsMs: probes.reduce((n, p) => n + p.waits, 0) + watch.pause_ms,
      alert: watch.mode === 'armed' && step.shouldAlert, recovered: step.recovered, active: step.next.active });
    state = step.next;
  }
  return { name, rows };
}

export async function heartbeatLoss(name, keepBackup, onlyLayer = null, mode = 'armed') {
  return withLab(async lab => {
    lab.env.PHASE3_NOTIFICATIONS = mode;
    lab.shop = up;
    const first = {}, coverage = [];
    if (keepBackup) lab.env.CORE_SHOPPING_HEALTH = 'observe';
    for (let n = 0; n <= 140; n += 5) {
      lab.minute = n;
      beats(lab, layer => {
        if (n >= 110 || (onlyLayer && layer !== onlyLayer)) return 0;
        if (!keepBackup) return n;
        return layer === 'watch' ? n % 20 : layer === 'layer4' ? n % 30 : layer === 'layer3' ? n % 60 : n;
      });
      // First dispatch succeeds, the next two never occur, then delivery resumes.
      if (keepBackup && [20, 110].includes(n)) {
        const slot = iso(at(n - 5));
        lab.put('core-shopping:slot:' + slot, { state: 'accepted', runId: n });
        lab.put('core-shopping:receipt:' + slot, { status: 'passed', runId: n, receivedAt: iso(at(n)) });
      }
      await runScheduledUptime(lab.env, at(n));
      if (keepBackup && n >= 45 && n % 30 === 15) {
        const row = await coreHealthRow(lab.env, at(n));
        coverage.push({ min: n - 15, status: row.reason, stale: row.stale });
      }
      for (const e of lab.logs()) first[e.kind + ':' + (e.detail.layer || 'all')] ??= n;
    }
    return { name, first, messages: lab.messages, coverage };
  });
}

export async function orderLoss(withIndependentEvidence = false, mode = 'armed') {
  return withLab(async lab => {
    lab.env.PHASE3_NOTIFICATIONS = mode;
    const last = min => {
      lab.put('orders:log', { entries: [{ at: at(min), id: 'fixture' }] });
      lab.put('orders:push', { lastReceivedAt: iso(at(min)) });
    };
    last(0);
    const first = {};
    for (let n = 0; n <= 1470; n += ORDER_LIMITS.checkMinutes) {
      lab.minute = n;
      if (n === 1470) last(n);
      if (withIndependentEvidence && n % 30 === 20) {
        lab.put('ga4:realtime:commerce', { checkedAt: iso(at(n)), starts: 6, purchases: 2, latest: at(n - 5) });
      }
      await runOrderHeartbeat(lab.env, shop, at(n));
      for (const e of lab.logs()) first[e.kind] ??= n;
    }
    return { first, messages: lab.messages };
  });
}

async function flowLoss() {
  return withLab(async lab => {
    // Start after a good delivery, then miss two scheduled reports.
    const record = min => {
      const end = at(Math.floor(min / 60) * 60);
      const hours = Array.from({ length: 48 }, (_, i) => ({
        t: end - (48 - i) * 60 * minute, sessions: 80, starts: 10, completed: 4,
      }));
      lab.sql.prepare('INSERT INTO state(key,value) VALUES (?,?)').run(CHECKOUT_PREFIX + iso(at(min - 5)),
        JSON.stringify({ hours, scheduledAt: iso(at(min)), receivedAt: iso(at(min) + 1000) }));
    };
    lab.put('shopify:checkout-history', { hours: Array.from({ length: 720 }, (_, i) => ({
      t: at((i - 720) * 60), sessions: 80, starts: 10, completed: 4,
    })) });
    const rows = [];
    for (let n = 5; n <= 100; n += 5) {
      lab.minute = n;
      if (n === 5 || n === 95) record(n);
      await runShopifyMonitor(lab.env, at(n) + 52_000);
      const state = lab.get('shopify:checkout-completion');
      if (state.reason !== rows.at(-1)?.reason) rows.push({ min: n - 5, status: state.status, reason: state.reason });
    }
    return { rows, messages: lab.messages, logs: lab.logs().map(l => l.kind) };
  });
}

// GitHub control-plane failure while the Dispatcher itself still runs.
async function githubDispatch() {
  const kv = new Map(), events = [], alerts = [];
  for (const min of [20, 25, 30]) {
    const now = at(min);
    const result = await runSchedulerTick({}, now, {
      now: () => now, sites: [{ id: shop.id, enabledLayers: ['watch'] }],
      fetchHealth: async () => ({ sites: [{ siteId: shop.id, layers: [{ layer: 'watch', ageSeconds: min * 60 }] }] }),
      kvGet: async k => kv.get(k)?.until > now ? kv.get(k).value : null,
      kvPut: async (k, value, opts) => kv.set(k, { value, until: now + opts.expirationTtl * 1000 }),
      listRuns: async () => [], dispatch: async () => {
        if (min < 30) throw new Error('GitHub workflow dispatch HTTP 504: simulated timeout');
      },
      notify: async () => alerts.push(min), log: line => events.push([min, JSON.parse(line).event]),
    }).catch(error => { assert.match(error.message, /twice consecutively/); return null; });
    if (min === 30) assert.equal(result.dispatched, 1);
  }
  return { events, alerts };
}

async function missingCore() {
  const env = { CORE_SHOPPING_DISPATCH_ENABLED: 'true' };
  const start = iso(at(15));
  const runs = [], results = new Map(), ledger = new Map();
  // Only the first tick is delivered. No GitHub native cron for this workflow.
  const tick = await runCoreShoppingTick(env, at(15), {
    now: () => at(15), log() {}, listRuns: async () => [],
    dispatch: async ({ slot_id: slot }) => {
      runs.push({ displayTitle: 'core-shopping ' + slot, conclusion: 'success', databaseId: 1, status: 'completed', updatedAt: iso(at(17)) });
      results.set(1, { slotId: slot, finalStatus: 'passed', attempts: [
        { attempt: 1, startedAt: iso(at(16)), finishedAt: iso(at(17)), status: 'passed', classification: 'ok' },
      ] });
      return 1;
    },
    ledger: { get: async s => ledger.get(s), claim: async () => true, record: async (s, v) => ledger.set(s, v) },
  });
  const audit = auditSlots({ start, slots: 3, runs, results, now: at(105) });
  const firstMiss = auditSlots({ start, slots: 96, runs, results, now: at(75) });
  // Separate 48h fixture. Four adjacent missing slots can hide inside a
  // passing total. Compare the live audit to the plan's continuity criterion.
  for (let i = 1; i < 96; i++) {
    if (i >= 45 && i < 49) continue;
    const slot = iso(at(15 + i * 30));
    runs.push({ ...runs[0], databaseId: i + 1, displayTitle: 'core-shopping ' + slot, updatedAt: iso(at(17 + i * 30)) });
    results.set(i + 1, { slotId: slot, finalStatus: 'passed', attempts: [
      { ...results.get(1).attempts[0], startedAt: iso(at(16 + i * 30)), finishedAt: iso(at(17 + i * 30)) },
    ] });
  }
  const full = auditSlots({ start, slots: 96, runs, results, now: at(15 + 96 * 30) });
  return { tick: tick.reason, slots: audit.rows.map(row => row.status), missing: audit.counts.missing,
    missingAfter60: firstMiss.counts.missing,
    clustered: { valid: full.valid, missing: full.counts.missing, longestMinutes: full.longestGapMinutes,
      consecutiveMissing: full.maxConsecutiveMissing, auditAccepted: full.meetsThreshold,
      planAccepted: full.valid >= 92 && !full.counts.duplicate && full.maxConsecutiveMissing <= 1 } };
}

export async function operations() {
  const two = fault => [[20, fault], [40, fault], [60, 'ok']];
  return {
    uptime: [
      await uptime('outage', (_, m) => m === 5 || m === 10 ? 503 : 200),
      await uptime('split-recovery', (path, m) => m === 5 || m === 10 ? 503
        : path === '/cart.js' && m === 15 ? 429 : 200, 30),
      await uptime('alternating-limits', (path, m) => m === 5 || m === 10 ? 503
        : (path === '/cart.js' && m === 15) || (path === '/' && m === 30) ? 429 : 200, 50),
      await uptime('cart', (p, m) => p === '/cart.js' && (m === 5 || m === 10) ? 503 : 200),
      await uptime('throttle', (p, m) => p === '/' && m > 0 && m < 55 ? 429 : 200, 110),
      await uptime('down-then-limited', (p, m) => p !== '/' || !m || m > 15 ? 200 : m === 15 ? 429 : 503, 30),
    ],
    watch: [
      ...await Promise.all(['ok', 'add', 'empty', 'shipping', 'limit', 'pending'].map(f => cartWatch(f, two(f)))),
      await cartWatch('one-sku', [[20, 'shipping', 'ok'], [40, 'shipping', 'ok'], [60, 'ok']]),
      await cartWatch('partial-recovery', [[20, 'shipping'], [40, 'shipping'], [60, 'ok', 'limit'], [80, 'ok']]),
      await cartWatch('unmeasured-realert', [[20, 'shipping'], [40, 'shipping'], [160, 'limit'], [180, 'ok']]),
    ],
    orders: await orderLoss(), orderMismatch: await orderLoss(true), flow: await flowLoss(),
    github: await githubDispatch(), heartbeat: await heartbeatLoss('no-runners', false),
    layer4Loss: await heartbeatLoss('no-layer4', false, 'layer4'),
    dispatcher: await heartbeatLoss('fallback-runs', true), core: await missingCore(),
  };
}
