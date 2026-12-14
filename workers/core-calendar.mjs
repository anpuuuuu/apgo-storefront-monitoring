// Read-only. A staggered day exists only if Dispatcher published its ledger.
// Never reconstruct an unobserved 20/25-minute interval from a heartbeat.
export const minute = 60_000, half = 30 * minute, day = 48 * half;
export const prefix = 'apgo-my:core-shopping:';
export const iso = t => new Date(t).toISOString();
export const measured = status => ['passed', 'transient_pass', 'storefront_failure'].includes(status);
export const validStatus = status => measured(status) || ['shopify_429', 'invalid', 'duplicate', 'late'].includes(status);
export const reasons = {
  ADD_CLICK_NO_REQUEST: '按下加購後沒有送出請求',
  ADD_CONFIRMED_EMPTY_CART: '加購成功後購物車仍為空',
  'HTTP_5XX /cart/add.js': '加購服務出錯',
  'HTTP_5XX /cart.js': '購物車服務出錯',
  CHECKOUT_NOT_REACHED: '無法進入結帳頁',
  CHECKOUT_SHELL_STALLED: '結帳頁持續空白或載入中',
  CHECKOUT_TOTAL_MISMATCH: '購物車與結帳金額不符',
  CHECKOUT_TOTAL_UNAVAILABLE: '結帳頁無法讀取總額',
};

export async function readPlans(db, from, now) {
  const key = prefix + 'trial:';
  const result = await db.prepare('SELECT key,value FROM state WHERE key >= ?1 AND key <= ?2 ORDER BY key')
    .bind(key + iso(from - day), key + iso(now)).all();
  return result.results.map(row => ({ ...JSON.parse(row.value), start: Date.parse(row.key.slice(key.length)) }));
}

export function calendar(from, now, plans = []) {
  const slots = [];
  const offset = half / 2;
  const aligned = t => t % half === offset;
  const regular = (a, b) => {
    for (let t = Math.ceil((a - offset) / half) * half + offset; t < b && t <= now; t += half) {
      slots.push({ at: t, end: t + half });
    }
  };
  let cursor = from;
  let uncertain = false;
  for (const { start, slots: times, due } of plans) {
    if (!Number.isSafeInteger(start) || !aligned(start)) throw Error('Invalid core calendar');
    if (start + day <= from || start > now) continue;
    if (!Array.isArray(times) || times[0] !== start || times.length > 72 || !Number.isSafeInteger(due)
        || due > start + day || !times.every((t, i) => Number.isSafeInteger(t)
          && [20,25].includes(((times[i+1] ?? due) - t) / minute))) throw Error('Invalid core plan');
    // Dispatcher advances due by 20 minutes after admitting a slot. With
    // 25 minutes left, due is five minutes before the fixed end, but no
    // further 20-minute slot can fit. The final deadline is the boundary.
    const complete = [20,25].includes((start + day - times.at(-1)) / minute);
    regular(cursor, start);
    for (const [i, at] of times.entries()) {
      if (at < from || at > now) continue;
      const next = times[i+1];
      // At the boundary, wait for the new tick to choose its delay.
      const provisional = !next && !complete;
      slots.push({ at, end: next ?? (complete ? start + day : due), provisional });
    }
    if (!complete && now >= due + 5 * minute) uncertain = true;
    cursor = start + day;
  }
  regular(cursor, now + 1);
  return { slots, uncertain };
}

export function assessSlot({ at, end, provisional }, dispatch, receipt, now) {
  const matched = dispatch?.state === 'accepted' && Number.isSafeInteger(dispatch.runId)
    && dispatch.runId > 0 && receipt?.runId === dispatch.runId;
  const received = Date.parse(receipt?.receivedAt);
  if (matched && (!(received >= at && received <= now) || !validStatus(receipt.status))) {
    return { at, status: 'invalid' };
  }
  if (matched && (!provisional || received < end)) {
    const late = received >= end;
    return { ...receipt, at, status: late ? 'late' : receipt.status };
  }
  if (provisional || now < end) return { at, status: 'pending' };
  const status = !dispatch ? 'no_dispatch_record' : dispatch.state !== 'accepted' ? 'dispatch_unconfirmed' : 'no_result';
  return { at, status };
}
