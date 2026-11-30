import test from 'node:test';
import assert from 'node:assert/strict';
import {collectCandidateComparison} from '../scripts/compare-upload-candidates.mjs';

test('native Workerd and D1 isolate both IO candidates with exact outputs and unchanged writes', async context => {
  context.diagnostic('Local listeners, temporary synthetic D1 only; external fetch disabled, no cloud access');
  const report = await collectCandidateComparison({counts: [5, 50], stress: true});
  assert.equal(report.reports.length, 3);
  assert.equal(report.complete, true);
  for (const current of report.reports) {
    assert.equal(current.samples.length, 613);
    assert.ok(current.runs.every(run => run.referenceMatches));
    assert.equal(current.runtimeDisposed, true);
    if (current.candidate === 'assembly-read') for (const run of current.runs) {
      const assembly = run.stages.find(stage => stage.stage === 'assemble');
      assert.equal(assembly.perRequest.sdkCalls.max, 4);
    }
    if (current.candidate === 'state-projection') for (const run of current.runs.filter(run => run.kind !== 'baseline')) {
      const state = run.stages.find(stage => stage.stage === 'state');
      assert.ok(state.perRequest.rowJsonBytes.max < 2000);
      assert.equal(state.totals.resultBytes, 0);
      assert.equal(state.totals.headerBytes, 0);
      assert.equal(state.totals.metadataBytes, 0);
    }
  }
});
