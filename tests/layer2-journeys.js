const {
  test,
  expect,
  TestConfigStaleError,
  assertNoAccessChallenge,
  clearCart,
  cartJson,
  emptyCart,
  clickCartAdd,
  setMarket,
  navigateToCart,
  siteUrl,
  ensureAvailable,
} = require('./monitor-fixture');

function checkoutAmount(text, marker) {
  const clean = String(text).replace(/,/g, '');
  const currency = String(marker).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const money = `${currency}\\s*(\\d+\\.\\d{2})(?![\\d.])`;
  const payable = clean.match(new RegExp(`\\bPay\\s*now\\s*${money}`, 'i'));
  // Shopify may expose the list total before the currency code and the
  // discounted total after it. Read the latter when both are present.
  const summary = clean.match(new RegExp(
    `\\bTotal\\s*(?:\\d+\\s*items?\\s*)?(?:${currency}\\s*\\d+\\.\\d{2}\\s*)?(?:MYR|SGD|TWD)?\\s*${money}`, 'i',
  ));
  return payable?.[1] ?? summary?.[1] ?? null;
}

/* Lines the cart itself calls a gift: priced at nothing, or carrying one of the
   gift properties the promotion apps attach. */
function giftLinesOf(items, freeGiftPropertyNames = []) {
  return items.filter((item) => item.final_line_price === 0
    || Object.keys(item.properties || {}).some((key) => freeGiftPropertyNames.includes(key)));
}

function moneyMinor(text) {
  const matches = String(text || '').replace(/,/g, '').match(/-?\d+(?:\.\d{1,2})?/g);
  if (!matches?.length) return NaN;
  return Math.round(Number(matches[matches.length - 1]) * 100);
}

async function prepareMarket(page, site, market, { clear = true } = {}) {
  await setMarket(page, site.baseUrl, market.countryCode);
  if (clear) await clearCart(page);
  const currency = await page.evaluate(() => window.Shopify?.currency?.active || '');
  expect(currency, `${site.id} storefront currency`).toBe(market.currency);
  await expect(page.locator('body')).toContainText(market.priceMarker);
}

async function assertHomepage(page, site, { followCampaign = false } = {}) {
  const home = new URL(site.baseUrl);
  const current = new URL(page.url());
  if (current.origin !== home.origin || current.pathname !== '/') {
    await page.goto(site.baseUrl, { waitUntil: 'domcontentloaded' });
  }
  await assertNoAccessChallenge(page, 'homepage rendering');
  await expect(page.locator('header, [data-header-section]').first()).toBeVisible();
  for (const link of site.criticalLinks || []) {
    await expect(page.locator(`a[href*="${link.homepageHrefContains}"]:visible`).first(), `${link.id} homepage link`).toBeVisible();
  }
  if (site.expectErrorMonitor) {
    await expect.poll(() => page.evaluate(() => window.__apgoEM), {
      message: 'Layer 3 monitor did not exclude the health-check session',
    }).toBe('excluded');
  }
  if (followCampaign) {
    const campaign = (site.criticalLinks || []).find((link) => link.id === 'golden-bull');
    if (!campaign) throw new TestConfigStaleError(`${site.id} has no golden-bull critical link`);
    await page.locator(`a[href*="${campaign.homepageHrefContains}"]:visible`).first().click();
    await page.waitForURL(new RegExp(campaign.path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), { timeout: 45_000 });
    await assertNoAccessChallenge(page, 'campaign rendering');
    await expect(page.locator('[data-apgo-campaign-section]:visible').first()).toBeVisible({ timeout: 30_000 });
  }
}

// Horizon's <cart-icon> re-applies a sessionStorage cart-count younger than
// this on page load, so a reload inside the window would show the stale badge.
const HEADER_COUNT_CACHE_MS = 10_500;

