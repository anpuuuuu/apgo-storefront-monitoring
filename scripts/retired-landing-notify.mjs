#!/usr/bin/env node
import { sendChecked } from '../workers/telegram-transport.mjs';
import { retiredLandingAlert } from './discover-ad-targets.mjs';

const token = process.env.TELEGRAM_BOT_TOKEN || '';
const chatId = process.env.TELEGRAM_CHAT_ID || '';
let items = [];
try { items = JSON.parse(process.env.RETIRED_TRAFFIC_JSON || '[]'); } catch { items = []; }
if (!items.length) process.exit(0);
if (!token || !chatId) {
  console.log('Telegram is not configured; retired landing traffic notification skipped.');
  process.exit(0);
}

try {
  const alert = retiredLandingAlert(items, process.env.MONITOR_SITE_LABEL || 'APGO');
  await sendChecked(process.env, alert.text, alert.silent);
  console.log(JSON.stringify({ event: 'retired_landing_traffic_notified', count: items.length }));
} catch (error) {
  console.error('::error::Telegram delivery could not be confirmed');
  // Evidence delivery must not turn a healthy storefront batch red.
  console.error(`Retired landing notification failed: ${String(error?.message || error).slice(0, 200)}`);
}
