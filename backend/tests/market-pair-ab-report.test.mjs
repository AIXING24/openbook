import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {pairAbPlan} from '../diagnostics/pair-ab-plan.mjs';

test('immutable preparation evidence pins tested sources and never promotes local measurements to cloud approval', () => {
  const report = JSON.parse(readFileSync(new URL('../market-pair-ab-preparation-local-v0.3.6-r2.json', import.meta.url), 'utf8'));
  assert.equal(report.complete, true); assert.deepEqual(report.plan, pairAbPlan);
  for (const [file, hash] of Object.entries(report.sourceHashes)) assert.equal(createHash('sha256').update(readFileSync(new URL('../' + file, import.meta.url))).digest('hex'), hash, file);
  for (const field of ['cloudCpuMeasured', 'cloudCleanupVerified', 'deployed', 'freeBudgetApproved', 'scheduledCompletionTested', 'productionChanged']) assert.equal(report[field], false);
  assert.equal(report.cloudRequests, 0); assert.equal(report.countersAndLogsAddSymmetricOverhead, true);
  for (const local of [report.socketFree, report.native]) {
    assert.equal(local.pairs, 1016); assert.equal(local.dispatches, 2032); assert.equal(local.runs.length, 8); assert.equal(local.boundaries, 4);
    assert.ok(local.runs.every(run => run.referenceMatches)); assert.equal(local.productionTablesAbsent, true);
    assert.ok(local.maxRequestBytes <= 8192); assert.equal(local.sourceNetworkDisabled, true); assert.equal(local.runtimesDisposedBeforeReturn, true);
    assert.equal(local.groups[0].database.queries, local.groups[1].database.queries); assert.equal(local.groups[0].database.rowsWritten, local.groups[1].database.rowsWritten);
    assert.ok(local.groups[0].sdkCalls > local.groups[1].sdkCalls);
  }
  assert.equal(report.native.realLocalD1MetadataMeasured, true); assert.equal(report.socketFree.modelledMetadataUsed, true);
  assert.equal(report.sourceHashes['market-evidence.mjs'], '23026240118998159573f87ac8f1d6388149892506e22a9a650bdd3c5527f822');
  assert.equal(report.sourceHashes['market-validation.mjs'], '434a9edb023cbf9951a69655a3a4160ff2cb3b88a923af7873ee70974f7b57af');
});
