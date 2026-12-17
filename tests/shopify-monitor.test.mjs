import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { advanceCheckout, checkoutSignal, freshCheckout, mergeCheckoutHistory, shopifyPrimary } from '../workers/shopify-completion.mjs';
import { observedOrders, runShopifyMonitor } from '../workers/error-monitor/shopify-monitor.mjs';
import { funnelText, signals } from '../workers/error-monitor/phase4-policy.mjs';
import { CHECKOUT_PREFIX, HUMAN_PREFIX } from '../workers/error-monitor/shopify-checkout-hours.mjs';
import { eveningSummaryAlert } from '../scripts/evening-summary-lib.mjs';

const H = 3_600_000;
const end = Date.parse('2026-12-13T10:00:00Z');
const iso = t => new Date(t).toISOString();
const hour = (t, starts = 10, completed = 4) => ({ t, sessions: 100, starts, completed });
const history = { hours: Array.from({ length: 720 }, (_, i) => hour(end + (i - 720) * H)) };
const capture = (t, starts = 10, completed = 0) => ({
  scheduledAt: iso(t), receivedAt: iso(t + 2000),
  hours: Array.from({ length: 48 }, (_, i) => hour(Math.floor(t / H) * H + (i - 48) * H,
    i >= 46 ? starts : 10, i >= 46 ? completed : 4)),
  partial: hour(Math.floor(t / H) * H, 0, 0),
});
const now = end + 5 * 60_000;
const run = (prev, t, starts, completed, orders = 1) => {
  const shot = capture(t, starts, completed);
  const signal = checkoutSignal(mergeCheckoutHistory(history, shot), Math.floor(t / H) * H, orders);
  return advanceCheckout(prev, shot, signal, t + 5000);
};

test('Shopify uses only closed hours and 28 matched historical periods including revised counts', () => {
  const merged = mergeCheckoutHistory(history, capture(now));
  assert.equal(merged.hours.length, 720);
  assert.equal(merged.hours.at(-1).t, end - H);
  assert.deepEqual(checkoutSignal(merged, end, null), { end, starts: 20, completed: 0, rate: 0,
    orders: null, baselineStarts: 10 * 2, baselineRate: 0.4, sampleDays: 28, status: 'abnormal', reason: 'rate_drop' });
  assert.equal(checkoutSignal({ hours: merged.hours.slice(-48) }, end).reason, 'weak_baseline');
  assert.equal(checkoutSignal({ hours: merged.hours.slice(0, -1) }, end).reason, 'missing_hours');
  assert.equal(run(null, now, 10, 2).status, 'normal');
});

test('only adjacent hourly lows open a rate incident, stale, quiet or missing evidence cannot clear it', () => {
  const low = run(null, now, 10, 1);
  const revision = run(low, now + H / 2, 10, 1);
  assert.equal(revision.active, false);
  assert.equal(run(low, now, 10, 1), null);
  assert.equal(run(low, now + H, 10, 1).active, false);
  const active = run(revision, now + H, 10, 1);
  assert.equal(active.active, true);
  assert.ok(shopifyPrimary(active, now + 4 * H));
  assert.equal(freshCheckout(active, now + 4 * H), false);
  assert.equal(advanceCheckout(active, capture(now + 1.5 * H), { status: 'normal', end: end + H }, now + 4 * H), null);
  const pending = run(active, now + 1.5 * H, 2, 2);
  assert.equal(pending.status, 'unknown');
  assert.equal(pending.active, true);
  assert.equal(run(pending, now + 2 * H, 10, 4).active, false);
  assert.equal(shopifyPrimary(run(null, now, 3, 0), now), false);
});

test('zero completions need independent order data and another report, not a replay', () => {
  const low = run(null, now, 4, 0, 0);
  assert.equal(low.active, false);
  assert.equal(run(low, now + H / 2, 4, 0, null).active, false);
  assert.equal(run(low, now + H / 2, 4, 0, 1).active, false);
  assert.equal(run(low, now + H / 2, 4, 0, 0).active, true);
  assert.equal(run(low, now + H / 2, 4, 1, 0).active, false);
  const last = { checkedAt: iso(now), receivedAt: iso(now - 3 * H) };
  const log = { entries: [{ at: end - 4 * H }, { at: end }] };
  assert.equal(observedOrders(last, log, end, now), 0);
  assert.equal(observedOrders(last, { entries: [] }, end, now), null);
  assert.equal(observedOrders(last, log, end, now + H), null);
  assert.equal(observedOrders({ ...last, receivedAt: iso(now - 25 * H) }, log, end, now), null);
  log.entries.push({ at: end - 2 * H });
  assert.equal(observedOrders(last, log, end, now), 1);
});

