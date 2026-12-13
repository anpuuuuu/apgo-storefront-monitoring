import { getState, logAlert, setState } from './db.mjs';
import { readLimitedText } from './errors.mjs';
import { bearerToken, secretMatches } from './security.mjs';

const HALF = 30 * 60_000;
const OFFSET = HALF / 2;
const PREFIX = 'apgo-my:core-shopping:';
const KEY = PREFIX + 'health';
const RECEIPT = PREFIX + 'receipt:';
const slotAt = now => Math.floor((now - OFFSET) / HALF) * HALF + OFFSET;
const iso = time => new Date(time).toISOString();
const valid = ['passed', 'transient_pass', 'storefront_failure'];
const allowed = [...valid, 'shopify_429', 'invalid', 'duplicate', 'late'];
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
  const { slot, runId, status } = body || {};
  const start = Date.parse(slot);
  if (!Number.isFinite(start) || start !== slotAt(start) || slot !== iso(start)
    || start > now || now - start >= 2 * HALF || !Number.isSafeInteger(runId) || runId < 1
    || !allowed.includes(status) || Object.keys(body).length !== 3) return reply(400);
  const dispatch = await getState(env.DB, PREFIX + 'slot:' + slot);
  if (dispatch?.state !== 'accepted' || dispatch.runId !== runId) return reply(409);
  const evidence = { runId, status: now >= start + HALF ? 'late' : status, receivedAt: iso(now) };
  await env.DB.prepare('INSERT INTO state(key,value) VALUES (?1,?2) ON CONFLICT(key) DO NOTHING')
    .bind(RECEIPT + slot, JSON.stringify(evidence)).run();
  return reply(202);
}

export async function coreHealthRow(env, now) {
  if (env.CORE_SHOPPING_HEALTH !== 'observe') return null;
  const state = await getState(env.DB, KEY);
  const overdue = !state || now > state.slotMs + 2 * HALF + 5 * 60_000;
  const missing = !state?.status || overdue;
  const stale = missing || !valid.includes(state.status);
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
  const due = slotAt(now) - HALF;
  const previous = await getState(env.DB, KEY);
  if (previous && due <= previous.slotMs) return;
  // Do not charge a rollout for historic slots before reporting was enabled.
  if (!previous) {
    const beforeFirst = slotAt(now) === now ? due : slotAt(now);
    await setState(env.DB, KEY, { slotMs: beforeFirst, status: null, checkedAt: iso(now), missed: 0 });
    return;
  }
  // Bound recovery work if this clock itself was paused.
  const first = Math.max(previous.slotMs + HALF, due - 5 * HALF);
  let state = previous;
  if (first > previous.slotMs + HALF) {
    await logAlert(env.DB, 'apgo-my:self-health', 'core_audit_gap',
      { from: iso(previous.slotMs + HALF), until: iso(first) });
  }
  for (let time = first; time <= due; time += HALF) {
    const slot = iso(time);
    const [dispatch, receipt] = await Promise.all([
      getState(env.DB, PREFIX + 'slot:' + slot), getState(env.DB, RECEIPT + slot),
    ]);
    let status;
    if (!dispatch) status = 'no_dispatch_record';
    else if (dispatch.state !== 'accepted') status = 'dispatch_unconfirmed';
    else if (!receipt || receipt.runId !== dispatch.runId) status = 'no_result';
    else status = receipt.status;
    const measured = valid.includes(status);
    const missed = measured ? 0 : state.missed + 1;
    const kind = !measured ? 'core_gap' : state.missed ? 'core_resumed' : null;
    if (kind) await logAlert(env.DB, 'apgo-my:self-health', kind, { slot, status, missed });
    state = { slotMs: time, status, checkedAt: iso(now), missed };
  }
  await setState(env.DB, KEY, state);
  await env.DB.prepare('DELETE FROM state WHERE key >= ?1 AND key < ?2')
    .bind(RECEIPT, RECEIPT + iso(due - 30 * 24 * 2 * HALF)).run();
}
