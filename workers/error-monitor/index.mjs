import { deliveryHealth } from '../delivery-health.mjs';
import { HEARTBEAT_LIMITS, ORDER_LIMITS, SHOPIFY_ABANDONED_LIMITS, SITES, siteById, siteKey } from './config.mjs';
import { listHeartbeats, writeHeartbeat } from './db.mjs';
import { corsHeaders, digestBrowserErrors, receiveError } from './errors.mjs';
import { bearerToken, secretMatches } from './security.mjs';
import { runScheduledUptime } from './uptime.mjs';
import { receiveOrderEvent, runOrderHeartbeat } from './orders.mjs';
import { runShopifyMonitor } from './shopify-monitor.mjs';
import { deliver, deliveryOwner } from './notification-delivery.mjs';
import { previewPhase4 } from './phase4-preview.mjs';
import { observeCheckout } from './checkout-review.mjs';
import { receiveCheckoutHours, receiveHumanHours } from './shopify-checkout-hours.mjs';
import { coreHealthRow, receiveCoreResult } from './core-health.mjs';
import { runAbandonedObservation } from './shopify-abandoned.mjs';

function json(value, status = 200, headers = {}) {
  return Response.json(value, { status, headers: { 'cache-control': 'no-store', ...headers } });
}

export function normalizeHeartbeatStatus(status) {
  return ['ok', 'passed', 'transient'].includes(String(status || '').toLowerCase()) ? 'ok' : 'error';
}

export function classifyHealth(sites) {
  const layers = (sites || []).flatMap((site) => site.layers || []);
  return {
    // Freshness answers whether the monitoring machinery is running. A fresh
    // error is evidence that it is running and found a failed check.
    monitoringOperational: layers.length > 0 && layers.every((row) => !row.missing && !row.stale),
    checksPassing: layers.length > 0 && layers.every((row) => !row.missing && !row.stale && row.status === 'ok'),
  };
}

async function health(env) {
  const heartbeats = await listHeartbeats(env.DB);
  const now = Date.now();
  const statuses = heartbeats.map((row) => ({
    layer: row.layer,
    source: row.source,
    status: row.status,
    observedAt: row.observed_at,
    ageSeconds: Math.max(0, Math.floor((now - Date.parse(row.observed_at)) / 1000)),
    stale: !HEARTBEAT_LIMITS[String(row.layer).split(':').at(-1)]
      || now - Date.parse(row.observed_at) > HEARTBEAT_LIMITS[String(row.layer).split(':').at(-1)],
  }));
  const sites = SITES.map((site) => ({
    siteId: site.id,
    label: site.label,
    layers: site.enabledLayers.map((layer) => {
      const row = statuses.find((entry) => entry.layer === siteKey(site.id, layer))
        || statuses.find((entry) => entry.layer === layer);
      return row ? { ...row, layer, storageKey: row.layer, legacyFallback: row.layer === layer } : { layer, missing: true, stale: true };
    }),
  }));
  const core = await coreHealthRow(env, now);
  if (core) sites.find(site => site.siteId === 'apgo-my')?.layers.push(core);
  const ok = sites.every((site) => {
    const layer1 = site.layers.find((row) => row.layer === 'layer1');
    return Boolean(layer1 && !layer1.stale && layer1.status === 'ok');
  });
  const classification = classifyHealth(sites);
  const delivery = env.PHASE5_DELIVERY === 'ready'
    ? await deliveryHealth(env.DB,now).catch(()=>({enabled:true,ok:false,issues:['通知狀態讀取失敗']})) : undefined;
  return json({ ok, delivery, ...classification, service: 'apgo-monitoring', now: new Date(now).toISOString(), sites, heartbeats: statuses }, ok ? 200 : 503);
}

