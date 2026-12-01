import test from 'node:test';
import assert from 'node:assert/strict';
import {stateAbPlan} from '../diagnostics/state-ab-plan.mjs';
import {summarizeStateAbCloud} from '../diagnostics/state-ab-summary.mjs';

function fixture() {
  const modes = stateAbPlan.targets.map(target => target.mode);
  const pairs = Array.from({length: 908}, (unusedValue, index) => ({sequence: index + 1, protocolMatches: true, stages: modes.map(mode => ({sequence: index + 1, mode, action: 'state', passed: true, httpStatus: index === 907 ? 401 : 200, requestBytes: 10, responseBytes: 20, clientWallMs: 100, database: index === 907 ? null : {complete: true, queries: 1, rowsRead: 2, rowsWritten: 3}}))}));
  const checks = {prefix: stateAbPlan.prefix, complete: true, pairs, attempts: pairs.flatMap(pair => pair.stages.map(stage => ({mode: stage.mode}))), boundaries: Array.from({length: 4}, () => ({passed: true})), runs: [5, 50, 50, 5, 50].map((count, index) => ({index, count, kind: index === 4 ? 'padded-valid' : 'normal', referenceMatches: true, fullPathCallsPerWorker: count === 5 ? 35 : 270, uploadedRecords: (count === 5 ? 35 : 270) - (2 * count + 8) - 4, processingSteps: 2 * count + 8, pairedClientWallMs: 2000, groups: modes.map(mode => ({mode, database: {queries: 10, rowsRead: 100, rowsWritten: 200}, observedPairedCompletionMs: 1900, sumRequestWallMs: 1000}))}))};
  const cpu = {conditions: stateAbPlan.targets.map(target => ({mode: target.mode, scriptName: target.name, expectedClientRequests: 908, observation: {countsMatched: true, maxCpuMs: 4, status: 'no-peak-observed'}}))};
  const deployment = {complete: true, targets: stateAbPlan.targets.map((target, index) => ({...target, databaseId: String(index), bindingsVerified: true, cronCount: 0, setupD1Meta: {queries: 10, rowsRead: 0, rowsWritten: 0}}))};
  const cleanup = {complete: true, resourcesRemoved: true, originalWorkerPresent: true, originalSettingsUnchanged: true, originalCronCount: 0, algorithmsUnchanged: true, privateSessionRemoved: true, isolatedSecretsRemovedWithWorkers: true};
  return {checks, cpu, deployment, cleanup};
}
const summarize = data => summarizeStateAbCloud(data.checks, data.cpu, data.deployment, {targets: []}, data.cleanup);
test('complete paired evidence totals real SDK fields without treating HTTP bytes, wall time or quotas as CPU acceptance', () => {
  const report = summarize(fixture());
  assert.equal(report.functionalComplete, true); assert.equal(report.cleanupVerified, true); assert.equal(report.cpuCountsMatched, true);
  assert.equal(report.clientRequests, 1816); assert.equal(report.groups[0].verifiedPairedStages.rowsWritten, 907 * 3);
  assert.equal(report.groups[0].verifiedPairedStages.responseBytes, 908 * 20);
  assert.equal(report.runs[1].groups[0].oneRunShareOfReferenceDailyQuotaPercent.writes, 0.2);
  assert.equal(report.runs[1].minimumProcessingMinutesIfExactlyOneStepPerMinute, 108);
  for (const field of ['freeBudgetApproved', 'cloudD1RowBytesMeasured', 'phaseCpuAttributed', 'scheduledCompletionTested', 'originalCloudFailuresSuperseded']) assert.equal(report[field], false);
});
test('missing SDK metadata and bad stage evidence cannot be reported as complete', () => {
  const data = fixture(); data.checks.pairs[0].stages[0].database = null; data.checks.pairs[0].stages[0].passed = false;
  const report = summarize(data); assert.equal(report.metadataCompleteForVerifiedPairs, false); assert.equal(report.functionalComplete, false);
});
test('half pairs, incomplete cleanup and missing CPU counts preserve uncertainty', () => {
  const data = fixture(); data.checks.complete = false; data.checks.pairs.pop(); data.checks.attempts.pop();
  data.cleanup.privateSessionRemoved = false; data.cpu.conditions[1].observation.countsMatched = false;
  const report = summarize(data); assert.equal(report.groups[0].unpairedAttempts, 1); assert.equal(report.functionalComplete, false);
  assert.equal(report.cleanupVerified, false); assert.equal(report.cpuCountsMatched, false);
});
test('sequence/mode corruption and fake processing counts are rejected', () => {
  for (const mutate of [data => data.checks.pairs[1].sequence = 1, data => data.checks.pairs[0].stages[1].mode = 'baseline', data => data.checks.runs[1].processingSteps = 1]) {
    const data = fixture(); mutate(data); assert.throws(() => summarize(data));
  }
  const data = fixture(); data.checks.runs[1].fullPathCallsPerWorker++; data.checks.runs[1].uploadedRecords++;
  assert.equal(summarize(data).functionalComplete, false);
});
