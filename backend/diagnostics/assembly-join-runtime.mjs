import {createUploadRuntime} from './upload-runtime.mjs';
import {diagnosticEvidenceStep} from './evidence-shards.mjs';
import {joinedAssemblyStep} from './assembly-join.mjs';
import {countPhaseProbeDatabase} from './phase-probe-entry.mjs';

const baseline = createUploadRuntime({step: diagnosticEvidenceStep});
const joined = createUploadRuntime({step: joinedAssemblyStep});

export default {async fetch(request, env) {
  if (!['baseline', 'joined'].includes(env.ASSEMBLY_QUERY_MODE)) return Response.json({error: 'Local comparison mode required'}, {status: 404});
  const measured = countPhaseProbeDatabase(env.DB); measured.setStage('business');
  const result = await (env.ASSEMBLY_QUERY_MODE === 'joined' ? joined : baseline).fetch(request, {...env, DB: measured.database});
  result.headers.set('x-local-metrics', JSON.stringify(measured.stages.business));
  return result;
}};
