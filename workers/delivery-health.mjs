// Independent of the notification cron. Never publish chat details or message content.
import { getState, setState } from './error-monitor/db.mjs';
import { minute, day, iso } from './core-calendar.mjs';
import { postMessage } from './telegram-transport.mjs';

const prefix = 'apgo-my:phase5:';
const clock = now => iso(now + 480*minute).slice(0,10);
const receipt = row => row?.status === 'sent' && Number.isSafeInteger(row.receipt) && row.receipt > 0;
export async function deliveryHealth(db, now) {
  if ((await getState(db, prefix+'owner'))?.owner !== 'phase5') return { enabled:false };
  const date = clock(now - (22*60+20)*minute);
  const [state, marker, direct] = await Promise.all([
    getState(db,prefix+'delivery'),
    getState(db,'apgo-my:report:evening:'+date.replaceAll('-','')),
    getState(db,prefix+'direct'),
  ]);
  const history = state?.history || [];
  const issues = [];
  if (!(state?.checkedAt <= now+minute && state.checkedAt >= now-20*minute)) issues.push('發送排程超過 20 分鐘未更新');
  const daily = history.find(r=>r.key==='report/'+date+'/daily');
  if (!(marker?.owner==='phase5' && Number.isFinite(Date.parse(marker.sentAt))
      && (receipt(daily) || (Number.isSafeInteger(marker.receipt) && marker.receipt > 0)))) issues.push(date+' 日報缺少回執');
  if (state?.jobs?.some(j=>now-Math.max(j.due,j.at)>15*minute)) issues.push('通知佇列逾時');
  const failed = history.filter(r=>['rejected','exhausted','uncertain'].includes(r.status) && r.at>now-day);
  if (failed.length) issues.push(failed.length+' 則通知未確認送達');
  if (direct?.failureAt>now-day) issues.push('專用告警未確認送達');
  const urgent = issues.some(issue=>issue.startsWith('發送排程'))
    || failed.some(row=>row.urgent && state.open?.[row.key?.split('/')[0]]?.since===Number(row.key?.split('/')[1]));
  return { enabled:true, ok:!issues.length, issues, urgent };
}

// The dispatcher checks even if the primary Worker has stopped. Never resend an
// ambiguous alert. A GitHub health failure remains visible if Telegram is down.
export async function checkDelivery(env, now, send = fetch) {
  const db = env.CORE_DB;
  const health = await deliveryHealth(db,now);
  if (!health.enabled) return;
  const key = prefix+'watchdog';
  const prior = await getState(db,key);
  if (health.ok) {
    if (prior?.open) {
      await setState(db,key,{open:false,at:now});
      // A new check proves the scheduler resumed. Ageing out a failed
      // receipt alone does not prove that the missing message arrived.
      if (prior.stale && receipt(prior)) {
        const result = await postMessage(env,{silent:true,text:'🟢 APGO MY｜通知排程已恢復\n已重新確認發送排程與日報回執。請另行核對中斷期間的紀錄。'},send);
        await setState(db,key,{open:false,at:now,status:result.status,receipt:result.id});
      }
    }
    return;
  }
  console.error(JSON.stringify({event:'telegram_health_failure',issues:health.issues}));
  const {urgent} = health;
  if (prior?.open && !(urgent && !prior.urgent) && (!prior.retryAt || now<prior.retryAt)) return;
  const attempts = prior?.open && prior.retryAt ? prior.attempts+1 : 1;
  const claim = {open:true,at:now,urgent,attempts,stale:health.issues.some(issue=>issue.startsWith('發送排程'))};
  await setState(db,key,claim);
  const result = await postMessage(env, {silent:!urgent,text:[
    (urgent?'🔴':'🟡')+' APGO MY｜通知系統需檢查',
    health.issues.join('。')+'。',
    '可能漏收警報。請查看 GitHub 監控自檢，並核對 Shopify 最新訂單。',
  ].join('\n')},send);
  await setState(db,key,{...claim,status:result.status,receipt:result.id,
    ...(result.status==='retry' && attempts<3 ? {retryAt:now+Math.max(result.delay||0,attempts*5*minute)} : {})});
  if (result.status!=='sent') console.error(JSON.stringify({event:'watchdog_delivery',status:result.status}));
}
