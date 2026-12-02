import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {phaseProbePlan, phaseProbeRequests, phaseProbeRequestBody} from './phase-probe-plan.mjs';
import {assertPairAbOriginal} from './pair-ab-control.mjs';

export const phaseCloudVersion = 'backend v0.3.6 isolated phase cloud verification';
export const phaseCloudHash = value => createHash('sha256').update(typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value)).digest('hex');
export const phaseSessionFile = '.phase-probe-session.local.json';
export const phaseConfigFile = '.wrangler-phase-probe.local.json';

export function assertFreshPhaseCloud(original, files, listed) {
  assertPairAbOriginal(original);
  assert.ok(!files.some(file => file.startsWith(phaseProbePlan.prefix + '-') || [phaseSessionFile, phaseConfigFile].includes(file)));
  assert.ok(listed.workers.some(worker => worker.id === original.name));
  assert.ok(!listed.workers.some(worker => worker.id === phaseProbePlan.workerName));
  assert.ok(!listed.databases.some(database => database.name === phaseProbePlan.databaseName));
}

export function assertPhaseCloudSession(original, session) {
  assertPairAbOriginal(original);
  assert.equal(session.prefix, phaseProbePlan.prefix); assert.equal(session.account, original.account_id);
  assert.equal(session.workerName, phaseProbePlan.workerName); assert.equal(session.databaseName, phaseProbePlan.databaseName);
  assert.match(session.originalSettingsHash, /^[a-f0-9]{64}$/);
  assert.equal(session.freshIsolation, true);
  assert.ok(Number.isInteger(session.attempts) && session.attempts >= 0 && session.attempts <= phaseProbePlan.clientAttemptLimit);
  for (const field of ['databaseCreationAttempted', 'workerCreationAttempted']) assert.equal(typeof session[field], 'boolean');
  const start = Date.parse(session.startedAt), expiry = Date.parse(session.expiresAt);
  assert.ok(Number.isFinite(start) && Number.isFinite(expiry) && expiry > start && expiry - start <= phaseProbePlan.lifetimeMs);
  assert.match(session.validationToken, /^[a-f0-9]{64}$/);
  if (session.databaseId !== null) {
    assert.match(session.databaseId, /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/);
    assert.equal(session.databaseCreationAttempted, true);
    assert.ok(!original.d1_databases.some(binding => binding.database_id === session.databaseId));
  }
  if (session.workerCreationAttempted) assert.ok(session.databaseId);
  return session;
}

export function phaseCloudConfig(original, session) {
  assertPhaseCloudSession(original, session); assert.ok(session.databaseId);
  return {name: phaseProbePlan.workerName, main: phaseProbePlan.entry, account_id: original.account_id,
    compatibility_date: '2026-08-06', workers_dev: true, preview_urls: false,
    vars: {VALIDATION_MODE: 'isolated-phase-probes-only', PHASE_PROBE_PREFIX: phaseProbePlan.prefix, VALIDATION_STARTED_AT: session.startedAt, VALIDATION_EXPIRES_AT: session.expiresAt},
    d1_databases: [{binding: 'DB', database_name: phaseProbePlan.databaseName, database_id: session.databaseId}],
    observability: {enabled: true, head_sampling_rate: 1}, triggers: {crons: []}};
}

export function phaseCloudAttempts() {
  return [...phaseProbeRequests().map(selected => ({...selected, kind: 'probe', path: '/phase-probe', authorized: true, body: phaseProbeRequestBody(selected.sequence), expectedStatus: 200})),
    {kind: 'unauthorized', sequence: 1, path: '/phase-probe', authorized: false, body: phaseProbeRequestBody(1), expectedStatus: 401},
    {kind: 'wrong-route', sequence: 1, path: '/not-phase-probe', authorized: true, body: phaseProbeRequestBody(1), expectedStatus: 400},
    {kind: 'oversized-body', sequence: 1, path: '/phase-probe', authorized: true, body: 'x'.repeat(1025), expectedStatus: 400},
    {kind: 'consumed-slot', sequence: 1, mode: 'control', path: '/phase-probe', authorized: true, body: phaseProbeRequestBody(1), expectedStatus: 409}];
}

