import {
  config,
  delegatedNotifications,
  ga,
  getState,
  setState,
  logAlert,
  heartbeat,
  median,
  requireEnv,
  site,
  telegram,
  workerHealthy,
} from './monitor-lib.mjs';
import {
  appendCoverage,
  baselineForRollingWindow,
  baselineForSlot,
  businessAlert,
  businessRecoveryAlert,
  countsForWindow,
  durationText,
  emptyWindowAlert,
  evaluateCheckoutCompletion,
  gaDate,
  RULE_COPY,
  hoursForWindow,
  isEmptyWindow,
  nextEmptyState,
  nextRuleState,
  slotsToJudge,
  propertyMinuteNow,
  minuteToMs,
  rollingWindowEndingAt,
  settledLagMinutes,
  settledWindow,
  shouldRecordAlert,
  topScreensForEvent,
  watchVerdictLine,
} from './ga4-anomaly-lib.mjs';
import { shopifyPrimary } from '../workers/shopify-completion.mjs';
import { sampleRecentCommerce } from './recent-commerce.mjs';
import { investigate } from './investigator.mjs';

const validateOnly = process.env.VALIDATE_GA4 === 'true';
requireEnv({ needsD1: !validateOnly });

const EVENT_NAMES = ['page_view', 'view_item', 'add_to_cart', 'begin_checkout', 'purchase'];
const settings = config.ga4.realtime;
// Daily and realtime rules arm independently.
const mode = settings.mode || config.ga4.mode;
const simulated = process.env.SIMULATE_ZERO === 'true';

function eventFilter() {
  return {
    filter: {
      fieldName: 'eventName',
      inListFilter: { values: EVENT_NAMES },
    },
  };
}

const timeZone = config.ga4.timezone;
const slotMinutes = Number(settings.window_minutes) || 30;
const baselineDays = Number(config.ga4.baseline_days) || 28;
const completionSettings = settings.checkout_completion || {};
const rolling = (slot) => rollingWindowEndingAt(slot, {
  durationMinutes: Number(completionSettings.window_minutes) || 120, timeZone,
});
// Separate from settled GA4. Keep only the latest aggregate and never let
// unavailable realtime data stop the regular, delayed funnel checks.
if (!validateOnly && !simulated) {
  try {
    const recent = await sampleRecentCommerce(ga).catch(() => null);
    await setState('ga4:realtime:commerce', recent || { checkedAt: new Date().toISOString(), unavailable: true });
  } catch {
    console.warn(JSON.stringify({ event: 'recent_commerce_unavailable' }));
  }
}
const frontier = await ga('runReport', {
  dateRanges: [{ startDate: 'yesterday', endDate: 'today' }],
  dimensions: [{ name: 'dateHourMinute' }],
  metrics: [{ name: 'eventCount' }],
  dimensionFilter: { filter: { fieldName: 'eventName', stringFilter: { value: 'page_view' } } },
  orderBys: [{ dimension: { dimensionName: 'dateHourMinute' }, desc: true }],
  limit: '1',
}).then((report) => report.rows?.[0]?.dimensionValues?.[0]?.value);
const nowMs = Date.now();
const frontierMs = minuteToMs(frontier, timeZone);
if (!Number.isFinite(frontierMs) || frontierMs > nowMs || propertyMinuteNow(frontierMs, timeZone) !== frontier) {
  if (!validateOnly) await heartbeat('layer4', { kind: 'realtime', status: 'error', note: 'missing or invalid GA4 frontier' });
  console.log(JSON.stringify({ event: 'ga4_frontier_unavailable' }));
  process.exit(0);
}
const margin = Number(settings.frontier_margin_minutes) || 120;
const lagMinutes = settledLagMinutes(nowMs, frontier, {
  timeZone, minLag: Number(settings.settled_lag_minutes) || 120,
  margin, maxLag: Number(settings.max_lag_minutes) || 480,
});
// The max lag is a health threshold. Never move a cursor over data
// that the frontier itself says is still outstanding.
const latestReadyMs = frontierMs + 60_000 - margin * 60_000;
const stalled = nowMs - latestReadyMs > (Number(settings.max_lag_minutes) || 480) * 60_000;
const newest = stalled
  ? settledWindow(latestReadyMs, { timeZone, lagMinutes: 0, slotMinutes })
  : settledWindow(nowMs, { timeZone, lagMinutes, slotMinutes });
