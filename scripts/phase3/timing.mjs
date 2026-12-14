// Local, read-only Phase 3 measurements. Never fetch, dispatch, or page.
// Inputs are reduced exports. Do not save private runs or snapshots in Git.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { sensitivity } from './payments.mjs';
import { hourlyReview } from '../../workers/shopify-completion.mjs';

const minute = 60_000, tick = 5 * minute, hour = 60 * minute;
const iso = t => new Date(t).toISOString();
const count = x => Number.isSafeInteger(x) && x >= 0;
const validRow = r => [r.t, r.sessions, r.starts, r.completed].every(count) && r.t % hour === 0
  && r.sessions >= r.starts && r.starts >= r.completed;

function indexBy(rows, key) {
  const map = new Map(rows.map(row => [row[key], row]));
  assert.equal(map.size, rows.length, 'Duplicate slot or hour');
  return map;
}

// A clash means sharing a 5-minute dispatch bucket. Workflow creation is
// not a Shopify request time. A delay decision uses only previously visible
// jobs. updatedAt approximates a heartbeat and is not the real heartbeat.
export function auditCadence({ from, until, watches, core, batches = [] }) {
  assert.ok(count(from) && count(until) && from % hour === 0 && until % hour === 0
    && until > from && until - from <= 31 * 24 * hour, 'Select complete hours');
  const runs = watches.map(r => ({ start: Date.parse(r.createdAt), end: Date.parse(r.updatedAt) }))
    .sort((a, b) => a.start - b.start);
  assert.ok(runs.length && runs.every(r => Number.isFinite(r.start) && r.end >= r.start));
  assert.ok(runs[0].end <= from, 'Include a prior completed watch for the first decision');
  assert.ok(core.length && core.every(r => count(r.start) && count(r.finish) && count(r.slot)
    && r.finish >= r.start && r.start >= r.slot && r.finish < r.slot + 30 * minute));
  assert.equal(indexBy(core, 'slot').size, core.length);
  assert.ok(batches.every(r => count(r.start) && count(r.finish) && r.finish >= r.start));
  const buckets = new Set(runs.map(r => Math.floor(r.start / tick) * tick));
  const lead = core.map(r => r.start - r.slot).sort((a, b) => a - b);
  const tail = core.map(r => r.finish - r.slot).sort((a, b) => a - b);
  const median = sorted => (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2;
  const delay = median(lead), finish = median(tail);
  function replay(step, offset, stagger = false) {
    let deferred = 0, simultaneous = 0, activeOverlap = 0, batchOverlap = 0;
    const slots = [];
    for (let t = from + offset * minute; t < until; t += step * minute) {
      const prior = runs.findLast(r => r.start < t);
      // Near the 18-minute dispatch threshold or a job already active,
      // wait one tick and schedule the next slot from the shifted time.
      if (stagger && prior && (t - prior.end < 2 * minute || t - prior.end >= 18 * minute)) {
        t += tick;
        if (t >= until) break;
        deferred++;
      }
      slots.push(t);
      if (buckets.has(t)) simultaneous++;
      if (runs.some(r => r.start < t + finish && r.end > t + delay)) activeOverlap++;
      if (batches.some(r => r.start < t + finish && r.finish > t + delay)) batchOverlap++;
    }
    const gaps = slots.slice(1).map((t, i) => (t - slots[i]) / minute);
    return { step, offset, stagger, slots: slots.length, deferred, simultaneous, activeOverlap, batchOverlap,
      minGap: gaps.length ? Math.min(...gaps) : null, maxGap: gaps.length ? Math.max(...gaps) : null };
  }
  return {
    watchRuns: runs.filter(r => r.start >= from && r.start < until).length,
    modeledStartSeconds: delay / 1000, modeledEndSeconds: finish / 1000,
    actual: { slots: core.length, sameTick: core.filter(r => buckets.has(r.slot)).length,
      watchOverlap: core.filter(c => runs.some(r => r.start < c.finish && r.end > c.start)).length,
      batchOverlap: core.filter(c => batches.some(r => r.start < c.finish && r.finish > c.start)).length },
    candidates: [replay(30, 15), ...[0, 5, 10, 15].map(off => replay(20, off)), replay(20, 15, true)],
  };
}

// Match only scheduled :05/:35 deliveries and keep the first version seen.
// Empty, incomplete, late and future values can never prove a zero.
export function auditEarlyFlow({ from, asOf, snapshots, ticks }) {
  assert.ok(count(from) && from % hour === 0 && count(asOf) && asOf >= from && asOf - from <= 35 * 24 * hour);
  assert.ok(Array.isArray(ticks) && ticks.every(count));
  const clock = [...ticks].filter(t => t <= asOf).sort((a, b) => a - b);
  const reads = snapshots.map(item => {
    const time = Date.parse(item.scheduledAt), received = Date.parse(item.receivedAt);
    assert.ok(Number.isFinite(time) && received >= time - minute && received <= time + 25 * minute);
    const end = Math.floor(time / hour) * hour;
    assert.ok(item.hours.length === 48 && item.hours.every((r, i) =>
      validRow(r) && r.t === end - (48 - i) * hour), 'Invalid Flow series');
    const slot = Math.floor(time / (hour / 2)) * (hour / 2) + tick;
    assert.equal(time, slot, 'Expected :05 or :35');
    return { slot, time, received, item };
  }).filter(r => r.received <= asOf && r.time <= asOf).sort((a, b) => a.time - b.time);
  const bySlot = indexBy(reads, 'slot');
  const comparisons = [];
  let expected = 0, delivered = 0, pairsDue = 0, pairs = 0, revised = 0, lateZero = 0;
  let references = 0, revisedAfterSecond = 0, zeroAfterSecond = 0, timingEligible = 0, timingBy100 = 0;
  let zeroPairs = 0, zeroPairsWithReference = 0;
  const observed = [];
  for (let at = from + tick; at <= asOf; at += hour / 2) {
    expected++;
    if (bySlot.has(at)) { delivered++; observed.push((bySlot.get(at).received - at) / 1000); }
  }
  for (let end = from; end + tick <= asOf; end += hour) {
    const first = bySlot.get(end + tick), second = bySlot.get(end + 35 * minute);
    const a = first?.item.hours.at(-1), b = second?.item.hours.at(-1);
    const entry = { hour: iso(end - hour), first: a ? [a.starts, a.completed] : null,
      second: b ? [b.starts, b.completed] : null, due: end + 35 * minute <= asOf };
    comparisons.push(entry);
    if (!entry.due) continue;
    pairsDue++;
    if (!a || !b) continue;
    pairs++;
    if (a.starts !== b.starts || a.completed !== b.completed) revised++;
    if (a.completed === 0 && b.completed > 0) lateZero++;
    const possible = a.starts >= 8 && b.starts >= 8 && a.completed === 0 && b.completed === 0;
    if (possible) zeroPairs++;
    // A later observation of the same source is not a ground truth label.
    const reference = reads.find(r => r.received >= end + 24 * hour && r.received < end + 25 * hour)
      ?.item.hours.find(r => r.t === end - hour);
    if (reference?.sessions) {
      references++;
      if (possible) zeroPairsWithReference++;
      if (b.starts !== reference.starts || b.completed !== reference.completed) revisedAfterSecond++;
      if (b.completed === 0 && reference.completed > 0) zeroAfterSecond++;
    }
    const check1 = clock.find(t => t >= first.received);
    const check2 = clock.find(t => t >= second.received);
    // Timing experiment only. Preserve observed starts and real receipt/cron
    // times but inject no completions and no orders, including the partial
    // hour. Do not count this as a real sales incident or notification.
    if (check1 == null || check2 == null || check1 >= second.received
      || reads.some(r => r.time > second.time && r.received <= check2)) continue;
    entry.firstCheck = iso(check1);
    entry.secondCheck = iso(check2);
    const injected = r => ({ scheduledAt: r.item.scheduledAt, receivedAt: r.item.receivedAt,
      hours: [{ ...r.item.hours.at(-1), completed: 0 }] });
    const previous = hourlyReview(null, injected(first), 0, check1);
    if (hourlyReview(previous, injected(second), 0, check2)?.status !== 'review') continue;
    entry.injectedSeconds = (check2 - end + hour) / 1000;
    timingEligible++;
    if (entry.injectedSeconds <= 6000) timingBy100++;
  }
  return { expected, delivered, pairsDue, pairs, revised, lateZero, references, zeroPairs, zeroPairsWithReference, revisedAfterSecond,
    zeroAfterSecond, timingEligible, timingBy100, minReceiptSeconds: observed.length ? Math.min(...observed) : null,
    maxReceiptSeconds: observed.length ? Math.max(...observed) : null, comparisons };
}

// Final hourly aggregates give a retrospective screen, not timestamped
// deliveries. Keep all completions as a veto even if labeled bot. A
// missing order history is distinct from a recorded zero.
export function auditExposure({ all, human, bots, orders }) {
  assert.ok(all.length && all.every((r, i) => validRow(r) && (!i || r.t === all[i - 1].t + hour)));
  const index = indexBy(human, 't'), other = bots ? indexBy(bots, 't') : null;
  const pushes = orders ? indexBy(orders, 't') : null;
  const rows = all.map(row => {
    const h = index.get(row.t), b = other?.get(row.t);
    assert.ok(h && validRow(h) && ['starts', 'completed', 'sessions'].every(k => row[k] >= h[k]));
    if (other) assert.ok(b && validRow(b) && ['starts', 'completed', 'sessions'].every(k =>
      row[k] === h[k] + b[k]), 'Segment mismatch');
    const n = pushes?.get(row.t)?.orders, m = pushes?.get(row.t + hour / 2)?.orders;
    return { hour: iso(row.t), all: row.starts, human: h.starts, completed: row.completed,
      botCompletion: b?.completed, orders: count(n) && count(m) ? n + m : null };
  });
  const group = (field, min) => {
    const selected = rows.filter(v => v[field] >= min);
    const zero = selected.filter(v => v.completed === 0);
    return { field, min, eligible: selected.length, zeroCompleted: zero.length,
      zeroNoOrders: !pushes || zero.some(v => v.orders == null) ? null : zero.filter(v => v.orders === 0).length };
  };
  return { hours: rows.length, botSalesHours: other ? rows.filter(v => v.botCompletion > 0).length : null,
    incompleteOrderHours: rows.filter(v => v.orders === null).length,
    thresholds: [group('all', 8), ...[6, 7, 8].map(n => group('human', n))],
    priorReviewHours: rows.filter(r => r.all >= 8 && r.completed === 0 && r.orders === 0)
      .map(({ hour, all, human }) => ({ hour, all, human })),
    extraOneStart: pushes ? rows.filter(v => v.all === 7 && v.completed === 0 && v.orders === 0).length : null };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 3) throw Error('Usage: node scripts/phase3/timing.mjs <private-input.json>');
  const data = JSON.parse(readFileSync(process.argv[2], 'utf8').replace(/^\uFEFF/, ''));
  const report = { cadence: auditCadence(data.cadence), flow: auditEarlyFlow(data.flow),
    recent: data.recent ? auditExposure(data.recent) : null,
    exposure: auditExposure(data.exposure), prior: data.prior ? auditExposure(data.prior) : null };
  if (data.history) {
    assert.deepEqual(data.exposure.all, data.history.hours.filter(x => x.t >= data.history.from && x.t < data.history.until)
      .map(({ t, sessions, starts, completed }) => ({ t, sessions, starts, completed })));
    assert.deepEqual(data.exposure.orders, data.history.orders);
    const original = sensitivity(data.history), tested = sensitivity(data.history, { reviewTraffic: data.exposure.human });
    report.comparison = { existingRule: original.all, allStarts: original.withReviews, humanStarts: tested.withReviews,
      humanScreen: tested.oneHour, urgentUnchanged: tested.urgentOnly };
  }
  console.log(JSON.stringify(report, null, 2));
}
