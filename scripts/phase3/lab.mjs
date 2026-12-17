// Only used in the standalone Phase 3 process. No production bindings, disk
// database, network pass-through or external notifications. Run serially.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

export const minute = 60_000;
export const hour = 60 * minute;
export const half = hour / 2;
export const base = Date.parse('2026-12-13T10:00:00+08:00');
export const iso = ms => new Date(ms).toISOString();
export const at = minutes => base + minutes * minute;
export const cfg = JSON.parse(readFileSync(new URL('../../config/alerts-config.json', import.meta.url)));
const schema = readFileSync(new URL('../../workers/error-monitor/schema.sql', import.meta.url), 'utf8');

export function laboratory() {
  const sql = new DatabaseSync(':memory:');
  sql.exec(schema);
  const db = {
    prepare(query) {
      const stmt = sql.prepare(query);
      function binding(params) {
        const args = Object.fromEntries(params.map((v, i) => ['?' + (i + 1), v]));
        return {
          run: () => ({ meta: stmt.run(args) }),
          first: () => stmt.get(args),
          all: () => ({ results: stmt.all(args) }),
        };
      }
      return { ...binding([]), bind: (...params) => binding(params) };
    },
    batch: statements => statements.map(s => s.run()),
  };
  const env = { DB: db, PHASE3_NOTIFICATIONS: 'armed', MONITOR_MODE: 'live', ORDERS_MODE: 'armed', TELEGRAM_CHAT_ID: 'test',
    TELEGRAM_BOT_TOKEN: 'test', CHECKOUT_HOURS_TOKEN_APGO_MY: 'offline-only'.repeat(3) };
  const lab = {
    env, sql, minute: 0, messages: [], beats: [], unexpected: [], outputs: [],
    put(key, data) {
      sql.prepare('INSERT OR REPLACE INTO state(key,value) VALUES (?,?)').run('apgo-my:' + key, JSON.stringify(data));
    },
    get(key) {
      const row = sql.prepare('SELECT value FROM state WHERE key=?').get('apgo-my:' + key);
      return row && JSON.parse(row.value);
    },
    logs() {
      return sql.prepare('SELECT layer,kind,detail FROM alert_log ORDER BY id').all().map(r => ({ ...r, detail: JSON.parse(r.detail) }));
    },
    close() { sql.close(); },
  };
  return lab;
}

let seq = 0;
let busy = false;
export async function withLab(callback) {
  if (busy) throw new Error('Phase 3 labs must run serially');
  const lab = laboratory();
  busy = true;
  const old = { fetch, Date, exit: process.exit, log: console.log };
  const exit = Symbol('end of mock CLI');
  const vars = {
    MONITOR_MODE: 'live', MONITOR_SITE_ID: 'apgo-my', GA4_PROPERTY_ID: 'test',
    GOOGLE_OAUTH_ACCESS_TOKEN: 'test', CF_API_TOKEN: 'test', CF_ACCOUNT_ID: 'test',
    MONITOR_HEARTBEAT_TOKEN: 'test', MONITOR_WORKER_URL: 'https://worker.invalid',
    TELEGRAM_BOT_TOKEN: 'test', TELEGRAM_CHAT_ID: 'test', SIMULATE_ZERO: 'false', VALIDATE_GA4: 'false',
    RUN_URL: '', WATCH_DRY_RUN: 'false',
  };
  const saved = Object.fromEntries(Object.keys(vars).map(k => [k, process.env[k]]));
  try {
    Object.assign(process.env, vars);
    globalThis.Date = class extends old.Date {
      constructor(...args) { super(...(args.length ? args : [at(lab.minute)])); }
      static now() { return at(lab.minute); }
    };
    globalThis.fetch = async (url, options = {}) => {
      const { origin, pathname } = new URL(url);
      const json = () => JSON.parse(options.body);
      if (origin === 'https://api.telegram.org' && pathname === '/bottest/sendMessage') {
        const body = json();
        assert.equal(body.chat_id, 'test');
        lab.messages.push({ min: lab.minute, silent: body.disable_notification, title: body.text.split('\n')[0] });
        return Response.json({ ok: true, result:{message_id:lab.messages.length} });
      }
      if (origin === 'https://api.cloudflare.com' && pathname.startsWith('/client/v4/accounts/test/d1/')) {
        const { sql, params } = json();
        const stmt = lab.env.DB.prepare(sql).bind(...params);
        const result = sql.startsWith('SELECT') ? stmt.all() : stmt.run();
        return Response.json({ success: true, result: [result] });
      }
      if (origin === 'https://worker.invalid' && pathname === '/heartbeat') {
        lab.beats.push({ min: lab.minute, ...json() });
        return Response.json({ ok: true });
      }
      if (origin === 'https://worker.invalid' && pathname === '/health') {
        return Response.json({ ok: true, heartbeats: [{ layer: 'layer1', stale: false }] });
      }
      if (origin === 'https://analyticsdata.googleapis.com' && lab.ga) return lab.ga(json());
      if (origin === 'https://apgo.my' && pathname === '/products.json') return Response.json({ products: [] });
      if (origin === 'https://apgo.my' && lab.shop) {
        const response = lab.shop(pathname, options.method || 'GET');
        if (response) return response;
      }
      lab.unexpected.push(pathname);
      throw new Error('No outbound access in Phase 3');
    };
    process.exit = code => { assert.equal(code, 0); throw exit; };
    console.log = line => lab.outputs.push(JSON.parse(line));
    lab.runGa = async () => {
      try { await import('../ga4-anomaly.mjs?drill=' + ++seq); }
      catch (error) { if (error !== exit) throw error; }
    };
    const result = await callback(lab);
    assert.deepEqual(lab.unexpected, [], 'unmapped request during drill');
    return result;
  } finally {
    globalThis.fetch = old.fetch;
    globalThis.Date = old.Date;
    console.log = old.log;
    process.exit = old.exit;
    for (const [k, value] of Object.entries(saved)) {
      if (value == null) delete process.env[k];
      else process.env[k] = value;
    }
    busy = false;
    lab.close();
  }
}
