// Pure decision code shared by the Worker and daily reporting. MY hours
// have a fixed UTC offset. The most recent (in-progress) hour never enters.
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const count = n => Number.isSafeInteger(n) && n >= 0;
const median = values => {
  const sorted = values.sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

export function freshCheckout(state, now) {
  const age = now - Date.parse(state?.scheduledAt);
  return age >= -60_000 && age <= 50 * 60_000 && state?.reason !== 'stale';
}

export function shopifyPrimary(state, now) {
  return Boolean(state?.active || (freshCheckout(state, now) && ['normal', 'abnormal'].includes(state.status)));
}

export function mergeCheckoutHistory(history, snapshot) {
  const end = snapshot.hours.at(-1).t + HOUR;
  const indexed = new Map();
  for (const row of [...(history?.hours || []), ...snapshot.hours]) {
    if (row.t >= end - 30 * DAY && row.t < end) indexed.set(row.t, row);
  }
  return { hours: [...indexed.values()].sort((a, b) => a.t - b.t) };
}

function period(indexed, end) {
  const rows = [indexed.get(end - 2 * HOUR), indexed.get(end - HOUR)];
  if (!rows.every(h => h && count(h.sessions) && h.sessions > 0 && count(h.starts)
    && count(h.completed) && h.sessions >= h.starts && h.starts >= h.completed)) return null;
  const starts = rows[0].starts + rows[1].starts;
  const completed = rows[0].completed + rows[1].completed;
  return { starts, completed, rate: starts ? completed / starts : null };
}

export function checkoutSignal(history, end, orders = null) {
  const indexed = new Map(history.hours.map(row => [row.t, row]));
  const current = period(indexed, end);
  const days = Array.from({ length: 28 }, (_, i) => period(indexed, end - (i + 1) * DAY)).filter(Boolean);
  const rates = days.filter(d => d.starts > 0).map(d => d.rate);
  const baselineRate = rates.length ? median(rates) : null;
  const baselineStarts = days.length ? median(days.map(d => d.starts)) : null;
  const result = {
    end, orders, ...current, baselineStarts, baselineRate, sampleDays: rates.length,
    status: 'unknown', reason: 'missing_hours',
  };
  if (!current) return result;
  if (current.starts >= 8 && !current.completed && orders === 0) {
    return { ...result, status: 'abnormal', reason: 'zero_with_no_orders' };
  }
  if (current.starts < 15) return { ...result, reason: 'low_sample' };
  if (rates.length < 14 || baselineStarts < 8 || !baselineRate) return { ...result, reason: 'weak_baseline' };
  if (current.rate >= baselineRate * 0.5) return { ...result, status: 'normal', reason: 'within_range' };
  if (baselineRate - current.rate < 0.15) return { ...result, reason: 'inconclusive_drop' };
  return { ...result, status: 'abnormal', reason: 'rate_drop' };
}

// A retry never confirms a reading. Two separate reports can corroborate a
// complete stop. For a rate drop require two distinct adjacent hourly windows.
export function advanceCheckout(previous, snapshot, signal, now) {
  const scheduled = Date.parse(snapshot.scheduledAt);
  const gap = scheduled - Date.parse(previous?.scheduledAt);
  if (!freshCheckout(snapshot, now) || gap <= 0 || previous?.end > signal.end) return null;
  const adjacent = gap >= 15 * 60_000 && gap <= 45 * 60_000 && previous.status === 'abnormal'
    && Date.parse(snapshot.receivedAt) - Date.parse(previous.receivedAt) >= 12 * 60_000;
  const low = signal.status === 'abnormal';
  const corroborated = low && adjacent && (signal.end - previous.end === HOUR
    || (signal.end === previous.end && previous.reason === 'zero_with_no_orders' && signal.reason === previous.reason));
  const active = Boolean(corroborated || (previous?.active && signal.status !== 'normal'));
  const checkedAt = new Date(now).toISOString();
  return {
    ...signal, checkedAt, scheduledAt: snapshot.scheduledAt, receivedAt: snapshot.receivedAt,
    active, openedAt: active ? previous?.openedAt || checkedAt : null,
  };
}
