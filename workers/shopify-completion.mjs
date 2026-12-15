// Pure decision code shared by the Worker and daily reporting. MY hours
// have a fixed UTC offset. Only closed hours enter rates. An in-progress
// completion can contradict zero sales but cannot establish recovery.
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

// Never join two different deliveries, or infer human completions from totals.
export function humanCheckoutHours(all, human) {
  if (!human || human.scheduledAt !== all.scheduledAt || human.hours?.length !== 48
    || all.hours.length !== 48) return null;
  const hours = [];
  for (const [i, full] of all.hours.entries()) {
    const { t, humanSessions: sessions, humanStarts: starts, humanCompleted: completed } = human.hours[i];
    if (t !== full.t || ![sessions, starts, completed].every(count) || completed > starts
      || starts > sessions || sessions > full.sessions || starts > full.starts || completed > full.completed
      || starts - completed > full.starts - full.completed) return null;
    hours.push({ t, sessions, starts, completed });
  }
  return { hours };
}

export function checkoutSignal(history, end, orders = null, all = null) {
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
  if (all) {
    const full = period(new Map(all.hours.map(row => [row.t, row])), end);
    if (!full) return { end, orders, status: 'unknown', reason: 'missing_hours' };
    Object.assign(result, {
      basis: 'human', allStarts: full.starts, allCompleted: full.completed,
      excludedStarts: full.starts - current.starts, incomplete: current.starts - current.completed,
      baselineIncomplete: days.length >= 14 ? median(days.map(d => d.starts - d.completed)) : null,
    });
    // A human zero alone must never bypass the independent stop checks as a rate drop.
    if (!current.completed && current.starts >= 8 && (full.completed || orders !== 0)) {
      return { ...result, reason: full.completed || orders > 0 ? 'conflicting_sales' : 'missing_orders' };
    }
  }
  if (current.starts >= 8 && !current.completed && orders === 0) {
    return { ...result, status: 'abnormal', reason: 'zero_with_no_orders' };
  }
  if (current.starts < 15) return { ...result, reason: 'low_sample' };
  if (rates.length < 14 || baselineStarts < 8 || !baselineRate) return { ...result, reason: 'weak_baseline' };
  if (current.rate >= baselineRate * 0.5) return { ...result, status: 'normal', reason: 'within_range' };
  if (baselineRate - current.rate < 0.15) return { ...result, reason: 'inconclusive_drop' };
  return { ...result, status: 'abnormal', reason: 'rate_drop' };
}

// Diagnostic only. A second independent delivery must still describe the
// same closed hour. A retry, a gap, or a revision cannot confirm a review.
export function hourlyReview(previous, snapshot, orders, now, minimum = 8) {
  const row = snapshot?.hours?.at(-1);
  const scheduled = Date.parse(snapshot?.scheduledAt);
  const received = Date.parse(snapshot?.receivedAt);
  if (!freshCheckout(snapshot, now) || !row || !Number.isFinite(received) || received > now
    || received < scheduled - 60_000 || received > scheduled + 25 * 60_000
    || row.t + HOUR !== Math.floor(scheduled / HOUR) * HOUR || !count(row.sessions)
    || !count(row.starts) || !count(row.completed) || row.sessions < row.starts
    || row.starts < minimum || row.completed !== 0 || orders !== 0) return null;
  const gap = scheduled - Date.parse(previous?.scheduledAt);
  const consecutive = previous?.t === row.t && gap >= 15 * 60_000 && gap <= 45 * 60_000
    && received - Date.parse(previous.receivedAt) >= 12 * 60_000;
  return { t: row.t, starts: row.starts, scheduledAt: snapshot.scheduledAt, receivedAt: snapshot.receivedAt,
    status: consecutive ? 'review' : 'pending' };
}

// A retry never confirms a reading. Two separate reports can corroborate a
// complete stop. For a rate drop require two distinct adjacent hourly windows.
function corroborates(previous, snapshot, signal) {
  const gap = Date.parse(snapshot.scheduledAt) - Date.parse(previous?.scheduledAt);
  return previous?.basis === signal.basis
    && (signal.basis !== 'human' || Date.parse(signal.humanAt) - Date.parse(previous?.humanAt) >= 12 * 60_000)
    && signal.status === 'abnormal' && gap >= 15 * 60_000 && gap <= 45 * 60_000
    && previous.status === 'abnormal' && Date.parse(snapshot.receivedAt) - Date.parse(previous.receivedAt) >= 12 * 60_000
    && (signal.end - previous.end === HOUR
      || (signal.end === previous.end && previous.reason === 'zero_with_no_orders' && signal.reason === previous.reason));
}

export function advanceCheckout(previous, snapshot, signal, now) {
  const scheduled = Date.parse(snapshot.scheduledAt);
  const gap = scheduled - Date.parse(previous?.scheduledAt);
  if (!freshCheckout(snapshot, now) || gap <= 0 || previous?.end > signal.end) return null;
  const active = Boolean(corroborates(previous, snapshot, signal) || (previous?.active && signal.status !== 'normal'));
  const checkedAt = new Date(now).toISOString();
  return {
    ...signal, checkedAt, scheduledAt: snapshot.scheduledAt, receivedAt: snapshot.receivedAt,
    active, openedAt: active ? previous?.openedAt || checkedAt : null,
  };
}

// Keep the two-hour signal and the one-hour diagnostic separate. A short
// realtime sample may veto a zero-sales page, never prove recovery.
export function recentCommerce(sample, now, since) {
  const age = now - Date.parse(sample?.checkedAt);
  if (!(age >= 0 && age <= 40 * 60_000) || !count(sample?.purchases) || !count(sample?.starts)) return 'unknown';
  if (sample.purchases > 0 && Number.isFinite(sample.latest) && sample.latest >= since
    && sample.latest <= Date.parse(sample.checkedAt) && Date.parse(sample.checkedAt) - sample.latest <= 30 * 60_000) return 'purchase';
  return sample.starts >= 3 && !sample.purchases && Date.parse(sample.checkedAt) - 30 * 60_000 >= since
    ? 'activity_without_purchase' : 'unknown';
}

export function evaluateCheckout(previous, snapshot, signal, now, { recent, newerOrder = false } = {}) {
  const next = advanceCheckout(previous, snapshot, signal, now);
  if (!next) return null;
  const since = signal.end - 2 * HOUR;
  const independent = recentCommerce(recent, now, since);
  const resumed = newerOrder || snapshot.partial?.completed > 0;
  const conflict = resumed || independent === 'purchase';
  if (signal.reason === 'zero_with_no_orders' && conflict) {
    // If both primary feeds lag, never describe a confirmed total stop.
    // Record uncertainty even when an incident had already been opened.
    return { ...next, status: 'unknown', reason: 'conflicting_sales', active: Boolean(previous?.active),
      awaitingVerification: Boolean(previous?.awaitingVerification), openedAt: previous?.openedAt || null };
  }
  // Without independent evidence the stop and a simultaneous source lag
  // are observationally identical. Keep detection time, distinguish urgency.
  if (signal.reason === 'zero_with_no_orders') {
    next.evidence = independent === 'activity_without_purchase' ? 'recent_activity' : 'unverified_zero';
  }
  const unverified = next.evidence === 'unverified_zero';
  const escalated = previous?.awaitingVerification && next.active && corroborates(previous, snapshot, signal)
    && (!unverified || next.end > previous.end);
  next.awaitingVerification = Boolean(next.active && !escalated
    && (!previous?.active ? unverified : previous.awaitingVerification));
  return next;
}
