// Shadow only. Never pass a Telegram binding, URL, cart, customer or order ID
// into the policy. Preview writes are isolated from all live sender state.
import { humanCheckoutHours } from '../shopify-completion.mjs';
import { assessSlot, calendar, day, half, iso, measured, minute, prefix, readPlans } from '../core-calendar.mjs';
import { HEARTBEAT_LIMITS, siteById } from './config.mjs';
import { REVIEW_PREFIX } from './checkout-review.mjs';
import { getState } from './db.mjs';
import { flowFresh, signals, decisions, includeHome } from './phase4-policy.mjs';
import { dailyReport } from './phase4-report.mjs';

const MY = 'apgo-my:';
export const previewPrefix = MY + 'phase4:preview:';
const checkpoint = previewPrefix + 'state';
const labels = { layer1: '網站探測', layer2: '瀏覽器巡檢', layer3: '網頁錯誤收集', layer4: 'GA4', watch: '運費' };
const myOffset = 8 * 60 * minute;
export const keyDay = t => iso(t + myOffset).slice(0,10);
function parse(value) {
  try { return JSON.parse(value); } catch { return null; }
}
async function select(db, sql, params) {
  return (await db.prepare(sql).bind(...params).all()).results;
}
async function range(db, name, from, now) {
  const k = prefix + name + ':';
  const rows = await select(db, 'SELECT key,value FROM state WHERE key >= ?1 AND key <= ?2', [k+iso(from), k+iso(now)]);
  return new Map(rows.map(r => [Date.parse(r.key.slice(k.length)), parse(r.value)]));
}

async function coreReadings(db, health, start, now, daily) {
  const from = Math.max(health?.since ?? 0, daily ? start - 3 * half : now - 4 * half);
  const [plans, runs, receipts] = await Promise.all([
    readPlans(db, from, now), range(db, 'slot', from, now), range(db, 'receipt', from, now),
  ]);
  const plan = calendar(from, now, plans);
  const rows = plan.slots.map(item => assessSlot(item, runs.get(item.at), receipts.get(item.at), now));
  const result = rows.filter(r => r.status !== 'pending');
  let gaps = 0;
  for (let i = result.length - 1; i >= 0 && !measured(result[i].status); i--) gaps++;
  const planUnknown = !health || plan.uncertain || Boolean(health.uncertain)
    || (Number.isFinite(health.slotMs) && now - health.slotMs > 65 * minute);
  return {
    planUnknown, gaps, core: planUnknown ? null : result.at(-1),
    rollout: health?.since > start, coreRows: rows.filter(r => r.at >= start),
  };
}

// Compare only closed hours, matching the two snapshots by scheduled slot.
// Do not pull 48 hours of JSON or the full order log into each cron tick.
export function flowCoverage(rows, start, now) {
  const result = { all: 0, human: 0, due: 0, pairs: 0, revised: 0 };
  const seen = new Map();
  for (const r of rows) {
    const at = Date.parse(r.scheduled);
    const received = Date.parse(r.received);
    if (received > now || !(received >= at - minute && received <= at + 25 * minute)
       || r.closed !== Math.floor(at / (2 * half)) * (2 * half) - 2 * half || r.n !== 48) continue;
    seen.set(r.source + ':' + at, r);
  }
  // The first delivery may take up to five minutes before the Worker reads it.
  for (let t = start + 5 * minute; t <= now - 5 * minute; t += half) {
    result.due++;
    if (seen.has('human:' + t)) result.human++;
    const all = seen.get('all:' + t);
    if (!all) continue;
    result.all++;
    const prior = seen.get('all:' + (t - half));
    if (prior && prior.closed === all.closed && Number.isInteger(all.done) && Number.isInteger(prior.done)) {
      result.pairs++;
      if (all.done !== prior.done) result.revised++;
    }
  }
  return result;
}

