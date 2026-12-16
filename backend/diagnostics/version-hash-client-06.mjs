import assert from 'node:assert/strict';
import {assemblyCloudPlan as plan, assemblyCloudAttempts} from './version-hash-plan-06.mjs';
import {PhaseDiagnosticError} from './phase-client-diagnostics.mjs';
import {unknownPhaseDiagnostic} from './phase-transport-diagnostics.mjs';

export function validatedAssemblyResponse(selected, result) {
  assert.equal(result.httpStatus, selected.expectedStatus);
  assert.ok(Number.isFinite(result.elapsedMs) && result.elapsedMs >= 0);
  if (!['probe', 'consumed-slot'].includes(selected.kind)) {assert.equal(result.stages, null); return null;}
  assert.equal(result.returnedSequence, selected.sequence); assert.equal(result.returnedMode, selected.mode);
  assert.equal(result.ok, selected.kind === 'probe');
  const stages = {};
  assert.ok(result.stages && typeof result.stages === 'object');
  for (const [stage, values] of Object.entries(result.stages)) {
    assert.ok(['admission', 'business', 'release'].includes(stage));
    for (const key of ['sdkCalls', 'sqlStatements', 'resultRowsJsonBytes', 'rowsRead', 'rowsWritten']) assert.ok(Number.isSafeInteger(values[key]) && values[key] >= 0);
    assert.equal(values.metadataComplete, true);
    stages[stage] = Object.fromEntries(['sdkCalls', 'sqlStatements', 'resultRowsJsonBytes', 'rowsRead', 'rowsWritten', 'metadataComplete'].map(key => [key, values[key]]));
  }
  const replay = selected.kind === 'consumed-slot';
  assert.equal(stages.admission.sdkCalls, replay ? 2 : 1);
  assert.equal(stages.admission.sqlStatements, replay ? 5 : 4);
  if (selected.kind === 'consumed-slot') {assert.equal(stages.business, undefined); assert.equal(stages.release, undefined); return stages;}
  assert.equal(stages.release.sdkCalls, 1); assert.equal(stages.release.sqlStatements, 1);
  assert.equal(stages.business.sdkCalls, {control: 0, baseline: 7, joined: 6}[selected.mode]);
  assert.equal(stages.business.sqlStatements, {control: 0, baseline: 8, joined: 7}[selected.mode]);
  return stages;
}

export async function runAssemblyClient(session, {invoke, save, clock = Date.now, wait = async () => {}}) {
  assert.equal(session.attempts, 0, 'Consumed comparison cannot resume');
  const attempts = assemblyCloudAttempts(); assert.equal(attempts.length, plan.clientAttemptLimit);
  const report = {version: plan.version, prefix: plan.prefix, startedAt: new Date(clock()).toISOString(), attempts: [], complete: false,
    syntheticOnly: true, retryEnabled: false, requestLimit: plan.clientAttemptLimit,
    byteUnits: 'UTF8 JSON of returned D1 row arrays; not wire or complete SDK envelope', cpuMeasured: false, freeBudgetApproved: false, productionChanged: false};
  for (const selected of attempts) {
    assert.ok(session.attempts < plan.clientAttemptLimit && clock() < Date.parse(session.expiresAt));
    const record = {attempt: ++session.attempts, sequence: selected.sequence, kind: selected.kind, mode: selected.mode ?? null,
      padded: selected.padded ?? null, round: selected.round ?? null, versionPolicy: selected.versionPolicy, startedAt: new Date(clock()).toISOString(), passed: false};
    report.attempts.push(record); await save(report, session);
    try {
      const result = await invoke(selected);
      record.httpStatus = result.httpStatus; record.elapsedMs = result.elapsedMs;
      if (!result.diagnostics || result.diagnostics.failureCategory) throw new PhaseDiagnosticError(result.diagnostics ?? unknownPhaseDiagnostic());
      record.stages = validatedAssemblyResponse(selected, result);
      record.versionProof = result.versionProof;
      assert.equal(result.versionProof?.versionHash, session.expectedVersionHash);
      assert.equal(result.versionProof?.policy, selected.versionPolicy);
      assert.equal(typeof result.versionProof?.cacheHit, 'boolean');
      if (selected.versionPolicy === 'fresh') assert.equal(result.versionProof.cacheHit, false);
      record.clientWallMs = clock() - Date.parse(record.startedAt); record.passed = true;
    } catch (error) {
      record.transportOrValidationFailed = true;
      record.failureDiagnostic = error instanceof PhaseDiagnosticError ? error.diagnostics : unknownPhaseDiagnostic();
      if (record.failureDiagnostic.httpStatus !== null) record.httpStatus = record.failureDiagnostic.httpStatus;
      record.clientWallMs = clock() - Date.parse(record.startedAt);
      throw new PhaseDiagnosticError(record.failureDiagnostic);
    } finally {record.completedAt = new Date(clock()).toISOString(); report.completedAt = record.completedAt; await save(report, session);}
    await wait();
  }
  report.complete = true; await save(report, session); return report;
}
