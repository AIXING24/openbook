import {createCloudUploadRuntime} from './upload-cloud.mjs';
import {profileUploadDatabase} from './upload-io-profile.mjs';
import {combinedUploadStep, projectUploadStateDatabase} from './upload-io-candidates.mjs';
import {batchedUploadStep} from './assembly-batch.mjs';
import {pairedUploadStep} from './assembly-pair.mjs';

export default {async fetch(request, env) {
  if (env.LOCAL_PROFILE_MODE !== 'isolated-upload-io-only' || !['assembly-read', 'assembly-batch', 'assembly-pair', 'state-projection'].includes(env.LOCAL_IO_CANDIDATE)) return Response.json({error: 'Local synthetic candidate profiling only'}, {status: 404});
  const measured = profileUploadDatabase(env.DB);
  const database = env.LOCAL_IO_CANDIDATE === 'state-projection' ? projectUploadStateDatabase(measured.database) : measured.database;
  const steps = {'assembly-read': combinedUploadStep, 'assembly-batch': batchedUploadStep, 'assembly-pair': pairedUploadStep};
  const cloud = createCloudUploadRuntime(steps[env.LOCAL_IO_CANDIDATE] ? {step: steps[env.LOCAL_IO_CANDIDATE]} : {});
  const response = await cloud.fetch(request, {...env, DB: database});
  const text = await response.text();
  return Response.json({status: response.status, body: JSON.parse(text), database: response.headers.get('x-validation-db') ? JSON.parse(response.headers.get('x-validation-db')) : null, profile: measured.profile});
}};
