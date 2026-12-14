import { inTrial, trialSlot } from './core-trial.mjs';

const FIVE_MINUTES = 5 * 60_000;
const HALF_HOUR = 30 * 60_000;
const DISPATCH_WINDOW = 15 * 60_000;
const MAX_ATTEMPTS = 2;
const KEY_PREFIX = 'apgo-my:core-shopping:slot:';
const ACTIVE_RUNS = new Set(['queued', 'in_progress', 'waiting', 'pending', 'requested']);

// Derive the slot from Cloudflare's scheduled event so a late tick cannot
// claim a newer slot. GitHub never receives dispatches for past slots.
function slotStart(tick) {
  return Math.floor((tick - DISPATCH_WINDOW) / HALF_HOUR) * HALF_HOUR + DISPATCH_WINDOW;
}

export async function runCoreShoppingTick(env, scheduledTime, {
  listRuns, dispatch, ledger, now = Date.now, log = console.log,
}) {
  if (env.CORE_SHOPPING_DISPATCH_ENABLED !== 'true') return { reason: 'disabled' };
  const nowMs = now();
  if (inTrial(scheduledTime) !== inTrial(nowMs)) return { reason: 'stale_tick' };
  let slotMs;
  const trial = inTrial(scheduledTime);
  const windowMs = trial ? FIVE_MINUTES * 2 : DISPATCH_WINDOW;
  if (trial) {
    if (env.SCHEDULER_DRY_RUN === 'true') return { reason: 'dry_run' };
    if (nowMs - scheduledTime >= FIVE_MINUTES || scheduledTime > nowMs) return { reason: 'stale_tick' };
    try {
      slotMs = await trialSlot(env.CORE_DB, scheduledTime);
    } catch {
      log(JSON.stringify({ event: 'core_shopping_dispatch', scheduledTime, reason: 'trial_plan_failed' }));
      return { reason: 'trial_plan_failed' };
    }
    if (slotMs === null) return { reason: 'trial_wait' };
  } else {
    slotMs = slotStart(scheduledTime);
  }
  if (scheduledTime - slotMs >= windowMs) return { reason: 'outside_dispatch_window' };
  if (nowMs - scheduledTime >= FIVE_MINUTES || nowMs - slotMs >= windowMs) return { reason: 'stale_tick' };
  const slot = new Date(slotMs).toISOString();
  const finish = (reason, details = {}) => {
    const result = { reason, slot, ...details };
    log(JSON.stringify({ event: 'core_shopping_dispatch', scheduledTime, ...result }));
    return result;
  };
  if (env.SCHEDULER_DRY_RUN === 'true') return finish('dry_run');
  const matchingRun = (runs) => runs.find((run) =>
    run.event === 'workflow_dispatch' && run.display_title === `core-shopping ${slot}`
    && Number.isSafeInteger(run.id) && run.id > 0);
  const reconcile = async (runs) => {
    const run = matchingRun(runs);
    if (!run) return null;
    await ledger.record(slot, { state: 'accepted', runId: run.id }, now());
    return finish('reconciled', { runId: run.id });
  };

  try {
    const prior = await ledger.get(slot);
    if (prior?.state === 'accepted') return finish('already_dispatched', { runId: prior.runId });
    if (prior?.state === 'rejected') return finish('dispatch_rejected');
    if (prior?.state === 'retryable_429' && nowMs < prior.retryAt) return finish('retry_wait');
    const runs = await listRuns();
    if (prior?.state === 'claimed' || prior?.state === 'unconfirmed') {
      return await reconcile(runs) || finish('unconfirmed');
    }
    if (runs.some((run) => ACTIVE_RUNS.has(run.status))) return finish('active_run');
    if (now() - slotMs >= windowMs) return finish('stale_tick');
    if (!await ledger.claim(slot, prior, now())) return finish('claimed_elsewhere');
    // A write acknowledgement may arrive after the dispatch window closes.
    if (now() - slotMs >= windowMs) {
      await ledger.record(slot, { state: 'rejected', detail: 'claim completed outside dispatch window' }, now());
      return finish('stale_tick');
    }
    let runId;
    try {
      runId = await dispatch({ slot_id: slot });
      if (!Number.isSafeInteger(runId) || runId <= 0) throw new Error('GitHub response missing run ID');
    } catch (error) {
      const status = Number(error?.status) || null;
      const detail = String(error?.message || error).slice(0, 300);
      if (status === 429) {
        const retryAt = now() + Math.max(FIVE_MINUTES, Number(error?.retryAfterMs) || 0);
        const retryable = (prior?.attempts || 0) + 1 < MAX_ATTEMPTS && retryAt < slotMs + windowMs;
        await ledger.record(slot, { state: retryable ? 'retryable_429' : 'rejected', retryAt, status, detail }, now());
        return finish('rate_limited', { status, retryable });
      }
      if (status >= 400 && status < 500 && status !== 408) {
        await ledger.record(slot, { state: 'rejected', status, detail }, now());
        return finish('dispatch_rejected', { status, detail });
      }
      // GitHub may already have accepted the POST. Never resend an uncertain
      // slot; only reconcile against its exact run title, including next tick.
      await ledger.record(slot, { state: 'unconfirmed', status, detail }, now());
      return await reconcile(await listRuns().catch(() => [])) || finish('unconfirmed', { status, detail });
    }
    await ledger.record(slot, { state: 'accepted', runId }, now());
    return finish('dispatched', { runId });
  } catch (error) {
    return finish('failed', { detail: String(error?.message || error).slice(0, 300) });
  }
}

// Reuse the existing D1 state table. Its unique key and conditional UPDATE,
// rather than an eventually consistent KV lookup, serialize slot claims.
export function coreShoppingLedger(db) {
  return {
    async get(slot) {
      const value = await db.prepare('SELECT value FROM state WHERE key = ?1').bind(KEY_PREFIX + slot).first('value');
      return value == null ? null : { ...JSON.parse(value), value };
    },
    async claim(slot, prior, nowMs) {
      const value = JSON.stringify({ state: 'claimed', attempts: (prior?.attempts || 0) + 1 });
      const at = new Date(nowMs).toISOString();
      const key = KEY_PREFIX + slot;
      const result = prior
        ? await db.prepare('UPDATE state SET value = ?1, updated_at = ?2 WHERE key = ?3 AND value = ?4')
          .bind(value, at, key, prior.value).run()
        : await db.prepare('INSERT INTO state(key, value, updated_at) VALUES (?1, ?2, ?3) ON CONFLICT(key) DO NOTHING')
          .bind(key, value, at).run();
      return result.meta.changes === 1;
    },
    async record(slot, record, nowMs) {
      // Reconciliation may race the original POST result. An accepted run ID
      // must never be replaced by a subsequent rejected or uncertain result.
      await db.prepare(`UPDATE state SET value = json_set(?1, '$.attempts', json_extract(value, '$.attempts')),
        updated_at = ?2 WHERE key = ?3 AND json_extract(value, '$.state') != 'accepted'`)
        .bind(JSON.stringify(record), new Date(nowMs).toISOString(), KEY_PREFIX + slot).run();
    },
    async prune(nowMs) {
      const cutoff = KEY_PREFIX + new Date(nowMs - 30 * 24 * 60 * 60_000).toISOString();
      await db.prepare('DELETE FROM state WHERE key >= ?1 AND key < ?2').bind(KEY_PREFIX, cutoff).run();
    },
  };
}
