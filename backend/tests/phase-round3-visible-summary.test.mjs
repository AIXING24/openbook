import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {summarizeRound3Visible} from '../diagnostics/phase-round3-visible-summary.mjs';

function evidence() {
  return ['visible-calls', 'checks', 'readiness', 'cpu-sample-3'].map(name => JSON.parse(readFileSync(new URL('../market-phase-controls-03-' + name + '-v0.3.6.json', import.meta.url))));
}

test('all visible calls match client versions and actual stages without claiming fractional CPU or a root cause', () => {
  const result = summarizeRound3Visible(...evidence());
  assert.equal(result.linkedCalls, 44);
  assert.equal(result.uniqueEvents, 129);
  assert.equal(result.fullPhaseSourcesVerified, 37);
  assert.deepEqual(result.visiblyAbove10ms, [5, 11, 13, 14, 15, 19, 22, 32]);
  assert.deepEqual(result.at10msPrecisionBoundary, [17, 21]);
  assert.equal(result.groups.find(group => group.mode === 'assemble' && group.padded).cpuDisplayMs.median, 19);
  assert.equal(result.groups.find(group => group.mode === 'control' && !group.padded).cpuDisplayMs.max, 12);
  assert.equal(result.calls[40].cpuTimeMs, 0);
  assert.equal(result.calls[43].stages.admission.rowsWritten, 2);
  assert.equal(result.calls[12].stages.admission.rowsRead, 11);
  assert.equal(result.exactGraphqlPeakAttributionProven, false);
  assert.equal(result.cpuRootCauseEstablished, false);
  assert.equal(result.freeBudgetApproved, false);
});

for (const [name, modify] of [
  ['missing CPU treated as zero', reports => reports[0].records[40][3] = null],
  ['two client attempts sharing an invocation alias', reports => reports[0].records[1][1] = reports[0].records[0][1]],
  ['application counters changed', reports => reports[0].records[12][13][1][2]++],
  ['padded variant guessed incorrectly', reports => reports[0].records[13][11] = false],
  ['wrong version', reports => reports[0].versionHash = 'c'.repeat(64)],
  ['missing phase source', reports => reports[0].records[36][13] = null],
  ['mixed source hashes', reports => reports[3].sourceHashes = {}],
  ['wrong service', reports => reports[0].workerName = 'other-worker'],
  ['extra unaccounted log event', reports => reports[0].collection.uniqueEvents++],
  ['unproven complete GraphQL count', reports => reports[3].observation.countsMatched = false],
]) {
  test('rejects ' + name, () => {
    const reports = evidence(); modify(reports); assert.throws(() => summarizeRound3Visible(...reports));
  });
}
