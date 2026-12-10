import assert from 'node:assert/strict';
import {phaseRound2Plan} from './phase-round2-plan.mjs';
import {assessCpuObservation} from '../market-cpu-repeat.mjs';

export function summarizeRound2Cloud(reports) {
  const {preflight, deployment, seed, checks, audit, cleanup, lifecycle, failure} = reports;
  const cpu = [1, 2, 3].map(sample => reports['cpu-sample-' + sample]);
  const sources = [preflight, deployment, seed, checks, audit, cleanup, lifecycle, failure, ...cpu];
  for (const source of sources) {
    assert.equal(source.environment, 'cloud-authorized');
    assert.deepEqual(source.sourceHashes, checks.sourceHashes);
  }
  assert.equal(preflight.freshIsolation, true);
  assert.equal(deployment.workerName, phaseRound2Plan.workerName);
  assert.equal(deployment.databaseName, phaseRound2Plan.databaseName);
  assert.equal(deployment.complete, true);
  assert.equal(deployment.bindingsVerified, true);
  assert.equal(deployment.cronCount, 0);
  assert.equal(seed.seededRows, 1024);
  assert.equal(checks.prefix, phaseRound2Plan.prefix);
  assert.equal(checks.complete, false);
  assert.equal(checks.retryEnabled, false);
  assert.equal(checks.requestLimit, 40);
  assert.equal(checks.attempts.length, 1);
  const attempt = checks.attempts[0];
  assert.equal(attempt.attempt, 1);
  assert.equal(attempt.sequence, 1);
  assert.equal(attempt.mode, 'control');
  assert.equal(attempt.passed, false);
  assert.equal(attempt.httpStatus, 401);
  assert.equal(attempt.transportOrValidationFailed, true);
  assert.equal(attempt.failureDiagnostic.curlExitCode, 0);
  assert.equal(attempt.failureDiagnostic.failureCategory, 'http-unexpected-status');
  assert.equal(attempt.failureDiagnostic.framing, 'complete');
  assert.equal(attempt.failureDiagnostic.bodyFormat, 'json-object');
  assert.equal(attempt.failureDiagnostic.metadataFormat, 'missing');
  assert.equal(audit.consumedSlots, 0);
  assert.equal(audit.originalCommitMatches, 0);
  assert.equal(audit.productionTables, 0);
  assert.equal(audit.leaseReleased, true);
  assert.equal(failure.attempts, 1);
  assert.equal(failure.rootPhase, 'execute');
  assert.equal(lifecycle.firstFailurePhase, 'execute');
  assert.equal(lifecycle.cleanupSucceeded, true);
  assert.equal(lifecycle.cleanupFailurePhase, null);
  assert.equal(lifecycle.reportingFailurePhase, null);
  assert.deepEqual(lifecycle.firstFailureDiagnostic, attempt.failureDiagnostic);
  assert.deepEqual(failure.cleanupResult, Object.fromEntries(Object.entries(cleanup).filter(([key]) => !['version', 'environment', 'sourceHashes'].includes(key))));
  for (const key of ['complete', 'resourcesRemoved', 'originalSettingsUnchanged', 'privateSessionRemoved']) assert.equal(cleanup[key], true);
  assert.equal(cleanup.workerName, deployment.workerName);
  assert.equal(cleanup.databaseName, deployment.databaseName);
  assert.equal(cleanup.databaseId, deployment.databaseId);
  assert.equal(cleanup.originalCronCount, 0);
  assert.deepEqual(cleanup.failures, []);
  const observations = cpu.map(sample => {
    assert.equal(sample.condition.scriptName, deployment.workerName);
    assert.equal(sample.condition.expectedClientRequests, checks.attempts.length);
    assert.ok(sample.condition.buckets.every(bucket => bucket.dimensions.scriptName === deployment.workerName));
    const observation = assessCpuObservation(sample.condition);
    assert.deepEqual(observation, sample.observation);
    assert.equal(sample.freeBudgetApproved, false);
    assert.equal(sample.individualInvocationCpuProven, false);
    return observation;
  });
  const management = {queries: 0, rowsRead: 0, rowsWritten: 0};
  for (const group of [seed.controlApiD1Meta, audit.controlApiD1Meta]) {
    for (const key of Object.keys(management)) {
      assert.ok(Number.isSafeInteger(group[key]) && group[key] >= 0);
      management[key] += group[key];
    }
  }
  return {
    version: 'backend v0.3.6 round2 aborted authorization evidence', prefix: phaseRound2Plan.prefix,
    attemptsCharged: 1, passedRequests: 0, firstFailedAttempt: 1, unusedBudgetNotReusable: 39,
    clientFlowComplete: false, businessPhaseCommitsVerified: 0, consumedSlots: 0, leaseReleased: true,
    failureStage: 'execute', failureDiagnostic: attempt.failureDiagnostic,
    knownManagementD1Metadata: management, workerD1MetadataAvailable: false, subtotalIsNotCompleteBillOrAccountUsage: true,
    clientAttemptWallMs: attempt.clientWallMs, clientTransferMs: attempt.elapsedMs,
    officialCpuObservations: observations, finalOfficialCpuObservation: observations.at(-1),
    cpuObservationCoversBusinessStages: false, individualInvocationAttributionProven: false,
    scheduledCompletionTested: false, rootCauseEstablished: false, freeBudgetApproved: false,
    namespaceConsumed: true, resourcesRemoved: true, originalConfigurationUnchanged: true,
    privateCredentialsRemoved: true, productionChanged: false,
  };
}
