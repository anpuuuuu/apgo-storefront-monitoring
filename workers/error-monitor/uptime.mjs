import { HEARTBEAT_CRITICAL_LIMITS, HEARTBEAT_LIMITS, LIMITS, SITES, UPTIME_TARGETS, siteKey } from './config.mjs';
import { homepageIdentity, fetchProbe } from './homepage-auth.mjs';
import { getState, listHeartbeats, logAlert, setState, writeHeartbeat } from './db.mjs';
import { checkCoreHealth } from './core-health.mjs';
import { sendTelegram } from './telegram.mjs';
import { STORE, buildAlert, duration, localTime } from '../alert-format.mjs';

/* What a probe target is, in the owner's words. */
export function targetName(id) {
  const kind = String(id || '').split(':').pop();
  if (kind === 'homepage') return '首页';
  if (kind === 'cart-api') return '购物车';
  return String(id || '网站');
}

/* The parts of the monitoring that run on GitHub, named the way the owner
   would. Layer 1 runs inside this Worker, so it never reports itself stale. */
export const MONITOR_NAMES = {
  layer2: '购物流程测试',
  layer3: '网页错误收集',
  layer4: '业务指标',
  watch: '结账探测',
};
const monitorNames = (layers) => layers.map((layer) => MONITOR_NAMES[layer] || layer).join('、');

export function layer1DownAlert({ label, sample, failures, nowMs = Date.now() }) {
  const what = targetName(sample.id);
  const customer = what === '购物车' ? '顾客现在很可能加不了购物车' : '顾客现在很可能打不开网站';
  return buildAlert({
    level: 'act',
    title: `${what}打不开`,
    site: label,
    store: STORE.broken,
    lines: [
      `${what}连续 ${failures} 次检查都失败（约 ${failures * 5} 分钟），${customer}。`,
      '请用手机打开网站试一下；如果确实打不开，先看 Shopify 后台有没有异常通知。',
    ],
    atMs: nowMs,
    details: [`${sample.id}: ${sample.error || `HTTP ${sample.status}`}`, sample.url],
  });
}

export function layer1RecoveryAlert({ label, sample, nowMs = Date.now() }) {
  const what = targetName(sample.id);
  return buildAlert({
    level: 'ok',
    title: `${what}恢复了`,
    site: label,
    store: STORE.fine,
    lines: [`${what}又能正常打开了（${(Number(sample.latencyMs) / 1000).toFixed(1)} 秒）。`],
    atMs: nowMs,
    details: [`${sample.id}: HTTP ${sample.status} · ${sample.latencyMs} ms`, sample.url],
  });
}

export function layer1SlowAlert({ label, sample, slowSamples, nowMs = Date.now() }) {
  const what = targetName(sample.id);
  return buildAlert({
    level: 'watch',
    title: `${what}变慢了`,
    site: label,
    store: '店铺能用，但很慢',
    lines: [`${what}连续 ${slowSamples} 次要超过 5 秒才打开（最近一次 ${(Number(sample.latencyMs) / 1000).toFixed(1)} 秒），有些顾客可能等不及就走了。`],
    atMs: nowMs,
    details: [`${sample.id}: ${sample.latencyMs} ms`, sample.url],
  });
}

/* One outage of the GitHub-run monitoring is one notification, not one per
   layer per threshold.

   2026-10-06: GitHub Actions could not assign runners from 03:11 to 06:49
   MYT. The old per-layer logic sent seven messages for that one event —
   delayed, stale and resumed for each of two layers, plus a workflow-failure
   note — two of them ringing in the small hours. The owner could do nothing
   about any of it, and Layer 1 kept watching the storefront throughout.

   Now the incident opens once, when the first layer passes its critical
   limit, as a silent ⚪. Further layers going stale only widen the incident.
   If it is still open after escalateMs it becomes a silent 🟡: an outage that
   long is usually something to fix, such as expired credentials, rather than
   GitHub having a bad morning. It closes, once, when every affected layer has
   reported again. */
