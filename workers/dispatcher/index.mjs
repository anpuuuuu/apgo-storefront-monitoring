import { checkDelivery } from '../delivery-health.mjs';
import { sendChecked } from '../telegram-transport.mjs';
import { MONITOR_SITES } from '../site-catalog.generated.mjs';
import { runSchedulerTick } from './scheduler.mjs';
import { coreShoppingLedger, runCoreShoppingTick } from './core-shopping.mjs';
import { buildAlert } from '../alert-format.mjs';

/* A theme was published but the check that should verify it could not be
   started. The storefront may well be fine; what is missing is the evidence. */
export function postDeployFailureAlert(site, deliveryId, error, nowMs = Date.now()) {
  return buildAlert({
    level: 'watch',
    title: '主題更新後的自動檢查沒能啟動',
    site: site?.label || '',
    store: '這次更新沒被檢查',
    lines: ['剛才的主題更新沒有自動跑購物流程測試。有空用手機打開網站，試一次加入購物車，確認更新沒把東西弄壞。'],
    atMs: nowMs,
    details: [`post-deploy dispatch failed · delivery ${deliveryId}`, String(error?.message || error)],
  });
}

/* One scheduler tick failing is the monitor's own plumbing; the next tick is
   five minutes away and a lasting problem shows up as stale monitoring. */
export function tickFailureAlert(error, nowMs = Date.now()) {
  return buildAlert({
    level: 'ignore',
    title: '監控排程這一輪出錯了',
    store: '店鋪不受影響',
    lines: ['5 分鐘後會自動重試。如果一直失敗，會以「部分監控暫時停了」另外通知你。'],
    atMs: nowMs,
    details: [`scheduler tick failed: ${String(error?.message || error)}`],
  });
}

const MAX_BODY_BYTES = 256 * 1024;
const DELIVERY_TTL_SECONDS = 7 * 24 * 60 * 60;
const GITHUB_API = 'https://api.github.com';

export const SOURCE_SITES = new Map(MONITOR_SITES.map((site) => [site.repositoryId, { ...site, siteId: site.id }]));

function responseJson(body, status = 200) {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
}

function base64Url(bytes) {
  const binary = Array.from(bytes, (byte) => String.fromCharCode(byte)).join('');
  return btoa(binary).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function utf8Base64Url(value) {
  return base64Url(new TextEncoder().encode(value));
}

function derLength(length) {
  if (length < 128) return Uint8Array.of(length);
  const bytes = [];
  for (let value = length; value > 0; value >>= 8) bytes.unshift(value & 0xff);
  return Uint8Array.of(0x80 | bytes.length, ...bytes);
}

function der(tag, value) {
  return Uint8Array.of(tag, ...derLength(value.length), ...value);
}

function pkcs1ToPkcs8(pkcs1) {
  const version = Uint8Array.of(0x02, 0x01, 0x00);
  const rsaAlgorithm = Uint8Array.of(
    0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00,
  );
  return der(0x30, Uint8Array.of(...version, ...rsaAlgorithm, ...der(0x04, pkcs1)));
}

function decodePem(pem) {
  const value = String(pem || '').replace(/\\n/g, '\n');
  const isPkcs1 = value.includes('BEGIN RSA PRIVATE KEY');
  const body = value.replace(/-----BEGIN (?:RSA )?PRIVATE KEY-----|-----END (?:RSA )?PRIVATE KEY-----|\s+/g, '');
  if (!body) throw new Error('GitHub App private key is missing or invalid');
  const binary = atob(body);
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  return isPkcs1 ? pkcs1ToPkcs8(bytes) : bytes;
}

export async function verifyWebhookSignature(rawBody, header, secret) {
  const match = /^sha256=([0-9a-f]{64})$/i.exec(String(header || ''));
  if (!match || !secret) return false;
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const actual = new Uint8Array(await crypto.subtle.sign('HMAC', key, rawBody));
  const expected = Uint8Array.from(match[1].match(/.{2}/g), (hex) => Number.parseInt(hex, 16));
  if (actual.length !== expected.length) return false;
  let difference = 0;
  for (let index = 0; index < actual.length; index += 1) difference |= actual[index] ^ expected[index];
  return difference === 0;
}

export function validatePush(payload, eventName) {
  if (eventName !== 'push') return { accepted: false, status: 202, reason: 'ignored event' };
  const repositoryId = String(payload?.repository?.id || '');
  const site = SOURCE_SITES.get(repositoryId);
  if (!site) return { accepted: false, status: 403, reason: 'unknown repository' };
  if (payload?.repository?.full_name !== site.repository) return { accepted: false, status: 403, reason: 'repository identity mismatch' };
  if (payload?.ref !== site.branchRef) return { accepted: false, status: 202, reason: 'ignored ref' };
  if (!/^[0-9a-f]{40}$/i.test(String(payload?.after || ''))) return { accepted: false, status: 400, reason: 'invalid source commit' };
  if (payload.deleted) return { accepted: false, status: 202, reason: 'ignored branch deletion' };
  return { accepted: true, site, repositoryId, sourceSha: payload.after };
}

async function githubAppJwt(env) {
  const appId = String(env.GITHUB_APP_ID || '');
  if (!appId) throw new Error('GITHUB_APP_ID is missing');
  const key = await crypto.subtle.importKey(
    'pkcs8', decodePem(env.GITHUB_APP_PRIVATE_KEY), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign'],
  );
  const now = Math.floor(Date.now() / 1000);
  const header = utf8Base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = utf8Base64Url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: appId }));
  const unsigned = `${header}.${payload}`;
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(unsigned));
  return `${unsigned}.${base64Url(new Uint8Array(signature))}`;
}

