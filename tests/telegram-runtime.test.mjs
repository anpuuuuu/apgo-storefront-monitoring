import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

// Run the real send path through workerd's fetch implementation. A plain
// Node mock accepts redirect modes that Workers rejects before any I/O.
test('Workers sends alerts and reports without following redirects or retrying ambiguous sends', async () => {
  const config = readFileSync('workers/error-monitor/wrangler.jsonc', 'utf8');
  const compatibilityDate = /"compatibility_date":\s*"([^"]+)"/.exec(config)[1];
  const entry = `
    import { postMessage } from './workers/error-monitor/notification-delivery.mjs';
    export default {
      async fetch() {
        const results = [];
        const env = { TELEGRAM_BOT_TOKEN: 'offline', TELEGRAM_CHAT_ID: '-123' };
        for (const text of ['urgent', 'daily', 'redirect', 'limited', 'no-receipt']) {
          results.push(await postMessage(env, { text, silent: text !== 'urgent' }));
        }
        return Response.json(results);
      },
    };
  `;
  const bundle = await build({
    stdin: { contents: entry, resolveDir: process.cwd() },
    bundle: true, write: false, format: 'esm', platform: 'browser',
  });
  const hits = [];
  const outboundService = async request => {
    hits.push(request.url);
    if (request.url !== 'https://api.telegram.org/botoffline/sendMessage') return new Response(null, { status: 403 });
    const body = await request.json();
    hits[hits.length - 1] = [body.text, body.disable_notification];
    if (body.text === 'redirect') return Response.redirect('https://deny.invalid/', 307);
    if (body.text === 'limited') return Response.json({ ok: false, parameters: { retry_after: 20 } }, { status: 429 });
    if (body.text === 'no-receipt') return Response.json({ ok: true });
    return Response.json({ ok: true, result: { message_id: 123, chat: { id: -123 } } });
  };
  const worker = new Miniflare(convertV4MiniflareOptions({
    workers: [{ name: 'telegram-test', modules: true, compatibilityDate,
      script: bundle.outputFiles[0].text, outboundService }],
  }));
  try {
    const results = await (await worker.dispatchFetch('https://offline.invalid')).json();
    assert.deepEqual(results.map(r => r.status), ['sent', 'sent', 'uncertain', 'retry', 'uncertain']);
    assert.equal(results[0].id, 123);
    assert.equal(results[0].chatId, -123);
    assert.equal(results[3].delay, 20_000);
    assert.deepEqual(hits, [
      ['urgent', false], ['daily', true], ['redirect', true], ['limited', true], ['no-receipt', true],
    ]);
  } finally {
    await worker.dispose();
  }
});
