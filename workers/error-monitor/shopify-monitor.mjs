import { buildAlert, localTime, STORE } from '../alert-format.mjs';
import { humanCheckoutHours, evaluateCheckout, checkoutSignal, freshCheckout, mergeCheckoutHistory, recentCommerce } from '../shopify-completion.mjs';
import { ORDER_LIMITS, siteById, siteKey } from './config.mjs';
import { getState, logAlert, setState } from './db.mjs';
import { CHECKOUT_PREFIX, HUMAN_PREFIX } from './shopify-checkout-hours.mjs';
import { sendTelegram } from './telegram.mjs';

const SITE = 'apgo-my';
const key = tail => siteKey(SITE, tail);
const CHECK = key('shopify:checkout-completion');
const HISTORY = key('shopify:checkout-history');
const HUMAN_HISTORY = key('shopify:checkout-human-history');
const HOUR = 3_600_000;
const percent = n => (n * 100).toFixed(1) + '%';

export function observedOrders(last, log, end, now, span = 2 * HOUR) {
  const age = now - Date.parse(last?.checkedAt);
  const pushAge = now - Date.parse(last?.receivedAt);
  if (!(age >= 0 && age <= 20 * 60_000 && pushAge >= 0 && pushAge <= ORDER_LIMITS.pushStaleMs)
    || !Array.isArray(log?.entries) || !log.entries.every(o => Number.isSafeInteger(o?.at) && o.at <= now)
    || (last.createdAt != null && Date.parse(last.createdAt) !== Math.max(...log.entries.map(o => o.at)))
    || !log.entries.some(o => o.at < end - span)) return null;
  return log.entries.filter(o => o.at >= end - span && o.at < end).length;
}

export function checkoutAlert(state, now) {
  const zero = state.reason === 'zero_with_no_orders';
  const uncertain = state.evidence === 'unverified_zero';
  return buildAlert({
    level: uncertain ? 'watch' : 'act', site: siteById(SITE).alertLabel || 'APGO MY', store: STORE.maybe, atMs: now,
    title: uncertain ? '结账完成数和订单均为零，需核对数据是否延迟'
      : zero ? '有人进入结账，暂未看到成交' : '结账完成率连续偏低',
    lines: [
      (state.basis === 'human' ? 'Shopify 真人工作阶段 ' : 'Shopify 工作阶段 ') + localTime(state.end - 2 * HOUR) + ' 至 ' + localTime(state.end),
      '进入结账 ' + state.starts + '，完成 ' + state.completed + '，完成率 ' + percent(state.rate)
        + (state.baselineRate != null ? '。同期中位数 ' + percent(state.baselineRate) : '') + '。',
      state.orders == null ? '同期订单推送资料不足。' : '同期收到订单 ' + state.orders + ' 笔。',
      uncertain ? '缺少独立即时证据。请先核对 Shopify 后台订单和 Flow 送达时间。'
        : '请检查结账页和付款渠道，再核对后台订单。报表可能补数，尚未确定原因。',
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
  const humanRates = env.HUMAN_CHECKOUT_RATES === 'true';
  const fresh = freshCheckout(snapshot, now);
  if (fresh && Date.parse(previous?.scheduledAt) >= Date.parse(snapshot.scheduledAt)) return { status: 'unchanged' };
  const slot = fresh && Math.floor(Date.parse(snapshot.scheduledAt) / (HOUR / 2)) * (HOUR / 2);
  const human = humanRates && fresh && await getState(db, HUMAN_PREFIX + new Date(slot).toISOString());
  const paired = human && humanCheckoutHours(snapshot, human);
  // Leave the slot unconsumed if the second Flow is late. Expiry is measured
  // from the last usable pair, never refreshed by an unpaired delivery.
  if (fresh && humanRates && !paired && freshCheckout(previous, now)) return { status: 'waiting_for_human' };
  if (!fresh || (humanRates && !paired)) {
    if (previous?.reason !== 'stale') {
      await setState(db, CHECK, { ...previous, review: null, status: 'unknown', reason: 'stale', checkedAt: new Date(now).toISOString() });
      await logAlert(db, key('layer4'), 'data_quality', { rule: 'shopify_flow_stale' });
    }
    return { status: 'stale' };
  }
  const [prior, last, log, ga4, recent, verification] = await Promise.all([
    getState(db, HISTORY), getState(db, key('orders:last')), getState(db, key('orders:log')),
    getState(db, key('ga4:realtime:checkout_completion_drop')), getState(db, key('ga4:realtime:commerce')),
    getState(db, key('orders:verification')),
  ]);
  const history = mergeCheckoutHistory(prior, snapshot);
  const end = snapshot.hours.at(-1).t + HOUR;
  // The heartbeat may have just re-read an old push while two fresh
  // sources disagree. In that case the push cannot corroborate a zero.
  const disputed = verification?.open && verification.last === Date.parse(last?.createdAt)
    && now >= verification.seen && now - verification.seen <= 2 * HOUR;
  const orders = disputed ? null : observedOrders(last, log, end, now);
  const newerOrder = Array.isArray(log?.entries) && log.entries.some(o => Number.isFinite(o?.at)
    && o.at >= end && o.at <= now && (!o.source || o.source === 'web'));
  const humanHistory = paired && mergeCheckoutHistory(await getState(db, HUMAN_HISTORY), paired);
  const signal = checkoutSignal(humanHistory || history, end, orders, paired ? snapshot : null);
  if (paired) Object.assign(signal, { basis: 'human', humanAt: human.receivedAt });
  const next = evaluateCheckout(previous, snapshot, signal, now, {
    recent, newerOrder: newerOrder || human?.partial?.humanCompleted > 0,
  });
  if (!next) return { status: 'unchanged' };
  const closed = snapshot.hours.at(-1);
  next.lastHour = { t: closed.t, completed: closed.completed };
  next.recent = recentCommerce(recent, now, end - HOUR);
  // Only the paired human and all-session observer owns the early review.
  next.review = null;
  if (next.reason === 'conflicting_sales' && previous?.reason !== next.reason) {
    await logAlert(db, key('layer4'), 'data_quality', { rule: 'shopify_sales_disagree', end });
  }
  await setState(db, HISTORY, history);
  if (humanHistory) await setState(db, HUMAN_HISTORY, humanHistory);
  const opened = next.active && !previous?.active;
  const escalated = previous?.awaitingVerification && next.active && !next.awaitingVerification;
  const recovered = !next.active && previous?.active;
  // GA4 retains ownership. A silent verification can escalate only once.
  // Recovery is recorded for the summary, never paged.
  // An ambiguous zero stays in the preview. A later confirmed incident can
  // still use the existing checkout notification, at most once.
  const eligible = !next.awaitingVerification || env.PHASE3_NOTIFICATIONS === 'armed';
  if (!env.PHASE5_OWNER && eligible && (opened || escalated) && !ga4?.active) {
    const alert = checkoutAlert(escalated && next.evidence === 'unverified_zero' ? { ...next, evidence: 'persistent_zero' } : next, now);
    await sendTelegram(env, alert.text, { silent: alert.silent });
  }
  await setState(db, CHECK, next);
  if (opened || recovered || escalated) {
    const kind = recovered ? 'recovery' : ga4?.active ? 'corroborated' : next.awaitingVerification ? 'checkout_unverified' : 'business_alert';
    await logAlert(db, key('layer4'), kind,
      { rule: 'shopify_checkout_completion', ...next });
  }
  return { status: next.status, active: next.active };
}
