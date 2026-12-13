// One bounded experiment, never a second dispatch source. The existing :15
// and :45 UTC slots resume at the exclusive end, including after a restart.
const minute = 60_000;
const step = 5 * minute;
export const trialStart = Date.parse('2026-12-15T09:15:00Z');
export const trialEnd = trialStart + 24 * 60 * minute;
export const trialKey = 'apgo-my:core-shopping:trial:' + new Date(trialStart).toISOString();
export const inTrial = at => at >= trialStart && at < trialEnd;

export function validCoreSlot(slot, now) {
  if (!slot) return true; // Manual check.
  const at = Date.parse(slot);
  return Number.isFinite(at) && new Date(at).toISOString() === slot
    && (inTrial(at) ? at % step === 0 : at % (30 * minute) === 15 * minute)
    && now >= at && now < at + (inTrial(at) ? 20 : 30) * minute;
}

// The residual 5-minute units must fit into the remaining 20-minute
// intervals, at most one extra unit per interval.
const canFinish = left => left >= 0 && left % 20 <= 5 * Math.floor(left / 20);

function plan(previous, tick, watchAge) {
  const slots = [...(previous?.slots || [])];
  const delays = [...(previous?.delays || [])];
  let due = previous?.due ?? trialStart;
  // Leave missed windows in the denominator. Never make up an old run.
  while (due <= tick && trialEnd - due >= 20 * minute) {
    const conflict = !Number.isFinite(watchAge) || watchAge < 2 * minute || watchAge >= 18 * minute;
    const left = (trialEnd - due) / minute;
    // Keep both regular boundaries fixed. Near expiry, a 5-minute shift
    // can be necessary to end without a short or skipped interval.
    const canDelay = due !== trialStart && delays.at(-1) !== due - step && canFinish(left - 5);
    if (canDelay && (!canFinish(left) || (due === tick && conflict))) {
      delays.push(due);
      due += step;
      continue;
    }
    slots.push(due);
    due += 20 * minute;
  }
  return { due, slots, delays, lastTick: tick };
}

// A compare-and-swap makes a duplicate or delayed cron unable to roll back
// the clock. The original slot claim still serializes outbound dispatch.
export async function trialSlot(db, scheduledTime) {
  if (!inTrial(scheduledTime)) return null;
  const tick = Math.floor(scheduledTime / step) * step;
  const value = await db.prepare('SELECT value FROM state WHERE key = ?1').bind(trialKey).first('value');
  const prior = value == null ? null : JSON.parse(value);
  if (prior && (!Array.isArray(prior.slots) || !Array.isArray(prior.delays)
    || !Number.isSafeInteger(prior.due) || prior.due < trialStart || prior.due % step !== 0
    || !Number.isSafeInteger(prior.lastTick))) throw new Error('Invalid trial state');
  if (prior && prior.lastTick > tick) return null;
  let state = prior;
  if (!prior || (prior.lastTick < tick && prior.due <= tick)) {
    let age = NaN;
    if ((prior?.due ?? trialStart) === tick) {
      const at = await db.prepare('SELECT observed_at FROM monitor_heartbeats WHERE layer = ?1')
        .bind('apgo-my:watch').first('observed_at');
      age = scheduledTime - Date.parse(at);
    }
    state = plan(prior, tick, age);
    const write = prior
      ? db.prepare("UPDATE state SET value = ?1, updated_at = datetime('now') WHERE key = ?2 AND value = ?3")
        .bind(JSON.stringify(state), trialKey, value)
      : db.prepare("INSERT INTO state(key,value,updated_at) VALUES (?1,?2,datetime('now')) ON CONFLICT(key) DO NOTHING")
        .bind(trialKey, JSON.stringify(state));
    if (!(await write.run()).meta.changes) return null;
  }
  const slot = state.slots.at(-1);
  return slot != null && tick >= slot && tick - slot < 10 * minute ? slot : null;
}
