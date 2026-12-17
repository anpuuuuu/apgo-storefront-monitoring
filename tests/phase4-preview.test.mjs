import assert from 'node:assert/strict';
import { test } from 'node:test';
import { timingSafeEqual } from 'node:crypto';
import { laboratory } from '../scripts/phase3/lab.mjs';
import { assessSlot, calendar, iso, minute as m, half, day } from '../workers/core-calendar.mjs';
import { checkCoreHealth, receiveCoreResult } from '../workers/error-monitor/core-health.mjs';
import { decisions, signals } from '../workers/error-monitor/phase4-policy.mjs';
import { coreSummary, dailyReport } from '../workers/error-monitor/phase4-report.mjs';
import { previewPhase4, previewPrefix, flowCoverage, snapshot } from '../workers/error-monitor/phase4-preview.mjs';
import { coreReceipt } from '../scripts/report-core-result.mjs';

const now = Date.parse('2026-12-14T22:00:00+08:00');
const stamp = iso(now);
const start = now - 44*half;
const probe = { observedAt: stamp, lastSample: { ok: true } };
const watch = { checkedAt: stamp, status: 'ok', measured: 2, broken: 0, active: false };
const shopify = { checkedAt: stamp, scheduledAt: iso(now-25*m), end: now-2*half, active: false, status: 'normal',
  starts: 20, completed: 7, baselineRate: 0.4 };
const orderLast = { createdAt: iso(now-m), receivedAt: iso(now-m), checkedAt: stamp };
const core = { at: now-15*m, status: 'passed', hits: 0 };
const healthy = { home: probe, cart: probe, core, watch, shopify, orderLast, missingLayers: [], failedLayers: [] };
const fail = { ...core, status: 'storefront_failure', reason: 'ADD_CLICK_NO_REQUEST' };
const down = { ...probe, incidentOpen: true, confirmedDown: true, lastSample: { ok:false, status:503 }, failures:2 };
const read = (data, prev=null, offset=0) => decisions(prev, signals({ ...healthy, ...data },now+offset*m),now+offset*m);
function local(t) {
  const l = laboratory();
  t.after(() => l.close());
  t.mock.method(globalThis,'fetch',()=>assert.fail('no network allowed'));
  return l;
}

test('coincident failures open once. 429, old results and partial recovery keep it open', () => {
  const a = read({ home: down, cart: down, core: fail });
  assert.equal(a.events.length,1);
  assert.equal(a.events[0].silent,false);
  assert.match(a.events[0].text,/購物車、手機購物流程/);
  assert.doesNotMatch(a.events[0].text,/首頁/);
  assert.match(a.events[0].text,/加購後沒有送出請求/);
  assert.equal(read({ core:fail },a.state,1).events.length,0);
  const b = read({ core:{...core,status:'shopify_429'} },a.state,2);
  assert.equal(b.state.open.shopping.pending,true);
  assert.equal(read({ core:{...core,at:now-2*day} },b.state,3).state.open.shopping.pending,true);
  assert.deepEqual(read({},b.state,4).events,[]);
  assert.deepEqual(read({},b.state,4).state.open,{});
  // Separate, acknowledged incident. Only an actual prior delivery qualifies.
  b.state.open.shopping.delivered=true;
  const closed = read({},b.state,5);
  assert.equal(closed.events.length,1);
  assert.equal(closed.events[0].type,'recovery');
  assert.equal(closed.events[0].silent,true);
  assert.equal(read({},closed.state,6).events.length,0);
  assert.equal(read({core:fail},closed.state,4).events.length,0);
});

test('retiring the homepage ignores old failures without suppressing new incidents or faking recovery', () => {
  const prior = { checkedAt: now-m, open: { shopping: { members:['home'], since:now-m, delivered:true } } };
  const quiet = read({home:down},prior);
  assert.deepEqual(quiet.events,[]);
  assert.deepEqual(quiet.state.open,{});
  assert.equal(read({home:down,cart:down},prior).events[0].type,'open');
  prior.open.shopping.members.push('cart');
  const recovery = read({},prior);
  assert.equal(recovery.events[0].type,'recovery');
  assert.doesNotMatch(recovery.events[0].text,/首頁/);
});