export function nextBlindState(previous, { critical = [], stale = [] } = {}, nowMs, { escalateMs = 6 * 60 * 60_000 } = {}) {
  const prior = { open: false, sinceMs: 0, affected: [], escalated: false, ...(previous || {}) };
  if (!prior.open) {
    if (!critical.length) return { state: { ...prior, open: false }, event: null };
    return { state: { open: true, sinceMs: nowMs, affected: [...critical], escalated: false }, event: 'open' };
  }
  const affected = [...new Set([...prior.affected, ...critical])];
  const stillOut = affected.filter((layer) => stale.includes(layer));
  if (!stillOut.length) {
    return { state: { open: false, sinceMs: 0, affected: [], escalated: false }, event: 'close', closed: { ...prior, affected } };
  }
  if (!prior.escalated && nowMs - prior.sinceMs >= escalateMs) {
    return { state: { ...prior, affected, escalated: true }, event: 'escalate' };
  }
  return { state: { ...prior, affected }, event: null };
}

export function blindAlert(event, { label, state, nowMs = Date.now(), details = [] }) {
  const names = monitorNames(state.affected);
  const since = localTime(state.sinceMs);
  if (event === 'open') {
    return buildAlert({
      level: 'ignore',
      title: '部分监控暂时停了',
      site: label,
      store: '店铺仍有第 1 层看着',
      lines: [
        `${names}没有按时回报。请核对排程和最近一次执行结果。`,
        '第 1 层仍在检查首页和购物车。结账是否正常还需单独确认。',
      ],
      atMs: nowMs,
      details,
    });
  }
  if (event === 'escalate') {
    return buildAlert({
      level: 'watch',
      title: `部分监控已经停了 ${duration(nowMs - state.sinceMs)}`,
      site: label,
      store: '店铺仍有第 1 层看着',
      lines: [
        `${names}从 ${since} 起一直没有回报。停这么久通常不是 GitHub 抖一下，而是需要有人去修，例如登录凭证过期。`,
      ],
      atMs: nowMs,
      details,
    });
  }
  return buildAlert({
    level: 'ok',
    title: '监控恢复了',
    site: label,
    store: '监控已重新回报',
    lines: [
      `${names}恢复回报，停了 ${duration(nowMs - state.sinceMs)}（${since} 起）。`,
      '这段时间未测到的购物步骤仍需核对。',
    ],
    atMs: nowMs,
    details,
  });
}

export async function probe(target, env = {}) {
  const started = Date.now();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort('timeout'), LIMITS.requestTimeoutMs);
  const identity = homepageIdentity(target, env, started);
  const meta = identity.crawler ? { crawler: identity.crawler } : {};
  let response = null;
  try {
    response = await fetchProbe(target, {
      accept: target.id.endsWith(':cart-api') ? 'application/json' : 'text/html',
      'user-agent': 'APGO-HealthCheck/2.0 Cloudflare-Cron',
    }, controller.signal, identity);
    const latencyMs = Date.now() - started;
    await target.validate(response);
    return { ...meta, id: target.id, url: target.url, ok: true, status: response.status, latencyMs, error: '' };
  } catch (error) {
    const baseError = error?.name === 'AbortError' ? 'timeout after 10s'
      : identity.headers && !response ? 'homepage request failed' : String(error?.message || error);
    return {
      ...meta,
      id: target.id,
      url: target.url,
      ok: false,
      // Keep the real status so a 429 can be told apart from a timeout or 5xx.
      status: response?.status || 0,
      latencyMs: Date.now() - started,
      error: response?.status === 429 ? `${baseError}${formatThrottleEvidence(response.headers)}` : baseError,
    };
  } finally {
    clearTimeout(timeout);
  }
}

export function formatThrottleEvidence(headers) {
  if (!headers || typeof headers.get !== 'function') return '';
  const evidence = [
    ['server', headers.get('server')],
    ['retry-after', headers.get('retry-after')],
    ['cf-ray', headers.get('cf-ray')],
    ['shopify-stage', headers.get('x-shopify-stage')],
  ].filter(([, value]) => value).map(([name, value]) => `${name}=${String(value).slice(0, 100)}`);
  return evidence.length ? ` · ${evidence.join(' · ')}` : '';
}

