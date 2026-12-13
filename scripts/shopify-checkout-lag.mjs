// Offline audit of private Flow snapshots. No network, alert or order data.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const HOUR = 3_600_000;
const SLOT = HOUR / 2;
const count = x => Number.isSafeInteger(x) && x >= 0;

export function auditCheckoutLag({ from, until, snapshots }) {
  if (![from, until].every(t => count(t) && t % HOUR === 0) || until <= from || until - from > 35 * 24 * HOUR) {
    throw new Error('Expected a range of 1 to 840 whole hours');
  }
  const runs = new Map();
  for (const item of snapshots) {
    const scheduled = Date.parse(item.scheduledAt);
    const seen = Date.parse(item.receivedAt);
    if (!Number.isFinite(scheduled) || !Number.isFinite(seen) || seen < scheduled - 60_000 || seen - scheduled > 25 * 60_000) {
      throw new Error('Invalid snapshot times');
    }
    const slot = Math.floor(scheduled / SLOT) * SLOT;
    if (runs.has(slot)) throw new Error('Duplicate scheduled slot');
    if (item.hours?.length !== 48) throw new Error('Expected 48 closed hours');
    const hours = new Map();
    const limit = Math.floor(scheduled / HOUR) * HOUR;
    for (const [i, row] of item.hours.entries()) {
      if (row.t !== limit - (48 - i) * HOUR || ![row.sessions, row.starts, row.completed].every(count)
        || row.completed > row.starts || row.starts > row.sessions) throw new Error('Invalid series');
      hours.set(row.t, row);
    }
    runs.set(slot, { seen, hours });
  }
  const scheduled = [...runs.keys()].filter(t => t >= from && t < until).length;
  const ordered = [...runs.values()].sort((a, b) => a.seen - b.seen);
  // A comparison uses only versions already received at the cutoff. The
  // reference is the first snapshot 24–25 hours later, never called final.
  const checkpoints = [30, 60, 120].map(minutes => ({
    minutes, missing: 0, noTraffic: 0, observed: 0, compared: 0, revised: 0,
    revisedStarts: 0, revisedCompletions: 0, zeroLaterPositive: 0,
  }));
  let referenceMissing = 0;
  for (let t = from; t < until; t += HOUR) {
    const end = t + HOUR;
    const versions = ordered.filter(s => s.seen >= end && s.hours.has(t));
    const reference = versions.find(s => s.seen >= end + 24 * HOUR && s.seen < end + 25 * HOUR)?.hours.get(t);
    if (!reference?.sessions) referenceMissing++;
    for (const c of checkpoints) {
      const visible = versions.findLast(s => s.seen <= end + c.minutes * 60_000)?.hours.get(t);
      if (!visible) { c.missing++; continue; }
      if (!visible.sessions) { c.noTraffic++; continue; }
      c.observed++;
      if (!reference?.sessions) continue;
      c.compared++;
      if (visible.starts !== reference.starts || visible.completed !== reference.completed) c.revised++;
      if (visible.starts !== reference.starts) c.revisedStarts++;
      if (visible.completed !== reference.completed) c.revisedCompletions++;
      if (visible.starts && !visible.completed && reference.completed) c.zeroLaterPositive++;
    }
  }
  return { scheduled, expected: (until - from) / SLOT, hours: (until - from) / HOUR, referenceMissing, checkpoints };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.argv[2]) throw new Error('Usage: node scripts/shopify-checkout-lag.mjs <snapshots.json>');
  console.log(JSON.stringify(auditCheckoutLag(JSON.parse(readFileSync(process.argv[2], 'utf8'))), null, 2));
}
