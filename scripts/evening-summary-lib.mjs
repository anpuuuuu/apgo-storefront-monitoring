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
  return Number.isFinite(value) ? `${Math.round(value * 1000) / 10}%` : '数据不够';
}

const PART_NAMES = {
  layer1: '网站检查',
  layer2: '购物流程测试',
  layer3: '网页错误收集',
  layer4: '业务指标',
  watch: '结账探测',
  core: '手机购物流程',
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
    return `弃单：到 ${cutoffLabel} 为止有 ${qualifier}${abandoned.count} 个还没付款（只读总数，不读顾客资料）`;
  }
  if (abandoned?.status === 'error') return '弃单：这次读取失败（不当作 0）';
  return '弃单：还没接上 Shopify 后台的数据';
}

export function formatLayer1ProbeSummary(probes) {
  if (probes === null) return '网站检查：汇总读取失败（不当作 0）';
  const homepage = probes?.homepage;
  const cart = probes?.['cart-api'];
  if (!homepage && !cart) return '网站检查：今天没有记录';
  const cartText = cart ? `购物车 ${cart.successes}/${cart.samples} 次正常${cart.throttles ? '（限流 ' + cart.throttles + ' 次）' : ''}` : '购物车没有记录';
  if (!homepage) return '网站检查：' + cartText;
  const homepageText = `首页 ${homepage.successes}/${homepage.samples} 次正常${homepage.throttles ? `（被 Shopify 限流 ${homepage.throttles} 次，是限制监控，不是网站坏了）` : ''}`;
  return `网站检查：${homepageText}；${cartText}`;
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
  const shopifyLine = !shopify ? '' : late ? 'Shopify 结账数据已延迟，GA4 作为备用。'
    : !Number.isFinite(shopify.starts) ? 'Shopify 最近两小时数据不完整，暂时无法判断。'
      : `Shopify ${localTime(shopify.end - 7_200_000, timeZone)} 至 ${localTime(shopify.end, timeZone)}：${shopify.basis === 'human' ? '真人' : ''}进入结账 ${shopify.starts}，完成 ${shopify.completed}，工作阶段完成率 ${percent(shopify.rate ?? NaN)}。`
        + (shopify.status === 'unknown' ? '证据不足，暂时无法判断。'
          : shopify.status === 'abnormal' && !shopify.active ? '偏低，等待复查。' : '');
  if (shopify?.active) completionState = { ...shopify, status: fresh ? shopify.status : 'unknown' };
  const lastCheck = Date.parse(completionState?.checkedAt);
  const pending = completionState?.active && (completionState.awaitingVerification || completionState.status === 'unknown'
    || !Number.isFinite(lastCheck) || nowMs - lastCheck > 90 * 60_000);
  const healthy = health.monitoringOperational && health.checksPassing && !completionState?.active && !late && !inconclusive && shopify?.status !== 'abnormal';
  const store = !health.monitoringOperational && !failedParts.length
    ? '部分检查暂无有效结果'
    : !health.checksPassing
    ? '有检查没通过'
    : completionState?.active
      ? pending ? '结账完成率待确认' : '结账完成率偏低还在持续'
      : late ? 'Shopify 结账数据延迟' : inconclusive ? '结账完成率暂无法判断' : shopify?.status === 'abnormal' ? '结账完成率待复查'
        : !health.monitoringOperational ? '部分监控晚了' : STORE.fine;
  const day = `${reportDate.slice(4, 6)}/${reportDate.slice(6, 8)}`;
  return buildAlert({
    level: healthy ? 'ok' : 'watch',
    title: `今天的店铺总结（${day}）`,
    site: label,
    store,
    action: healthy || (inconclusive && health.monitoringOperational && health.checksPassing && !completionState?.active) ? '不用处理' : '明天有空看一下',
    lines: [
      `订单：今天 ${orders.count} 单${Number.isFinite(orders.lastAt) ? `，最后一单 ${localTime(orders.lastAt, timeZone)}` : ''}。`,
      shopifyLine,
      `GA4 今天截至 ${cutoffLabel}：开始结账 ${checkout} 次、购买 ${purchase} 次，事件完成率 ${percent(completion)}。`,
      formatAbandonedCount(abandoned, cutoffLabel),
      formatLayer1ProbeSummary(layer1Probes),
      `监控：${late ? 'Shopify 报表晚了' : health.monitoringOperational ? '都在正常运行' : `${latePart.join('、') || '部分'}晚了`}；检查：${health.checksPassing ? '全部通过' : failedParts.length ? `没通过的有 ${failedParts.join('、')}` : '缺少有效结果'}。`,
      completionState?.awaitingVerification ? '完成数和订单推送仍待核对。'
        : pending ? '上次结账完成率偏低，目前证据不足，尚未确认恢复。'
        : completionState?.active ? '「结账完成率偏低」的提醒还在持续。' : '',
    ],
    atMs: nowMs,
    timeZone,
    details: health.layers.map((row) => `${row.layer}: ${row.status}${row.ageSeconds === null ? '' : ` (${Math.round(row.ageSeconds / 60)} min)`}`),
  });
}

export function formatEveningSummary(options) {
  return eveningSummaryAlert(options).text;
}