test('incomplete amounts and a single transient are not urgent. A confirmed mismatch escalates once', () => {
  assert.deepEqual(read({ core:{...core,status:'transient_pass',hits:1} }).events,[]);
  const a=read({core:{...fail,reason:'CHECKOUT_TOTAL_UNAVAILABLE'}});
  assert.equal(a.events[0].silent,true);
  const bad={core:{...fail,reason:'CHECKOUT_TOTAL_MISMATCH'}};
  const b=read(bad,a.state,1);
  assert.equal(b.events[0].type,'escalate');
  assert.equal(b.events[0].silent,false);
  assert.equal(read(bad,b.state,2).events.length,0);
});

test('shipping requires the affected coverage back. A substitute, missing result or stale result cannot clear it', () => {
  const a=read({watch:{...watch,active:true,status:'broken',consecutive:2,broken:2,failure:'rates'}});
  assert.match(a.events[0].text,/運送方式/);
  for(const part of [{measured:1},{coverageChanged:true},{retired:true},{status:'unmeasured'},{checkedAt:iso(now-50*m)}]) {
    assert.ok(read({watch:{...watch,...part}},a.state,1).state.open.shipping);
  }
  assert.equal(read({},a.state,2).state.open.shipping,undefined);
});

test('paired review alone never opens a page. GA4, Shopify and an order gap share one sales incident', () => {
  assert.deepEqual(read({review:{by100:true,status:'review'}}).events,[]);
  const ga={checkedAt:stamp,status:'abnormal',active:true};
  const old={...orderLast,createdAt:iso(now-9*60*m)};
  const orders={open:true,lastOrderAtMs:Date.parse(old.createdAt)};
  const zero={...shopify,active:true,status:'abnormal',reason:'zero_with_no_orders',completed:0,orders:0};
  const a=read({ga,orders,orderLast:old,shopify:null});
  assert.equal(a.events.length,1);
  assert.equal(a.events[0].silent,true);
  const b=read({ga,orders,orderLast:old,shopify:zero},a.state,1);
  assert.equal(b.events.length,1);
  assert.equal(b.events[0].type,'escalate');
  assert.ok(read({ shopify:{...shopify,status:'unknown'} },b.state,2).state.open.sales);
  assert.ok(read({ shopify:{...shopify,starts:3,completed:2} },b.state,2).state.open.sales);
  assert.ok(read({ shopify,ga:{...ga,active:false,status:'normal'},orders },b.state,3).state.open.sales);
  const good=read({shopify,ga:{...ga,active:false,status:'normal'},orders:{...orders,open:false}},b.state,4);
  assert.deepEqual(good.state.open,{});
  assert.equal(read({shopify:zero}).events.length,0);
  assert.equal(read({shopify:zero,orderLast:old,verification:{open:true,last:Date.parse(old.createdAt)}}).events[0].group,'data');
  assert.equal(read({shopify:{...zero,awaitingVerification:true},orderLast:old}).events[0].silent,true);
});

test('core gaps are monitoring issues only. Separate daily HTTP exposure from blocked runs', () => {
  assert.equal(read({gaps:1,core:null}).events.length,0);
  const a=read({gaps:2,core:null});
  assert.deepEqual(a.events.map(e=>[e.group,e.silent]),[['data',true]]);
  assert.match(a.events[0].text,/2 輪/);
  assert.equal(read({core:{...core,status:'invalid'}},a.state,1).state.open.data.pending,true);
  assert.deepEqual(coreSummary([core,{...core,hits:1},{status:'shopify_429',hits:2},
    {status:'no_result'},{status:'no_dispatch_record'},fail,{status:'pending'},{status:'invalid'},{status:'passed'}]),
  { expected:8,valid:4,passes:3,failed:1,limited:1,missing:1,absent:1,other:1,metered:4,affected:2,hits:3,pending:1 });
});

test('Flow counts late, missing, incomplete or repeated snapshots separately from genuine revisions', () => {
  const row=(source,at,done)=>({source,scheduled:iso(at),received:iso(at+m),done,n:48,closed:start-2*half});
  const first=row('all',start+5*m,0);
  const second=row('all',start+35*m,1);
  const bad=row('human',start+35*m);
  assert.deepEqual(flowCoverage([first,first,second,{...bad,n:47},{...bad,received:iso(start+65*m)}],start,start+65*m),
    {all:2,human:0,due:2,pairs:1,revised:1});
  assert.equal(flowCoverage([first,second],start,start+36*m).pairs,0);
});

