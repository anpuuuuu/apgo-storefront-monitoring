// Offline only. Keep store-specific counts outside git. Never use final Shopify
// numbers as if they had been available at the end of the reporting hour.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { minuteToMs } from './ga4-anomaly-lib.mjs';

const HOUR = 3_600_000;
const SLOT = HOUR / 2;
const DAY = HOUR * 24;
const ZONE = 'Asia/Kuala_Lumpur';
const { ga4 } = JSON.parse(readFileSync(new URL('../config/alerts-config.json', import.meta.url)));
const rule = ga4.realtime.checkout_completion;
const count = value => Number.isSafeInteger(value) && value >= 0;
const sum = (values, fn) => values.reduce((n, v) => n + fn(v), 0);
const iso = ms => new Date(ms).toISOString();

function quantile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const offset = (sorted.length - 1) * p;
  const lo = Math.floor(offset);
  return sorted[lo] + (sorted[Math.ceil(offset)] - sorted[lo]) * (offset - lo);
}

function index(rows, unit) {
  const map = new Map();
  for (const row of rows) {
    if (!count(row.t) || row.t % unit || map.has(row.t)) throw new Error('Duplicate or unaligned input');
    map.set(row.t, row);
  }
  return map;
}

function orderCount(orders, end) {
  const slots = Array.from({ length: 4 }, (_, i) => orders.get(end - (i + 1) * SLOT));
  return slots.every(s => s && count(s.orders)) ? sum(slots, s => s.orders) : null;
}

// The production log includes the actual decision but omits sample_days.
// This is an upper bound on volume-eligible windows, never a new alert.
function volumeOK(r) {
  return r.started >= rule.checkout_min && r.baselineStarted >= rule.baseline_checkout_min
    && r.baselineRate > 0;
}

function stillLow(r) {
  return r.started > 0 && r.purchased / r.started < r.baselineRate * rule.ratio_to_baseline
    && r.baselineRate - r.purchased / r.started >= rule.absolute_drop;
}

