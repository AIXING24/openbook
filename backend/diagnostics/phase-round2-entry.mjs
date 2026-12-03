import {createPhaseProbe} from './phase-probe-entry.mjs';
import {phaseProbePlan} from './phase-probe-plan.mjs';
import {phaseRound2Plan} from './phase-round2-plan.mjs';

export function createRound2Probe(options) {
  const base = createPhaseProbe(options);
  return {async fetch(request, env) {
    if (env.PHASE_PROBE_PREFIX !== phaseRound2Plan.prefix) return Response.json({error: 'Round2 namespace required'}, {status: 401, headers: {'cache-control': 'no-store'}});
    return base.fetch(request, {...env, PHASE_PROBE_PREFIX: phaseProbePlan.prefix});
  }};
}

export default createRound2Probe();
