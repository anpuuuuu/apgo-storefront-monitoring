import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/* Input windows are disjoint cohorts of checkout starts. Each revision records
   what the source had actually reported at availableAt, not its final totals.
   completed must count only members of that same cohort. */
export function replayCompletion({
  windows,
  windowMinutes = 30,
  maturityMinutes = 45,
  maxFreshnessMinutes = 90,
  minimumStarts = 15,
  baselineRate,
  requiredWindows = 2,
}) {
  const windowMs = windowMinutes * 60_000;
  let streak = 0;
  let previousEnd;
  let active = false;
  const evaluations = [];
  const snapshots = [...windows].sort((a, b) => Date.parse(a.availableAt) - Date.parse(b.availableAt)
    || Date.parse(a.end) - Date.parse(b.end));

  for (const { end, availableAt, started, completed, sourceHealthy = true } of snapshots) {
    const endMs = Date.parse(end);
    const seenMs = Date.parse(availableAt);
    if (!Number.isFinite(endMs) || !Number.isFinite(seenMs)) throw new Error('Invalid cohort timestamps');
    if (seenMs - endMs < maturityMinutes * 60_000 || endMs <= previousEnd) continue;
    if (endMs - previousEnd !== windowMs) streak = 0;
    previousEnd = endMs;

    const usable = sourceHealthy && seenMs - endMs <= maxFreshnessMinutes * 60_000
      && Number.isInteger(started) && Number.isInteger(completed)
      && started >= 0 && completed >= 0 && completed <= started;
    const rate = usable && started > 0 ? completed / started : null;
    const sufficient = usable && started >= minimumStarts && baselineRate > 0 && baselineRate <= 1;
    const abnormal = sufficient && rate < baselineRate * 0.5 && baselineRate - rate >= 0.15;
    streak = abnormal ? streak + 1 : 0;
    const alert = !active && streak >= requiredWindows;
    if (alert) active = true;
    if (sufficient && !abnormal) active = false;
    evaluations.push({ end, availableAt, started, completed, rate,
      status: !usable ? 'unmeasured' : !sufficient ? 'insufficient' : abnormal ? 'abnormal' : 'normal',
      alert });
  }
  return { firstAlertAt: evaluations.find((window) => window.alert)?.availableAt ?? null, evaluations };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.argv[2]) throw new Error('Usage: node scripts/checkout-completion-replay.mjs <cohort-snapshots.json>');
  const input = JSON.parse(readFileSync(process.argv[2], 'utf8'));
  process.stdout.write(`${JSON.stringify(replayCompletion(input), null, 2)}\n`);
}
