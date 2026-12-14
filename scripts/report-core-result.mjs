// Only report aggregate evidence from the scheduled main-branch workflow.
// Never send Playwright messages, checkout links or authentication details.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { resultStatus } from './core-shopping-observation.mjs';

export function coreReceipt(result, env, now = Date.now()) {
  const slot = env.MONITOR_SLOT_ID;
  const start = Date.parse(slot);
  if (!Number.isFinite(start) || new Date(start).toISOString() !== slot || start % 300_000) throw Error('Invalid slot');
  const runId = Number(env.GITHUB_RUN_ID);
  if (!Number.isSafeInteger(runId) || runId < 1) throw new Error('Invalid run identity');
  const run = {
    displayTitle: 'core-shopping ' + slot, status: 'completed', databaseId: runId,
    conclusion: env.CORE_STEP_OUTCOME, attempt: Number(env.GITHUB_RUN_ATTEMPT), updatedAt: new Date(now).toISOString(),
  };
  // The receiving Worker verifies the actual Dispatcher calendar and deadline.
  const row = run.attempt === 1 ? resultStatus(run, result, slot, start, start + 30 * 60_000) : { status: 'duplicate' };
  return { slot, runId, status: row.status,
    ...(row.status === 'storefront_failure' ? { reason: row.detail } : {}),
    ...(row.completeTelemetry ? { hits: row.observed429Responses } : {}),
  };
}

export async function reportResult(result, env, send = fetch) {
  if (env.GITHUB_REF !== 'refs/heads/main' || !env.MONITOR_SLOT_ID) return;
  if (!env.MONITOR_HEARTBEAT_TOKEN) throw new Error('Missing monitor heartbeat credential');
  const endpoint = new URL('/core-result', env.MONITOR_WORKER_URL);
  if (endpoint.protocol !== 'https:') throw new Error('Expected HTTPS monitor URL');
  const body = JSON.stringify(coreReceipt(result, env));
  const response = await send(endpoint, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + env.MONITOR_HEARTBEAT_TOKEN }, body,
  });
  if (!response.ok) throw new Error('Core receipt HTTP ' + response.status);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let result;
  try { result = JSON.parse(readFileSync('artifacts/layer2-result.json', 'utf8')); }
  catch { result = null; }
  await reportResult(result, process.env);
}
