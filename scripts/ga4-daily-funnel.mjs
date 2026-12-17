import {
  config,
  ga,
  getState,
  setState,
  logAlert,
  heartbeat,
  median,
  mytDate,
  requireEnv,
  site,
  telegram,
} from './monitor-lib.mjs';
import { dailyPublicStatus } from './ga4-public-status.mjs';
import { dailyFunnelAlert, dailyIssues, dailyQualityAlert, persistentDailyAnomalies, splitDailyAnomalies } from './ga4-daily-alert-lib.mjs';
import { businessCoverageForDate, coverageForDate, isDailyStageFresh } from './ga4-anomaly-lib.mjs';

requireEnv();

const stage = process.env.DAILY_STAGE === 'confirm' ? 'confirm' : 'primary';
/* Daily funnel arms independently from the realtime rules (see ga4-anomaly).
   Individual issues can graduate without turning the historically noisy
   revenue and segment observations into Telegram alerts. */
const mode = config.ga4.daily.mode || config.ga4.mode;
const targetDate = mytDate(-1).replaceAll('-', '');
const targetWeekday = new Date(`${mytDate(-1)}T12:00:00+08:00`).getUTCDay();
const FUNNEL_EVENTS = ['view_item', 'add_to_cart', 'begin_checkout', 'purchase'];

function dimensionFilter() {
  return { filter: { fieldName: 'eventName', inListFilter: { values: FUNNEL_EVENTS } } };
}

function pathGroup(path = '') {
  const clean = path.toLowerCase();
  if (clean.includes('golden-bull-award')) return 'campaign_page';
  if (clean.includes('/products/')) return 'product_page';
  return 'other_page';
}

function productGroup(itemName = '') {
  const clean = itemName.toLowerCase();
  if (clean.includes('laundry detergent') || clean.includes('detergent promo')) return 'laundry_products';
  if (clean.includes('aurora')) return 'aurora_products';
  return 'other_products';
}

function emptyStats() {
  return { view_item: 0, add_to_cart: 0, begin_checkout: 0, purchase: 0, purchasers: 0, transactions: 0, revenue: 0 };
}

function key(date, country, device, group) {
  return `${date}|${country || 'Unknown'}|${device || 'unknown'}|${group || 'other_page'}`;
}

function buildStats(eventReport, itemReport, globalReport, commerceReport) {
  const detailed = new Map();
  const products = new Map();
  const commerce = new Map();
  const dates = new Set();
  for (const row of eventReport.rows || []) {
    const [date, eventName, country, device, path] = (row.dimensionValues || []).map((value) => value.value || '');
    dates.add(date);
    const entryKey = key(date, country, device, pathGroup(path));
    if (!detailed.has(entryKey)) detailed.set(entryKey, emptyStats());
    detailed.get(entryKey)[eventName] += Number(row.metricValues?.[0]?.value || 0);
  }
  for (const row of itemReport.rows || []) {
    const [date, country, device, itemName] = (row.dimensionValues || []).map((value) => value.value || '');
    dates.add(date);
    const entryKey = key(date, country, device, productGroup(itemName));
    if (!products.has(entryKey)) products.set(entryKey, emptyStats());
    const stats = products.get(entryKey);
    stats.view_item += Number(row.metricValues?.[0]?.value || 0);
    stats.add_to_cart += Number(row.metricValues?.[1]?.value || 0);
    stats.begin_checkout += Number(row.metricValues?.[2]?.value || 0);
    stats.purchase += Number(row.metricValues?.[3]?.value || 0);
    stats.revenue += Number(row.metricValues?.[4]?.value || 0);
  }

  const global = new Map([...dates].map((date) => [date, emptyStats()]));
  for (const [entryKey, stats] of detailed) {
    const date = entryKey.split('|')[0];
    const total = global.get(date) || emptyStats();
    for (const eventName of FUNNEL_EVENTS) total[eventName] += stats[eventName];
    total.transactions += stats.transactions;
    total.revenue += stats.revenue;
    global.set(date, total);
  }
  for (const row of globalReport.rows || []) {
    const date = row.dimensionValues?.[0]?.value || '';
    const total = global.get(date) || emptyStats();
    total.purchasers = Number(row.metricValues?.[0]?.value || 0);
    total.transactions = Number(row.metricValues?.[1]?.value || total.transactions);
    total.revenue = Number(row.metricValues?.[2]?.value || total.revenue);
    global.set(date, total);
  }
  for (const row of commerceReport.rows || []) {
    const [date, country, device] = (row.dimensionValues || []).map((value) => value.value || '');
    const entryKey = key(date, country, device, 'commerce');
    const total = emptyStats();
    total.purchasers = Number(row.metricValues?.[0]?.value || 0);
    total.transactions = Number(row.metricValues?.[1]?.value || 0);
    total.revenue = Number(row.metricValues?.[2]?.value || 0);
    commerce.set(entryKey, total);
  }
  return { detailed, products, global, commerce };
}

