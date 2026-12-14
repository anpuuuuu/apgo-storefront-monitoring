// Decisions only. No network, configuration credentials or delivery side effects.
import { localTime } from '../alert-format.mjs';
import { minute, measured, reasons } from '../core-calendar.mjs';
import { freshCheckout } from '../shopify-completion.mjs';

export const shoppingSteps = {
  home: '首頁', cart: '購物車', core: '手機購物流程', shipping: '運費探測',
  checkout: 'Shopify 結帳', ga: 'GA4 成交訊號', orders: '訂單推送',
  monitor: '監控排程', coverage: '核心購物回報', flow: '結帳報表', verification: '訂單資料核對',
};
const advice = {
  shopping: '請用手機重試受阻步驟，並核對最近的商品及主題變更。',
  shipping: '請用相同地區試算運費，核對商品運送設定和配送區域。',
  sales: '請先查 Shopify 最新訂單和付款紀錄，再核對結帳頁及 Flow 送達時間。',
  data: '請核對排程、最近一次執行與資料送達時間。暫時無法據此判定顧客受阻。',
};
const active = (text, level = 'urgent') => ({ kind: 'active', text, level });
const normal = { kind: 'normal' };
const unknown = { kind: 'unknown' };
const fresh = (stamp, now, age) => now >= Date.parse(stamp) && now - Date.parse(stamp) <= age * minute;
export const flowFresh = (s, now) => freshCheckout(s, now) && fresh(s?.checkedAt, now, 50)
  && Number.isSafeInteger(s?.end) && s.end <= now && now - s.end < 90 * minute;
export const percentage = n => Number.isFinite(n) ? (100 * n).toFixed(1) + '%' : '未知';
export function funnelText(s) {
  if (!Number.isSafeInteger(s?.starts) || !Number.isSafeInteger(s?.completed)
    || s.completed < 0 || s.starts < s.completed || !Number.isFinite(s.end)) return '結帳資料不完整';
  const window = localTime(s.end - 120 * minute) + '–' + localTime(s.end).slice(6);
  return window + '，' + s.starts + ' 次進入，' + s.completed + ' 次完成（'
    + percentage(s.starts ? s.completed / s.starts : null) + '），同期基準 ' + percentage(s.baselineRate);
}

export function signals(snapshot, now) {
  const { home, cart, core, watch, shopify, ga, orders, orderLast, verification, blind } = snapshot;
  const probe = (r, title) => {
    if (!fresh(r?.observedAt, now, 15)) return unknown;
    if (r.incidentOpen && r.confirmedDown && r.lastSample?.status !== 429 && r.lastSample?.ok === false
        && r.failures >= 2) return active(title + '連續 ' + r.failures + ' 次未通過外部檢查');
    return !r.incidentOpen && r.lastSample?.ok === true ? normal : unknown;
  };
  const coreFresh = core?.at <= now && now - core.at <= 60 * minute;
  const usable = coreFresh && !snapshot.planUnknown && measured(core.status);
  const watchFresh = fresh(watch?.checkedAt, now, 45);
  const verified = flowFresh(shopify, now);
  const salesDispute = verification?.open && verification.last === Date.parse(orderLast?.createdAt);
  const orderFresh = Date.parse(orderLast?.createdAt) <= now
    && fresh(orderLast?.checkedAt, now, 20) && fresh(orderLast?.receivedAt, now, 1440);
  const badCore = core?.status === 'storefront_failure';
  const detail = reasons[core?.reason] || '購物流程失敗';
  const healthySale = verified && !salesDispute && Number.isSafeInteger(shopify.completed)
    && Number.isSafeInteger(shopify.starts) && shopify.status === 'normal' && !shopify.active
    && shopify.starts >= 15 && shopify.completed > 0 && shopify.completed <= shopify.starts;
  const complete = verified && shopify.active && shopify.status === 'abnormal'
    && Number.isSafeInteger(shopify.starts) && Number.isSafeInteger(shopify.completed)
    && shopify.completed >= 0 && shopify.completed <= shopify.starts;
  const zero = complete && shopify.reason === 'zero_with_no_orders' && shopify.orders === 0
    && shopify.completed === 0 && shopify.starts >= 8;
  const falling = complete && shopify.reason === 'rate_drop' && shopify.starts >= 15;
  const newer = Date.parse(orderLast?.createdAt) >= shopify?.end;
  const commerce = (zero && !salesDispute && !newer && orderFresh
    && Date.parse(orderLast?.createdAt) < shopify.end - 120 * minute) || falling;
  const gaFresh = fresh(ga?.checkedAt, now, 60);
  const late = snapshot.missingLayers || [];
  const pushLost = !orderLast || (!orderFresh && (now - Date.parse(orderLast.checkedAt) >= 60 * minute
    || now - Date.parse(orderLast.receivedAt) >= 1440 * minute));
  const stalled = snapshot.failedLayers?.includes('GA4') && !gaFresh;
  const gap = snapshot.gaps >= 2 || snapshot.planUnknown;
  const issue = snapshot.planUnknown ? '核心購物的預定時段無法核對'
    : '至少連續 ' + snapshot.gaps + ' 輪未取得有效購物結果';
  return {
    home: probe(home, '首頁'), cart: probe(cart, '購物車'),
    core: !usable ? unknown : badCore ? active('Android 手機測試重試後仍失敗。' + detail,
      core.reason === 'CHECKOUT_TOTAL_UNAVAILABLE' || !core.reason ? 'verify' : 'urgent') : normal,
    shipping: !watchFresh ? unknown
      : watch.active && watch.status === 'broken' && watch.consecutive >= 2
        ? active('運費流程連續 ' + watch.consecutive + ' 輪失敗。' + (watch.failure === 'rates' ? '無法取得可用運送方式。'
          : watch.failure === 'cart' ? '測試商品未能加入購物車。' : '請先確認購物車和運費。'))
        : !watch.active && watch.status === 'ok' && !watch.retired && !watch.coverageChanged
          && watch.measured >= 2 && watch.broken === 0 ? normal : unknown,
    checkout: commerce ? active(funnelText(shopify), shopify.awaitingVerification ? 'verify' : 'urgent')
      : healthySale ? normal : unknown,
    ga: !gaFresh ? unknown : ga.active && ga.status === 'abnormal' && !verified
      ? active('Shopify 資料未更新，GA4 連續出現轉換異常', 'verify')
      : !ga.active && ga.status === 'normal' && !shopify?.active ? normal : unknown,
    orders: !orderFresh || salesDispute ? unknown
      : orders?.open && Date.parse(orderLast.createdAt) === orders.lastOrderAtMs
        ? { ...active('長時間未收到新訂單，上次紀錄為 ' + localTime(orders.lastOrderAtMs), 'verify'), after: orders.lastOrderAtMs }
        : orders?.open === false && Date.parse(orderLast.createdAt) >= orders.lastOrderAtMs
          ? { ...normal, orderAt: Date.parse(orderLast.createdAt) } : unknown,
    monitor: blind?.open || stalled ? active(stalled ? 'GA4 資料未更新' : '部分排程持續未回報', 'verify')
      : blind?.open === false && !late.length ? normal : unknown,
    coverage: gap ? active(issue, 'verify') : usable ? normal : unknown,
    flow: late.includes('Shopify Flow') ? active('無法取得 Shopify 結帳報表', 'verify')
      : (!verified && shopify && now - Date.parse(shopify.scheduledAt) >= 60 * minute)
      ? active('Shopify 結帳報表已超過一小時未更新', 'verify') : verified ? normal : unknown,
    verification: pushLost ? { ...active('訂單推送或檢查已逾時', 'verify'), after: Date.parse(orderLast?.createdAt) || now }
      : salesDispute ? { ...active('有成交跡象，未收到相符的新訂單推送', 'verify'),
          after: Math.max(verification.last, verification.first || 0) }
      : orderFresh && !verification?.open ? { ...normal, orderAt: Date.parse(orderLast.createdAt) } : unknown,
  };
}

