import {assemblyCloudPlan as plan, assemblyCloudRequests} from './version-hash-plan-06.mjs';
import {diagnosticEvidenceStep} from './evidence-shards.mjs';
import {joinedAssemblyStep} from './assembly-join.mjs';
import {countPhaseProbeDatabase} from './phase-probe-entry.mjs';
import {readPhaseAuthEnvironment, phaseAuthStatus} from './phase-auth-status.mjs';
import {createVersionHashPolicy} from './version-hash-cache.mjs';
import {createStageReadiness} from './stage-readiness.mjs';

const requests = assemblyCloudRequests(), account = 'fixture-alice', fixtureDate = '2026-11-24', fixtureClock = 1000000;
const response = (body, status, headers = {}) => Response.json(body, {status, headers: {'cache-control': 'no-store', ...headers}});

async function bodySequence(request) {
  const reader = request.body?.getReader(); if (!reader) throw Error('Fixed body required');
  const decoder = new TextDecoder('utf-8', {fatal: true}); let text = '', bytes = 0;
  try {
    while (true) {
      const part = await reader.read(); if (part.done) break; bytes += part.value.byteLength;
      if (bytes > plan.requestBytes) {await reader.cancel(); throw Error('Fixed body exceeds bound');}
      text += decoder.decode(part.value, {stream: true});
    }
    const body = JSON.parse(text + decoder.decode());
    if (!body || Object.keys(body).sort().join(',') !== 'probe,sequence' || body.probe !== 'fixed-version-hash' || !Number.isInteger(body.sequence)) throw Error('Fixed comparison body required');
    return body.sequence;
  } finally {reader.releaseLock();}
}

async function claim(database, selected, token) {
  const results = await database.batch([
    database.prepare('UPDATE diag_phase_budget SET active_token=? WHERE id=1 AND active_token IS NULL').bind(token),
    database.prepare('UPDATE diag_phase_slots SET used=1,claim_token=? WHERE sequence=? AND mode=? AND padded=? AND used=0 AND EXISTS(SELECT 1 FROM diag_phase_budget WHERE id=1 AND active_token=?) RETURNING job').bind(token, selected.sequence, selected.mode, Number(selected.padded), token),
    database.prepare('UPDATE diag_contexts SET job=(SELECT job FROM diag_phase_slots WHERE claim_token=?),version=(SELECT version FROM diag_jobs WHERE id=(SELECT job FROM diag_phase_slots WHERE claim_token=?)) WHERE account=? AND date=? AND EXISTS(SELECT 1 FROM diag_phase_slots WHERE claim_token=? AND job IS NOT NULL)').bind(token, token, account, fixtureDate, token),
    database.prepare('UPDATE diag_phase_budget SET active_token=NULL WHERE id=1 AND active_token=? AND NOT EXISTS(SELECT 1 FROM diag_phase_slots WHERE claim_token=?)').bind(token, token)
  ]);
  return results[1].results[0] ?? null;
}

