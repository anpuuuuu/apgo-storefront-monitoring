/* Storefront checkout probe — the investigator's "walk the funnel once"
   step, phase 1a of the alert investigator.

   Everything here talks only to Shopify's public storefront cart endpoints,
   exactly as a shopper's browser does: /products.json, POST /cart/add.js,
   GET /cart.js, GET /cart/shipping_rates.json, POST /cart/clear.js. It never
   opens the checkout page, never enters payment details and never creates an
   order (Wade, 2026-09-15: "你也不會真的點結帳對吧"). Server-side fetches send
   no GA4 events and load no Layer 3 beacon, so the probe cannot pollute the
   very metrics it investigates.

   Confirmed against apgo.my on 2026-09-15: shipping_rates.json rejects a
   Malaysian postcode without a state (422 "Select a state/territory"); with
   zip=86900, country=MY, province=Johor it returns the rate list.

   Pure functions plus an injectable fetch so every branch is unit-testable. */

import { STORE, buildAlert } from '../workers/alert-format.mjs';

export const PROBE_USER_AGENT = 'APGO-Investigator/1.0 (storefront probe; no checkout)';

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* HTTP 429 is Shopify limiting this IP, not the storefront failing — the same
   distinction Layer 1 makes in uptime.mjs. GitHub-hosted runners share egress
   ranges, and the first snapshot from one (2026-09-15 14:04 UTC) was throttled
   on 7 of 8 products while the identical probe from a home IP passed. A
   throttled probe must never be reported as a broken store. */
export function isRateLimited(response) {
  return Number(response?.status) === 429;
}

// Shopify can supply either delta seconds or an HTTP date. A missing
// header gives no licence to retry immediately.
export function retryAfterSeconds(value, now = Date.now()) {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  if (/^\d+$/.test(raw)) {
    const seconds = Number(raw);
    return Number.isSafeInteger(seconds * 1000 + now) ? seconds : null;
  }
  const until = /GMT$/i.test(raw) ? Date.parse(raw) : NaN;
  return Number.isFinite(until) ? Math.max(0, Math.ceil((until - now) / 1000)) : null;
}

/* Minimal cookie jar: Shopify keys the anonymous cart on the `cart` cookie,
   so every request after /cart/add.js must send it back. */
export function createStorefrontClient({
  baseUrl,
  fetchImpl = globalThis.fetch,
  userAgent = PROBE_USER_AGENT,
  onResponse,
  onThrottle,
  timeoutMs = 15_000,
  rateLimitRetries = 2,
  backoffMs = 5_000,
  maxBackoffMs = 20_000,
  sleep = defaultSleep,
}) {
  const base = String(baseUrl || '').replace(/\/$/, '');
  if (!base) throw new Error('baseUrl is required');
  const jar = new Map();
  const absorb = (response) => {
    const setCookies = typeof response.headers?.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : [].concat(response.headers?.get?.('set-cookie') || []);
    for (const line of setCookies) {
      const pair = String(line).split(';')[0];
      const index = pair.indexOf('=');
      if (index > 0) jar.set(pair.slice(0, index).trim(), pair.slice(index + 1).trim());
    }
  };
  const cookieHeader = () => [...jar].map(([key, value]) => `${key}=${value}`).join('; ');

  async function once(path, { method = 'GET', body, headers = {} } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort('timeout'), timeoutMs);
    try {
      const cookie = cookieHeader();
      const response = await fetchImpl(`${base}${path}`, {
        method,
        body,
        signal: controller.signal,
        redirect: 'follow',
        headers: { 'user-agent': userAgent, accept: 'application/json', ...(cookie ? { cookie } : {}), ...headers },
      });
      onResponse?.(response.url || base + path, response.status, method);
      const retryAfter = retryAfterSeconds(response.headers?.get?.('retry-after'));
      if (isRateLimited(response)) onThrottle?.(retryAfter);
      absorb(response);
      // A failed 429 body read must not hide the status and trigger a cleanup.
      if (isRateLimited(response)) await response.body?.cancel?.().catch(() => {});
      const text = isRateLimited(response) ? '' : await response.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* not JSON */ }
      return { status: response.status, ok: response.ok, json, text: text.slice(0, 300), retryAfter };
    } finally {
      clearTimeout(timer);
    }
  }

  /* A short burst of 429s can pass after a pause; a genuinely hot IP will not,
     and the caller then reports that honestly rather than waiting minutes. */
  async function request(path, options = {}) {
    let response = await once(path, options);
    if ((options.method || 'GET') !== 'GET') return response;
    for (let attempt = 0; isRateLimited(response) && attempt < rateLimitRetries; attempt += 1) {
      if (response.retryAfter * 1_000 > maxBackoffMs) break;
      const waitMs = response.retryAfter > 0
        ? response.retryAfter * 1_000
        : Math.min(backoffMs * (2 ** attempt), maxBackoffMs);
      await sleep(waitMs);
      response = await once(path, options);
    }
    return response;
  }

  return { request, cookies: () => cookieHeader() };
}

