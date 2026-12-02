import test from 'node:test';
import assert from 'node:assert/strict';
import {rehearseNativePhaseProbe} from '../diagnostics/phase-probe-preparation.mjs';

test('native Workerd/D1 executes all 40 bounded probes, verifies commits and disposes without cloud or source access', async () => {
  const report = await rehearseNativePhaseProbe();
  assert.equal(report.complete, true); assert.equal(report.validRequests, 36);
  assert.equal(report.boundaries.length, 4); assert.equal(report.commitMatchesUnwrappedOriginal, true);
  assert.equal(report.slotsConsumedOnce, true); assert.equal(report.admissionReleased, true);
  assert.equal(report.nativeWorkerdExecuted, true); assert.equal(report.runtimeDisposed, true);
  assert.equal(report.outboundNetworkDisabled, true); assert.equal(report.cloudRequests, 0);
  assert.equal(report.cloudResourcesCreated, false); assert.equal(report.cpuMeasured, false);
  assert.equal(report.freeBudgetApproved, false); assert.equal(report.rootCauseEstablished, false);
});
