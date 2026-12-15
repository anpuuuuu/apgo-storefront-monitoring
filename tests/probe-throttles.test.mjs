import assert from 'node:assert/strict';
import test from 'node:test';
import throttles from '../scripts/probe-throttles.cjs';
import { createStorefrontClient } from '../scripts/checkout-probe-lib.mjs';

const baseUrl = 'https://shop.invalid';
test('only the stage, 429 count and subsequent success survive a browser burst', () => {
  const stats = throttles.tracker(baseUrl, '^checkout\\.invalid$');
  stats.record('https://shop.invalid.other/cart.js', 429);
  stats.record('https://checkout.invalid/not-shopping', 429);
  stats.record('https://checkout.invalid/checkouts/token-a/contact', 429, 'GET', 'document');
  stats.record('/en-my/cart.js?key=private', 429);
  stats.record('/cart.js', 429);
  stats.record('/cart.js', 200, 'POST');
  assert.equal(stats.summary().stages.read.recovered, 0);
  stats.record('/cart.js', 200);
  stats.record('/cart.js', 200);
  stats.record('/products/bad.jpg', 429, 'GET', 'image');
  const note = { type: throttles.tag, description: JSON.stringify(stats.summary()) };
  assert.deepEqual(throttles.readNotes([note, note]), { responses: 7, stages: {
    checkout: { hits: 1, recovered: 0 }, read: { hits: 2, recovered: 1 }, other: { hits: 1, recovered: 0 },
  } });
  assert.equal(throttles.readNotes([]), null);
  assert.equal(throttles.readNotes([note, { ...note, description: 'bad' }]), null);
  assert.equal(throttles.valid({ responses: 1, stages: { unsafe: { hits: 1, recovered: 0 } } }), false);
  assert.equal(throttles.valid({ responses: 1, stages: { cart: { hits: 1, recovered: 1 } } }), false);
  assert.doesNotMatch(note.description, /private|contact|token|http|\.invalid/);
});

test('product fetch, shipping retries and best-effort cleanup count before final verdict', async () => {
  const a = throttles.tracker(baseUrl), b = throttles.tracker(baseUrl);
  const codes = [429, 200, 429, 429, 200, 429];
  const client = createStorefrontClient({ baseUrl, onResponse: a.record, sleep: async () => {},
    fetchImpl: async () => new Response('{}', { status: codes.shift() }) });
  assert.equal((await client.request('/products/fixture.js')).status, 200);
  assert.equal((await client.request('/cart/shipping_rates.json?postcode=private')).status, 200);
  assert.equal((await client.request('/cart/clear.js', { method: 'POST' })).status, 429);
  b.record('/cart/clear.js', 200, 'POST');
  assert.deepEqual(throttles.combine([a.summary(), b.summary()]), { responses: 7, stages: {
    product: { hits: 1, recovered: 1 }, rates: { hits: 2, recovered: 1 }, clear: { hits: 1, recovered: 0 },
  } });
  assert.equal(codes.length, 0);
});

test('never truncate long waits or retry a write',async()=>{
  for(const [method,after] of [['GET','300'],['GET',new Date(Date.now()+600_000).toUTCString()],['POST','1']]){
    let calls=0;
    const client=createStorefrontClient({baseUrl,sleep:async()=>assert.fail('no retries'),
      fetchImpl:async()=>{calls++;return new Response(null,{status:429,headers:{'retry-after':after}});}});
    assert.equal((await client.request('/cart.js',{method})).status,429);
    assert.equal(calls,1);
  }
});