function auditObserved({ from, until, observations, orders = [] }) {
  const orderMap = index(orders, SLOT);
  const byEnd = new Map();
  const runsById = new Map();
  const runtimeSlots = new Set();
  for (const row of observations) {
    if (!/^\d{12}-\d{12}$/.test(row.window)) throw new Error('Invalid MYT window');
    const [start, end] = row.window.split('-').map(t => minuteToMs(t, ZONE));
    const seen = Date.parse(row.availableAt);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end - start !== 2 * HOUR || end % SLOT || !Number.isFinite(seen) || seen < end
      || !count(row.started) || !count(row.purchased) || !count(row.slot?.begin_checkout)
      || !Number.isFinite(row.baselineStarted) || row.baselineStarted < 0
      || !Number.isFinite(row.baselineRate) || row.baselineRate < 0
      || (row.recorded && !row.abnormal)
      || typeof row.recorded !== 'boolean' || typeof row.abnormal !== 'boolean') {
      throw new Error('Invalid observation');
    }
    if (seen >= from && seen < until) runtimeSlots.add(Math.floor(seen / SLOT));
    if (end <= from || end > until) continue;
    const sample = { ...row, end, seen, lag: (seen - end) / 60_000 };
    if (!byEnd.has(end) || seen < byEnd.get(end).seen) byEnd.set(end, sample);
    if (!count(row.run) || runsById.has(row.run)) throw new Error('Invalid or repeated workflow run');
    runsById.set(row.run, sample);
  }
  const unique = [...byEnd.values()].sort((a, b) => a.end - b.end);
  const lags = unique.map(r => r.lag);
  const missingStreaks = [];
  let previousEnd = from;
  for (const end of [...unique.map(r => r.end), until + SLOT]) {
    const skipped = (end - previousEnd) / SLOT - 1;
    if (skipped > 0) missingStreaks.push(skipped);
    previousEnd = end;
  }
  const episodes = [];
  let active = null;
  const chronological = [...runsById.values()].sort((a, b) => a.seen - b.seen);
  const alerts = chronological.filter(r => r.recorded);
  for (const row of chronological) {
    if (row.recorded && !active) {
      active = { first: row.run };
      episodes.push(active);
    }
    if (active && !row.abnormal) {
      active.clearedAtRun = row.run;
      active.belowVolume = !volumeOK(row);
      active.stillLow = stillLow(row);
      active = null;
    }
  }
  let zeroOrderEpisodes = 0;
  let measuredOrderWindows = 0;
  let previousZero = false;
  for (let t = from + SLOT; t <= until; t += SLOT) {
    const n = orderCount(orderMap, t);
    if (n !== null) measuredOrderWindows++;
    if (n === 0 && !previousZero) zeroOrderEpisodes++;
    previousZero = n === 0;
  }
  return {
    runs: chronological.length, slots: unique.length, expected: (until - from) / SLOT,
    runtimeSlots: runtimeSlots.size, missingStreaks,
    firstReadMinutes: [0, 0.5, 0.9, 0.95, 1].map(q => quantile(lags, q)),
    volumeEligibleAtMost: unique.filter(volumeOK).length,
    maxStartsPerHalfHour: unique.length ? Math.max(...unique.map(r => r.slot.begin_checkout)) : null,
    abnormalWindows: unique.filter(r => r.abnormal).length,
    alerts: alerts.map(r => ({
      run: r.run, observedAt: r.availableAt, window: r.window, minutes: r.lag,
      started: r.started, purchased: r.purchased, created: orderCount(orderMap, r.end),
      createdInLastTwoFullHours: orderCount(orderMap, Math.floor(r.seen / SLOT) * SLOT),
    })),
    episodes, measuredOrderWindows, zeroOrderEpisodes: measuredOrderWindows ? zeroOrderEpisodes : null,
  };
}

function period(hours, end) {
  const a = hours.get(end - 2 * HOUR);
  const b = hours.get(end - HOUR);
  if (![a, b].every(r => r && r.healthy !== false && count(r.starts) && count(r.completed)
    && r.completed <= r.starts && r.sessions > 0 && count(r.sessions))) return null;
  return { starts: a.starts + b.starts, completed: a.completed + b.completed };
}

function compare(hours, end, minStarts) {
  const current = period(hours, end);
  if (!current || current.starts < minStarts) return 'unknown';
  const history = Array.from({ length: 28 }, (_, i) => period(hours, end - (i + 1) * DAY));
  const valid = history.filter(r => r?.starts > 0);
  if (history.includes(null) || valid.length < 14 || quantile(history.map(r => r.starts), 0.5) < 8) return 'unknown';
  const baselineRate = quantile(valid.map(r => r.completed / r.starts), 0.5);
  if (!baselineRate) return 'unknown';
  return stillLow({ started: current.starts, purchased: current.completed, baselineRate }) ? 'low' : 'normal';
}

// A quiet hour or a missing report may break confirmation, but never proves recovery.
function rateCandidates(hours, from, until, minStarts) {
  const incidents = [];
  let streak = 0;
  let open = false;
  for (let end = from + HOUR; end <= until; end += HOUR) {
    const status = compare(hours, end, minStarts);
    if (status === 'normal') open = false;
    streak = status === 'low' ? streak + 1 : 0;
    if (streak >= 2 && !open) {
      incidents.push({ windowEnd: iso(end), ...period(hours, end) });
      open = true;
    }
  }
  return incidents;
}