async function assertHeaderCartCount(page, expectedCount) {
  // The theme intentionally hides the numeric bubble when the count is zero,
  // but the span still contains the canonical "0" for accessibility updates.
  // Requiring :visible makes an empty, correct cart look like a timeout.
  const bubble = page.locator('header [data-testid="cart-bubble"], [data-header-section] [data-testid="cart-bubble"]').first();
  await expect(bubble, 'header cart count element must exist').toHaveCount(1);
  const readCount = async () => Number(String(await bubble.textContent()).trim() || 0);
  try {
    await expect.poll(readCount, { message: 'Header cart count did not match Shopify cart item_count' }).toBe(expectedCount);
    return;
  } catch (error) {
    if (!/Header cart count did not match/.test(String(error?.message || error))) throw error;
  }
  // Store-side automation (since 2026-09-14: buy 9 packs, a free gift line is
  // added afterwards) changes the cart after the theme has already refreshed
  // the badge from /cart.js, and nothing tells the theme. The server-rendered
  // badge on the next page load is what the shopper sees next, so only a
  // mismatch that survives a reload is a theme fault.
  const seen = await readCount().catch(() => NaN);
  await page.waitForTimeout(HEADER_COUNT_CACHE_MS);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect.poll(readCount, {
    message: `Header cart count still did not match Shopify cart item_count after a reload (showed ${seen} before)`,
  }).toBe(expectedCount);
  const note = { event: 'header_cart_bubble_lag', expected: expectedCount, seen, page: new URL(page.url()).pathname };
  console.log(JSON.stringify(note));
  try {
    test.info().annotations.push({ type: 'header_cart_bubble_lag', description: `header showed ${seen} for ${expectedCount} items until reload on ${note.page}` });
  } catch (_) { /* outside a running test */ }
}

async function addNormalV3(page, site, { checkHeader = true } = {}) {
  const fixture = site.fixtures.normalV3;
  const add = await ensureAvailable(
    page,
    site.baseUrl,
    fixture.handle,
    '[data-apgo-cc-add]:visible, [data-apgo-cc-buybar-add]:visible, form[action*="/cart/add"] button[name="add"]:visible',
    { variantId: fixture.expectedVariantId },
  );
  await clickCartAdd(page, add, { expectedVariantId: fixture.expectedVariantId });
  let cart = await cartJson(page);
  if (emptyCart(cart)) {
    // A late store-side cart update can outlive the successful add response.
    await page.waitForTimeout(1_500);
    cart = await cartJson(page);
    if (emptyCart(cart)) {
      await assertNoAccessChallenge(page, 'cart readback');
      throw new Error('ADD_CONFIRMED_EMPTY_CART: selected variant accepted, two fresh cart reads empty');
    }
  }
  const item = cart.items.find((entry) => Number(entry.variant_id) === Number(fixture.expectedVariantId));
  expect(item, `normal V3 should add variant ${fixture.expectedVariantId}`).toBeTruthy();
  if (checkHeader) await assertHeaderCartCount(page, cart.item_count);
  return cart;
}