test('actual D1 layout, site isolation, day cutoffs and no live sent flag even for a clean evening',async t=>{
  const l=local(t), db=l.env.DB;
  l.put('ga4:daily:confirmed:20261213',{targetDate:'20261213',stage:'confirm',persistentCount:0});
  l.put('orders:last',orderLast);
  l.put('orders:log',{entries:[{at:start-1,id:'private'},{at:start+1},{at:now-m}]});
  l.put('shopify:checkout-completion',shopify);
  l.put('probe:watch',watch);
  l.put('probe:watch:log',{ entries:Array.from({length:66},(_,i)=>({...watch,at:start+i*20*m})) });
  l.put('core-shopping:health',{since:start-1});
  for (const layer of ['layer1','layer2','layer3','layer4','watch']) {
    l.sql.prepare('INSERT INTO monitor_heartbeats(layer,source,observed_at) VALUES (?,?,?)').run('apgo-my:'+layer,'test',stamp);
  }
  for (const k of ['homepage','cart-api']) {
    l.sql.prepare('INSERT INTO uptime_samples(scheduled_time,target,ok,http_status,latency_ms) VALUES (?,?,1,200,13)').run(now-m,'apgo-my:'+k);
    l.sql.prepare('INSERT INTO state(key,value) VALUES (?,?)').run('uptime:apgo-my:'+k,JSON.stringify(probe));
  }
  for(let i=0;i<44;i++){
    const at=start+i*half;
    for(const key of ['hours','human']){
      const hours=Array.from({length:48},(_,j)=>({t:Math.floor(at/(2*half))*2*half+(j-48)*2*half,completed:3}));
      l.put('shopify:checkout-'+key+':'+iso(at),{hours,scheduledAt:iso(at+5*m),receivedAt:iso(at+6*m)});
    }
    l.put('core-shopping:slot:'+iso(at+15*m),{state:'accepted',runId:100+i});
    l.put('core-shopping:receipt:'+iso(at+15*m),{runId:100+i,status:'passed',hits:0,receivedAt:iso(at+17*m)});
  }
  assert.equal((await previewPhase4(db,now-2*m)).report,null);
  const { events, report }=await previewPhase4(db,now);
  assert.deepEqual(events,[]);
  assert.deepEqual(report.attention,[]);
  assert.equal(report.silent,true);
  assert.match(report.text,/有效 44\/44/);
  assert.doesNotMatch(report.text,/首頁|簽章/);
  assert.match(report.text,/購物車 1\/1/);
  assert.match(report.text,/今天收到 2 筆/);
  assert.match(report.text,/全量 44\/44，真人 44\/44/);
  assert.doesNotMatch(report.text,/private|\.my|https:/);
  assert.equal(await previewPhase4(db,now),undefined);
  assert.equal((await previewPhase4(db,now+5*m)).report,null);
  assert.equal(l.get('report:evening:20261214'),undefined);
  assert.equal(l.sql.prepare('SELECT COUNT(*) n FROM state WHERE key LIKE ?').get(previewPrefix+'daily:%').n,1);
  assert.equal(l.logs().length,0);
  assert.deepEqual(l.messages,[]);
});

test('no data, throttling, partial watches and collisions never become a green report',async t=>{
  const l=local(t);
  const data=await snapshot(l.env.DB,now,true);
  const result=dailyReport(data,{open:{}},now);
  assert.match(result.text,/🟡/);
  assert.doesNotMatch(result.text,/收到 0 筆|目前購物及成交檢查正常/);
  assert.match(result.text,/排程待核對/);
  const w={...watch,measured:1,at:now-m};
  const partial=dailyReport({...data,watchRows:[w],probes:[{name:'購物車',passes:2,samples:10,throttled:8,latest:now-m}]},{open:{}},now);
  assert.match(partial.text,/未測齊/);
  assert.match(partial.text,/限流 8/);
  const expiring={status:'signed',expiresAt:now+6*24*60*m};
  const renewal=dailyReport({...data,home:{lastSample:{crawler:expiring}}},{open:{}},now);
  assert.doesNotMatch(renewal.text,/首頁|簽章/);
  assert.match(partial.text,/顧客影響未確認/);
  const results=await Promise.all([previewPhase4(l.env.DB,now),previewPhase4(l.env.DB,now)]);
  assert.equal(results.filter(Boolean).length,1);
  assert.equal(l.sql.prepare('SELECT count(*) n FROM state WHERE key LIKE ?').get(previewPrefix+'events:%').n,1);
});

