import assert from 'node:assert/strict';
import {test} from 'node:test';
import {laboratory, withLab} from '../scripts/phase3/lab.mjs';
import {watchBatch, watchExclusions, assessWatch} from '../scripts/storefront-watch-lib.mjs';
import {signals, decisions, earlyReview} from '../workers/error-monitor/phase4-policy.mjs';
import {dailyReport} from '../workers/error-monitor/phase4-report.mjs';
import {snapshot} from '../workers/error-monitor/phase4-preview.mjs';
import {deliver, postMessage} from '../workers/error-monitor/notification-delivery.mjs';
import {iso, minute as m, day} from '../workers/core-calendar.mjs';
import {REVIEW_PREFIX} from '../workers/error-monitor/checkout-review.mjs';

const now=Date.parse('2026-12-14T13:36:00+08:00'), h=60*m, start=now-96*m;
const reviewRow = offset => ({
  t:start,valid:true,starts:12,humanStarts:8,orders:0,after:0,completed:0,partialCompleted:0,
  scheduledAt:iso(start+offset*m),checkedAt:iso(start+offset*m+52000),
  allAt:iso(start+offset*m+1000),humanAt:iso(start+offset*m+2000),
});
const review={...reviewRow(95),by100:true,status:'review',first:{...reviewRow(65),status:'pending'}};
const shopify={checkedAt:iso(now-8000),end:start+h,scheduledAt:review.scheduledAt,
  status:'normal',starts:18,completed:7,active:false,lastHour:{t:start,completed:0}};
const orderLast={checkedAt:iso(now-5*m),createdAt:iso(start-15*m),receivedAt:iso(start-14*m)};
const good={status:'passed',at:now-10*m,hits:0};
const fail={...good,status:'storefront_failure',reason:'CHECKOUT_TOTAL_MISMATCH'};
const okWatch={status:'ok',active:false,measured:2,broken:0,checkedAt:iso(now)};
const base={orderLast,shopify,core:good,watch:okWatch,missingLayers:[],failedLayers:[]};
const data={...base,review};
const shot=(props={},at=now,prev=null)=>decisions(prev,signals({...data,...props},at),at);
const batch = (names, statuses, excludes={entries:[]}, recheck=[]) => watchBatch(names,
  {canaries:1,rotating:1,runIndex:0,recheck},excludes,async(handle,extra)=>{
    const status=statuses[handle] || 'ok';
    return {handle,extra,missing:status==='404',unavailable:status==='sold',
      judgement:{status:['404','sold','429','timeout'].includes(status)?'unmeasured':status}};
  });

test('404 exclusions survive ad refresh, expire, and cannot multiply carts',async()=>{
  const first=await batch(['a','a','b','c','d','e'],{a:'404',c:'sold'});
  assert.deepEqual(first.handles,['a','b','c','d']);
  assert.equal(first.replaced,1);
  assert.equal(assessWatch(null,first.results,now,{},first.gone).verdict.status,'ok');
  const cache=watchExclusions(null,first.gone,now);
  const again=await batch(['a','b','c'],{},watchExclusions(cache,[],now+7*h));
  assert.deepEqual(again.handles,['b','c']);
  assert.deepEqual(watchExclusions(cache,[],now+7*day).entries,[]);
  const gone=await batch(['a','b','c','d','e'],{a:'404',b:'404',c:'404',d:'404'});
  assert.equal(gone.handles.length,4);
  assert.equal(assessWatch(null,gone.results,now,{},gone.gone).verdict.status,'unmeasured');
});

test('rate limits, timeouts and shipping failures cannot be replaced',async()=>{
  for(const status of ['429','timeout','broken']){
    const b=await batch(['a','b','c'],{a:status});
    assert.deepEqual(b.handles,['a','b']);
    assert.deepEqual(b.gone,[]);
    assert.notEqual(assessWatch(null,b.results,now).verdict.status,'ok');
  }
  const b=await batch(['c','d'],{a:'404'},{entries:[]},['a','b']);
  const step=assessWatch({active:true,notified:true,recheck:['a','b']},b.results,now,{},b.gone);
  assert.equal(step.coverageChanged,true);
  assert.equal(step.recovered,false);
  assert.equal(step.next.notified,false);
});

