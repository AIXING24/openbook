import test from 'node:test';
import assert from 'node:assert/strict';
import {rehearseRound2} from '../diagnostics/phase-round2-rehearsal.mjs';

test('new namespace and diagnosed execution chain run all 40 requests against native local Workerd/D1 and dispose', async () => {
  const report = await rehearseRound2({native: true});
  assert.equal(report.failure, null); assert.equal(report.nativeWorkerdExecuted, true);
  assert.equal(report.modeledMetadataUsed, false); assert.equal(report.modeledControlPlane, true);
  assert.equal(report.probeAttempts, 40); assert.equal(report.reports.audit.originalCommitMatches, 18);
  assert.equal(report.reports.cleanup.complete, true); assert.equal(report.nativeRuntimeDisposed, true);
  assert.equal(report.cloudRequests, 0); assert.equal(report.cloudResourcesCreated, false); assert.equal(report.cpuMeasured, false);
  assert.equal(report.privateSessionRemoved, true); assert.equal(report.protectedOriginalPresent, true);
});