// Use a single paired Flow delivery. Never add overlapping 48-hour reports.
export function humanDay(all, human, shopify, start, now) {
  const h = 2*half;
  if (shopify?.basis !== 'human' || !flowFresh(shopify,now)
    || all?.scheduledAt !== shopify.scheduledAt || !Array.isArray(all?.hours)
    || ![all,human].every(r=>Array.isArray(r?.hours) && r.hours.every(Boolean)
      && Date.parse(r.receivedAt)<=now && Date.parse(r.receivedAt)>=Date.parse(r.scheduledAt)-minute)
    || shopify.end !== Math.floor(Date.parse(shopify.scheduledAt)/h)*h) return null;
  const pair = humanCheckoutHours(all,human);
  const rows = pair?.hours.filter(r=>r.t>=start && r.t<shopify.end);
  if (!rows?.length || rows.length*h!==shopify.end-start
    || rows.some((r,i)=>r.t!==start+i*h)) return null;
  const starts = rows.reduce((n,r)=>n+r.starts,0);
  const completed = rows.reduce((n,r)=>n+r.completed,0);
  return {starts,completed,end:shopify.end};
}

async function dailyExtras(db, start, now, shopify) {
  const date = keyDay(start-day).replaceAll('-','');
  const slot = Math.floor(Date.parse(shopify?.scheduledAt)/half)*half;
  const pair = Number.isFinite(slot) && shopify?.basis==='human'
    ? await Promise.all(['hours','human'].map(k=>getState(db,MY+'shopify:checkout-'+k+':'+iso(slot)))) : [];
  const gaDaily = await getState(db,MY+'ga4:daily:confirmed:'+date);
  // Include late evening errors after yesterday's report in today's edition.
  const browser = await db.prepare(
    "SELECT COUNT(DISTINCT json_extract(j.value,'$.signature')) AS n FROM alert_log a, json_each(a.detail,'$.rows') j "+
    "WHERE a.layer='apgo-my:layer3' AND a.kind='browser-summary' AND a.created_at >= datetime(?1,'unixepoch') AND a.created_at < datetime(?2,'unixepoch')"
  ).bind((start-4*half)/1000,(start+44*half)/1000).first();
  return {humanToday:humanDay(pair[0],pair[1],shopify,start,now),browserCount:browser?.n,
    gaDaily:gaDaily?.targetDate===date && gaDaily.stage==='confirm' ? gaDaily : null};
}

async function totals(db, start, now, shopify) {
  const [orders, probes, reports] = await Promise.all([
    select(db, `SELECT count(*) AS total, min(json_extract(e.value,'$.at')) AS earliest,
      max(json_extract(e.value,'$.at')) AS latest,
      sum(json_extract(e.value,'$.at') >= ?2 AND json_extract(e.value,'$.at') <= ?3) AS n
      FROM state AS s, json_each(s.value,'$.entries') AS e WHERE s.key = ?1`, [MY+'orders:log',start,now]),
    select(db, `SELECT target,count(*) AS samples,sum(ok) AS passes,
      sum(http_status=429) AS throttled,max(scheduled_time) AS latest
      FROM uptime_samples WHERE scheduled_time >= ?1 AND scheduled_time <= ?2
      AND (target='apgo-my:cart-api' OR (?3=1 AND target='apgo-my:homepage')) GROUP BY target`, [start,now,Number(includeHome)]),
    select(db, `SELECT CASE WHEN key LIKE 'apgo-my:shopify:checkout-human:%' THEN 'human' ELSE 'all' END AS source,
      json_extract(value,'$.scheduledAt') AS scheduled,json_extract(value,'$.receivedAt') AS received,
      json_array_length(value,'$.hours') AS n, json_extract(value,'$.hours[#-1].t') AS closed,
      json_extract(value,'$.hours[#-1].completed') AS done
      FROM state WHERE (key >= ?1 AND key <= ?2) OR (key >= ?3 AND key <= ?4)`,
      ['hours','human'].flatMap(kind => [start,now].map(t => MY+'shopify:checkout-'+kind+':'+iso(t)))),
  ]);
  return {
    ...await dailyExtras(db,start,now,shopify).catch(()=>({extrasMissing:true})),
    ordersToday: orders[0]?.n ?? null, earliest: orders[0]?.earliest, latest: orders[0]?.latest,
    probes: (includeHome ? ['homepage','cart-api'] : ['cart-api']).map(k => ({
      name: k === 'cart-api' ? '購物車' : '首頁', ...probes.find(p => p.target === MY+k),
    })),
    flow: flowCoverage(reports, start, now),
  };
}

