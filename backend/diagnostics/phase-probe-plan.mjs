export const phaseProbePlan = Object.freeze({
  version: 'backend v0.3.6 bounded phase cloud preparation',
  prefix: 'market-phase-controls-01', workerName: 'gaintrace-phase-controls-01', databaseName: 'gaintrace-phase-controls-db-01',
  entry: 'diagnostics/phase-probe-entry.mjs', lifetimeMs: 1800000, requestBytes: 1024,
  validRequests: 36, boundaryRequests: 4, clientAttemptLimit: 40, seededBusinessJobs: 18,
  workers: 1, databases: 1, cronCount: 0, redirectsAllowed: false, retryAllowed: false,
  modes: Object.freeze(['control', 'json-result', 'd1-result', 'upload', 'assemble', 'instruments'])
});

export function phaseProbeRequests() {
  const requests = [];
  for (let round = 1; round <= 3; round++) {
    const modes = round === 2 ? [...phaseProbePlan.modes].reverse() : round === 3 ? [...phaseProbePlan.modes.slice(3), ...phaseProbePlan.modes.slice(0, 3)] : phaseProbePlan.modes;
    for (const mode of modes) for (const padded of round === 2 ? [true, false] : [false, true]) requests.push(Object.freeze({sequence: requests.length + 1, mode, padded, round}));
  }
  return Object.freeze(requests);
}

export function fixedPhaseResult(padded) {
  if (typeof padded !== 'boolean') throw Error('Fixed result size required');
  const size = padded ? 4096 : 1024;
  return JSON.stringify({value: 'x'.repeat(size - JSON.stringify({value: ''}).length)});
}

export function phaseProbeRequestBody(sequence) {
  if (!Number.isInteger(sequence) || sequence < 1 || sequence > phaseProbePlan.validRequests) throw Error('Fixed request slot required');
  return {probe: 'fixed-phase-controls', sequence};
}

export function fixedPhaseUploadPart(padded) {
  if (typeof padded !== 'boolean') throw Error('Fixed upload size required');
  const record = {tc: 'usFIXTURE48', state: 'reconciled', unresolved: false, fromDate: '2026-11-01', throughDate: '2026-11-24', sourceUrl: 'https://fixture.invalid/actions'};
  if (padded) {
    record.diagnosticPadding = '';
    record.diagnosticPadding = 'x'.repeat(4096 - JSON.stringify(record).length);
  }
  return Object.freeze({sequence: 102, kind: 'actionChecks', ordinal: 48, text: JSON.stringify(record)});
}
