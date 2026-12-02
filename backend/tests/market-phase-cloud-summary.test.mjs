import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {phaseCloudHash} from '../diagnostics/phase-probe-cloud-control.mjs';
import {summarizePhaseCloudEvidence} from '../diagnostics/phase-probe-cloud-summary.mjs';

function evidence() {
  const report = suffix => JSON.parse(readFileSync(new URL('../market-phase-controls-01-' + suffix + '-v0.3.6.json', import.meta.url)));
  return Object.fromEntries(['preflight', 'deployment', 'seed', 'checks', 'audit', 'cleanup', 'cpu', 'visible'].map(name => [name, report(name === 'cpu' ? 'cpu-sample-3' : name === 'visible' ? 'visible-evidence' : name)]));
}

test('partial run records two charged attempts, one passed control and cleanup without approving cloud CPU', () => {
  const report = summarizePhaseCloudEvidence(evidence());
  assert.equal(report.attemptsCharged, 2); assert.equal(report.passedRequests, 1); assert.equal(report.firstFailedAttempt, 2);
  assert.equal(report.clientFlowComplete, false); assert.equal(report.unusedBudgetNotReusable, 38);
  assert.deepEqual(report.observedModes, ['control']); assert.equal(report.businessPhaseCommitsVerified, 0);
  assert.deepEqual(report.knownD1MetadataSubtotal, {queries: 126, rowsRead: 122, rowsWritten: 3888});
  assert.equal(report.officialCpuObservation.maxCpuMs, 3.107); assert.equal(report.officialCpuObservation.observedRequests, 1);
  assert.equal(report.successfulVisibleCpuDisplayMs, 3); assert.equal(report.visibleReturnedRowsNotInvocationCount, 2);
  assert.equal(report.rootCauseEstablished, false); assert.equal(report.freeBudgetApproved, false);
  assert.equal(report.exactMicrosecondInvocationAttributionProven, false); assert.equal(report.secondAttemptReachedWorkerProven, false);
});

test('wrong identities, event phases or metadata cannot associate a different invocation with the first client request', () => {
  for (const mutate of [value => {value.visible.application.requestIdHash = 'a'.repeat(64);}, value => {value.visible.application.sequence = 2;}, value => {value.visible.application.mode = 'upload';}, value => {value.visible.application.stages.admission.rowsRead++;}, value => {value.visible.invocation.status = 500;}]) {
    const input = evidence(); mutate(input); assert.throws(() => summarizePhaseCloudEvidence(input));
  }
});

test('continued requests, wrong cloud targets or incomplete cleanup are not acceptable scoped evidence', () => {
  for (const mutate of [value => {value.checks.attempts.push({...value.checks.attempts[1], attempt: 3});}, value => {value.deployment.workerName = 'gaintrace-batch-validation';}, value => {value.cleanup.resourcesRemoved = false;}, value => {value.cleanup.originalSettingsUnchanged = false;}, value => {value.cleanup.databaseId = 'wrong';}]) {
    const input = evidence(); mutate(input); assert.throws(() => summarizePhaseCloudEvidence(input));
  }
});

test('CPU precision, delayed observations and differing domains stay inconclusive rather than proving one failed request was lost', () => {
  const input = evidence(); input.visible.integerCpuRoundingKnown = true;
  assert.throws(() => summarizePhaseCloudEvidence(input));
  const report = summarizePhaseCloudEvidence(evidence());
  assert.equal(report.officialCpuObservation.countsMatched, false);
  assert.equal(report.failedAttemptCostsUnknown, true); assert.equal(report.fullTelemetryCoverageProven, false);
  assert.equal(report.knownSubtotalIsNotCompleteBillOrAccountUsage, true);
});

test('executed deployment sources remain immutable and report privacy excludes raw credentials and request identities', () => {
  const input = evidence();
  for (const [name, digest] of Object.entries(input.deployment.sourceHashes)) assert.equal(phaseCloudHash(readFileSync(new URL('../' + name, import.meta.url))), digest, name);
  assert.doesNotMatch(JSON.stringify(summarizePhaseCloudEvidence(input)), /requestId|rayHash|Bearer |@qq\.com|fixture-alice|active_token/);
});

test('archived summary keeps immutable input hashes and matches the browser canonical transcription', () => {
  const report = JSON.parse(readFileSync(new URL('../market-phase-controls-01-summary-v0.3.6.json', import.meta.url)));
  for (const [suffix, digest] of Object.entries(report.inputHashes)) assert.equal(phaseCloudHash(readFileSync(new URL('../market-phase-controls-01-' + suffix + '-v0.3.6.json', import.meta.url))), digest);
  for (const [name, digest] of Object.entries(report.summarySourceHashes)) assert.equal(phaseCloudHash(readFileSync(new URL('../' + name, import.meta.url))), digest);
  assert.equal(phaseCloudHash(JSON.stringify(evidence().visible)), 'a958577f13108e180873806cb5300c8ac6fb80229816f732b1e72a1242b57816');
  const {inputHashes, summarySourceHashes, ...facts} = report;
  assert.deepEqual(facts, summarizePhaseCloudEvidence(evidence()));
});
