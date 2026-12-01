import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';

test('pair archive retains scan cost and near-limit native bytes without approving free CPU', () => {
  const data = readFileSync(new URL('../market-assembly-pair-local-v0.3.6.json', import.meta.url));
  const report = JSON.parse(data);
  const checks = JSON.parse(readFileSync(new URL('../market-assembly-pair-checks-v0.3.6.json', import.meta.url)));
  assert.equal(createHash('sha256').update(data).digest('hex'), checks.nativeReportSha256);
  assert.equal(report.complete, true);
  for (const flag of ['cloudCpuMeasured', 'cloudCpuFixProven', 'freeBudgetApproved', 'productionChanged', 'theoreticalWireByteLimitProven']) assert.equal(report[flag], false);
  assert.equal(report.cloudRequests, 0);
  assert.equal(report.nativeScanDifferencesRetained, true);
  const [baseline, triple, pair] = report.modes;
  assert.deepEqual(report.modes.map(mode => mode.candidate), ['baseline', 'assembly-batch', 'assembly-pair']);
  assert.equal(report.modes.reduce((sum, mode) => sum + mode.requests, 0), checks.nativeComparisonRequests);
  assert.ok(baseline.sdkCalls > pair.sdkCalls && pair.sdkCalls > triple.sdkCalls);
  assert.ok(pair.rowsRead > baseline.rowsRead);
  for (const field of ['sqlStatements', 'rowsWritten', 'rowJsonBytes', 'assemblyMaxRecordReadRowJsonBytes']) assert.equal(pair[field], baseline[field]);
  assert.equal(report.boundaries.length, 2);
  for (const boundary of report.boundaries) {
    assert.ok(boundary.modes[0].sdkReadRowPeak < boundary.modes[2].sdkReadRowPeak);
    assert.ok(boundary.modes[2].sdkReadRowPeak < boundary.modes[1].sdkReadRowPeak);
  }
  for (const current of report.reports) {
    assert.equal(current.runtimeDisposed, true);
    assert.equal(current.productionTablesAbsent, true);
    assert.ok(current.runs.every(run => run.referenceMatches));
    assert.equal(current.sourceHashes['market-evidence.mjs'], '23026240118998159573f87ac8f1d6388149892506e22a9a650bdd3c5527f822');
    assert.equal(current.sourceHashes['market-validation.mjs'], '434a9edb023cbf9951a69655a3a4160ff2cb3b88a923af7873ee70974f7b57af');
  }
  assert.equal(checks.uniqueTargetedTestsPassed, checks.pureSqliteAndReportTests + checks.nativeWorkerdD1Tests);
});
