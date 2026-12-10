import assert from 'node:assert/strict';
import {phaseAuthPlan as plan} from './phase-auth-plan.mjs';

export function summarizeAuthReadiness({preflight, deployment, checks, result, cleanup}) {
  for (const report of [preflight, deployment, result, cleanup]) assert.deepEqual(report.sourceHashes, checks.sourceHashes);
  assert.equal(preflight.freshIsolation, true); assert.equal(preflight.databasesCreated, 0); assert.equal(preflight.cronCount, 0);
  assert.equal(deployment.workerName, plan.workerName); assert.equal(deployment.bindingsVerified, true);
  assert.equal(deployment.databasesCreated, 0); assert.equal(deployment.cronCount, 0);
  assert.equal(checks.prefix, plan.prefix); assert.equal(checks.complete, true); assert.equal(checks.ready, true); assert.equal(checks.authReady, true); assert.equal(checks.expectedVersionChecked, true);
  assert.equal(checks.attempts.length, 8);
  const readiness = checks.attempts.slice(0, 6);
  for (const [index, attempt] of checks.attempts.entries()) {assert.equal(attempt.sequence, index + 1); assert.equal(attempt.passed, true);}
  for (const attempt of readiness) {
    assert.equal(attempt.kind, 'readiness'); assert.equal(attempt.httpStatus, 200); assert.equal(attempt.status.ready, true);
    assert.equal(attempt.status.reason, 'ready'); assert.ok(Object.values(attempt.status.checks).every(value => value === true));
    assert.equal(attempt.status.versionMatched, true); assert.equal(attempt.status.versionHash, deployment.expectedVersionHash);
    for (const value of Object.values(attempt.status.shape)) assert.ok(Number.isSafeInteger(value) && value >= 0 && value <= 6);
  }
  const missing = checks.attempts[6], route = checks.attempts[7];
  assert.equal(missing.kind, 'missing-auth'); assert.equal(missing.httpStatus, 401); assert.equal(missing.status.checks.tokenMatches, false);
  assert.equal(missing.status.versionMatched, true); assert.equal(missing.status.versionHash, deployment.expectedVersionHash);
  assert.equal(route.kind, 'wrong-route'); assert.equal(route.httpStatus, 400);
  assert.equal(result.complete, true); assert.equal(result.ready, true); assert.equal(result.requests, 8);
  assert.equal(result.freeBudgetApproved, false); assert.equal(result.cloudRootCauseEstablished, false);
  for (const key of ['complete', 'resourcesRemoved', 'originalUnchanged', 'privateRemoved']) assert.equal(cleanup[key], true);
  assert.deepEqual(cleanup.failures, []);
  const shapes = readiness.map(attempt => attempt.status.shape);
  const start = checks.attempts[0].startedAt, end = checks.attempts.at(-1).completedAt;
  return {version: 'backend v0.3.6 auth readiness cloud acceptance', environment: 'cloud', prefix: plan.prefix,
    attempts: 8, successfulAuthObservations: 6, expectedBoundaryResponses: 2, observedVersionMatched: true,
    ownFieldRange: [Math.min(...shapes.map(value => value.ownFields)), Math.max(...shapes.map(value => value.ownFields))],
    enumerableFieldRange: [Math.min(...shapes.map(value => value.enumerableFields)), Math.max(...shapes.map(value => value.enumerableFields))],
    fieldReadFailureCount: shapes.reduce((total, value) => total + value.readFailures, 0),
    clientStartedAt: start, clientCompletedAt: end, clientElapsedMsIncludingPlannedWaits: Date.parse(end) - Date.parse(start),
    currentServerTimeWithinClientWindows: readiness.every(attempt => attempt.status.serverNow >= Date.parse(attempt.startedAt) - 1000 && attempt.status.serverNow <= Date.parse(attempt.completedAt) + 1000),
    resourcesRemoved: true, privateFilesRemoved: true, originalConfigurationUnchanged: true,
    databasesCreated: 0, databaseUsed: false, cpuMeasured: false, businessStagesTested: false,
    historicalRound2RootCauseEstablished: false, globalDeploymentReadyProven: false, freeBudgetApproved: false};
}