test('staggered plan controls eligibility, accounting and deadlines. No invented half-hour misses',async t=>{
  const l=local(t);
  const first=now+15*m, second=first+25*m;
  const plan={start:first,slots:[first,second],due:second+20*m};
  const {slots}=calendar(first,second,[plan]);
  assert.deepEqual(slots.map(s=>s.at),[first,second]);
  assert.equal(calendar(first,second+30*m,[plan]).uncertain,true);
  assert.throws(()=>calendar(first,second,[{...plan,slots:[first,first+10*m]}]));
  const dispatch={state:'accepted',runId:12};
  assert.equal(assessSlot(slots[0],dispatch,{runId:12,status:'passed',receivedAt:iso(second)},second).status,'late');
  assert.equal(assessSlot(slots[0],dispatch,{runId:13,status:'passed'},second).status,'no_result');
  assert.equal(assessSlot(slots[1],dispatch,null,second+20*m).status,'pending');
  assert.equal(calendar(first+day,first+day,[plan]).slots[0].at,first+day);
  const env={...l.env,CORE_SHOPPING_HEALTH:'observe',MONITOR_HEARTBEAT_TOKEN:'local-only'};
  Object.defineProperty(crypto.subtle,'timingSafeEqual',{configurable:true,value:timingSafeEqual});
  t.after(()=>{delete crypto.subtle.timingSafeEqual;});
  await checkCoreHealth(env,now);
  l.put('core-shopping:trial:'+iso(first),plan);
  l.put('core-shopping:slot:'+iso(first),dispatch);
  l.put('core-shopping:receipt:'+iso(first),{runId:12,status:'passed',receivedAt:iso(first+m)});
  l.put('core-shopping:slot:'+iso(second),dispatch);
  const result={slotId:iso(second),finalStatus:'failed',attempts:[1,2].map(attempt=>({
    attempt,status:'failed',classification:'storefront_failure',error:'ADD_CLICK_NO_REQUEST: /checkouts/private',
    startedAt:iso(second+attempt*m),finishedAt:iso(second+attempt*m+5000),http429:{responses:8,stages:{read:{hits:1,recovered:1}}}
  }))};
  const body=coreReceipt(result,{MONITOR_SLOT_ID:iso(second),GITHUB_RUN_ID:'12',GITHUB_RUN_ATTEMPT:'1',CORE_STEP_OUTCOME:'failure'},second+3*m);
  assert.equal(body.hits,2);
  assert.equal(body.reason,'ADD_CLICK_NO_REQUEST');
  assert.doesNotMatch(JSON.stringify(body),/private/);
  const post=value=>receiveCoreResult(new Request('https://worker.invalid/core-result',{method:'POST',
    headers:{authorization:'Bearer local-only'},body:JSON.stringify(value)}),env,second+4*m);
  assert.equal((await post({...body,reason:'private'})).status,400);
  assert.equal((await post({...body,hits:-1})).status,400);
  assert.equal((await post(body)).status,202);
  await checkCoreHealth(env,second+5*m);
  assert.equal(l.get('core-shopping:health').status,'passed');
  assert.equal(l.logs().filter(x=>x.kind==='core_gap').length,0);
  const model=await previewPhase4(env.DB,second+5*m);
  assert.equal(model.events.filter(e=>e.group==='shopping').length,1);
  assert.equal(l.get('core-shopping:receipt:'+iso(second)).reason,'ADD_CLICK_NO_REQUEST');
  assert.deepEqual(l.messages,[]);
});

test('invalid receipt dates or statuses cannot prove a successful run',()=>{
  const slot={at:now-20*m,end:now};
  const dispatch={state:'accepted',runId:900};
  for (const receivedAt of [undefined,'broken',iso(slot.at-m),iso(now+m)]) {
    assert.equal(assessSlot(slot,dispatch,{runId:900,status:'passed',receivedAt},now).status,'invalid');
  }
  assert.equal(assessSlot(slot,dispatch,{runId:900,status:'ok',receivedAt:iso(now-m)},now).status,'invalid');
});

