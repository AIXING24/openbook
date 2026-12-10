import {phaseAuthPlan as plan} from './phase-auth-plan.mjs';
import {readPhaseAuthEnvironment, phaseAuthStatus} from './phase-auth-status.mjs';

const reply = (body, status) => Response.json(body, {status, headers: {'cache-control': 'no-store'}});
async function versionHash(environment) {
  try {
    const id = environment.AUTH_VERSION?.id;
    if (typeof id !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(id)) return null;
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(id));
    return Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, '0')).join('');
  } catch {return null;}
}
export function createAuthReadinessProbe({clock = Date.now, onEvent = value => console.log(JSON.stringify(value))} = {}) {
  return {async fetch(request, environment) {
    const read = readPhaseAuthEnvironment(environment);
    if (read.values.PHASE_PROBE_PREFIX !== plan.prefix || read.values.VALIDATION_MODE !== plan.mode || read.values.AUTH_PROBE_RELEASE !== plan.release) return reply({error: 'Isolated auth readiness configuration required'}, 401);
    if (request.method !== 'POST' || new URL(request.url).pathname !== plan.path) return reply({error: 'Fixed auth readiness route required'}, 400);
    let body;
    try {
      const reader = request.body?.getReader();
      if (!reader) return reply({error: 'Fixed auth readiness body required'}, 400);
      const decoder = new TextDecoder('utf-8', {fatal: true});
      let length = 0, text = '';
      try {
        while (true) {
          const part = await reader.read(); if (part.done) break;
          length += part.value.byteLength;
          if (length > plan.requestBytes) {await reader.cancel(); throw Error('Body too large');}
          text += decoder.decode(part.value, {stream: true});
        }
        body = JSON.parse(text + decoder.decode());
      } finally {reader.releaseLock();}
      if (!body || Object.keys(body).sort().join(',') !== 'probe,sequence' || body.probe !== 'fixed-auth-readiness' || !Number.isInteger(body.sequence) || body.sequence < 1 || body.sequence > plan.clientAttemptLimit || request.headers.get('x-auth-sequence') !== String(body.sequence)) throw Error('Fixed sequence required');
    } catch {return reply({error: 'Fixed auth readiness body required'}, 400);}
    const now = clock(), status = phaseAuthStatus(request, read.values, now, plan);
    const result = {schema: 1, sequence: body.sequence, release: plan.release, ready: status.authorized,
      reason: status.reason, checks: status.checks, shape: read.shape, serverNow: Number.isFinite(now) ? now : null,
      versionHash: await versionHash(environment),
      databaseAccessed: false, globalDeploymentReadyProven: false};
    onEvent({event: 'gaintrace-auth-readiness', ...result});
    return reply(result, status.authorized ? 200 : 401);
  }};
}

export default createAuthReadinessProbe();
