const { test, expect, sites, navigateToCart } = require('./monitor-fixture');
const { prepareMarket, addNormalV3, enterCheckout, clearAfterCheckout } = require('./layer2-journeys');

const site = sites.find((entry) => entry.id === 'apgo-my');
const market = site?.markets.find((entry) => entry.id === 'MY');
if (!market) throw new Error('TEST_CONFIG_STALE: APGO MY core shopping fixture is missing');

test('APGO MY core shopping journey', async ({ monitorPage: page }) => {
  await test.step('Homepage and MY market', async () => {
    await prepareMarket(page, site, market, { clear: false });
    await expect(page.locator('header, [data-header-section]').first()).toBeVisible();
  });

  try {
    const cart = await test.step('Add one fixed variant through the product page', async () => {
      const added = await addNormalV3(page, site, { checkHeader: false });
      expect(added.item_count).toBe(1);
      expect(added.items[0].quantity).toBe(1);
      expect(added.items[0].final_line_price).toBeGreaterThan(0);
      return added;
    });
    await test.step('Open the cart and verify the Shopify checkout summary', async () => {
      await navigateToCart(page, site.baseUrl);
      await enterCheckout(page, site, market, cart);
    });
  } finally {
    await test.step('Clear the anonymous cart', async () => {
      // Closing the isolated context also discards the session. A cleanup
      // failure must not override the failed customer step.
      await clearAfterCheckout(page, site).catch(() => {});
    });
  }
});