export function isThrottledSample(sample) {
  return !sample.ok && Number(sample.status) === 429;
}

export function shouldSkipUptimeProbe(state, now = Date.now()) {
  return Number(state?.nextProbeAtMs || 0) > now;
}

function throttleBackoffMs(consecutive, limits) {
  const base = Number(limits.throttleBackoffBaseMs || 15 * 60_000);
  const cap = Number(limits.throttleBackoffMaxMs || 60 * 60_000);
  return Math.min(cap, base * (2 ** Math.max(0, Number(consecutive || 1) - 1)));
}

/* Pure state machine for one probe result. Returns the next state and the
   events the caller should announce ('recovery', 'down', 'throttled',
   'slow'). A 429 is Shopify rate-limiting the probe, not the storefront
   failing: it never adds to `failures`. Each 429 backs the target off for
   15/30/60 minutes, and only a run of throttleThreshold observed 429s enters
   the six-hour digest. Observed 2026-09-09: 429 for exactly two probes
   every 20 minutes for three hours while /cart.js stayed 200 and recovery
   latency was ~130 ms — 18 Telegram messages for a limiter cycle. */
export function evaluateUptimeSample(previous, sample, now, limits = LIMITS) {
  const state = {
    failures: 0,
    throttled: 0,
    slowSamples: 0,
    incidentOpen: false,
    slowIncidentOpen: false,
    lastAlertMs: 0,
    lastSlowAlertMs: 0,
    throttleEpisodeOpen: false,
    throttleSamplesSinceDigest: 0,
    throttleEpisodesSinceDigest: 0,
    lastThrottleDigestMs: 0,
    nextProbeAtMs: 0,
    ...(previous || {}),
  };
  const events = [];
  const canAlert = !state.incidentOpen || now - Number(state.lastAlertMs || 0) >= limits.uptimeRealertMs;

  if (sample.ok) {
    // Before throttle backoff existed, a 429 could open a storefront incident.
    // Close that legacy state silently so the first successful probe after
    // deployment does not announce a misleading storefront recovery.
    const legacyThrottleIncident = state.incidentOpen && !state.confirmedDown && isThrottledSample(state.lastSample || {});
    if (state.incidentOpen && !legacyThrottleIncident) events.push('recovery');
    state.failures = 0;
    state.throttled = 0;
    state.throttleEpisodeOpen = false;
    state.nextProbeAtMs = 0;
    state.incidentOpen = false;
    state.confirmedDown = false;
  } else if (isThrottledSample(sample)) {
    if (!state.throttleEpisodeOpen) state.throttleEpisodesSinceDigest += 1;
    state.throttleEpisodeOpen = true;
    state.throttleSamplesSinceDigest += 1;
    state.throttled += 1;
    state.failures = 0;
    state.nextProbeAtMs = now + throttleBackoffMs(state.throttled, limits);
    const digestDue = !state.lastThrottleDigestMs
      || now - Number(state.lastThrottleDigestMs) >= Number(limits.throttleDigestMs || 6 * 60 * 60_000);
    if (state.throttled >= limits.throttleThreshold && digestDue) {
      events.push('throttled');
      state.lastThrottleDigestMs = now;
    }
  } else {
    state.failures += 1;
    state.throttled = 0;
    state.throttleEpisodeOpen = false;
    state.nextProbeAtMs = 0;
    if (state.failures >= limits.failureThreshold && canAlert) {
      events.push('down');
      state.incidentOpen = true;
      state.confirmedDown = true;
      state.lastAlertMs = now;
    }
  }

  if (sample.ok && sample.latencyMs > limits.slowMs) state.slowSamples += 1;
  else state.slowSamples = 0;

  if (state.slowSamples >= limits.slowThreshold && (
    !state.slowIncidentOpen || now - Number(state.lastSlowAlertMs || 0) >= limits.uptimeRealertMs
  )) {
    events.push('slow');
    state.slowIncidentOpen = true;
    state.lastSlowAlertMs = now;
  } else if (sample.latencyMs <= limits.slowMs) {
    state.slowIncidentOpen = false;
  }

  state.lastSample = sample;
  return { state, events };
}

