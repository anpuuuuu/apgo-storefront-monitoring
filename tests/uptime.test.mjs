import test from 'node:test';
import assert from 'node:assert/strict';

import { UPTIME_TARGETS } from '../workers/error-monitor/config.mjs';
import { homepageIdentity, crawlerWarning } from '../workers/error-monitor/homepage-auth.mjs';

import { probe, formatThrottleEvidence, heartbeatSeverity, shouldAlertHeartbeat } from '../workers/error-monitor/uptime.mjs';
import { classifyHealth, normalizeHeartbeatStatus } from '../workers/error-monitor/index.mjs';

test('heartbeat delay escalates only after two complete stale windows', () => {
  const limit = 90 * 60_000;
  assert.equal(heartbeatSeverity(limit, limit), null);
  assert.equal(heartbeatSeverity(limit + 1, limit), 'warning');
  assert.equal(heartbeatSeverity(limit * 2, limit), 'warning');
  assert.equal(heartbeatSeverity(limit * 2 + 1, limit), 'critical');
  assert.equal(heartbeatSeverity(Number.POSITIVE_INFINITY, limit), 'critical');
});

test('429 diagnostics keep only useful response provenance', () => {
  const headers = new Headers({ server: 'cloudflare', 'cf-ray': 'abc-KUL', 'retry-after': '60' });
  assert.equal(formatThrottleEvidence(headers), ' · server=cloudflare · retry-after=60 · cf-ray=abc-KUL');
  assert.equal(formatThrottleEvidence(null), '');
});

test('daily Layer 2 heartbeat warns at 30 hours and becomes critical at 36 hours', () => {
  const warning = 30 * 60 * 60_000;
  const critical = 36 * 60 * 60_000;
  assert.equal(heartbeatSeverity(warning, warning, critical), null);
  assert.equal(heartbeatSeverity(warning + 1, warning, critical), 'warning');
  assert.equal(heartbeatSeverity(critical, warning, critical), 'warning');
  assert.equal(heartbeatSeverity(critical + 1, warning, critical), 'critical');
});

test('heartbeat incident re-alerts on severity change, not every hour', () => {
  const now = Date.now();
  const realertMs = 6 * 60 * 60_000;
  const state = { open: true, severity: 'critical', lastAlertMs: now - 60 * 60_000 };
  assert.equal(shouldAlertHeartbeat('critical', state, now, realertMs), false);
  assert.equal(shouldAlertHeartbeat('warning', state, now, realertMs), true);
  assert.equal(shouldAlertHeartbeat('critical', { ...state, lastAlertMs: now - realertMs }, now, realertMs), true);
  assert.equal(shouldAlertHeartbeat(null, state, now, realertMs), false);
});

test('Layer 2 failures can never be stored as a healthy heartbeat', () => {
  assert.equal(normalizeHeartbeatStatus('passed'), 'ok');
  assert.equal(normalizeHeartbeatStatus('transient'), 'ok');
  assert.equal(normalizeHeartbeatStatus('failed'), 'error');
  assert.equal(normalizeHeartbeatStatus('TEST_CONFIG_STALE'), 'error');
  assert.equal(normalizeHeartbeatStatus(''), 'error');
});

test('health distinguishes a fresh failed check from a broken monitor', () => {
  const freshFailure = classifyHealth([{ layers: [
    { layer: 'layer1', status: 'ok', stale: false },
    { layer: 'layer2', status: 'error', stale: false },
  ] }]);
  assert.deepEqual(freshFailure, { monitoringOperational: true, checksPassing: false });
  const delayed = classifyHealth([{ layers: [
    { layer: 'layer1', status: 'ok', stale: false },
    { layer: 'layer2', status: 'ok', stale: true },
  ] }]);
  assert.deepEqual(delayed, { monitoringOperational: false, checksPassing: false });
});

test('a 429 run backs off and rolls up separately from real outages', async () => {
  const { evaluateUptimeSample, isThrottledSample, shouldSkipUptimeProbe } = await import('../workers/error-monitor/uptime.mjs');
  const limits = {
    failureThreshold: 2, throttleThreshold: 3, slowThreshold: 3, slowMs: 5000,
    uptimeRealertMs: 3_600_000, throttleBackoffBaseMs: 15 * 60_000,
    throttleBackoffMaxMs: 60 * 60_000, throttleDigestMs: 6 * 60 * 60_000,
  };
  const now = Date.now();
  const throttled = { id: 'apgo-my:homepage', ok: false, status: 429, latencyMs: 90, error: 'HTTP 429' };
  const down = { id: 'apgo-my:homepage', ok: false, status: 503, latencyMs: 90, error: 'HTTP 503' };
  const ok = { id: 'apgo-my:homepage', ok: true, status: 200, latencyMs: 130, error: '' };
  assert.equal(isThrottledSample(throttled), true);
  assert.equal(isThrottledSample(down), false);

  let step = evaluateUptimeSample(null, throttled, now, limits);
  assert.equal(step.state.nextProbeAtMs, now + 15 * 60_000);
  assert.equal(shouldSkipUptimeProbe(step.state, now + 5 * 60_000), true);
  step = evaluateUptimeSample(step.state, throttled, now, limits);
  assert.deepEqual(step.events, [], 'two 429s in a row (the 2026-09-09 pattern) stay silent');
  assert.equal(step.state.failures, 0, '429 never counts as a failure');
  step = evaluateUptimeSample(step.state, throttled, now, limits);
  assert.deepEqual(step.events, ['throttled']);
  assert.equal(step.state.incidentOpen, false, 'monitor throttling is not a storefront outage');
  assert.equal(step.state.nextProbeAtMs, now + 60 * 60_000);
  assert.equal(step.state.throttleSamplesSinceDigest, 3);
  step = evaluateUptimeSample(step.state, ok, now, limits);
  assert.deepEqual(step.events, [], 'a throttle digest does not create a noisy recovery message');
  assert.equal(step.state.throttled, 0);

  const legacyThrottleState = {
    incidentOpen: true,
    lastAlertMs: now - 60_000,
    lastSample: throttled,
  };
  const migrated = evaluateUptimeSample(legacyThrottleState, ok, now, limits);
  assert.deepEqual(migrated.events, [], 'a pre-backoff 429 incident is closed silently after deployment');
  assert.equal(migrated.state.incidentOpen, false);

  let real = evaluateUptimeSample(null, down, now, limits);
  real = evaluateUptimeSample(real.state, down, now, limits);
  assert.deepEqual(real.events, ['down'], 'real failures still alert after two probes');
  const mixed = evaluateUptimeSample(evaluateUptimeSample(null, throttled, now, limits).state, down, now, limits);
  assert.equal(mixed.state.failures, 1, 'a 429 followed by a 503 starts the failure count fresh');
  assert.deepEqual(mixed.events, []);
});