function rates(stats) {
  return {
    view_to_atc: stats.view_item ? stats.add_to_cart / stats.view_item : 0,
    atc_to_checkout: stats.add_to_cart ? stats.begin_checkout / stats.add_to_cart : 0,
    checkout_to_purchase: stats.begin_checkout ? stats.purchase / stats.begin_checkout : 0,
    aov: stats.transactions ? stats.revenue / stats.transactions : 0,
  };
}

function compact(stats) {
  return { ...stats, ...rates(stats) };
}

function aggregateDetail(detailed, date, dimension, value) {
  const total = emptyStats();
  for (const [entryKey, stats] of detailed) {
    const [rowDate, country, device, group] = entryKey.split('|');
    const field = { country, device, group }[dimension];
    if (rowDate !== date || field !== value) continue;
    for (const fieldName of Object.keys(total)) total[fieldName] += stats[fieldName] || 0;
  }
  return total;
}

function addCommerceMetrics(target, commerce, date, dimension, value) {
  for (const [entryKey, stats] of commerce) {
    const [rowDate, country, device] = entryKey.split('|');
    const field = { country, device }[dimension];
    if (rowDate !== date || field !== value) continue;
    target.purchasers += stats.purchasers;
    target.transactions += stats.transactions;
    target.revenue += stats.revenue;
  }
  return target;
}

function sameWeekdayDates(allDates) {
  return allDates.filter((date) => {
    const iso = `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}`;
    return date !== targetDate && new Date(`${iso}T12:00:00+08:00`).getUTCDay() === targetWeekday;
  }).slice(-Number(config.ga4.daily.baseline_weekdays || 12));
}

function baselineFor(samples) {
  const fields = [...Object.keys(emptyStats()), 'view_to_atc', 'atc_to_checkout', 'checkout_to_purchase', 'aov'];
  return Object.fromEntries(fields.map((field) => [field, median(samples.map((sample) => compact(sample)[field] || 0))]));
}

function anomaliesFor(label, current, baseline) {
  const issues = dailyIssues(current, baseline, config.ga4.daily);
  /* Absolute revenue is deliberately report-only. Traffic, promotions,
     product mix and AOV can all move it without a storefront failure; using
     it as an anomaly made nearly every replayed day look broken. */
  return issues.length ? { label, issues, current: compact(current), baseline } : null;
}

/* The Dispatcher Cron runs each stage at its deadline and GitHub's own cron
   still lands the same stage hours later. The second delivery must not
   recompute the candidate or, once armed, send the daily alert twice. */
const candidateKey = `ga4:daily:candidate:${targetDate}`;
const confirmedKey = `ga4:daily:confirmed:${targetDate}`;
const rerunMs = Number(config.ga4.daily.rerun_after_hours || 12) * 3_600_000;
// A late GitHub cron can cross MY midnight and ask for today's confirmation
// before today's primary exists. The normal dispatcher still owns that slot.
if (stage === 'confirm' && process.env.GITHUB_EVENT_NAME === 'schedule'
    && !await getState(candidateKey) && (Date.now()+8*3600000)%86400000 < 14*3600000+55*60000) {
  console.log('Waiting for the scheduled GA4 primary');
  process.exit(0);
}
const priorStage = await getState(stage === 'primary' ? candidateKey : confirmedKey);
if (isDailyStageFresh(priorStage, stage, targetDate, Date.now(), rerunMs) && process.env.DAILY_FORCE !== 'true') {
  await heartbeat('layer4', { kind: 'daily-skip', stage, mode, targetDate, priorGeneratedAt: priorStage.generatedAt });
  console.log(JSON.stringify({ ok: true, kind: 'daily', stage, targetDate, status: 'already_recorded', priorGeneratedAt: priorStage.generatedAt }));
  process.exit(0);
}