const counterFields = ['sdkCalls', 'sqlStatements', 'resultRowsJsonBytes', 'rowsRead', 'rowsWritten'];
export function validatedPhaseResponse(selected, result) {
  assert.equal(result.httpStatus, selected.expectedStatus);
  assert.ok(Number.isFinite(result.elapsedMs) && result.elapsedMs >= 0);
  if (!['probe', 'consumed-slot'].includes(selected.kind)) {assert.equal(result.stages, null); return null;}
  assert.equal(result.returnedSequence, selected.sequence); assert.equal(result.returnedMode, selected.mode);
  assert.equal(result.ok, selected.kind === 'probe');
  assert.ok(result.stages && typeof result.stages === 'object');
  const stages = {};
  for (const [stage, counters] of Object.entries(result.stages)) {
    assert.ok(['admission', 'business', 'release'].includes(stage));
    for (const field of counterFields) assert.ok(Number.isSafeInteger(counters[field]) && counters[field] >= 0);
    assert.equal(counters.metadataComplete, true);
    stages[stage] = Object.fromEntries([...counterFields, 'metadataComplete'].map(field => [field, counters[field]]));
  }
  assert.equal(stages.admission.sdkCalls, 1); assert.equal(stages.admission.sqlStatements, 4);
  if (selected.kind === 'consumed-slot') {assert.equal(stages.business, undefined); assert.equal(stages.release, undefined); return stages;}
  assert.equal(stages.release.sdkCalls, 1); assert.equal(stages.release.sqlStatements, 1);
  assert.equal(stages.business.sdkCalls, {control: 0, 'json-result': 0, 'd1-result': 1, upload: 2, assemble: 7, instruments: 5}[selected.mode]);
  assert.equal(stages.business.sqlStatements, {control: 0, 'json-result': 0, 'd1-result': 1, upload: 4, assemble: 8, instruments: 6}[selected.mode]);
  return stages;
}

export async function runBoundedPhaseClient(session, {invoke, save, clock = Date.now, wait = async () => {}}) {
  assert.equal(session.attempts, 0, 'Consumed cloud client cannot resume');
  const attempts = phaseCloudAttempts(); assert.equal(attempts.length, phaseProbePlan.clientAttemptLimit);
  const report = {version: phaseCloudVersion, prefix: phaseProbePlan.prefix, startedAt: new Date(clock()).toISOString(), attempts: [], complete: false,
    syntheticOnly: true, retryEnabled: false, requestLimit: phaseProbePlan.clientAttemptLimit, byteUnits: 'UTF8 JSON of returned D1 row arrays; not wire or complete SDK envelope',
    cpuMeasured: false, freeBudgetApproved: false, productionChanged: false};
  for (const selected of attempts) {
    assert.ok(session.attempts < phaseProbePlan.clientAttemptLimit && clock() < Date.parse(session.expiresAt));
    const record = {attempt: ++session.attempts, sequence: selected.sequence, kind: selected.kind, mode: selected.mode ?? null,
      padded: selected.padded ?? null, round: selected.round ?? null, startedAt: new Date(clock()).toISOString(), completedAt: null, httpStatus: null, passed: false};
    report.attempts.push(record); await save(report, session);
    try {
      const result = await invoke(selected);
      if (Number.isInteger(result.httpStatus) && result.httpStatus >= 100 && result.httpStatus <= 599) record.httpStatus = result.httpStatus;
      if (Number.isFinite(result.elapsedMs) && result.elapsedMs >= 0) record.elapsedMs = result.elapsedMs;
      record.stages = validatedPhaseResponse(selected, result);
      record.httpStatus = result.httpStatus; record.elapsedMs = result.elapsedMs;
      record.clientWallMs = clock() - Date.parse(record.startedAt);
      if (result.ray) record.rayHash = phaseCloudHash(result.ray);
      record.passed = true;
    } catch {
      record.transportOrValidationFailed = true;
      throw Error('Bounded phase request failed; no retry');
    } finally {record.completedAt = new Date(clock()).toISOString(); report.completedAt = record.completedAt; await save(report, session);}
    await wait();
  }
  report.complete = true; await save(report, session); return report;
}

export async function phaseCloudLifecycle({deploy, execute, audit, observe, cleanup}) {
  try {const session = await deploy(); const checks = await execute(session); await audit(session, checks); await observe(checks); return checks;}
  finally {await cleanup();}
}
