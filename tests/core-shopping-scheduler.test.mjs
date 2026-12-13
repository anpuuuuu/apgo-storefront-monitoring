import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { coreShoppingLedger, runCoreShoppingTick } from '../workers/dispatcher/core-shopping.mjs';

import { inTrial, trialSlot, trialStart, trialEnd, trialKey, validCoreSlot } from '../workers/dispatcher/core-trial.mjs';

const enabled = { CORE_SHOPPING_DISPATCH_ENABLED: 'true' };
const slotTime = Date.parse('2026-12-13T23:45:00Z');
const slot = new Date(slotTime).toISOString();
const minute = 60_000;

function fakeScheduler({ runs = () => [], send = () => 123456 } = {}) {
  const rows = new Map();
  const calls = { list: 0, dispatch: [], log: [], records: [] };
  const deps = {
    listRuns: async () => {
      calls.list += 1;
      return runs();
    },
    dispatch: async (inputs) => {
      calls.dispatch.push(inputs);
      return send(inputs);
    },
    ledger: {
      get: async (key) => rows.get(key) ?? null,
      claim: async (key, prior) => {
        const current = rows.get(key) ?? null;
        if (current !== prior) return false;
        rows.set(key, { state: 'claimed', attempts: (prior?.attempts ?? 0) + 1 });
        return true;
      },
      record: async (key, value) => {
        assert.ok(rows.has(key), 'recording an outcome requires an existing claim');
        calls.records.push({ key, ...value });
        rows.set(key, { ...rows.get(key), ...value });
      },
    },
    log: (line) => calls.log.push(line),
  };
  return {
    rows,
    calls,
    tick: (offset = 0, { lag = 0, env = enabled } = {}) => runCoreShoppingTick(
      env, slotTime + offset * minute, { ...deps, now: () => slotTime + (offset + lag) * minute },
    ),
  };
}

function githubRun({ id = 654321, title = 'Core shopping manual', status = 'completed' } = {}) {
  return { id, status, display_title: title, event: 'workflow_dispatch' };
}

test('disabled and dry-run ticks do not dispatch or reserve a slot', async () => {
  const fake = fakeScheduler();
  assert.equal((await fake.tick(0, { env: {} })).reason, 'disabled');
  assert.equal((await fake.tick(0, { env: { ...enabled, SCHEDULER_DRY_RUN: 'true' } })).reason, 'dry_run');
  assert.deepEqual(fake.calls.dispatch, []);
  assert.equal(fake.rows.size, 0);
});

test('dispatch follows UTC :15/:45 across midnight and leaves expired slots unfilled', async () => {
  const fake = fakeScheduler();
  assert.equal((await fake.tick(-5)).reason, 'outside_dispatch_window');
  assert.equal((await fake.tick(10, { lag: 5 })).reason, 'stale_tick');
  assert.equal((await fake.tick(15)).reason, 'outside_dispatch_window');
  assert.equal((await fake.tick(35)).reason, 'dispatched');
  assert.deepEqual(fake.calls.dispatch, [{ slot_id: '2026-12-14T00:15:00.000Z' }]);
});

test('an accepted dispatch records its exact run ID and absorbs subsequent ticks in that slot', async () => {
  const fake = fakeScheduler();
  const result = await fake.tick(0);
  assert.equal(result.reason, 'dispatched');
  assert.equal(result.slot, slot);
  assert.equal(result.runId, 123456);
  assert.equal((await fake.tick(5)).reason, 'already_dispatched');
  assert.deepEqual(fake.calls.dispatch, [{ slot_id: slot }]);
  assert.equal(fake.rows.get(slot).runId, 123456);
});

test('concurrent ticks can only issue one dispatch request for the same slot', async () => {
  const fake = fakeScheduler();
  const outcomes = await Promise.all([fake.tick(0), fake.tick(0)]);
  assert.equal(outcomes.filter(({ reason }) => reason === 'dispatched').length, 1);
  assert.equal(fake.calls.dispatch.length, 1);
});

test('queued and running core executions block an overlapping scheduled dispatch', async () => {
  for (const status of ['queued', 'in_progress']) {
    const fake = fakeScheduler({ runs: () => [githubRun({ status })] });
    assert.equal((await fake.tick(0)).reason, 'active_run');
    assert.deepEqual(fake.calls.dispatch, []);
  }
});

