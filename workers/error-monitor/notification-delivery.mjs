// Production delivery is opt-in. Preview state and historical preview events
// are never a source of messages. D1 holds a single bounded delivery journal.
import { minute } from '../core-calendar.mjs';
import { getState } from './db.mjs';
import { decisions, signals } from './phase4-policy.mjs';
import { dailyReport } from './phase4-report.mjs';
import { keyDay, snapshot } from './phase4-preview.mjs';

const checkpoint = 'apgo-my:phase5:delivery';
const modeKey = 'apgo-my:phase5:owner';
const dailyKey = day => 'apgo-my:report:evening:' + day.replaceAll('-','');

export async function deliveryOwner(env) {
  if (env.MONITOR_MODE !== 'live' || env.PHASE5_DELIVERY !== 'ready'
      || !env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return false;
  const route = await getState(env.DB,modeKey).catch(() => null);
  return route?.owner === 'phase5';
}

// Only a positive Bot API acknowledgement is a receipt. Do not replay an
// uncertain timeout: the server may already have delivered that message.
export async function postMessage(env, job, send = fetch) {
  let response;
  try {
    response = await send('https://api.telegram.org/bot' + env.TELEGRAM_BOT_TOKEN + '/sendMessage', {
      // Workers only accepts manual or follow. Keep the bot token and
      // message on this origin. A redirect cannot acknowledge delivery.
      method:'POST', redirect:'manual', signal:AbortSignal.timeout(8_000),
      headers:{'content-type':'application/json'},
      body:JSON.stringify({chat_id:env.TELEGRAM_CHAT_ID,text:job.text.slice(0,3900),
        disable_notification:job.silent,disable_web_page_preview:true}),
    });
  } catch { return { status:'uncertain' }; }
  if (response.status >= 300 && response.status < 400) return {status:'uncertain'};
  const body = await response.json().catch(()=>null);
  if (response.ok && body?.ok === true && Number.isSafeInteger(body.result?.message_id) && body.result.message_id > 0)
    return {status:'sent',id:body.result.message_id,chatId:body.result.chat?.id};
  if (response.status === 429 || body?.error_code === 429)
    return {status:'retry',delay:Math.max(0,Number(body?.parameters?.retry_after)||0)*1000};
  if (response.status >= 500 && body?.ok === false) return {status:'retry'};
  return {status:response.status >= 400 && response.status < 500 ? 'rejected' : 'uncertain'};
}

function relevant(job, state, day, now) {
  if (now - job.at > 60*minute) return false;
  if (job.type === 'daily') return job.day === day;
  const incident = state.open[job.group];
  if (job.type === 'recovery') return !incident;
  return incident?.since === job.since && !incident.pending
    && (!job.silent || !incident.urgent);
}

function archive(state, job, status, now, receipt) {
  state.history.push({key:job.key,status,at:now,attempts:job.attempts,receipt});
  state.history = state.history.slice(-40);
}

// A claim is written BEFORE any transport call. If the Worker dies after the
// call, leave the attempt unresolved instead of silently retrying a possible
// success. No lease holder can overwrite a newer journal.
export async function deliver(env, now, send = fetch, read = snapshot) {
  if (!await deliveryOwner(env)) return;
  const db = env.DB;
  let raw = (await db.prepare('SELECT value FROM state WHERE key=?1').bind(checkpoint).first())?.value ?? null;
  const prev = raw && JSON.parse(raw);
  if (prev && (prev.checkedAt >= now || prev.busyUntil > now)) return;
  const day = keyDay(now);
  const daily = (now+480*minute)% (1440*minute) >= 1320*minute
    && prev?.daily !== day && !await getState(db,dailyKey(day));
  const data = await read(db, now, daily);
  const {state,events} = decisions(prev,signals(data,now),now);
  state.history = prev?.history || [];
  state.daily = prev?.daily;
  state.jobs = [];
  if (daily) {
    events.push({group:'report',type:'daily',day,text:dailyReport(data,state,now).text,silent:true});
    state.daily = day;
  }
  for (const job of prev?.jobs || []) {
    if (job.claimed) archive(state,job,'uncertain',now);
    else if (!relevant(job,state,day,now)) archive(state,job,'obsolete',now);
    else state.jobs.push(job);
  }
  for (const e of events) {
    const key = [e.group,e.since ?? e.day,e.type].join('/');
    if (!state.history.some(t=>t.key===key) && !state.jobs.some(j=>j.key===key))
      state.jobs.push({...e,key,at:now,due:now,attempts:0});
  }
  async function save() {
    const value = JSON.stringify(state);
    const change = await db.prepare(`INSERT INTO state(key,value) VALUES (?1,?2)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=datetime('now')
      WHERE state.value=?3`).bind(checkpoint,value,raw).run();
    if (!change.meta.changes) return false;
    raw=value;
    return true;
  }
  state.busyUntil = now+2*minute;
  if (!await save()) return;
  for (const job of [...state.jobs].sort((a,b)=>Number(a.silent)-Number(b.silent))) {
    if (job.due>now) continue;
    if (!await deliveryOwner(env)) break;
    if (job.type==='daily' && await getState(db,dailyKey(day))) {
      archive(state,job,'already_sent',now);
      state.jobs=state.jobs.filter(j=>j!==job);
      continue;
    }
    job.claimed=true;
    job.attempts++;
    if (!await save()) return;
    const result=await postMessage(env,job,send);
    if (result.status==='retry' && job.attempts < 3) {
      job.due=now+Math.max(result.delay||0,5*minute*job.attempts);
      job.claimed=false;
    } else {
      const status=result.status==='retry'?'exhausted':result.status;
      archive(state,job,status,now,result.id);
      state.jobs=state.jobs.filter(j=>j!==job);
      if (status==='sent' && job.type==='daily') {
        await db.prepare('INSERT OR IGNORE INTO state(key,value) VALUES (?1,?2)')
          .bind(dailyKey(day),JSON.stringify({sentAt:new Date(now).toISOString(),owner:'phase5'})).run();
      } else if (status==='sent' && state.open[job.group]?.since===job.since && job.type!=='recovery') {
        state.open[job.group].delivered=true;
      } else if (status!=='sent') {
        console.error(JSON.stringify({event:'phase5_delivery_failed',kind:job.type,status}));
      }
    }
    if (!await save()) return;
  }
  state.busyUntil=0;
  if (await save()) return state;
}
