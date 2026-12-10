import {readPhaseAuthEnvironment, phaseAuthStatus} from './phase-auth-status.mjs';
import {phaseVersionHash} from './phase-version-proof.mjs';

const response = (body, status) => Response.json(body, {status, headers: {'cache-control': 'no-store'}});
export function createStageReadiness(plan, {clock = Date.now, onEvent = value => console.log(JSON.stringify(value)), hashVersion = phaseVersionHash} = {}) {
  return {async fetch(request, environment) {
    const read = readPhaseAuthEnvironment(environment);
    if (read.values.PHASE_PROBE_PREFIX !== plan.prefix || read.values.VALIDATION_MODE !== plan.mode || read.values.AUTH_PROBE_RELEASE !== plan.release) return response({error: 'Stage readiness configuration required'}, 401);
    if (request.method !== 'POST' || new URL(request.url).pathname !== plan.readinessPath) return response({error: 'Fixed readiness route required'}, 400);
    let body;
    try {
      const reader = request.body?.getReader(); if (!reader) throw Error('Body required');
      const decoder = new TextDecoder('utf-8', {fatal: true}); let text = '', size = 0;
      try {
        while (true) {const part = await reader.read(); if (part.done) break; size += part.value.byteLength; if (size > plan.readinessRequestBytes) {await reader.cancel(); throw Error('Oversized body');} text += decoder.decode(part.value, {stream: true});}
        body = JSON.parse(text + decoder.decode());
      } finally {reader.releaseLock();}
      if (!body || Object.keys(body).sort().join(',') !== 'probe,sequence' || body.probe !== 'fixed-stage-readiness' || !Number.isInteger(body.sequence) || body.sequence < 1 || body.sequence > plan.readinessRequests || request.headers.get('x-auth-sequence') !== String(body.sequence)) throw Error('Invalid fixed readiness body');
    } catch {return response({error: 'Fixed readiness body required'}, 400);}
    const now = clock(), auth = phaseAuthStatus(request, read.values, now, plan);
    const result = {schema: 1, sequence: body.sequence, release: plan.release, ready: auth.authorized, reason: auth.reason, checks: auth.checks, shape: read.shape,
      serverNow: Number.isFinite(now) ? now : null, versionHash: await hashVersion(environment), databaseAccessed: false, globalDeploymentReadyProven: false};
    onEvent({event: 'gaintrace-stage-readiness', ...result}); return response(result, auth.authorized ? 200 : 401);
  }};
}
