import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';

test('archived assembly comparison preserves native scan differences and payload peaks without a cloud CPU claim', () => {
  const report = JSON.parse(readFileSync(new URL('../market-assembly-batch-local-v0.3.6.json', import.meta.url)));
  assert.equal(report.complete, true);
  assert.equal(report.cloudRequests, 0);
  assert.equal(report.cloudCpuMeasured, false);
  assert.equal(report.freeBudgetApproved, false);
  assert.equal(report.productionChanged, false);
  assert.equal(report.modesNotCombined, true);
  assert.equal(report.scanCountsEqualInTheseNativeRuns, false);
  assert.ok(report.readScanDeltas.length > 0);
  const [baseline, combined, batched] = report.modes;
  assert.deepEqual([baseline.candidate, combined.candidate, batched.candidate], ['baseline', 'assembly-read', 'assembly-batch']);
  assert.equal(baseline.requests + combined.requests + batched.requests, 3669);
  for (const field of ['sqlStatements', 'rowsWritten', 'rowJsonBytes', 'assemblyMaxReadRowJsonBytes']) assert.equal(batched[field], baseline[field]);
  assert.ok(combined.rowsRead > baseline.rowsRead);
  assert.ok(batched.sdkCalls < baseline.sdkCalls);
  assert.ok(batched.assemblyMaxSdkReadRowJsonBytes > baseline.assemblyMaxSdkReadRowJsonBytes);
  assert.ok(batched.assemblyMaxSdkReadRowJsonBytes < combined.assemblyMaxSdkReadRowJsonBytes);
  for (const current of report.reports) {
    assert.equal(current.runtimeDisposed, true);
    assert.equal(current.productionTablesAbsent, true);
    assert.equal(current.sourceHashes['market-evidence.mjs'], '23026240118998159573f87ac8f1d6388149892506e22a9a650bdd3c5527f822');
    assert.equal(current.sourceHashes['market-validation.mjs'], '434a9edb023cbf9951a69655a3a4160ff2cb3b88a923af7873ee70974f7b57af');
  }
  assert.match(report.cloudQueryUnitClarification, /SQL result entries/);
  const checks = JSON.parse(readFileSync(new URL('../market-assembly-batch-checks-v0.3.6.json', import.meta.url)));
  assert.equal(checks.nativeReportSha256, createHash('sha256').update(readFileSync(new URL('../market-assembly-batch-local-v0.3.6.json', import.meta.url))).digest('hex'));
  assert.equal(checks.uniqueTargetedTestsPassed, checks.pureSqliteAndReportTests + checks.nativeWorkerdD1Tests);
  assert.equal(checks.cpuFixProven, false);
  assert.equal(checks.scanSavingsProven, false);
});