const cursor = validateOnly ? null : await getState('ga4:realtime:cursor') || await getState('ga4:realtime:last');
const priorEmpty = validateOnly ? null : await getState('ga4:realtime:empty');
// On first use an empty report has no previous cursor to hold it in place.
const firstRetry = priorEmpty?.retry?.[0];
const resume = cursor?.windowStartMs ?? (firstRetry ? minuteToMs(firstRetry, timeZone) - slotMinutes * 60_000 : undefined);
const slots = slotsToJudge(resume, newest, {
  timeZone, slotMinutes, batchSize: settings.catch_up_slots_per_run || 6,
});
const checkedAt = new Date(nowMs).toISOString();
const coverage = validateOnly ? {} : await getState('ga4:realtime:coverage') || {};
coverage.checkedAt = appendCoverage(coverage.checkedAt, checkedAt);
if (!slots.length) {
  await setState('ga4:realtime:coverage', coverage);
  const idle = { kind: 'realtime', event: 'no_new_slot', newest: newest.key, frontier };
  if (stalled || nowMs - Date.parse(cursor?.checkedAt) >= 60 * 60_000) idle.status = 'error';
  await heartbeat('layer4', idle);
  console.log(JSON.stringify(idle));
  process.exit(0);
}

// One report covers the entire batch, including every rolling window and
// its own baseline. Anchor dates to the batch even when several days late.
const first = rolling(slots[0]);
const last = slots.at(-1);
const baselineStart = (window) => propertyMinuteNow(window.startMs - baselineDays * 86_400_000, timeZone);
function funnelQuery() {
  return {
    dateRanges: [{ startDate: gaDate(baselineStart(first)), endDate: gaDate(last.endStamp) }],
    dimensions: [{ name: 'dateHourMinute' }, { name: 'eventName' }],
    metrics: [{ name: 'eventCount' }],
    dimensionFilter: {
      andGroup: {
        expressions: [
          eventFilter(),
          { filter: { fieldName: 'hour', inListFilter: { values: hoursForWindow({ startMs: first.startMs, endMs: last.endMs }, timeZone) } } },
        ],
      },
    },
    limit: '100000',
  };
}

const dropSettings = settings.drop || {};

/* The tracking cross-check confirms over more windows than the zero rules:
   a single window with an order but no GA4 purchase is ordinary timing. */
const dropRuleSettings = { ...settings, consecutive_zeros: Number(dropSettings.consecutive_windows) || settings.consecutive_zeros };
// Orders from POS, draft orders and other untracked channels can legitimately
// have no GA4 purchase, so the tracking cross-check arms on its own switch.
const purchaseTrackingMode = dropSettings.purchase_tracking_mode || 'observe';

// Which pages were producing the events: one extra realtime query, only when
// an armed rule is about to page, cached for the run.
const screens = new Map();
async function screensEvidence(eventName, window) {
  if (!screens.has(window.key)) screens.set(window.key, ga('runReport', {
    dateRanges: [{ startDate: gaDate(window.startStamp), endDate: gaDate(window.endStamp) }],
    dimensions: [{ name: 'eventName' }, { name: 'unifiedScreenName' }, { name: 'dateHourMinute' }],
    metrics: [{ name: 'eventCount' }],
    dimensionFilter: eventFilter(),
    limit: '5000',
  }).then((report) => ({
    ...report,
    // Keep only the slot under judgement, then drop the minute column so the
    // rows look the way topScreensForEvent expects.
    rows: (report.rows || [])
      .filter((row) => {
        const stamp = row.dimensionValues?.[2]?.value || '';
        return stamp.length === 12 && stamp >= window.startStamp && stamp < window.endStamp;
      })
      .map((row) => ({ ...row, dimensionValues: row.dimensionValues.slice(0, 2) })),
  })).catch((error) => ({ error: String(error?.message || error) })));
  const report = await screens.get(window.key);
  if (report?.error) return '';
  const top = topScreensForEvent(report, eventName);
  const what = eventName === 'add_to_cart' ? '加入購物車' : '看商品';
  return top.length ? `${what}主要來自：${top.map((row) => `${row.screen}（${row.count}）`).join('、')}` : '';
}

