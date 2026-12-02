import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {correlateSelectedPairTelemetry} from '../diagnostics/pair-selected-telemetry.mjs';

const load = suffix => JSON.parse(readFileSync(new URL('../market-upload-pair-ab-01-' + suffix + '-v0.3.6.json', import.meta.url)));
const evidence = () => ({input: load('selected-log-input'), checks: load('checks'), cpu: load('cpu')});
const correlate = data => correlateSelectedPairTelemetry(data.input, data.checks, data.cpu);

test('explicit selected invocations match both application events and immutable client metrics', () => {
  const report = correlate(evidence());
  assert.equal(report.selectedInvocationsVerified, true);
  assert.equal(report.selectedEventCount, 6);
  assert.equal(report.selectedInvocationCount, 2);
  const candidate = report.calls.find(call => call.mode === 'assembly-pair');
  const baseline = report.calls.find(call => call.mode === 'baseline');
  assert.equal(candidate.sequence, 212);
  assert.equal(candidate.serverPhase, 'assemble');
  assert.equal(candidate.runIndex, 1);
  assert.equal(candidate.runKind, 'normal');
  assert.equal(candidate.instrumentCount, 50);
  assert.equal(candidate.cpuDisplayMs, 29);
  assert.equal(baseline.cpuDisplayMs, 3);
  assert.equal(candidate.sdkCalls, 6);
  assert.equal(baseline.sdkCalls, 7);
  assert.equal(candidate.sqlStatements, 8);
  assert.equal(candidate.rowsRead, 112);
  assert.equal(candidate.rowsWritten, 4);
  assert.equal(candidate.requestBytes, 87);
  assert.equal(candidate.responseBytes, 75);
});

test('missing, duplicate, mismatched identifiers, statuses and phases cannot silently establish correlation', () => {
  for (const mutate of [
    data => data.input.events.pop(),
    data => data.input.events.push({...data.input.events[0]}),
    data => {data.input.events[1].requestIdHash = '1'.repeat(64);},
    data => {data.input.events[1].sequence++;},
    data => {data.input.events[0].status = 400;},
    data => {data.input.events[2].rowsRead++;},
    data => {data.input.events[1].sdkCalls++;},
    data => {data.input.events[1].phaseAtEntry = 'instruments';},
    data => {data.input.events[2].complete = false;}
  ]) {
    const data = evidence(); mutate(data);
    assert.throws(() => correlate(data));
  }
});

test('wrong namespace, worker, window, sequence or CPU precision is rejected', () => {
  for (const mutate of [
    data => {data.input.prefix = 'market-upload-state-ab-01';},
    data => {data.input.events[0].scriptName = 'gaintrace-state-projection-01';},
    data => {data.input.timeRange.end = '2026-12-01T11:56:00.000Z';},
    data => {data.input.events[0].loggedAt = '2026-12-01T05:43:51.737Z';},
    data => {data.input.events[0].sequence = 1017;},
    data => {data.input.events[0].cpuDisplayMs = 29.919;}
  ]) {
    const data = evidence(); mutate(data);
    assert.throws(() => correlate(data));
  }
});

test('an exactly 10ms display value is not classified as strictly above or approved as safe', () => {
  const data = evidence(); data.input.events[0].cpuDisplayMs = 10;
  const report = correlate(data);
  assert.equal(report.calls.find(call => call.mode === 'assembly-pair').strictlyAbove10DisplayMs, false);
  assert.equal(report.freeBudgetApproved, false);
});

test('same-second two-request aggregate remains only supporting evidence, not exact peak attribution', () => {
  const report = correlate(evidence());
  const candidate = report.calls.find(call => call.mode === 'assembly-pair');
  assert.deepEqual(candidate.aggregatePeakBuckets, [{datetime: '2026-12-01T11:43:51Z', maxCpuMs: 29.919, requests: 2, sharesDisplayedSecond: true}]);
  assert.equal(candidate.aggregateObservation.observedRequests, 1017);
  assert.equal(report.calls.find(call => call.mode === 'baseline').aggregateObservation.observedRequests, 1014);
  for (const field of ['completeInvocationEvidence', 'phaseCpuIndependentlyMeasured', 'exactGraphqlPeakAttributionProven',
    'aggregateCountMismatchResolved', 'coldStartsProven', 'cpuRootCauseProven', 'universalCpuRegressionProven', 'freeBudgetApproved', 'productionChanged']) assert.equal(report[field], false);
});

test('only allowlisted output survives unknown sensitive fields in selected input', () => {
  const data = evidence();
  data.input.authorization = 'SENSITIVE-SENTINEL';
  data.input.events[0].headers = {authorization: 'SENSITIVE-SENTINEL'};
  data.input.events[1].email = 'SENSITIVE-SENTINEL';
  assert.equal(JSON.stringify(correlate(data)).includes('SENSITIVE-SENTINEL'), false);
});

test('archived selected report recomputes and preserves all three source hashes', () => {
  const {checkedAt, sources, ...archived} = load('selected-log-correlation');
  assert.ok(Number.isFinite(Date.parse(checkedAt)));
  assert.deepEqual(archived, correlate(evidence()));
  assert.deepEqual(Object.keys(sources).sort(), ['checks', 'cpu', 'selected-log-input']);
  for (const [suffix, hash] of Object.entries(sources)) {
    const bytes = readFileSync(new URL('../market-upload-pair-ab-01-' + suffix + '-v0.3.6.json', import.meta.url));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), hash);
  }
});
