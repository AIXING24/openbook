import assert from 'node:assert/strict';
import {stateAbPlan} from './state-ab-plan.mjs';
import {stateAbVersion} from './state-ab-control.mjs';

const numericFields = ['queries', 'rowsRead', 'rowsWritten'];
const totals = () => ({requests: 0, queries: 0, rowsRead: 0, rowsWritten: 0, requestBytes: 0, responseBytes: 0, sumClientWallMs: 0, metadataComplete: true});
function includeStage(total, stage) {
  total.requests++;
  for (const field of ['requestBytes', 'responseBytes', 'clientWallMs']) assert.ok(Number.isFinite(stage[field]) && stage[field] >= 0);
  total.requestBytes += stage.requestBytes; total.responseBytes += stage.responseBytes; total.sumClientWallMs += stage.clientWallMs;
  if (stage.httpStatus === 401 && stage.database === null) return;
  if (stage.database?.complete !== true || !numericFields.every(field => Number.isSafeInteger(stage.database[field]) && stage.database[field] >= 0)) {total.metadataComplete = false; return;}
  for (const field of numericFields) total[field] += stage.database[field];
}

export function summarizeStateAbCloud(checks, cpu, deployment, audit, cleanup) {
  assert.equal(checks.prefix, stateAbPlan.prefix);
  assert.ok(Array.isArray(checks.pairs) && Array.isArray(checks.attempts) && Array.isArray(checks.runs) && Array.isArray(checks.boundaries));
  assert.ok(checks.pairs.length <= stateAbPlan.expectedRequestsPerWorker && checks.attempts.length <= stateAbPlan.clientRequestLimitTotal);
  const groups = stateAbPlan.targets.map(target => ({mode: target.mode, scriptName: target.name, verifiedPairedStages: totals(), actions: []}));
  const actionGroups = new Map();
  for (const [index, pair] of checks.pairs.entries()) {
    assert.equal(pair.sequence, index + 1); assert.equal(pair.stages.length, 2);
    assert.deepEqual([...pair.stages.map(stage => stage.mode)].sort(), [...stateAbPlan.targets.map(target => target.mode)].sort());
    for (const stage of pair.stages) {
      assert.equal(stage.sequence, pair.sequence);
      const group = groups.find(entry => entry.mode === stage.mode), key = stage.mode + ':' + stage.action;
      if (!actionGroups.has(key)) actionGroups.set(key, {mode: stage.mode, action: stage.action, ...totals()});
      includeStage(group.verifiedPairedStages, stage); includeStage(actionGroups.get(key), stage);
    }
  }
  for (const group of groups) {
    group.actions = [...actionGroups.values()].filter(action => action.mode === group.mode);
    group.dispatchedAttempts = checks.attempts.filter(attempt => attempt.mode === group.mode).length;
    group.unpairedAttempts = group.dispatchedAttempts - group.verifiedPairedStages.requests;
    assert.ok(group.unpairedAttempts >= 0);
  }
  const expectedCounts = [5, 50, 50, 5, 50];
  const flowCountsMatched = checks.runs.reduce((sum, run) => sum + run.fullPathCallsPerWorker, 0) + stateAbPlan.repeatStates * 2 + checks.boundaries.length === checks.pairs.length;
  const functionalComplete = checks.complete === true && checks.pairs.length === stateAbPlan.expectedRequestsPerWorker && checks.attempts.length === stateAbPlan.expectedRequestsPerWorker * 2 && checks.pairs.every(pair => pair.protocolMatches === true && pair.stages.every(stage => stage.passed === true)) && checks.runs.length === 5 && checks.runs.every((run, index) => run.index === index && run.count === expectedCounts[index] && run.kind === (index === 4 ? 'padded-valid' : 'normal') && run.referenceMatches === true) && checks.boundaries.length === 4 && checks.boundaries.every(boundary => boundary.passed === true) && flowCountsMatched;
  const runs = checks.runs.map(run => {
    assert.equal(run.processingSteps, 2 * run.count + 8);
    assert.ok(Number.isSafeInteger(run.fullPathCallsPerWorker) && run.fullPathCallsPerWorker > 0);
    assert.equal(run.fullPathCallsPerWorker, run.uploadedRecords + run.processingSteps + 4);
    assert.deepEqual([...run.groups.map(group => group.mode)].sort(), [...stateAbPlan.targets.map(target => target.mode)].sort());
    return {index: run.index, count: run.count, kind: run.kind, referenceMatches: run.referenceMatches,
      fullPathCallsPerWorker: run.fullPathCallsPerWorker, processingSteps: run.processingSteps,
      pairedClientWallMs: run.pairedClientWallMs,
      groups: run.groups.map(group => {
        for (const field of numericFields) assert.ok(Number.isSafeInteger(group.database[field]) && group.database[field] >= 0);
        return {...group, oneRunShareOfReferenceDailyQuotaPercent: {requests: run.fullPathCallsPerWorker / 100000 * 100, reads: group.database.rowsRead / 5000000 * 100, writes: group.database.rowsWritten / 100000 * 100}};
      }), minimumProcessingMinutesIfExactlyOneStepPerMinute: run.processingSteps, syntheticExpiryMinutes: 10,
      oneStepPerMinuteWouldExceedExpiry: run.processingSteps >= 10};
  });
  const deploymentComplete = deployment.complete === true && deployment.targets?.length === 2 && deployment.targets.every((target, index) => target.name === stateAbPlan.targets[index].name && target.dbName === stateAbPlan.targets[index].dbName && target.bindingsVerified === true && target.cronCount === 0) && new Set(deployment.targets.map(target => target.databaseId)).size === 2;
  const cleanupVerified = cleanup?.complete === true && cleanup.resourcesRemoved === true && cleanup.originalWorkerPresent === true && cleanup.originalSettingsUnchanged === true && cleanup.originalCronCount === 0 && cleanup.algorithmsUnchanged === true && cleanup.privateSessionRemoved === true && cleanup.isolatedSecretsRemovedWithWorkers === true;
  const cpuConditions = cpu?.conditions ?? [];
  const cpuCountsMatched = cpuConditions.length === 2 && cpuConditions.every((condition, index) => condition.mode === stateAbPlan.targets[index].mode && condition.scriptName === stateAbPlan.targets[index].name && condition.expectedClientRequests === groups[index].dispatchedAttempts && condition.observation?.countsMatched === true);
  return {version: stateAbVersion + ' summary', functionalComplete, deploymentComplete, cleanupVerified,
    clientRequests: checks.attempts.length, completedPairs: checks.pairs.length, flowCountsMatched,
    metadataCompleteForVerifiedPairs: groups.every(group => group.verifiedPairedStages.metadataComplete), groups, runs,
    sdkMetaUnits: 'Actual cloud D1 SDK rows_read/rows_written; totals cover verified pairs only',
    httpByteUnits: 'UTF8 JSON business HTTP payload only, excluding headers, compression and D1 returned-row bytes',
    clientTimeUnits: 'Milliseconds including client, TLS, D1 wait and paired ordering; not Worker CPU or independent throughput',
    cpuConditions: cpuConditions.map(condition => ({mode: condition.mode, scriptName: condition.scriptName, ...condition.observation})), cpuCountsMatched,
    cloudD1RowBytesMeasured: false, phaseCpuAttributed: false, individualInvocationCpuProven: false,
    firstCpuObservationRetained: true, coldStartsProven: false, freeBudgetApproved: false,
    originalCloudFailuresSuperseded: false, realSourceOrLedgerActivated: false, scheduledCompletionTested: false,
    setupD1Meta: deployment.targets?.map(target => ({mode: target.mode, ...target.setupD1Meta})) ?? [],
    isolatedDatabaseAudit: audit?.targets ?? [], controlApiQueriesExcludedFromWorkerCpu: true,
    quotaReference: {workersRequestsPerDay: 100000, workersCpuMsPerInvocation: 10, d1RowsReadPerDay: 5000000, d1RowsWrittenPerDay: 100000, pagesCheckedOn: '2026-11-26'},
    limitations: ['Only isolated synthetic evidence upload/gate; not production valuation or scheduled daily completion', 'Remaining product costs, source fetches, auth, backfill, retention and existing account usage excluded', 'Distinct workers share algorithm and instrumentation but do not establish same isolates or paired cold starts', 'Aggregate CPU buckets cannot assign a peak to a business action without individual log evidence', 'Any missing metadata or unpaired attempt prevents claiming complete workload costs']};
}
