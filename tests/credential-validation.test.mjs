import assert from 'node:assert/strict';
import test from 'node:test';
import { validateCredentials } from '../scripts/validate-production-credentials.mjs';

const env = { MONITOR_SITE_ID: 'apgo-my', CF_ACCOUNT_ID: 'test', CF_API_TOKEN: 'fake-cf', TELEGRAM_BOT_TOKEN: 'fake-secret', TELEGRAM_CHAT_ID: '-123' };
const query = async (sql) => { assert.equal(sql, 'SELECT 1 AS ok'); return [{ ok: 1 }]; };
const log = () => {};
test('credential probe sends exactly two labelled tests to the verified group', async () => {
  const methods = [];
  await validateCredentials({ env, query, log, request: async (url, options) => {
    const method = url.split('/').pop(); methods.push(method);
    const body = JSON.parse(options.body);
    let result = { is_bot: true };
    if (method === 'getChat') result = { id: -123, type: 'group' };
    if (method === 'sendMessage') {
      assert.equal(body.chat_id, '-123');
      assert.match(body.text, /MIGRATION TEST/);
      result = { message_id: 1, chat: { id: -123 } };
    }
    return Response.json({ ok: true, result });
  } });
  assert.deepEqual(methods, ['getMe', 'getChat', 'sendMessage', 'sendMessage']);
});
test('D1 rejection stops before Telegram and strips unsafe error content', async () => {
  await assert.rejects(validateCredentials({ env, log, query: async () => { throw new Error('fake-secret'); }, request: () => { assert.fail(); } }), /^Error: Credential validation failed: D1 read probe$/);
});
test('Telegram network failure never includes a credential-bearing URL', async () => {
  await assert.rejects(validateCredentials({ env, log, query, request: async (url) => { throw new Error(url); } }), /^Error: Telegram getMe: request failed$/);
});
test('missing credentials fail rather than skip', async () => {
  await assert.rejects(validateCredentials({ env: {}, log, query }), /Missing MONITOR_SITE_ID/);
});
test('HTTP 403 fails without exposing Telegram response', async () => {
  await assert.rejects(validateCredentials({ env, log, query, request: async () => new Response('fake-secret', { status: 403 }) }), /Telegram getMe: HTTP 403/);
});

test('single delivery checks the destination and sends exactly once, including on ambiguous responses', async () => {
  for (const outcome of ['accepted', 'wrong-chat', 'redirect', 'timeout', 'missing-id']) {
    const calls = [];
    const run = validateCredentials({
      env: { ...env, SINGLE_DELIVERY: 'true' }, query, log,
      request: async (url, init) => {
        const method = url.split('/').pop();
        calls.push(method);
        assert.equal(init.redirect, 'manual');
        if (method === 'getMe') return Response.json({ ok: true, result: { is_bot: true } });
        if (method === 'getChat') return Response.json({ ok: true, result: { id: -123, type: 'supergroup' } });
        const body = JSON.parse(init.body);
        assert.equal(body.chat_id, '-123');
        assert.match(body.text, /通知測試/);
        assert.equal(body.disable_notification, false);
        if (outcome === 'timeout') throw new Error(url);
        if (outcome === 'redirect') return new Response(null, {status: 307});
        return Response.json({ok:true, result:{
          message_id: outcome === 'missing-id' ? undefined : 15,
          chat: {id: outcome === 'wrong-chat' ? -456 : -123},
        }});
      },
    });
    if (outcome === 'accepted') await run;
    else await assert.rejects(run, /unconfirmed/i);
    assert.deepEqual(calls, ['getMe', 'getChat', 'sendMessage']);
  }
});

test('manual daily preview sends once silently, cannot consume the evening marker or replay a run',async t=>{
  const {laboratory}=await import('../scripts/phase3/lab.mjs');
  const l=laboratory();
  t.after(()=>l.close());
  const journal={checkedAt:Date.now()-60000,open:{},history:[],jobs:[]};
  l.put('phase5:delivery',journal);
  const messages=[], logs=[];
  const options={
    env:{...env,DAILY_PREVIEW:'true',SINGLE_DELIVERY:'true'},
    log:s=>logs.push(s),
    query:async(sql,params=[])=>{
      assert.match(sql,/^SELECT /);
      return l.env.DB.prepare(sql).bind(...params).all().results;
    },
    request:async(url,init)=>{
      if(url.endsWith('/getMe'))return Response.json({ok:true,result:{is_bot:true}});
      if(url.endsWith('/getChat'))return Response.json({ok:true,result:{id:-123,type:'group'}});
      messages.push(JSON.parse(init.body));
      return Response.json({ok:true,result:{message_id:52,chat:{id:-123}}});
    },
  };
  await validateCredentials(options);
  assert.equal(messages.length,1);
  assert.equal(messages[0].disable_notification,true);
  assert.match(messages[0].text,/^【試發】.*22:00[\s\S]*營運日報[\s\S]*真人累計/);
  assert.doesNotMatch(logs.join(' '),/真人累計|fake-secret|-123/);
  assert.deepEqual(l.get('phase5:delivery'),journal);
  assert.equal(l.sql.prepare('SELECT count(*) n FROM state').get().n,1);
  await assert.rejects(validateCredentials({...options,env:{...options.env,GITHUB_RUN_ATTEMPT:'2'}}),/new APGO MY/);
  await assert.rejects(validateCredentials({...options,query:async sql=>sql.includes('SELECT 1')?[{ok:1}]:[]}),/before send/);
  assert.equal(messages.length,1);
});
