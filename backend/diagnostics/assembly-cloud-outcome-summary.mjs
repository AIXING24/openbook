import assert from 'node:assert/strict';
import {assemblyCloudPlan as plan, assemblyCloudAttempts} from './assembly-cloud-plan-05.mjs';
import {assessCpuObservation} from '../market-cpu-repeat.mjs';
import {summarizeAssembly05Visible} from './assembly-cloud-visible-summary.mjs';

const keys = ['sdkCalls', 'sqlStatements', 'resultRowsJsonBytes', 'rowsRead', 'rowsWritten'];
const empty = () => Object.fromEntries(keys.map(key => [key, 0]));
function add(total, stage) {
  assert.equal(stage.metadataComplete, true);
  for (const key of keys) {
    assert.ok(Number.isSafeInteger(stage[key]) && stage[key] >= 0);
    total[key] += stage[key];
  }
}

export function summarizeAssembly05Cloud(reports) {
  const {preflight, deployment, readiness, seed, checks, audit, cleanup, lifecycle, dns} = reports;
  const upload = reports['upload-artifact'], telemetry = reports['telemetry-1'];
  const cpus = [1, 2, 3].map(index => reports['cpu-sample-' + index]);
  for (const report of [preflight, deployment, readiness, seed, checks, audit, cleanup, lifecycle, telemetry, ...cpus]) {
    assert.equal(report.environment, 'cloud-authorized');
    assert.deepEqual(report.sourceHashes, checks.sourceHashes);
  }
  for (const report of [dns, upload]) assert.deepEqual(report.sourceHashes, checks.sourceHashes);
  assert.equal(Object.keys(checks.sourceHashes).length, 22);
  assert.ok(Object.values(checks.sourceHashes).every(hash => /^[a-f0-9]{64}$/.test(hash)));
  assert.equal(preflight.freshIsolation, true);
  assert.equal(preflight.cloudResourcesCreated, false);
  assert.equal(preflight.originalCronCount, 0);
  assert.equal(deployment.workerName, plan.workerName);
  assert.equal(deployment.databaseName, plan.databaseName);
  assert.equal(deployment.databaseId, '8fd838b1-d8be-4ef1-b79d-b1a4ebcec244');
  for (const key of ['complete', 'bindingsVerified', 'syntheticOnly']) assert.equal(deployment[key], true);
  assert.equal(deployment.cronCount, 0);
  const recovery = reports['04-recovery'];
  assert.equal(recovery.databaseName, deployment.databaseName);
  assert.equal(recovery.databaseId, 'dc2eb2d4-8c59-4839-81fc-23a541f92e38');
  assert.notEqual(recovery.databaseId, deployment.databaseId);
  assert.equal(recovery.complete, true);
  assert.equal(recovery.resourcesRemoved, true);
  for (const key of ['officialDryRun', 'legacyScriptApi', 'uploadVerified', 'subdomainConfigured']) assert.equal(upload[key], true);
  assert.equal(upload.artifactBytes, 153460);
  assert.equal(upload.artifactHash, 'b1f5ecffe2792aca423dab3d65105c53df97f900ecefd978cdf02983feb27fb3');
  assert.deepEqual(upload.parts, ['metadata', 'assembly-cloud-entry-05.js', 'assembly-cloud-entry-05.js.map']);
  assert.equal(dns.tlsVerified, true);
  assert.ok(dns.observations.some(value => value.ipv4Present && value.dnsStatus === 0));
  assert.equal(seed.seededRows, 332);
  assert.equal(seed.syntheticOnly, true);
  assert.equal(readiness.prefix, plan.prefix);
  assert.equal(readiness.complete, true);
  assert.equal(readiness.ready, true);
  assert.equal(readiness.databaseAccessed, false);
  assert.equal(readiness.attempts.length, 4);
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
  for (const key of ['complete', 'syntheticOnly']) assert.equal(checks[key], true);
  for (const key of ['retryEnabled', 'productionChanged', 'freeBudgetApproved']) assert.equal(checks[key], false);
  assert.equal(checks.requestLimit, 22);
  assert.equal(checks.attempts.length, 22);
  const expected = assemblyCloudAttempts(), worker = empty();
  for (const [index, attempt] of checks.attempts.entries()) {
    assert.equal(attempt.attempt, index + 1);
    assert.equal(attempt.passed, true);
    assert.equal(attempt.kind, expected[index].kind);
    assert.equal(attempt.httpStatus, expected[index].expectedStatus);
    assert.equal(attempt.versionProof.matched, true);
    assert.equal(attempt.versionProof.versionHash, versionHash);
    if (index < plan.validRequests) {
      for (const key of ['sequence', 'mode', 'padded', 'round']) assert.equal(attempt[key], expected[index][key]);
      assert.deepEqual(Object.keys(attempt.stages).sort(), ['admission', 'business', 'release']);
    }
    for (const stage of Object.values(attempt.stages ?? {})) add(worker, stage);
  }
  assert.equal(audit.complete, true);
  assert.equal(audit.originalCommitMatches, 12);
  assert.equal(audit.consumedSlots, 18);
  assert.equal(audit.leaseReleased, true);
  assert.equal(audit.productionTables, 0);
  for (const key of ['complete', 'resourcesRemoved', 'originalSettingsUnchanged', 'privateSessionRemoved']) assert.equal(cleanup[key], true);
  for (const key of ['workerName', 'databaseName', 'databaseId']) assert.equal(cleanup[key], deployment[key]);
  assert.equal(cleanup.originalCronCount, 0);
  assert.deepEqual(cleanup.failures, []);
  assert.equal(lifecycle.cleanupSucceeded, true);
  for (const key of ['firstFailurePhase', 'cleanupFailurePhase', 'reportingFailurePhase', 'firstFailureDiagnostic']) assert.equal(lifecycle[key], null);
  const observations = cpus.map(cpu => {
    assert.equal(cpu.condition.scriptName, plan.workerName);
    assert.equal(cpu.condition.expectedClientRequests, 26);
    assert.ok(cpu.condition.buckets.every(bucket => bucket.dimensions.scriptName === plan.workerName));
    const measured = assessCpuObservation(cpu.condition);
    assert.deepEqual(cpu.observation, measured);
    assert.equal(cpu.freeBudgetApproved, false);
    assert.equal(cpu.rootCauseEstablished, false);
    return measured;
  });
  assert.equal(observations.at(-1).countsMatched, true);
  assert.equal(observations.at(-1).observedErrors, 0);
  assert.equal(telemetry.available, false);
  assert.equal(telemetry.complete, false);
  assert.equal(telemetry.httpStatus, 403);
  assert.equal(telemetry.rawDataWithheld, true);
  const visible = summarizeAssembly05Visible(reports['visible-calls'], checks, readiness, cpus.at(-1));
  const paired = [false, true].map(padded => ({padded, pairs: [1, 2, 3].map(round => {
    const selected = mode => visible.calls.find(call => call.kind === 'probe' && call.mode === mode && call.padded === padded && call.round === round);
    const baseline = selected('baseline'), joined = selected('joined');
    return {round, baselineClientAttempt: baseline.clientAttempt, joinedClientAttempt: joined.clientAttempt,
      baselineVisibleCpuMs: baseline.cpuTimeMs, joinedVisibleCpuMs: joined.cpuTimeMs,
      joinedMinusBaselineDisplayMs: joined.cpuTimeMs - baseline.cpuTimeMs};
  })}));
  const management = {queries: 0, rowsRead: 0, rowsWritten: 0};
  for (const values of [seed.controlApiD1Meta, audit.controlApiD1Meta]) for (const key of Object.keys(management)) {
    assert.ok(Number.isSafeInteger(values[key]) && values[key] >= 0);
    management[key] += values[key];
  }
  return {version: 'backend v0.3.6 assembly05 cloud outcome evidence', prefix: plan.prefix,
    attemptsCharged: 26, readinessRequestsPassed: 4, phaseAndBoundaryRequestsPassed: 22,
    clientFlowComplete: true, businessPhaseCommitsVerified: 12, consumedSlots: 18, leaseReleased: true,
    versionMatchedAcrossAllRequests: true, uploadArtifact: {bytes: upload.artifactBytes, sha256: upload.artifactHash, officialDryRun: true, legacyApiAccepted: true},
    databaseNaming: {expectedSuffix: '05', actualName: deployment.databaseName, namingMismatch: true,
      executedPlanPreserved: true, old04Id: recovery.databaseId, fresh05Id: deployment.databaseId,
      differentUuidVerified: true, freshIsolationVerified: true, prior04CleanupVerified: true},
    groups: visible.groups, pairedVisibleCpu: paired, workerMeasuredD1Totals: worker, managementD1Totals: management,
    knownD1Subtotal: {sqlResultItems: management.queries + worker.sqlStatements,
      rowsRead: management.rowsRead + worker.rowsRead, rowsWritten: management.rowsWritten + worker.rowsWritten},
    subtotalIsNotCompleteBillOrAccountUsage: true, resultRowsByteUnits: checks.byteUnits,
    phaseClientWindowMs: Date.parse(checks.completedAt) - Date.parse(checks.startedAt),
    officialCpuObservations: observations, finalOfficialCpuObservation: observations.at(-1),
    visibleEvidence: {calls: visible.linkedCalls, events: visible.uniqueEvents, fullPhaseSources: visible.fullPhaseSourcesVerified,
      maxDisplayCpuMs: visible.maxVisibleCpuMs, visiblyAbove10ms: visible.visiblyAbove10ms, at10msPrecisionBoundary: visible.at10msPrecisionBoundary},
    telemetry: {restAvailable: false, httpStatus: 403, uiComplete: true, permissionExpanded: false},
    individualInvocationAttributionProven: true, exactGraphqlPeakAttributionProven: false, stageCpuRootCauseEstablished: false,
    universalImprovementProven: false, scheduledCompletionTested: false, freeBudgetApproved: false, namespaceConsumed: true,
    resourcesRemoved: true, originalConfigurationUnchanged: true, privateCredentialsRemoved: true, productionChanged: false};
}
