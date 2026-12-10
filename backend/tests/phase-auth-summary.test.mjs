import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {summarizeAuthReadiness} from '../diagnostics/phase-auth-summary.mjs';

const evidence = () => Object.fromEntries(['preflight', 'deployment', 'checks', 'result', 'cleanup'].map(name => [name, JSON.parse(readFileSync(new URL('../market-auth-readiness-01-' + name + '-v0.3.6.json', import.meta.url)))]));
test('actual cloud evidence verifies six auth passes, two boundaries and scoped cleanup without business approval', () => {
  const summary = summarizeAuthReadiness(evidence()); assert.equal(summary.successfulAuthObservations, 6); assert.equal(summary.expectedBoundaryResponses, 2);
  assert.equal(summary.historicalRound2RootCauseEstablished, false); assert.equal(summary.freeBudgetApproved, false);
  assert.deepEqual(summary.enumerableFieldRange, [6, 6]); assert.equal(summary.databaseUsed, false);
});
test('wrong expected deployment version cannot be summarized as ready', () => {
  const reports = evidence(); reports.deployment.expectedVersionHash = 'b'.repeat(64); assert.throws(() => summarizeAuthReadiness(reports));
});
test('a failed auth observation cannot be silently counted as success', () => {
  const reports = evidence(); reports.checks.attempts[0].httpStatus = 401; assert.throws(() => summarizeAuthReadiness(reports));
});
test('private cleanup failure cannot be presented as complete', () => {
  const reports = evidence(); reports.cleanup.privateRemoved = false; assert.throws(() => summarizeAuthReadiness(reports));
});
test('valid non-enumerable binding evidence remains compatible and does not establish historical root cause', () => {
  const reports = evidence(); for (const item of reports.checks.attempts.slice(0, 6)) item.status.shape.enumerableFields = 0;
  const summary = summarizeAuthReadiness(reports); assert.deepEqual(summary.enumerableFieldRange, [0, 0]); assert.equal(summary.historicalRound2RootCauseEstablished, false);
});
