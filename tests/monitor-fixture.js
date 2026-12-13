const { test: base, expect } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const throttles = require('../scripts/probe-throttles.cjs');

const config = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'sites.json'), 'utf8'));
const requestedSite = process.env.MONITOR_SITE || '';
const sites = config.sites.filter((site) => site.enabled
  && site.type === 'shopify'
  && (!requestedSite || site.id === requestedSite));
const monitorSuite = process.env.MONITOR_SUITE || 'light';
const resourceFailuresByPage = new WeakMap();

if (requestedSite && sites.length === 0) {
  throw new Error(`TEST_CONFIG_STALE: enabled Shopify site ${requestedSite} was not found`);
}

class TestConfigStaleError extends Error {
  constructor(message) {
    super(`TEST_CONFIG_STALE: ${message}`);
    this.name = 'TestConfigStaleError';
  }
}

async function assertNoAccessChallenge(page, stage = 'storefront rendering') {
  const title = await page.title().catch(() => '');
  const body = await page.locator('body').innerText({ timeout: 2_000 }).catch(() => '');
  const challengeSelector = await page.locator(
    '#challenge-running, #challenge-stage, form#challenge-form, input[name="cf-turnstile-response"]'
  ).first().isVisible().catch(() => false);
  const challengeText = `${title}\n${body.slice(0, 8_000)}`;
  if (challengeSelector || /connection needs to be verified|verify(?:ing)? you are human|just a moment|enable javascript and cookies to continue|security verification/i.test(challengeText)) {
    throw new Error(`MONITOR_ACCESS_CHALLENGE: Cloudflare challenged the synthetic browser during ${stage}`);
  }
}

const test = base.extend({
  monitorPage: async ({ page, context }, use, testInfo) => {
    const consoleLog = [];
    const networkLog = [];
    const source = monitorSuite === 'core' && sites.find(site => site.id === 'apgo-my');
    const limits = source && throttles.tracker(source.baseUrl, source.expected.checkoutHostPattern);
    const resourceFailures = new Map();
    resourceFailuresByPage.set(page, resourceFailures);
    // Runs before every storefront document. The window marker is used by the
    // current snippet; the in-page UA suffix keeps older cached documents inert
    // without changing the browser-shaped HTTP User-Agent Shopify receives.
    await page.addInitScript(() => {
      window.__apgoHealthCheck = true;
      const browserUserAgent = navigator.userAgent;
      try {
        Object.defineProperty(navigator, 'userAgent', {
          configurable: true,
          get: () => `${browserUserAgent} APGO-HealthCheck/2.0`,
        });
      } catch (_) {}
    });
    page.on('console', (message) => consoleLog.push(`${message.type()}: ${message.text()}`));
    page.on('pageerror', (error) => consoleLog.push(`pageerror: ${error.message}`));
    page.on('requestfailed', (request) => {
      const failure = request.failure()?.errorText || 'network failure';
      networkLog.push(`FAILED ${request.method()} ${request.url()} ${failure}`);
      if (request.resourceType() === 'image' && failure !== 'net::ERR_BLOCKED_BY_CLIENT') {
        resourceFailures.set(request.url(), failure);
      }
    });
    page.on('response', (response) => {
      if (limits) limits.record(response.url(), response.status(), response.request().method(), response.request().resourceType());
      if (response.status() >= 400) networkLog.push(`${response.status()} ${response.request().method()} ${response.url()}`);
      if (response.status() >= 400 && response.request().resourceType() === 'image') {
        resourceFailures.set(response.url(), `HTTP ${response.status()}`);
      }
    });
    await context.route('**/*', (route) => {
      const url = route.request().url();
      if (config.monitoring.blockedAnalyticsHosts.some((host) => url.includes(host))) return route.abort('blockedbyclient');
      // Light checks validate the theme's own product/cart controls. Loading
      // AIOD here adds several background cart polls which can rate-limit the
      // synthetic session before its single UI add. Full commerce checks keep
      // AIOD enabled because those checks explicitly verify its discounts and
      // free gifts.
      if (monitorSuite === 'light' && /\/extensions\/.*aiod-automatic-discounts-/i.test(url)) {
        return route.abort('blockedbyclient');
      }
      return route.continue();
    });
    try {
      await use(page);
    } finally {
      // Include cart cleanup but not the diagnostic fetch on a failing test.
      if (limits) testInfo.annotations.push({ type: throttles.tag, description: JSON.stringify(limits.summary()) });
    }
    if (testInfo.status !== testInfo.expectedStatus) {
      await testInfo.attach('console.log', { body: Buffer.from(consoleLog.join('\n')), contentType: 'text/plain' });
      await testInfo.attach('network.log', { body: Buffer.from(networkLog.join('\n')), contentType: 'text/plain' });
      try {
        const cart = await cartRequest(page, '/cart.js', { cache: 'no-store' });
        await testInfo.attach('final-cart.json', { body: Buffer.from(JSON.stringify(cart, null, 2)), contentType: 'application/json' });
      } catch (error) {
        await testInfo.attach('final-cart-error.txt', { body: Buffer.from(error.message), contentType: 'text/plain' });
      }
    }
  },
});

