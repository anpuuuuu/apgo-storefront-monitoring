// Shared by the Playwright runner and the isolated browser drill.
export function classifyError(error, exitCode) {
  if (exitCode === 0) return 'ok';
  if (/TEST_CONFIG_STALE/.test(error)) return 'TEST_CONFIG_STALE';
  if (/MONITOR_ACCESS_CHALLENGE/.test(error)) return 'MONITOR_ACCESS_CHALLENGE';
  if (/MONITOR_RATE_LIMIT|remained rate limited/i.test(error)) return 'MONITOR_RATE_LIMIT';
  return 'storefront_failure';
}
