#!/usr/bin/env node
/* Synthetic checkout watch — the fast line under Layer 4's slow backstop.

   Layer 4 reads a settled GA4 window and confirms over two adjacent slots, so
   it answers in about two and a half hours. That is the right trade for a
   statistical rule. This is the other half of it: every 20 minutes, act like
   a shopper on a real product — add it to a real cart, ask for shipping rates
   to a real Malaysian postcode — and check the answer is one somebody could
   actually check out with.

   Public cart endpoints only. It never opens the checkout page, never touches
   payment, never creates an order, and it discards the isolated cart on throttling.
   The requests carry a probe user agent and run no JavaScript, so they do not
   appear in GA4 and cannot contaminate the numbers the Layer 4 rules read.

   Usage: node scripts/storefront-watch.mjs   (from storefront-watch.yml) */
import fs from 'node:fs';
import throttles from './probe-throttles.cjs';
import { discoverAdTargets } from './discover-ad-targets.mjs';
import { createStorefrontClient, probeProduct, snapshotHandles } from './checkout-probe-lib.mjs';
import {
  assessWatch,
  appendWatchLog,
  OK,
  judgeProbe,
  watchBatch,
  watchExclusions,
  watchAlert,
  watchRecoveryAlert,
} from './storefront-watch-lib.mjs';
import { config, delegatedNotifications, getState, heartbeat, logAlert, requireEnv, setState, site, telegram } from './monitor-lib.mjs';

const dryRun = process.env.WATCH_DRY_RUN === 'true';
requireEnv({ needsD1: !dryRun, needsGa4: false, needsHeartbeat: !dryRun });

const settings = config.storefront_watch || {};
const address = config.investigator?.address || {};
const STATE_KEY = 'probe:watch';
const HANDLES_KEY = 'probe:watch:handles';
const EXCLUDED_KEY = 'probe:watch:excluded';
const LOG_KEY = 'probe:watch:log';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

if (settings.mode === 'off' || !address.zip) {
  console.log(JSON.stringify({ event: 'storefront_watch_skipped', reason: settings.mode === 'off' ? 'mode off' : 'no probe address' }));
  process.exit(0);
}

/* The handle list is the advertised products first, then the Layer 2 fixtures.
   The order matters: the canary is whatever comes first, and the product
   currently taking ad spend is the one worth watching every 20 minutes.

   Discovery reads GA4, so it is cached rather than run every time. Ad targets
   change on the scale of days, not minutes, and 72 GA4 queries a day to learn
   the same answer would be waste. A cache older than refresh_hours is
   refreshed; if that refresh fails the previous list is used anyway, because a
   watch that stops watching over an unrelated API's bad minute is worse than
   a slightly stale list. Fixtures alone are the last resort — on 2026-09-21
   two of the five pointed at products that had been deleted, so a fixture-only
   list is a watch with most of its slots aimed at 404s. */
async function watchHandles() {
  const cached = dryRun ? null : await getState(HANDLES_KEY);
  const refreshMs = (Number(settings.handles_refresh_hours) || 6) * 3_600_000;
  const cachedAge = cached?.refreshedAt ? Date.now() - Date.parse(cached.refreshedAt) : Number.POSITIVE_INFINITY;
  /* Only a list that discovery actually produced counts as a cache. An entry
     with no adTargets count came from the version that cached the
     fixtures-only fallback, and trusting it would keep the watch on that
     fallback for refresh_hours while looking perfectly healthy in the log. */
  const cachedHandles = Array.isArray(cached?.handles) && Number(cached?.adTargets) > 0 ? cached.handles : [];
  if (cachedHandles.length && cachedAge < refreshMs) {
    return { handles: cachedHandles, source: 'cache', ageMinutes: Math.round(cachedAge / 60_000) };
  }

  let discovered = [];
  try {
    const sitesConfig = JSON.parse(fs.readFileSync(new URL('../config/sites.json', import.meta.url), 'utf8'));
    discovered = await discoverAdTargets(sitesConfig);
  } catch (error) {
    console.log(JSON.stringify({ event: 'watch_ad_targets_unavailable', reason: String(error?.message || error).slice(0, 200) }));
  }

  const fresh = snapshotHandles(site, discovered);
  // Only a list that actually learned something new is worth caching. Caching
  // a fixtures-only fallback would pin the watch to the fallback for hours.
  if (discovered.length && fresh.length) {
    if (!dryRun) await setState(HANDLES_KEY, { handles: fresh, refreshedAt: new Date().toISOString(), adTargets: discovered.length });
    return { handles: fresh, source: 'discovery', adTargets: discovered.length };
  }
  if (cachedHandles.length) return { handles: cachedHandles, source: 'stale-cache', ageMinutes: Math.round(cachedAge / 60_000) };
  return { handles: fresh, source: 'fixtures-only' };
}

