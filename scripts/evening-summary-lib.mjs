import { STORE, buildAlert, localTime } from '../workers/alert-format.mjs';

import { freshCheckout } from '../workers/shopify-completion.mjs';
import { propertyMinuteNow } from './ga4-anomaly-lib.mjs';

export function reportDateForEvening(nowMs, timeZone) {
  // GitHub's daily cron has historically arrived several hours late. Treat a
  // run up to 06:00 the next morning as the 22:00 report it was meant to send.
  return propertyMinuteNow(nowMs - 6 * 60 * 60_000, timeZone).slice(0, 8);
}

export function eventCountsThrough(report, reportDate, cutoffStamp, eventNames) {
  const counts = Object.fromEntries(eventNames.map((name) => [name, 0]));
  for (const row of report?.rows || []) {
    const stamp = row.dimensionValues?.[0]?.value || '';
    const eventName = row.dimensionValues?.[1]?.value || '';
    if (!stamp.startsWith(reportDate) || stamp >= cutoffStamp || !(eventName in counts)) continue;
    counts[eventName] += Number(row.metricValues?.[0]?.value || 0);
  }
  return counts;
}

export function orderStatsForDate(log, reportDate, timeZone) {
  const entries = (Array.isArray(log?.entries) ? log.entries : [])
    .filter((entry) => propertyMinuteNow(Number(entry.at), timeZone).startsWith(reportDate));
  const all = Array.isArray(log?.entries) ? log.entries : [];
  const lastAt = all.length ? Math.max(...all.map((entry) => Number(entry.at)).filter(Number.isFinite)) : null;
  return { count: entries.length, lastAt: Number.isFinite(lastAt) ? lastAt : null };
}

export function summarizeHealth(payload) {
  const layers = (payload?.sites || []).flatMap((site) => (site.layers || []).map((row) => ({
    siteId: site.siteId,
    layer: row.layer,
    status: row.missing || row.stale ? 'delayed' : (row.status === 'ok' ? 'ok' : 'failed'),
    ageSeconds: Number.isFinite(Number(row.ageSeconds)) ? Number(row.ageSeconds) : null,
  })));
  return {
    layers,
    monitoringOperational: layers.length > 0 && layers.every((row) => row.status !== 'delayed'),
    checksPassing: layers.length > 0 && layers.every((row) => row.status === 'ok'),
  };
}

function percent(value) {
  return Number.isFinite(value) ? `${Math.round(value * 1000) / 10}%` : '資料不夠';
}

const PART_NAMES = {
  layer1: '網站檢查',
  layer2: '購物流程測試',
  layer3: '網頁錯誤收集',
  layer4: '業務指標',
  watch: '結帳探測',
  core: '手機購物流程',
};

/* Wording rules carried over from the first version, because they are what
   keep the report honest: a figure that could not be read is never shown as
   zero, an aggregate count says it never read customer details, and Layer 1
   being throttled by Shopify is the monitor being limited, not the site
   failing. */
export function formatAbandonedCount(abandoned, cutoffLabel) {
  if (!abandoned || abandoned.status === 'disabled') return null;
  if (abandoned?.status === 'ok') {
    const qualifier = abandoned.precision === 'EXACT' ? '' : '至少 ';
    return `棄單：到 ${cutoffLabel} 為止有 ${qualifier}${abandoned.count} 個還沒付款（只讀總數，不讀顧客資料）`;
  }
  if (abandoned?.status === 'error') return '棄單：這次讀取失敗（不當作 0）';
  return '棄單：還沒接上 Shopify 後台的資料';
}

export function formatLayer1ProbeSummary(probes) {
  if (probes === null) return '網站檢查：匯總讀取失敗（不當作 0）';
  const homepage = probes?.homepage;
  const cart = probes?.['cart-api'];
  if (!homepage && !cart) return '網站檢查：今天沒有記錄';
  const cartText = cart ? `購物車 ${cart.successes}/${cart.samples} 次正常${cart.throttles ? '（限流 ' + cart.throttles + ' 次）' : ''}` : '購物車沒有記錄';
  if (!homepage) return '網站檢查：' + cartText;
  const homepageText = `首頁 ${homepage.successes}/${homepage.samples} 次正常${homepage.throttles ? `（被 Shopify 限流 ${homepage.throttles} 次，是限制監控，不是網站壞了）` : ''}`;
  return `網站檢查：${homepageText}。${cartText}`;
}

/* The 22:00 report. It is a report, not an alarm, so it never rings: green
   when the day was clean, yellow when something deserves a look tomorrow.
   It used to ring every evening, which is exactly how a phone learns to be
   ignored. */
