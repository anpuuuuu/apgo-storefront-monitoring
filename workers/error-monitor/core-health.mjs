import { getState, logAlert, setState } from './db.mjs';
import { readLimitedText } from './errors.mjs';
import { bearerToken, secretMatches } from './security.mjs';

import { assessSlot, calendar, half as HALF, iso, measured, prefix as PREFIX, readPlans, reasons, validStatus } from '../core-calendar.mjs';

const KEY = PREFIX + 'health';
const RECEIPT = PREFIX + 'receipt:';
const reply = status => new Response(null, { status, headers: { 'cache-control': 'no-store' } });

// The existing D1 dispatcher ledger proves which workflow was accepted.
// A receipt is independent evidence of a completed probe. A manual run,
// another run ID, or a retry cannot turn an unmeasured slot into a pass.
export async function receiveCoreResult(request, env, now = Date.now()) {
  if (request.method !== 'POST') return reply(405);
  const token = bearerToken(request);
  if (!await secretMatches(token, env.MONITOR_HEARTBEAT_TOKEN)
    && !await secretMatches(token, env.MONITOR_HEARTBEAT_TOKEN_NEXT)) return reply(401);
  let body;
  try { body = JSON.parse(await readLimitedText(request, 512)); }
  catch (err) { return reply(err.status === 413 ? 413 : 400); }
  const { slot, runId, status, reason, hits } = body || {};
  const start = Date.parse(slot);
  if (!Number.isFinite(start) || slot !== iso(start)
    || start > now || now - start >= 2 * HALF || !Number.isSafeInteger(runId) || runId < 1
    || !validStatus(status) || Object.keys(body).some(k => !['slot','runId','status','reason','hits'].includes(k))
    || (hits !== undefined && (!Number.isSafeInteger(hits) || hits < 0))
    || (reason !== undefined && (status !== 'storefront_failure' || typeof reason !== 'string' || !Object.hasOwn(reasons, reason)))) return reply(400);
  const plans = await readPlans(env.DB, start, now);
  const expected = calendar(start, now, plans).slots.find(s => s.at === start);
  if (!expected) return reply(409);
  const dispatch = await getState(env.DB, PREFIX + 'slot:' + slot);
  if (dispatch?.state !== 'accepted' || dispatch.runId !== runId) return reply(409);
  const evidence = { runId, status: !expected.provisional && now >= expected.end ? 'late' : status,
    receivedAt: iso(now), reason, hits };
  await env.DB.prepare('INSERT INTO state(key,value) VALUES (?1,?2) ON CONFLICT(key) DO NOTHING')
    .bind(RECEIPT + slot, JSON.stringify(evidence)).run();
  return reply(202);
}

export async function coreHealthRow(env, now) {
  if (env.CORE_SHOPPING_HEALTH !== 'observe') return null;
  const state = await getState(env.DB, KEY);
  const overdue = !state || state.uncertain || now > state.slotMs + 2 * HALF + 5 * 60_000;
  const missing = !state?.status || overdue;
  const stale = missing || !measured(state.status);
  return { layer: 'core', missing, stale,
    status: stale ? 'unknown' : state.status === 'storefront_failure' ? 'error' : 'ok',
    reason: overdue ? 'check_overdue' : state.status || 'starting',
    observedAt: state?.checkedAt || null,
    ageSeconds: state ? Math.floor((now - Date.parse(state.checkedAt)) / 1000) : null };
}

// Separate five-minute Worker clock. Inspect closed slots even if Dispatcher
// never woke up. Observation mode writes health and audit records only.
export async function checkCoreHealth(env, now) {
  if (env.CORE_SHOPPING_HEALTH !== 'observe') return;
  const previous = await getState(env.DB, KEY);
  const from = now - 7 * HALF;
  const { slots, uncertain } = calendar(from, now, await readPlans(env.DB, from, now));
  const initial = slots.filter(s => s.at < now).at(-1) || { at: now - HALF };
  const prior = previous ?? { slotMs: initial.at, status: null, checkedAt: iso(now), since: now, missed: 0 };
  let state = { ...prior, uncertain };
  // The first cron can start seconds after dispatch. Adopt only the in-flight
  // slot that straddles activation, and only on a verified, on-time receipt.
  // No backfill or manufactured gaps for runs before the deploy.
  const startup = !uncertain && !prior.status && slots.find(s =>
    s.at === prior.slotMs && s.at <= prior.since && prior.since < s.end);
  if (startup) {
    const slot = iso(startup.at);
    const [dispatch, receipt] = await Promise.all([
      getState(env.DB, PREFIX + 'slot:' + slot), getState(env.DB, RECEIPT + slot),
    ]);
    const { status } = assessSlot(startup, dispatch, receipt, now);
    if (measured(status) || status === 'shopify_429') {
      state = { ...state, since: startup.at, status, checkedAt: iso(now), missed: measured(status) ? 0 : 1 };
      if (status === 'storefront_failure') await logAlert(env.DB, 'apgo-my:core', 'confirmed_failure', { slot, reason: receipt.reason });
      if (state.missed) await logAlert(env.DB, 'apgo-my:self-health', 'core_gap', { slot, status, missed: state.missed });
    }
  }
  const closed = slots.filter(s => !s.provisional && s.end <= now && s.at > prior.slotMs);
  if (previous && !closed.length && previous.status === state.status && Boolean(previous.uncertain) === uncertain) return;
  if (closed.length > 6 || prior.slotMs < from - HALF) {
    await logAlert(env.DB, 'apgo-my:self-health', 'core_audit_gap',
      { after: iso(prior.slotMs), until: iso(closed.at(-6)?.at ?? from) });
  }
  for (const item of closed.slice(-6)) {
    const slot = iso(item.at);
    const [dispatch, receipt] = await Promise.all([
      getState(env.DB, PREFIX + 'slot:' + slot), getState(env.DB, RECEIPT + slot),
    ]);
    const { status } = assessSlot(item, dispatch, receipt, now);
    if (status === 'storefront_failure') await logAlert(env.DB, 'apgo-my:core', 'confirmed_failure', { slot, reason: receipt.reason });
    const missed = measured(status) ? 0 : state.missed + 1;
    const kind = missed ? 'core_gap' : state.missed ? 'core_resumed' : null;
    if (kind) await logAlert(env.DB, 'apgo-my:self-health', kind, { slot, status, missed });
    state = { ...state, slotMs: item.at, status, checkedAt: iso(now), missed };
  }
  await setState(env.DB, KEY, state);
  await env.DB.prepare('DELETE FROM state WHERE key >= ?1 AND key < ?2')
    .bind(RECEIPT, RECEIPT + iso(now - 30 * 24 * 2 * HALF)).run();
}
