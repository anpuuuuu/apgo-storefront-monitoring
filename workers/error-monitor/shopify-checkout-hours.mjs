import { siteById, siteKey } from './config.mjs';
import { readLimitedText } from './errors.mjs';
import { bearerToken, secretMatches } from './security.mjs';

const SITE = 'apgo-my';
export const CHECKOUT_PREFIX = siteKey(SITE, 'shadow:shopify:checkout-hours:');
const HOUR = 3_600_000;
const MAX_BYTES = 16_384;
const iso = (ms) => new Date(ms).toISOString();
const reply = (status, code) => Response.json({ code }, { status, headers: { 'cache-control': 'no-store' } });

function exactFields(obj, allowed) {
  return obj && typeof obj === 'object' && !Array.isArray(obj)
    && Object.keys(obj).length === allowed.length && allowed.every((name) => Object.hasOwn(obj, name));
}

function timestamp(value) {
  if (typeof value !== 'string'
    || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value)) return NaN;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || iso(Date.parse(value.slice(0, 10))).slice(0, 10) !== value.slice(0, 10)) return NaN;
  return ms;
}

function count(value) {
  if (typeof value === 'string' && /^(0|[1-9]\d*)$/.test(value)) value = Number(value);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('Invalid count');
  return value;
}

// ShopifyQL returns strings for numeric columns. Accept the exact four
// columns of the approved query. Reject missing/null values and extra data.
export function checkoutSnapshot(body, nowMs) {
  if (!exactFields(body, ['scheduledAt', 'rows'])) throw new Error('Invalid body');
  const scheduled = timestamp(body.scheduledAt);
  if (!Number.isFinite(scheduled) || scheduled > nowMs + 60_000 || nowMs - scheduled > 25 * 60_000) {
    throw new Error('Stale or invalid schedule');
  }
  const end = Math.floor(scheduled / HOUR) * HOUR;
  if (!Array.isArray(body.rows) || ![48, 49].includes(body.rows.length)) throw new Error('Incomplete report');
  const hours = body.rows.map((row, index) => {
    if (!exactFields(row, ['hour', 'sessions', 'sessions_that_reached_checkout', 'sessions_that_completed_checkout'])) {
      throw new Error('Unexpected columns');
    }
    const t = timestamp(row.hour);
    if (t !== end + (index - 48) * HOUR) throw new Error('Missing or unaligned hour');
    const sessions = count(row.sessions);
    const starts = count(row.sessions_that_reached_checkout);
    const completed = count(row.sessions_that_completed_checkout);
    if (completed > starts || starts > sessions) throw new Error('Inconsistent counts');
    return { t, sessions, starts, completed };
  });
  const partial = hours.length === 49 ? hours.pop() : null;
  const last = hours.at(-1);
  // Scheduled time is for deduplication only. Reception bounds when the
  // monitor could actually see a revision. Zero traffic cannot prove health.
  return {
    scheduledAt: iso(scheduled), receivedAt: iso(nowMs), hours, partial,
    status: last.sessions > 0 ? 'observed' : 'unknown',
  };
}

// Dedicated Flow secret only. No GA4, live heartbeat, business state,
// outgoing requests or Telegram path, even when MONITOR_MODE is live.
export async function receiveCheckoutHours(request, env, nowMs = Date.now()) {
  const secret = env.CHECKOUT_HOURS_TOKEN_APGO_MY;
  if (!siteById(SITE)?.enabledLayers.includes('layer4') || !secret || secret.length < 32) return reply(404, 'disabled');
  if (request.method !== 'POST') return reply(405, 'method');
  if (!await secretMatches(bearerToken(request), secret)) return reply(401, 'unauthorized');
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') return reply(415, 'json_required');
  let snapshot;
  try {
    const body = JSON.parse(await readLimitedText(request, MAX_BYTES));
    snapshot = checkoutSnapshot(body, nowMs);
  } catch (error) {
    if (error.status === 413) return reply(413, 'invalid_size');
    return reply(400, 'invalid_snapshot');
  }
  const scheduled = Date.parse(snapshot.scheduledAt);
  const slot = Math.floor(scheduled / (HOUR / 2)) * (HOUR / 2);
  try {
    // One immutable row per scheduled half hour, even on concurrent retries.
    // Bound the cleanup to this site's shadow prefix and its 35-day history.
    const [insert] = await env.DB.batch([
      env.DB.prepare(`INSERT INTO state (key, value, updated_at) VALUES (?1, ?2, datetime('now'))
        ON CONFLICT(key) DO NOTHING`).bind(CHECKOUT_PREFIX + iso(slot), JSON.stringify(snapshot)),
      env.DB.prepare('DELETE FROM state WHERE key >= ?1 AND key < ?2')
        .bind(CHECKOUT_PREFIX, CHECKOUT_PREFIX + iso(slot - 35 * 24 * HOUR)),
    ]);
    return insert.meta.changes ? reply(202, 'recorded') : reply(200, 'duplicate');
  } catch {
    return reply(503, 'storage_unavailable');
  }
}
