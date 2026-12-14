import { localTime } from '../alert-format.mjs';
import { minute, measured } from '../core-calendar.mjs';
import { flowFresh, funnelText, shoppingSteps } from './phase4-policy.mjs';

const count = n => Number.isSafeInteger(n) && n >= 0;
const clock = t => localTime(t).slice(6);
const validWatch = w => w.measured >= 2 && w.broken === 0 && w.status === 'ok';
const success = s => ['passed','transient_pass'].includes(s);
const stillFresh = (time, now, mins) => now >= time && now - time <= mins * minute;

export function coreSummary(rows) {
  const done = rows.filter(r => r.status !== 'pending');
  const tested = done.filter(r => measured(r.status));
  const limited = done.filter(r => r.status === 'shopify_429').length;
  const meter = done.filter(r => count(r.hits));
  return {
    expected: done.length, valid: tested.length, passes: done.filter(r => success(r.status)).length,
    failed: done.filter(r => r.status === 'storefront_failure').length, limited,
    missing: done.filter(r => r.status === 'no_dispatch_record').length,
    absent: done.filter(r => r.status === 'no_result').length,
    other: done.filter(r => ['late','duplicate','invalid','dispatch_unconfirmed'].includes(r.status)).length,
    metered: meter.length, affected: meter.filter(r => r.hits > 0).length,
    hits: meter.reduce((n,r) => n + r.hits, 0),
    pending: rows.length - done.length,
  };
}

// Counts are day-to-date in Malaysia. Only the Shopify rate uses the latest
// closed two-hour window. Neither missing data nor an open hour is a zero.
export function dailyReport(snapshot, state, now) {
  const { watchRows, shopify, coreRows, ordersToday, probes, flow, start, orderLast } = snapshot;
  const issues = new Set();
  const add = text => issues.add(text);
  const open = Object.values(state.open);
  for (const group of open) add(group.members.map(k => shoppingSteps[k]).join('、')
    + (group.pending ? '仍待確認恢復' : '仍需處理'));
  const core = coreSummary(snapshot.planUnknown ? [] : coreRows);
  if (snapshot.planUnknown || !core.expected || core.valid < core.expected || snapshot.rollout) add('購物流程覆蓋不完整');
  if (!success(snapshot.core?.status) || !stillFresh(snapshot.core?.at, now, 60)) add('核對最近一次手機購物測試');
  const title = 'APGO MY｜' + localTime(now).slice(0,5) + ' 營運日報';
  const out = [];
  const status = snapshot.planUnknown ? '排程待核對' : core.expected
    ? '有效 ' + core.valid + '/' + core.expected + ' 輪，通過 ' + core.passes + '，確認失敗 ' + core.failed
    : '尚無可驗證的完整時段';
  out.push('手機購物　' + status + (snapshot.rollout ? '（僅計回報啟用後）' : ''));
  if (core.valid !== core.expected || core.pending) out.push('未測得　無派工紀錄 ' + core.missing + '，缺回報 ' + core.absent
    + '，限流 ' + core.limited + '，其他 ' + core.other + (core.pending ? '。另有 ' + core.pending + ' 輪未到期' : ''));
  if (core.metered) out.push('購物限流　' + core.metered + '/' + core.expected + ' 輪有完整計數，其中 ' + core.affected + ' 輪遇到 429，共 ' + core.hits + ' 次');
  else if (!snapshot.planUnknown) out.push('購物限流　無完整計數');
  if (core.metered && core.metered < core.expected) out.push('有 ' + (core.expected - core.metered) + ' 輪缺少完整限流計數。');
  const probeText = probes.map(({ name, samples, passes, throttled, latest }) => {
    if (!samples || !stillFresh(latest, now, 65)) add(name + '缺少近期探測');
    if (samples && passes + throttled < samples) add(name + '有非限流失敗，請核對');
    if (samples && throttled > samples / 2) add(name + '探測逾半受限，顧客影響未確認');
    return name + ' ' + (samples ? passes + '/' + samples + ' 通過' + (throttled ? '，限流 ' + throttled : '') : '無資料');
  });
  out.push('網站　' + probeText.join('。'));
  const watches = watchRows.filter(r => r.at >= start && r.at <= now);
  const latest = watches.at(-1);
  const complete = watches.filter(r => r.measured >= 2).length;
  if (!latest || !validWatch(latest) || !stillFresh(latest.at, now, 45) || snapshot.watch?.active
    || snapshot.watch?.coverageChanged) add('核對最新運費結果');
  if (complete < watches.length) add('有運費探測未測齊兩件商品');
  if (watches[0]?.at - start > 45 * minute) add('運費紀錄未涵蓋整天');
  const coverage = watches.some((r,i) => i && r.at - watches[i-1].at > 45 * minute);
  if (coverage) add('運費紀錄有空檔');
  out.push('運費　' + (latest ? '記錄自 ' + clock(watches[0].at) + '，兩件均測得 ' + complete + '/' + watches.length + ' 輪，均通過 '
    + watches.filter(validWatch).length + ' 輪，最後 ' + clock(latest.at) : '無資料'));
  const usable = flowFresh(shopify, now);
  if (!usable || !['normal','abnormal'].includes(shopify.status)
    || !count(shopify.starts) || !shopify.starts || !count(shopify.completed) || shopify.completed > shopify.starts) add('結帳完成率待核對');
  else if (shopify.status === 'abnormal' || shopify.active) add('核對結帳異常');
  out.push('Shopify　' + (usable ? funnelText(shopify) : '缺少最新完整報表'));
  if (flow) {
    out.push('Flow　全量 ' + flow.all + '/' + flow.due + '，真人 ' + flow.human + '/' + flow.due
      + '。可比 ' + flow.pairs + ' 個時段，完成數修訂 ' + flow.revised + ' 個');
    if (flow.due && (flow.all !== flow.due || flow.human !== flow.due)) add('核對 Flow 缺少的報表');
  } else add('未能核對 Flow 到達紀錄');
  const orderAt = Date.parse(orderLast?.createdAt);
  const orderOk = count(ordersToday) && stillFresh(Date.parse(orderLast?.checkedAt), now, 20)
    && stillFresh(Date.parse(orderLast?.receivedAt), now, 1440) && orderAt <= now
    && snapshot.orderCoverage && !snapshot.verification?.open;
  if (!orderOk) add('核對訂單推送');
  out.push('訂單推送　' + (orderOk ? '今天收到 ' + ordersToday + ' 筆，最近下單 ' + localTime(orderAt) : '資料不足'));
  if (snapshot.missingLayers.length) add('未按時回報 ' + snapshot.missingLayers.join('、'));
  if (snapshot.failedLayers.length) add('檢查未通過 ' + snapshot.failedLayers.join('、'));
  if (snapshot.orders?.open) add('未見新訂單，需核對');
  if (core.failed) out.push('已確認的購物故障也計入有效測量。');
  if (snapshot.ga?.active) add('GA4 成交異常待核對');
  const attention = [...issues];
  const text = [(attention.length ? '🟡 ' : '🟢 ') + title, '統計至 ' + clock(now) + ' MYT',
    attention.length ? '待確認　' + attention.join('。') : '目前購物及成交檢查正常，無待處理事故。',
    ...out, '手機測試止於結帳摘要，未驗證實際扣款。'].join('\n');
  return { text, silent: true, attention, core };
}
