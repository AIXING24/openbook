import {phaseProbePlan} from './phase-probe-plan.mjs';

export const phaseRound2Plan = Object.freeze({...phaseProbePlan,
  version: 'backend v0.3.6 diagnosed phase round2 candidate', prefix: 'market-phase-controls-02',
  workerName: 'gaintrace-phase-controls-02', databaseName: 'gaintrace-phase-controls-db-02',
  entry: 'diagnostics/phase-round2-entry.mjs', sessionFile: '.phase-round2-session.local.json', configFile: '.phase-round2-config.local.json'
});
