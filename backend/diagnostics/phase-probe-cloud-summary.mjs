import assert from 'node:assert/strict';
import {phaseProbePlan} from './phase-probe-plan.mjs';
import {phaseCloudAttempts, validatedPhaseResponse} from './phase-probe-cloud-control.mjs';
import {assessCpuObservation} from '../market-cpu-repeat.mjs';

const validCount = value => Number.isSafeInteger(value) && value >= 0;
export function summarizePhaseCloudEvidence({preflight, deployment, seed, checks, audit, cpu, cleanup, visible}) {
  assert.equal(preflight.freshIsolation, true);
  assert.equal(deployment.workerName, phaseProbePlan.workerName); assert.equal(deployment.databaseName, phaseProbePlan.databaseName);
  assert.equal(deployment.complete, true); assert.equal(deployment.bindingsVerified, true); assert.equal(deployment.cronCount, 0);
  assert.equal(cleanup.workerName, deployment.workerName); assert.equal(cleanup.databaseName, deployment.databaseName); assert.equal(cleanup.databaseId, deployment.databaseId);
  for (const field of ['complete', 'resourcesRemoved', 'originalSettingsUnchanged', 'algorithmsUnchanged', 'isolatedSecretRemovedWithWorker', 'privateSessionRemoved']) assert.equal(cleanup[field], true);
  assert.deepEqual(cleanup.failures, []); assert.equal(cleanup.originalCronCount, 0);
  assert.equal(checks.prefix, phaseProbePlan.prefix); assert.equal(checks.retryEnabled, false); assert.equal(checks.requestLimit, 40);
  assert.ok(Array.isArray(checks.attempts) && checks.attempts.length > 0 && checks.attempts.length <= 40);
  const planned = phaseCloudAttempts(), passed = [];
  let firstFailure = null;
  for (const [index, attempt] of checks.attempts.entries()) {
    assert.equal(attempt.attempt, index + 1); assert.equal(attempt.sequence, planned[index].sequence); assert.equal(attempt.kind, planned[index].kind);
    assert.ok(firstFailure === null, 'Client continued after failure');
    if (attempt.passed) {
      assert.equal(attempt.mode, planned[index].mode ?? null);
      validatedPhaseResponse(planned[index], {httpStatus: attempt.httpStatus, elapsedMs: attempt.elapsedMs, returnedSequence: attempt.sequence, returnedMode: attempt.mode, stages: attempt.stages, ok: attempt.kind === 'probe'});
      passed.push(attempt);
    } else {assert.equal(attempt.transportOrValidationFailed, true); firstFailure = attempt.attempt;}
  }
  assert.equal(audit.productionTables, 0); assert.ok(validCount(audit.consumedSlots) && audit.consumedSlots <= 36);
  assert.ok(audit.consumedSlots >= passed.filter(attempt => attempt.kind === 'probe').length);
  assert.equal(seed.seededRows, 1024);
  for (const group of [seed.controlApiD1Meta, audit.controlApiD1Meta]) for (const field of ['queries', 'rowsRead', 'rowsWritten']) assert.ok(validCount(group[field]));
  assert.equal(cpu.condition.scriptName, deployment.workerName); assert.equal(cpu.condition.expectedClientRequests, checks.attempts.length);
  assert.ok(cpu.condition.buckets.every(bucket => bucket.dimensions?.scriptName === deployment.workerName));
  const observation = assessCpuObservation(cpu.condition);
  assert.deepEqual(observation, cpu.observation);
  assert.equal(cpu.freeBudgetApproved, false); assert.equal(cpu.individualInvocationCpuProven, false);
  assert.equal(visible.prefix, phaseProbePlan.prefix);
  assert.equal(visible.uniqueInvocationAndApplicationIdMatched, true);
  assert.match(visible.invocation.requestIdHash, /^[a-f0-9]{64}$/);
  assert.equal(visible.application.requestIdHash, visible.invocation.requestIdHash);
  assert.equal(visible.application.event, 'gaintrace-phase-probe'); assert.equal(visible.application.checked, true);
  const selected = passed.find(attempt => attempt.sequence === visible.sequence && attempt.kind === 'probe');
  assert.ok(selected);
  for (const field of ['sequence', 'mode', 'padded', 'round']) assert.equal(visible.application[field], selected[field]);
  assert.equal(visible.invocation.status, selected.httpStatus); assert.equal(visible.invocation.outcome, 'ok');
  assert.deepEqual(visible.application.stages, selected.stages);
  assert.ok(validCount(visible.invocation.cpuDisplayMs) && validCount(visible.invocation.wallDisplayMs));
  assert.equal(visible.integerCpuRoundingKnown, false); assert.equal(visible.secondAttemptRootCauseProven, false);
  assert.ok(Date.parse(visible.timeRange.start) <= Date.parse(cpu.timeRange.start) && Date.parse(visible.timeRange.end) >= Date.parse(cpu.timeRange.end));
  const workerKnown = {sqlStatements: 0, sdkCalls: 0, rowsRead: 0, rowsWritten: 0, resultRowsJsonBytes: 0};
  for (const attempt of passed) for (const counters of Object.values(attempt.stages ?? {})) for (const field of Object.keys(workerKnown)) workerKnown[field] += counters[field];
  const controlKnown = {queries: seed.controlApiD1Meta.queries + audit.controlApiD1Meta.queries, rowsRead: seed.controlApiD1Meta.rowsRead + audit.controlApiD1Meta.rowsRead, rowsWritten: seed.controlApiD1Meta.rowsWritten + audit.controlApiD1Meta.rowsWritten};
  return {
    version: 'backend v0.3.6 partial phase cloud evidence', prefix: phaseProbePlan.prefix,
    clientFlowComplete: checks.complete === true, scopedRunStoppedAfterFailure: firstFailure !== null,
    attemptsCharged: checks.attempts.length, passedRequests: passed.length, firstFailedAttempt: firstFailure,
    failureClassification: firstFailure ? 'transport-or-response-validation; exact category not retained' : null,
    unusedBudgetNotReusable: 40 - checks.attempts.length, namespaceConsumed: true,
    consumedSlots: audit.consumedSlots, leaseReleased: audit.leaseReleased,
    businessPhaseCommitsVerified: audit.originalCommitMatches, observedModes: [...new Set(passed.map(attempt => attempt.mode).filter(Boolean))],
    workerKnownMetadata: workerKnown, controlApiKnownMetadata: controlKnown,
    knownD1MetadataSubtotal: {queries: workerKnown.sqlStatements + controlKnown.queries, rowsRead: workerKnown.rowsRead + controlKnown.rowsRead, rowsWritten: workerKnown.rowsWritten + controlKnown.rowsWritten},
    knownSubtotalIsNotCompleteBillOrAccountUsage: true, failedAttemptCostsUnknown: firstFailure !== null,
    officialCpuObservation: observation, successfulVisibleCpuDisplayMs: visible.invocation.cpuDisplayMs,
    successfulVisibleServerWallDisplayMs: visible.invocation.wallDisplayMs,
    visibleInvocationApplicationMatched: true, visibleReturnedRowsNotInvocationCount: visible.uiReturnedRows,
    exactMicrosecondInvocationAttributionProven: false, secondAttemptReachedWorkerProven: false,
    fullTelemetryCoverageProven: false, rootCauseEstablished: false, freeBudgetApproved: false, scheduledCompletionTested: false,
    resourcesRemoved: true, originalConfigurationUnchanged: true, privateCredentialsRemoved: true, productionChanged: false
  };
}
