import { siteById, siteKey } from './config.mjs';
import { readLimitedText } from './errors.mjs';
import { bearerToken, secretMatches } from './security.mjs';

const SITE = 'apgo-my';
export const CHECKOUT_PREFIX = siteKey(SITE, 'shopify:checkout-hours:');
export const HUMAN_PREFIX = siteKey(SITE, 'shopify:checkout-human:');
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

// Shared envelope. The two routes deliberately reject one another's payloads.
function parseReport(body, nowMs, human) {
  if (!exactFields(body, ['scheduledAt', 'rows'])) throw new Error('Invalid body');
  const scheduled = timestamp(body.scheduledAt);
  if (!Number.isFinite(scheduled) || scheduled > nowMs + 60_000 || nowMs - scheduled > 25 * 60_000) {
    throw new Error('Stale or invalid schedule');
  }
  const end = Math.floor(scheduled / HOUR) * HOUR;
  if (!Array.isArray(body.rows) || ![48, 49].includes(body.rows.length)) throw new Error('Incomplete report');
  // Legacy starts-only reports remain usable by the independent one-hour review.
  const paired = human && Object.hasOwn(body.rows[0] ?? {}, 'humanCompleted');
  const fields = paired ? ['hour', 'humanSessions', 'humanStarts', 'humanCompleted']
    : human ? ['hour', 'humanStarts']
    : ['hour', 'sessions', 'sessions_that_reached_checkout', 'sessions_that_completed_checkout'];
  if (human && ![5, 35].includes((scheduled - end) / 60_000)) throw new Error('Unexpected human slot');
  const hours = body.rows.map((row, index) => {
    if (!exactFields(row, fields)) {
      throw new Error('Unexpected columns');
    }
    const t = timestamp(row.hour);
    if (t !== end + (index - 48) * HOUR) throw new Error('Missing or unaligned hour');
    if (human) {
      const humanStarts = count(row.humanStarts);
      if (!paired) return { t, humanStarts };
      const humanCompleted = count(row.humanCompleted);
      const humanSessions = count(row.humanSessions);
      if (humanCompleted > humanStarts || humanStarts > humanSessions) throw new Error('Inconsistent counts');
      return { t, humanSessions, humanStarts, humanCompleted };
    }
    const sessions = count(row.sessions);
    const starts = count(row.sessions_that_reached_checkout);
    const completed = count(row.sessions_that_completed_checkout);
    if (completed > starts || starts > sessions) throw new Error('Inconsistent counts');
    return { t, sessions, starts, completed };
  });
  const partial = hours.length === 49 ? hours.pop() : null;
  if (human) return { scheduledAt: iso(scheduled), receivedAt: iso(nowMs), hours, ...(paired && { partial }) };
  const last = hours.at(-1);
  // Scheduled time is for deduplication only. Reception bounds when the
  // monitor could actually see a revision. Zero traffic cannot prove health.
  return {
    scheduledAt: iso(scheduled), receivedAt: iso(nowMs), hours, partial,
    status: last.sessions > 0 ? 'observed' : 'unknown',
  };
}

export function checkoutSnapshot(body, nowMs) {
  return parseReport(body, nowMs, false);
}

export function receiveCheckoutHours(request, env, nowMs = Date.now()) {
  return receiveReport(request, env, nowMs, CHECKOUT_PREFIX);
}

export function receiveHumanHours(request, env, nowMs = Date.now()) {
  return receiveReport(request, env, nowMs, HUMAN_PREFIX);
}

// Dedicated Flow secret only. No GA4, live heartbeat, business state,
// outgoing requests or Telegram path, even when MONITOR_MODE is live.
async function receiveReport(request, env, nowMs, prefix) {
  const secret = env.CHECKOUT_HOURS_TOKEN_APGO_MY;
  if (!siteById(SITE)?.enabledLayers.includes('layer4') || !secret || secret.length < 32) return reply(404, 'disabled');
  if (request.method !== 'POST') return reply(405, 'method');
  if (!await secretMatches(bearerToken(request), secret)) return reply(401, 'unauthorized');
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') return reply(415, 'json_required');
  let snapshot;
  try {
    const body = JSON.parse(await readLimitedText(request, MAX_BYTES));
    snapshot = parseReport(body, nowMs, prefix === HUMAN_PREFIX);
  } catch (error) {
    if (error.status === 413) return reply(413, 'invalid_size');
    return reply(400, 'invalid_snapshot');
  }
  const scheduled = Date.parse(snapshot.scheduledAt);
  const slot = Math.floor(scheduled / (HOUR / 2)) * (HOUR / 2);
  try {
    // One immutable row per scheduled half hour, even on concurrent retries.
    // Bound the cleanup to this site's checkout prefix and its 35-day history.
    const [insert] = await env.DB.batch([
      env.DB.prepare(`INSERT INTO state (key, value, updated_at) VALUES (?1, ?2, datetime('now'))
        ON CONFLICT(key) DO NOTHING`).bind(prefix + iso(slot), JSON.stringify(snapshot)),
      env.DB.prepare('DELETE FROM state WHERE key >= ?1 AND key < ?2')
        .bind(prefix, prefix + iso(slot - 35 * 24 * HOUR)),
    ]);
    return insert.meta.changes ? reply(202, 'recorded') : reply(200, 'duplicate');
  } catch {
    return reply(503, 'storage_unavailable');
  }
}
