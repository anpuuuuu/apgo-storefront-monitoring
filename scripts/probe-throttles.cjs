// Observe actual HTTP responses, not the number of retries configured.
// No URL, query, header, product, checkout/session ID or response body leaves
// this module. Each instance belongs to one browser attempt or one product.
const stages = ['home', 'market', 'product', 'add', 'cart', 'read', 'change', 'checkout', 'rates', 'clear', 'other'];
const tag = 'probe_http_429_v1';

function stage(path) {
  const p = path.replace(/^\/[a-z]{2}(?:-[a-z]{2})?(?=\/|$)/i, '') || '/';
  if (p === '/') return 'home';
  if (p === '/localization') return 'market';
  if (/^\/products(?:\/|\.json)/.test(p)) return 'product';
  if (/^\/checkouts?(?:\/|$)/.test(p)) return 'checkout';
  if (p === '/cart') return 'cart';
  if (p === '/cart.js' || p === '/cart.json') return 'read';
  if (/^\/cart\/add(?:\.js|\.json)?$/.test(p)) return 'add';
  if (/^\/cart\/(?:change|update)(?:\.js|\.json)?$/.test(p)) return 'change';
  if (/^\/cart\/(?:async_|prepare_)?shipping_rates/.test(p)) return 'rates';
  if (/^\/cart\/clear(?:\.js|\.json)?$/.test(p)) return 'clear';
  return 'other';
}

function tracker(baseUrl, checkoutPattern) {
  const origin = new URL(baseUrl).origin;
  const allowedCheckout = checkoutPattern && new RegExp(checkoutPattern, 'i');
  const counts = {};
  const pending = new Set();
  let responses = 0;
  function record(url, status, method = 'GET', resource = 'fetch') {
    let parsed;
    try { parsed = new URL(url, origin); } catch { return; }
    if (!Number.isInteger(status) || status < 100 || status > 599) return;
    const key = stage(parsed.pathname);
    if (parsed.origin !== origin && !(key === 'checkout' && parsed.protocol === 'https:'
      && allowedCheckout?.test(parsed.hostname))) return;
    const bucket = ['document', 'xhr', 'fetch'].includes(resource) ? key : 'other';
    responses++;
    const token = method + ':' + bucket;
    const row = counts[bucket];
    if (status === 429) {
      const event = counts[bucket] ??= { hits: 0, recovered: 0 };
      event.hits++;
      pending.add(token);
    } else if (bucket !== 'other' && row && status >= 200 && status < 300 && pending.delete(token)) {
      // One recovery per burst. A later 2xx for the same operation is
      // observable, but it need not be a retry of the exact same request.
      row.recovered++;
    }
  }
  return { record, summary: () => ({ responses, stages: structuredClone(counts) }) };
}

const count = n => Number.isSafeInteger(n) && n >= 0;
function valid(value) {
  if (!count(value?.responses) || !value.stages || typeof value.stages !== 'object' || Array.isArray(value.stages)
    || Object.keys(value).length !== 2) return false;
  let total = 0;
  for (const [name, row] of Object.entries(value.stages)) {
    if (!stages.includes(name) || !count(row?.hits) || !row.hits || !count(row.recovered)
      || row.recovered > row.hits || Object.keys(row).length !== 2) return false;
    total += row.hits + row.recovered;
  }
  return total <= value.responses;
}

function combine(values) {
  if (!values.length || !values.every(valid)) return null;
  const result = { responses: 0, stages: {} };
  for (const value of values) {
    result.responses += value.responses;
    for (const [name, { hits, recovered }] of Object.entries(value.stages)) {
      const row = result.stages[name] ??= { hits: 0, recovered: 0 };
      row.hits += hits;
      row.recovered += recovered;
    }
  }
  return result;
}

function readNotes(notes) {
  // Playwright can repeat a test annotation on its result. Count once.
  const markers = new Set(notes.filter(n => n.type === tag).map(n => n.description));
  if (markers.size !== 1) return null;
  try {
    const data = JSON.parse([...markers][0]);
    return valid(data) ? data : null;
  } catch { return null; }
}

module.exports = { tracker, valid, combine, tag, readNotes };