test('a complete two-source second reading gives one quiet check, then one escalation',async t=>{
  const l=laboratory();
  t.after(()=>l.close());
  l.put('shopify:checkout-completion',shopify);
  l.put('orders:last',orderLast);
  l.put(REVIEW_PREFIX.slice(8)+iso(start+90*m),review);
  const loaded=await snapshot(l.env.DB,now);
  assert.equal(earlyReview(loaded,now),true);
  const first=shot();
  assert.equal(first.events.length,1);
  assert.equal(first.events[0].silent,true);
  assert.match(first.events[0].text,/真人/);
  assert.deepEqual(shot({},now+m,first.state).events,[]);
  const holding=shot({},now+6*m,first.state);
  assert.equal(holding.state.open.sales.pending,true);
  const urgent=shot({shopify:{...shopify,reason:'rate_drop',active:true,status:'abnormal',
    completed:1,baselineRate:0.5}},now+7*m,holding.state);
  assert.deepEqual(urgent.events.map(e=>[e.type,e.silent]),[['escalate',false]]);
  const revised=shot({shopify:{...shopify,lastHour:{t:start,completed:1}}},now+8*m,urgent.state);
  assert.equal(revised.state.open.sales,undefined);
  assert.deepEqual(revised.events,[]);
});

test('partial sales, fresh purchases, low volume, revised and delayed data block the early alert',()=>{
  for(const change of [{valid:false},{completed:1},{partialCompleted:1},{after:1},{orders:null},
    {humanStarts:7},{first:null},{first:{...review.first,orders:1}},{by100:false},
    {allAt:review.first.allAt},{humanAt:iso(now+m)},{checkedAt:'broken'}]){
    assert.deepEqual(shot({review:{...review,...change}}).events,[]);
  }
  for (const replace of [{orderLast:{...orderLast,createdAt:iso(start+m)}},
    {recent:{purchases:1,latest:now-5*m}}, {orderLast:{...orderLast,checkedAt:iso(now-h)}},
    {verification:{open:true}}, {shopify:{...shopify,lastHour:{t:start,completed:1}}},
    {shopify:{...shopify,reason:'conflicting_sales'}}]){
    assert.equal(earlyReview({...data,...replace},now),false);
  }
  assert.equal(earlyReview(data,start+101*m),false);
  assert.equal(earlyReview(data,start+94*m),false);
});

function model(at=now) {
  const midnight=Math.floor((at+8*h)/day)*day-8*h;
  return {...base,start:midnight,orderCoverage:true,ordersToday:8,coreRows:[good],
    watchRows:[{at:at-m,measured:1,broken:0,status:'unmeasured'}],
    probes:[{name:'購物車',samples:4,passes:4,throttled:0,latest:at-m}],
    flow:{all:4,human:4,due:4,pairs:2,revised:1},rollout:true,failedLayers:['運費']};
}
test('one actionable shipping issue, no fictitious startup gap and a real missing slot still counts',()=>{
  const a=dailyReport(model(),{open:{}},now);
  assert.deepEqual(a.attention,['最新運費未測齊兩件商品，顧客影響未確認']);
  assert.match(a.text,/僅計回報啟用後/);
  assert.doesNotMatch(a.text,/運費紀錄未涵蓋|檢查未通過|覆蓋不完整/);
  const b=dailyReport({...model(),coreRows:[good,{status:'no_result'}],watchRows:[{...okWatch,at:now-m,replaced:1}]},
    {open:{shipping:{members:['shipping']}}},now);
  assert.equal(b.attention.filter(s=>s.includes('運費')).length,1);
  assert.match(b.text,/購物流程覆蓋不完整/);
  assert.match(b.text,/補測 1 件/);
});

const ready=(t)=>{
  const lab=laboratory();
  t.after(()=>lab.close());
  t.mock.method(globalThis,'fetch',()=>assert.fail('external network blocked'));
  lab.env.PHASE5_DELIVERY='ready';
  return lab;
};
const accepted=()=>Response.json({ok:true,result:{message_id:42}});
test('no network before handoff, one owner and one acknowledged recovery even on competing ticks',async t=>{
  const l=ready(t);
  let calls=0, core=fail;
  const send=async()=>{calls++;return accepted();};
  const tick=at=>deliver(l.env,at,send,async()=>({...base,core}));
  assert.equal(await tick(now),undefined);
  assert.equal(l.get('phase5:delivery'),undefined);
  l.put('phase5:owner',{owner:'phase5'});
  await Promise.all([tick(now),tick(now)]);
  await tick(now+m);
  assert.equal(calls,1);
  assert.equal(l.get('phase5:delivery').open.shopping.delivered,true);
  core=good;
  await tick(now+2*m);
  await tick(now+3*m);
  assert.equal(calls,2);
  assert.deepEqual(l.get('phase5:delivery').history.map(r=>r.status),['sent','sent']);
  l.put('phase5:owner',{owner:'legacy'});
  core=fail;
  await tick(now+4*m);
  assert.equal(calls,2);
});