// A batch walks rules in memory. Only the latest settled slot can notify.
// Persist rules before advancing the cursor so a failed write is retryable.
const states = new Map();
async function updateRule(rule, abnormal, detail, ruleWindow, historical, ruleMode = mode, ruleSettings = settings) {
  const key = `ga4:realtime:${rule}`;
  const previous = states.get(key) || await getState(key) || { consecutive: 0, active: false, lastAlertedAt: 0 };
  const now = Date.now();
  if (rule === 'checkout_completion_drop' && !historical && await delegatedNotifications()) ruleMode = 'observe';
  if (rule === 'checkout_completion_drop' && shopifyPrimary(shopify, now)) {
    // Keep GA4 diagnostics, but never build an alert streak behind Shopify
    // or issue an all-clear against unresolved Shopify evidence.
    if (!previous.active || shopify.active || shopify.status === 'abnormal') {
      abnormal = null;
      detail = { ...detail, primary: 'shopify' };
    }
  }
  if (previous.active && detail.pendingRecovery) abnormal = null;
  const { next, confirmed, recovered } = nextRuleState(previous, abnormal, now, ruleSettings, ruleWindow, { historical });
  if (next.duplicate) return { rule, window: ruleWindow.key, duplicate: true, recorded: false };
  next.detail = detail;
  const schedule = settings.realert_schedule_hours || settings.realert_hours;
  const shouldRecord = !previous.notified && shouldRecordAlert(previous, confirmed, now, schedule);

  if (shouldRecord) {
    next.active = true;
    next.lastAlertedAt = now;
    next.alertCount = (Number(previous.alertCount) || 0) + 1;
    next.firstAlertedAt = previous.active ? previous.firstAlertedAt : new Date(now).toISOString();
    const kind = ruleMode === 'armed' ? 'business_alert' : 'would_alert';
    await logAlert('layer4', kind, { rule, mode: ruleMode, alertCount: next.alertCount, abnormalSince: next.abnormalSince, ...detail });
    if (ruleMode === 'armed' && !previous.notified) {
      const evidenceEvent = rule.startsWith('begin_checkout') || rule === 'checkout_completion_drop' || rule === 'purchase_tracking_gap' ? 'add_to_cart' : 'view_item';
      const screensLine = await screensEvidence(evidenceEvent, ruleWindow);
      /* Never gates the alert, only the wording -- the same rule the order
         heartbeat follows for traffic. A probe with nothing to say must not
         be able to keep a real alert quiet. */
      const probeLine = watchVerdictLine(await getState('probe:watch:log'), ruleWindow, { nowMs: now });
      await telegram(businessAlert({
        rule,
        site: site.alertLabel || site.name || site.id,
        alertCount: next.alertCount,
        abnormalSince: next.abnormalSince,
        nowMs: now,
        window: ruleWindow,
        detail,
        screensLine,
        probeLine,
        runUrl: process.env.RUN_URL || '',
      }));
      next.notified = true;
      // First page only: walk the products shoppers are adding right now
      // through cart + shipping rates and post the evidence.
      // Never throws; a slow store cannot delay the alert itself.
      if (next.alertCount === 1) {
        const report = await screens.get(ruleWindow.key);
        await investigate({ rule, ruleLabel: RULE_COPY[rule]?.title || rule, screens: report?.error ? [] : topScreensForEvent(report, evidenceEvent, 10) });
      }
    }
  }

  if (recovered) {
    const startedAt = previous.abnormalSince || previous.firstAlertedAt;
    const lasted = durationText(startedAt, now);
    await logAlert('layer4', 'recovery', { rule, lasted, ...detail });
    if (ruleMode === 'armed' && previous.notified) {
      await telegram(businessRecoveryAlert({
        rule,
        site: site.alertLabel || site.name || site.id,
        window: ruleWindow,
        lastedMs: now - Date.parse(startedAt || ''),
        nowMs: now,
        detail,
        runUrl: process.env.RUN_URL || '',
      }));
    }
    next.notified = false;
    next.alertCount = 0;
    next.firstAlertedAt = null;
  }
  // Checkpoint effects per rule before any later rule can fail.
  if (historical) states.set(key, next);
  else {
    await setState(key, next);
    states.delete(key);
  }
  return {
    rule, abnormal, status: next.status, confirmed, recovered, consecutive: next.consecutive, recorded: shouldRecord, mode: ruleMode,
    window: ruleWindow.key, gapMinutes: next.gapMinutes, coverageGap: next.coverageGap, duplicate: next.duplicate,
  };
}