async function addGiftPickerV3(page, site, market = null) {
  const fixture = site.fixtures.giftPickerV3;
  const marketId = market?.id || 'MY';
  const handle = fixture.marketHandles?.[marketId] || fixture.handle;
  const expectedVariantId = fixture.marketVariantIds?.[marketId] || fixture.expectedVariantId;
  const add = await ensureAvailable(
    page,
    site.baseUrl,
    handle,
    '[data-apgo-cc-add]:visible, [data-apgo-cc-buybar-add]:visible, form[action*="/cart/add"] button[name="add"]:visible'
  );
  const picker = page.locator('[data-apgo-cc-gift-picker]:visible').first();
  await expect(picker).toBeVisible();
  expect(Number(await picker.getAttribute('data-gift-count'))).toBe(fixture.requiredGiftQuantity);
  const options = picker.locator('[data-apgo-cc-gift-option]:not(.is-soldout)');
  if (await options.count() < fixture.requiredGiftQuantity) {
    throw new TestConfigStaleError(`${handle} has fewer available gifts than required`);
  }
  const selected = [];
  for (let index = 0; index < fixture.requiredGiftQuantity; index += 1) {
    const option = options.nth(index);
    const variantId = Number(await option.getAttribute('data-gift-variant'));
    if (!fixture.giftVariantIds.includes(variantId)) {
      throw new TestConfigStaleError(`${fixture.handle} exposed unconfigured gift variant ${variantId}`);
    }
    await option.locator('[data-apgo-cc-gift-step="up"]').click();
    selected.push(variantId);
  }
  await clickCartAdd(page, add, { expectedVariantId });
  const cart = await cartJson(page);
  expect(cart.items.some((item) => Number(item.variant_id) === Number(expectedVariantId))).toBe(true);
  const giftQuantity = cart.items
    .filter((item) => selected.includes(Number(item.variant_id)) && item.properties?._gift_pick === 'true')
    .reduce((sum, item) => sum + item.quantity, 0);
  expect(giftQuantity, 'selected PDP gifts should be added atomically').toBe(fixture.requiredGiftQuantity);
  return cart;
}

async function verifyLaundryPdp(page, site, { addToCart = true } = {}) {
  const fixture = site.fixtures.laundryPdp;
  const optionValue = (scent) => fixture.optionValues?.[scent] || scent;
  await ensureAvailable(page, site.baseUrl, fixture.handle, 'main h1:visible');

  const currentMediaState = async () => {
    const desktopImage = page.locator('[data-apgo-main-img]:visible').first();
    if (await desktopImage.isVisible().catch(() => false)) {
      return `desktop:${await desktopImage.getAttribute('src')}`;
    }

    const track = page.locator('[data-apgo-carousel-track]:visible').first();
    await expect(track, 'mobile product media carousel').toBeVisible();
    return track.evaluate((element) => {
      const slides = Array.from(element.querySelectorAll('.apgo-mpdp-slide'));
      const current = slides.reduce((best, slide, index) => {
        const distance = Math.abs(slide.offsetLeft - element.scrollLeft);
        return distance < best.distance ? { index, distance, slide } : best;
      }, { index: -1, distance: Number.POSITIVE_INFINITY, slide: null });
      const image = current.slide?.querySelector('img');
      return `mobile:${current.index}:${image?.currentSrc || image?.src || ''}`;
    });
  };

  let previousMedia = await currentMediaState();
  const initialVariantId = await page.evaluate(() => Number(
    window.currentVariantId
    || document.querySelector('form[action*="/cart/add"] input[name="id"]')?.value
  ));
  const allScents = Object.keys(fixture.variants);
  const initialScent = allScents.find((scent) => Number(fixture.variants[scent]) === initialVariantId);
  // Start with a different option so the first assertion proves state changes,
  // then walk every configured scent one-by-one. This catches controlled-form
  // regressions where a partial selection is immediately reset on re-render.
  const scentOrder = allScents.filter((scent) => scent !== initialScent);
  if (initialScent) scentOrder.push(initialScent);

  for (const scent of scentOrder) {
    const input = page.locator(`input[data-apgo-option-input][value="${optionValue(scent)}"]`).first();
    const label = page.locator(`label:visible:has(input[data-apgo-option-input][value="${optionValue(scent)}"])`).first();
    expect(await input.count(), `${scent} radio input must exist`).toBe(1);
    await expect(label, `${scent} visible option label`).toBeVisible();
    await label.click();
    await expect(input).toBeChecked();
    await expect(label).toHaveClass(/active/);
    await expect.poll(() => page.evaluate(() => Number(window.currentVariantId || document.querySelector('form[action*="/cart/add"] input[name="id"]')?.value)))
      .toBe(Number(fixture.variants[scent]));
    await expect.poll(currentMediaState, { message: `${scent} should update the active product image` }).not.toBe(previousMedia);
    previousMedia = await currentMediaState();
  }

  // Return to the primary scent so the final cart assertion is deterministic.
  const primary = page.locator(`input[data-apgo-option-input][value="${optionValue(fixture.primaryScent)}"]`).first();
  const primaryLabel = page.locator(`label:visible:has(input[data-apgo-option-input][value="${optionValue(fixture.primaryScent)}"])`).first();
  await primaryLabel.click();
  await expect(primary).toBeChecked();
  const qtyInput = page.locator('[data-apgo-qty-input]:visible').first();
  const price = page.locator('[data-apgo-price]:visible').first();
  expect(moneyMinor(await price.textContent()), 'quantity 1 displayed total').toBe(fixture.unitPriceMinor);
  await page.locator('[data-apgo-qty="up"]:visible').first().click();
  await page.locator('[data-apgo-qty="up"]:visible').first().click();
  await expect(qtyInput).toHaveValue('3');
  await expect.poll(async () => moneyMinor(await price.textContent()), { message: 'quantity 3 total should equal unit price × 3' })
    .toBe(fixture.unitPriceMinor * 3);
  await page.locator('[data-apgo-qty="down"]:visible').first().click();
  await page.locator('[data-apgo-qty="down"]:visible').first().click();
  await expect(qtyInput).toHaveValue('1');
  await expect.poll(async () => moneyMinor(await price.textContent())).toBe(fixture.unitPriceMinor);

  if (!addToCart) return;
  await clickCartAdd(page, page.locator('[data-apgo-add]:visible').first(), { expectedVariantId: fixture.variants[fixture.primaryScent] });
  const cart = await cartJson(page);
  const item = cart.items.find((entry) => Number(entry.variant_id) === Number(fixture.variants[fixture.primaryScent]));
  expect(item?.quantity, `${fixture.primaryScent} cart quantity`).toBe(1);
  expect(item?.final_line_price, `${fixture.primaryScent} cart amount`).toBe(fixture.unitPriceMinor);
}