export function eveningSummaryAlert({ label, reportDate, cutoffLabel, counts, orders, health, completionState, shopify, abandoned, layer1Probes, timeZone, nowMs = Date.now() }) {
  const checkout = Number(counts.begin_checkout || 0);
  const purchase = Number(counts.purchase || 0);
  const completion = checkout > 0 ? purchase / checkout : Number.NaN;
  const failedParts = health.layers.filter((row) => row.status === 'failed').map((row) => PART_NAMES[row.layer] || row.layer);
  const latePart = health.layers.filter((row) => row.status === 'delayed').map((row) => PART_NAMES[row.layer] || row.layer);
  const fresh = freshCheckout(shopify, nowMs);
  const late = shopify && !fresh;
  const inconclusive = fresh && shopify.status === 'unknown';
  const shopifyLine = !shopify ? '' : late ? 'Shopify 結帳資料已延遲，GA4 作為備用。'
    : !Number.isFinite(shopify.starts) ? 'Shopify 最近兩小時資料不完整，暫時無法判斷。'
      : `Shopify ${localTime(shopify.end - 7_200_000, timeZone)} 至 ${localTime(shopify.end, timeZone)}：${shopify.basis === 'human' ? '真人' : ''}進入結帳 ${shopify.starts}，完成 ${shopify.completed}，工作階段完成率 ${percent(shopify.rate ?? NaN)}。`
        + (shopify.status === 'unknown' ? '證據不足，暫時無法判斷。'
          : shopify.status === 'abnormal' && !shopify.active ? '偏低，等待復查。' : '');
  if (shopify?.active) completionState = { ...shopify, status: fresh ? shopify.status : 'unknown' };
  const lastCheck = Date.parse(completionState?.checkedAt);
  const pending = completionState?.active && (completionState.awaitingVerification || completionState.status === 'unknown'
    || !Number.isFinite(lastCheck) || nowMs - lastCheck > 90 * 60_000);
  const healthy = health.monitoringOperational && health.checksPassing && !completionState?.active && !late && !inconclusive && shopify?.status !== 'abnormal';
  const store = !health.monitoringOperational && !failedParts.length
    ? '部分檢查暫無有效結果'
    : !health.checksPassing
    ? '有檢查沒通過'
    : completionState?.active
      ? pending ? '結帳完成率待確認' : '結帳完成率偏低還在持續'
      : late ? 'Shopify 結帳資料延遲' : inconclusive ? '結帳完成率暫無法判斷' : shopify?.status === 'abnormal' ? '結帳完成率待復查'
        : !health.monitoringOperational ? '部分監控晚了' : STORE.fine;
  const day = `${reportDate.slice(4, 6)}/${reportDate.slice(6, 8)}`;
  return buildAlert({
    level: healthy ? 'ok' : 'watch',
    title: `今天的店鋪總結（${day}）`,
    site: label,
    store,
    action: healthy || (inconclusive && health.monitoringOperational && health.checksPassing && !completionState?.active) ? '不用處理' : '明天有空看一下',
    lines: [
      `訂單：今天 ${orders.count} 單${Number.isFinite(orders.lastAt) ? `，最後一單 ${localTime(orders.lastAt, timeZone)}` : ''}。`,
      shopifyLine,
      `GA4 今天截至 ${cutoffLabel}：開始結帳 ${checkout} 次、購買 ${purchase} 次，事件完成率 ${percent(completion)}。`,
      formatAbandonedCount(abandoned, cutoffLabel),
      formatLayer1ProbeSummary(layer1Probes),
      `監控：${late ? 'Shopify 報表晚了' : health.monitoringOperational ? '都在正常運行' : `${latePart.join('、') || '部分'}晚了`}。檢查：${health.checksPassing ? '全部通過' : failedParts.length ? `沒通過的有 ${failedParts.join('、')}` : '缺少有效結果'}。`,
      completionState?.awaitingVerification ? '完成數和訂單推送仍待核對。'
        : pending ? '上次結帳完成率偏低，目前證據不足，尚未確認恢復。'
        : completionState?.active ? '「結帳完成率偏低」的提醒還在持續。' : '',
    ],
    atMs: nowMs,
    timeZone,
    details: health.layers.map((row) => `${row.layer}: ${row.status}${row.ageSeconds === null ? '' : ` (${Math.round(row.ageSeconds / 60)} min)`}`),
  });
}

export function formatEveningSummary(options) {
  return eveningSummaryAlert(options).text;
}
