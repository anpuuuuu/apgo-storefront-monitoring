#!/usr/bin/env node
import throttles from './probe-throttles.cjs';
import { execFile } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const shell = promisify(execFile);
const SLOT_MS = 30 * 60_000;
const RESULT_MARKER = '{"layer2Result":';
const TITLE_PREFIX = 'core-shopping ';
const USAGE = 'Usage: node scripts/core-shopping-observation.mjs --start <ISO UTC :15 or :45> --slots <3|96>';

export function parseSlot(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:(?:15|45):00(?:\.000)?Z$/.test(value)) {
    throw new Error('Start must be a UTC slot on :15 or :45');
  }
  const time = Date.parse(value);
  if (!Number.isFinite(time) || !value.startsWith(new Date(time).toISOString().slice(0, 19))) {
    throw new Error('Start is not a valid calendar timestamp');
  }
  return time;
}

export function parseResultLog(log) {
  for (const line of log.split(/\r?\n/).reverse()) {
    const offset = line.indexOf(RESULT_MARKER);
    if (offset < 0) continue;
    try {
      return JSON.parse(line.slice(offset)).layer2Result ?? null;
    } catch {
      // Ignore command previews or truncated lines containing the marker.
    }
  }
  return null;
}

function concreteFailure(attempt) {
  if (attempt.status !== 'failed' || attempt.classification !== 'storefront_failure') return null;
  const error = String(attempt.error ?? '');
  const checkout = error.match(/\b(ADD_CLICK_NO_REQUEST|ADD_CONFIRMED_EMPTY_CART|CHECKOUT_SHELL_STALLED|CHECKOUT_NOT_REACHED|CHECKOUT_TOTAL_MISMATCH|CHECKOUT_TOTAL_UNAVAILABLE)\b/);
  if (checkout) return checkout[1];
  const http = error.match(/(\/cart(?:\/add)?\.js) (?:returned non-JSON )?HTTP 5\d{2}\b/i);
  return http ? `HTTP_5XX ${http[1]}` : null;
}

function shopifyRateLimited(attempt) {
  if (attempt.status !== 'failed') return false;
  const error = String(attempt.error ?? '');
  if (attempt.classification === 'TEST_CONFIG_STALE') return /\bproduct \S+ returned HTTP 429\b/i.test(error);
  return attempt.classification === 'MONITOR_RATE_LIMIT'
    && (/\/cart(?:\/add)?\.js\b.*\b429\b/i.test(error) || /Shopify localization remained rate limited|checkout navigation HTTP 429/i.test(error));
}

export function resultStatus(run, result, slot, start, end) {
  if (!result || result.slotId !== slot || !Array.isArray(result.attempts) || !result.attempts.length) {
    return { status: 'invalid', detail: 'Missing result or slot mismatch' };
  }

  const { attempts, finalStatus } = result;
  const started = attempts.map((attempt) => Date.parse(attempt?.startedAt));
  const finished = attempts.map((attempt) => Date.parse(attempt?.finishedAt));
  if (attempts.length > 2 || attempts.some((attempt, index) => (
    !attempt || attempt.attempt !== index + 1 || !Number.isFinite(started[index])
    || !Number.isFinite(finished[index]) || started[index] < start
    || finished[index] < started[index] || (index > 0 && started[index] < finished[index - 1])
  ))) return { status: 'invalid', detail: 'Invalid attempt log' };

  // Terminal classifications remain independent of the response counters.
  // A 429 on an asset must not turn an unrelated test error into a throttle.
  const terminal = attempts.filter(shopifyRateLimited).length;
  const metered = attempts.map(a => a.http429).filter(v => throttles.valid(v) && v.responses > 0);
  const http429 = throttles.combine(metered);
  const hits = x => Object.values(x.stages).reduce((n, s) => n + s.hits, 0);
  const shopify429Attempts = attempts.filter(a => shopifyRateLimited(a)
    || (throttles.valid(a.http429) && hits(a.http429))).length;
  const evidence = {
    probeStartedAt: new Date(started[0]).toISOString(),
    probeFinishedAt: new Date(finished.at(-1)).toISOString(),
    shopify429Attempts,
    terminal429Attempts: terminal,
    http429, completeTelemetry: metered.length === attempts.length,
    observed429Responses: http429 ? hits(http429) : null,
  };
  if (finished.at(-1) >= end || Date.parse(run.updatedAt) >= end) return { status: 'late', ...evidence };
  const failures = attempts.map(concreteFailure);
  const passed = attempts.at(-1).status === 'passed' && attempts.at(-1).classification === 'ok';
  if (run.conclusion === 'success' && passed) {
    if (finalStatus === 'passed' && attempts.length === 1) return { status: 'passed', ...evidence };
    if (finalStatus === 'transient' && attempts.length === 2 && attempts[0].status === 'failed') {
      return { status: 'transient_pass', ...evidence };
    }
  }
  if (run.conclusion === 'failure' && finalStatus === 'failed' && attempts.length === 2
    && attempts.every((attempt) => attempt.status === 'failed')) {
    if (failures[0] && failures[0] === failures[1]) return { status: 'storefront_failure', detail: failures[0], ...evidence };
    if (terminal) return { status: 'shopify_429', ...evidence };
  }
  return { status: 'invalid', detail: 'Unconfirmed failure or inconsistent result', ...evidence };
}

