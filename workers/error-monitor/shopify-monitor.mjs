import { buildAlert, localTime, STORE } from '../alert-format.mjs';
import { advanceCheckout, checkoutSignal, freshCheckout, mergeCheckoutHistory } from '../shopify-completion.mjs';
import { ORDER_LIMITS, siteById, siteKey } from './config.mjs';
import { getState, logAlert, setState } from './db.mjs';
import { CHECKOUT_PREFIX } from './shopify-checkout-hours.mjs';
import { sendTelegram } from './telegram.mjs';

const SITE = 'apgo-my';
const key = tail => siteKey(SITE, tail);
const CHECK = key('shopify:checkout-completion');
const HISTORY = key('shopify:checkout-history');
const HOUR = 3_600_000;
const percent = n => (n * 100).toFixed(1) + '%';

export function observedOrders(last, log, end, now) {
  const age = now - Date.parse(last?.checkedAt);
  const pushAge = now - Date.parse(last?.receivedAt);
  if (!(age >= 0 && age <= 20 * 60_000 && pushAge >= 0 && pushAge <= ORDER_LIMITS.pushStaleMs)
    || !Array.isArray(log?.entries) || !log.entries.every(o => Number.isFinite(o?.at))
    || !log.entries.some(o => o.at < end - 2 * HOUR)) return null;
  return log.entries.filter(o => o.at >= end - 2 * HOUR && o.at < end).length;
}

export function checkoutAlert(state, now) {
  const zero = state.reason === 'zero_with_no_orders';
  return buildAlert({
    level: 'act', site: siteById(SITE).alertLabel || 'APGO MY', store: STORE.maybe, atMs: now,
    title: zero ? '有人进入结账，暂未看到成交' : '结账完成率连续偏低',
    lines: [
      'Shopify 工作阶段 ' + localTime(state.end - 2 * HOUR) + ' 至 ' + localTime(state.end),
      '进入结账 ' + state.starts + '，完成 ' + state.completed + '，完成率 ' + percent(state.rate)
        + (state.baselineRate != null ? '。同期中位数 ' + percent(state.baselineRate) : '') + '。',
      state.orders == null ? '同期订单推送资料不足。' : '同期收到订单 ' + state.orders + ' 笔。',
      '请检查结账页和付款渠道，再核对后台订单。报表可能补数，尚未确定原因。',
    ],
  });
}

export async function runShopifyMonitor(env, now = Date.now()) {
  const token = env.CHECKOUT_HOURS_TOKEN_APGO_MY;
  if (env.MONITOR_MODE !== 'live' || !token || token.length < 32 || !siteById(SITE)?.enabledLayers.includes('layer4')) return;
  const db = env.DB;
  const [row, previous] = await Promise.all([
    db.prepare('SELECT value FROM state WHERE key >= ?1 AND key < ?2 ORDER BY key DESC LIMIT 1')
      .bind(CHECKOUT_PREFIX, CHECKOUT_PREFIX + 'Z').first(), getState(db, CHECK),
  ]);
  const snapshot = row && JSON.parse(row.value);
  if (!freshCheckout(snapshot, now)) {
    if (previous?.reason !== 'stale') {
      await setState(db, CHECK, { ...previous, status: 'unknown', reason: 'stale', checkedAt: new Date(now).toISOString() });
      await logAlert(db, key('layer4'), 'data_quality', { rule: 'shopify_flow_stale' });
    }
    return { status: 'stale' };
  }
  if (Date.parse(previous?.scheduledAt) >= Date.parse(snapshot.scheduledAt)) return { status: 'unchanged' };
  const [prior, last, log, ga4] = await Promise.all([
    getState(db, HISTORY), getState(db, key('orders:last')), getState(db, key('orders:log')),
    getState(db, key('ga4:realtime:checkout_completion_drop')),
  ]);
  const history = mergeCheckoutHistory(prior, snapshot);
  const end = snapshot.hours.at(-1).t + HOUR;
  const orders = observedOrders(last, log, end, now);
  const next = advanceCheckout(previous, snapshot, checkoutSignal(history, end, orders), now);
  if (!next) return { status: 'unchanged' };
  await setState(db, HISTORY, history);
  const opened = next.active && !previous?.active;
  const recovered = !next.active && previous?.active;
  // GA4 keeps ownership of an already open page. Only one message per
  // incident. Record recovery for the summary, never page on a normal reading.
  if (opened && !ga4?.active) {
    const alert = checkoutAlert(next, now);
    await sendTelegram(env, alert.text, { silent: alert.silent });
  }
  await setState(db, CHECK, next);
  if (opened || recovered) {
    await logAlert(db, key('layer4'), recovered ? 'recovery' : ga4?.active ? 'corroborated' : 'business_alert',
      { rule: 'shopify_checkout_completion', ...next });
  }
  return { status: next.status, active: next.active };
}