function githubHeaders(token) {
  return {
    authorization: `Bearer ${token}`,
    accept: 'application/vnd.github+json',
    'content-type': 'application/json',
    'x-github-api-version': '2022-11-28',
    'user-agent': 'APGO-Storefront-Monitor-Dispatcher/1.0',
  };
}

async function githubJson(url, options) {
  const response = await fetch(url, options);
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`GitHub API ${response.status}: ${body?.message || 'request failed'}`);
  return body;
}

function centralRepository(env) {
  return String(env.CENTRAL_REPOSITORY || 'anpuuuuu/apgo-storefront-monitoring');
}

/* The App is installed on both the Theme and the central repository, so the
   central repository itself resolves the installation for self-dispatch. */
async function installationToken(env, sourceRepository = centralRepository(env)) {
  const jwt = await githubAppJwt(env);
  const installation = await githubJson(`${GITHUB_API}/repos/${sourceRepository}/installation`, {
    headers: githubHeaders(jwt),
  });
  const centralName = centralRepository(env).split('/')[1];
  if (!centralName) throw new Error('CENTRAL_REPOSITORY is invalid');
  const token = await githubJson(`${GITHUB_API}/app/installations/${installation.id}/access_tokens`, {
    method: 'POST',
    headers: githubHeaders(jwt),
    body: JSON.stringify({
      repositories: [centralName],
      permissions: { actions: 'write', contents: 'read', metadata: 'read' },
    }),
  });
  if (!token.token) throw new Error('GitHub installation token response did not contain a token');
  return token.token;
}

async function dispatchWorkflow(env, token, workflowFile, inputs, returnRunDetails = false) {
  const response = await fetch(`${GITHUB_API}/repos/${centralRepository(env)}/actions/workflows/${workflowFile}/dispatches`, {
    method: 'POST',
    headers: githubHeaders(token),
    body: JSON.stringify({ ref: 'main', inputs, ...(returnRunDetails ? { return_run_details: true } : {}) }),
    ...(returnRunDetails ? { signal: AbortSignal.timeout(15_000) } : {}),
  });
  if (returnRunDetails && response.status === 200) return (await response.json()).workflow_run_id;
  if (response.status !== 204) {
    const body = await response.json().catch(() => ({}));
    const error = new Error(`GitHub workflow dispatch HTTP ${response.status}: ${body?.message || 'request failed'}`);
    error.status = response.status;
    const retryAfter = response.headers.get('retry-after');
    error.retryAfterMs = /^\d+$/.test(retryAfter || '') ? Number(retryAfter) * 1_000 : Date.parse(retryAfter || '') - Date.now();
    throw error;
  }
}

