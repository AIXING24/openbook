import test from 'node:test';
import assert from 'node:assert/strict';
import {runAuthReadinessCloud} from '../scripts/cloud-auth-readiness.mjs';

import {rehearseAuthCloud} from '../diagnostics/phase-auth-rehearsal.mjs';


test('actual bounded client and Worker run eight no-D1 requests before independent cleanup', async () => {
  const result = await rehearseAuthCloud(); assert.equal(result.failed, false); assert.equal(result.calls, 8);
  assert.equal(result.reports.result.ready, true); assert.equal(result.reports.cleanup.complete, true); assert.equal(result.privateRemoved, true); assert.equal(result.originalDeleted, false);
});
test('planned propagation observations can distinguish missing binding then ready without extra requests', async () => {
  const result = await rehearseAuthCloud('lag'); assert.equal(result.calls, 8); assert.equal(result.reports.checks.attempts[0].status.reason, 'tokenFormatValid'); assert.equal(result.reports.result.ready, true);
});
test('transport failure preserves HTTP and exit code and stops after one charged attempt', async () => {
  const result = await rehearseAuthCloud('transport'); assert.equal(result.failed, true); assert.equal(result.calls, 1);
  assert.equal(result.reports.failure.httpStatus, 200); assert.equal(result.reports.failure.curlExitCode, 92); assert.equal(result.reports.cleanup.complete, true);
});
test('matching auth with wrong deployment version is incomplete and still cleans up', async () => {
  const result = await rehearseAuthCloud('wrong-version'); assert.equal(result.failed, true); assert.equal(result.reports.result.authReady, true); assert.equal(result.reports.result.ready, false); assert.equal(result.reports.cleanup.complete, true);
});
test('partial deployment is cleaned but a pre-existing target is never adopted or deleted', async () => {
  const partial = await rehearseAuthCloud('deploy-failure'); assert.equal(partial.calls, 0); assert.equal(partial.workerRemoved, true); assert.equal(partial.privateRemoved, true);
  const existing = await rehearseAuthCloud('existing'); assert.equal(existing.calls, 0); assert.equal(existing.workerRemoved, false); assert.equal(existing.reports.cleanup, undefined);
});
test('report failure keeps successful physical cleanup separate from reporting failure', async () => {
  const result = await rehearseAuthCloud('report-failure'); assert.equal(result.failed, true); assert.equal(result.workerRemoved, true); assert.equal(result.privateRemoved, true);
  assert.equal(result.reports.failure.phase, 'reporting'); assert.equal(result.reports.failure.cleanupResult.complete, true);
});
test('CLI scope confirmation rejects before loading account configuration or credentials', async () => {
  await assert.rejects(() => runAuthReadinessCloud('all', undefined));
  await assert.rejects(() => runAuthReadinessCloud('all', '--confirm-scope=market-phase-controls-02'));
});

test('expired preparation cannot invoke readiness and still removes owned resources', async () => {
  const result = await rehearseAuthCloud('expired'); assert.equal(result.failed, true); assert.equal(result.calls, 0); assert.equal(result.reports.cleanup.complete, true);
});
test('ownership mismatch never deletes the uncertain worker or private recovery state', async () => {
  const result = await rehearseAuthCloud('wrong-owner'); assert.equal(result.failed, true); assert.equal(result.calls, 0); assert.equal(result.workerRemoved, false); assert.equal(result.privateRemoved, false); assert.equal(result.reports.cleanup.complete, false);
});
test('physical cleanup failure truthfully preserves residue and original service', async () => {
  const result = await rehearseAuthCloud('cleanup-failure'); assert.equal(result.failed, true); assert.equal(result.calls, 8); assert.equal(result.workerRemoved, false); assert.equal(result.privateRemoved, false); assert.equal(result.reports.cleanup.complete, false); assert.equal(result.originalDeleted, false);
});