test('MY Layer 1 only schedules the cart API, even with homepage credentials configured', () => {
  assert.deepEqual(UPTIME_TARGETS.filter(t => t.siteId === 'apgo-my').map(t => t.url), ['https://apgo.my/cart.js']);
});

// Exercise the dormant signing code without adding a production target.
const home = { id:'apgo-my:homepage', siteId:'apgo-my', url:'https://apgo.my/',
  validate: async response => { if (response.status !== 200) throw Error('HTTP ' + response.status); } };
const cart = UPTIME_TARGETS.find(t=>t.id==='apgo-my:cart-api');
const ref = Math.floor(Date.now()/1000);
const fake = expires=>({
  signature:'sig1=:dGVzdA==:',
  input:'sig1=("@authority" "signature-agent");keyid="fake";nonce="demo";tag="web-bot-auth";created='+(ref-30)+';expires='+expires,
});
const credentials = pair=>({SHOPIFY_WEB_BOT_AUTH_APGO_MY:JSON.stringify(pair)});
const demo=fake(ref+864000);
const html=()=>new Response('<html>APGO</html>');

test('only sign the exact production homepage and never serialize credentials',async t=>{
  for(const target of [cart,{...home,siteId:'other'}, {...home,id:'other:homepage'},
    ...['http://apgo.my/','https://apgo.my/?x','https://apgo.my/checkout','https://apgo.my.example/'].map(url=>({...home,url}))])
    assert.deepEqual(homepageIdentity(target,credentials(demo),Date.now()),{});
  const requests=[];
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    requests.push(options);
    return url===home.url?html():Response.json({items:[],item_count:0});
  });
  const result=await probe(home,credentials(demo));
  assert.equal(result.ok,true);
  assert.equal(result.crawler.status,'signed');
  assert.equal(requests[0].redirect,'manual');
  assert.equal(requests[0].headers.signature,demo.signature);
  assert.equal(requests[0].headers['signature-input'],demo.input);
  assert.equal(requests[0].headers['signature-agent'],'"https://shopify.com"');
  assert.doesNotMatch(JSON.stringify(result),/sig1|dGVzdA|nonce/);
  assert.equal((await probe(cart,credentials(demo))).ok,true);
  assert.equal(requests[1].headers.signature,undefined);
});

test('invalid, expired or missing signature never blocks the original probe; seven-day warning',async t=>{
  const now=ref*1000;
  const check=pair=>homepageIdentity(home,credentials(pair),now);
  assert.equal(crawlerWarning(check(demo).crawler,now),'');
  assert.match(crawlerWarning(check(fake(ref+604800)).crawler,now),/MYT/);
  assert.match(crawlerWarning(check(demo).crawler,now+864000001),/已到期/);
  assert.equal(check(fake(ref)).crawler.status,'expired');
  const f=t.mock.method(globalThis,'fetch',async()=>html());
  for(const env of [{},{SHOPIFY_WEB_BOT_AUTH_APGO_MY:'{'},credentials(null),credentials(fake(ref)),
     credentials({...demo,input:demo.input+'\r\nbad'}),credentials({...demo,signature:'other=:AAAA:'})]){
    const row=await probe(home,env);
    assert.ok(row.ok && crawlerWarning(row.crawler,now));
    assert.equal(f.mock.calls.at(-1).arguments[1].headers.signature,undefined);
  }
});

test('never propagate on redirect or refusal and never re-probe throttled or failing responses',async t=>{
  for(const [code,location,count] of [[302,'/next',2],[302,'https://other.invalid/',1],[403,null,2],[401,null,2],[429,null,1],[503,null,1]]){
    const calls=[];
    const f=t.mock.method(globalThis,'fetch',async(url,opts)=>{
      calls.push(opts);
      return calls.length===1 ? new Response('',{status:code,headers:location?{location}:{}}):html();
    });
    const result=await probe(home,credentials(demo));
    f.mock.restore();
    assert.equal(calls.length,count);
    if(count===2){
      assert.equal(calls[1].headers.signature,undefined);
      assert.equal(calls[1].signal,calls[0].signal);
      assert.ok(result.ok);
    }else assert.equal(result.status,code);
    if(code===403||code===401) assert.equal(result.crawler.status,'rejected');
  }
});

test('transport error descriptions do not echo signed headers',async t=>{
  t.mock.method(globalThis,'fetch',async()=>{throw Error(demo.signature)});
  const result=await probe(home,credentials(demo));
  assert.equal(result.status,0);
  assert.doesNotMatch(JSON.stringify(result),/sig1|dGVzdA/);
});