async function verifyCartBasics(page, site) {
  await navigateToCart(page, site.baseUrl);
  let cart = await cartJson(page);
  expect(cart.item_count).toBeGreaterThan(0);
  const firstNormal = cart.items.find((item) => !item.properties?._free_gift && !item.properties?._gift_pick);
  expect(firstNormal, 'cart needs one removable paid item').toBeTruthy();
  const row = page.locator(`.cart-items__table-row[data-variant-id="${firstNormal.variant_id}"]`).first();
  await expect(row).toBeVisible();
  await expect(row.locator('img').first()).toBeVisible();
  await expect(row).toContainText(firstNormal.product_title);

  const plus = row.locator('.quantity-plus, button[name="plus"]').first();
  if (await plus.isVisible().catch(() => false) && await plus.isEnabled().catch(() => false)) {
    const before = firstNormal.quantity;
    await plus.click();
    await expect.poll(async () => (await cartJson(page)).items.find((item) => item.key === firstNormal.key)?.quantity).toBe(before + 1);
    const minus = row.locator('.quantity-minus, button[name="minus"]').first();
    await minus.click();
    await expect.poll(async () => (await cartJson(page)).items.find((item) => item.key === firstNormal.key)?.quantity).toBe(before);
  }

  cart = await cartJson(page);
  expect(cart.total_price, 'cart total must equal final line prices').toBe(cart.items.reduce((sum, item) => sum + item.final_line_price, 0));
  await assertHeaderCartCount(page, cart.item_count);
  const paidItems = cart.items.filter((item) => !item.properties?._free_gift && !item.properties?._gift_pick);
  if (paidItems.length > 1) {
    const rowRemove = row.locator(
      '.cart-items__remove:visible, [data-cart-remove]:visible, button[aria-label*="Remove" i]:visible'
    ).first();
    if (await rowRemove.isVisible().catch(() => false)) {
      await rowRemove.click();
    } else {
      // The mobile cart intentionally hides the desktop row action. Select the
      // line item and use the visible bulk action that a shopper sees instead.
      const selection = row.getByRole('checkbox', { name: /select item for removal/i });
      await selection.check();
      const bulkRemove = page.getByRole('button', { name: 'Remove', exact: true }).filter({ visible: true }).first();
      await expect(bulkRemove).toBeEnabled();
      page.once('dialog', (dialog) => dialog.accept());
      await bulkRemove.click();
    }
    await expect.poll(async () => (await cartJson(page)).items.some((item) => item.key === firstNormal.key)).toBe(false);
    cart = await cartJson(page);
    await assertHeaderCartCount(page, cart.item_count);
  }
  return cart;
}

