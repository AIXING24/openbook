export const phaseAuthPlan = Object.freeze({
  version: 'backend v0.3.6 auth readiness candidate', prefix: 'market-auth-readiness-01',
  workerName: 'gaintrace-auth-readiness-01', entry: 'diagnostics/phase-auth-entry.mjs',
  mode: 'isolated-auth-readiness-only', release: 'gaintrace-auth-readiness-v0.3.6-01',
  path: '/auth-readiness', lifetimeMs: 600000, requestBytes: 512, clientAttemptLimit: 8,
  workers: 1, databases: 0, cronCount: 0, retryAllowed: false,
  offsetsMs: Object.freeze([0, 5000, 15000, 30000, 60000, 90000, 90000, 90000]),
});

export function authReadinessConfig(account, startedAt) {
  if (!/^[a-f0-9]{32}$/.test(account) || !Number.isFinite(Date.parse(startedAt))) throw Error('Fixed auth readiness configuration required');
  return {name: phaseAuthPlan.workerName, main: phaseAuthPlan.entry, account_id: account,
    compatibility_date: '2026-08-06', workers_dev: true, preview_urls: false,
    vars: {VALIDATION_MODE: phaseAuthPlan.mode, PHASE_PROBE_PREFIX: phaseAuthPlan.prefix,
      AUTH_PROBE_RELEASE: phaseAuthPlan.release, VALIDATION_STARTED_AT: startedAt,
      VALIDATION_EXPIRES_AT: new Date(Date.parse(startedAt) + phaseAuthPlan.lifetimeMs).toISOString()},
    version_metadata: {binding: 'AUTH_VERSION'},
    observability: {enabled: true, head_sampling_rate: 1}, triggers: {crons: []}};
}
