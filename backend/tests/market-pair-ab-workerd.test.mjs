import test from 'node:test';
import assert from 'node:assert/strict';
import {rehearsePairAb} from '../scripts/rehearse-pair-ab.mjs';

test('native Workerd/D1 uses the new bounded pair entry for all 2032 requests and disposes both runtimes', async () => {
  const report = await rehearsePairAb({native: true});
  assert.equal(report.complete, true); assert.equal(report.pairs.length, 1016); assert.equal(report.attempts.length, 2032);
  assert.equal(report.runs.length, 8); assert.ok(report.runs.every(run => run.referenceMatches));
  assert.equal(report.boundaries.length, 4); assert.equal(report.productionTablesAbsent, true);
  assert.equal(report.nativeWorkerdExecuted, true); assert.equal(report.modelledMetadataUsed, false);
  assert.equal(report.cloudRequests, 0); assert.equal(report.cpuMeasured, false); assert.equal(report.freeBudgetApproved, false);
  assert.equal(report.groups[0].database.queries, report.groups[1].database.queries);
  assert.equal(report.groups[0].database.rowsWritten, report.groups[1].database.rowsWritten);
  assert.ok(report.groups[0].sdkCalls > report.groups[1].sdkCalls);
  for (const pair of report.pairs) assert.equal(pair.protocolMatches, true);
});