async function listWorkflowRuns(env, token, workflowFile) {
  const body = await githubJson(`${GITHUB_API}/repos/${centralRepository(env)}/actions/workflows/${workflowFile}/runs?per_page=15`, {
    headers: githubHeaders(token),
  });
  return body.workflow_runs || [];
}

async function dispatchLayer2(env, push, deliveryId) {
  const token = await installationToken(env, push.site.repository);
  await dispatchWorkflow(env, token, 'site-health-v2.yml', {
    site_id: push.site.siteId,
    cadence: 'post-deploy',
    source_repo: push.site.repository,
    source_repository_id: push.repositoryId,
    source_sha: push.sourceSha,
    delivery_id: deliveryId,
  });
}

async function sendTelegram(env, alert) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return;
  return sendChecked(env,alert.text,alert.silent);
}

async function notifyFailure(env, site, deliveryId, error) {
  await sendTelegram(env, postDeployFailureAlert(site, deliveryId, error));
}

/* A Worker fetching another Worker's workers.dev hostname on the same
   account is blocked by Cloudflare (error 1042), which the first dry-run
   surfaced as `health_unreadable` on every tick. The MONITOR service binding
   calls the error monitor directly; MONITOR_WORKER_URL stays as the fallback
   for local `wrangler dev` without the binding. /health answers 503 with the
   full body while Layer 1 is down, so the body is parsed regardless of status. */
async function fetchMonitorHealth(env) {
  const headers = { 'user-agent': 'APGO-Storefront-Monitor-Dispatcher/1.0' };
  let response;
  if (env.MONITOR && typeof env.MONITOR.fetch === 'function') {
    response = await env.MONITOR.fetch('https://apgo-error-monitor/health', { headers });
  } else {
    const base = String(env.MONITOR_WORKER_URL || '');
    if (!base) throw new Error('MONITOR_WORKER_URL is missing');
    response = await fetch(`${base}/health`, { headers });
  }
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    console.log(JSON.stringify({ event: 'health_unreadable', status: response.status, via: env.MONITOR ? 'binding' : 'url', snippet: text.slice(0, 200) }));
    return null;
  }
}

async function scheduledTick(env, scheduledTime, ctx) {
  if (env.CORE_DB && env.SCHEDULER_ENABLED === 'true' && env.SCHEDULER_DRY_RUN !== 'true') {
    ctx.waitUntil(checkDelivery(env,Date.now()).catch(()=>console.error('delivery_health_check_failed')));
  }
  let tokenPromise;
  const withToken = () => tokenPromise ??= installationToken(env);
  if (env.CORE_SHOPPING_DISPATCH_ENABLED === 'true') {
    const ledger = coreShoppingLedger(env.CORE_DB);
    // Core observation is independent of /health and never enters the
    // existing scheduler's Telegram error path.
    ctx.waitUntil(runCoreShoppingTick(env, scheduledTime, {
      ledger,
      listRuns: async () => listWorkflowRuns(env, await withToken(), 'core-shopping-watch.yml'),
      dispatch: async (inputs) => dispatchWorkflow(env, await withToken(), 'core-shopping-watch.yml', inputs, true),
    }).catch((error) => console.log(JSON.stringify({
      event: 'core_shopping_dispatch', scheduledTime, reason: 'failed', detail: String(error).slice(0, 300),
    }))));
    const tick = new Date(scheduledTime);
    if (env.SCHEDULER_DRY_RUN !== 'true' && tick.getUTCHours() === 0 && tick.getUTCMinutes() === 15) {
      ctx.waitUntil(ledger.prune(scheduledTime).catch((error) => console.log(JSON.stringify({
        event: 'core_shopping_prune_failed', detail: String(error).slice(0, 300),
      }))));
    }
  }
  return runSchedulerTick(env, scheduledTime, {
    sites: MONITOR_SITES,
    fetchHealth: () => fetchMonitorHealth(env),
    listRuns: async (workflow) => listWorkflowRuns(env, await withToken(), workflow),
    dispatch: async (workflow, inputs) => dispatchWorkflow(env, await withToken(), workflow, inputs),
    kvGet: (key) => env.DELIVERIES.get(key),
    kvPut: (key, value, options) => env.DELIVERIES.put(key, value, options),
    // A single scheduler error stays in the run log. Missing monitor
    // heartbeats are grouped by the primary Worker, with independent
    // delivery coverage above.
    notify: (error) => console.error(JSON.stringify({event:'scheduler_failure',reason:error.name})),
  });
}

