import { pathToFileURL } from 'node:url';
import { postMessage } from '../workers/error-monitor/notification-delivery.mjs';
import { d1, site } from './monitor-lib.mjs';

import { getState } from '../workers/error-monitor/db.mjs';
import { snapshot } from '../workers/error-monitor/phase4-preview.mjs';
import { decisions, signals } from '../workers/error-monitor/phase4-policy.mjs';
import { dailyReport } from '../workers/error-monitor/phase4-report.mjs';

// The manual preview has no write path, even when run during the evening cron.
export async function reportPreview(query, now) {
  const db = {
    prepare(sql) {
      if (!/^SELECT\s/i.test(sql.trim()) || sql.includes(';')) throw Error('Expected one read');
      return { bind(...params) {
        return {
          first: async () => (await query(sql, params))[0],
          all: async () => ({ results: await query(sql, params) }),
        };
      }};
    },
  };
  const previous = await getState(db, 'apgo-my:phase5:delivery');
  if (!previous?.open || previous.checkedAt > now) throw Error('Missing or newer journal');
  const data = await snapshot(db, now, true);
  if (data.extrasMissing) throw Error('Report inputs unavailable');
  const {state} = decisions(previous, signals(data, now), now);
  const report = dailyReport(data, state, now);
  const text = report.text.replace('過去 24 小時有', '本期已彙整');
  return { silent:true, text:'【試發】即時預覽，不影響 22:00 正式日報。\n' + text };
}

// A manual rollout probe, not a website incident. Never log Telegram response bodies.
export async function validateCredentials({ env = process.env, request = fetch, query = d1, log = console.log } = {}) {
  for (const name of ['MONITOR_SITE_ID', 'CF_ACCOUNT_ID', 'CF_API_TOKEN', 'TELEGRAM_BOT_TOKEN', 'TELEGRAM_CHAT_ID']) {
    if (!env[name]) throw new Error(`Missing ${name}`);
  }
  try {
    const rows = await query('SELECT 1 AS ok');
    if (Number(rows[0]?.ok) !== 1) throw new Error('Invalid response');
  } catch { throw new Error('Credential validation failed: D1 read probe'); }
  log('D1 authenticated read probe passed. No production state changed.');

  async function api(method, body = {}) {
    let response;
    try {
      response = await request(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
        method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body), signal: AbortSignal.timeout(15000),
      });
    } catch { throw new Error(`Telegram ${method}: request failed`); }
    if (!response.ok) throw new Error(`Telegram ${method}: HTTP ${response.status}`);
    const data = await response.json().catch(() => null);
    if (!data?.ok) throw new Error(`Telegram ${method}: invalid API result`);
    return data.result;
  }
  const bot = await api('getMe');
  if (!bot.is_bot) throw new Error('Telegram identity is not a bot');
  const chat = await api('getChat', { chat_id: env.TELEGRAM_CHAT_ID });
  if (String(chat.id) !== env.TELEGRAM_CHAT_ID || !['group', 'supergroup'].includes(chat.type)) {
    throw new Error('Telegram destination is not the configured monitoring group');
  }
  log('Telegram bot and configured group verified.');
  if (env.DAILY_PREVIEW === 'true') {
    if (env.MONITOR_SITE_ID !== 'apgo-my' || (env.GITHUB_RUN_ATTEMPT && env.GITHUB_RUN_ATTEMPT !== '1'))
      throw Error('Daily preview requires a new APGO MY dispatch');
    let job;
    try { job = await reportPreview(query, Date.now()); }
    catch { throw Error('Daily preview read failed before send'); }
    const receipt = await postMessage(env, job, request);
    if (receipt.status !== 'sent' || String(receipt.chatId) !== env.TELEGRAM_CHAT_ID)
      throw Error('Daily preview unconfirmed. Check the group before any new dispatch.');
    log('Telegram confirmed one silent daily preview to the configured group with a valid message ID.');
    return;
  }
  if (env.SINGLE_DELIVERY === 'true') {
    // Use the same sender as the live Worker. Never retry an ambiguous result.
    const job = {
      text: '[APGO MY] Telegram 通知測試\n這是一次發送測試，無需處理。網站及訂單狀態請以正式監控為準。',
      silent: false,
    };
    const receipt = await postMessage(env, job, request);
    if (receipt.status !== 'sent') throw new Error('Single Telegram test unconfirmed: ' + receipt.status);
    if (String(receipt.chatId) !== env.TELEGRAM_CHAT_ID) throw new Error('Unconfirmed Telegram destination');
    log('Telegram confirmed one labelled Phase 5 test to the configured group.');
    return;
  }
  for (const phase of ['Failure notification delivery', 'Recovery notification delivery']) {
    const message = await api('sendMessage', {
      chat_id: env.TELEGRAM_CHAT_ID,
      text: `[${site.alertLabel || site.name}][MIGRATION TEST / 迁移测试]\n${phase}: test only.\n通知连接测试，不代表网站故障或正式监控恢复。\n${env.RUN_URL || ''}`,
      disable_web_page_preview: true,
    });
    if (!message.message_id || String(message.chat?.id) !== env.TELEGRAM_CHAT_ID) {
      throw new Error('Telegram did not confirm delivery to the configured group');
    }
    log(`${phase} confirmed by Telegram.`);
  }
  log('Credential validation complete; schedules, production heartbeat and Worker code unchanged.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  validateCredentials().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