export function summarizeProduct(product) {
  return {
    id: product.id,
    handle: String(product.handle || ''),
    title: String(product.title || ''),
    updatedAt: product.updated_at || null,
    publishedAt: product.published_at || null,
    tags: Array.isArray(product.tags) ? product.tags.slice(0, 30) : String(product.tags || '').split(',').map((tag) => tag.trim()).filter(Boolean).slice(0, 30),
    variants: (product.variants || []).map((variant) => ({
      id: variant.id,
      title: String(variant.title || ''),
      price: Number(variant.price),
      compareAtPrice: variant.compare_at_price === null || variant.compare_at_price === undefined ? null : Number(variant.compare_at_price),
      available: Boolean(variant.available),
      requiresShipping: variant.requires_shipping !== false,
    })),
  };
}

/* /products.json is public and paginated; four pages of 250 cover a store
   many times the size of apgo.my. */
export async function fetchCatalog(client, { maxPages = 4, pageSize = 250 } = {}) {
  const products = [];
  for (let page = 1; page <= maxPages; page += 1) {
    const response = await client.request(`/products.json?limit=${pageSize}&page=${page}`);
    if (!response.ok || !Array.isArray(response.json?.products)) throw new Error(`products.json HTTP ${response.status}`);
    products.push(...response.json.products.map(summarizeProduct));
    if (response.json.products.length < pageSize) break;
  }
  return products;
}