// Keep per-target samples, but page once for a site-wide incident. A
// throttled/skipped member is still outstanding until actually measured.
async function updateSiteState(env, site, siteSamples, now) {
  const label = site.label;
  const layer = siteKey(site.id, 'layer1');
  const checks = await Promise.all(siteSamples.map(async sample => {
    const key = 'uptime:' + sample.id;
    const previous = await getState(env.DB, key);
    const step = sample.skipped ? { state: previous || {}, events: [] } : evaluateUptimeSample(previous, sample, now);
    if (!sample.skipped) step.state.observedAt = new Date(now).toISOString();
    return { key, sample, ...step };
  }));
  const down = checks.filter(c => c.events.includes('down'));
  const recovered = checks.filter(c => c.events.includes('recovery'));
  const affected = checks.filter(c => c.state.incidentOpen);
  const owner = siteKey(site.id, 'layer1:affected');
  const saved = await getState(env.DB, owner);
  // Retiring a probe must neither announce recovery nor block a cart incident.
  const ids = (saved?.ids || []).filter(id => checks.some(c => c.sample.id === id));
  const earlier = { ids, notified: ids.length > 0 && saved?.notified };
  const retired = ids.length !== (saved?.ids?.length || 0);
  if (down.length || recovered.length || ids.length || retired) {
    const names = [...new Set([...(earlier?.ids || []), ...affected.map(c => c.sample.id), ...recovered.map(c => c.sample.id)])];
    // Even the member that recovered first may now be throttled again.
    // Keep the group pending until all of its current samples are usable.
    const complete = names.length > 0 && !affected.length && names.every(id => checks.some(c =>
      c.sample.id === id && !c.sample.skipped && c.sample.ok));
    const delegated = env.PHASE5_OWNER && site.id === 'apgo-my';
    if (!delegated && ((down.length && !earlier?.notified) || (complete && earlier?.notified))) {
      const entries = complete ? checks.filter(c => names.includes(c.sample.id)) : down;
      const primary = entries[0];
      let alert;
      if (entries.length > 1) {
        const items = entries.map(c => targetName(c.sample.id)).join('和');
        alert = buildAlert({ level: complete ? 'ok' : 'act', site: label,
          title: items + (complete ? '恢复了' : '打不开'), atMs: now,
          store: complete ? '网站检查恢复' : STORE.broken,
          lines: [complete ? '受影响的项目都已重新测到成功结果。' : '请用手机打开首页和购物车，并检查 Shopify 后台。'],
          details: entries.map(c => c.sample.id + ' ' + (c.sample.skipped ? 'backoff' : 'HTTP ' + c.sample.status)),
        });
      } else {
        const props = { label, sample: primary.sample, failures: primary.state.failures, nowMs: now };
        alert = complete ? layer1RecoveryAlert(props) : layer1DownAlert(props);
      }
      await sendTelegram(env, alert.text, { silent: alert.silent });
    }
    if (retired || down.length || recovered.length || complete) await setState(env.DB, owner, {
      ids: complete ? [] : names, notified: !delegated && !complete && Boolean(down.length || earlier?.notified),
    });
  }
  for (const check of checks) {
    if (!check.sample.skipped) await saveTargetState(env, site, siteSamples, layer, label, now, check);
  }
}

async function saveTargetState(env, site, siteSamples, layer, label, now, { key, sample, state, events }) {
  for (const event of events) {
    if (event === 'recovery') {
      await logAlert(env.DB, layer, 'recovery', sample);
    } else if (event === 'down') {
      await logAlert(env.DB, layer, 'down', { ...sample, failures: state.failures });
    } else if (event === 'throttled') {
      const cart = siteSamples.find((entry) => entry.id === `${site.id}:cart-api`);
      // A probe-only 429 is operational context, not a customer incident.
      // Keep the evidence in D1 for the 22:00 report instead of sending a
      // standalone Telegram message every six hours.
      await logAlert(env.DB, layer, 'throttled', {
        ...sample,
        throttled: state.throttled,
        samples: state.throttleSamplesSinceDigest,
        episodes: state.throttleEpisodesSinceDigest,
        nextProbeAt: new Date(state.nextProbeAtMs).toISOString(),
        cart: cart || null,
      });
      state.throttleSamplesSinceDigest = 0;
      state.throttleEpisodesSinceDigest = 0;
      // The next observed 429 starts the next digest's episode count even if
      // Shopify never returned a successful sample between the two digests.
      state.throttleEpisodeOpen = false;
    } else if (event === 'slow') {
      const alert = layer1SlowAlert({ label, sample, slowSamples: state.slowSamples, nowMs: now });
      await sendTelegram(env, alert.text, { silent: alert.silent });
      await logAlert(env.DB, layer, 'slow', { ...sample, slowSamples: state.slowSamples });
    }
  }

  await setState(env.DB, key, state);
}