async function heartbeat(request, env) {
  const candidate = bearerToken(request);
  const authenticated = await secretMatches(candidate, env.MONITOR_HEARTBEAT_TOKEN)
    || await secretMatches(candidate, env.MONITOR_HEARTBEAT_TOKEN_NEXT);
  if (!authenticated) return json({ ok: false, error: 'unauthorized' }, 401);
  let body;
  try { body = await request.json(); } catch { return json({ ok: false, error: 'invalid JSON' }, 400); }
  // 'watch' is the synthetic checkout probe. It is not a fifth layer of the
  // site model -- it is Layer 4's fast line -- but it needs its own heartbeat
  // so its schedule is independent of the GA4 run's.
  if (!['layer1', 'layer2', 'layer3', 'layer4', 'watch'].includes(body.layer)) return json({ ok: false, error: 'invalid layer' }, 400);
  const site = siteById(String(body.siteId || ''));
  if (!site || !site.enabledLayers.includes(body.layer)) return json({ ok: false, error: 'invalid siteId or disabled layer' }, 400);
  const normalizedStatus = normalizeHeartbeatStatus(body.status);
  await writeHeartbeat(env.DB, site.id, body.layer, String(body.source || 'github-actions').slice(0, 100), normalizedStatus,
    body.detail && typeof body.detail === 'object' ? body.detail : {});
  return json({ ok: true, siteId: site.id, layer: body.layer }, 202);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/health' && request.method === 'GET') return health(env);
    if (url.pathname === '/heartbeat' && request.method === 'POST') return heartbeat(request, env);
    if (url.pathname === '/shopify/checkout-human') return receiveHumanHours(request, env);
    if (url.pathname === '/shopify/checkout-hours') return receiveCheckoutHours(request, env);
    if (url.pathname === '/core-result') return receiveCoreResult(request, env);
    if (url.pathname === '/orders/event') return receiveOrderEvent(request, env);
    if (url.pathname === '/beacon' || url.pathname === '/') return receiveError(request, env);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders(request.headers.get('origin') || '') });
    return json({ ok: false, error: 'not found' }, 404);
  },

  async scheduled(controller, env, ctx) {
    if (env.CRON_ENABLED !== 'true') {
      console.log(JSON.stringify({ event: 'scheduled_skipped', reason: 'CRON_ENABLED is not true' }));
      return;
    }
    ctx.waitUntil((async () => {
      const owned = await deliveryOwner(env);
      const checks = owned ? { ...env, PHASE5_OWNER: true } : env;
      const result = await runScheduledUptime(checks, controller.scheduledTime);
      if (!result.duplicate) {
        try { await runShopifyMonitor(checks); }
        catch { console.error(JSON.stringify({ event: 'shopify_checkout_check_failed' })); }
        // Observations have independent storage and cannot change a live verdict.
        try { await observeCheckout(env); }
        catch { console.error(JSON.stringify({ event: 'shopify_internal_review_failed' })); }
        try { await digestBrowserErrors(checks); }
        catch { console.error('browser_digest_failed'); }
      }
      // Order heartbeat every 10 minutes for sites that push order events.
      // Its own try/catch: a bad state row must not stop Layer 1 samples or
      // Layer 3 digests.
      const orders = [];
      if (!result.duplicate && new Date(controller.scheduledTime).getUTCMinutes() % ORDER_LIMITS.checkMinutes === 0) {
        for (const site of SITES.filter((candidate) => candidate.orders)) {
          try { orders.push({ siteId: site.id, ...(await runOrderHeartbeat(checks, site)) }); }
          catch (error) { orders.push({ siteId: site.id, ok: false, reason: String(error?.message || error).slice(0, 300) }); }
        }
      }
      // Aggregate-only Shopify evidence every 30 minutes. Missing credentials
      // report not_configured and never interrupt the established monitors.
      const abandoned = [];
      if (!result.duplicate && new Date(controller.scheduledTime).getUTCMinutes() % SHOPIFY_ABANDONED_LIMITS.checkMinutes === 0) {
        for (const site of SITES.filter((candidate) => candidate.shopifyAdmin)) {
          try { abandoned.push({ siteId: site.id, ...(await runAbandonedObservation(env, site, controller.scheduledTime)) }); }
          catch (error) { abandoned.push({ siteId: site.id, ok: false, reason: String(error?.message || error).slice(0, 300) }); }
        }
      }
      if (!result.duplicate && env.PHASE4_PREVIEW === 'observe') {
        try { await previewPhase4(env.DB, Date.now()); }
        catch { console.error(JSON.stringify({ event: 'phase4_preview_failed' })); }
      }
      if (!result.duplicate && owned) {
        try { await deliver(env, Date.now()); }
        catch { console.error(JSON.stringify({ event: 'phase5_delivery_failed' })); }
      }
      console.log(JSON.stringify({ event: 'scheduled_complete', scheduledTime: controller.scheduledTime, ...result, orders, abandoned }));
    })());
  },
};