const [funnel, storefrontHealthy] = await Promise.all([ga('runReport', funnelQuery()), workerHealthy()]);

/* A truncated report looks exactly like a quiet store, which is the one
   failure this rewrite exists to prevent. Say so loudly rather than judging
   half a baseline. */
const truncated = Number(funnel.rowCount || 0) > (funnel.rows || []).length;
const malformed = !Array.isArray(funnel.rows) || funnel.rows.some((row) =>
  !/^\d{12}$/.test(row?.dimensionValues?.[0]?.value) || !EVENT_NAMES.includes(row?.dimensionValues?.[1]?.value)
  || !/^\d+$/.test(row?.metricValues?.[0]?.value));

if (validateOnly) {
  const current = countsForWindow(funnel, newest, EVENT_NAMES);
  const baseline = baselineForSlot(funnel, newest, EVENT_NAMES, median, baselineStart(newest).slice(0, 8));
  console.log(JSON.stringify({ mode: 'validate', window: newest, rows: (funnel.rows || []).length, rowCount: funnel.rowCount, truncated, malformed, current, baseline, storefrontHealthy }, null, 2));
  process.exit(0);
}

if (truncated || malformed) {
  const rule = truncated ? 'baseline_truncated' : 'invalid_report';
  await logAlert('layer4', 'data_quality', { rule, rowCount: funnel.rowCount, returned: funnel.rows?.length });
  await heartbeat('layer4', { status: 'error', window: newest.key, note: rule, rowCount: funnel.rowCount });
  console.error(JSON.stringify({ event: rule, window: newest.key }));
  process.exit(0);
}

const [lastOrder, orderLog, shopify] = await Promise.all([
  getState('orders:last'), getState('orders:log'), getState('shopify:checkout-completion'),
]);
const orderAge = (nowMs - Date.parse(lastOrder?.checkedAt)) / 60_000;
const orderCheckFresh = orderAge >= 0 && orderAge <= Number(dropSettings.purchase_tracking_check_max_age_minutes || 20)
  && Array.isArray(orderLog?.entries);
const observed = new Map();
function sample(window) {
  if (!observed.has(window.key)) {
    const current = countsForWindow(funnel, window, EVENT_NAMES);
    const baseline = baselineForSlot(funnel, window, EVENT_NAMES, median, baselineStart(window).slice(0, 8));
    const empty = !Object.values(current).some(Boolean) || isEmptyWindow(current, baseline, EVENT_NAMES, {
      storefrontHealthy: window.key === newest.key ? storefrontHealthy : true,
      pageViewMinMedian: Number(settings.page_view_min_median) || 10,
      nearlyEmptyRatio: Number(settings.nearly_empty_ratio) || undefined,
    });
    observed.set(window.key, { current, baseline, empty });
  }
  return observed.get(window.key);
}

function completionFor(window) {
  const names = ['begin_checkout', 'purchase'];
  const current = countsForWindow(funnel, window, names);
  const baseline = baselineForRollingWindow(funnel, window, names, median, { timeZone, baselineDays });
  const completion = evaluateCheckoutCompletion(current, baseline, completionSettings);
  // A missing half hour can distort both numerator and denominator.
  for (let t = window.startMs; t < window.endMs; t += slotMinutes * 60_000) {
    const slice = sample(settledWindow(t, { timeZone, lagMinutes: 0, slotMinutes }));
    if (slice.empty || slice.current.page_view === 0) {
      Object.assign(completion, { status: 'unknown', reason: 'incomplete_window', abnormal: false, canRecover: false });
      break;
    }
  }
  return { completion, current, baseline };
}

