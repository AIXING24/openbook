import assert from 'node:assert/strict';
import {pairAbPlan} from './pair-ab-plan.mjs';
import {pairAbVersion, summarizePairAbCpu} from './pair-ab-control.mjs';

const databaseFields = ['queries', 'rowsRead', 'rowsWritten'];
const phases = [null, 'uploading', 'assemble', 'closes', 'instruments', 'finalize', 'finished'];
const freshTotal = () => ({requests: 0, sdkCalls: 0, queries: 0, rowsRead: 0, rowsWritten: 0, requestBytes: 0, responseBytes: 0, sumClientWallMs: 0, metadataComplete: true});
const validCount = value => Number.isSafeInteger(value) && value >= 0;

function include(total, stage) {
  total.requests++;
  for (const field of ['requestBytes', 'responseBytes', 'clientWallMs']) assert.ok(Number.isFinite(stage[field]) && stage[field] >= 0);
  total.requestBytes += stage.requestBytes; total.responseBytes += stage.responseBytes; total.sumClientWallMs += stage.clientWallMs;
  if (stage.httpStatus === 401 && stage.database === null && stage.sdk === null) return;
  if (stage.database?.complete !== true || !databaseFields.every(field => validCount(stage.database[field]))) {total.metadataComplete = false; return;}
  for (const field of databaseFields) total[field] += stage.database[field];
  if (!stage.sdk || !validCount(stage.sdk.sdkCalls) || stage.sdk.sqlStatements !== stage.database.queries || stage.sdk.sdkCalls > stage.sdk.sqlStatements || !phases.includes(stage.sdk.phaseAtEntry)) {total.metadataComplete = false; return;}
  total.sdkCalls += stage.sdk.sdkCalls;
}