export function normalizeTitle(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[\p{Emoji_Presentation}\p{Extended_Pictographic}]/gu, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

/* GA4 realtime only exposes unifiedScreenName — the document title, e.g.
   "APGO Atomic Crystal Merdeka Set – APGO Malaysia", truncated to 60 chars by
   topScreensForEvent — never the path. Titles in /products.json do not
   follow the handle (handle apgo-laundry-whitening-salt-500g-copy is titled
   "APGO Mold Remover 500ml"), so the catalog title is the only reliable key.
   The longest title that is a prefix of the screen (or that the truncated
   screen is a prefix of) wins. */
export function matchScreensToProducts(screens, catalog, limit = 3) {
  const indexed = catalog
    .map((product) => ({ product, key: normalizeTitle(product.title) }))
    .filter((entry) => entry.key.length >= 4)
    .sort((a, b) => b.key.length - a.key.length);
  const matched = [];
  const unmatched = [];
  const ordered = [...(screens || [])].sort((a, b) => Number(b.count || 0) - Number(a.count || 0));
  for (const screen of ordered) {
    const key = normalizeTitle(screen.screen);
    if (!key) continue;
    const hit = indexed.find((entry) => key.startsWith(entry.key) || (key.length >= 12 && entry.key.startsWith(key)));
    if (!hit) { unmatched.push(screen.screen); continue; }
    if (matched.some((entry) => entry.handle === hit.product.handle)) continue;
    matched.push({ handle: hit.product.handle, title: hit.product.title, screen: screen.screen, count: Number(screen.count || 0) });
    if (matched.length >= limit) break;
  }
  return { matched, unmatched };
}

export function shippingQuery(address) {
  const params = new URLSearchParams();
  params.set('shipping_address[zip]', String(address?.zip || ''));
  params.set('shipping_address[country]', String(address?.country || ''));
  if (address?.province) params.set('shipping_address[province]', String(address.province));
  return params.toString();
}

function summarizeCart(cart) {
  if (!cart || typeof cart !== 'object') return null;
  return {
    itemCount: Number(cart.item_count || 0),
    totalPrice: Number(cart.total_price || 0),
    currency: cart.currency || '',
    items: (cart.items || []).map((item) => ({
      handle: item.handle || '',
      variantId: item.variant_id,
      quantity: Number(item.quantity || 0),
      price: Number(item.price || 0),
      finalLinePrice: Number(item.final_line_price || 0),
      requiresShipping: item.requires_shipping !== false,
    })),
  };
}

function responseError(response) {
  if (isRateLimited(response)) return 'Shopify 限流（HTTP 429），這次沒測到';
  const json = response.json;
  if (json && typeof json === 'object') {
    if (typeof json.description === 'string') return json.description;
    if (typeof json.message === 'string') return json.message;
    const firstField = Object.keys(json)[0];
    if (firstField && Array.isArray(json[firstField])) return `${firstField}: ${json[firstField].join(', ')}`;
  }
  return `HTTP ${response.status}${response.text ? ` ${response.text.slice(0, 120)}` : ''}`;
}

/* Each product starts in a disposable anonymous cart. After an HTTP 429
   abandon the cookie locally instead of sending another request to clear it. */
export async function probeProduct(client, product, address, { pollAttempts = 6, pollDelayMs = 1_000, sleep = defaultSleep } = {}) {
  const variant = (product.variants || []).find((entry) => entry.available) || (product.variants || [])[0];
  const result = {
    handle: product.handle,
    title: product.title,
    variantId: variant?.id ?? null,
    variantTitle: variant?.title ?? '',
    variantAvailable: Boolean(variant?.available),
    add: null,
    cart: null,
    ratesStatus: null,
    rates: null,
    ratesError: null,
    rateLimited: false,
    error: null,
  };
  if (!variant) { result.error = 'product has no variants'; return result; }
  try {
    // No opening clear: each product gets a fresh client, so the cart cookie is
    // new and the cart already empty. One request less against the rate limit,
    // and the trailing clear still leaves nothing behind.
    const add = await client.request('/cart/add.js', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ items: [{ id: variant.id, quantity: 1 }] }),
    });
    result.rateLimited = isRateLimited(add);
    result.add = { status: add.status, error: add.ok ? null : responseError(add) };
    if (!add.ok) return result;

    const cart = await client.request('/cart.js');
    result.cart = cart.ok ? summarizeCart(cart.json) : null;
    if (!cart.ok) {
      result.rateLimited = result.rateLimited || isRateLimited(cart);
      result.error = `cart.js ${responseError(cart)}`;
      if (result.rateLimited) return result;
    }

    const path = `/cart/shipping_rates.json?${shippingQuery(address)}`;
    let rates = await client.request(path);
    let attempts = 0;
    while (rates.status === 202 && attempts < pollAttempts) {
      attempts += 1;
      await sleep(pollDelayMs);
      rates = await client.request(path);
    }
    result.ratesStatus = rates.status;
    result.rateLimited = result.rateLimited || isRateLimited(rates);
    if (rates.ok && Array.isArray(rates.json?.shipping_rates)) {
      result.rates = rates.json.shipping_rates.map((rate) => ({
        name: String(rate.name || rate.code || ''),
        price: Number(rate.price),
        currency: String(rate.currency || ''),
      }));
    } else {
      result.ratesError = rates.status === 202 ? 'shipping rates still processing after polling' : responseError(rates);
    }
  } catch (error) {
    result.error = String(error?.message || error).slice(0, 200);
  } finally {
    if (!result.rateLimited) {
      try { await client.request('/cart/clear.js', { method: 'POST' }); } catch { /* best effort */ }
    }
  }
  return result;
}