export function createAssemblyCloudProbe({clock = Date.now, onEvent = value => console.log(JSON.stringify(value))} = {}) {
  const selectVersionHash = createVersionHashPolicy();
  return {async fetch(request, environment) {
    const path = new URL(request.url).pathname, rawAttempt = request.headers.get('x-run-attempt');
    const clientAttempt = rawAttempt && /^[1-9][0-9]?$/.test(rawAttempt) && Number(rawAttempt) <= plan.totalAttemptLimit ? Number(rawAttempt) : null;
    const auth = phaseAuthStatus(request, readPhaseAuthEnvironment(environment).values, clock(), plan);
    let versionPolicy = 'fresh', hashResult;
    async function invoke() {
      if (path === plan.readinessPath) {
        if (clientAttempt === null || clientAttempt > plan.readinessRequests || request.headers.get('x-auth-sequence') !== String(clientAttempt)) return response({error: 'Fixed readiness attempt required'}, 400);
        hashResult = await selectVersionHash(environment, 'fresh');
        return createStageReadiness(plan, {clock, onEvent, hashVersion: async () => hashResult.hash}).fetch(request, environment);
      }
      if (!auth.authorized) return response({error: 'Comparison authorization required'}, 401);
      if (clientAttempt === null || clientAttempt <= plan.readinessRequests) return response({error: 'Fixed business attempt required'}, 400);
      if (path !== '/phase-probe' || request.method !== 'POST') return response({error: 'Fixed comparison route required'}, 400);
      let selected;
      try {const sequence = await bodySequence(request); selected = requests.find(item => item.sequence === sequence);} catch {return response({error: 'Fixed comparison body required'}, 400);}
      if (!selected || request.headers.get('x-probe-sequence') !== String(selected.sequence)) return response({error: 'Fixed comparison slot required'}, 400);
      const isReplay = clientAttempt === plan.totalAttemptLimit && selected.sequence === 1;
      if (!isReplay && selected.sequence !== clientAttempt - plan.readinessRequests) return response({error: 'Comparison attempt and slot must match'}, 400);
      versionPolicy = isReplay ? 'fresh' : selected.versionPolicy;
      hashResult = await selectVersionHash(environment, versionPolicy);
      if (!hashResult.hash) return response({error: 'Comparison version unavailable'}, 503);
      const counted = countPhaseProbeDatabase(environment.DB), database = counted.database, token = crypto.randomUUID();
      if (isReplay) {
        const slot = await database.prepare('SELECT used FROM diag_phase_slots WHERE sequence=?').bind(selected.sequence).first();
        if (slot?.used !== 1) return response({error: 'Replay requires a consumed slot'}, 400);
      }
      let checked = false, claimed = false, status = 500;
      try {
        const slot = await claim(database, selected, token);
        if (!slot) status = 409;
        else {
          claimed = true; counted.setStage('business');
          if (selected.mode === 'control') checked = true;
          else {
            if (typeof slot.job !== 'string') throw Error('Seeded assembly job required');
            const step = selected.mode === 'joined' ? joinedAssemblyStep : diagnosticEvidenceStep;
            const result = await step(database, account, slot.job, fixtureClock);
            checked = result.status === 'progress' && result.phase === 'assemble' && result.processed === 1 && result.closeConversions === 0;
          }
          status = checked ? 200 : 503;
        }
      } catch {status = 500;}
      finally {
        if (claimed) {
          counted.setStage('release');
          try {const released = await database.prepare('UPDATE diag_phase_budget SET active_token=NULL WHERE id=1 AND active_token=?').bind(token).run(); if (released.meta?.changes !== 1) {status = 500; checked = false;}}
          catch {status = 500; checked = false;}
        }
      }
      onEvent({event: 'gaintrace-phase-probe', clientAttempt, sequence: selected.sequence, mode: selected.mode, padded: selected.padded, round: selected.round, versionPolicy, hashCacheHit: hashResult.cacheHit, status, checked, stages: counted.stages});
      return response({ok: checked && status === 200}, status, {'x-probe-sequence': String(selected.sequence), 'x-probe-mode': selected.mode, 'x-probe-meta': JSON.stringify(counted.stages)});
    }
    const result = await invoke();
    hashResult ??= await selectVersionHash(environment, 'fresh');
    const {hash} = hashResult;
    if (hash) result.headers.set('x-probe-version', hash);
    result.headers.set('x-probe-hash-policy', versionPolicy); result.headers.set('x-probe-cache-hit', String(Number(hashResult.cacheHit)));
    onEvent({event: 'gaintrace-stage-invocation', clientAttempt, kind: path === plan.readinessPath ? 'readiness' : 'phase', status: result.status, versionHash: hash, versionPolicy, hashCacheHit: hashResult.cacheHit});
    return result;
  }};
}

export default createAssemblyCloudProbe();
