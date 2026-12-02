import {phaseProbePlan, phaseProbeRequests, fixedPhaseResult, fixedPhaseUploadPart} from './phase-probe-plan.mjs';
import {appendDiagnosticUpload} from './evidence-upload.mjs';
import {diagnosticEvidenceStep} from './evidence-shards.mjs';

const requests = phaseProbeRequests(), encoder = new TextEncoder();
const fixedResults = [fixedPhaseResult(false), fixedPhaseResult(true)];
const fixedUploadParts = [fixedPhaseUploadPart(false), fixedPhaseUploadPart(true)];
const fixedResultOverhead = JSON.stringify({value: ''}).length;
const account = 'fixture-alice', fixtureClock = 1000000, fixtureDate = '2026-11-24';
const response = (body, status, headers = {}) => Response.json(body, {status, headers: {'cache-control': 'no-store', ...headers}});

export function countPhaseProbeDatabase(database) {
  let stage = 'admission';
  const stages = {}, owned = new WeakMap();
  function counters() {
    if (!stages[stage]) stages[stage] = {sdkCalls: 0, sqlStatements: 0, resultRowsJsonBytes: 0, rowsRead: 0, rowsWritten: 0, metadataComplete: true};
    return stages[stage];
  }
  function record(results) {
    const current = counters(); current.sdkCalls++; current.sqlStatements += results.length;
    for (const result of results) {
      if (!Array.isArray(result?.results)) throw Error('Probe result shape unavailable');
      current.resultRowsJsonBytes += encoder.encode(JSON.stringify(result.results)).byteLength;
      if (!Number.isSafeInteger(result.meta?.rows_read) || result.meta.rows_read < 0 || !Number.isSafeInteger(result.meta?.rows_written) || result.meta.rows_written < 0) current.metadataComplete = false;
      else {current.rowsRead += result.meta.rows_read; current.rowsWritten += result.meta.rows_written;}
    }
  }
  function wrap(raw) {
    const query = {
      bind(...values) {return wrap(raw.bind(...values));},
      async first() {const result = await raw.all(); record([result]); return result.results[0] ?? null;},
      async all() {const result = await raw.all(); record([result]); return result;},
      async run() {const result = await raw.run(); record([result]); return result;}
    };
    owned.set(query, raw); return query;
  }
  return {stages, setStage(value) {
    if (!['admission', 'business', 'release'].includes(value)) throw Error('Fixed metric stage required');
    stage = value; counters();
  }, database: {prepare(sql) {return wrap(database.prepare(sql));}, async batch(queries) {
    const bound = queries.map(query => owned.get(query));
    if (bound.some(query => !query)) throw Error('Probe batch requires owned statements');
    const results = await database.batch(bound);
    if (!Array.isArray(results) || results.length !== bound.length) throw Error('Incomplete probe batch');
    record(results); return results;
  }}};
}

function authorized(request, env, now) {
  const start = Date.parse(env.VALIDATION_STARTED_AT), expiry = Date.parse(env.VALIDATION_EXPIRES_AT);
  return env.VALIDATION_MODE === 'isolated-phase-probes-only' && env.PHASE_PROBE_PREFIX === phaseProbePlan.prefix &&
    Number.isFinite(start) && Number.isFinite(expiry) && expiry > start && expiry - start <= phaseProbePlan.lifetimeMs && now >= start && now < expiry &&
    /^[a-f0-9]{64}$/.test(env.VALIDATION_TOKEN ?? '') && request.headers.get('authorization') === 'Bearer ' + env.VALIDATION_TOKEN;
}

async function readBody(request) {
  const reader = request.body?.getReader();
  if (!reader) throw Error('Fixed body required');
  const decoder = new TextDecoder('utf-8', {fatal: true});
  let size = 0, text = '';
  try {
    while (true) {
      const part = await reader.read(); if (part.done) break;
      size += part.value.byteLength;
      if (size > phaseProbePlan.requestBytes) {await reader.cancel(); throw Error('Probe body exceeds bound');}
      text += decoder.decode(part.value, {stream: true});
    }
    const body = JSON.parse(text + decoder.decode());
    if (!body || Object.keys(body).sort().join(',') !== 'probe,sequence' || body.probe !== 'fixed-phase-controls' || !Number.isInteger(body.sequence)) throw Error('Fixed body required');
    return body;
  } finally {reader.releaseLock();}
}

