import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { assertCheckoutTotal, checkoutAmount, giftLinesOf, isCheckoutPath } = createRequire(import.meta.url)('./layer2-journeys.js');

/* Captured verbatim from run 35483291509 (2026-09-20 02:10 UTC), the journey
   that failed five days running on the old FREE/0.00 text check. */
const REAL_CHECKOUT = 'Order summary\nTotal price RM395.00\nDiscounted price RM257.00'
  + '\nOrder summary\nTotal 11 items\nRM395.00 MYR RM257.00\nFinalize order\nPay now RM257.00\nSubmit';

test('checkoutAmount reads what the shopper is charged, not the list total', () => {
  // The page shows RM395.00 and RM257.00; only the second is payable.
  assert.equal(checkoutAmount(REAL_CHECKOUT, 'RM'), '257.00');

  // A letter currency marker must not be excluded: the original bug was a
  // [^A-Za-z] class that could never match "PaynowRM257.00".
  assert.equal(checkoutAmount('Finalize order\nPay now RM99.00\nSubmit', 'RM'), '99.00');
  // A regex-special marker must be escaped, not interpreted.
  assert.equal(checkoutAmount('Pay now S$120.50', 'S$'), '120.50');
  assert.equal(checkoutAmount('Pay now S$120.50', '$'), null, 'the wrong marker must not half-match');

  assert.equal(checkoutAmount('Order summary\nTotal\nRM257.00', 'RM'), '257.00');
  assert.equal(checkoutAmount('', 'RM'), null);
});

test('a checkout that charges the list price instead of the discounted total is caught', () => {
  const overcharged = REAL_CHECKOUT.replace('Pay now RM257.00', 'Pay now RM395.00');
  assert.equal(checkoutAmount(overcharged, 'RM'), '395.00');
  // enterCheckout compares this against the cart total (257.00) and fails.
  assert.notEqual(checkoutAmount(overcharged, 'RM'), '257.00');
});

test('the three incident pages exposed a checkout shell without a total', () => {
  for (const count of [1, 2, 3]) {
    const shell = `Payment\nLoading payment...\nOrder summary\nTotal ${count} items\nFinalize order\nPay now\nSubmit`;
    assert.equal(checkoutAmount(shell, 'RM'), null);
  }
});

test('checkout total comes from the charge or labeled total, not a subtotal or line-item price', () => {
  assert.equal(checkoutAmount('Subtotal\nRM 65.00\nPay now', 'RM'), null);
  assert.equal(checkoutAmount('Total price RM395.00 Discounted price RM257.00', 'RM'), null);
  assert.equal(checkoutAmount('Total 11 items\nRM395.00 MYR RM257.00', 'RM'), '257.00');
  assert.equal(checkoutAmount('Total\nMYR\nRM65.00\nPay now\nRM88.00', 'RM'), '88.00');
  assert.equal(checkoutAmount('Pay now\nS$ 1,120.50', 'S$'), '1120.50');
});

test('checkout total waits for hydration and distinguishes a missing amount from a mismatch', async () => {
  const shell = 'Payment\nLoading payment...\nOrder summary\nTotal 1 item\nPay now';
  const options = { timeout: 500, intervals: [5, 10] };
  const verify = (read) => assertCheckoutTotal({ innerText: read }, { priceMarker: 'RM' }, { total_price: 6500 }, options);
  const frames = [shell, 'Pay now RM88.00', 'Pay now RM65.00'];
  await verify(async () => frames.shift());
  let reads = 0;
  await verify(async () => {
    if (!reads++) throw new Error('body was replaced during checkout hydration');
    return 'Pay now RM65.00';
  });
  await assert.rejects(verify(async () => shell), /CHECKOUT_TOTAL_UNAVAILABLE/);
  await assert.rejects(verify(async () => 'Total RM65.00\nPay now RM88.00'),
    /CHECKOUT_TOTAL_MISMATCH: cart RM65\.00, checkout RM88\.00/);
});

test('a cart redirect or product URL containing checkout does not satisfy checkout navigation', () => {
  for (const path of ['/cart?return_to=/checkout', '/products/checkout-promo', '/checkout-status']) {
    assert.equal(isCheckoutPath(new URL(path, 'https://example.com')), false);
  }
  for (const path of ['/checkout', '/checkouts/cn/session/en-my', '/en-my/checkout']) {
    assert.equal(isCheckoutPath(new URL(path, 'https://example.com')), true);
  }
});

test('giftLinesOf finds zero-priced lines and lines tagged by the promotion apps', () => {
  const names = ['_free_gift', '_gift_for', '_aiod_free_gift', '_gift_pick'];
  // Shape taken from the cart page on 2026-09-20: one free line plus two paid.
  const items = [
    { product_title: 'APGO Laundry Detergent - 1L Promotion', quantity: 1, final_line_price: 0, original_line_price: 3900, properties: {} },
    { product_title: 'APGO Laundry Detergent - 1L Promotion', quantity: 4, final_line_price: 15600, original_line_price: 15600, properties: {} },
    { product_title: 'APGO Laundry Detergent - 1L Promotion', quantity: 3, final_line_price: 11700, original_line_price: 11700, properties: {} },
  ];
  assert.equal(giftLinesOf(items, names).length, 1);
  assert.equal(giftLinesOf(items, names)[0].final_line_price, 0);

  // A line the app tags as a gift but still bills is a real fault, so it must be
  // selected and then fail the "must cost nothing" check in enterCheckout.
  const billedGift = [{ product_title: 'Gift', quantity: 1, final_line_price: 4400, original_line_price: 4400, properties: { _aiod_free_gift: 'yes' } }];
  assert.equal(giftLinesOf(billedGift, names).length, 1);
  assert.equal(giftLinesOf(billedGift, names)[0].final_line_price, 4400);

  // `_bundle_role` is the theme's own buy/gift tag, not a free-gift marker.
  assert.equal(giftLinesOf([{ quantity: 3, final_line_price: 11700, properties: { _bundle_role: 'gift' } }], names).length, 0);
  assert.equal(giftLinesOf([], names).length, 0);
  assert.equal(giftLinesOf([{ quantity: 1, final_line_price: 3900 }], names).length, 0);
});

test('the real cart is discounted below its list value, which is what the gift check asserts', () => {
  const items = [
    { quantity: 1, final_line_price: 0, original_line_price: 3900 },
    { quantity: 4, final_line_price: 15600, original_line_price: 15600 },
    { quantity: 3, final_line_price: 11700, original_line_price: 11700 },
  ];
  const listValue = items.reduce((sum, item) => sum + Number(item.original_line_price ?? item.final_line_price), 0);
  const cartTotal = items.reduce((sum, item) => sum + item.final_line_price, 0);
  assert.equal(listValue, 31200);
  assert.equal(cartTotal, 27300);
  assert.ok(listValue > cartTotal, 'the gift must make the cart cheaper than its list value');
});
