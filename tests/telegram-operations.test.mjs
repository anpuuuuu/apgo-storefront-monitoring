import { test } from 'node:test';
import assert from 'node:assert/strict';
import { laboratory,cfg } from '../scripts/phase3/lab.mjs';
import { iso,minute as m,day } from '../workers/core-calendar.mjs';
import { checkDelivery,deliveryHealth } from '../workers/delivery-health.mjs';
import { sendChecked } from '../workers/telegram-transport.mjs';
import { deliver } from '../workers/error-monitor/notification-delivery.mjs';
import { decisions, signals } from '../workers/error-monitor/phase4-policy.mjs';
import { digestBrowserErrors } from '../workers/error-monitor/errors.mjs';
import { dailyReport } from '../workers/error-monitor/phase4-report.mjs';
import { humanDay,snapshot } from '../workers/error-monitor/phase4-preview.mjs';

const now=Date.parse('2026-12-17T22:00:00+08:00'), h=60*m, start=now-22*h;
const normal={kind:'normal'}, bad={kind:'active',level:'urgent',text:'故障'};
const cart={observedAt:iso(now),incidentOpen:true,confirmedDown:true,failures:2,lastSample:{ok:false,status:500}};
const shopify={basis:'human',scheduledAt:iso(now-25*m),checkedAt:iso(now-24*m),end:now-h,
  reason:'low_sample',status:'unknown',starts:10,completed:4,baselineRate:0.5};
