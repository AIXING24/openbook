import {createPhaseProbe} from './phase-probe-entry.mjs';
import {phaseProbePlan} from './phase-probe-plan.mjs';
import {phaseRound3Plan as plan} from './phase-round3-plan.mjs';
import {createStageReadiness} from './stage-readiness.mjs';
import {readPhaseAuthEnvironment, phaseAuthStatus, projectPhaseEnvironment} from './phase-auth-status.mjs';
import {phaseVersionHash} from './phase-version-proof.mjs';

export function createRound3Probe(options = {}) {
  const clock = options.clock ?? Date.now, emit = options.onEvent ?? (value => console.log(JSON.stringify(value)));
  return {async fetch(request, environment) {
    const path = new URL(request.url).pathname, rawAttempt = request.headers.get('x-run-attempt');
    const clientAttempt = rawAttempt && /^[1-9][0-9]?$/.test(rawAttempt) && +rawAttempt <= plan.totalAttemptLimit ? +rawAttempt : null;
    const read = readPhaseAuthEnvironment(environment), auth = phaseAuthStatus(request, read.values, clock(), plan);
    const hash = await phaseVersionHash(environment);
    async function invoke() {
      if (path === plan.readinessPath) {
        if (clientAttempt === null || clientAttempt > plan.readinessRequests || request.headers.get('x-auth-sequence') !== String(clientAttempt)) return Response.json({error: 'Fixed readiness attempt required'}, {status: 400});
        return createStageReadiness(plan, {...options, hashVersion: async () => hash}).fetch(request, environment);
      }
      if (!auth.authorized) return Response.json({error: 'Stage authorization required'}, {status: 401, headers: {'cache-control': 'no-store'}});
      if (clientAttempt === null || clientAttempt <= plan.readinessRequests) return Response.json({error: 'Fixed business attempt required'}, {status: 400});
      if (!hash) return Response.json({error: 'Stage version unavailable'}, {status: 503});
      const database = path === '/phase-probe' && request.method === 'POST' ? environment.DB : undefined;
      const projected = projectPhaseEnvironment(read.values, database); projected.PHASE_PROBE_PREFIX = phaseProbePlan.prefix;
      return createPhaseProbe({...options, onEvent: event => emit({...event, clientAttempt})}).fetch(request, projected);
    }
    const response = await invoke(); if (hash) response.headers.set('x-probe-version', hash);
    emit({event: 'gaintrace-stage-invocation', clientAttempt, kind: path === plan.readinessPath ? 'readiness' : 'phase', status: response.status, versionHash: hash});
    return response;
  }};
}

export default createRound3Probe();
