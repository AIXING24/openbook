import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';

const report = JSON.parse(readFileSync(new URL('../market-assembly-join-local-v0.3.6.json', import.meta.url)));

test('native joined evidence preserves successful full flows and adverse read/byte measurements', () => {
  assert.equal(report.environment, 'local-native-workerd-d1');
  assert.equal(report.complete, true);
  assert.equal(report.fixtureCount, 7);
  assert.equal(report.comparisons.length, 7);
  assert.ok(report.comparisons.every(fixture => fixture.completePayloadsMatched));
  const [baseline, joined] = report.modes;
  assert.equal(baseline.requests, 744);
  assert.equal(joined.requests, 744);
  assert.equal(joined.totals.sdkCalls - baseline.totals.sdkCalls, -87);
  assert.equal(joined.totals.sqlStatements - baseline.totals.sqlStatements, -87);
  assert.equal(joined.totals.rowsWritten, baseline.totals.rowsWritten);
  assert.equal(joined.totals.rowsRead - baseline.totals.rowsRead, 128);
  assert.equal(joined.totals.resultRowsJsonBytes - baseline.totals.resultRowsJsonBytes, 4090);
  assert.ok(report.modes.every(mode => mode.runtimeDisposed && mode.productionTablesAbsent && mode.oversizedRequestRejected && mode.revisionAndOwnerBoundariesPassed));
  assert.equal(report.cloudRequests, 0);
  assert.equal(report.cloudCpuMeasured, false);
  assert.equal(report.freeBudgetApproved, false);
});

test('native comparison and historical cloud execution source hashes remain reproducible', () => {
  const historical = JSON.parse(readFileSync(new URL('../market-phase-controls-03-checks-v0.3.6.json', import.meta.url)));
  for (const hashes of [report.sourceHashes, historical.sourceHashes]) {
    for (const [name, expected] of Object.entries(hashes)) {
      assert.equal(createHash('sha256').update(readFileSync(new URL('../' + name, import.meta.url))).digest('hex'), expected, name);
    }
  }
});