test('the daily summary separates session and event rates, and flags stale Shopify data', () => {
  const shopify = run(null, now, 10, 4);
  const options = {
    label: 'APGO MY', reportDate: '20261213', cutoffLabel: '15:00', shopify,
    counts: { begin_checkout: 40, purchase: 10 }, orders: { count: 15, lastAt: null },
    health: { monitoringOperational: true, checksPassing: true, layers: [] }, timeZone: 'Asia/Kuala_Lumpur',
  };
  const fresh = eveningSummaryAlert({ ...options, nowMs: now });
  assert.match(fresh.text, /Shopify .*16:00.*18:00.*20.*8.*40%/);
  assert.match(fresh.text, /GA4 .*25%/);
  const stale = eveningSummaryAlert({ ...options, nowMs: now + H });
  assert.match(stale.text, /Shopify 結帳資料已延遲/);
  assert.doesNotMatch(stale.text, /都在正常運行/);
  assert.equal(stale.silent, true);
  const quiet = eveningSummaryAlert({ ...options, shopify: run(null, now, 2, 0), nowMs: now });
  assert.doesNotMatch(quiet.text, /店鋪正常/);
  assert.match(quiet.text, /暫無法判斷/);
});

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('CREATE TABLE state (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT); CREATE TABLE alert_log(layer TEXT, kind TEXT, detail TEXT)');
  const env = { MONITOR_MODE: 'live', CHECKOUT_HOURS_TOKEN_APGO_MY: 'x'.repeat(40),
    TELEGRAM_BOT_TOKEN: 'test', TELEGRAM_CHAT_ID: 'test',
    DB: { prepare(sql) {
      const stmt = db.prepare(sql);
      return { bind(...params) {
        const bindings = Object.fromEntries(params.map((v, i) => ['?' + (i + 1), v]));
        return { run: () => stmt.run(bindings), first: () => stmt.get(bindings) };
      } };
    } },
  };
  const put = (key, data) => db.prepare("INSERT OR REPLACE INTO state VALUES (?, ?, 'now')").run(key, JSON.stringify(data));
  const read = () => JSON.parse(db.prepare("SELECT value FROM state WHERE key = 'apgo-my:shopify:checkout-completion'").get().value);
  const send = [];
  t.mock.method(globalThis, 'fetch', async (_, opts) => { send.push(JSON.parse(opts.body)); return Response.json({ok:true,result:{message_id:send.length}}); });
  put('apgo-my:shopify:checkout-history', history);
  const record = async (t, starts, completed) => {
    put(CHECKOUT_PREFIX + iso(t), capture(t, starts, completed));
    return runShopifyMonitor(env, t + 5000);
  };
  return { env, db, put, read, send, record };
}

test('a recent conflict in the push stream cannot support zero orders or an early review', async t => {
  const { put, record, read, send } = fixture(t);
  const last = now - 3 * H;
  put('apgo-my:orders:log', { entries: [{ at: last }] });
  put('apgo-my:orders:verification', { last, open: true, seen: now });
  for (const time of [now, now + H / 2]) {
    put('apgo-my:orders:last', { checkedAt: iso(time), receivedAt: iso(last), createdAt: iso(last) });
    await record(time, 8, 0);
    assert.equal(read().orders, null);
    assert.equal(read().review, null);
    assert.equal(read().active, false);
  }
  assert.equal(send.length, 0);
});

test('live scheduler processes each delivery once, opens once and records recovery without another notification', async t => {
  const { env, db, read, send, record } = fixture(t);
  await record(now, 10, 1);
  await record(now + H / 2, 10, 1);
  assert.equal(send.length, 0);
  await record(now + H, 10, 1);
  assert.equal(read().active, true);
  assert.equal(send.length, 1);
  assert.match(send[0].text, /結帳完成率連續偏低/);
  assert.equal((await runShopifyMonitor(env, now + H + 10_000)).status, 'unchanged');
  await runShopifyMonitor(env, now + 2 * H);
  assert.equal(read().active, true);
  assert.equal(read().status, 'unknown');
  await record(now + 2 * H, 10, 4);
  assert.equal(read().active, false);
  assert.equal(send.length, 1);
  assert.deepEqual(db.prepare('SELECT kind FROM alert_log').all().map(r => r.kind), ['business_alert', 'data_quality', 'recovery']);
});

test('missing secret or shadow mode cannot page, GA4 open incidents are not paged twice', async t => {
  const { env, put, record, send, read } = fixture(t);
  assert.equal(await runShopifyMonitor({ ...env, MONITOR_MODE: 'shadow' }, now), undefined);
  assert.equal(await runShopifyMonitor({ ...env, CHECKOUT_HOURS_TOKEN_APGO_MY: '' }, now), undefined);
  put('apgo-my:ga4:realtime:checkout_completion_drop', { active: true });
  await record(now + H / 2, 10, 1);
  await record(now + H, 10, 1);
  assert.equal(read().active, true);
  assert.deepEqual(send, []);
});

