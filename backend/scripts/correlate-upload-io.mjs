import assert from 'node:assert/strict';
import {readFileSync, writeFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';

export function correlateUploadIo(local, checks, peaks, deployment) {
  assert.ok(local.complete && local.runtimeDisposed && local.productionTablesAbsent && checks.complete);
  assert.equal(local.sourceHashes['diagnostics/upload-cloud.mjs'], deployment.entryHash);
  assert.equal(local.sourceHashes['diagnostics/shard-schema.sql'], deployment.schemaHash);
  const runs = local.runs.filter(run => run.kind === 'baseline');
  assert.equal(runs.length, checks.runs.length);
  for (const [index, run] of runs.entries()) {
    const previous = checks.runs[index];
    assert.equal(run.count, previous.count); assert.equal(run.fullPathCalls, previous.fullPathCalls); assert.equal(run.processingSteps, previous.processingSteps);
    assert.ok(run.referenceMatches && previous.referenceMatches);
  }
  const samples = local.samples.filter(sample => sample.kind === 'baseline');
  assert.equal(samples.length, checks.runs.reduce((sum, run) => sum + run.fullPathCalls, 0));
  for (const [index, sample] of samples.entries()) {
    const previous = checks.stages[index];
    assert.equal(sample.sequence, index + 1); assert.equal(previous.sequence, sample.sequence);
    assert.equal(sample.action, previous.action); assert.equal(sample.httpStatus, previous.httpStatus);
    assert.equal(sample.profile.sqlStatements, previous.database.queries);
  }
  function describe(sample) {
    const statements = sample.profile.calls.flatMap(call => call.statements), reads = statements.filter(statement => statement.verb === 'SELECT');
    return {sequence: sample.sequence, count: sample.count, phase: sample.action === 'step' ? sample.profile.phaseAtEntry : sample.action, sdkCalls: sample.profile.sdkCalls, sqlStatements: sample.profile.sqlStatements, selectStatements: reads.length, batchCalls: sample.profile.batchCalls, returnedRowJsonBytes: sample.profile.calls.reduce((sum, call) => sum + call.rowJsonBytes, 0), sdkJsonBytes: sample.profile.calls.reduce((sum, call) => sum + call.sdkJsonBytes, 0), largestReadRowJsonBytes: Math.max(0, ...reads.map(statement => statement.rowJsonBytes)), readsAtLeast32000RowBytes: reads.filter(statement => statement.rowJsonBytes >= 32000).length};
  }
  const described = samples.map(describe);
  const result = {version: 'backend v0.3.6 old cloud peaks versus local native IO', comparedAt: new Date().toISOString(), baselineCallsCompared: samples.length, allActionAndSqlCountsMatch: true, cloudCountsMatched: peaks.cpuCountMatchesClient, recordedCloudMaxCpuMs: peaks.maxCpuMs, cloudCpuMeasuredThisRun: false, exactInvocationAttributionProven: false, nativeByteSizesAreNotHistoricalCloudMeasurements: true, baselineRequestsMatchingFourLargeReads: described.filter(sample => sample.readsAtLeast32000RowBytes >= 4).length, peakCandidates: []};
  for (const peak of peaks.peaks) result.peakCandidates.push({bucketStart: peak.bucketStart, recordedCloudMaxCpuMs: peak.maxCpuMs, candidates: peak.possibleClientCalls.map(previous => {
    const sample = described[previous.sequence - 1]; assert.ok(sample);
    assert.equal(sample.count, previous.count); assert.equal(sample.phase, previous.inferredPhase);
    return sample;
  })});
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  assert.equal(process.argv.length, 2);
  const load = name => JSON.parse(readFileSync(new URL('../' + name, import.meta.url), 'utf8'));
  const result = correlateUploadIo(load('market-upload-io-local-v0.3.6.json'), load('market-upload-cloud-01-checks-v0.3.6.json'), load('market-upload-cloud-01-peak-candidates-v0.3.6.json'), load('market-upload-cloud-01-deployment-v0.3.6.json'));
  writeFileSync(new URL('../market-upload-io-correlation-v0.3.6.json', import.meta.url), JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify(result, null, 2));
}