function zeroSignal(count, eligible) {
  return count > 0 ? false : eligible ? true : null;
}

async function judge(window, historical, current, baseline, completionWindow, completion) {
  const results = [];
  const check = async (rule, signal, detail, ruleMode, cfg, span = window) => {
    results.push(await updateRule(rule, signal, detail, span, historical, ruleMode, cfg));
  };
  await check('ga4_collection_zero',
    zeroSignal(current.page_view, storefrontHealthy && baseline.page_view >= settings.page_view_min_median),
    { current: { page_view: current.page_view }, baseline: { page_view: baseline.page_view }, storefrontHealthy });
  // A quiet campaign with almost no product views cannot establish a broken
  // button. Hold an open incident until actual add events resume.
  const requiredViews = Math.max(settings.add_to_cart_min_product_views ?? 10,
    Math.ceil(baseline.view_item * (settings.add_to_cart_min_view_ratio ?? 0.25)));
  await check('add_to_cart_zero',
    zeroSignal(current.add_to_cart, baseline.add_to_cart >= settings.add_to_cart_min_median
      && current.view_item >= requiredViews),
    { current: { add_to_cart: current.add_to_cart, view_item: current.view_item },
      baseline: { add_to_cart: baseline.add_to_cart, view_item: baseline.view_item }, requiredViews });
  await check('begin_checkout_zero',
    zeroSignal(current.begin_checkout, current.add_to_cart >= settings.begin_checkout_current_atc_min
      && baseline.begin_checkout >= settings.begin_checkout_min_median),
    { current: { add_to_cart: current.add_to_cart, begin_checkout: current.begin_checkout }, baseline: { begin_checkout: baseline.begin_checkout } });
  const round = (n) => n == null ? null : Math.round(n * 1000) / 1000;
  await check('checkout_completion_drop', completion.status === 'unknown' ? null : completion.abnormal, {
    current: {
      begin_checkout: completion.checkout, purchase: completion.purchase,
      checkout_to_purchase: round(completion.currentRate),
      estimated_abandonment: completion.currentRate === null ? null : round(Math.max(0, 1 - completion.currentRate)),
    },
    baseline: {
      begin_checkout: completion.baselineCheckout, checkout_to_purchase: round(completion.baselineRate),
      sample_days: completion.sampleDays,
    },
    absolute_drop: round(completion.absoluteDrop),
    reason: completion.reason, pendingRecovery: !completion.abnormal && !completion.canRecover,
  }, completionSettings.mode || 'observe', {
    ...settings, consecutive_zeros: Number(completionSettings.consecutive_windows) || 2,
  }, completionWindow);

  // A recent order and a several-hours-old GA4 slot are unrelated. Missing
  // source metadata cannot prove online payment. This rule stays in observe.
  const onlineOrder = orderCheckFresh && orderLog.entries.some((entry) => entry.source === 'web'
    && Number(entry.at) >= window.startMs && Number(entry.at) < window.endMs);
  await check('purchase_tracking_gap',
    zeroSignal(current.purchase, onlineOrder && baseline.purchase >= 1),
    { current: { purchase: current.purchase }, baseline: { purchase: baseline.purchase }, orderCheckFresh, onlineOrder },
    purchaseTrackingMode, dropRuleSettings);
  return results;
}