export function auditSlots({ start, slots, runs, results = new Map(), expiredRuns = new Set(), now = Date.now() }) {
  const first = parseSlot(start);
  if (slots !== 3 && slots !== 96) throw new Error('Select 3 or 96 slots');
  const slotsByTitle = new Map(Array.from({ length: slots }, (_, index) => {
    const at = first + index * SLOT_MS;
    const slot = new Date(at).toISOString();
    return [`${TITLE_PREFIX}${slot}`, { slot, at, runs: [] }];
  }));
  for (const run of runs) {
    slotsByTitle.get(run.displayTitle)?.runs.push(run);
  }

  const rows = [...slotsByTitle.values()].map(({ slot, at, runs: matching }) => {
    const end = at + SLOT_MS;
    const data = { slot, deadline: new Date(end).toISOString(), runIds: matching.map((run) => run.databaseId) };
    if (matching.length > 1 || matching.some((run) => Number(run.attempt) > 1)) {
      return { ...data, status: 'duplicate' };
    }
    const [run] = matching;
    if (at > now) return { ...data, status: 'not_due' };
    if (!run) return { ...data, status: now < end ? 'pending' : 'missing' };
    if (run.status !== 'completed') return { ...data, status: now < end ? 'pending' : 'late' };
    if (expiredRuns.has(run.databaseId)) return { ...data, status: 'late' };
    const result = results.get(run.databaseId);
    if (!result && Date.parse(run.startedAt) >= end) {
      return { ...data, status: 'late' };
    }
    return { ...data, ...resultStatus(run, result, slot, at, end) };
  });
  const counts = Object.fromEntries([
    'passed', 'transient_pass', 'storefront_failure', 'shopify_429', 'invalid',
    'duplicate', 'late', 'pending', 'missing', 'not_due',
  ].map((status) => [status, rows.filter((row) => row.status === status).length]));
  const valid = counts.passed + counts.transient_pass + counts.storefront_failure;
  const minimumValid = slots === 3 ? 3 : 92;
  const complete = now >= first + slots * SLOT_MS;
  const ready = rows.every((row) => row.status === 'passed' || row.status === 'transient_pass');
  let consecutive = 0, consecutiveMissing = 0, maxConsecutiveMissing = 0, maxConsecutiveUnmeasured = 0;
  let previous = first, longestGapMs = 0;
  for (const row of rows) {
    if (row.status === 'not_due' || row.status === 'pending') continue;
    const measured = ['passed', 'transient_pass', 'storefront_failure'].includes(row.status);
    consecutiveMissing = row.status === 'missing' ? consecutiveMissing + 1 : 0;
    maxConsecutiveMissing = Math.max(maxConsecutiveMissing, consecutiveMissing);
    consecutive = measured ? 0 : consecutive + 1;
    maxConsecutiveUnmeasured = Math.max(maxConsecutiveUnmeasured, consecutive);
    if (measured) {
      const end = Date.parse(row.probeFinishedAt);
      longestGapMs = Math.max(longestGapMs, end - previous);
      previous = end;
    }
  }
  longestGapMs = Math.max(longestGapMs, Math.min(now, first + slots * SLOT_MS) - previous);
  const threshold = slots === 3 ? ready
    : valid >= minimumValid && counts.duplicate === 0 && maxConsecutiveMissing <= 1;
  return {
    start: new Date(first).toISOString(),
    end: new Date(first + slots * SLOT_MS).toISOString(),
    asOf: new Date(now).toISOString(),
    slots,
    complete,
    valid,
    minimumValid,
    maxConsecutiveMissing,
    maxConsecutiveUnmeasured,
    longestGapMinutes: Math.round(longestGapMs / 600) / 100,
    startupReady: slots === 3 ? ready : null,
    meetsThreshold: complete || (slots === 3 && ready) ? threshold : null,
    counts,
    http429: {
      completeRuns: rows.filter(r => r.completeTelemetry).length,
      partialOrLegacyRuns: rows.filter(r => r.completeTelemetry === false).length,
      affectedRuns: rows.filter(r => r.shopify429Attempts > 0).length,
      passedWith429: rows.filter(r => r.shopify429Attempts > 0 && ['passed', 'transient_pass'].includes(r.status)).length,
      terminalAttempts: rows.reduce((n, r) => n + (r.terminal429Attempts || 0), 0),
      observedResponses: rows.some(r => r.http429)
        ? rows.reduce((n, r) => n + (r.observed429Responses || 0), 0) : null,
      measured: throttles.combine(rows.map(r => r.http429).filter(Boolean)),
    },
    shopify429Attempts: rows.reduce((sum, row) => sum + (row.shopify429Attempts ?? 0), 0),
    rows,
  };
}