/* One request per product instead of paging the whole catalogue: at a 20
   minute cadence the catalogue fetch would be four requests every run for
   information about two products. */
async function fetchProduct(client, handle) {
  const response = await client.request(`/products/${encodeURIComponent(handle)}.js`);
  if (response.status === 404) return { missing: true };
  if (!response.ok || !response.json?.variants) return null;
  const product = response.json;
  return {
    handle,
    title: String(product.title || handle),
    variants: (product.variants || []).map((variant) => ({
      id: variant.id,
      title: String(variant.title || ''),
      available: Boolean(variant.available),
    })),
  };
}

const previous = dryRun ? null : await getState(STATE_KEY);
const runIndex = Number(previous?.runIndex) || 0;
const { handles: allHandles, ...handleSource } = await watchHandles();
const excluded = watchExclusions(dryRun ? null : await getState(EXCLUDED_KEY), [], Date.now());
const samples = [];
// A new anonymous cart does not buy another request budget. Share the
// first throttle across both products and any 404 replacements.
let retryAt = Number(previous?.retryAt) > Date.now() ? previous.retryAt : 0;
const cooling = Boolean(retryAt);
function onThrottle(seconds) {
  // Never resume within this run. Allow the normal 20 min tick unless
  // Shopify explicitly asks for more time.
  retryAt = Date.now() + Math.max(15 * 60, seconds || 0) * 1000;
}
const { handles, results, gone, replaced } = await watchBatch(allHandles, {
  canaries: Number(settings.canaries) || 1,
  rotating: Number(settings.rotating) || 1,
  runIndex, recheck: previous?.recheck,
}, excluded, async (handle, extra, index) => {
  const unavailable = reason => ({ handle, title: handle, probe: null,
    judgement: { status: 'unmeasured', reasons: [reason] } });
  if (retryAt) return unavailable('Shopify 429 退避中，未發出請求');
  if (index) await sleep(Number(settings.pause_ms) || 4_000);
  // A fresh client per product means a fresh cart cookie, so the cart starts
  // empty and one product's failure cannot contaminate the next.
  const meter = throttles.tracker(site.baseUrl);
  samples.push(meter);
  const client = createStorefrontClient({
    baseUrl: site.baseUrl, onResponse: meter.record, rateLimitRetries: 0, onThrottle,
  });
  const product = await fetchProduct(client, handle).catch(() => {
    // Preserve counters even if reading the product fails.
    console.log(JSON.stringify({ event: 'watch_http_interrupted', http429: throttles.combine(samples.map(s => s.summary())) }));
    return null;
  });
  if (retryAt) return unavailable('Shopify 429，暫停本輪探測');
  if (product?.missing) return { ...unavailable('商品 404，暫停探測七天'), missing: true };
  if (!product) return unavailable('無法讀取商品，保留原探測目標');
  if (extra && !product.variants.some(v => v.available))
    return { ...unavailable('替補商品暫無庫存'), unavailable: true };
  const probe = await probeProduct(client, product, address);
  return { handle, title: product.title, probe, judgement: judgeProbe(probe) };
});

const nowMs = Date.now();
const { verdict, shouldAlert, recovered, next, confirmed, coverageChanged } =
  assessWatch(previous, results, nowMs, settings, gone);
