import cloud from './upload-cloud.mjs';
import {profileUploadDatabase} from './upload-io-profile.mjs';

export default {async fetch(request, env) {
  if (env.LOCAL_PROFILE_MODE !== 'isolated-upload-io-only') return Response.json({error: 'Local synthetic profiling only'}, {status: 404});
  const measured = profileUploadDatabase(env.DB);
  const response = await cloud.fetch(request, {...env, DB: measured.database});
  const text = await response.text();
  return Response.json({status: response.status, body: JSON.parse(text), database: response.headers.get('x-validation-db') ? JSON.parse(response.headers.get('x-validation-db')) : null, profile: measured.profile});
}};
