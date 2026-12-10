import {phaseProbePlan} from './phase-probe-plan.mjs';

export const phaseRound3Plan = Object.freeze({...phaseProbePlan,
  version: 'backend v0.3.6 ready-gated phase3 candidate', prefix: 'market-phase-controls-03',
  workerName: 'gaintrace-phase-controls-03', databaseName: 'gaintrace-phase-controls-db-03',
  entry: 'diagnostics/phase-round3-entry.mjs', sessionFile: '.phase-round3-session.local.json', configFile: '.phase-round3-config.local.json',
  mode: 'isolated-phase-probes-only', release: 'gaintrace-phase-controls-v0.3.6-03',
  readinessPath: '/auth-readiness', readinessRequests: 4, readinessRequestBytes: 512,
  readinessOffsetsMs: Object.freeze([0, 5000, 15000, 30000]), totalAttemptLimit: 44,
});