export function snapshotEntry(product, probe) {
  const prices = (product?.variants || []).map((variant) => variant.price).filter(Number.isFinite);
  return {
    title: product?.title || probe?.title || '',
    updatedAt: product?.updatedAt || null,
    minPrice: prices.length ? Math.min(...prices) : null,
    available: (product?.variants || []).some((variant) => variant.available),
    variantCount: (product?.variants || []).length,
    tags: product?.tags || [],
    add: probe?.add || null,
    cart: probe?.cart || null,
    ratesStatus: probe?.ratesStatus ?? null,
    rates: probe?.rates || null,
    ratesError: probe?.ratesError || null,
    rateLimited: Boolean(probe?.rateLimited),
    error: probe?.error || null,
  };
}

export function buildSnapshot({ takenAt, address, products, probes }) {
  const byHandle = new Map((products || []).map((product) => [product.handle, product]));
  const entries = {};
  for (const probe of probes || []) entries[probe.handle] = snapshotEntry(byHandle.get(probe.handle), probe);
  return { takenAt, address: { zip: address?.zip || '', country: address?.country || '', province: address?.province || '' }, products: entries };
}

const money = (value, currency = 'RM') => `${currency === 'MYR' || !currency ? 'RM' : currency} ${(Number(value) / 100).toFixed(2)}`;
const rateText = (rate) => `${rate.name} ${rate.price === 0 ? '免運' : `${rate.currency || 'MYR'} ${rate.price.toFixed(2)}`}`;

/* Human-readable differences between the nightly snapshot entry and the
   probe taken now. Empty array = nothing changed. */
export function diffProbe(previous, current) {
  const changes = [];
  if (!previous) return changes;
  // A throttled run on either side proves nothing about cart or shipping.
  const cartComparable = !previous.rateLimited && !current.rateLimited;
  if (previous.updatedAt && current.updatedAt && previous.updatedAt !== current.updatedAt) {
    changes.push(`商品在快照之後被修改過（Shopify updated_at ${previous.updatedAt} → ${current.updatedAt}）`);
  }
  if (previous.minPrice !== null && current.minPrice !== null && previous.minPrice !== current.minPrice) {
    changes.push(`價格 ${previous.minPrice} → ${current.minPrice}`);
  }
  if (previous.available && !current.available) changes.push('商品從可購買變成不可購買');
  if (!previous.available && current.available) changes.push('商品從不可購買變成可購買');
  if (cartComparable && previous.cart && current.cart && previous.cart.itemCount !== current.cart.itemCount) {
    changes.push(`加 1 件後購物車 ${previous.cart.itemCount} 件 → ${current.cart.itemCount} 件（自動加入的東西變了）`);
  }
  if (cartComparable && previous.cart && current.cart && previous.cart.totalPrice !== current.cart.totalPrice) {
    changes.push(`購物車金額 ${money(previous.cart.totalPrice, previous.cart.currency)} → ${money(current.cart.totalPrice, current.cart.currency)}`);
  }
  if (!cartComparable) return changes;
  const hadRates = Array.isArray(previous.rates);
  const hasRates = Array.isArray(current.rates);
  if (hadRates && !hasRates) changes.push(`運費查詢從正常變成失敗：${current.ratesError || current.error || '未知錯誤'}`);
  if (!hadRates && hasRates) changes.push('運費查詢從失敗恢復正常');
  if (hadRates && hasRates) {
    const before = new Map(previous.rates.map((rate) => [rate.name, rate]));
    const after = new Map(current.rates.map((rate) => [rate.name, rate]));
    const hadFree = previous.rates.some((rate) => rate.price === 0);
    const hasFree = current.rates.some((rate) => rate.price === 0);
    if (hadFree && !hasFree) changes.push('免運費選項消失了');
    if (!hadFree && hasFree) changes.push('新出現免運費選項');
    for (const [name, rate] of before) {
      if (!after.has(name)) changes.push(`運費選項消失：${rateText(rate)}`);
      else if (after.get(name).price !== rate.price) changes.push(`運費變價：${name} ${rate.price.toFixed(2)} → ${after.get(name).price.toFixed(2)}`);
    }
    for (const [name, rate] of after) if (!before.has(name)) changes.push(`新運費選項：${rateText(rate)}`);
    if (previous.rates.length && !current.rates.length) changes.push('運費選項從有變成沒有');
  }
  return changes;
}