const mode = !dryRun && await delegatedNotifications() ? 'observe' : settings.mode || 'observe';
next.retryAt = retryAt;
if (cooling) next.runIndex = runIndex;
next.measured = verdict.measured;
next.excluded404 = gone.length;
next.replaced = replaced;
next.broken = verdict.broken;
next.coverageChanged = Boolean(coverageChanged);
const failures = results.filter(r => r.judgement.status === 'broken');
next.failure = !failures.length ? null : failures.every(r => r.probe?.cart?.itemCount > 0) ? 'rates'
  : failures.every(r => !r.probe?.cart?.itemCount) ? 'cart' : 'mixed';
const http429 = throttles.combine(samples.map(s => s.summary()));
const summary = {
  http429, retryAt, cooling,
  event: 'storefront_watch',
  mode,
  status: verdict.status,
  measured: verdict.measured,
  broken: verdict.broken,
  handles: handleSource, excluded404: gone.length, replaced,
  results: results.map((entry) => ({
    handle: entry.handle,
    status: entry.judgement.status,
    reasons: entry.judgement.reasons,
    rates: entry.probe?.rates?.map((rate) => `${rate.name}=${rate.price}`) ?? null,
  })),
};

if (dryRun) {
  console.log(JSON.stringify(summary, null, 2));
  process.exit(0);
}

if (gone.length) {
  await setState(EXCLUDED_KEY, watchExclusions(excluded, gone, nowMs));
  const cached = await getState(HANDLES_KEY);
  if (Array.isArray(cached?.handles)) {
    await setState(HANDLES_KEY, { ...cached, handles: cached.handles.filter((handle) => !gone.includes(handle)) });
  }
}

/* A Layer 4 alert names a window that closed up to two hours ago, so it needs
   to know what the probe found back then, not what it finds now. Keep a short
   rolling log for it to read. */
await setState(LOG_KEY, appendWatchLog(await getState(LOG_KEY), {
  at: nowMs,
  http429, retryAt, cooling, excluded404: gone.length, replaced,
  status: verdict.status,
  measured: verdict.measured,
  broken: verdict.broken,
}, { capHours: 48, slotMinutes: 5 }));
console.log(JSON.stringify({ ...summary, consecutive: next.consecutive, confirmed, shouldAlert, recovered }));

if (shouldAlert && !previous?.notified) {
  await logAlert('layer4', mode === 'armed' ? 'business_alert' : 'would_alert', {
    rule: 'synthetic_checkout_broken',
    mode,
    alertCount: next.alertCount,
    brokenSince: next.brokenSince,
    results: summary.results,
  });
  if (mode === 'armed') {
    await telegram(watchAlert({
      results,
      verdict,
      alertCount: next.alertCount,
      brokenSince: next.brokenSince,
      nowMs,
      siteLabel: site.alertLabel || site.name || '',
      runUrl: process.env.RUN_URL || '',
    }));
    next.notified = true;
  }
} else if (coverageChanged) {
  await logAlert('layer4', 'coverage_changed', { rule: 'synthetic_checkout_broken', results: summary.results });
} else if (recovered) {
  await logAlert('layer4', 'recovery', { rule: 'synthetic_checkout_broken', results: summary.results });
  if (mode === 'armed' && previous?.notified) {
    await telegram(watchRecoveryAlert({ results, brokenSince: previous?.brokenSince, nowMs, siteLabel: site.alertLabel || site.name || '', runUrl: process.env.RUN_URL || '' }));
  }
}

// Never persist a successful notification before Telegram has accepted it.
await setState(STATE_KEY, next);

/* The heartbeat carries the verdict so /health and the Dispatcher can see the
   watch is both running and passing, not merely running. */
await heartbeat('watch', {
  status: verdict.status === OK ? 'ok' : 'error',
  mode,
  verdict: verdict.status,
  measured: verdict.measured,
  broken: verdict.broken,
  consecutive: next.consecutive,
  handles, excluded404: gone.length, replaced,
});
