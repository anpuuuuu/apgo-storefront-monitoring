import assert from 'node:assert/strict';
import { base, at, iso, minute, half, hour, withLab } from './lab.mjs';
import { advanceCheckout, checkoutSignal, hourlyReview, evaluateCheckout } from '../../workers/shopify-completion.mjs';
import { runShopifyMonitor } from '../../workers/error-monitor/shopify-monitor.mjs';
import { observeCheckout } from '../../workers/error-monitor/checkout-review.mjs';
import { checkoutSnapshot, CHECKOUT_PREFIX, HUMAN_PREFIX } from '../../workers/error-monitor/shopify-checkout-hours.mjs';
import { auditCheckout } from '../checkout-detection-audit.mjs';

// Hourly starts are cohorts of sessions, not transaction attempts. A synthetic
// outage lasts four hours unless it is a shorter interruption.
const normal = { sessions: 100, starts: 10, completed: 4 };
const duration = name => name === 'one-hour-stop' ? 60 : name === 'two-hour-stop' ? 120 : 240;
function hourly(t, name, seen) {
  if (t < base || t >= at(duration(name))) return { t, ...normal };
  switch (name) {
    case 'one-hour-stop': case 'two-hour-stop': case 'stop': case 'stop-realtime': case 'unavailable-orders': return { t, ...normal, completed: 0 };
    case 'partial': return { t, ...normal, completed: 1 };
    case 'channel': return { t, ...normal, completed: 3 };
    case 'quiet-stop': return { t, sessions: 15, starts: 2, completed: 0 };
    case 'ads-paused': return { t, sessions: 15, starts: 2, completed: 1 };
    case 'promotion': return { t, sessions: 800, starts: 80, completed: 32 };
    case 'revision': return { t, ...normal, completed: seen < at(155) ? 0 : 4 };
    case 'dual-lag-realtime': case 'dual-lag': return { t, ...normal, completed: seen < at(185) ? 0 : 4 };
    default: throw new Error('Unknown checkout drill');
  }
}

function syntheticOrders(name, end, seen) {
  const rows = [];
  for (let t = base - 3 * hour; t < end; t += hour) {
    const completed = hourly(t, name, name === 'revision' ? Infinity : seen).completed;
    for (let i = 0; i < completed; i++) rows.push({ at: t + i * minute });
  }
  return rows;
}

async function trial(name, checkDelay = 1) {
  return withLab(async lab => {
    lab.put('shopify:checkout-history', { hours: Array.from({ length: 720 }, (_, i) =>
      ({ t: base + (i - 720) * hour, ...normal })) });
    const transitions = [], reviews = [];
    for (let m = 5; m <= 395; m += 30) {
      const end = Math.floor(at(m) / hour) * hour;
      const received = at(m) + 1000;
      const rows = Array.from({ length: 49 }, (_, i) => {
        const t = end + (i - 48) * hour;
        // Do not include any future completions in the in-progress hour.
        const h = t === end ? { sessions: 0, starts: 0, completed: 0 } : hourly(t, name, received);
        return { hour: iso(t), sessions: h.sessions, sessions_that_reached_checkout: h.starts,
          sessions_that_completed_checkout: h.completed };
      });
      const snapshot = checkoutSnapshot({ scheduledAt: iso(at(m)), rows }, received);
      lab.sql.prepare('INSERT INTO state(key,value) VALUES (?,?)').run(CHECKOUT_PREFIX + iso(at(m - 5)), JSON.stringify(snapshot));
      // Synthetic traffic is human here. The actual classifier still requires both deliveries.
      lab.sql.prepare('INSERT INTO state(key,value) VALUES (?,?)').run(HUMAN_PREFIX + iso(at(m - 5)), JSON.stringify({
        scheduledAt: snapshot.scheduledAt, receivedAt: iso(received + 200),
        hours: snapshot.hours.map(({ t, starts }) => ({ t, humanStarts: starts })),
      }));
      // Keep the initial one-minute model for a fair comparison and replay
      // the next five-minute Worker tick separately. Neither includes queueing.
      lab.minute = m + checkDelay;
      const entries = syntheticOrders(name, end, received);
      if (name.endsWith('-realtime')) {
        const paid = name === 'dual-lag-realtime' || m >= 270;
        lab.put('ga4:realtime:commerce', { checkedAt: iso(at(m - 10)), starts: 5,
          purchases: paid ? 2 : 0, latest: paid ? at(m - 15) : null });
      }
      if (name !== 'unavailable-orders') {
        lab.put('orders:last', { createdAt: iso(entries.at(-1).at), checkedAt: iso(at(m - 5)), receivedAt: iso(entries.at(-1).at) });
        lab.put('orders:log', { entries });
      }
      await runShopifyMonitor(lab.env, at(lab.minute));
      const s = lab.get('shopify:checkout-completion');
      if ((await observeCheckout(lab.env, () => at(lab.minute)))?.status === 'review') reviews.push(lab.minute);
      const previous = transitions.at(-1);
      if (s.reason !== previous?.reason || s.active !== previous?.active || s.awaitingVerification !== previous?.awaitingVerification) {
        transitions.push({ min: lab.minute, status: s.status, reason: s.reason, active: s.active, awaitingVerification: s.awaitingVerification,
          starts: s.starts, completed: s.completed, orders: s.orders });
      }
    }
    const open = transitions.find(t => t.active);
    assert.equal(lab.logs().filter(e => e.kind === 'checkout_review').length, 0);
    return { name, scenarioMinutes: duration(name), reviewed: reviews[0] ?? null, reviews, detected: open?.min ?? null,
      closed: transitions.find(t => t.min > open?.min && !t.active)?.min ?? null,
      alerts: lab.messages.filter(e => !e.silent).map(e => e.min),
      checks: lab.messages.filter(e => e.silent).map(e => e.min), transitions };
  });
}