async function webhook(request, env, ctx) {
  const declared = Number(request.headers.get('content-length') || 0);
  if (declared > MAX_BODY_BYTES) return responseJson({ ok: false, error: 'payload too large' }, 413);
  const rawBody = new Uint8Array(await request.arrayBuffer());
  if (rawBody.byteLength > MAX_BODY_BYTES) return responseJson({ ok: false, error: 'payload too large' }, 413);
  const valid = await verifyWebhookSignature(rawBody, request.headers.get('x-hub-signature-256'), env.GITHUB_WEBHOOK_SECRET);
  if (!valid) return responseJson({ ok: false, error: 'invalid signature' }, 401);

  const deliveryId = String(request.headers.get('x-github-delivery') || '');
  if (!/^[0-9a-f-]{16,80}$/i.test(deliveryId)) return responseJson({ ok: false, error: 'invalid delivery id' }, 400);
  let payload;
  try { payload = JSON.parse(new TextDecoder().decode(rawBody)); }
  catch { return responseJson({ ok: false, error: 'invalid JSON' }, 400); }
  const push = validatePush(payload, request.headers.get('x-github-event'));
  if (!push.accepted) return responseJson({ ok: true, ignored: push.reason }, push.status);

  const dedupeKey = `github-delivery:${deliveryId}`;
  if (await env.DELIVERIES.get(dedupeKey)) return responseJson({ ok: true, duplicate: true }, 202);
  await env.DELIVERIES.put(dedupeKey, 'pending', { expirationTtl: DELIVERY_TTL_SECONDS });
  try {
    await dispatchLayer2(env, push, deliveryId);
    await env.DELIVERIES.put(dedupeKey, 'dispatched', { expirationTtl: DELIVERY_TTL_SECONDS });
    return responseJson({ ok: true, dispatched: true, siteId: push.site.siteId, sourceSha: push.sourceSha }, 202);
  } catch (error) {
    await env.DELIVERIES.delete(dedupeKey);
    ctx.waitUntil(notifyFailure(env, push.site, deliveryId, error));
    return responseJson({ ok: false, error: 'dispatch failed' }, 502);
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/health' && request.method === 'GET') return responseJson({ ok: true, service: 'apgo-monitor-dispatcher' });
    if (url.pathname === '/github/webhook' && request.method === 'POST') return webhook(request, env, ctx);
    return responseJson({ ok: false, error: 'not found' }, 404);
  },

  // SCHEDULER_ENABLED is the rollout gate, like CRON_ENABLED on the error
  // monitor. SCHEDULER_DRY_RUN logs every decision without dispatching.
  async scheduled(controller, env, ctx) {
    if (env.SCHEDULER_ENABLED !== 'true') {
      console.log(JSON.stringify({ event: 'scheduler_skipped', scheduledTime: controller.scheduledTime, reason: 'SCHEDULER_ENABLED is not true' }));
      return;
    }
    ctx.waitUntil(scheduledTick(env, controller.scheduledTime, ctx));
  },
};