// Inputs are counts of sale/capture orders by normalized gateway family.
// Manual orders are excluded. A missing gateway key means zero only inside
// a complete hourly report. A missing report means unknown.
function gatewayCandidates(hours, from, until, minimumExpected = 5) {
  const keys = new Set();
  const series = new Map();
  for (const [t, row] of hours) {
    const g = row.gateways;
    if (row.healthy === false || !g || typeof g !== 'object' || Array.isArray(g)
      || !Object.values(g).every(count)) continue;
    const entries = Object.entries(g).filter(([key]) => key !== 'manual');
    for (const [name] of entries) keys.add(name);
    series.set(t, { counts: new Map(entries), total: sum(entries, ([, n]) => n) });
  }
  const incidents = [];
  for (const key of keys) {
    let open = false;
    for (let t = from; t < until; t += HOUR) {
      if (!series.has(t)) continue;
      if (series.get(t).counts.get(key)) { open = false; continue; }
      if (open) continue;
      let start = t + HOUR;
      let others = 0;
      for (let i = 0; i < 12; i++) {
        const row = series.get(start - HOUR);
        if (!row || row.counts.get(key)) break;
        start -= HOUR;
        others += row.total;
      }
      if (others < minimumExpected) continue;
      let all = 0;
      let own = 0;
      for (let s = start - 28 * DAY; s < start; s += HOUR) {
        const row = series.get(s);
        if (!row) { all = 0; break; }
        all += row.total;
        own += row.counts.get(key) || 0;
      }
      if (all >= 100 && own / all >= 0.2 && others * (own / all) >= minimumExpected) {
        incidents.push({ key, windowEnd: iso(t + HOUR), absentFrom: iso(start), others, priorShare: own / all });
        open = true;
      }
    }
  }
  return incidents.sort((a, b) => a.windowEnd.localeCompare(b.windowEnd));
}

function auditHourly({ from, until, hours, orders = [] }) {
  const history = index(hours, HOUR);
  const orderMap = index(orders, SLOT);
  const zeroCompleted = [];
  let complete = 0;
  let enough = 0;
  // Two whole hours of shopping activity, with completions hypothetically
  // removed. Count only possible starts fully inside the evaluation range.
  const sensitivity = [4, 6, 8, 10, 12, 15].map(minStarts => ({
    minStarts, eligible: 0, zeroCompleted: 0, alsoZeroOrders: 0, ordersUnknown: 0,
  }));
  let measuredOutageStarts = 0;
  for (let end = from + HOUR; end <= until; end += HOUR) {
    const current = period(history, end);
    if (!current) continue;
    complete++;
    if (end - 2 * HOUR >= from) {
      measuredOutageStarts++;
      for (const row of sensitivity) {
        if (current.starts < row.minStarts) continue;
        row.eligible++;
        if (current.completed !== 0) continue;
        row.zeroCompleted++;
        const created = orderCount(orderMap, end);
        if (created === 0) row.alsoZeroOrders++;
        if (created === null) row.ordersUnknown++;
      }
    }
    if (current.starts < 12) continue;
    enough++;
    if (current.completed === 0) zeroCompleted.push({
      windowEnd: iso(end), starts: current.starts, created: orderCount(orderMap, end),
    });
  }
  return {
    complete, enough, zeroCompleted, measuredOutageStarts, sensitivity,
    min12: rateCandidates(history, from, until, 12),
    min15: rateCandidates(history, from, until, 15),
    gateway: gatewayCandidates(history, from, until),
    gatewaySensitivity: [4, 5, 6].map(n => gatewayCandidates(history, from, until, n).length),
  };
}

export function auditCheckout(input) {
  const { from, until } = input;
  if (![from, until].every(t => count(t) && t % HOUR === 0) || until <= from) throw new Error('Invalid time range');
  if (!input.observations && !input.hours) throw new Error('No input series');
  return {
    ...(input.observations && { observed: auditObserved(input) }),
    ...(input.hours && { finalReportsOnly: auditHourly(input) }),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.argv[2]) throw new Error('Usage: node scripts/checkout-detection-audit.mjs <aggregates.json>');
  console.log(JSON.stringify(auditCheckout(JSON.parse(readFileSync(process.argv[2], 'utf8'))), null, 2));
}