export async function payments() {
  const scenarios = [], nextCron = [];
  for (const name of ['stop', 'one-hour-stop', 'two-hour-stop', 'partial', 'channel', 'quiet-stop', 'ads-paused', 'promotion',
    'unavailable-orders', 'revision', 'dual-lag', 'stop-realtime', 'dual-lag-realtime']) {
    scenarios.push(await trial(name));
    nextCron.push(await trial(name, 5));
  }
  // Independent offline comparison, with an artificial 25% channel losing
  // all its successes. It has no live feed of attempts or gateway counts.
  const hours = Array.from({ length: 720 + 10 }, (_, i) => {
    const t = base + (i - 720) * hour;
    const absent = t >= base && t < base + 8 * hour;
    return { t, ...normal, completed: absent ? 3 : 4, gateways: absent ? { B: 3 } : { A: 1, B: 3 } };
  });
  const report = auditCheckout({ hours, from: base, until: base + 10 * hour }).finalReportsOnly;
  const candidate = report.gateway.find(g => g.key === 'A');
  return { scenarios, nextCron, diagnosticOnly: { channelAbsentForMinutes: 480,
    firstCandidateMinutes: candidate ? (Date.parse(candidate.windowEnd) - base) / minute : null,
    priorShare: candidate?.priorShare, attemptsAvailable: false } };
}

