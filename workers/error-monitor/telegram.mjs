import { postMessage } from '../telegram-transport.mjs';
import { getState, setState } from './db.mjs';

export async function sendTelegram(env, text, { silent = false } = {}) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) throw Error('Telegram unconfigured');
  const result = await postMessage(env, {text:String(text),silent});
  if (env.DB && env.PHASE5_DELIVERY === 'ready') {
    const key = 'apgo-my:phase5:direct';
    const previous = await getState(env.DB,key);
    await setState(env.DB,key,{at:Date.now(),status:result.status,receipt:result.id,
      failureAt:result.status==='sent' ? previous?.failureAt : Date.now()});
  }
  if (result.status !== 'sent') throw Error('Telegram delivery ' + result.status);
  return result.id;
}
