import test from 'node:test';
import assert from 'node:assert/strict';
import {summarizeUploadCloud} from '../diagnostics/upload-cloud-summary.mjs';
import {readFileSync} from 'node:fs';

function fixture() {
  return {stages: [{sequence: 1, httpStatus: 200, passed: true, database: {rowsRead: 7804, rowsWritten: 1306, queries: 1356, complete: true}}, {sequence: 2, httpStatus: 401, passed: true, database: null}], runs: [{count: 50, fullPathCalls: 265, processingSteps: 108, wallMs: 85000, database: {rowsRead: 7804, rowsWritten: 1306}, referenceMatches: true}], complete: false};
}
test('cloud quota comparison retains actual D1 units and cannot approve CPU, full product or Cron capacity', () => {
  const summary = summarizeUploadCloud(fixture(), {observation: {status: 'peak-reproduced', maxCpuMs: 12}}, {setupD1Meta: {rowsWritten: 0}}, {});
  assert.equal(summary.sdkD1Meta.rowsWritten, 1306);
  assert.equal(summary.groups[1].freePlanDailyQuotaShareForOneRun.writesPercent, 1.306);
  assert.equal(summary.cpuObservation.status, 'peak-reproduced');
  assert.equal(summary.freeBudgetApproved, false);
  assert.equal(summary.functionalComplete, false);
  assert.equal(summary.scheduledCompletionTested, false);
  assert.equal(summary.minimumSerialProcessingMinutesAtOneStepPerMinute, 108);
});
test('missing D1 metadata and CPU evidence remain explicit gaps', () => {
  const checks = fixture(); checks.stages[0].database.complete = false;
  const summary = summarizeUploadCloud(checks, null, {}, {});
  assert.equal(summary.sdkD1Meta.complete, false);
  assert.equal(summary.authoritativeCpuAvailable, false);
  assert.equal(summary.cleanupVerified, false);
});
test('duplicate client sequences cannot be silently used as complete cost evidence', () => {
  const checks = fixture(); checks.stages[1].sequence = 1;
  assert.throws(() => summarizeUploadCloud(checks, null, {}, {}));
});

test('recorded full cloud flow remains CPU-red with unmatched aggregate counts and verified cleanup', () => {
  const load = kind => JSON.parse(readFileSync(new URL('../market-upload-cloud-01-' + kind + '-v0.3.6.json', import.meta.url), 'utf8'));
  const summary = summarizeUploadCloud(load('checks'), load('cpu'), load('deployment'), load('cleanup'));
  assert.equal(summary.functionalComplete, true);
  assert.equal(summary.measuredCalls, 917);
  assert.equal(summary.flowCalls, 915);
  assert.equal(summary.sdkD1Meta.complete, true);
  assert.equal(summary.sdkD1Meta.rowsRead, 24758);
  assert.equal(summary.sdkD1Meta.rowsWritten, 4462);
  assert.equal(summary.cpuObservation.status, 'peak-reproduced');
  assert.equal(summary.cpuObservation.maxCpuMs, 16.32);
  assert.equal(summary.cpuObservation.observedRequests, 923);
  assert.equal(summary.cpuObservation.countsMatched, false);
  assert.equal(summary.freeBudgetApproved, false);
  assert.equal(summary.cleanupVerified, true);
  assert.equal(load('audit').counts.production_tables, 0);
});