// Private sensitivity study: preserve the observed hourly exposure and
// pre-incident counts, erase completions and order pushes for six hours.
// Score only complete horizons. Never publish raw series or customer data.
export function sensitivity({ from, until, hours, orders }, { reviewTraffic } = {}) {
  assert.ok([from, until].every(t => Number.isSafeInteger(t) && t % hour === 0) && until - from >= 6 * hour);
  const history = new Map(hours.map(h => [h.t, h]));
  // Only the diagnostic's minimum uses the alternative traffic segment.
  // Do not remove any recorded sale or change the two-hour baseline.
  const exposure = reviewTraffic && new Map(reviewTraffic.map(h => [h.t, h.starts]));
  if (exposure) assert.equal(exposure.size, reviewTraffic.length, 'Duplicate segment hour');
  const eligibleStarts = t => exposure ? exposure.get(t) : history.get(t).starts;
  const push = new Map(orders.map(o => [o.t, o.orders]));
  assert.equal(history.size, hours.length);
  assert.equal(push.size, orders.length);
  for (let t = from - (28 * 24 + 1) * hour; t < until; t += hour) {
    const h = history.get(t);
    assert.ok(h && h.healthy !== false && [h.sessions, h.starts, h.completed].every(n => Number.isSafeInteger(n) && n >= 0)
      && h.completed <= h.starts && h.starts <= h.sessions, 'Missing or unusable exposure');
  }
  for (let t = from; t < until; t += hour) {
    const n = eligibleStarts(t);
    assert.ok(Number.isSafeInteger(n) && n >= 0 && n <= history.get(t).starts, 'Missing or invalid review exposure');
  }
  for (let t = from - hour; t < until; t += half) {
    assert.ok(Number.isSafeInteger(push.get(t)) && push.get(t) >= 0, 'Missing order coverage');
  }
  // Count reviews on the unmodified history separately from later sales.
  // Sales next hour cannot determine if the previous hour was an incident.
  const control = { hours: 0, eligible: 0, reviews: 0, followedBySales: 0 };
  const scores = [];
  for (let onset = from; onset + 6 * hour <= until; onset += hour) {
    const clean = history.get(onset);
    const ordersBeforeInjection = push.get(onset) + push.get(onset + half);
    let reference;
    for (const delay of [5, 35]) {
      const t = onset + hour + delay * minute;
      reference = hourlyReview(reference, { scheduledAt: iso(t), receivedAt: iso(t + 1000), hours: [clean] },
        ordersBeforeInjection, t + 5 * minute);
    }
    control.hours++;
    if (eligibleStarts(onset) >= 8) control.eligible++;
    if (reference?.status === 'review' && eligibleStarts(onset) >= 8) {
      control.reviews++;
      if (history.get(onset + hour).completed || push.get(onset + hour) || push.get(onset + hour + half)) {
        control.followedBySales++;
      }
    }
    const first = history.get(onset).starts + history.get(onset + hour).starts;
    let state, detected = null, candidate = null, reviewed = null, guarded, confirmed = null, urgent = null;
    for (let h = 1; h <= 6 && !urgent; h++) {
      const end = onset + h * hour;
      const selected = [];
      for (let day = 0; day <= 28; day++) {
        for (const offset of [1, 2]) {
          const t = end - (day * 24 + offset) * hour;
          const row = history.get(t);
          selected.push({ t: row.t, starts: row.starts, sessions: row.sessions, completed: t < onset ? row.completed : 0 });
        }
      }
      const orderCount = h === 1 ? push.get(onset - hour) + push.get(onset - half) : 0;
      const signal = checkoutSignal({ hours: selected }, end, orderCount);
      for (const delay of [5, 35]) {
        const t = end + delay * minute;
        // A report after the six-hour fault cannot be counted as early warning.
        if (t + minute > onset + 6 * hour) break;
        const snapshot = { scheduledAt: iso(t), receivedAt: iso(t + 1000), hours: [selected[0]] };
        candidate = eligibleStarts(end - hour) >= 8 ? hourlyReview(candidate, snapshot, 0, t + minute) : null;
        if (candidate?.status === 'review') reviewed ??= (t + minute - onset) / minute;
        state = advanceCheckout(state, snapshot, signal, t + minute);
        if (state.active) detected ??= (t + minute - onset) / minute;
        // No archived GA4 realtime observations. Run the proposed fallback
        // path with no extra corroboration, not a manufactured GA4 zero.
        guarded = evaluateCheckout(guarded, snapshot, signal, t + minute);
        if (guarded.active) {
          confirmed ??= (t + minute - onset) / minute;
          if (!guarded.awaitingVerification) {
            urgent = (t + minute - onset) / minute;
            break;
          }
        }
      }
    }
    scores.push({ first, detected, reviewed, confirmed, urgent, onset });
  }
  const group = rows => ({
    starts: rows.length, by60: rows.filter(r => r.detected && r.detected <= 60).length,
    by100: rows.filter(r => r.detected && r.detected <= 100).length,
    by120: rows.filter(r => r.detected && r.detected <= 120).length,
    by180: rows.filter(r => r.detected && r.detected <= 180).length,
    by360: rows.filter(r => r.detected).length, missed: rows.filter(r => !r.detected).length,
  });
  // A candidate would require the same closed hour to remain at zero in
  // two deliveries plus no order push. With finalized aggregates we only
  // know the count at rest, not the values Flow would have delivered.
  const oneHour = [4, 6, 8, 10, 12, 15].map(minStarts => {
    const eligible = t => eligibleStarts(t) >= minStarts;
    const observedZero = t => eligible(t) && !history.get(t).completed && !push.get(t) && !push.get(t + half);
    const flagged = scores.filter(r => observedZero(r.onset));
    const additional = scores.filter(r => eligible(r.onset) && !(r.detected && r.detected <= 120));
    const matches = scores.filter(r => eligible(r.onset));
    return { minStarts, possibleEarly: matches.length, additional: additional.length,
      combinedBy120: group(scores).by120 + additional.length,
      observedZero: flagged.length, zeroClusters: flagged.filter((r, i) => !i || r.onset - flagged[i - 1].onset > hour).length };
  });
  const withReviews = group(scores.map(r => ({ detected: r.reviewed && (!r.confirmed || r.reviewed < r.confirmed)
    ? r.reviewed : r.confirmed })));
  const withoutRealtime = group(scores.map(r => ({ detected: r.confirmed })));
  const urgentOnly = group(scores.map(r => ({ detected: r.urgent })));
  return { from: iso(from), until: iso(until), control, all: group(scores), withReviews, withoutRealtime, urgentOnly, oneHour,
    belowEight: group(scores.filter(r => r.first < 8)), atLeastEight: group(scores.filter(r => r.first >= 8)) };
}