test('in observe mode a zero awaiting confirmation is recorded without sending any message',async t=>{
  const {env, put, record, read, send}=fixture(t);
  env.PHASE3_NOTIFICATIONS='observe';
  const last=now-3*H;
  put('apgo-my:orders:log',{entries:[{at:last}]});
  for(const time of [now,now+H/2]){
    put('apgo-my:orders:last',{checkedAt:iso(time),receivedAt:iso(last),createdAt:iso(last)});
    await record(time,8,0);
  }
  assert.equal(read().awaitingVerification,true);
  assert.equal(send.length,0);
  await record(now+H,10,4);
  assert.equal(read().active,false);
  assert.equal(send.length,0);
});

function humanLab(t) {
  const lab = fixture(t);
  lab.env.HUMAN_CHECKOUT_RATES = 'true';
  lab.env.PHASE5_OWNER = true;
  lab.put('apgo-my:shopify:checkout-human-history', { hours: history.hours.map(r => hour(r.t, 9, 5)) });
  function pair(time, starts, completed, allStarts = 16, allCompleted = completed, options = {}) {
    const full = capture(time, allStarts, allCompleted);
    const human = {
      scheduledAt: full.scheduledAt, receivedAt: full.receivedAt,
      hours: full.hours.map(({ t }, i) => ({
        t, humanSessions: 80, humanStarts: i < 46 ? 8 : starts, humanCompleted: i < 46 ? 4 : completed,
      })),
    };
    options.edit?.(human, full);
    const slot = iso(time - 5 * 60_000);
    lab.put(CHECKOUT_PREFIX + slot, full);
    if (!options.missing) lab.put(HUMAN_PREFIX + slot, human);
    return runShopifyMonitor(lab.env, time + 5000);
  }
  return { ...lab, pair };
}

test('human-only rates and incomplete counts keep bots out of both current and baseline figures', async t => {
  const { pair, read, send } = humanLab(t);
  await pair(now, 5, 3, 15, 3, { edit: (_, full) => { full.hours.at(-1).starts--; } });
  const s = read();
  assert.deepEqual([s.starts, s.completed, s.rate, s.incomplete, s.excludedStarts, s.allCompleted], [10, 6, .6, 4, 19, 6]);
  assert.deepEqual([s.sampleDays, s.baselineRate, s.baselineIncomplete], [28, 5/9, 8]);
  assert.equal(s.reason, 'low_sample');
  assert.match(funnelText(s), /真人 10.*60.0%.*55.6%.*未完成 4.*19/);
  await pair(now + H/2, 9, 5, 50, 6);
  assert.equal(read().status, 'normal');
  assert.equal(read().allCompleted, 12);
  assert.equal(send.length, 0);
});

test('late, legacy or inconsistent data cannot replace a pair, confirm across bases or clear a drop', async t => {
  const { pair, read, put, send } = humanLab(t);
  put('apgo-my:shopify:checkout-completion', run(null, now - H/2, 12, 1));
  assert.equal((await pair(now, 10, 1, 15, 1, {missing:true})).status,'waiting_for_human');
  await pair(now, 10, 1);
  assert.equal(read().active, false);
  assert.equal(read().reason, 'rate_drop');
  assert.equal((await pair(now, 10, 1)).status, 'unchanged');
  await pair(now + H/2, 10, 1);
  assert.equal(read().active, false);
  await pair(now + H, 10, 1);
  assert.equal(read().active, true);
  await pair(now + H*1.5, 9, 5, 16, 6, { edit: human => { delete human.hours[0].humanCompleted; } });
  assert.equal(read().reason, 'rate_drop');
  await pair(now + H*2, 9, 5, 16, 4);
  assert.equal(read().reason, 'stale');
  assert.equal(read().active, true);
  await pair(now + H*2.5, 9, 5);
  assert.equal(read().active, false);
  assert.equal(send.length, 0);
});

test('a human zero requires all-session and order agreement and two independent reports', async t => {
  const { put, pair, read, send } = humanLab(t);
  await pair(now, 10, 0);
  assert.equal(read().reason, 'missing_orders');
  const last = end - 3*H;
  put('apgo-my:orders:log', { entries: [{ at: last }] });
  for (let i=1; i<=4; i++) {
    const time = now + i * H/2;
    put('apgo-my:orders:last', { checkedAt: iso(time), receivedAt: iso(last), createdAt: iso(last) });
    await pair(time, 10, 0, 16, i === 1 ? 1 : 0, {
      edit: human => { if (i === 2) human.partial = { humanCompleted: 1 }; },
    });
    assert.equal(read().reason, i <= 2 ? 'conflicting_sales' : 'zero_with_no_orders');
    assert.equal(read().active, i === 4);
  }
  const shopify = read();
  const orderLast = { checkedAt: shopify.checkedAt, receivedAt: iso(last), createdAt: iso(last) };
  const verdict = s => signals({ shopify:s, orderLast }, Date.parse(shopify.checkedAt)).checkout.kind;
  assert.equal(verdict(shopify), 'active');
  assert.equal(verdict({ ...shopify, allCompleted: 1 }), 'unknown');
  assert.equal(send.length, 0);
});
