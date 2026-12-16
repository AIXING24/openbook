import assert from 'node:assert/strict';
import {test} from 'node:test';
import {runAssemblyCloud} from '../scripts/cloud-version-hash-06.mjs';
import {rehearseAssemblyCloud} from '../diagnostics/version-hash-rehearsal-06.mjs';
import {captureAssemblyTransfer} from '../diagnostics/version-hash-transport-06.mjs';
import {collectVersionHashTelemetry} from '../diagnostics/version-hash-telemetry-06.mjs';

test('native 06 lifecycle connects readiness, 40 parsed responses, audit and cleanup', async () => {
  const result = await rehearseAssemblyCloud({native: true});
  assert.equal(result.failure, null);
  assert.equal(result.readinessAttempts, 4);
  assert.equal(result.probeAttempts, 40);
  assert.equal(result.reports.audit.originalCommitMatches, 24);
  assert.equal(result.reports.audit.consumedSlots, 36);
  const cached = result.reports.checks.attempts.filter(record => record.versionPolicy === 'cached');
  assert.equal(cached.length, 18);
  assert.equal(cached.filter(record => record.versionProof.cacheHit).length, 17);
  assert.equal(result.reports.cleanup.complete, true);
  assert.equal(result.privateSessionRemoved, true);
  assert.equal(result.nativeRuntimeDisposed, true);
});

test('changed version, changed policy and a failed transfer stop within the fixed budget and clean up', async () => {
  for (const scenario of ['business-version-mismatch', 'business-policy-mismatch', 'http2-stream']) {
    const result = await rehearseAssemblyCloud({scenario});
    assert.equal(result.failure.report.firstFailurePhase, 'execute');
    assert.equal(result.failure.report.firstFailureDiagnostic.httpStatus, 200);
    assert.equal(result.probeAttempts, 2);
    assert.equal(result.reports.checks.attempts[1].passed, false);
    assert.equal(result.reports.cleanup.complete, true);
    assert.equal(result.protectedOriginalPresent, true);
  }
});

test('wrong readiness proof stops before seed and existing targets are not claimed', async () => {
  for (const scenario of ['ready-version-mismatch', 'ready-missing-token', 'existing-target']) {
    const result = await rehearseAssemblyCloud({scenario});
    assert.ok(result.failure);
    assert.equal(result.probeAttempts, 0);
    assert.equal(result.reports.seed, undefined);
    assert.equal(result.protectedOriginalPresent, true);
    if (scenario === 'existing-target') assert.equal(result.simulatedWorkerRemoved, false);
    else assert.equal(result.reports.cleanup.complete, true);
  }
});

test('independent cleanup can recover initial worker deletion failure without another probe', async () => {
  const result = await rehearseAssemblyCloud({scenario: 'cleanup-recovery'});
  assert.equal(result.failure.report.cleanupFailurePhase, 'cleanup');
  assert.equal(result.initialCleanup.complete, false);
  assert.equal(result.reports.cleanup.complete, true);
  assert.equal(result.simulatedWorkerRemoved, true);
  assert.equal(result.simulatedDatabaseRemoved, true);
  assert.equal(result.privateSessionRemoved, true);
  assert.equal(result.protectedOriginalPresent, true);
  assert.equal(result.probeAttempts, 40);
});

test('wrong confirmation, foreign upload destination and attempts over 44 cannot dispatch', async () => {
  await assert.rejects(runAssemblyCloud('all', '--confirm-scope=market-phase-controls-05'));
  const rejectLaunch = {execute() {assert.fail('curl must not launch');}};
  const api = 'https://api.cloudflare.com/client/v4/accounts/' + 'a'.repeat(32) + '/workers/scripts/';
  assert.throws(() => captureAssemblyTransfer('url = "' + api + 'gaintrace-batch-validation"\nrequest = "PUT"\n', rejectLaunch));
  assert.throws(() => captureAssemblyTransfer('url = "https://gaintrace-phase-controls-06.fixture.workers.dev/phase-probe"\nheader = "X-Run-Attempt: 45"\n', rejectLaunch));
});

test('CPU pairing uses two successful correlated calls with matching cache proofs', async () => {
  const workerName = 'gaintrace-phase-controls-06', versionHash = 'a'.repeat(64);
  const counters = {sdkCalls: 1, sqlStatements: 1, resultRowsJsonBytes: 2, rowsRead: 1, rowsWritten: 0, metadataComplete: true};
  const stages = {admission: counters, business: counters, release: counters};
  const fresh = {clientAttempt: 5, kind: 'probe', sequence: 1, mode: 'control', padded: false, round: 1,
    httpStatus: 200, stages, expectedVersionHash: versionHash, versionPolicy: 'fresh', cacheHit: false};
  const cached = {...fresh, clientAttempt: 6, sequence: 2, versionPolicy: 'cached', cacheHit: true};
  let records = [fresh, cached];
  const run = ({mismatch = false} = {}) => collectVersionHashTelemetry({
    account: 'a'.repeat(32), workerName, from: 10, to: 20, expected: records,
    publish: async () => {},
    api: async () => ({result: {run: {status: 'COMPLETED'}, events: {events: records.flatMap(record => {
      function event(suffix, payload) {
        return {timestamp: 15, $metadata: {id: record.sequence + suffix, requestId: 'fixture-' + record.sequence, service: workerName}, ...payload};
      }
      return [
        event('cpu', {$workers: {scriptName: workerName, cpuTimeMs: record.sequence === 1 ? 9 : 5, wallTimeMs: 12, outcome: 'ok'}}),
        event('invocation', {source: {event: 'gaintrace-stage-invocation', clientAttempt: record.clientAttempt, kind: 'phase', status: 200,
          versionHash, versionPolicy: record.versionPolicy, hashCacheHit: mismatch ? false : record.cacheHit}}),
        event('probe', {source: {event: 'gaintrace-phase-probe', ...record}})
      ];
    })}}})
  });
  const accepted = await run();
  assert.equal(accepted.complete, true);
  assert.equal(accepted.pairs[0].status, 'cache-hit');
  assert.equal(accepted.pairs[0].deltaCpuMs, -4);
  assert.equal(accepted.pairs[1].status, 'unavailable');

  const rejected = await run({mismatch: true});
  assert.equal(rejected.complete, false);
  assert.deepEqual(rejected.proofConflicts, [6]);
  assert.equal(rejected.pairs[0].deltaCpuMs, null);

  records = [fresh, {...cached, cacheHit: false}];
  const miss = await run();
  assert.equal(miss.pairs[0].status, 'cache-miss');
  assert.equal(miss.pairs[0].deltaCpuMs, null);
});