test('an ambiguous dispatch is only reconciled by an exact slot title and is never resent', async () => {
  let runs = [];
  const fake = fakeScheduler({
    runs: () => runs,
    send: () => { throw Object.assign(new Error('gateway timeout'), { status: 504 }); },
  });
  assert.equal((await fake.tick(0)).reason, 'unconfirmed');
  runs = [githubRun(), githubRun({ id: 789, title: `core-shopping ${slot} different` })];
  assert.equal((await fake.tick(5)).reason, 'unconfirmed');
  runs.push(githubRun({ id: 890, title: `core-shopping ${slot}` }));
  const result = await fake.tick(10);
  assert.equal(result.reason, 'reconciled');
  assert.equal(result.runId, 890);
  assert.deepEqual(fake.calls.dispatch, [{ slot_id: slot }]);
  assert.equal(fake.rows.get(slot).runId, 890);
});

test('a crash after claiming a slot cannot cause the next tick to issue another dispatch', async () => {
  const fake = fakeScheduler();
  fake.rows.set(slot, { state: 'claimed', attempts: 1 });
  await fake.tick(5);
  assert.deepEqual(fake.calls.dispatch, []);
});

test('confirmed GitHub 429 honors Retry-After and makes at most two attempts in the slot', async () => {
  const fake = fakeScheduler({
    send: () => { throw Object.assign(new Error('rate limited'), { status: 429, retryAfterMs: 6 * minute }); },
  });
  assert.equal((await fake.tick(0)).reason, 'rate_limited');
  assert.equal((await fake.tick(5)).reason, 'retry_wait');
  assert.equal((await fake.tick(10)).reason, 'rate_limited');
  await fake.tick(10, { lag: 3 });
  assert.deepEqual(fake.calls.dispatch, [{ slot_id: slot }, { slot_id: slot }]);
});

test('a GitHub 429 whose Retry-After extends beyond the dispatch cutoff stays unfilled', async () => {
  const fake = fakeScheduler({
    send: () => { throw Object.assign(new Error('rate limited'), { status: 429, retryAfterMs: 20 * minute }); },
  });
  const limited = await fake.tick(0);
  assert.equal(limited.reason, 'rate_limited');
  assert.equal(limited.retryable, false);
  assert.equal((await fake.tick(10)).reason, 'dispatch_rejected');
  assert.equal((await fake.tick(20)).reason, 'outside_dispatch_window');
  assert.deepEqual(fake.calls.dispatch, [{ slot_id: slot }]);
});

test('a terminal GitHub dispatch rejection stays in the slot record and is not retried', async () => {
  const fake = fakeScheduler({
    send: () => { throw Object.assign(new Error('invalid workflow input'), { status: 422 }); },
  });
  assert.equal((await fake.tick(0)).reason, 'dispatch_rejected');
  await fake.tick(5);
  assert.equal(fake.calls.dispatch.length, 1);
  assert.equal(fake.rows.get(slot).status, 422);
  assert.ok(fake.calls.log.length > 0);
});

function database(t) {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  sql.exec('CREATE TABLE state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)');
  const d1 = {
    prepare(query) {
      const statement = sql.prepare(query);
      return {
        bind(...bindings) {
          // Node SQLite binds ?NNN parameters by index name, whereas D1
          // accepts the positional values directly.
          const named = Object.fromEntries(bindings.map((value, index) => [`?${index + 1}`, value]));
          return {
            first: async (column) => statement.get(named)?.[column] ?? null,
            run: async () => ({ meta: { changes: statement.run(named).changes } }),
          };
        },
      };
    },
  };
  return { sql, d1 };
}

test('the D1 ledger uses atomic claims, protects accepted IDs and prunes only its own slots', async (t) => {
  const { sql, d1 } = database(t);
  const ledger = coreShoppingLedger(d1);
  const oldSlot = '2026-10-01T12:15:00.000Z';
  assert.equal(await ledger.get(slot), null);
  assert.equal(await ledger.claim(slot, null, slotTime), true);
  assert.equal(await ledger.claim(slot, null, slotTime), false);
  await ledger.record(slot, { state: 'retryable_429', status: 429, retryAt: slotTime + 5 * minute }, slotTime);
  const retry = await ledger.get(slot);
  assert.equal(retry.attempts, 1);
  assert.equal(await ledger.claim(slot, retry, slotTime + 5 * minute), true);
  assert.equal(await ledger.claim(slot, retry, slotTime + 5 * minute), false);
  await ledger.record(slot, { state: 'accepted', runId: 123 }, slotTime);
  await ledger.record(slot, { state: 'unconfirmed' }, slotTime + 1);
  const accepted = await ledger.get(slot);
  assert.equal(accepted.state, 'accepted');
  assert.equal(accepted.runId, 123);
  assert.equal(accepted.attempts, 2);
  assert.equal(await ledger.claim(oldSlot, null, Date.parse(oldSlot)), true);
  sql.prepare('INSERT INTO state(key, value, updated_at) VALUES (?, ?, ?)').run('apgo-my:other', '{}', oldSlot);
  await ledger.prune(slotTime);
  assert.equal(await ledger.get(oldSlot), null);
  assert.equal((await ledger.get(slot)).runId, 123);
  assert.equal(sql.prepare('SELECT value FROM state WHERE key = ?').get('apgo-my:other').value, '{}');
});

