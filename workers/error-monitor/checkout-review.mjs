// Observation only. This module has no alert, heartbeat or incident write path.
// Keep the original measurements even when a later report revises a zero.
import { ORDER_LIMITS, siteById, siteKey } from './config.mjs';
import { getState } from './db.mjs';
import { CHECKOUT_PREFIX, HUMAN_PREFIX } from './shopify-checkout-hours.mjs';

const SITE = 'apgo-my';
const key = name => siteKey(SITE, name);
export const REVIEW_PREFIX = key('shopify:checkout-review:');
const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;
const iso = t => new Date(t).toISOString();
const count = n => Number.isSafeInteger(n) && n >= 0;

function orderCounts(last, log, start, now) {
  const age = now - Date.parse(last?.checkedAt);
  const pushAge = now - Date.parse(last?.receivedAt);
  const latest = Date.parse(last?.createdAt);
  if (!(age >= 0 && age <= 20 * minute && pushAge >= 0 && pushAge <= ORDER_LIMITS.pushStaleMs
    && latest <= now) || !Array.isArray(log?.entries)) return null;
  let before = false, newest = -Infinity, orders = 0, after = 0;
  for (const row of log.entries) {
    if (!count(row?.at) || row.at > now) return null;
    newest = Math.max(row.at, newest);
    if (row.at < start) before = true;
    else if (row.at < start + hour) orders++;
    else after++;
  }
  // Missing, stale or mutually inconsistent order evidence is not a zero.
  return before && newest === latest ? { orders, after } : null;
}

function sample(all, human, start, last, log, now) {
  const full = all.hours.find(row => row.t === start);
  const part = human.hours.find(row => row.t === start);
  if (!full || !part) return null;
  const { starts, completed } = full;
  const { humanStarts } = part;
  const valid = [full.sessions, starts, completed, humanStarts].every(count)
    && (part.humanCompleted === undefined || part.humanCompleted <= completed)
    && full.sessions > 0 && completed <= starts && starts <= full.sessions && humanStarts <= starts;
  const sales = orderCounts(last, log, start, now);
  return { t: start, starts, completed, humanStarts, valid,
    orders: sales?.orders ?? null, after: sales?.after ?? null };
}

function classify(row) {
  if (!row.valid) return 'inconsistent_or_empty';
  if (row.completed || row.orders || row.after || row.partialCompleted) return 'sales_observed';
  if (row.humanStarts < 8) return 'low_human_traffic';
  if (row.orders !== 0 || row.after !== 0 || row.partialCompleted !== 0) return 'insufficient_evidence';
  if (row.scheduledAt === iso(row.t + hour + 5 * minute)) return 'pending';
  const prior = row.first;
  if (prior?.status !== 'pending' || prior.t !== row.t
    || prior.scheduledAt !== iso(row.t + hour + 5 * minute)) return 'missing_qualifying_first';
  // Both streams need two independent deliveries, observed in real time.
  if (Date.parse(prior.checkedAt) >= Math.min(Date.parse(row.allAt), Date.parse(row.humanAt))
    || !(Date.parse(row.allAt) - Date.parse(prior.allAt) >= 12 * minute)
    || !(Date.parse(row.humanAt) - Date.parse(prior.humanAt) >= 12 * minute)) return 'not_independent';
  return 'review';
}

export async function observeCheckout(env, clock = Date.now) {
  if (env.MONITOR_MODE !== 'live' || !(env.CHECKOUT_HOURS_TOKEN_APGO_MY?.length >= 32)
    || !siteById(SITE)?.enabledLayers.includes('layer4')) return;
  const db = env.DB;
  const current = clock();
  const end = Math.floor(current / hour) * hour;
  if (current < end + 5 * minute) return;
  const second = current >= end + 35 * minute;
  const slot = end + (second ? 30 * minute : 0);
  const scheduled = slot + 5 * minute;
  const id = REVIEW_PREFIX + iso(slot);
  if (await getState(db, id)) return;
  const [all, human] = await Promise.all([CHECKOUT_PREFIX, HUMAN_PREFIX].map(p => getState(db, p + iso(slot))));
  // A late peer can still join on the next cron tick, without replaying an
  // earlier check at the wrong time or falling back to unfiltered traffic.
  if (![all, human].every(s => s?.scheduledAt === iso(scheduled)
    && Array.isArray(s.hours) && s.hours.length === 48 && s.hours.at(-1)?.t === end - hour
    && Date.parse(s.receivedAt) >= scheduled - minute && Date.parse(s.receivedAt) <= current
    && Date.parse(s.receivedAt) <= scheduled + 25 * minute)) return;
  const [last, log, first, verification, recent] = await Promise.all([
    getState(db, key('orders:last')), getState(db, key('orders:log')),
    second ? getState(db, REVIEW_PREFIX + iso(end)) : null,
    getState(db, key('orders:verification')), getState(db, key('ga4:realtime:commerce')),
  ]);
  const now = clock();
  if (now < current || now >= (second ? end + hour : end + 35 * minute)) return;
  const row = sample(all, human, end - hour, last, log, now);
  if (!row) return;
  const checkedAt = iso(now);
  const partialCompleted = all.partial?.t === end && count(all.partial.completed)
    ? Math.max(all.partial.completed, human.partial?.humanCompleted ?? 0) : null;
  const record = {
    ...row, scheduledAt: iso(scheduled), allAt: all.receivedAt, humanAt: human.receivedAt, checkedAt,
    partialCompleted, elapsedSeconds: (now - row.t) / 1000, first,
    // Keep both next-day readings. They are for calibration only, never
    // evidence available at the earlier decision time.
    dayLater: sample(all, human, row.t - day, last, log, now),
  };
  const conflictingPurchase = recent?.purchases > 0 && recent.latest >= row.t && recent.latest <= now;
  record.status = conflictingPurchase ? 'sales_observed'
    : verification?.open && verification.last === Date.parse(last?.createdAt)
      && now >= verification.seen && now - verification.seen <= 2 * hour ? 'orders_disputed' : classify(record);
  record.by100 = record.status === 'review' && record.elapsedSeconds <= 6000;
  const [insert] = await db.batch([
    db.prepare(`INSERT INTO state (key, value, updated_at) VALUES (?1, ?2, datetime('now'))
      ON CONFLICT(key) DO NOTHING`).bind(id, JSON.stringify(record)),
    db.prepare('DELETE FROM state WHERE key >= ?1 AND key < ?2')
      .bind(REVIEW_PREFIX, REVIEW_PREFIX + iso(slot - 35 * day)),
  ]);
  return insert.meta.changes ? record : undefined;
}