/* The verdict is deliberately a short list of rules of thumb; the message
   shows the evidence so the reader can disagree. */
/* The conclusion and the store verdict on the message's second line come from
   this one function. They were computed separately at first, and the test
   caught the result: a conclusion reading "free shipping was switched off"
   above a store line reading "the robot found no store problem". */
function investigationOutcome(results) {
  if (!results.length) return { store: STORE.unknown, text: '沒能鎖定商品：GA4 的頁面標題對不上商品目錄，探測沒跑起來。請自己打開正在跑的廣告落地頁看一眼加購到結帳。' };
  const usable = results.filter((entry) => !entry.probe.rateLimited);
  const throttled = results.filter((entry) => entry.probe.rateLimited);
  if (!usable.length) return { store: STORE.unknown, text: `探測被 Shopify 限流（HTTP 429），${throttled.map((entry) => entry.handle).join('、')} 都沒測到。被限流的是監控自己，不代表店鋪有問題。請自己打開廣告落地頁走一次加購到結帳。` };
  const throttledNote = throttled.length ? `（${throttled.map((entry) => entry.handle).join('、')} 被限流沒測到）` : '';
  const failing = usable.filter((entry) => entry.probe.add?.error || entry.probe.error);
  if (failing.length) return { store: STORE.maybe, text: `最可能：加購本身失敗（${failing.map((entry) => `${entry.handle}: ${entry.probe.add?.error || entry.probe.error}`).join('。')}）。先查商品是否下架/售罄。${throttledNote}` };
  const noRates = usable.filter((entry) => !Array.isArray(entry.probe.rates) || entry.probe.rates.length === 0);
  if (noRates.length) return { store: STORE.maybe, text: `最可能：結帳拿不到運費方案（${noRates.map((entry) => `${entry.handle}: ${entry.probe.ratesError || '沒有任何選項'}`).join('。')}）。先查 Shopify 後台 Settings → Shipping and delivery 的方案與商品所屬 profile。${throttledNote}` };
  const freeGone = usable.filter((entry) => entry.changes.some((change) => change.includes('免運費選項消失')));
  if (freeGone.length) return { store: STORE.maybe, text: `最可能：免運費方案被關掉或改了條件（${freeGone.map((entry) => entry.handle).join('、')}）。這正是 2026-09-15 那次的模式。${throttledNote}` };
  const edited = usable.filter((entry) => entry.changes.some((change) => change.includes('被修改過')));
  if (edited.length) return { store: STORE.maybe, text: `商品在快照之後被後台修改過（${edited.map((entry) => entry.handle).join('、')}），先看那次修改改了什么（價格、庫存、運費 profile、贈品規則）。${throttledNote}` };
  const changed = usable.filter((entry) => entry.changes.length);
  if (changed.length) return { store: '店鋪能買，但有變化', text: `探測到變化（${changed.map((entry) => entry.handle).join('、')}），見下面各條。加購和運費本身仍可用。${throttledNote}` };
  return { store: '機器人沒發現店鋪問題', text: `探測沒發現異常：加購、購物車、運費方案都正常。原因可能在結帳頁本身（付款方式、折扣碼、地址校驗）或流量端（廣告落地頁、GA4 采集），本探測覆蓋不到這些。${throttledNote}` };
}