test('a push dispute and an order gap require a genuinely newer order even if their state was reset',()=>{
  const last=now-60*m;
  const old={...orderLast,createdAt:iso(last)};
  const dispute=read({orderLast:old,verification:{open:true,last,first:now-15*m}});
  assert.ok(read({orderLast:old},dispute.state,1).state.open.data);
  assert.ok(read({orderLast:{...old,createdAt:iso(now-20*m)}},dispute.state,1).state.open.data);
  assert.deepEqual(read({},dispute.state,1).state.open,{});
  const gap=read({orderLast:old,orders:{open:true,lastOrderAtMs:last}});
  assert.ok(read({orderLast:old,orders:{open:false,lastOrderAtMs:last}},gap.state,1).state.open.sales);
  assert.deepEqual(read({orders:{open:false,lastOrderAtMs:now-m}},gap.state,1).state.open,{});
});

test('an uncertain calendar suppresses invented misses and zero starts do not give a healthy rate',async t=>{
  const l=local(t);
  const data=await snapshot(l.env.DB,now,true);
  const report=dailyReport({...data,shopify:{...shopify,starts:0,completed:0}}, {open:{}},now);
  assert.match(report.text,/排程待核對/);
  assert.match(report.text,/結帳完成率待核對/);
  assert.doesNotMatch(report.text,/無派工紀錄|未測得　|購物限流/);
  assert.equal(report.core.expected,0);
});

test('a 25-minute final interval uses the trial boundary even when due stops five minutes early',()=>{
  const start=now+15*m;
  const slots=[start];
  // 67 x 20 and 4 x 25 fill exactly 24 hours.
  for(let i=0;i<67;i++) slots.push(slots.at(-1)+20*m);
  for(let i=0;i<3;i++) slots.push(slots.at(-1)+25*m);
  const boundary=start+day;
  const plan={start,slots,due:slots.at(-1)+20*m};
  assert.equal(plan.due,boundary-5*m);
  const clock=calendar(boundary-40*m,boundary+30*m,[plan]);
  assert.equal(clock.uncertain,false);
  assert.equal(clock.slots[0].end,boundary);
  assert.equal(clock.slots[0].provisional,false);
  assert.equal(clock.slots[1].at,boundary);
  assert.equal(clock.slots[2].at,boundary+half);
  const result=assessSlot(clock.slots[0],{state:'accepted',runId:7},
    {status:'passed',runId:7,receivedAt:iso(boundary-2*m)},boundary);
  assert.equal(result.status,'passed');
});

test('a scheduled result arriving just after the first cron counts once in both health and the daily preview',async t=>{
  const l=local(t), env={...l.env,CORE_SHOPPING_HEALTH:'observe'};
  const at=now-15*m;
  const slot=iso(at);
  l.put('core-shopping:slot:'+slot,{state:'accepted',runId:51});
  await checkCoreHealth(env,at+52_000);
  assert.equal(l.get('core-shopping:health').status,null);
  l.put('core-shopping:receipt:'+slot,{runId:51,status:'passed',hits:0,receivedAt:iso(at+89_000)});
  await checkCoreHealth(env,at+5*m);
  const state=l.get('core-shopping:health');
  assert.equal(state.status,'passed');
  assert.equal(state.since,at);
  const view=await snapshot(env.DB,now,true);
  assert.equal(view.core.status,'passed');
  assert.equal(view.rollout,true);
  assert.equal(coreSummary(view.coreRows).valid,1);
  await checkCoreHealth(env,at+half+m);
  assert.deepEqual(l.get('core-shopping:health'),state);
  assert.deepEqual(l.logs(),[]);
  assert.deepEqual(l.messages,[]);
});

test('startup never infers a pass or gap from an older, late, mismatched or absent receipt',async t=>{
  const l=local(t),env={...l.env,CORE_SHOPPING_HEALTH:'observe'};
  const at=now-15*m;
  const put=(start,id,received)=> {
    l.put('core-shopping:slot:'+iso(start),{state:'accepted',runId:63});
    l.put('core-shopping:receipt:'+iso(start),{runId:id,status:'passed',receivedAt:iso(received)});
  };
  put(at-half,63,at-half+2*m);
  await checkCoreHealth(env,at+m);
  put(at,64,at+2*m);
  await checkCoreHealth(env,at+3*m);
  put(at,63,at+half);
  await checkCoreHealth(env,at+half+5*m);
  assert.equal(l.get('core-shopping:health').status,null);
  assert.equal(l.get('core-shopping:health').missed,0);
  assert.deepEqual(l.logs(),[]);
  assert.equal((await snapshot(env.DB,at+half+5*m,true)).core,undefined);
});