const groups = {
  shopping: ['home','cart','core'], shipping: ['shipping'],
  sales: ['checkout','ga','orders'], data: ['monitor','coverage','flow','verification'],
};
const titles = { shopping: '購物步驟受阻', shipping: '運費流程受阻', sales: '成交異常', data: '監控資料有缺口' };
export function decisions(previous, readings, now) {
  if (previous?.checkedAt >= now) return { state: previous, events: [] };
  const open = {}, events = [];
  for (const [group, keys] of Object.entries(groups)) {
    const prior = previous?.open?.[group];
    const affected = keys.filter(k => readings[k]?.kind === 'active');
    if (!prior && !affected.length) continue;
    const members = [...new Set([...(prior?.members || []), ...affected])];
    const names = members.map(k => shoppingSteps[k]).join('、');
    const since = prior?.since ?? now;
    const elapsed = Math.max(0, Math.floor((now - since) / minute));
    // A duplicate delivery, a vanished verification row or a threshold change
    // cannot stand in for a new order after a disputed / missing push.
    const after = Math.max(prior?.after || 0, ...affected.map(k => readings[k].after || 0));
    if (members.every(k => readings[k]?.kind === 'normal' &&
        (!['orders','verification'].includes(k) || (after && readings[k].orderAt > after)))) {
      // A preview is never a delivery receipt. A future live sender must
      // acknowledge an opening separately before any recovery is eligible.
      if (prior?.delivered === true) events.push({ group, type: 'recovery', silent: true,
        text: '🟢 APGO MY｜' + names + '已恢復\n' + localTime(now) + ' 重新確認，持續 ' + elapsed + ' 分鐘。' });
      continue;
    }
    const urgent = affected.some(k => readings[k].level === 'urgent');
    const title = group === 'shopping' && !urgent ? '購物流程待核對' : titles[group];
    const escalate = prior && urgent && !prior.urgent;
    open[group] = { members, since, title, after, urgent: Boolean(urgent || prior?.urgent),
      delivered: prior?.delivered === true, pending: !affected.length };
    if (prior && !escalate) continue;
    events.push({ group, type: escalate ? 'escalate' : 'open', silent: !urgent,
      text: [(urgent ? '🔴 APGO MY｜請立即檢查' : '🟡 APGO MY｜待核對') + ' · ' + title,
        localTime(now) + ' MYT · ' + names, ...affected.map(k => readings[k].text), advice[group]].join('\n') });
  }
  return { state: { checkedAt: now, open }, events };
}
