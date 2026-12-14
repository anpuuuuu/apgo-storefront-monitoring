// Offline Chromium only. The synthetic origin has no DNS destination and
// every request must be fulfilled here. There is no payment form or submit.
import { classifyError } from '../layer2-attempt.mjs';
import { chromium, devices } from '@playwright/test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { auditSlots, parseResultLog } from '../core-shopping-observation.mjs';

const require = createRequire(import.meta.url);
const { prepareMarket, addNormalV3, enterCheckout } = require('../../tests/layer2-journeys.js');
const { navigateToCart, sites } = require('../../tests/monitor-fixture.js');
const origin = 'https://shop.invalid';
const catalog = sites.find(s => s.id === 'apgo-my');
const market = catalog.markets.find(m => m.id === 'MY');
const site = { ...catalog, baseUrl: origin, expected: { ...catalog.expected, checkoutHostPattern: '^shop[.]invalid$' } };
const variant = site.fixtures.normalV3.expectedVariantId;
const item = { variant_id: variant, quantity: 1, final_line_price: 6500, product_title: 'APGO Towel' };
const start = Date.parse('2026-12-13T02:15:00Z');
const iso = ms => new Date(ms).toISOString();
const minute = 60_000;

async function attempt(browser, fault) {
  const context = await browser.newContext({ ...devices['Pixel 7'], userAgent: devices['Desktop Chrome'].userAgent,
    offline: true, serviceWorkers: 'block' });
  const unexpected = [];
  const trace = [];
  let hasItem = false, reads = 0;
  const began = performance.now();
  try {
    await context.route('**/*', async route => {
      const request = route.request();
      const { origin: host, pathname } = new URL(request.url());
      const path = request.method() + ' ' + pathname;
      trace.push(path);
      const html = body => route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<!doctype html><meta charset="utf-8">' + body });
      const json = value => route.fulfill({ json: value });
      if (host === origin) {
        if (path === 'GET /') return html('<header>APGO MY RM</header><script>window.Shopify={country:"MY",currency:{active:"MYR"}}</script>');
        if (path === 'GET /products/' + site.fixtures.normalV3.handle) {
          const handler = fault === 'button' ? '' : "fetch('/cart/add.js',{method:'POST'})";
          return html('<button data-apgo-cc-add onclick="' + handler + '">Add</button>');
        }
        if (path === 'POST /cart/add.js') {
          if (fault === 'add429') return route.fulfill({ status: 429, json: { error: 'fixture' } });
          if (fault === 'add503') return route.fulfill({ status: 503, json: { error: 'fixture' } });
          hasItem = fault !== 'empty';
          return json({ items: [item] });
        }
        if (path === 'GET /cart.js') {
          const filled = hasItem && (fault !== 'late-cart' || ++reads > 1);
          return json({ items: filled ? [item] : [], item_count: +filled, total_price: filled ? 6500 : 0 });
        }
        if (path === 'GET /cart') return html(fault === 'navigation'
          ? '<button name="checkout">Checkout</button>' : '<a href="/checkout">Checkout</a>');
        if (path === 'GET /checkout') {
          if (fault === 'blank') return html('Loading…');
          if (fault === 'challenge') return html('Verify you are human');
          if (fault === 'checkout429') return route.fulfill({ status: 429, contentType: 'text/html', body: 'Loading…' });
          if (fault === 'renamed') return html('Order summary<br>Different product<br>Pay now RM65.00');
          const label = 'APGO Towel<br>Order summary<br>';
          if (fault === 'loading') return html(label + 'Loading payment… Pay now');
          if (fault === 'hydration') return html(label + '<span id="price">Loading…</span><script>setTimeout(()=>document.getElementById("price").textContent="Pay now RM65.00",600)</script>');
          return html(label + 'Pay now RM' + (fault === 'amount' ? '88.00' : '65.00'));
        }
      }
      unexpected.push(path);
      return route.abort();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    page.setDefaultNavigationTimeout(45_000);
    await prepareMarket(page, site, market, { clear: false });
    assert.ok(await page.locator('header').isVisible());
    const cart = await addNormalV3(page, site, { checkHeader: false });
    assert.equal(cart.item_count, 1);
    assert.equal(cart.items[0].quantity, 1);
    assert.ok(cart.items[0].final_line_price > 0);
    await navigateToCart(page, origin);
    await enterCheckout(page, site, market, cart);
    return { ms: Math.round(performance.now() - began), error: '', trace };
  } catch (error) {
    // Fail the drill itself on setup failures instead of interpreting them
    // as checkout evidence. Only the expected failed interactions qualify.
    const expected = {
      button: /ADD_CLICK_NO_REQUEST/, empty: /ADD_CONFIRMED_EMPTY_CART/,
      challenge: /MONITOR_ACCESS_CHALLENGE/, checkout429: /MONITOR_RATE_LIMIT.*checkout navigation/,
      renamed: /toContainText/,
      add429: /MONITOR_RATE_LIMIT.*cart\/add\.js.*429/,
      add503: /cart\/add\.js HTTP 503/, navigation: /CHECKOUT_NOT_REACHED/,
      blank: /CHECKOUT_SHELL_STALLED/, loading: /CHECKOUT_TOTAL_UNAVAILABLE/, amount: /CHECKOUT_TOTAL_MISMATCH/,
    };
    if (!expected[fault]?.test(error.message)) throw error;
    return { ms: Math.round(performance.now() - began), error: error.message.replace(/\s+/g, ' ').slice(0, 800), trace };
  } finally {
    await context.close();
    assert.deepEqual(unexpected, []);
  }
}

// Use actual elapsed step times. Queue, dependency setup and the 60s
// fresh-session retry gap use a virtual clock to keep trials repeatable.
export function auditAttempts(attempts, setupMs = minute) {
  let clock = start + setupMs;
  const records = attempts.map(({ ms, error }, i) => {
    if (i) clock += minute;
    const startedAt = iso(clock);
    clock += ms;
    const classification = classifyError(error, error ? 1 : 0);
    return { attempt: i + 1, startedAt, finishedAt: iso(clock), error,
      status: error ? 'failed' : 'passed', classification };
  });
  const failed = Boolean(attempts.at(-1).error);
  const result = { slotId: iso(start), attempts: records, finalStatus: failed ? 'failed' : records.length > 1 ? 'transient' : 'passed' };
  const run = { databaseId: 1, status: 'completed', attempt: 1, updatedAt: iso(clock),
    conclusion: failed ? 'failure' : 'success', displayTitle: 'core-shopping ' + iso(start) };
  const results = new Map([[1, parseResultLog(JSON.stringify({ layer2Result: result }))]]);
  const { rows: [row] } = auditSlots({ start: iso(start), slots: 3, runs: [run], results, now: clock });
  return { status: row.status, detail: row.detail, shopify429Attempts: row.shopify429Attempts, elapsedSeconds: (clock - start) / 1000 };
}

export async function mobileDrill() {
  const browser = await chromium.launch({ headless: true });
  try {
    const control = await attempt(browser, 'healthy');
    const expected = {
      add429: 'shopify_429', navigation: 'CHECKOUT_NOT_REACHED', loading: 'CHECKOUT_TOTAL_UNAVAILABLE',
      amount: 'CHECKOUT_TOTAL_MISMATCH', blank: 'CHECKOUT_SHELL_STALLED', button: 'ADD_CLICK_NO_REQUEST',
      empty: 'ADD_CONFIRMED_EMPTY_CART', add503: 'HTTP_5XX /cart/add.js', hydration: 'passed',
      transient: 'transient_pass', 'late-cart': 'passed', challenge: 'invalid', checkout429: 'shopify_429', renamed: 'invalid',
    };
    const scenarios = Object.keys(expected);
    const data = [];
    // Bound simultaneous contexts on the runner and wait for every context
    // before closing Chromium, even when a fixture unexpectedly fails.
    const queue = [...scenarios];
    const workers = await Promise.allSettled(Array.from({ length: 4 }, async () => {
      while (queue.length) {
        const name = queue.shift();
        const fault = name === 'transient' ? 'add503' : name;
        const first = await attempt(browser, fault);
        const tries = [first];
        if (first.error) tries.push(await attempt(browser, name === 'transient' ? 'healthy' : fault));
        assert.equal(Boolean(first.error), expected[name] !== 'passed');
        assert.equal(Boolean(tries.at(-1).error), !['passed', 'transient_pass'].includes(expected[name]));
        const recovery = await attempt(browser, 'healthy');
        assert.equal(auditAttempts([recovery]).status, 'passed');
        const result = auditAttempts(tries);
        assert.equal(result.status === 'storefront_failure' ? result.detail : result.status, expected[name], name);
        if (name === 'add429') {
          assert.equal(result.status, 'shopify_429');
          assert.equal(result.shopify429Attempts, 2);
        }
        data.push({ name, ...result, attemptsMs: tries.map(t => t.ms), recoveryMs: recovery.ms,
          addRequests: tries.map(t => t.trace.filter(p => p === 'POST /cart/add.js').length),
          step: first.trace.at(-1), evidence: first.error.replace(/\x1b\[[0-9;]*m/g, '').slice(0, 142) });
      }
    }));
    for (const w of workers) if (w.status === 'rejected') throw w.reason;
    return { engine: browser.version(), control: auditAttempts([control]), setupSeconds: 60, retrySeconds: 60,
      cases: data.sort((a, b) => scenarios.indexOf(a.name) - scenarios.indexOf(b.name)) };
  } finally {
    await browser.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(await mobileDrill(), null, 2));
}