let emptyState = priorEmpty || {};
let checkpoint;
let latest;
const batch = { judged: [], missing: [], retry: [], newest: newest.key };
coverage.firstSlot ||= slots[0].key;
coverage.windowStarts ||= [];
for (const window of slots) {
  const historical = stalled || window.key !== newest.key;
  const { current, baseline, empty } = sample(window);
  const completionWindow = rolling(window);
  if (empty) {
    // Retry a whole missing batch together on the next run. A permanent
    // hole must remain visible without indefinitely blocking later slots.
    if (!priorEmpty?.retry?.includes(window.key)) {
      batch.retry = slots.filter((slot) => slot.startMs >= window.startMs
        && sample(slot).empty).map((slot) => slot.key);
      break;
    }
    emptyState = { ...nextEmptyState(emptyState, window), notified: Boolean(emptyState.notified) };
    const { consecutive } = emptyState;
    batch.missing.push(window.key);
    await logAlert('layer4', 'data_quality', {
      rule: 'window_empty', window: window.key, consecutive, frontier, lagMinutes,
      current: { page_view: current.page_view }, baseline: { page_view: baseline.page_view },
    });
    for (const rule of ['ga4_collection_zero', 'add_to_cart_zero', 'begin_checkout_zero', 'checkout_completion_drop', 'purchase_tracking_gap']) {
      await updateRule(rule, null, { reason: 'window_empty' },
        rule === 'checkout_completion_drop' ? completionWindow : window, historical);
    }
  } else {
    emptyState = { consecutive: 0, windowKey: window.key, checkedAt };
    if (simulated) current.add_to_cart = 0;
    const data = completionFor(completionWindow);
    const results = await judge(window, historical, current, baseline, completionWindow, data.completion);
    batch.judged.push(window.key);
    coverage.windowStarts = appendCoverage(coverage.windowStarts, new Date(window.startMs).toISOString());
    if (!historical) {
      latest = { current, baseline, checkoutCompletion: data.completion, results };
      await setState('ga4:realtime:last', {
        checkedAt, window: window.key, windowClock: window.clock, windowStartMs: window.startMs,
        windowEndMs: window.endMs, frontier, lagMinutes, newest: newest.key, current, baseline,
        checkoutCompletion: {
          window: completionWindow.key, current: data.current, baseline: data.baseline,
          abnormal: data.completion.abnormal, status: data.completion.status, reason: data.completion.reason,
        },
      });
    }
  }
  checkpoint = { windowStartMs: window.startMs, windowKey: window.key, newestKey: newest.key, checkedAt };
}

// On a continuing outage the latest slot can be awaiting its retry while
// the sixth confirmed empty is historical. Never page a resolved backlog.
const newestMissing = batch.missing.includes(newest.key)
  || (batch.retry[0] === newest.key && checkpoint?.windowStartMs === newest.startMs - slotMinutes * 60_000);
if (!stalled && newestMissing && storefrontHealthy && !emptyState.notified
  && emptyState.consecutive >= (Number(settings.empty_window_notify_after) || 6)) {
  const { current, baseline } = sample(newest);
  const window = newest;
  const { consecutive } = emptyState;
  const realtimePageView = await ga('runRealtimeReport', {
    minuteRanges: [{ startMinutesAgo: 29, endMinutesAgo: 0 }],
    metrics: [{ name: 'eventCount' }],
    dimensionFilter: { filter: { fieldName: 'eventName', stringFilter: { value: 'page_view' } } },
  }).then((report) => Number(report.rows?.[0]?.metricValues?.[0]?.value || 0)).catch(() => null);
  if (!await delegatedNotifications()) await telegram(emptyWindowAlert({
    site: site.alertLabel || site.name || site.id, consecutive, window,
    baselinePageView: baseline.page_view, currentPageView: current.page_view, realtimePageView,
    runUrl: process.env.RUN_URL || '',
  }));
  emptyState.notified = true;
}

for (const [key, value] of states) await setState(key, value);
await setState('ga4:realtime:coverage', coverage);
await setState('ga4:realtime:empty', { ...emptyState, retry: batch.retry });
if (checkpoint) await setState('ga4:realtime:cursor', checkpoint);
const result = { kind: 'realtime', mode, ...latest, batch };
if (stalled || (batch.missing.length && !latest)) result.status = 'error';
if (stalled) result.note = 'stalled_frontier';
await heartbeat('layer4', result);
console.log(JSON.stringify({ ok: result.status !== 'error', ...result, storefrontHealthy }, null, 2));