export function summarizePairAbCloud(checks, cpu, deployment, audit, cleanup) {
  assert.equal(checks.prefix, pairAbPlan.prefix);
  assert.ok(Array.isArray(checks.pairs) && Array.isArray(checks.attempts) && Array.isArray(checks.runs) && Array.isArray(checks.boundaries));
  assert.ok(checks.pairs.length <= pairAbPlan.expectedRequestsPerWorker && checks.attempts.length <= pairAbPlan.clientRequestLimitTotal);
  const modes = pairAbPlan.targets.map(target => target.mode), groups = pairAbPlan.targets.map(target => ({mode: target.mode, scriptName: target.name, verifiedPairedStages: freshTotal(), actions: [], phases: []}));
  const actions = new Map(), phaseTotals = new Map(); let pairInvariantsMatch = true;
  for (const [index, pair] of checks.pairs.entries()) {
    assert.equal(pair.sequence, index + 1); assert.equal(pair.stages.length, 2);
    assert.deepEqual(pair.executionOrder, index % 2 ? [...modes].reverse() : modes);
    assert.deepEqual([...pair.stages.map(stage => stage.mode)].sort(), [...modes].sort());
    for (const stage of pair.stages) {
      assert.equal(stage.sequence, pair.sequence); assert.equal(stage.action, pair.action);
      const group = groups.find(entry => entry.mode === stage.mode), actionKey = stage.mode + ':' + stage.action, phase = stage.sdk?.phaseAtEntry ?? 'none', phaseKey = stage.mode + ':' + phase;
      if (!actions.has(actionKey)) actions.set(actionKey, {mode: stage.mode, action: stage.action, ...freshTotal()});
      if (!phaseTotals.has(phaseKey)) phaseTotals.set(phaseKey, {mode: stage.mode, phase, ...freshTotal()});
      include(group.verifiedPairedStages, stage); include(actions.get(actionKey), stage); include(phaseTotals.get(phaseKey), stage);
    }
    const baseline = pair.stages.find(stage => stage.mode === 'baseline'), candidate = pair.stages.find(stage => stage.mode === 'assembly-pair');
    pairInvariantsMatch &&= baseline.requestBytes === candidate.requestBytes && baseline.responseBytes === candidate.responseBytes && baseline.httpStatus === candidate.httpStatus && baseline.database?.queries === candidate.database?.queries && baseline.database?.rowsWritten === candidate.database?.rowsWritten && baseline.sdk?.phaseAtEntry === candidate.sdk?.phaseAtEntry;
  }
  for (const group of groups) {
    group.actions = [...actions.values()].filter(action => action.mode === group.mode);
    group.phases = [...phaseTotals.values()].filter(phase => phase.mode === group.mode);
    group.dispatchedAttempts = checks.attempts.filter(attempt => attempt.mode === group.mode).length;
    group.unpairedAttempts = group.dispatchedAttempts - group.verifiedPairedStages.requests;
    assert.ok(group.unpairedAttempts >= 0 && group.dispatchedAttempts <= pairAbPlan.clientRequestLimitPerWorker);
  }
  const expectedKinds = ['normal', 'normal', 'normal', 'normal', 'padded-valid', 'padded-ambiguous', 'specific-utf8-record-limit', 'specific-escaped-near-request-limit'];
  const expectedCounts = [5, 50, 50, 5, 50, 5, 5, 5], expectedCalls = [41, 266, 266, 41, 266, 42, 45, 45];
  let runOffset = 0, runGroupsMatch = true;
  const runs = checks.runs.map((run, index) => {
    assert.equal(run.index, index); assert.equal(run.processingSteps, 2 * run.count + 8);
    assert.equal(run.fullPathCallsPerWorker, run.uploadedRecords + run.processingSteps + 4);
    assert.deepEqual([...run.groups.map(group => group.mode)].sort(), [...modes].sort());
    assert.ok(Number.isFinite(run.pairedClientWallMs) && run.pairedClientWallMs >= 0);
    for (const group of run.groups) {
      assert.ok(databaseFields.every(field => validCount(group.database?.[field])) && validCount(group.sdkCalls));
      for (const field of ['sumRequestWallMs', 'observedPairedCompletionMs']) assert.ok(Number.isFinite(group[field]) && group[field] >= 0);
      const selected = checks.pairs.slice(runOffset, runOffset + run.fullPathCallsPerWorker).flatMap(pair => pair.stages).filter(stage => stage.mode === group.mode), total = freshTotal();
      for (const stage of selected) include(total, stage);
      runGroupsMatch &&= selected.length === run.fullPathCallsPerWorker && total.metadataComplete && databaseFields.every(field => group.database[field] === total[field]) && group.sdkCalls === total.sdkCalls;
    }
    runOffset += run.fullPathCallsPerWorker;
    return {...run, oneStepPerMinuteProcessingMinutes: run.processingSteps, syntheticExpiryMinutes: 10, oneStepPerMinuteWouldExceedExpiry: run.processingSteps >= 10};
  });
  const metadataComplete = groups.every(group => group.verifiedPairedStages.metadataComplete);
  const flowCountsMatched = runs.reduce((sum, run) => sum + run.fullPathCallsPerWorker, 0) + checks.boundaries.length === checks.pairs.length;
  const attemptKeys = checks.attempts.map(attempt => attempt.mode + ':' + attempt.sequence);
  const attemptsValid = checks.attempts.every(attempt => modes.includes(attempt.mode) && Number.isInteger(attempt.sequence) && attempt.sequence >= 1 && attempt.sequence <= pairAbPlan.clientRequestLimitPerWorker && attempt.passed === true && attempt.transportFailed === false) && new Set(attemptKeys).size === attemptKeys.length;
  const boundaryLabels = ['unauthorized', 'disabled-action', 'other-owner', 'invalid-account'];
  const functionalComplete = checks.complete === true && metadataComplete && pairInvariantsMatch && runGroupsMatch && attemptsValid && checks.pairs.length === pairAbPlan.expectedRequestsPerWorker && checks.attempts.length === checks.pairs.length * 2 && checks.pairs.every(pair => pair.protocolMatches === true && pair.stages.every(stage => stage.passed === true)) && runs.length === 8 && runs.every((run, index) => run.kind === expectedKinds[index] && run.count === expectedCounts[index] && run.fullPathCallsPerWorker === expectedCalls[index] && run.referenceMatches === true) && checks.boundaries.length === 4 && checks.boundaries.every((boundary, index) => boundary.label === boundaryLabels[index] && boundary.passed === true) && flowCountsMatched;
  const deploymentComplete = deployment.complete === true && deployment.targets?.length === 2 && deployment.targets.every((target, index) => target.name === pairAbPlan.targets[index].name && target.mode === modes[index] && target.dbName === pairAbPlan.targets[index].dbName && target.bindingsVerified === true && target.cronCount === 0);
  const isolatedDatabaseAuditComplete = audit.productionTablesAbsent === true && audit.targets?.length === 2 && audit.targets.every((target, index) => target.mode === modes[index] && target.databaseId === deployment.targets?.[index]?.databaseId && target.counts?.production_tables === 0);
  const cleanupVerified = cleanup.complete === true && cleanup.resourcesRemoved === true && cleanup.originalWorkerPresent === true && cleanup.originalSettingsUnchanged === true && cleanup.originalCronCount === 0 && cleanup.algorithmsUnchanged === true && cleanup.privateSessionRemoved === true && cleanup.isolatedSecretsRemovedWithWorkers === true && Array.isArray(cleanup.failures) && cleanup.failures.length === 0;
  const recomputedCpu = summarizePairAbCpu(checks, cpu.conditions);
  const baseline = groups[0].verifiedPairedStages, candidate = groups[1].verifiedPairedStages;
  return {version: pairAbVersion, prefix: pairAbPlan.prefix, functionalComplete, metadataCompleteForVerifiedPairs: metadataComplete, pairInvariantsMatch, runGroupsMatch, deploymentComplete, isolatedDatabaseAuditComplete, cleanupVerified, clientRequests: checks.attempts.length, verifiedPairs: checks.pairs.length, groups, runs,
    sdkCallsSavedForVerifiedPairs: baseline.sdkCalls - candidate.sdkCalls,
    sdkSavingPercent: baseline.sdkCalls ? (baseline.sdkCalls - candidate.sdkCalls) / baseline.sdkCalls * 100 : null,
    controlPlaneD1: {setup: deployment.targets?.map(target => ({mode: target.mode, metadata: target.setupD1Meta})), audit: audit.targets?.map(target => ({mode: target.mode, metadata: target.controlApiD1Meta, fileSizeBytes: target.fileSizeBytes}))},
    cpuConditions: recomputedCpu.conditions, cpuCountsMatched: recomputedCpu.allCountsMatched, anyCpuAbove10MsObserved: recomputedCpu.anyPeakObserved,
    timeRange: cpu.timeRange, firstClientAttemptAt: checks.attempts[0]?.startedAt ?? null, lastClientCompletionAt: checks.completedAt ?? null,
    syntheticOnly: true, sourceNetworkRequested: false, sdkCallsAreNotPhysicalRoundTrips: true, phaseFromServerJobRow: true, phaseCpuAttributed: false, individualInvocationCpuProven: false, coldStartsProven: false,
    cloudD1RowBytesMeasured: false, scheduledCompletionTested: false, freeBudgetApproved: false, productionChanged: false, originalCloudFailuresSuperseded: false,
    instrumentationIncludesSdkCountersAndApplicationLogs: true,
    units: {databaseQueries: 'SQL statement result items; SDK calls counted separately', bytes: 'UTF8 JSON of business HTTP payloads, not wire bytes or D1 row bytes', wallTime: 'Client wall time includes paired sequencing, curl process and report updates; not Worker CPU or Cron SLA', cpu: 'Official GraphQL aggregate microseconds converted to milliseconds; not per-invocation proof'},
    quotaCoverage: 'This synthetic diagnostic upload/gate path is not the full product, real market fetch, account usage or a Free budget approval'};
}