const orderLast={createdAt:iso(now-2*m),checkedAt:iso(now),receivedAt:iso(now-m)};
const valid=()=>Response.json({ok:true,result:{message_id:11,chat:{id:1}}});
function setup(t) {
  const l=laboratory();
  t.after(()=>l.close());
  t.mock.method(globalThis,'fetch',()=>assert.fail('offline'));
  l.env.PHASE5_DELIVERY='ready';
  l.env.CORE_DB=l.env.DB;
  l.put('phase5:owner',{owner:'phase5'});
  return l;
}
test('cart → checkout → amount change each updates once, stable counts stay quiet and one recovery',()=>{
  let prior;
  function tick(cart,core) {
    const next=decisions(prior,{cart,core},(prior?.checkedAt||now)+m);
    prior=next.state;
    return next.events;
  }
  assert.equal(tick(bad,normal)[0].type,'open');
  prior.open.shopping.delivered=true;
  prior.open.shopping.acknowledged=['cart'];
  const checkout={...bad,step:'CHECKOUT_NOT_REACHED'};
  const event=tick(normal,checkout)[0];
  assert.equal(event.type,'update');
  assert.equal(event.silent,false);
  assert.doesNotMatch(event.text,/購物車/);
  assert.deepEqual(tick(normal,{...checkout,text:'count changed'}),[]);
  assert.equal(tick(normal,{...bad,step:'CHECKOUT_TOTAL_MISMATCH'})[0].revision,2);
  const recovery=tick(normal,normal)[0];
  assert.equal(recovery.type,'recovery');
  assert.doesNotMatch(recovery.text,/手機購物流程/);
  assert.deepEqual(tick(normal,normal),[]);
});
test('new shopping step supersedes a delayed retry, including a second update',async t=>{
  const l=setup(t), texts=[];
  const send=async (_,opts)=>{
    texts.push(JSON.parse(opts.body).text);
    return texts.length===1 ? Response.json({ok:false},{status:429}) : valid();
  };
  const tick=(i,core,probe)=>deliver(l.env,now-day+i*m,send,async()=>({
    core:{at:now-day,status:'storefront_failure',reason:core},cart:probe,orderLast:{...orderLast,
      createdAt:iso(now-day-m),receivedAt:iso(now-day-m),checkedAt:iso(now-day)},missingLayers:[],failedLayers:[],
  }));
  l.put('report:evening:20261216',{owner:'phase5'});
  await tick(0,'CHECKOUT_NOT_REACHED');
  await tick(5,'CHECKOUT_TOTAL_MISMATCH');
  await tick(10,'CHECKOUT_TOTAL_MISMATCH',{...cart,observedAt:iso(now-day)});
  assert.equal(texts.length,3);
  assert.match(texts[1],/金額不符/);
  assert.match(texts[2],/購物車連續/);
  assert.deepEqual(l.get('phase5:delivery').history.map(r=>r.status),['obsolete','sent','sent']);
});
test('a GA4 outage names the layer and available evidence, simultaneous loss of core and Flow escalates',()=>{
  const base={blind:{open:true},missingLayers:['GA4'],orderLast,shopify,core:{at:now,status:'passed'}};
  const first=decisions(null,signals(base,now),now);
  assert.equal(first.events[0].silent,true);
  assert.match(first.events[0].text,/GA4.*Shopify.*通過/);
  const next=decisions(first.state,signals({...base,shopify:null,missingLayers:['GA4','Shopify Flow'],gaps:2,core:null},now+m),now+m);
  assert.equal(next.events[0].silent,false);
  assert.equal(next.events[0].type,'escalate');
});
test('ordinary browser errors go to the report once, no direct delivery or raw data',async t=>{
  const l=setup(t);
  const insert=l.sql.prepare("INSERT INTO js_errors(signature,message,source,session_id,ip_hash) VALUES ('one','private','/theme.js',?,?)");
  for(let i=0;i<4;i++) insert.run('s'+i,'ip'+i);
  const env={...l.env,PHASE5_OWNER:true};
  assert.equal((await digestBrowserErrors(env)).deferred,1);
  assert.equal((await digestBrowserErrors(env)).eligible,0);
  assert.equal(l.logs()[0].kind,'browser-summary');
  assert.doesNotMatch(JSON.stringify(l.logs()),/private/);
});
test('MY totals use one matched batch and closed hours. Missing or stale inputs never become zero',async t=>{
  const l=setup(t);
  const stamp={scheduledAt:shopify.scheduledAt,receivedAt:iso(now-24*m)};
  const all={...stamp,hours:Array.from({length:48},(_,i)=>({t:now+(i-49)*h,sessions:30,starts:10,completed:4}))};
  const human={...stamp,hours:all.hours.map(r=>({t:r.t,humanSessions:20,humanStarts:5,humanCompleted:2}))};
  const slot=iso(now-30*m);
  l.put('shopify:checkout-completion',shopify);
  l.put('shopify:checkout-hours:'+slot,all);
  l.put('shopify:checkout-human:'+slot,human);
  l.put('ga4:daily:confirmed:20261216',{stage:'confirm',targetDate:'20261216',checkoutSegments:2});
  l.sql.prepare("INSERT INTO alert_log(layer,kind,detail,created_at) VALUES ('apgo-my:layer3','browser-summary',?,datetime(?,'unixepoch'))")
    .run(JSON.stringify({rows:[{signature:'x'},{signature:'x'}]}),(start-h)/1000);
  const data=await snapshot(l.env.DB,now,true);
  assert.deepEqual(data.humanToday,{starts:105,completed:42,end:now-h});
  assert.equal(data.browserCount,1);
  const report=dailyReport(data,{open:{}},now);
  assert.match(report.text,/00:00–21:00.*105.*42.*40.0%/);
  assert.match(report.text,/19:00–21:00.*10.*4/);
  assert.match(report.text,/昨日 GA4 有 2 個分段/);
  assert.match(report.text,/樣本較少/);
  assert.equal(cfg.ga4.daily.issue_modes.checkout_to_purchase,'observe');
  assert.equal(humanDay(all,{...human,scheduledAt:iso(now)},shopify,start,now),null);
  assert.equal(humanDay(all,human,shopify,start,now+h),null);
  human.hours[44].t+=h;
  assert.equal(humanDay(all,human,shopify,start,now),null);
});
test('independent watchdog checks MY cutoff, stops repeats, escalates stale schedule and validates chat',async t=>{
  const l=setup(t);
  t.mock.method(console,'error',()=>{});
  l.put('report:evening:20261216',{owner:'phase5',sentAt:iso(now-day)});
  const sent={key:'report/2026-12-16/daily',status:'sent',receipt:42,at:now-day};
  const journal={checkedAt:now,history:[sent]};
  l.put('phase5:delivery',journal);
  assert.equal((await deliveryHealth(l.env.DB,now+19*m)).ok,true);
  const calls=[];
  const send=async (_,o)=>{calls.push(JSON.parse(o.body));return valid()};
  for(const i of [20,21,22]) await checkDelivery(l.env,now+i*m,send);
  assert.deepEqual(calls.map(b=>b.disable_notification),[true,false]);
  l.put('report:evening:20261217',{owner:'phase5',sentAt:iso(now),receipt:12});
  l.put('phase5:delivery',{...journal,checkedAt:now+25*m});
  await checkDelivery(l.env,now+25*m,send);
  assert.equal(l.get('phase5:watchdog').open,false);
  assert.deepEqual(calls.map(b=>b.disable_notification),[true,false,true]);
  l.put('phase5:delivery',{checkedAt:now+26*m,history:[{status:'uncertain',at:now}]});
  assert.equal((await deliveryHealth(l.env.DB,now+26*m)).ok,false);
  await assert.rejects(sendChecked({...l.env,TELEGRAM_CHAT_ID:'2'},'offline',true,valid),/rejected/);
  await assert.rejects(sendChecked(l.env,'offline',true,()=>Response.json({ok:true})),/uncertain/);
});
