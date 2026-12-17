/* What the owner reads when the Layer 2 browser journeys fail.

   2026-10-06 the Layer 2 message read, in full:
     journeys failed=1, missing=0; apgo-my-MY-android-chromium-ad-2c393cbeae
     Paid Social /products/pocket-friendly-deals [storefront_failure]: #1
     storefront_failure: Error: [2mexpect( [22m [31mlocator [39m [2m). [22m…
   — test-runner output with terminal colour codes, cut off mid-word, and a
   classification that said the storefront had failed when it had not.

   This prepares the message as data for workflow-failure-notify.mjs, which
   formats and sends it. Layer 2 is never red: its contract checks can fail
   when the theme changes on purpose, as they did that day, so a failure here
   asks for a look rather than an immediate response. The ringing signals for
   "customers cannot buy" are Layer 1, the checkout watch and the order
   heartbeat. */

const DEVICE_WORDS = {
  'android-chromium': '安卓手機',
  'iphone-webkit': 'iPhone',
  'desktop-chromium': '電腦',
  'facebook-android': '安卓手機的 Facebook 內置瀏覽器',
  'instagram-iphone': 'iPhone 的 Instagram 內置瀏覽器',
};

export function deviceWords(device) {
  return DEVICE_WORDS[device] || device || '某臺設備';
}

function journeyLine(result) {
  const sessions = Number(result.advertising?.sessions || 0);
  return `· ${deviceWords(result.device)}：${result.landingPath || '/'}${sessions ? `（廣告落地頁，3 天 ${sessions} 次訪問）` : ''}`;
}

function journeyDetail(result) {
  const last = (result.attempts || []).at(-1);
  return `${result.id} [${result.classification}] ${String(last?.error || '').slice(0, 220)}`;
}

/* Returns the prepared message, or null when there is nothing to say. */
export function layer2Alert({ cancelled = false, planningFailed = false, planError = '', missing = [], failed = [], site = '' } = {}) {
  if (cancelled) return null;

  if (planningFailed) {
    const discovery = String(planError).includes('AD_DISCOVERY_FAILED');
    return {
      level: 'watch',
      title: discovery ? '購物流程測試沒法開始：讀不到廣告頁面' : '購物流程測試沒法開始',
      site,
      store: '這次沒測到',
      lines: [discovery
        ? '測試要先從 GA4 讀出廣告在投哪些頁面，這一步失敗了，所以今天沒有測。店鋪本身仍有第 1 層和結帳探測看著。'
        : '測試在準備階段就出錯了，所以今天沒有測。店鋪本身仍有第 1 層和結帳探測看著。'],
      details: [planError],
    };
  }

  const classes = new Set(failed.map((result) => result.classification));
  const only = (name) => classes.size === 1 && classes.has(name);

  if (!failed.length && missing.length) {
    return {
      level: 'watch',
      title: '購物流程測試有部分沒跑完',
      site,
      store: '這次沒測完整',
      lines: [`有 ${missing.length} 條測試沒有回報結果，可能是測試機器中途出錯。其余的測試都通過了。`],
      details: missing.slice(0, 6),
    };
  }

  if (only('MONITOR_RATE_LIMIT')) {
    return {
      level: 'ignore',
      title: '購物流程測試被 Shopify 限流了',
      site,
      store: '店鋪多半正常',
      lines: ['是 Shopify 在限制測試機器人，不是顧客買不了。明天會再測。'],
      details: failed.map(journeyDetail),
    };
  }

  if (only('MONITOR_ACCESS_CHALLENGE')) {
    return {
      level: 'ignore',
      title: '購物流程測試被網站防護擋住了',
      site,
      store: '店鋪多半正常',
      lines: ['測試機器人被當成可疑流量擋了下來，一般顧客不受影響。明天會再測。'],
      details: failed.map(journeyDetail),
    };
  }

  if (only('TEST_CONFIG_STALE')) {
    return {
      level: 'watch',
      title: '購物流程測試的設定過期了',
      site,
      store: '店鋪多半正常',
      lines: ['測試要找的商品或按鈕在網站上找不到了，通常是活動結束或頁面改版。多半是測試要更新，不是店壞了。', ...failed.slice(0, 4).map(journeyLine)],
      details: failed.map(journeyDetail),
    };
  }

  const shown = failed.slice(0, 4);
  const single = failed.length === 1 ? failed[0] : null;
  return {
    level: 'watch',
    title: single
      ? `${deviceWords(single.device)}上「${single.landingPath || '/'}」的購物測試沒通過`
      : `${failed.length} 條購物流程測試沒通過`,
    site,
    store: '店鋪可能有問題',
    lines: [
      '測試機器人在這些頁面沒走通購物流程，隔一分鐘重試一次也一樣：',
      ...shown.map(journeyLine),
      failed.length > shown.length ? `· 還有 ${failed.length - shown.length} 條，見技術細節` : '',
      '請用手機打開上面的頁面，自己試一次加入購物車。如果你能順利加進去，多半是網站改版後測試沒跟上，告訴我來修測試。',
      missing.length ? `另有 ${missing.length} 條測試沒有回報結果。` : '',
    ],
    details: failed.map(journeyDetail),
  };
}