async function assertCheckoutTotal(body, market, expectedCart, { timeout = 30_000, intervals = [500, 1_000, 2_000] } = {}) {
  const amount = (Number(expectedCart.total_price) / 100).toFixed(2);
  const compactMarker = String(market.priceMarker || '').replace(/\s/g, '');
  let actual;
  // Checkout hydrates the amounts after the shell and the line descriptions.
  // Give the real total time to render and stabilize, even if it first differs.
  try {
    await expect.poll(async () => {
      const text = await body.innerText({ timeout: 2_000 }).catch(() => '');
      actual = checkoutAmount(text, compactMarker);
      return actual;
    }, { timeout, intervals }).toBe(amount);
  } catch (error) {
    if (actual == null) {
      throw new Error(`CHECKOUT_TOTAL_UNAVAILABLE: no readable ${compactMarker} total after ${timeout / 1_000} seconds`, { cause: error });
    }
    throw new Error(`CHECKOUT_TOTAL_MISMATCH: cart ${compactMarker}${amount}, checkout ${compactMarker}${actual}`, { cause: error });
  }
}

async function enterCheckout(page, site, market, expectedCart) {
  const checkout = page.locator('button[name="checkout"]:visible, a[href*="/checkout"]:visible').first();
  await expect(checkout).toBeVisible();
  let documentStatus;
  const track = response => {
    if (response.request().isNavigationRequest() && response.frame() === page.mainFrame()
      && isCheckoutPath(new URL(response.url()))) documentStatus = response.status();
  };
  page.on('response', track);
  try {
    await Promise.all([
      page.waitForURL(isCheckoutPath, { timeout: 60_000 }),
      checkout.click(),
    ]);
  } catch (error) {
    if (page.isClosed()) throw error;
    await assertNoAccessChallenge(page, 'checkout navigation');
    if (documentStatus === 429) throw new Error('MONITOR_RATE_LIMIT: checkout navigation HTTP 429');
    throw new Error('CHECKOUT_NOT_REACHED: clicking Checkout did not open the Shopify checkout', { cause: error });
  } finally {
    page.off('response', track);
  }
  if (documentStatus === 429) throw new Error('MONITOR_RATE_LIMIT: checkout navigation HTTP 429');
  expect(new RegExp(site.expected.checkoutHostPattern, 'i').test(new URL(page.url()).hostname)).toBe(true);
  await assertNoAccessChallenge(page, 'checkout rendering');
  const body = page.locator('body');
  const checkoutUrl = page.url();
  try {
    await expect(body).toContainText(new RegExp(site.expected.checkoutSummaryPattern, 'i'), { timeout: 30_000 });
  } catch (error) {
    if (page.isClosed() || page.url() !== checkoutUrl || documentStatus !== 200) throw error;
    await assertNoAccessChallenge(page, 'checkout summary');
    const text = (await body.innerText({ timeout: 2_000 })).trim();
    // A renamed product, localized summary or different layout is inconclusive.
    if (!/^(?:loading(?:\s+(?:your\s+)?checkout)?[.…\s]*)?$/i.test(text)
      || await page.locator('input:visible, button:visible, iframe:visible').count()) throw error;
    throw new Error('CHECKOUT_SHELL_STALLED: checkout stayed blank or loading for 30 seconds', { cause: error });
  }
  const expectedItems = expectedCart.items.filter((entry) => entry.quantity > 0);
  await assertCheckoutTotal(body, market, expectedCart);
  for (const item of expectedItems) {
    await expect(page.locator('body')).toContainText(item.product_title);
    if (item.variant_title && item.variant_title !== 'Default Title') {
      await expect(body).toContainText(item.variant_title);
    }
    if (item.quantity > 1) {
      const quantity = String(item.quantity);
      await expect.poll(async () => {
        const exactText = await page.getByText(quantity, { exact: true }).count();
        const labelled = await page.locator(`[aria-label*="Quantity ${quantity}" i], [aria-label*="Qty ${quantity}" i]`).count();
        return exactText + labelled;
      }, { message: `checkout must expose quantity ${quantity} for ${item.product_title}` }).toBeGreaterThan(0);
    }
  }

  /* The free gift is an automatic discount, not a zero-priced variant. The cart
     page renders the line as RM0.00 with the list price struck through, but
     Shopify's checkout prints the list total and the payable total side by side
     and never writes the word FREE:

       Order summary  Total price RM395.00  Discounted price RM257.00
       Total 11 items RM395.00 MYR RM257.00   Pay now RM257.00

     Hunting for FREE/0.00 text therefore failed every day from 2026-09-15, when
     the header-bubble fix first let the journey reach checkout, while the store
     was charging correctly all along. Assert on the amounts instead: whether the
     gift really costs nothing and what the shopper is actually charged. */
  const giftLines = giftLinesOf(expectedItems, site.expected.freeGiftPropertyNames);
  for (const item of giftLines) {
    expect(item.final_line_price, `gift line "${item.product_title}" must cost nothing`).toBe(0);
  }
  if (giftLines.length) {
    const listValue = expectedItems.reduce((sum, item) => sum + Number(item.original_line_price ?? item.final_line_price), 0);
    expect(listValue, 'a cart holding a gift must be discounted below its list value')
      .toBeGreaterThan(Number(expectedCart.total_price));
  }
  // Stop at the summary. Never fill contact, shipping or payment fields.
}

