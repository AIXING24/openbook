import cloud from './upload-cloud.mjs';
import {projectUploadStateDatabase} from './upload-io-candidates.mjs';

export default {async fetch(request, env) {
  if (env.STATE_AB_VALIDATION !== 'isolated-state-projection-only' || !['baseline', 'state-projection'].includes(env.STATE_AB_MODE)) return Response.json({error: 'Isolated state comparison required'}, {status: 404});
  const sequence = request.headers.get('x-validation-sequence');
  if (!/^[1-9][0-9]{0,3}$/.test(sequence ?? '') || Number(sequence) > 1000) return Response.json({error: 'Bounded comparison sequence required'}, {status: 400});
  const database = env.STATE_AB_MODE === 'state-projection' ? projectUploadStateDatabase(env.DB) : env.DB;
  return cloud.fetch(request, {...env, DB: database});
}};
