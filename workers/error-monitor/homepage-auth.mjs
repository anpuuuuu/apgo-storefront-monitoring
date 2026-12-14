// Sign only this one storefront GET. The API/checkout and the customer
// browser must stay unsigned. Never return request credentials as metadata.
const myHome = 'https://apgo.my/';
const day = 86_400_000;

export function homepageIdentity(target, env, now) {
  if (target.siteId !== 'apgo-my' || target.id !== 'apgo-my:homepage' || target.url !== myHome) return {};
  const raw = env.SHOPIFY_WEB_BOT_AUTH_APGO_MY;
  if (!raw) return { crawler: { status: 'missing' } };
  const invalid = { crawler: { status: 'invalid' } };
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return invalid; }
  const { signature, input } = parsed || {};
  if (![signature, input].every(s => typeof s === 'string' && s.length <= 2048 && /^[\x20-\x7e]+$/.test(s))) return invalid;
  const label = /^([a-z][a-z0-9_.*-]*)=:[A-Za-z0-9+/]+={0,2}:$/.exec(signature)?.[1];
  if (!label || !input.startsWith(label + '=("@authority" "signature-agent");')) return invalid;
  const expiresAt = Number(/;expires=(\d{10})(?:;|$)/.exec(input)?.[1]) * 1000;
  const created = Number(/;created=(\d{10})(?:;|$)/.exec(input)?.[1]) * 1000;
  if (!(created <= now && created < expiresAt)) return invalid;
  if (expiresAt <= now) return { crawler: { status: 'expired', expiresAt } };
  return {
    crawler: { status: 'signed', expiresAt },
    headers: { 'signature-agent': '"https://shopify.com"', 'signature-input': input, signature },
  };
}

export function crawlerWarning(crawler, now) {
  if (!crawler) return '';
  if (crawler.status === 'expired' || crawler.expiresAt <= now) return '首頁探測簽章已到期，請在 Shopify 重新建立';
  if (crawler.status === 'rejected') return '首頁簽署請求遭拒，請核對 Shopify 爬蟲授權';
  if (crawler.status !== 'signed') return '首頁探測未使用有效簽章，請核對 Worker 設定';
  if (crawler.expiresAt - now <= 7 * day) {
    const date = new Date(crawler.expiresAt + 8 * 3_600_000).toISOString().slice(0, 16).replace('T',' ');
    return '首頁探測簽章將於 ' + date + ' MYT 到期，請在 Shopify 建立新簽章';
  }
  return '';
}

export async function fetchProbe(target, headers, signal, identity) {
  const options = { headers, redirect: 'follow', signal };
  if (!identity.headers) return fetch(target.url, options);
  const signed = await fetch(target.url, {
    headers: { ...headers, ...identity.headers }, redirect: 'manual', signal,
  });
  // Never forward a signature, even on same-site redirects. For an explicit
  // authorization refusal recheck as an ordinary visitor within the same timer.
  if (signed.status === 401 || signed.status === 403) {
    identity.crawler.status = 'rejected';
    await signed.body?.cancel();
    return fetch(target.url, options);
  }
  if ([301,302,303,307,308].includes(signed.status) && signed.headers.has('location')) {
    const next = new URL(signed.headers.get('location'), target.url);
    if (['https://apgo.my','https://www.apgo.my'].includes(next.origin) && !next.username && !next.password) {
      await signed.body?.cancel();
      return fetch(next.href, options);
    }
  }
  return signed;
}
