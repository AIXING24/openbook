import assert from 'node:assert/strict';
import {phaseAuthPlan as plan} from './phase-auth-plan.mjs';
import {phaseAuthCheckFields} from './phase-auth-status.mjs';

export function assertAuthReadinessSession(session) {
  assert.equal(session.prefix, plan.prefix); assert.equal(session.workerName, plan.workerName);
  assert.match(session.validationToken, /^[a-f0-9]{64}$/);
  assert.ok(Number.isSafeInteger(session.attempts) && session.attempts >= 0 && session.attempts <= plan.clientAttemptLimit);
  const start = Date.parse(session.startedAt), expiry = Date.parse(session.expiresAt);
  assert.ok(Number.isFinite(start) && expiry - start === plan.lifetimeMs);
  if (session.expectedVersionHash !== undefined) assert.match(session.expectedVersionHash, /^[a-f0-9]{64}$/);
}

export async function runAuthReadinessClient(session, {invoke, save, pause, clock = Date.now}) {
  assertAuthReadinessSession(session); assert.equal(session.attempts, 0, 'Consumed readiness run cannot resume');
  const sampleStart = clock();
  const report = {version: plan.version, prefix: plan.prefix, attempts: [], complete: false, ready: false, authReady: false,
    expectedVersionChecked: session.expectedVersionHash !== undefined,
    databaseAccessed: false, globalDeploymentReadyProven: false, cloudRootCauseEstablished: false, freeBudgetApproved: false};
  for (let index = 0; index < plan.clientAttemptLimit; index++) {
    const wait = sampleStart + plan.offsetsMs[index] - clock();
    if (wait > 0) await pause(wait);
    assertAuthReadinessSession(session);
    assert.ok(clock() < Date.parse(session.expiresAt));
    const selected = {sequence: index + 1, kind: index < 6 ? 'readiness' : index === 6 ? 'missing-auth' : 'wrong-route',
      path: index === 7 ? '/not-auth-readiness' : plan.path, authorized: index !== 6,
      body: {probe: 'fixed-auth-readiness', sequence: index + 1}};
    const record = {sequence: selected.sequence, kind: selected.kind, startedAt: new Date(clock()).toISOString(), passed: false};
    session.attempts++; report.attempts.push(record); await save(report, session);
    try {
      const response = await invoke(selected);
      if (Number.isInteger(response.httpStatus) && response.httpStatus >= 100 && response.httpStatus <= 599) record.httpStatus = response.httpStatus;
      assert.ok([200, 401, 400].includes(record.httpStatus));
      if (selected.kind === 'wrong-route') {assert.equal(response.httpStatus, 400); assert.equal(response.body?.error, 'Fixed auth readiness route required');}
      else {
        assert.equal(response.body?.schema, 1); assert.equal(response.body.sequence, selected.sequence);
        assert.equal(response.body.release, plan.release); assert.equal(response.body.databaseAccessed, false);
        assert.equal(response.body.globalDeploymentReadyProven, false);
        assert.equal(response.body.ready, response.httpStatus === 200);
        assert.deepEqual(Object.keys(response.body.checks ?? {}).sort(), [...phaseAuthCheckFields].sort());
        assert.ok(Object.values(response.body.checks).every(value => typeof value === 'boolean'));
        assert.deepEqual(Object.keys(response.body.shape ?? {}).sort(), ['enumerableFields', 'ownFields', 'readFailures']);
        assert.ok(Object.values(response.body.shape).every(value => Number.isSafeInteger(value) && value >= 0 && value <= 6));
        assert.ok(response.body.serverNow === null || Number.isSafeInteger(response.body.serverNow) && response.body.serverNow >= 0 && response.body.serverNow <= 8640000000000000);
        const normalizedChecks = Object.fromEntries(phaseAuthCheckFields.map(field => [field, response.body.checks[field]]));
        const failed = Object.entries(normalizedChecks).find(([, value]) => !value);
        assert.equal(response.body.ready, !failed);
        assert.equal(response.body.reason, failed?.[0] ?? 'ready');
        if (selected.kind === 'missing-auth') {assert.equal(response.httpStatus, 401); assert.equal(response.body.checks.tokenMatches, false);}
        assert.ok(response.body.versionHash === null || typeof response.body.versionHash === 'string' && /^[a-f0-9]{64}$/.test(response.body.versionHash));
        record.status = {ready: response.body.ready, reason: response.body.reason, checks: normalizedChecks, shape: response.body.shape, serverNow: response.body.serverNow,
          versionHash: response.body.versionHash, versionMatched: session.expectedVersionHash === undefined ? null : response.body.versionHash === session.expectedVersionHash};
      }
      record.passed = true;
    } catch {
      record.failed = true; record.failureCategory = record.httpStatus === undefined ? 'transport-or-invoke' : 'response-protocol';
      throw Error('Readiness transport or protocol failed; no automatic retry');
    } finally {record.completedAt = new Date(clock()).toISOString(); await save(report, session);}
  }
  report.complete = true;
  report.authReady = report.attempts.slice(4, 6).every(attempt => attempt.status?.ready === true);
  report.ready = report.authReady && report.expectedVersionChecked && report.attempts.slice(4, 6).every(attempt => attempt.status?.versionMatched === true);
  await save(report, session); return report;
}
