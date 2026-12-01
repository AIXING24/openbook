import test from 'node:test';
import assert from 'node:assert/strict';
import {rehearsePairAb} from '../scripts/rehearse-pair-ab.mjs';

export function assertPairAbRehearsal(report) {
  assert.equal(report.complete, true); assert.equal(report.pairs.length, 1016); assert.equal(report.attempts.length, 2032);
  assert.equal(report.runs.length, 8); assert.ok(report.runs.every(run => run.referenceMatches));
  assert.equal(report.boundaries.length, 4); assert.equal(report.productionTablesAbsent, true);
  assert.equal(report.cloudRequests, 0); assert.equal(report.cpuMeasured, false); assert.equal(report.freeBudgetApproved, false);
  assert.equal(report.pairs.filter(pair => pair.action === 'state' && pair.label === 'state').length, 8);
  for (const [index, pair] of report.pairs.entries()) assert.deepEqual(pair.executionOrder, index % 2 ? ['assembly-pair', 'baseline'] : ['baseline', 'assembly-pair']);
  assert.equal(report.groups[0].database.queries, report.groups[1].database.queries);
  assert.equal(report.groups[0].database.rowsWritten, report.groups[1].database.rowsWritten);
  assert.ok(report.groups[0].sdkCalls > report.groups[1].sdkCalls);
  for (const group of report.groups) {
    assert.equal(group.phases.reduce((sum, phase) => sum + phase.sqlStatements, 0), group.database.queries);
    assert.equal(group.phases.reduce((sum, phase) => sum + phase.requests, 0), group.requests);
    assert.ok(group.phases.some(phase => phase.phase === 'assemble'));
  }
  assert.deepEqual(report.groups[0].phases.map(phase => phase.phase), report.groups[1].phases.map(phase => phase.phase));
}

test('socket-free SQLite rehearses all 2032 pair requests with modelled row metadata only', async () => {
  const report = await rehearsePairAb(); assertPairAbRehearsal(report);
  assert.equal(report.nativeWorkerdExecuted, false); assert.equal(report.modelledMetadataUsed, true);
});