export async function snapshot(db, now, daily = false) {
  const start = Math.floor((now + myOffset) / day) * day - myOffset;
  const keys = {
    ...(includeHome ? { home: 'uptime:apgo-my:homepage' } : {}),
    cart: 'uptime:apgo-my:cart-api', health: MY+'core-shopping:health',
    shopify: MY+'shopify:checkout-completion', watch: MY+'probe:watch', blind: MY+'heartbeat-blind-preview',
    orderLast: MY+'orders:last', verification: MY+'orders:verification', orders: MY+'orders:alert',
    empty: MY+'ga4:realtime:empty',
    ga: MY+'ga4:realtime:checkout_completion_drop', recent: MY+'ga4:realtime:commerce',
    review: REVIEW_PREFIX + iso(Math.floor((now - 5 * minute) / half) * half),
    ...(daily ? { watchLog: MY+'probe:watch:log' } : {}),
  };
  const params = Object.values(keys);
  const [rows, beats] = await Promise.all([
    select(db, 'SELECT key,value FROM state WHERE key IN (' + params.map((_,i) => '?'+(i+1)).join(',') + ')', params),
    select(db, 'SELECT layer,status,observed_at FROM monitor_heartbeats WHERE layer LIKE ?1', [MY+'%']),
  ]);
  const map = new Map(rows.map(r => [r.key,parse(r.value)]));
  const data = Object.fromEntries(Object.entries(keys).map(([k,v]) => [k,map.get(v)]));
  const missingLayers = [], failedLayers = [];
  for (const layer of siteById('apgo-my').enabledLayers) {
    const beat = beats.find(b => b.layer === MY+layer);
    const age = now - Date.parse(beat?.observed_at);
    if (!(age >= 0 && age <= HEARTBEAT_LIMITS[layer])) missingLayers.push(labels[layer]);
    else if (beat.status !== 'ok') failedLayers.push(labels[layer]);
  }
  const core = await coreReadings(db,data.health,start,now,daily);
  const extra = daily ? await totals(db,start,now,data.shopify) : {};
  // A disappeared or stale source must not silently close a data incident.
  if (!data.shopify) missingLayers.push('Shopify Flow');
  return {
    start, ...data, ...core, ...extra, failedLayers, missingLayers,
    orderCoverage: Number.isFinite(extra.earliest) && extra.earliest < start && extra.latest === Date.parse(data.orderLast?.createdAt),
    watchRows: Array.isArray(data.watchLog?.entries) ? data.watchLog.entries : [],
  };
}

export async function previewPhase4(db, now) {
  const key = previewPrefix + 'daily:' + keyDay(now);
  const raw = await db.prepare('SELECT value FROM state WHERE key = ?1').bind(checkpoint).first();
  const previous = raw && JSON.parse(raw.value);
  if (previous?.checkedAt >= now) return;
  const daily = (now + myOffset) % day >= 22 * 60 * minute && !await getState(db,key);
  const data = await snapshot(db,now,daily);
  const { state, events } = decisions(previous,signals(data,now),now);
  const report = daily ? dailyReport(data,state,now) : null;
  // Compare-and-swap inside one D1 transaction. A delayed invocation cannot
  // replace a newer state or append a second opening for the same incident.
  const save = db.prepare(`INSERT INTO state(key,value) VALUES (?1,?2)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=datetime('now') WHERE state.value=?3`)
    .bind(checkpoint,JSON.stringify(state),raw?.value ?? null);
  const statements = [save];
  const insert = (name, value) => db.prepare(`INSERT OR IGNORE INTO state(key,value)
    SELECT ?1,?2 WHERE (SELECT value FROM state WHERE key=?3)=?4`)
    .bind(name,JSON.stringify(value),checkpoint,JSON.stringify(state));
  if (events.length) statements.push(insert(previewPrefix+'events:'+iso(now),events));
  if (daily) {
    statements.push(insert(key,report));
    for (const section of ['events:','daily:']) statements.push(
      db.prepare('DELETE FROM state WHERE key >= ?1 AND key < ?2').bind(previewPrefix+section,previewPrefix+section+keyDay(now-35*day)));
  }
  const [saved] = await db.batch(statements);
  if (saved.meta.changes) return { state, events, report };
}
