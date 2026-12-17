import { buildAlert } from '../workers/alert-format.mjs';

export function splitDailyAnomalies(anomalies, { defaultMode = 'observe', issueModes = {} } = {}) {
  const armed = [];
  const observed = [];
  for (const anomaly of anomalies || []) {
    const armedIssues = [];
    const observedIssues = [];
    for (const issue of anomaly.issues || []) {
      const mode = issueModes[issue] || defaultMode;
      (mode === 'armed' ? armedIssues : observedIssues).push(issue);
    }
    if (armedIssues.length) armed.push({ ...anomaly, issues: armedIssues });
    if (observedIssues.length) observed.push({ ...anomaly, issues: observedIssues });
  }
  return { armed, observed };
}

export function persistentDailyAnomalies(primary, confirmation) {
  const confirmed = new Map((confirmation || []).map((item) => [item.label, new Set(item.issues || [])]));
  return (primary || []).flatMap((item) => {
    const confirmedIssues = confirmed.get(item.label);
    if (!confirmedIssues) return [];
    const issues = (item.issues || []).filter((issue) => confirmedIssues.has(issue));
    return issues.length ? [{ ...item, issues }] : [];
  });
}

/* Which buying steps were genuinely worse on one day, for one segment.
   A step counts only when all of these hold:

     1. the segment had enough volume today to compute a rate;
     2. it NORMALLY has that much volume too, or the usual rate it is
        compared with is itself noise;
     3. the step's outcome actually fell: fewer add-to-carts, checkouts or
        purchases than usual. A failing store loses something. A rate that
        drops while the count holds means more people arrived, not that
        fewer got through.

   On 2026-10-07 checkout_to_purchase paged red for desktop on 10-06:
   3 purchases from 13 checkouts against a usual 3 from 5. Not one purchase
   was missing. Replayed over every flag since 09-03, conditions 2 and 3
   remove 8 of 18, all desktop or tablet, including the three desktop
   checkout_to_purchase flags (usual checkouts 4 to 7.5). All five
   checkout_to_purchase drops in large segments stay, among them laundry
   products on 09-14 (9 purchases against a usual 42.5) and Singapore on
   09-15 (1 against 10.5). The price: desktop and tablet usually have fewer
   than ten checkouts a day, below the checkout floor, so a payment failure
   on those devices alone has to show up in another layer. */
const DAILY_STEPS = [
  { issue: 'view_to_atc', outcome: 'add_to_cart', from: 'view_item', volume: 'add_to_cart', floor: 'atc_min' },
  { issue: 'atc_to_checkout', outcome: 'begin_checkout', from: 'add_to_cart', volume: 'add_to_cart', floor: 'atc_min' },
  { issue: 'checkout_to_purchase', outcome: 'purchase', from: 'begin_checkout', volume: 'begin_checkout', floor: 'checkout_min' },
];

export function dailyIssues(current, baseline, settings) {
  return DAILY_STEPS.filter((step) => {
    const floor = settings[step.floor];
    const rate = current[step.from] ? current[step.outcome] / current[step.from] : 0;
    return current[step.volume] >= floor
      && baseline[step.volume] >= floor
      && baseline[step.issue] > 0
      && rate < baseline[step.issue] * settings.ratio_to_baseline
      && current[step.outcome] < baseline[step.outcome];
  }).map((step) => step.issue);
}

/* The daily funnel compares a whole day with the same weekday on earlier
   weeks, and only alerts once both the morning and the afternoon run agree.
   These say what was found the way the owner would: which part of the store,
   and which step of buying, in words rather than metric names. */
const ISSUE_WORDS = {
  view_to_atc: '看商品後加入購物車的比例',
  atc_to_checkout: '加入購物車後進結帳的比例',
  checkout_to_purchase: '進結帳後付款成功的比例',
  revenue: '營業額',
};
const DEVICE_WORDS = { mobile: '手機', desktop: '電腦', tablet: '平板' };

export function segmentWords(label) {
  const text = String(label || '');
  if (text === 'all') return '全站';
  const [dimension, ...rest] = text.split(':');
  const value = rest.join(':');
  if (dimension === 'device' || dimension === 'deviceCategory') return DEVICE_WORDS[value] || value;
  if (dimension === 'product' || dimension === 'itemName') return `商品「${value}」`;
  if (dimension === 'country') return `${value} 的顧客`;
  return value || text;
}

/* "20261005" or "2026-10-05" -> "10/05". */
function dayWords(targetDate) {
  const match = String(targetDate || '').match(/^(\d{4})-?(\d{2})-?(\d{2})$/);
  return match ? `${match[2]}/${match[3]}` : String(targetDate || '');
}

export function dailyFunnelAlert({ site = '', targetDate, armed = [], nowMs = Date.now(), runUrl = '' }) {
  const issues = [...new Set(armed.flatMap((item) => item.issues || []))];
  const onlyPayment = issues.length === 1 && issues[0] === 'checkout_to_purchase';
  const shown = armed.slice(0, 8);
  return buildAlert({
    level: 'watch',
    title: onlyPayment ? '昨日 GA4 結帳轉換偏低' : '昨天的購買流程有一步明顯變差',
    site,
    store: '店鋪可能有問題',
    lines: [
      `${dayWords(targetDate)} 一整天，下面這些地方比平時同一天差很多（上午和下午兩次檢查都確認）：`,
      ...shown.map((item) => `· ${segmentWords(item.label)}：${(item.issues || []).map((issue) => ISSUE_WORDS[issue] || issue).join('、')}偏低`),
      onlyPayment
        ? '請看 Shopify 後台的棄單（abandoned checkouts），檢查付款方式和結帳設定。必要時用手機實際走一遍結帳。'
        : '請用手機實際走一遍「看商品 → 加入購物車 → 結帳」，看哪一步不順。',
    ],
    atMs: nowMs,
    details: shown.map((item) => `${item.label}: ${(item.issues || []).join(', ')}`),
    link: runUrl,
  });
}

const QUALITY_WORDS = {
  PURCHASE_REVENUE_MISSING: 'GA4 記到了交易，但營業額是 0。購買事件少了金額，廣告會算錯成交價值。',
  REALTIME_COVERAGE_LOW: '監控那天有好幾個時段沒跑到，覆蓋不完整，那天的判斷可能漏看。',
};

export function dailyQualityAlert({ site = '', targetDate, issues = [], nowMs = Date.now(), runUrl = '' }) {
  return buildAlert({
    level: 'watch',
    title: `${dayWords(targetDate)} 的 GA4 資料不完整`,
    site,
    store: '店鋪多半正常',
    lines: issues.map((item) => QUALITY_WORDS[item.code] || item.message),
    atMs: nowMs,
    details: issues.map((item) => `${item.code}: ${item.message}`),
    link: runUrl,
  });
}