const [eventReport, itemReport, globalReport, commerceReport] = await Promise.all([
  ga('runReport', {
    dateRanges: [{ startDate: `${Number(config.ga4.daily.lookback_days || 90)}daysAgo`, endDate: 'yesterday' }],
    dimensions: [
      { name: 'date' }, { name: 'eventName' }, { name: 'country' },
      { name: 'deviceCategory' }, { name: 'pagePath' },
    ],
    metrics: [{ name: 'eventCount' }],
    dimensionFilter: dimensionFilter(),
    limit: '250000',
  }),
  ga('runReport', {
    dateRanges: [{ startDate: `${Number(config.ga4.daily.lookback_days || 90)}daysAgo`, endDate: 'yesterday' }],
    dimensions: [{ name: 'date' }, { name: 'country' }, { name: 'deviceCategory' }, { name: 'itemName' }],
    metrics: [
      { name: 'itemsViewed' },
      { name: 'itemsAddedToCart' },
      { name: 'itemsCheckedOut' },
      { name: 'itemsPurchased' },
      { name: 'itemRevenue' },
    ],
    limit: '250000',
  }),
  ga('runReport', {
    dateRanges: [{ startDate: `${Number(config.ga4.daily.lookback_days || 90)}daysAgo`, endDate: 'yesterday' }],
    dimensions: [{ name: 'date' }],
    metrics: [{ name: 'totalPurchasers' }, { name: 'transactions' }, { name: 'purchaseRevenue' }],
    limit: '1000',
  }),
  ga('runReport', {
    dateRanges: [{ startDate: `${Number(config.ga4.daily.lookback_days || 90)}daysAgo`, endDate: 'yesterday' }],
    dimensions: [{ name: 'date' }, { name: 'country' }, { name: 'deviceCategory' }],
    metrics: [{ name: 'totalPurchasers' }, { name: 'transactions' }, { name: 'purchaseRevenue' }],
    limit: '10000',
  }),
]);

const { detailed, products, global, commerce } = buildStats(eventReport, itemReport, globalReport, commerceReport);
const baselineDates = sameWeekdayDates([...global.keys()].sort());
if (!global.has(targetDate) || baselineDates.length < Number(config.ga4.daily.baseline_min_samples || 8)) {
  throw new Error(`GA4 daily dataset incomplete: target=${targetDate}, weekday baseline samples=${baselineDates.length}`);
}

const targets = [{ label: 'all', current: global.get(targetDate), baseline: baselineFor(baselineDates.map((date) => global.get(date) || emptyStats())) }];
for (const [dimension, values] of Object.entries({
  country: ['Malaysia', 'Singapore'],
  device: ['mobile', 'desktop', 'tablet'],
  group: ['campaign_page', 'product_page'],
})) {
  for (const value of values) {
    const current = aggregateDetail(detailed, targetDate, dimension, value);
    const baselineSamples = baselineDates.map((date) => aggregateDetail(detailed, date, dimension, value));
    if (dimension === 'country' || dimension === 'device') {
      addCommerceMetrics(current, commerce, targetDate, dimension, value);
      baselineDates.forEach((date, index) => addCommerceMetrics(baselineSamples[index], commerce, date, dimension, value));
    }
    targets.push({
      label: `${dimension}:${value}`,
      current,
      baseline: baselineFor(baselineSamples),
    });
  }
}

for (const value of ['laundry_products', 'aurora_products', 'other_products']) {
  targets.push({
    label: `product:${value}`,
    current: aggregateDetail(products, targetDate, 'group', value),
    baseline: baselineFor(baselineDates.map((date) => aggregateDetail(products, date, 'group', value))),
  });
}

