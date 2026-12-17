// Only a positive Bot API acknowledgement is a receipt. Do not replay an
// uncertain timeout: the server may already have delivered that message.
export async function postMessage(env, job, send = fetch) {
  let response;
  try {
    response = await send('https://api.telegram.org/bot' + env.TELEGRAM_BOT_TOKEN + '/sendMessage', {
      // Workers only accepts manual or follow. Keep the bot token and
      // message on this origin. A redirect cannot acknowledge delivery.
      method:'POST', redirect:'manual', signal:AbortSignal.timeout(8_000),
      headers:{'content-type':'application/json'},
      body:JSON.stringify({chat_id:env.TELEGRAM_CHAT_ID,text:job.text.slice(0,3900),
        disable_notification:job.silent,disable_web_page_preview:true}),
    });
  } catch { return { status:'uncertain' }; }
  if (response.status >= 300 && response.status < 400) return {status:'uncertain'};
  const body = await response.json().catch(()=>null);
  if (response.ok && body?.ok === true && Number.isSafeInteger(body.result?.message_id) && body.result.message_id > 0)
    return body.result.chat?.id != null && /^-?\d+$/.test(String(env.TELEGRAM_CHAT_ID))
      && String(body.result.chat.id) !== String(env.TELEGRAM_CHAT_ID)
      ? {status:'rejected'} : {status:'sent',id:body.result.message_id,chatId:body.result.chat?.id};
  if (response.status === 429 || body?.error_code === 429)
    return {status:'retry',delay:Math.max(0,Number(body?.parameters?.retry_after)||0)*1000};
  if (response.status >= 500 && body?.ok === false) return {status:'retry'};
  return {status:response.status >= 400 && response.status < 500 ? 'rejected' : 'uncertain'};
}


export async function sendChecked(env, text, silent, send = fetch) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) throw Error('Telegram unconfigured');
  const result = await postMessage(env, {text:String(text),silent:Boolean(silent)}, send);
  if (result.status !== 'sent') throw Error('Telegram delivery ' + result.status);
  console.log(JSON.stringify({ event:'telegram_receipt', receipt:result.id }));
  return result.id;
}
