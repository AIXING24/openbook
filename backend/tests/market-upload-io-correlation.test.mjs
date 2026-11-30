import test from 'node:test';
import assert from 'node:assert/strict';
import {correlateUploadIo} from '../scripts/correlate-upload-io.mjs';

function fixture() {
  const statement = {verb: 'SELECT', rowJsonBytes: 1000};
  const local = {complete: true, runtimeDisposed: true, productionTablesAbsent: true, sourceHashes: {'diagnostics/upload-cloud.mjs': 'entry', 'diagnostics/shard-schema.sql': 'schema'}, runs: [{kind: 'baseline', count: 5, fullPathCalls: 1, processingSteps: 1, referenceMatches: true}], samples: [{kind: 'baseline', sequence: 1, count: 5, action: 'step', httpStatus: 200, profile: {phaseAtEntry: 'assemble', sdkCalls: 1, sqlStatements: 1, batchCalls: 0, calls: [{statements: [statement], sdkJsonBytes: 1200, rowJsonBytes: 1000}]}}]};
  const checks = {complete: true, runs: [{count: 5, fullPathCalls: 1, processingSteps: 1, referenceMatches: true}], stages: [{sequence: 1, action: 'step', httpStatus: 200, database: {queries: 1}}]};
  const peaks = {cpuCountMatchesClient: false, maxCpuMs: 16.32, peaks: [{bucketStart: '2026-11-26T09:35:51Z', maxCpuMs: 16.32, possibleClientCalls: [{sequence: 1, count: 5, inferredPhase: 'assemble'}]}]};
  return [local, checks, peaks, {entryHash: 'entry', schemaHash: 'schema'}];
}
test('historical CPU stays red without falsely assigning native IO to one cloud invocation', () => {
  const result = correlateUploadIo(...fixture());
  assert.equal(result.recordedCloudMaxCpuMs, 16.32); assert.equal(result.cloudCountsMatched, false);
  assert.equal(result.cloudCpuMeasuredThisRun, false); assert.equal(result.exactInvocationAttributionProven, false);
  assert.equal(result.baselineRequestsMatchingFourLargeReads, 0);
  assert.equal(result.peakCandidates[0].candidates[0].returnedRowJsonBytes, 1000);
});
test('IO correspondence rejects changed source, protocol, SQL counts and inferred phase', () => {
  for (const change of [values => {values[3].entryHash = 'changed';}, values => {values[1].stages[0].database.queries = 2;}, values => {values[1].stages[0].action = 'result';}, values => {values[2].peaks[0].possibleClientCalls[0].inferredPhase = 'finalize';}]) {
    const values = fixture(); change(values); assert.throws(() => correlateUploadIo(...values));
  }
});
