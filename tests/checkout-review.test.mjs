import assert from 'node:assert/strict';
import { timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import worker from '../workers/error-monitor/index.mjs';
import { observeCheckout, REVIEW_PREFIX } from '../workers/error-monitor/checkout-review.mjs';
import { HUMAN_PREFIX, CHECKOUT_PREFIX } from '../workers/error-monitor/shopify-checkout-hours.mjs';

const m = 60_000, h = 60 * m;
const end = Date.parse('2026-12-13T12:00:00Z');
const iso = t => new Date(t).toISOString();
const token = 'test-'.repeat(8);
function lab(t) {
  t.mock.method(globalThis, 'fetch', () => assert.fail('No network, including Telegram'));
  Object.defineProperty(crypto.subtle, 'timingSafeEqual', { configurable: true, value: timingSafeEqual });
  const db = new DatabaseSync(':memory:');
  t.after(() => { delete crypto.subtle.timingSafeEqual; db.close(); });
  db.exec('CREATE TABLE state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)');
  const env = {
    MONITOR_MODE: 'live', CHECKOUT_HOURS_TOKEN_APGO_MY: token,
    DB: {
      prepare(sql) {
        const statement = db.prepare(sql);
        return { bind: (...args) => {
          const params = Object.fromEntries(args.map((v, i) => ['?' + (i + 1), v]));
          return { first: () => statement.get(params), run: () => ({ meta: statement.run(params) }) };
        } };
      },
      batch: async ops => ops.map(op => op.run()),
    },
  };
  let now = end + 5 * m + 1000;
  t.mock.method(Date, 'now', () => now);
  const set = (k, v) => db.prepare("INSERT OR REPLACE INTO state VALUES (?,?, 'test')").run(k, JSON.stringify(v));
  const get = k => JSON.parse(db.prepare('SELECT value FROM state WHERE key=?').get(k)?.value ?? 'null');
  const send = (data, type = 'human', secret = token) => worker.fetch(new Request('https://worker.invalid/shopify/checkout-' + type, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + secret },
    body: JSON.stringify(data),
  }), env);
  const payload = (at, human, opts = {}) => {
    const cutoff = Math.floor(at / h) * h;
    return { scheduledAt: iso(at), rows: Array.from({ length: opts.noPartial ? 48 : 49 }, (_, i) => ({
      hour: iso(cutoff + (i - 48) * h),
      ...(human ? { humanStarts: String(opts.starts ?? 8) } : {
        sessions: '100', sessions_that_reached_checkout: '12',
        sessions_that_completed_checkout: String(i === 48 ? opts.partial ?? 0 : opts.completed ?? 0),
      }),
    })) };
  };
  const capture = async (offset, opts = {}) => {
    const at = end + offset * m;
    now = at + (opts.lag ?? 1000);
    const sales = [end - 30 * h, at - 3 * h, ...(opts.sales || [])];
    set('apgo-my:orders:last', { checkedAt: iso(now - (opts.stale ? h : 0)), createdAt: iso(Math.max(...sales)), receivedAt: iso(at - 3 * h) });
    set('apgo-my:orders:log', { entries: sales.map(at => ({ at, id: 'private' })) });
    if (!opts.skipAll) assert.equal((await send(payload(at, false, opts), 'hours')).status, 202);
    if (!opts.skipHuman) assert.equal((await send(payload(at, true, opts))).status, 202);
    now = at + (opts.delay ?? 52000);
    return observeCheckout(env);
  };
  return { set, get, send, env, payload, capture };
}

test('human endpoint is authenticated, isolated, strict, immutable and scoped for expiry', async t => {
  const { set, get, send, payload } = lab(t);
  const at = end + 5 * m, old = iso(end - 36 * 24 * h);
  set(HUMAN_PREFIX + old, {});
  set(CHECKOUT_PREFIX + old, {});
  const body = payload(at, true);
  assert.equal((await send(body, 'human', 'wrong')).status, 401);
  assert.equal((await send(body, 'hours')).status, 400);
  assert.equal((await send(payload(at, false))).status, 400);
  for (const change of [
    b => b.rows.shift(), b => b.rows.splice(3, 1), b => { b.rows[1].humanStarts = null; },
    b => { b.rows[0].id = 'private'; }, b => { b.rows[0].humanStarts = '-1'; },
    b => { b.scheduledAt = iso(end + 4 * m); }, b => { b.rows[2].hour = b.rows[1].hour; },
  ]) {
    const b = structuredClone(body);
    change(b);
    assert.equal((await send(b)).status, 400);
  }
  assert.equal((await send(body)).status, 202);
  assert.equal((await send(payload(at, true, { starts: 9 }))).status, 200);
  assert.equal(get(HUMAN_PREFIX + iso(end)).hours.length, 48);
  assert.equal(get(HUMAN_PREFIX + iso(end)).hours[47].humanStarts, 8);
  assert.equal(get(HUMAN_PREFIX + old), null);
  assert.deepEqual(get(CHECKOUT_PREFIX + old), {});
});