const anomalies = targets.map((target) => anomaliesFor(target.label, target.current, target.baseline)).filter(Boolean);
const dataQualityIssues = [];
const overallCurrent = global.get(targetDate);
if (overallCurrent.transactions > 0 && overallCurrent.revenue === 0) {
  dataQualityIssues.push({
    code: 'PURCHASE_REVENUE_MISSING',
    message: `${overallCurrent.transactions} transactions were recorded, but GA4 purchaseRevenue is zero`,
  });
}
// How much of the target day the realtime rules actually observed. Missing
// state means the coverage log has not started yet; do not report on it.
const coverageState = await getState('ga4:realtime:coverage');
const realtimeCoverage = businessCoverageForDate(coverageState, targetDate, config.ga4.timezone, config.ga4.realtime.window_minutes);
const executionCoverage = coverageState
  ? coverageForDate(coverageState.checkedAt, targetDate, config.ga4.timezone, config.ga4.realtime.window_minutes)
  : null;
if (realtimeCoverage && realtimeCoverage.ratio < Number(config.ga4.realtime.coverage_min_ratio || 0)) {
  dataQualityIssues.push({
    code: 'REALTIME_COVERAGE_LOW',
    message: `realtime observed ${realtimeCoverage.windows}/${realtimeCoverage.expected} windows (${Math.round(realtimeCoverage.ratio * 100)}%) on ${targetDate}`,
  });
}
const summary = {
  targetDate,
  stage,
  mode,
  baselineDates,
  generatedAt: new Date().toISOString(),
  overall: compact(overallCurrent),
  sevenDay: [...global.keys()].sort().slice(-7).map((date) => ({ date, ...compact(global.get(date)) })),
  segments: targets.slice(1).map((target) => ({ label: target.label, current: compact(target.current), baseline: target.baseline })),
  anomalies,
  dataQualityIssues,
  realtimeCoverage,
  executionCoverage,
};

if (stage === 'primary') {
  await setState(candidateKey, summary);
  if (anomalies.length) await logAlert('layer4', 'daily_candidate', summary);
  if (dataQualityIssues.length) await logAlert('layer4', 'data_quality', summary);
} else {
  const primary = await getState(candidateKey);
  if (!primary || primary.targetDate !== targetDate || primary.stage !== 'primary') {
    throw new Error(`GA4 daily primary is missing for ${targetDate}; confirm cannot pass without it`);
  }
  summary.primaryGeneratedAt = primary.generatedAt;
  const persistent = persistentDailyAnomalies(primary?.anomalies, anomalies);
  summary.persistent = persistent;
  const split = splitDailyAnomalies(persistent, {
    defaultMode: mode,
    issueModes: config.ga4.daily.issue_modes || {},
  });
  summary.armedPersistent = split.armed;
  summary.observedPersistent = split.observed;
  const primaryQualityCodes = new Set((primary?.dataQualityIssues || []).map((item) => item.code));
  summary.persistentDataQualityIssues = dataQualityIssues.filter((item) => primaryQualityCodes.has(item.code));
  if (split.observed.length) {
    await logAlert('layer4', 'would_alert', { ...summary, persistent: split.observed });
  }
  if (split.armed.length) {
    await logAlert('layer4', 'business_alert', { ...summary, persistent: split.armed });
    await telegram(dailyFunnelAlert({ site: site.alertLabel || site.name || site.id, targetDate, armed: split.armed, runUrl: process.env.RUN_URL || '' }));
  }
  if (summary.persistentDataQualityIssues.length) {
    const kind = mode === 'armed' ? 'data_quality_alert' : 'would_alert';
    await logAlert('layer4', kind, summary);
    if (mode === 'armed') {
      await telegram(dailyQualityAlert({ site: site.alertLabel || site.name || site.id, targetDate, issues: summary.persistentDataQualityIssues, runUrl: process.env.RUN_URL || '' }));
    }
  }
  await setState(confirmedKey, {
    generatedAt: summary.generatedAt,
    targetDate,
    stage,
    checkoutSegments: persistent.filter(row=>row.issues.includes('checkout_to_purchase')).length,
    persistentCount: persistent.length,
    armedPersistentCount: split.armed.length,
    persistentDataQualityCount: summary.persistentDataQualityIssues.length,
    primaryGeneratedAt: primary.generatedAt,
  });
}

await heartbeat('layer4', { kind: 'daily', stage, mode, targetDate, anomalyCount: anomalies.length });
console.log(JSON.stringify(dailyPublicStatus(summary), null, 2));