async function claim(database, selected, token) {
  const result = await database.batch([
    database.prepare('UPDATE diag_phase_budget SET active_token=? WHERE id=1 AND active_token IS NULL').bind(token),
    database.prepare('UPDATE diag_phase_slots SET used=1,claim_token=? WHERE sequence=? AND mode=? AND padded=? AND used=0 AND EXISTS(SELECT 1 FROM diag_phase_budget WHERE id=1 AND active_token=?) RETURNING job').bind(token, selected.sequence, selected.mode, Number(selected.padded), token),
    database.prepare('UPDATE diag_contexts SET job=(SELECT job FROM diag_phase_slots WHERE claim_token=?),version=(SELECT version FROM diag_jobs WHERE id=(SELECT job FROM diag_phase_slots WHERE claim_token=?)) WHERE account=? AND date=? AND EXISTS(SELECT 1 FROM diag_phase_slots WHERE claim_token=? AND job IS NOT NULL)').bind(token, token, account, fixtureDate, token),
    database.prepare('UPDATE diag_phase_budget SET active_token=NULL WHERE id=1 AND active_token=? AND NOT EXISTS(SELECT 1 FROM diag_phase_slots WHERE claim_token=?)').bind(token, token)
  ]);
  return result[1].results[0] ?? null;
}

async function operation(database, selected, slot) {
  if (selected.mode === 'control') return true;
  if (selected.mode === 'json-result' || selected.mode === 'd1-result') {
    const size = selected.padded ? 4096 : 1024;
    const text = selected.mode === 'json-result' ? fixedResults[Number(selected.padded)] : (await database.prepare('SELECT payload FROM diag_phase_payloads WHERE id=?').bind(selected.padded ? 'padded' : 'ordinary').first())?.payload;
    return typeof text === 'string' && encoder.encode(text).byteLength === size && JSON.parse(text).value.length === size - fixedResultOverhead;
  }
  if (typeof slot.job !== 'string') throw Error('Seeded job required');
  if (selected.mode === 'upload') {
    const part = fixedUploadParts[Number(selected.padded)];
    if (part.kind !== 'actionChecks' || part.sequence !== 102 || part.ordinal !== 48) throw Error('Fixed upload part required');
    return (await appendDiagnosticUpload(database, account, slot.job, part, fixtureClock)).status === 'accepted';
  }
  const result = await diagnosticEvidenceStep(database, account, slot.job, fixtureClock);
  return result.status === 'progress' && result.phase === selected.mode && result.processed === 1 && result.closeConversions === 0;
}

export function createPhaseProbe({clock = Date.now, onEvent = value => console.log(JSON.stringify(value))} = {}) {
  return {async fetch(request, env) {
    if (!authorized(request, env, clock())) return response({error: 'Isolated phase probe authorization required'}, 401);
    if (request.method !== 'POST' || new URL(request.url).pathname !== '/phase-probe') return response({error: 'Fixed probe route required'}, 400);
    let selected;
    try {
      const body = await readBody(request);
      selected = requests.find(entry => entry.sequence === body.sequence);
      if (!selected || request.headers.get('x-probe-sequence') !== String(selected.sequence)) throw Error('Fixed slot required');
    } catch {return response({error: 'Fixed probe body required'}, 400);}
    const counted = countPhaseProbeDatabase(env.DB), database = counted.database, token = crypto.randomUUID();
    let status = 500, checked = false, claimed = false;
    try {
      const slot = await claim(database, selected, token);
      if (!slot) status = 409;
      else {
        claimed = true; counted.setStage('business');
        checked = await operation(database, selected, slot);
        status = checked ? 200 : 503;
      }
    } catch {status = 500;}
    finally {
      if (claimed) {
        counted.setStage('release');
        try {
          const released = await database.prepare('UPDATE diag_phase_budget SET active_token=NULL WHERE id=1 AND active_token=?').bind(token).run();
          if (released.meta?.changes !== 1) {status = 500; checked = false;}
        } catch {status = 500; checked = false;}
      }
    }
    const event = {event: 'gaintrace-phase-probe', sequence: selected.sequence, mode: selected.mode, padded: selected.padded, round: selected.round, status, checked, stages: counted.stages};
    onEvent(event);
    return response({ok: checked && status === 200}, status, {'x-probe-sequence': String(selected.sequence), 'x-probe-mode': selected.mode, 'x-probe-meta': JSON.stringify(counted.stages)});
  }};
}

export default createPhaseProbe();