function resourceFailuresFor(page) {
  return new Map(resourceFailuresByPage.get(page) || []);
}

async function clearCart(page) {
  await cartRequest(page, '/cart/clear.js', { method: 'POST', headers: { accept: 'application/json' } });
  await page.waitForTimeout(1_500);
}

async function cartJson(page) {
  return cartRequest(page, '/cart.js', { cache: 'no-store' });
}

function emptyCart(cart) {
  return cart?.item_count === 0 && Array.isArray(cart.items) && cart.items.length === 0;
}

function cartSignature(cart) {
  // Discount/gift apps can re-key a Shopify cart line while recalculating it.
  // That internal key is not customer-visible and must not keep an otherwise
  // identical cart "unstable" forever.
  return JSON.stringify((cart.items || []).map((item) => ({
    variantId: item.variant_id,
    productId: item.product_id,
    quantity: item.quantity,
    finalLinePrice: item.final_line_price,
    properties: item.properties || {},
  })).sort((a, b) => (
    Number(a.variantId) - Number(b.variantId)
    || Number(a.finalLinePrice) - Number(b.finalLinePrice)
    || JSON.stringify(a.properties).localeCompare(JSON.stringify(b.properties))
  )));
}

// One successful cart read can legitimately arrive after the 15s/45s
// customer-like 429 backoff in cartRequest(). Keep enough wall-clock budget
// for a second confirming sample instead of calling an already-correct AIOD
// gift cart unstable merely because the first read was throttled.
async function waitForCartStable(page, { timeoutMs = 75_000, intervalMs = 1_500, stableSamples = 2 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let previous = '';
  let stable = 0;
  let latest;
  while (Date.now() < deadline) {
    latest = await cartJson(page);
    const signature = cartSignature(latest);
    stable = signature === previous ? stable + 1 : 1;
    if (stable >= stableSamples) return latest;
    previous = signature;
    await page.waitForTimeout(intervalMs);
  }
  throw new Error(`Cart did not stabilize within ${timeoutMs} ms: ${cartSignature(latest || { items: [] })}`);
}

async function addItems(page, items) {
  const body = await cartRequest(page, '/cart/add.js', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ items }),
  });
  await page.waitForTimeout(1_500);
  return body;
}

async function cartRequest(page, url, init = {}) {
  return page.evaluate(async ({ requestUrl, requestInit }) => {
    const waits = [0, 15_000, 45_000, 90_000];
    let lastStatus = 0;
    let retryAfterMs = 0;
    for (const wait of waits) {
      const delay = Math.max(wait, retryAfterMs);
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
      const response = await fetch(requestUrl, requestInit);
      lastStatus = response.status;
      const text = await response.text();
      if (response.status === 429) {
        const retryAfter = response.headers.get('retry-after');
        const seconds = Number(retryAfter);
        const dateDelay = retryAfter && !Number.isFinite(seconds) ? Date.parse(retryAfter) - Date.now() : 0;
        retryAfterMs = Number.isFinite(seconds) ? Math.max(0, seconds * 1_000) : Math.max(0, dateDelay || 0);
        continue;
      }
      let body;
      try { body = text ? JSON.parse(text) : {}; } catch { body = { raw: text.slice(0, 300) }; }
      if (!response.ok) throw new Error(`${requestUrl} HTTP ${response.status}: ${JSON.stringify(body)}`);
      return body;
    }
    throw new Error(`MONITOR_RATE_LIMIT: ${requestUrl} remained rate limited after customer-like retries (HTTP ${lastStatus})`);
  }, { requestUrl: url, requestInit: init });
}

function addResponseVariantIds(body) {
  const entries = Array.isArray(body?.items) ? body.items : [body];
  return entries
    .map((item) => Number(item?.variant_id || item?.id || 0))
    .filter(Boolean);
}

/* Does tapping this button on a phone open a confirm sheet before anything is
   added? Runs inside the page through button.evaluate, so it must stay
   self-contained: no closures, only window, document and the element.

   The v3 buy bar has two behaviours, and the theme picks between them in
   assets/apgo-cc-pdp-picker.js openConfirmModal(): a buy bar carrying
   data-apgo-cc-direct-add commits the variant chosen on the page straight
   away, with no sheet — unless a free-gift picker is active, because on
   phones the gifts are chosen inside the sheet. This mirrors that condition
   exactly, gift-modal exclusions included, rather than approximating it.

   2026-10-06: Pocket-Friendly Deals (the top paid landing page that day, 3,674
   sessions in three days) runs in direct-add, and the journey failed twice
   waiting for a sheet the theme deliberately never opens. Tapping the same
   button by hand added the item at once. The add itself is still verified
   below against /cart/add.js and the selected variant, so skipping a sheet
   that does not exist cannot let a real failure through. */
