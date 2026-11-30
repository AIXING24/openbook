import test from 'node:test';
import assert from 'node:assert/strict';
import {collectLocalUploadIo} from '../scripts/profile-upload-io.mjs';

test('native D1 profiles the original cloud path, batches and server phases with unchanged outcomes', async () => {
  const report = await collectLocalUploadIo({counts: [5, 50], stress: true});
  assert.ok(report.complete && report.runtimeDisposed && report.productionTablesAbsent);
  assert.equal(report.cloudRequests, 0); assert.equal(report.cloudCpuMeasured, false);
  assert.deepEqual(report.runs.map(run => run.resultStatus), ['verified-candidate', 'verified-candidate', 'verified-candidate', 'pending']);
  assert.equal(report.runs[0].fullPathCalls, 40); assert.equal(report.runs[1].fullPathCalls, 265);
  for (const run of report.runs) {
    const stages = ['begin', 'append', 'seal', 'assemble', 'closes', 'instruments', 'finalize', 'result'];
    if (run.kind !== 'baseline') stages.push('state');
    assert.deepEqual(run.stages.map(stage => stage.stage), stages);
    assert.ok(run.stages.some(stage => stage.perRequest.sqlStatements.max > stage.perRequest.sdkCalls.max));
    assert.ok(report.samples.filter(sample => sample.run === run.index).every(sample => sample.profile.calls.every(call => call.operation !== 'first')));
  }
  const baseline = report.runs[1].stages.find(stage => stage.stage === 'assemble'), padded = report.runs[2].stages.find(stage => stage.stage === 'assemble');
  assert.ok(padded.perRequest.maxReadRowJsonBytes.max > baseline.perRequest.maxReadRowJsonBytes.max);
  const state = report.samples.find(sample => sample.kind === 'padded-valid' && sample.action === 'state');
  assert.equal(state.profile.sdkCalls, 1);
  assert.ok(state.profile.calls[0].rowJsonBytes > 100000 && state.responseBytes < 1000);
  assert.doesNotMatch(JSON.stringify(report), /Bearer |fixture-alice|"id"\s*:|"payload"\s*:\s*"|SELECT j\./);
});