export function heartbeatSeverity(age, maxAge, criticalAge = maxAge * 2) {
  if (!(age > maxAge)) return null;
  return age > criticalAge ? 'critical' : 'warning';
}

export function shouldAlertHeartbeat(severity, state, now, realertMs) {
  return Boolean(severity) && (
    !state.open
    || state.severity !== severity
    || now - Number(state.lastAlertMs || 0) >= realertMs
  );
}

async function checkStaleHeartbeats(env) {
  const rows = await listHeartbeats(env.DB);
  const byLayer = new Map(rows.map((row) => [row.layer, row]));
  const now = Date.now();
  for (const site of SITES) {
    const critical = [];
    const stale = [];
    const details = [];
    const legacy = { critical: [], stale: [], details: [] };
    for (const [layer, maxAge] of Object.entries(HEARTBEAT_LIMITS)) {
      if (layer === 'layer1' || !site.enabledLayers.includes(layer)) continue;
      const row = byLayer.get(siteKey(site.id, layer)) || byLayer.get(layer);
      const age = row ? now - Date.parse(row.observed_at) : Number.POSITIVE_INFINITY;
      const stateKey = siteKey(site.id, `heartbeat-alert:${layer}`);
      const state = (await getState(env.DB, stateKey)) || {
        open: false,
        severity: null,
        lastAlertMs: 0,
        missingSinceMs: null,
      };

      // A newly deployed monitor must first be given one complete heartbeat
      // window to report in. Otherwise the first Layer 1 cron run would alert
      // that Layers 2-4 are stale before their first scheduled execution.
      if (!row) {
        if (!state.missingSinceMs) {
          state.missingSinceMs = now;
          await setState(env.DB, stateKey, state);
          continue;
        }
      } else {
        state.missingSinceMs = null;
      }

      const effectiveAge = row ? age : now - state.missingSinceMs;
      const criticalAge = HEARTBEAT_CRITICAL_LIMITS[layer] || maxAge * 2;
      const severity = heartbeatSeverity(effectiveAge, maxAge, criticalAge);
      // Keep the production clock independent of the new early warning.
      // The old GA4 limits were 90/180 minutes and shipping was 45/90.
      const priorLimit = layer === 'layer4' ? 90 * 60_000 : maxAge;
      const priorCritical = ['layer4','watch'].includes(layer) ? 2 * priorLimit : criticalAge;
      const priorSeverity = heartbeatSeverity(effectiveAge, priorLimit, priorCritical);
      if (priorSeverity) {
        legacy.stale.push(layer);
        if (priorSeverity === 'critical') legacy.critical.push(layer);
        legacy.details.push(layer + ': last ' + (row?.observed_at || 'never') + ' · ' + priorSeverity);
      }
      if (severity) {
        stale.push(layer);
        details.push(`${layer}: last ${row?.observed_at || 'never'} · ${severity} (limit ${Math.round((severity === 'critical' ? criticalAge : maxAge) / 60_000)} min)`);
      }
      if (severity === 'critical') critical.push(layer);

      // Per-layer records stay in D1 exactly as before — they are what an
      // investigation reads. Only the Telegram side moved to the incident.
      if (shouldAlertHeartbeat(severity, state, now, LIMITS.heartbeatRealertMs)) {
        await logAlert(env.DB, siteKey(site.id, 'self-health'), severity === 'critical' ? 'stale' : 'delayed', {
          siteId: site.id,
          layer,
          severity,
          last: row?.observed_at || null,
          maxAge,
          criticalAge,
          age: effectiveAge,
        });
        await setState(env.DB, stateKey, { ...state, open: true, severity, lastAlertMs: now });
      } else if (!severity && state.open) {
        await logAlert(env.DB, siteKey(site.id, 'self-health'), 'recovery', { siteId: site.id, layer, observedAt: row.observed_at });
        await setState(env.DB, stateKey, { ...state, open: false, severity: null, lastAlertMs: state.lastAlertMs });
      } else {
        await setState(env.DB, stateKey, state);
      }
    }

    // Do not use preview openings to send a real notification or recovery.
    const early = { critical, stale, details };
    const previewKey = siteKey(site.id, 'heartbeat-blind-preview');
    const preview = nextBlindState(await getState(env.DB, previewKey), early, now);
    if (preview.event) await logAlert(env.DB, siteKey(site.id, 'self-health'), 'preview_blind_' + preview.event,
      { siteId: site.id, affected: (preview.closed || preview.state).affected });
    await setState(env.DB, previewKey, preview.state);
    const live = env.PHASE3_NOTIFICATIONS === 'armed' ? early : legacy;
    const blindKey = siteKey(site.id, 'heartbeat-blind');
    const { state: blind, event, closed } = nextBlindState(await getState(env.DB, blindKey), live, now);
    if (event && !(env.PHASE5_OWNER && site.id === 'apgo-my')) {
      const subject = event === 'close' ? closed : blind;
      const alert = blindAlert(event, { label: site.label, state: subject, nowMs: now, details: live.details });
      await sendTelegram(env, alert.text, { silent: alert.silent });
      await logAlert(env.DB, siteKey(site.id, 'self-health'), `blind_${event}`, { siteId: site.id, affected: subject.affected });
    }
    await setState(env.DB, blindKey, blind);
  }
}