function isCheckoutPath(url) {
  return /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?checkouts?(?:\/|$)/i.test(url.pathname);
}

async function buyNormalV3(page, site) {
  const fixture = site.fixtures.normalV3;
  const buy = await ensureAvailable(
    page,
    site.baseUrl,
    fixture.handle,
    '[data-apgo-cc-buy-now]:visible, [data-apgo-cc-buybar-checkout]:visible, [data-apgo-buy-now]:visible',
    { variantId: fixture.expectedVariantId },
  );
  const before = await cartJson(page);
  await clickCartAdd(page, buy, { expectedVariantId: fixture.expectedVariantId });
  await page.waitForURL(/\/cart(?:$|\?)/, { timeout: 45_000 });
  const cart = await cartJson(page);
  const added = cart.items.find((item) => Number(item.variant_id) === Number(fixture.expectedVariantId));
  expect(added, 'Buy now must add the selected V3 variant').toBeTruthy();
  expect(cart.item_count - before.item_count, 'Buy now must add exactly once').toBe(1);
  await assertHeaderCartCount(page, cart.item_count);
  return cart;
}

async function clearAfterCheckout(page, site) {
  await page.goto(siteUrl(site.baseUrl, '/cart'), { waitUntil: 'domcontentloaded' });
  await clearCart(page);
}

module.exports = {
  moneyMinor,
  checkoutAmount,
  assertCheckoutTotal,
  isCheckoutPath,
  giftLinesOf,
  prepareMarket,
  assertHomepage,
  assertHeaderCartCount,
  addNormalV3,
  addGiftPickerV3,
  verifyLaundryPdp,
  verifyCartBasics,
  enterCheckout,
  buyNormalV3,
  clearAfterCheckout,
};
