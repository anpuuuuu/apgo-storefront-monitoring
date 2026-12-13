// Positive GA4 purchase events can contradict a total stop. An absent
// event on its own says nothing about payment success or source health.
export async function sampleRecentCommerce(ga, now = Date.now()) {
  const report = await ga('runRealtimeReport', {
    dimensions: [{ name: 'eventName' }, { name: 'minutesAgo' }],
    metrics: [{ name: 'eventCount' }], minuteRanges: [{ startMinutesAgo: 29, endMinutesAgo: 1 }],
    dimensionFilter: { filter: { fieldName: 'eventName', inListFilter: { values: ['begin_checkout', 'purchase'] } } },
    limit: '100',
  }, { signal: AbortSignal.timeout(8000) });
  const rows = report?.rows;
  if (!Array.isArray(rows) || !rows.length || report.rowCount !== rows.length
    || report.metadata?.subjectToThresholding || report.metadata?.dataLossFromOtherRow) return null;
  let starts = 0, purchases = 0, latest = null;
  for (const row of rows) {
    const [event, ago] = (row.dimensionValues || []).map(v => v.value);
    const n = Number(row.metricValues?.[0]?.value);
    if (!Number.isSafeInteger(n) || n <= 0 || !/^\d{1,2}$/.test(ago) || Number(ago) < 1 || Number(ago) > 29) return null;
    if (event === 'begin_checkout') starts += n;
    else if (event === 'purchase') {
      purchases += n;
      latest = Math.max(latest || 0, Math.floor(now / 60_000) * 60_000 - Number(ago) * 60_000);
    } else return null;
  }
  return { checkedAt: new Date(now).toISOString(), starts, purchases, latest };
}