export async function runScheduledUptime(env, scheduledTime) {
  const dedupe = await env.DB.prepare(
    'INSERT OR IGNORE INTO cron_executions (scheduled_time) VALUES (?1)'
  ).bind(scheduledTime).run();
  if (!dedupe.meta?.changes) return { duplicate: true, samples: [] };

  const now = Date.now();
  try { await checkCoreHealth(env, scheduledTime); }
  catch { console.error(JSON.stringify({ event: 'core_health_check_failed', scheduledTime })); }
  const samples = await Promise.all(UPTIME_TARGETS.map(async (target) => {
    const state = await getState(env.DB, `uptime:${target.id}`);
    if (shouldSkipUptimeProbe(state, now)) {
      return {
        id: target.id,
        url: target.url,
        ok: null,
        status: 0,
        latencyMs: 0,
        error: 'throttle backoff',
        skipped: true,
        nextProbeAt: new Date(Number(state.nextProbeAtMs)).toISOString(),
      };
    }
    return probe(target, env);
  }));
  for (const sample of samples) {
    if (sample.skipped) continue;
    await env.DB.prepare(
      `INSERT INTO uptime_samples
       (scheduled_time, target, ok, http_status, latency_ms, error)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6)`
    ).bind(scheduledTime, sample.id, sample.ok ? 1 : 0, sample.status, sample.latencyMs, sample.error).run();
  }

  for (const site of SITES) {
    const siteSamples = samples.filter((sample) => sample.id.startsWith(`${site.id}:`));
    if (siteSamples.length) {
      await updateSiteState(env, site, siteSamples, now);
      await writeHeartbeat(env.DB, site.id, 'layer1', 'cloudflare-cron', 'ok', { scheduledTime, samples: siteSamples });
    }
  }
  await checkStaleHeartbeats(env);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM uptime_samples WHERE created_at < datetime('now', '-30 days')"),
    env.DB.prepare("DELETE FROM cron_executions WHERE created_at < datetime('now', '-7 days')"),
    env.DB.prepare("DELETE FROM js_errors WHERE created_at < datetime('now', '-30 days')"),
    env.DB.prepare("DELETE FROM alert_log WHERE created_at < datetime('now', '-90 days')"),
  ]);
  return { duplicate: false, samples };
}
