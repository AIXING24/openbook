import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {summarizeRound2Cloud} from '../diagnostics/phase-round2-cloud-summary.mjs';

function evidence() {
  return Object.fromEntries(['preflight', 'deployment', 'seed', 'checks', 'audit', 'cpu-sample-1', 'cpu-sample-2', 'cpu-sample-3', 'cleanup', 'lifecycle', 'failure'].map(suffix => [suffix, JSON.parse(readFileSync(new URL('../market-phase-controls-02-' + suffix + '-v0.3.6.json', import.meta.url)))]));
}
test('actual failed round2 records preserve HTTP failure, management cost and absence of business CPU proof', () => {
  const result = summarizeRound2Cloud(evidence());
  assert.equal(result.attemptsCharged, 1);
  assert.equal(result.failureDiagnostic.httpStatus, 401);
  assert.deepEqual(result.knownManagementD1Metadata, {queries: 121, rowsRead: 113, rowsWritten: 3884});
  assert.equal(result.finalOfficialCpuObservation.maxCpuMs, 0.774);
  assert.equal(result.finalOfficialCpuObservation.observedRequests, 1);
  assert.equal(result.cpuObservationCoversBusinessStages, false);
  assert.equal(result.freeBudgetApproved, false);
  assert.equal(result.rootCauseEstablished, false);
});
for (const [name, modify] of [
  ['continued after failed request', reports => reports.checks.attempts.push({...reports.checks.attempts[0], attempt: 2})],
  ['local rehearsal presented as cloud', reports => reports.seed.environment = 'local-rehearsal'],
  ['mixed source revision', reports => reports.deployment.sourceHashes = {...reports.deployment.sourceHashes, unexpected: 'changed'}],
  ['CPU belonging to another worker', reports => reports['cpu-sample-3'].condition.scriptName = 'another-worker'],
  ['cleanup failure presented as removed', reports => reports.cleanup.resourcesRemoved = false],
  ['business commit despite authentication failure', reports => reports.audit.originalCommitMatches = 1],
  ['CPU sample reclassified as free approval', reports => reports['cpu-sample-3'].freeBudgetApproved = true],
]) {
  test('rejects ' + name, () => {const reports = evidence(); modify(reports); assert.throws(() => summarizeRound2Cloud(reports));});
}