function waitsForMobileConfirm(element) {
  if (window.innerWidth > 1023) return false;
  const isV3BuyBar = element.hasAttribute('data-apgo-cc-buybar-add')
    || element.hasAttribute('data-apgo-cc-buybar-checkout');
  if (isV3BuyBar) {
    const directAdd = Boolean(document.querySelector('[data-apgo-cc-buybar][data-apgo-cc-direct-add]'));
    const giftPickerActive = Array.from(document.querySelectorAll('[data-apgo-cc-gift-picker]'))
      .some((picker) => !picker.closest('[data-apgo-cart-gift-modal]') && !picker.closest('[data-apgo-event-gift-modal]'));
    return !(directAdd && !giftPickerActive);
  }
  return element.hasAttribute('data-apgo-add') || element.hasAttribute('data-apgo-buy-now');
}

async function clickCartAdd(page, button, { expectedVariantId, timeoutMs = 20_000 } = {}) {
  const waits = [0, 15_000, 45_000, 90_000];
  let lastStatus = 0;
  let retryAfterMs = 0;

  for (const wait of waits) {
    const delay = Math.max(wait, retryAfterMs);
    if (delay) await page.waitForTimeout(delay);
    await expect(button).toBeEnabled({ timeout: timeoutMs });

    let commitButton = button;
    const opensMobileConfirm = await button.evaluate(waitsForMobileConfirm).catch(() => false);

    if (opensMobileConfirm) {
      const isV3 = await button.evaluate((element) => (
        element.hasAttribute('data-apgo-cc-buybar-add')
        || element.hasAttribute('data-apgo-cc-buybar-checkout')
      ));
      const isBuy = await button.evaluate((element) => (
        element.hasAttribute('data-apgo-cc-buybar-checkout')
        || element.hasAttribute('data-apgo-buy-now')
      ));
      await button.click();
      const confirmModal = page.locator(
        isV3
          ? '[data-apgo-cc-confirm-modal].is-open:visible'
          : '[data-apgo-confirm].is-open:visible'
      ).first();
      await expect(confirmModal).toBeVisible({ timeout: timeoutMs });
      commitButton = confirmModal.locator(
        isV3
          ? (isBuy ? '[data-apgo-cc-confirm-buy]:visible' : '[data-apgo-cc-confirm-add]:visible')
          : (isBuy ? '[data-apgo-confirm-buy]:visible' : '[data-apgo-confirm-add]:visible')
      ).first();
      await expect(commitButton).toBeEnabled({ timeout: timeoutMs });
    }

    const before = page.url();
    const matches = request => {
      const url = new URL(request.url());
      return request.method() === 'POST' && url.origin === new URL(before).origin
        && /\/cart\/add(?:\.js)?\/?$/.test(url.pathname);
    };
    let requested = false, clicked = false;
    const track = request => { if (matches(request)) requested = true; };
    page.on('request', track);
    let response;
    try {
      [response] = await Promise.all([
        page.waitForResponse(res => matches(res.request()) && res.url().split('?')[0].endsWith('/cart/add.js'),
          { timeout: timeoutMs }),
        commitButton.click().then(() => { clicked = true; }),
      ]);
    } catch (error) {
      // A slow response, different form action or failed click cannot prove a dead button.
      if (!expectedVariantId || !clicked || requested || error.name !== 'TimeoutError'
        || page.isClosed() || page.url() !== before) throw error;
      await assertNoAccessChallenge(page, 'add to cart');
      if (await page.locator('[data-apgo-cc-sold-out]:visible, button:has-text("Sold out"):visible').count()) {
        throw new TestConfigStaleError('product became unavailable before the cart request');
      }
      const observed = await cartJson(page);
      if (requested || page.url() !== before || !emptyCart(observed)) throw error;
      throw new Error('ADD_CLICK_NO_REQUEST: clicked enabled button, no add POST and cart still empty', { cause: error });
    } finally {
      page.off('request', track);
    }
    lastStatus = response.status();
    const text = await response.text();
    if (lastStatus === 429) {
      const headers = await response.headers();
      const retryAfter = headers['retry-after'];
      const seconds = Number(retryAfter);
      const dateDelay = retryAfter && !Number.isFinite(seconds) ? Date.parse(retryAfter) - Date.now() : 0;
      retryAfterMs = Number.isFinite(seconds) ? Math.max(0, seconds * 1_000) : Math.max(0, dateDelay || 0);
      continue;
    }

    let body;
    try {
      body = text ? JSON.parse(text) : {};
    } catch (_) {
      throw new Error(`/cart/add.js returned non-JSON HTTP ${lastStatus}: ${text.slice(0, 300)}`);
    }
    if (!response.ok()) throw new Error(`/cart/add.js HTTP ${lastStatus}: ${JSON.stringify(body)}`);

    const addedVariantIds = addResponseVariantIds(body);
    expect(addedVariantIds.length, 'UI add response should contain at least one added variant').toBeGreaterThan(0);
    if (expectedVariantId) {
      expect(
        addedVariantIds,
        `UI add response should include selected variant ${expectedVariantId}`
      ).toContain(Number(expectedVariantId));
    }
    return body;
  }

  throw new Error(`MONITOR_RATE_LIMIT: /cart/add.js remained rate limited after customer-like retries (HTTP ${lastStatus})`);
}