async function gh(args) {
  return (await shell('gh', args, { timeout: 30_000, maxBuffer: 8 * 1024 * 1024 })).stdout;
}

async function observe(start, slots) {
  const first = parseSlot(start);
  const asOf = Date.now();
  if (asOf < first) return auditSlots({ start, slots, runs: [], now: asOf });
  const lastCreated = Math.min(asOf, first + (slots + 2) * SLOT_MS);
  const creationRange = `${new Date(first).toISOString()}..${new Date(lastCreated).toISOString()}`;
  const runs = JSON.parse(await gh([
    'run', 'list', '--workflow', 'core-shopping-watch.yml', '--branch', 'main',
    '--event', 'workflow_dispatch', '--created', creationRange, '--limit', '300',
    '--json', 'attempt,conclusion,databaseId,displayTitle,startedAt,status,updatedAt',
  ]));
  if (runs.length >= 300) throw new Error('GitHub run query reached its limit');
  const eligibleSlots = new Set(auditSlots({ start, slots, runs: [], now: asOf }).rows.map((row) => `${TITLE_PREFIX}${row.slot}`));
  const completed = runs.filter((run) => run.status === 'completed' && eligibleSlots.has(run.displayTitle));
  const results = new Map();
  const expiredRuns = new Set();
  const readErrors = [];
  for (let offset = 0; offset < completed.length; offset += 6) {
    const batch = completed.slice(offset, offset + 6);
    await Promise.all(batch.map(async (run) => {
      try {
        const log = await gh(['run', 'view', String(run.databaseId), '--log']);
        const result = parseResultLog(log);
        results.set(run.databaseId, result);
        if (!result && /\bError: CORE_SHOPPING_SLOT_INVALID_OR_EXPIRED\b/.test(log)) {
          expiredRuns.add(run.databaseId);
        }
      } catch {
        readErrors.push(run.databaseId);
      }
    }));
  }
  const report = auditSlots({ start, slots, runs, results, expiredRuns, now: asOf });
  if (readErrors.length) report.meetsThreshold = null;
  return { ...report, readErrors };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [, , startFlag, start, slotsFlag, count, ...extra] = process.argv;
    if (startFlag !== '--start' || slotsFlag !== '--slots' || !['3', '96'].includes(count) || extra.length) throw new Error(USAGE);
    console.log(JSON.stringify(await observe(start, Number(count)), null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