function experiment(t) {
  const { d1, sql } = database(t);
  sql.exec('CREATE TABLE monitor_heartbeats (layer TEXT PRIMARY KEY, observed_at TEXT NOT NULL)');
  const setAge = (when, age) => sql.prepare('INSERT OR REPLACE INTO monitor_heartbeats VALUES (?,?)')
    .run('apgo-my:watch', new Date(when - age * minute).toISOString());
  const calls = [];
  const tick = (when, env = enabled) => runCoreShoppingTick({ ...env, CORE_DB: d1 }, when + 40_000, {
    ledger: coreShoppingLedger(d1), log: () => {}, now: () => when + 41_000, listRuns: async () => [],
    dispatch: async ({ slot_id }) => { calls.push(Date.parse(slot_id)); return calls.length; },
  });
  const plan = () => JSON.parse(sql.prepare('SELECT value FROM state WHERE key=?').get(trialKey)?.value || 'null');
  return { calls, plan, setAge, tick, d1 };
}

test('one trial replaces regular slots, delays once on a watch conflict and reverts at the boundary', async t => {
  const { calls, plan, setAge, tick } = experiment(t);
  assert.equal(inTrial(Date.parse('2026-12-15T08:15Z')), false);
  await tick(trialStart - 30 * minute);
  await tick(trialStart, { ...enabled, SCHEDULER_DRY_RUN: 'true' });
  assert.equal(plan(), null);
  for (let at = trialStart; at < trialEnd; at += 5 * minute) {
    setAge(at, at === trialStart + 20 * minute ? 19 : 7);
    await Promise.all([tick(at), tick(at)]);
  }
  await tick(trialEnd);
  await tick(trialEnd + 20 * minute);
  await tick(trialEnd + 30 * minute);
  assert.deepEqual(calls.slice(0, 4), [-30, 0, 25, 45].map(n => trialStart + n * minute));
  assert.deepEqual(calls.slice(-2), [trialEnd, trialEnd + 30 * minute]);
  assert.deepEqual(calls.filter(inTrial), plan().slots);
  assert.equal(new Set(calls).size, calls.length);
  assert.ok(calls.every(at => validCoreSlot(new Date(at).toISOString(), at + minute)));
  assert.equal(validCoreSlot(new Date(trialStart + 5 * minute).toISOString(), trialStart + 25 * minute), false);
  assert.equal(validCoreSlot(new Date(trialEnd + 5 * minute).toISOString(), trialEnd + 5 * minute), false);
  assert.equal(validCoreSlot(new Date(trialStart + minute).toISOString(), trialStart + minute), false);
  assert.equal(validCoreSlot('', trialStart), true);
});

test('missing, fresh, expiring and mixed watch heartbeats never create a gap under 20 or over 25 minutes', async t => {
  for (const ages of [[], [5], [1], [18], [0, 3, 13, 19, 2, 8, 9], [19, 3, 14, 6, 15, 10, 19, 0, 4]]) {
    const { plan, setAge, d1 } = experiment(t);
    let i = 0;
    for (let at = trialStart; at < trialEnd; at += 5 * minute) {
      if (ages.length) setAge(at, ages[i++ % ages.length]);
      await trialSlot(d1, at + 39_000);
    }
    const { slots, delays } = plan();
    assert.equal(slots[0], trialStart);
    assert.ok(slots.length >= 58 && slots.length <= 72);
    for (const [index, at] of slots.entries()) {
      const gap = ((slots[index + 1] ?? trialEnd) - at) / minute;
      assert.ok([20, 25].includes(gap), 'bad gap ' + gap);
    }
    const finalGap = (trialEnd - slots.at(-1)) / minute;
    assert.equal((slots.length - 1) * 20 + delays.length * 5 + finalGap, 24 * 60);
    assert.equal(await trialSlot(d1, trialStart), null);
    assert.equal(await trialSlot(d1, trialEnd), null);
  }
});

test('missed trial windows remain in the denominator without a burst of late dispatches', async t => {
  const { calls, plan, tick } = experiment(t);
  await tick(trialStart + 55 * minute);
  assert.equal(plan().slots.length, 3);
  assert.equal(calls.length, 0);
  await tick(trialStart + 60 * minute);
  await tick(trialStart + 65 * minute);
  assert.deepEqual(calls, [trialStart + 65 * minute]);
});