function siteUrl(baseUrl, pathname = '/') {
  return new URL(pathname, `${baseUrl.replace(/\/$/, '')}/`).href;
}

async function setMarket(page, baseUrl, countryCode) {
  await page.goto(siteUrl(baseUrl), { waitUntil: 'domcontentloaded' });
  await assertNoAccessChallenge(page, 'market selection');

  const currentCountry = await page.evaluate(() => String(window.Shopify?.country || '').toUpperCase());
  if (currentCountry === String(countryCode).toUpperCase()) return;

  const result = await page.evaluate(async (country) => {
    const form = new URLSearchParams({
      form_type: 'localization',
      utf8: '\u2713',
      _method: 'PUT',
      country_code: country,
      return_to: '/',
    });
    const waits = [0, 5_000, 15_000, 45_000];
    let status = 0;
    for (const wait of waits) {
      if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
      const response = await fetch('/localization', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: form.toString(),
        redirect: 'follow',
      });
      status = response.status;
      if (status !== 429) return { ok: response.ok, status };
    }
    return { ok: false, status };
  }, countryCode);
  if (result.status === 429) throw new Error(`MONITOR_RATE_LIMIT: Shopify localization remained rate limited for ${countryCode}`);
  if (!result.ok) throw new TestConfigStaleError(`Shopify localization rejected ${countryCode} (HTTP ${result.status})`);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await assertNoAccessChallenge(page, 'market reload');
}

async function navigateToCart(page, baseUrl, { settleMs = 1_500 } = {}) {
  const target = siteUrl(baseUrl, '/cart');
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      if (new URL(page.url()).pathname !== '/cart') {
        await page.goto(target, { waitUntil: 'domcontentloaded' });
      } else {
        await page.waitForLoadState('domcontentloaded').catch(() => {});
      }
    } catch (error) {
      lastError = error;
      const interrupted = /interrupted by another navigation|ERR_ABORTED|Navigation failed because page was closed/i.test(error.message);
      if (!interrupted) throw error;
    }
    if (new URL(page.url()).pathname === '/cart') {
      await page.waitForLoadState('domcontentloaded').catch(() => {});
      if (settleMs) await page.waitForTimeout(settleMs);
      return;
    }
    await page.waitForTimeout(attempt * 1_000);
  }
  throw new Error(`Could not reach cart after AIOD navigation settled: ${lastError?.message || page.url()}`);
}

async function ensureAvailable(page, baseUrl, handle, selector, { variantId } = {}) {
  const target = siteUrl(baseUrl, `/products/${encodeURIComponent(handle)}`);
  const productUrl = new URL(target);
  if (variantId) productUrl.searchParams.set('variant', String(variantId));
  const waits = [0, 5_000, 15_000, 45_000];
  let response;
  for (const wait of waits) {
    if (wait) await page.waitForTimeout(wait);
    response = await page.goto(productUrl.href, { waitUntil: 'domcontentloaded' });
    if (response?.status() !== 429) break;
  }
  await assertNoAccessChallenge(page, `product ${handle} rendering`);
  if (!response || response.status() >= 400) throw new TestConfigStaleError(`product ${handle} returned HTTP ${response?.status() || 'network'}`);
  if (await page.locator('[data-apgo-cc-sold-out]:visible, button:has-text("Sold out"):visible').count()) {
    throw new TestConfigStaleError(`product ${handle} is sold out`);
  }
  const locator = page.locator(selector).first();
  if (!await locator.isVisible().catch(() => false)) throw new TestConfigStaleError(`${handle} no longer exposes selector ${selector}`);
  return locator;
}

module.exports = {
  test,
  expect,
  sites,
  TestConfigStaleError,
  assertNoAccessChallenge,
  resourceFailuresFor,
  clearCart,
  cartJson,
  emptyCart,
  addItems,
  clickCartAdd,
  waitsForMobileConfirm,
  waitForCartStable,
  setMarket,
  navigateToCart,
  siteUrl,
  ensureAvailable,
};
