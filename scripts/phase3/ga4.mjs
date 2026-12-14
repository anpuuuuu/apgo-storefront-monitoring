import assert from 'node:assert/strict';
import { withLab, at, base, half, hour, cfg, iso } from './lab.mjs';
import { propertyMinuteNow } from '../ga4-anomaly-lib.mjs';
import { shouldNotifyFailure } from '../workflow-failure-notify-lib.mjs';

const stamp = ms => propertyMinuteNow(ms, cfg.ga4.timezone);
const traffic = { page_view: 100, view_item: 40, add_to_cart: 10, begin_checkout: 5, purchase: 2 };
const tracked = 'ga4:realtime:checkout_completion_drop';

function counts(name, t) {
  if (t < base || t >= at(120)) return traffic;
  if (name === 'button') return { ...traffic, add_to_cart: 0, begin_checkout: 0, purchase: 0 };
  if (name === 'ads') return { page_view: 10, view_item: 3 };
  if (name === 'payment') return { ...traffic, purchase: 0 };
  if (name === 'gap' && t === base) return {};
  return traffic;
}

// Exercise the original entrypoint with synthetic GA4 rows and local D1,
// including the real Telegram decision and a mock product catalogue.
async function drill(name, lag) {
  return withLab(async lab => {
    const lagFloor = cfg.ga4.realtime.frontier_margin_minutes;
    const elapsed = lag + lagFloor;
    const previous = name === 'stuck' || name === 'missing' || name === 'http' ? at(-elapsed) : base - half;
    lab.put('ga4:realtime:cursor', { windowStartMs: previous, checkedAt: iso(at(0)) });
    const rows = [];
    for (let t = at(-360); t <= at(180); t += half) {
      for (let day = 0; day <= 28; day++) {
        const when = t - day * 24 * hour;
        const label = stamp(when);
        for (const [k, v] of Object.entries(counts(name, when))) {
          if (v > 0) rows.push({ dimensionValues: [{ value: label }, { value: k }], metricValues: [{ value: String(v) }] });
        }
      }
    }
    lab.ga = body => {
      if (body.minuteRanges) {
        const rows = name === 'gap' ? [{ dimensionValues: [{ value: 'purchase' }, { value: '07' }],
          metricValues: [{ value: '1' }] }] : [];
        return Response.json({ rows, rowCount: rows.length });
      }
      if (name === 'http' && lab.minute < 90) return Response.json({ error: { message: 'fixture' } }, { status: 503 });
      const now = name === 'stuck' && lab.minute < 150 ? 0 : lab.minute;
      const frontier = stamp(at(now - lag));
      if (body.limit === '1') {
        if (name === 'missing' && lab.minute < 90) return Response.json({ rows: [] });
        return Response.json({ rows: [{ dimensionValues: [{ value: frontier }] }] });
      }
      if (body.dimensions?.some(d => d.name === 'unifiedScreenName')) return Response.json({ rows: [] });
      const visible = rows.filter(row => row.dimensionValues[0].value <= frontier);
      return Response.json({ rows: visible, rowCount: visible.length });
    };
    const trouble = ['missing', 'stuck', 'http'].includes(name);
    const runs = [{ status: 'completed', id: 0, conclusion: 'success' }];
    const samples = [];
    for (let min = trouble ? 30 : elapsed; min <= (trouble ? name === 'stuck' ? 150 : 90 : elapsed + 150); min += 30) {
      lab.minute = min;
      if (name === 'payment') lab.put('shopify:checkout-completion', { status: 'unknown', scheduledAt: iso(at(min - 90)) });
      try {
        await lab.runGa();
      } catch (error) {
        if (name !== 'http') throw error;
        assert.match(error.message, /GA4 runReport HTTP 503/);
        const { notify } = shouldNotifyFailure({ runs, currentRunId: min });
        runs.unshift({ id: min, status: 'completed', conclusion: 'failure' });
        samples.push({ min, status: 'HTTP 503', notify });
        continue;
      }
      const { status, detail } = lab.beats.at(-1);
      samples.push({ min, status, judged: detail.batch?.judged || [], missing: detail.batch?.missing || [],
        retry: detail.batch?.retry || [], completion: lab.get(tracked)?.status ?? null });
    }
    return { name, lag, samples, messages: lab.messages, recent: lab.get('ga4:realtime:commerce'),
      rules: lab.logs().filter(e => ['business_alert', 'recovery'].includes(e.kind)).map(e => [e.kind, e.detail.rule]) };
  });
}

export async function analytics() {
  const results = [];
  for (const [name, lag] of [['button', 0], ['button', 180], ['ads', 0], ['payment', 180],
    ['gap', 0], ['stuck', 0], ['missing', 0], ['http', 0]]) results.push(await drill(name, lag));
  return results;
}
