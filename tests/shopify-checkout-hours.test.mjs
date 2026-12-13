import assert from 'node:assert/strict';
import { timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { auditCheckoutLag } from '../scripts/shopify-checkout-lag.mjs';
import worker from '../workers/error-monitor/index.mjs';
import { CHECKOUT_PREFIX, checkoutSnapshot, receiveCheckoutHours } from '../workers/error-monitor/shopify-checkout-hours.mjs';

const hour = 3_600_000;
const now = Date.parse('2026-12-13T17:11:00+08:00');
const end = Math.floor(now / hour) * hour;
const iso = (ms) => new Date(ms).toISOString();
const secret = 'test-'.repeat(8);

function report(ms = now) {
  const start = Math.floor(ms / hour) * hour - 48 * hour;
  return {
    scheduledAt: iso(ms - 60_000),
    rows: Array.from({ length: 49 }, (_, i) => ({
      hour: iso(start + i * hour), sessions: '150',
      sessions_that_reached_checkout: '10', sessions_that_completed_checkout: '4',
    })),
  };
}

function request(body = report(), token = secret, type = 'application/json') {
  return new Request('https://example.invalid/shopify/checkout-hours', {
    method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': type },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

function fixture(t) {
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'fetch', () => assert.fail('no outbound requests'));
  Object.defineProperty(crypto.subtle, 'timingSafeEqual', { configurable: true, value: timingSafeEqual });
  t.after(() => { delete crypto.subtle.timingSafeEqual; });
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('CREATE TABLE state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)');
  const env = {
    CHECKOUT_HOURS_TOKEN_APGO_MY: secret, MONITOR_MODE: 'live',
    DB: {
      prepare(sql) {
        const statement = db.prepare(sql);
        return { bind: (...params) => () => {
          const bindings = Object.fromEntries(params.map((val, i) => ['?' + (i + 1), val]));
          return { meta: statement.run(bindings) };
        } };
      },
      batch: async (statements) => statements.map((run) => run()),
    },
  };
  return { db, env };
}

test('Flow hours keep the partial hour separate and use actual reception time', () => {
  const input = report();
  const snapshot = checkoutSnapshot(input, now);
  assert.equal(snapshot.receivedAt, iso(now));
  assert.equal(snapshot.scheduledAt, iso(now - 60_000));
  assert.equal(snapshot.hours.length, 48);
  assert.equal(snapshot.partial.t, end);
  assert.deepEqual(snapshot.hours.at(-1), { t: end - hour, sessions: 150, starts: 10, completed: 4 });
  assert.equal(snapshot.status, 'observed');
  input.rows.pop();
  Object.assign(input.rows.at(-1), { sessions: 0, sessions_that_reached_checkout: 0, sessions_that_completed_checkout: 0 });
  assert.equal(checkoutSnapshot(input, now).status, 'unknown');
  assert.equal(checkoutSnapshot(input, now).partial, null);
});

test('incomplete, malformed, inconsistent or stale reports never become zero completions', () => {
  for (const change of [
    (r) => { r.scheduledAt = iso(now - 26 * 60_000); },
    (r) => { r.scheduledAt = iso(now + 2 * 60_000); },
    (r) => { r.scheduledAt = '2026-12-13 17:00'; },
    (r) => { r.rows.splice(1, 1); },
    (r) => { r.rows[2].hour = r.rows[3].hour; },
    (r) => { r.rows[2].hour = '2026-12-11T11:10:00Z'; },
    (r) => { r.rows[2].sessions_that_completed_checkout = '11'; },
    (r) => { r.rows[2].sessions = 3; },
    (r) => { r.rows[0].customer = 'unexpected'; },
    (r) => { r.shop = 'other'; },
    ...[null, undefined, '', -1, '4.5', true, ' ', '1e2'].map((v) => (r) => { r.rows[1].sessions_that_completed_checkout = v; }),
  ]) {
    const input = report();
    change(input);
    assert.throws(() => checkoutSnapshot(input, now));
  }
});

test('endpoint is disabled by default, rejects other credentials and bounds input before storage', async (t) => {
  const { db, env } = fixture(t);
  assert.equal((await worker.fetch(request(), {})).status, 404);
  assert.equal((await worker.fetch(request(), { ...env, CHECKOUT_HOURS_TOKEN_APGO_MY: 'short' })).status, 404);
  assert.equal((await worker.fetch(new Request(request().url), env)).status, 405);
  assert.equal((await worker.fetch(request(report(), 'wrong'), env)).status, 401);
  assert.equal((await worker.fetch(request(report(), secret, 'text/plain'), env)).status, 415);
  assert.equal((await worker.fetch(request('!'), env)).status, 400);
  assert.equal((await worker.fetch(request('x'.repeat(17000)), env)).status, 413);
  assert.equal((await worker.fetch(request(report()), { ...env, DB: null })).status, 503);
  assert.equal(db.prepare('SELECT count(*) AS n FROM state').get().n, 0);
});

test('a retry cannot rewrite the first capture, revisions use a new slot, cleanup stays scoped', async (t) => {
  const { env, db } = fixture(t);
  const expired = iso(end - 36 * 24 * hour);
  const old = db.prepare("INSERT INTO state VALUES (?, '{}', 'old')");
  old.run(CHECKOUT_PREFIX + expired);
  old.run('apgo-my:orders:last');
  old.run('apgo-my:shadow:other:' + expired);
  const first = await worker.fetch(request(), env);
  assert.equal(first.status, 202);
  assert.deepEqual(await first.json(), { code: 'recorded' });
  const revised = report();
  revised.rows[47].sessions_that_completed_checkout = '6';
  assert.equal((await worker.fetch(request(revised), env)).status, 200);
  revised.scheduledAt = iso(now + hour / 2);
  assert.equal((await receiveCheckoutHours(request(revised), env, now + hour / 2)).status, 202);
  const rows = db.prepare('SELECT key, value FROM state ORDER BY key').all();
  assert.equal(rows.length, 4);
  const saved = rows.filter(r => r.key.startsWith(CHECKOUT_PREFIX)).map(r => JSON.parse(r.value));
  assert.deepEqual(saved.map(s => s.hours.at(-1).completed), [4, 6]);
  assert.ok(rows.every(row => !row.value.includes(secret)));
});

test('delay audit only credits data received by each deadline and waits for the matched next-day row', () => {
  const snapshot = (minutes, completed, sessions = 150) => {
    const ms = end + minutes * 60_000;
    const data = report(ms);
    const row = data.rows.find(r => Date.parse(r.hour) === end - hour);
    Object.assign(row, { sessions, sessions_that_reached_checkout: sessions ? 10 : 0, sessions_that_completed_checkout: completed });
    return checkoutSnapshot(data, ms);
  };
  const snapshots = [snapshot(24 * 60 + 7, 4), snapshot(33, 2), snapshot(5, 0), snapshot(100, 4)];
  const range = { from: end - hour, until: end, snapshots };
  const result = auditCheckoutLag(range);
  assert.equal(result.scheduled, 0, 'the first delivery was after the audit interval');
  assert.equal(result.referenceMissing, 0);
  assert.deepEqual(result.checkpoints.map(c => c.revised), [1, 1, 0]);
  assert.deepEqual(result.checkpoints.map(c => c.zeroLaterPositive), [1, 0, 0]);
  const incomplete = auditCheckoutLag({ ...range, snapshots: [snapshot(45, 0, 0)] });
  assert.equal(incomplete.referenceMissing, 1);
  assert.equal(incomplete.checkpoints[0].missing, 1);
  assert.equal(incomplete.checkpoints[1].noTraffic, 1);
  assert.equal(incomplete.checkpoints[2].compared, 0);
  assert.throws(() => auditCheckoutLag({ ...range, snapshots: [...snapshots, snapshots[0]] }), /Duplicate/);
});