export function verdict(results) {
  return investigationOutcome(results).text;
}

/* The conclusion comes first. It used to be the last line, so the owner had
   to read every product's cart and shipping detail before learning what any
   of it meant. The detail is all still there, underneath. */
export function investigationAlert({ ruleLabel, address, results, unmatched = [], snapshotTakenAt = null, siteLabel = '', nowMs = Date.now() }) {
  const lines = [
    `結論：${verdict(results)}`,
    `怎么查的：GA4 最近 30 分鐘加購最多的商品頁，各加 1 件試走到運費（郵編 ${address?.zip || '?'}，不進結帳）`,
  ];
  if (!results.length) {
    lines.push(unmatched.length ? `GA4 的頁面標題對不上任何商品：${unmatched.slice(0, 3).join(' | ')}` : 'GA4 最近 30 分鐘沒有回報任何加購頁面');
  }
  results.forEach((entry, index) => {
    const { probe, changes } = entry;
    lines.push(`${index + 1}. ${entry.title || entry.handle}  /products/${entry.handle}${entry.count ? `（加購 ${entry.count}）` : ''}`);
    if (probe.rateLimited) lines.push('   🚫 被 Shopify 限流（429），這個商品沒測到。限流的是監控自己，不是店鋪');
    else if (probe.add?.error) lines.push(`   ❌ 加購失敗：${probe.add.error}`);
    else if (probe.error && !probe.cart) lines.push(`   ❌ 探測失敗：${probe.error}`);
    if (probe.cart) {
      const extra = probe.cart.itemCount - 1;
      lines.push(`   加 1 件 → 購物車 ${probe.cart.itemCount} 件 ${money(probe.cart.totalPrice, probe.cart.currency)}${extra > 0 ? `（自動加入 +${extra}）` : ''}`);
    }
    if (Array.isArray(probe.rates)) {
      lines.push(probe.rates.length ? `   運費：${probe.rates.map(rateText).join(' · ')}` : '   ❌ 運費：沒有任何選項');
    } else if (probe.cart) {
      lines.push(`   ❌ 運費查詢失敗：${probe.ratesError || probe.error || `HTTP ${probe.ratesStatus}`}`);
    }
    if (!snapshotTakenAt) lines.push('   （還沒有快照可比）');
    else if (!entry.hadSnapshot) lines.push(`   （快照 ${snapshotTakenAt.slice(0, 16)} 沒有這個商品）`);
    else if (!changes.length) lines.push(`   與快照（${snapshotTakenAt.slice(0, 16)}）相比無變化`);
    else changes.forEach((change) => lines.push(`   ⚠ ${change}`));
  });
  if (results.length && unmatched.length) lines.push(`對不上商品的頁面：${unmatched.slice(0, 3).join(' | ')}`);
  lines.push('修復由人來做。這條只是線索。');
  return buildAlert({
    level: 'followup',
    title: `排查結果：${ruleLabel || '業務指標異常'}`,
    site: siteLabel,
    store: investigationOutcome(results).store,
    lines,
    atMs: nowMs,
  });
}

export function renderInvestigation(options) {
  return investigationAlert(options).text;
}


/* Which handles the nightly snapshot covers: the site's fixture products
   (the advertised promo, the gift picker, the bundle, the plain product) plus
   whatever GA4 says paid traffic lands on right now. */
export function snapshotHandles(site, adTargets = []) {
  const handles = [];
  const push = (handle) => { const clean = String(handle || '').trim(); if (clean && !handles.includes(clean)) handles.push(clean); };
  for (const target of adTargets) {
    const match = String(target?.landingPath || '').match(/^\/products\/([^/?#]+)/);
    if (match) push(decodeURIComponent(match[1]));
  }
  const fixtures = site?.fixtures || {};
  for (const key of ['detergentPromo', 'giftPickerV3', 'atomicBundle', 'normalV3', 'laundryPdp']) push(fixtures[key]?.handle);
  return handles;
}
