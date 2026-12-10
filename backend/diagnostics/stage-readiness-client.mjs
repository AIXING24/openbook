import assert from 'node:assert/strict';
import {phaseAuthCheckFields} from './phase-auth-status.mjs';

export async function runStageReadiness(plan, session, {invoke, save, pause, clock = Date.now}) {
  assert.equal(session.readyAttempts, 0); assert.match(session.expectedVersionHash, /^[a-f0-9]{64}$/);
  const report = {prefix: plan.prefix, attempts: [], complete: false, ready: false, databaseAccessed: false, globalDeploymentReadyProven: false};
  const start = clock();
  for (let index = 0; index < plan.readinessRequests; index++) {
    const delay = start + plan.readinessOffsetsMs[index] - clock(); if (delay > 0) await pause(delay);
    assert.ok(clock() < Date.parse(session.expiresAt) && session.readyAttempts < plan.readinessRequests);
    const record = {attempt: ++session.readyAttempts, sequence: index + 1, startedAt: new Date(clock()).toISOString(), passed: false};
    report.attempts.push(record); await save(report);
    try {
      const result = await invoke({kind: 'readiness', sequence: index + 1, path: plan.readinessPath, body: {probe: 'fixed-stage-readiness', sequence: index + 1}});
      record.httpStatus = result.httpStatus;
      assert.ok([200, 401].includes(result.httpStatus)); const body = result.body;
      assert.equal(body?.schema, 1); assert.equal(body.sequence, index + 1); assert.equal(body.release, plan.release);
      assert.equal(body.databaseAccessed, false); assert.equal(body.globalDeploymentReadyProven, false);
      assert.deepEqual(Object.keys(body.checks).sort(), [...phaseAuthCheckFields].sort()); assert.ok(Object.values(body.checks).every(value => typeof value === 'boolean'));
      const checks = Object.fromEntries(phaseAuthCheckFields.map(name => [name, body.checks[name]]));
      const failed = Object.entries(checks).find(([, value]) => !value); assert.equal(body.ready, !failed); assert.equal(body.ready, result.httpStatus === 200); assert.equal(body.reason, failed?.[0] ?? 'ready');
      assert.ok(body.versionHash === null || typeof body.versionHash === 'string' && /^[a-f0-9]{64}$/.test(body.versionHash));
      assert.ok(body.serverNow === null || Number.isSafeInteger(body.serverNow) && body.serverNow >= 0 && body.serverNow <= 8640000000000000);
      assert.deepEqual(Object.keys(body.shape).sort(), ['enumerableFields', 'ownFields', 'readFailures']); assert.ok(Object.values(body.shape).every(value => Number.isSafeInteger(value) && value >= 0 && value <= 6));
      record.status = {ready: body.ready, reason: body.reason, checks, shape: body.shape, serverNow: body.serverNow, versionHash: body.versionHash, versionMatched: body.versionHash === session.expectedVersionHash};
      record.passed = true;
    } catch {record.failed = true; throw Error('Stage readiness protocol or transport failed; no retry');}
    finally {record.completedAt = new Date(clock()).toISOString(); await save(report);}
  }
  report.complete = true; report.ready = report.attempts.slice(-2).every(attempt => attempt.status?.ready && attempt.status.versionMatched);
  await save(report); assert.equal(report.ready, true, 'Stage not ready on expected version'); return report;
}
