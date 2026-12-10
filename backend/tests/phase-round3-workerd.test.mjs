import test from 'node:test';
import assert from 'node:assert/strict';
import {rehearseRound3} from '../diagnostics/phase-round3-rehearsal.mjs';

test('native Workerd/D1 executes four ready gates and forty phases then verifies commits and disposes', async () => {
  const report = await rehearseRound3({native: true});
  assert.equal(report.failure, null); assert.equal(report.readinessAttempts, 4); assert.equal(report.probeAttempts, 40);
  assert.equal(report.reports.audit.originalCommitMatches, 18); assert.equal(report.reports.readiness.ready, true);
  assert.equal(report.nativeRuntimeDisposed, true); assert.equal(report.privateSessionRemoved, true); assert.equal(report.cloudRequests, 0);
});