test('explicit refusal retries after the server delay, no stale resend after recovery',async t=>{
  const l=ready(t);
  l.put('phase5:owner',{owner:'phase5'});
  let calls=0;
  const send=async()=>++calls===1 ? Response.json({ok:false,parameters:{retry_after:480}},{status:429}) : accepted();
  const tick=(offset,core=fail)=>deliver(l.env,now+offset*m,send,async()=>({...base,core}));
  await tick(0);
  assert.equal(l.get('phase5:delivery').open.shopping.delivered,false);
  await tick(5);
  assert.equal(calls,1);
  await tick(10);
  assert.equal(calls,2);
  assert.equal(l.get('phase5:delivery').history[0].attempts,2);
  await tick(11,good);
  calls=0;
  await tick(12);
  await tick(13,good);
  await tick(25,good);
  assert.equal(calls,1);
  assert.equal(l.get('phase5:delivery').history.at(-1).status,'obsolete');
});

test('transport never acknowledges missing receipts, timeouts, rejected or ambiguous errors',async t=>{
  const l=ready(t), job={text:'test',silent:true};
  for (const [response,status] of [[()=>{throw Error('timeout')},'uncertain'],
    [()=>Response.json({ok:true}),'uncertain'],[()=>new Response('unknown',{status:502}),'uncertain'],
    [()=>Response.json({ok:false},{status:403}),'rejected'],[()=>Response.json({ok:false},{status:503}),'retry']]){
    assert.equal((await postMessage(l.env,job,response)).status,status);
  }
  l.put('phase5:owner',{owner:'phase5'});
  t.mock.method(console,'error',()=>{});
  let calls=0;
  for (const offset of [0,5,10,15,20,25,30]) {
    await deliver(l.env,now+offset*m,async()=>{calls++;return Response.json({ok:false},{status:503});},
      async()=>({...base,core:offset===30?good:fail}));
  }
  assert.equal(calls,3);
  assert.equal(l.get('phase5:delivery').history.at(-1).status,'exhausted');
  assert.deepEqual(l.get('phase5:delivery').open,{});
});

test('daily handoff honors the existing marker and writes one accepted daily per Malaysia date',async t=>{
  const l=ready(t);
  l.put('phase5:owner',{owner:'phase5'});
  let calls=0;
  const evening=Date.parse('2026-12-14T22:00:00+08:00');
  const send=async(url,init)=>{
    const body=JSON.parse(init.body);
    assert.equal(body.disable_notification,true);
    assert.match(body.text,/營運日報/);
    calls++;
    return accepted();
  };
  const tick=async at=>deliver(l.env,at,send,async()=>({...model(at),shopify:{...shopify,checkedAt:iso(at),end:at-h,
    scheduledAt:iso(at-25*m)},orderLast:{createdAt:iso(at-m),receivedAt:iso(at-m),checkedAt:iso(at)},failedLayers:[]}));
  await tick(evening-m);
  assert.equal(calls,0);
  await tick(evening);
  await tick(evening+5*m);
  assert.equal(calls,1);
  assert.equal(l.get('report:evening:20261214').owner,'phase5');
  l.put('report:evening:20261215',{sentAt:iso(evening+day)});
  await tick(evening+day);
  assert.equal(calls,1);
});

test('legacy scripts recognize shared ownership and do not infer it from a preview',async()=>{
  await withLab(async lab=>{
    const {delegatedNotifications}=await import('../scripts/monitor-lib.mjs?ownership');
    lab.put('phase4:preview:state',{open:{}});
    assert.equal(await delegatedNotifications(),false);
    lab.put('phase5:owner',{owner:'phase5'});
    assert.equal(await delegatedNotifications(),true);
    assert.deepEqual(lab.messages,[]);
  });
});

