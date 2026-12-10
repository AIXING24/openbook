import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {summarizeRound3Cloud} from '../diagnostics/phase-round3-cloud-summary.mjs';

function evidence() {
  return Object.fromEntries(['preflight', 'deployment', 'readiness', 'seed', 'checks', 'audit', 'cpu-sample-1', 'cpu-sample-2', 'cpu-sample-3', 'telemetry-1', 'cleanup', 'lifecycle'].map(suffix =>
    [suffix, JSON.parse(readFileSync(new URL('../market-phase-controls-03-' + suffix + '-v0.3.6.json', import.meta.url)))]));
}

test('actual round3 evidence separates successful business, all measured D1 costs and failed CPU budget', () => {
  const result = summarizeRound3Cloud(evidence());
  assert.equal(result.attemptsCharged, 44);
  assert.equal(result.businessPhaseCommitsVerified, 18);
  assert.deepEqual(result.workerMeasuredD1Totals, {sdkCalls: 163, sqlStatements: 298, resultRowsJsonBytes: 72434, rowsRead: 629, rowsWritten: 242});
  assert.deepEqual(result.managementD1Totals, {queries: 157, rowsRead: 149, rowsWritten: 3884});
  assert.deepEqual(result.knownD1Subtotal, {sqlResultItems: 455, rowsRead: 778, rowsWritten: 4126});
  assert.equal(result.finalOfficialCpuObservation.observedRequests, 44);
  assert.equal(result.finalOfficialCpuObservation.countsMatched, true);
  assert.equal(result.finalOfficialCpuObservation.maxCpuMs, 29.372);
  assert.equal(result.phaseClientWindowMs, 62380);
  assert.equal(result.individualInvocationAttributionProven, false);
  assert.equal(result.freeBudgetApproved, false);
  assert.equal(result.telemetry.httpStatus, 403);
  assert.equal(result.groups.find(group => group.mode === 'assemble' && group.padded).perAttemptBusiness.resultRowsJsonBytes, 5592);
});

test('executed source bytes match every captured source hash', () => {
  for (const [name, hash] of Object.entries(evidence().checks.sourceHashes)) {
    assert.equal(createHash('sha256').update(readFileSync(new URL('../' + name, import.meta.url))).digest('hex'), hash, name);
  }
});

for (const [name, modify] of [
  ['mixed source revisions', reports => reports.seed.sourceHashes = {}],
  ['different actual Worker version', reports => reports.checks.attempts[12].versionProof.versionHash = 'other-version'],
  ['missing readiness observation', reports => reports.readiness.attempts.pop()],
  ['reordered business requests', reports => reports.checks.attempts.reverse()],
  ['boundary rejection counted as an unexpected success', reports => reports.checks.attempts[36].httpStatus = 200],
  ['incomplete D1 metadata', reports => reports.checks.attempts[0].stages.admission.metadataComplete = false],
  ['CPU from another Worker', reports => reports['cpu-sample-3'].condition.scriptName = 'other-worker'],
  ['invented complete CPU count', reports => reports['cpu-sample-3'].observation.observedRequests = 45],
  ['failed cleanup', reports => reports.cleanup.resourcesRemoved = false],
  ['unverified business commits', reports => reports.audit.originalCommitMatches = 17],
  ['free budget approval despite observed overrun', reports => reports['cpu-sample-3'].freeBudgetApproved = true],
]) {
  test('rejects ' + name, () => {
    const reports = evidence(); modify(reports); assert.throws(() => summarizeRound3Cloud(reports));
  });
}
