export const assemblyCloudPlan = Object.freeze({
  version: 'backend v0.3.6 bounded assembly query comparison', prefix: 'market-phase-controls-05',
  workerName: 'gaintrace-phase-controls-05', databaseName: 'gaintrace-phase-controls-db-04',
  entry: 'diagnostics/assembly-cloud-entry-05.mjs', sessionFile: '.assembly-cloud-05-session.local.json', configFile: '.assembly-cloud-05-config.local.json',
  mode: 'isolated-phase-probes-only', release: 'gaintrace-assembly-query-v0.3.6-02', lifetimeMs: 1800000,
  requestBytes: 1024, validRequests: 18, boundaryRequests: 4, clientAttemptLimit: 22, totalAttemptLimit: 26,
  seededBusinessJobs: 12, workers: 1, databases: 1, cronCount: 0, retryAllowed: false, redirectsAllowed: false,
  modes: Object.freeze(['control', 'baseline', 'joined']), readinessPath: '/auth-readiness', readinessRequests: 4,
  readinessRequestBytes: 512, readinessOffsetsMs: Object.freeze([0, 5000, 15000, 30000])
});

export function assemblyCloudRequests() {
  const result = [];
  for (let round = 1; round <= 3; round++) {
    const modes = round === 2 ? ['joined', 'baseline', 'control'] : round === 3 ? ['baseline', 'joined', 'control'] : ['control', 'baseline', 'joined'];
    for (const padded of round === 2 ? [true, false] : [false, true]) {
      for (const mode of modes) result.push(Object.freeze({sequence: result.length + 1, mode, padded, round}));
    }
  }
  return Object.freeze(result);
}

export function assemblyRequestBody(sequence) {
  if (!Number.isInteger(sequence) || sequence < 1 || sequence > assemblyCloudPlan.validRequests) throw Error('Fixed assembly slot required');
  return {probe: 'fixed-assembly-query', sequence};
}

export function assemblyCloudAttempts() {
  return [...assemblyCloudRequests().map(selected => ({...selected, kind: 'probe', path: '/phase-probe', authorized: true, body: assemblyRequestBody(selected.sequence), expectedStatus: 200})),
    {kind: 'unauthorized', sequence: 1, path: '/phase-probe', authorized: false, body: assemblyRequestBody(1), expectedStatus: 401},
    {kind: 'wrong-route', sequence: 1, path: '/not-phase-probe', authorized: true, body: assemblyRequestBody(1), expectedStatus: 400},
    {kind: 'oversized-body', sequence: 1, path: '/phase-probe', authorized: true, body: 'x'.repeat(1025), expectedStatus: 400},
    {kind: 'consumed-slot', sequence: 1, mode: 'control', path: '/phase-probe', authorized: true, body: assemblyRequestBody(1), expectedStatus: 409}];
}
