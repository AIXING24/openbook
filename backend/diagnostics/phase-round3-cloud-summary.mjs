import assert from 'node:assert/strict';
import {phaseRound3Plan as plan} from './phase-round3-plan.mjs';
import {phaseProbeRequests} from './phase-probe-plan.mjs';
import {assessCpuObservation} from '../market-cpu-repeat.mjs';

const metricKeys = ['sdkCalls', 'sqlStatements', 'resultRowsJsonBytes', 'rowsRead', 'rowsWritten'];

function emptyMetrics() {
  return Object.fromEntries(metricKeys.map(key => [key, 0]));
}

function addMetrics(total, values) {
  assert.equal(values.metadataComplete, true);
  for (const key of metricKeys) {
    assert.ok(Number.isSafeInteger(values[key]) && values[key] >= 0);
    total[key] += values[key];
  }
}

function range(values) {
  assert.ok(values.length > 0 && values.every(value => Number.isFinite(value) && value >= 0));
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return {min: sorted[0], median: sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2, max: sorted.at(-1)};
}

export function summarizeRound3Cloud(reports) {
  const {preflight, deployment, readiness, seed, checks, audit, cleanup, lifecycle} = reports;
  const cpu = [1, 2, 3].map(sample => reports['cpu-sample-' + sample]);
  const telemetry = reports['telemetry-1'];
  for (const source of [preflight, deployment, readiness, seed, checks, audit, cleanup, lifecycle, telemetry, ...cpu]) {
    assert.equal(source.environment, 'cloud-authorized');
    assert.deepEqual(source.sourceHashes, checks.sourceHashes);
  }
  assert.equal(preflight.freshIsolation, true);
  assert.equal(deployment.workerName, plan.workerName);
  assert.equal(deployment.databaseName, plan.databaseName);
  assert.equal(deployment.complete, true);
  assert.equal(deployment.bindingsVerified, true);
  assert.equal(deployment.cronCount, 0);
  assert.equal(seed.seededRows, 1024);
  assert.equal(seed.syntheticOnly, true);
  assert.equal(readiness.prefix, plan.prefix);
  assert.equal(readiness.complete, true);
  assert.equal(readiness.ready, true);
  assert.equal(readiness.databaseAccessed, false);
  assert.equal(readiness.attempts.length, plan.readinessRequests);
  const versionHash = readiness.attempts[0].status.versionHash;
  for (const [index, attempt] of readiness.attempts.entries()) {
    assert.equal(attempt.attempt, index + 1);
    assert.equal(attempt.passed, true);
    assert.equal(attempt.httpStatus, 200);
    assert.equal(attempt.status.ready, true);
    assert.equal(attempt.status.versionMatched, true);
    assert.equal(attempt.status.versionHash, versionHash);
    assert.ok(Object.values(attempt.status.checks).every(value => value === true));
  }
  assert.equal(checks.prefix, plan.prefix);
  assert.equal(checks.complete, true);
  assert.equal(checks.syntheticOnly, true);
  assert.equal(checks.retryEnabled, false);
  assert.equal(checks.requestLimit, plan.clientAttemptLimit);
  assert.equal(checks.attempts.length, plan.clientAttemptLimit);
  assert.equal(checks.productionChanged, false);
  assert.equal(checks.freeBudgetApproved, false);
  const descriptors = phaseProbeRequests();
  const expectedBoundaries = [['unauthorized', 401], ['wrong-route', 400], ['oversized-body', 400], ['consumed-slot', 409]];
  const workerMetrics = emptyMetrics();
  for (const [index, attempt] of checks.attempts.entries()) {
    assert.equal(attempt.attempt, index + 1);
    assert.equal(attempt.passed, true);
    assert.equal(attempt.versionProof.matched, true);
    assert.equal(attempt.versionProof.versionHash, versionHash);
    if (index < descriptors.length) {
      const descriptor = descriptors[index];
      assert.equal(attempt.kind, 'probe');
      assert.equal(attempt.httpStatus, 200);
      for (const key of ['sequence', 'mode', 'padded', 'round']) assert.equal(attempt[key], descriptor[key]);
      assert.deepEqual(Object.keys(attempt.stages).sort(), ['admission', 'business', 'release']);
    } else {
      const [kind, httpStatus] = expectedBoundaries[index - descriptors.length];
      assert.equal(attempt.kind, kind);
      assert.equal(attempt.httpStatus, httpStatus);
    }
    for (const values of Object.values(attempt.stages ?? {})) addMetrics(workerMetrics, values);
  }
  assert.equal(audit.complete, true);
  assert.equal(audit.originalCommitMatches, plan.seededBusinessJobs);
  assert.equal(audit.consumedSlots, plan.validRequests);
  assert.equal(audit.leaseReleased, true);
  assert.equal(audit.productionTables, 0);
  for (const key of ['complete', 'resourcesRemoved', 'originalSettingsUnchanged', 'privateSessionRemoved']) assert.equal(cleanup[key], true);
  for (const key of ['workerName', 'databaseName', 'databaseId']) assert.equal(cleanup[key], deployment[key]);
  assert.equal(cleanup.originalCronCount, 0);
  assert.deepEqual(cleanup.failures, []);
  assert.equal(lifecycle.cleanupSucceeded, true);
  for (const key of ['firstFailurePhase', 'cleanupFailurePhase', 'reportingFailurePhase', 'firstFailureDiagnostic']) assert.equal(lifecycle[key], null);
  const attemptsCharged = readiness.attempts.length + checks.attempts.length;
  const observations = cpu.map(sample => {
    assert.equal(sample.condition.scriptName, plan.workerName);
    assert.equal(sample.condition.expectedClientRequests, attemptsCharged);
    assert.ok(sample.condition.buckets.every(bucket => bucket.dimensions.scriptName === plan.workerName));
    const observation = assessCpuObservation(sample.condition);
    assert.deepEqual(observation, sample.observation);
    assert.equal(sample.individualInvocationCpuProven, false);
    assert.equal(sample.freeBudgetApproved, false);
    return observation;
  });
  assert.equal(telemetry.available, false);
  assert.equal(telemetry.complete, false);
  assert.equal(telemetry.httpStatus, 403);
  assert.equal(telemetry.rawDataWithheld, true);
  const management = {queries: 0, rowsRead: 0, rowsWritten: 0};
  for (const values of [seed.controlApiD1Meta, audit.controlApiD1Meta]) {
    for (const key of Object.keys(management)) {
      assert.ok(Number.isSafeInteger(values[key]) && values[key] >= 0);
      management[key] += values[key];
    }
  }
  const groups = plan.modes.flatMap(mode => [false, true].map(padded => {
    const attempts = checks.attempts.filter(attempt => attempt.kind === 'probe' && attempt.mode === mode && attempt.padded === padded);
    assert.equal(attempts.length, 3);
    const business = emptyMetrics(), total = emptyMetrics();
    for (const attempt of attempts) {
      assert.deepEqual(attempt.stages.business, attempts[0].stages.business);
      addMetrics(business, attempt.stages.business);
      for (const values of Object.values(attempt.stages)) addMetrics(total, values);
    }
    return {mode, padded, samples: attempts.length, perAttemptBusiness: attempts[0].stages.business,
      businessTotals: business, allStageTotals: total, clientWallMs: range(attempts.map(attempt => attempt.clientWallMs)),
      clientTransferMs: range(attempts.map(attempt => attempt.elapsedMs)), cpuAttributionAvailable: false};
  }));
  return {
    version: 'backend v0.3.6 round3 cloud outcome evidence', prefix: plan.prefix,
    attemptsCharged, readinessRequestsPassed: readiness.attempts.length, phaseAndBoundaryRequestsPassed: checks.attempts.length,
    clientFlowComplete: true, businessPhaseCommitsVerified: audit.originalCommitMatches, consumedSlots: audit.consumedSlots,
    leaseReleased: true, versionMatchedAcrossAllRequests: true, groups,
    workerMeasuredD1Totals: workerMetrics, managementD1Totals: management,
    knownD1Subtotal: {sqlResultItems: management.queries + workerMetrics.sqlStatements,
      rowsRead: management.rowsRead + workerMetrics.rowsRead, rowsWritten: management.rowsWritten + workerMetrics.rowsWritten},
    subtotalIsNotCompleteBillOrAccountUsage: true, resultRowsByteUnits: checks.byteUnits,
    phaseClientWindowMs: Date.parse(checks.completedAt) - Date.parse(checks.startedAt),
    allClientWindowMs: Date.parse(checks.completedAt) - Date.parse(readiness.attempts[0].startedAt),
    officialCpuObservations: observations, finalOfficialCpuObservation: observations.at(-1),
    telemetry: {available: false, httpStatus: 403, permissionExpanded: false},
    individualInvocationAttributionProven: false, stageCpuRootCauseEstablished: false,
    scheduledCompletionTested: false, freeBudgetApproved: false, namespaceConsumed: true,
    resourcesRemoved: true, originalConfigurationUnchanged: true, privateCredentialsRemoved: true, productionChanged: false,
  };
}
