// Only report aggregate evidence from the scheduled main-branch workflow.
// Never send Playwright messages, checkout links or authentication details.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { auditSlots, parseSlot } from './core-shopping-observation.mjs';

export function coreReceipt(result, env, now = Date.now()) {
  const slot = env.MONITOR_SLOT_ID;
  parseSlot(slot);
  const runId = Number(env.GITHUB_RUN_ID);
  if (!Number.isSafeInteger(runId) || runId < 1) throw new Error('Invalid run identity');
  const run = {
    displayTitle: 'core-shopping ' + slot, status: 'completed', databaseId: runId,
    conclusion: env.CORE_STEP_OUTCOME, attempt: Number(env.GITHUB_RUN_ATTEMPT), updatedAt: new Date(now).toISOString(),
  };
  const row = auditSlots({ start: slot, slots: 3, runs: [run], results: new Map([[runId, result]]), now }).rows[0];
  return { slot, runId, status: row.status };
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