test('same-hour zero at 95m52s stays private, is checked once, and can be compared next day', async t => {
  const { set, get, env, capture } = lab(t);
  set('apgo-my:shopify:checkout-completion', { active: true });
  assert.equal((await capture(5)).status, 'pending');
  const b = await capture(35);
  assert.equal(b.status, 'review');
  assert.equal(b.by100, true);
  assert.equal(b.elapsedSeconds, 5752);
  assert.equal(b.first.humanStarts, 8);
  assert.equal(await observeCheckout(env), undefined);
  assert.deepEqual(get('apgo-my:shopify:checkout-completion'), { active: true });
  assert.doesNotMatch(JSON.stringify(b), /private/);
  const next = await capture(24 * 60 + 5, { completed: 2, sales: [end - h / 2] });
  assert.equal(next.dayLater.t, b.t);
  assert.equal(next.dayLater.completed, 2);
  assert.equal(next.dayLater.orders, 1);
  assert.deepEqual(get(REVIEW_PREFIX + iso(end + h / 2)), b);
});

test('missing partner can arrive on the next tick, never backdate a late review', async t => {
  const { capture, env } = lab(t);
  assert.equal((await capture(5)).status, 'pending');
  assert.equal(await capture(35, { skipHuman: true }), undefined);
  const b = await capture(35, { skipAll: true, lag: 53000, delay: 352000 });
  assert.equal(b.status, 'review');
  assert.equal(b.by100, false);
  assert.equal(await observeCheckout({ ...env, MONITOR_MODE: 'shadow' }), undefined);
});

for (const [what, first, second, expected] of [
  ['missing first report', { skipAll: true }, {}, 'missing_qualifying_first'],
  ['under eight on first report', { starts: 7 }, {}, 'missing_qualifying_first'],
  ['low human volume', {}, { starts: 7 }, 'low_human_traffic'],
  ['counts disagree', {}, { starts: 13 }, 'inconsistent_or_empty'],
  ['revised completions', {}, { completed: 1 }, 'sales_observed'],
  ['completion in open hour', {}, { partial: 1 }, 'sales_observed'],
  ['newer order', {}, { sales: [end + m] }, 'sales_observed'],
  ['order during hour', {}, { sales: [end - 2 * m] }, 'sales_observed'],
  ['expired heartbeat', {}, { stale: true }, 'insufficient_evidence'],
  ['no open hour', {}, { noPartial: true }, 'insufficient_evidence'],
  ['deliveries too close', { lag: 24 * m, delay: 25 * m }, {}, 'not_independent'],
]) {
  test('no internal review for ' + what, async t => {
    const { capture } = lab(t);
    await capture(5, first);
    const row = await capture(35, second);
    assert.equal(row.status, expected);
    assert.equal(row.by100, false);
  });
}

test('new human Flow validates consistent columns and preserves closed and partial counts separately', async t => {
  const { get, send, payload } = lab(t);
  const body = payload(end + 5*m, true);
  body.rows.forEach(r => Object.assign(r, { humanSessions:'25', humanCompleted:'4' }));
  body.rows[48].humanCompleted = '1';
  for (const change of [{humanCompleted:'9'}, {humanSessions:'7'}, {humanCompleted:undefined}, {humanCompleted:null}]) {
    const invalid = structuredClone(body);
    Object.assign(invalid.rows[3], change);
    assert.equal((await send(invalid)).status,400);
  }
  assert.equal((await send(body)).status,202);
  const report = get(HUMAN_PREFIX + iso(end));
  assert.equal(report.hours.length,48);
  assert.equal(report.hours.at(-1).humanCompleted,4);
  assert.equal(report.partial.humanCompleted,1);
});
