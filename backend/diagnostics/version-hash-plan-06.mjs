export const assemblyCloudPlan = Object.freeze({
  version: 'backend v0.3.6 version hash cloud comparison', prefix: 'market-phase-controls-06',
  workerName: 'gaintrace-phase-controls-06', databaseName: 'gaintrace-phase-controls-db-06',
  entry: 'diagnostics/version-hash-entry-06.mjs', sessionFile: '.version-hash-06-session.local.json', configFile: '.version-hash-06-config.local.json',
  mode: 'isolated-phase-probes-only', release: 'gaintrace-version-hash-v0.3.6-01', lifetimeMs: 1800000,
  requestBytes: 1024, validRequests: 36, boundaryRequests: 4, clientAttemptLimit: 40, totalAttemptLimit: 44,
  seededBusinessJobs: 24, workers: 1, databases: 1, cronCount: 0, retryAllowed: false, redirectsAllowed: false,
  modes: Object.freeze(['control', 'baseline', 'joined']), versionPolicies: Object.freeze(['fresh', 'cached']),
  readinessPath: '/auth-readiness', readinessRequests: 4, readinessRequestBytes: 512,
  readinessOffsetsMs: Object.freeze([0, 5000, 15000, 30000])
});

export function assemblyCloudRequests() {
  const requests = [];
  for (let round = 1; round <= 3; round++) {
    const modes = round === 2 ? ['joined', 'baseline', 'control'] : round === 3 ? ['baseline', 'joined', 'control'] : ['control', 'baseline', 'joined'];
    for (const padded of round === 2 ? [true, false] : [false, true]) for (const mode of modes) {
      const policies = round === 2 || (round === 3 && !padded) ? ['cached', 'fresh'] : ['fresh', 'cached'];
      for (const versionPolicy of policies) requests.push(Object.freeze({sequence: requests.length + 1, mode, padded, round, versionPolicy}));
    }
  }
  return Object.freeze(requests);
}

export function assemblyRequestBody(sequence) {
  if (!Number.isInteger(sequence) || sequence < 1 || sequence > 36) throw Error('Fixed hash comparison slot required');
  return {probe: 'fixed-version-hash', sequence};
}

export function assemblyCloudAttempts() {
  return [...assemblyCloudRequests().map(selected => ({...selected, kind: 'probe', path: '/phase-probe', authorized: true, body: assemblyRequestBody(selected.sequence), expectedStatus: 200})),
    {kind: 'unauthorized', sequence: 1, versionPolicy: 'fresh', path: '/phase-probe', authorized: false, body: assemblyRequestBody(1), expectedStatus: 401},
    {kind: 'wrong-route', sequence: 1, versionPolicy: 'fresh', path: '/not-phase-probe', authorized: true, body: assemblyRequestBody(1), expectedStatus: 400},
    {kind: 'oversized-body', sequence: 1, versionPolicy: 'fresh', path: '/phase-probe', authorized: true, body: 'x'.repeat(1025), expectedStatus: 400},
    {kind: 'consumed-slot', sequence: 1, mode: 'control', versionPolicy: 'fresh', path: '/phase-probe', authorized: true, body: assemblyRequestBody(1), expectedStatus: 409}];
}