test('the shipping CLI drops a retired target, measures the reserve and honors the exclusion on rediscovery',async t=>{
  await withLab(async lab=>{
    const run=async n=>{
      lab.minute=n;
      lab.put('probe:watch:handles',{handles:['gone','a','b'],adTargets:3,refreshedAt:iso(Date.now())});
      await import('../scripts/storefront-watch.mjs?replacement=' + n);
    };
    const requests=[];
    t.mock.method(globalThis,'setTimeout',(fn,delay,...args)=>{
      if (delay===4000) queueMicrotask(()=>fn(...args));
      return 0;
    });
    lab.shop=(path,method)=>{
      requests.push(path);
      if(path==='/products/gone.js')return new Response(null,{status:404});
      if(/^\/products\/[ab]\.js$/.test(path))
        return Response.json({title:'fixture',variants:[{id:1,available:true}]});
      if (path==='/cart/add.js'||path==='/cart/clear.js')return Response.json({});
      if (path==='/cart.js')return Response.json({item_count:1,items:[{variant_id:1,quantity:1}],total_price:100});
      if (path==='/cart/shipping_rates.json')return Response.json({shipping_rates:[{name:'West',price:4}]});
    };
    await run(0);
    assert.equal(lab.get('probe:watch').replaced,1);
    assert.equal(lab.get('probe:watch').measured,2);
    assert.equal(lab.get('probe:watch:log').entries[0].excluded404,1);
    await run(6*60);
    assert.equal(requests.filter(r=>r==='/products/gone.js').length,1);
    assert.equal(requests.filter(r=>r==='/cart/add.js').length,4);
    assert.equal(requests.filter(r=>r==='/cart/clear.js').length,4);
    assert.deepEqual(lab.beats.map(b=>b.status),['ok','ok']);
    assert.deepEqual(lab.messages,[]);
  });
});

test('a retired shipping incident cannot announce recovery on a later substitute',()=>{
  const prior={checkedAt:now-m,open:{shipping:{members:['shipping'],since:now-5*m,delivered:true}}};
  const change=shot({review:null,watch:{...okWatch,coverageChanged:true}},now,prior);
  assert.ok(change.state.open.shipping.pending);
  const next=shot({review:null},now+m,change.state);
  assert.equal(next.state.open.shipping,undefined);
  assert.deepEqual([...change.events,...next.events],[]);
  assert.equal(shot({review:null},now,prior).events[0].type,'recovery');
});

test('shipping halts at the first 429 across all carts, respects Retry-After and keeps an incident open',async t=>{
  await withLab(async lab=>{
    t.mock.method(globalThis,'setTimeout',(fn,delay,...args)=>{
      if (delay===4000) queueMicrotask(()=>fn(...args));
      return 0;
    });
    const paths=['/products/a.js','/cart/add.js','/cart.js','/cart/shipping_rates.json','/cart/clear.js'];
    let stop, calls=[];
    lab.shop=path=>{
      calls.push(path);
      if (path===stop) return new Response(null,{status:429,headers:{
        'Retry-After':path===paths[2]?new Date(Date.now()+30*m).toUTCString():'1800',
      }});
      if(path.startsWith('/products/')) return Response.json({title:'test',variants:[{id:1,available:true}]});
      if(path===paths[2])return Response.json({item_count:1});
      if(path===paths[3])return Response.json({shipping_rates:[{name:'MY',price:3}]});
      return Response.json({});
    };
    const run=async minute=>{
      lab.minute=minute;
      lab.put('probe:watch:handles',{handles:['a','b','c'],adTargets:3,refreshedAt:iso(Date.now())});
      await import('../scripts/storefront-watch.mjs?limited=' + minute);
      return lab.get('probe:watch');
    };
    for (const [i,path] of paths.entries()) {
      const minute=i*60;
      stop=path;
      calls=[];
      lab.put('probe:watch',{active:true,consecutive:2,recheck:['a']});
      const first=await run(minute);
      assert.deepEqual(calls,paths.slice(0,i+1));
      assert.equal(first.active,true);
      assert.equal(first.measured,path===paths[4]?1:0);
      assert.equal(first.status,'unmeasured');
      assert.equal(first.retryAt,Date.now()+30*m);
      const sample=lab.get('probe:watch:log').entries.at(-1);
      assert.equal(sample.http429.responses,i+1);
      assert.equal(Object.values(sample.http429.stages)[0].hits,1);
      calls=[];
      const held=await run(minute+20);
      assert.deepEqual(calls,[]);
      assert.equal(held.active,true);
      assert.deepEqual(held.recheck,['a']);
      assert.equal(held.runIndex,first.runIndex);
      assert.equal(lab.get('probe:watch:log').entries.at(-1).cooling,true);
    }
    stop=null;
    const pass=await run(280);
    assert.equal(pass.measured,2);
    assert.equal(pass.active,false);
    assert.equal(pass.retryAt,0);
    assert.deepEqual(lab.messages,[]);
  });
});
