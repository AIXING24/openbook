import test from 'node:test';
import assert from 'node:assert/strict';
import {pairAbPlan} from '../diagnostics/pair-ab-plan.mjs';
import {summarizePairAbCloud} from '../diagnostics/pair-ab-summary.mjs';
import {rehearsePairAb} from '../scripts/rehearse-pair-ab.mjs';

const cachedChecks = rehearsePairAb();
async function fixture() {
  const checks = structuredClone(await cachedChecks);
  const cpu = {conditions: pairAbPlan.targets.map((target, index) => ({mode: target.mode, scriptName: target.name, expectedClientRequests: 1016, buckets: [{sum: {requests: 1016, errors: 0, subrequests: 0}, max: {cpuTime: index ? 9200 : 12300}}]})), timeRange: {start: '2026-12-01T00:00:00.000Z', end: '2026-12-01T00:10:00.000Z'}};
  const deployment = {complete: true, targets: pairAbPlan.targets.map((target, index) => ({...target, databaseId: String(index), bindingsVerified: true, cronCount: 0, setupD1Meta: {queries: 9, rowsRead: 0, rowsWritten: 1}}))};
  const audit = {productionTablesAbsent: true, targets: pairAbPlan.targets.map((target, index) => ({mode: target.mode, databaseId: String(index), counts: {production_tables: 0}, fileSizeBytes: 4096, controlApiD1Meta: {rowsRead: 1, rowsWritten: 0}}))};
  const cleanup = {complete: true, resourcesRemoved: true, originalWorkerPresent: true, originalSettingsUnchanged: true, originalCronCount: 0, algorithmsUnchanged: true, privateSessionRemoved: true, isolatedSecretsRemovedWithWorkers: true, failures: []};
  return {checks, cpu, deployment, audit, cleanup};
}
const summarize = data => summarizePairAbCloud(data.checks, data.cpu, data.deployment, data.audit, data.cleanup);

test('paired summary separates SDK, SQL, control D1 and wall time while keeping CPU and Free uncertainty', async () => {
  const report = summarize(await fixture());
  assert.equal(report.functionalComplete, true); assert.equal(report.metadataCompleteForVerifiedPairs, true); assert.equal(report.cleanupVerified, true);
  assert.equal(report.clientRequests, 2032); assert.equal(report.verifiedPairs, 1016); assert.equal(report.sdkCallsSavedForVerifiedPairs, 175);
  assert.equal(report.groups[0].verifiedPairedStages.queries, report.groups[1].verifiedPairedStages.queries);
  assert.equal(report.groups[0].verifiedPairedStages.rowsWritten, report.groups[1].verifiedPairedStages.rowsWritten);
  assert.equal(report.cpuCountsMatched, true); assert.equal(report.anyCpuAbove10MsObserved, true); assert.equal(report.cpuConditions[0].observation.maxCpuMs, 12.3);
  assert.equal(report.controlPlaneD1.setup[0].metadata.queries, 9);
  for (const field of ['individualInvocationCpuProven', 'coldStartsProven', 'phaseCpuAttributed', 'cloudD1RowBytesMeasured', 'scheduledCompletionTested', 'freeBudgetApproved', 'productionChanged', 'originalCloudFailuresSuperseded']) assert.equal(report[field], false);
});
test('summary rejects mode/sequence corruption and marks inconsistent SDK metadata incomplete', async () => {
  const badSequence = await fixture(); badSequence.checks.pairs[1].sequence = 1; assert.throws(() => summarize(badSequence));
  const badMode = await fixture(); badMode.checks.pairs[0].stages[1].mode = 'baseline'; assert.throws(() => summarize(badMode));
  const badSdk = await fixture(); badSdk.checks.pairs[0].stages[0].sdk.sqlStatements++; badSdk.checks.pairs[0].stages[0].passed = false;
  const report = summarize(badSdk); assert.equal(report.metadataCompleteForVerifiedPairs, false); assert.equal(report.functionalComplete, false);
});
test('half pairs, an incomplete cleanup and sampled CPU counts cannot be promoted to acceptance', async () => {
  const data = await fixture(); data.checks.complete = false; data.checks.pairs.pop(); data.checks.attempts.pop();
  data.cleanup.privateSessionRemoved = false;
  for (const condition of data.cpu.conditions) condition.expectedClientRequests = data.checks.attempts.filter(attempt => attempt.mode === condition.mode).length;
  data.cpu.conditions[1].buckets[0].sum.requests = 1000;
  const report = summarize(data);
  assert.equal(report.groups[1].unpairedAttempts, 1); assert.equal(report.functionalComplete, false); assert.equal(report.cleanupVerified, false);
  assert.equal(report.cpuCountsMatched, false); assert.equal(report.cpuConditions[1].observation.status, 'inconclusive');
});
test('duplicate attempts, broken isolation and invalid processing totals never yield complete evidence', async () => {
  const duplicates = await fixture(); duplicates.checks.attempts[3] = structuredClone(duplicates.checks.attempts[0]); assert.equal(summarize(duplicates).functionalComplete, false);
  const isolation = await fixture(); isolation.audit.targets[0].databaseId = 'different'; assert.equal(summarize(isolation).isolatedDatabaseAuditComplete, false);
  const processing = await fixture(); processing.checks.runs[1].processingSteps = 1; assert.throws(() => summarize(processing));
});
test('per-flow metadata is reconciled with paired stages and exact boundary labels', async () => {
  const metadata = await fixture(); metadata.checks.runs[0].groups[0].database.rowsWritten++;
  const report = summarize(metadata); assert.equal(report.runGroupsMatch, false); assert.equal(report.functionalComplete, false);
  const boundary = await fixture(); boundary.checks.boundaries[0].label = 'different'; assert.equal(summarize(boundary).functionalComplete, false);
});
