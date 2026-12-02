import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {correlateIndependentBaselineTelemetry} from '../diagnostics/pair-baseline-high-cpu-telemetry.mjs';
import {highCpuColumns} from '../diagnostics/pair-high-cpu-telemetry.mjs';

const load = suffix => JSON.parse(readFileSync(new URL('../market-upload-pair-ab-01-' + suffix + '-v0.3.6.json', import.meta.url)));
const evidence = () => ({input: load('baseline-high-cpu-log-input'), previous: load('high-cpu-log-input'), checks: load('checks'), cpu: load('cpu')});
const correlate = data => correlateIndependentBaselineTelemetry(data.input, data.previous, data.checks, data.cpu);
const setField = (data, index, column, value) => {data.input.rows[index][highCpuColumns.indexOf(column)] = value;};
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

test('independent baseline selection merges six new pairs without double counting the two reused pairs', () => {
  const report = correlate(evidence());
  assert.equal(report.independentBaselineFilteredCount, 8);
  assert.equal(report.previousCandidateFilteredCount, 24);
  assert.deepEqual(report.overlappingFilteredSequences, [274, 499]);
  assert.equal(report.unionSelectedPairCount, 30);
  assert.equal(report.uniqueSelectedInvocationCount, 60);
  assert.equal(report.uniqueSelectedEventCount, 180);
  assert.equal(report.additionalInvocationCount, 12);
  assert.equal(report.additionalEventCount, 36);
  assert.deepEqual(Object.fromEntries(report.baselineHighCpuPhases.map(phase => [phase.serverPhase, phase.returnedHighCpuCalls])),
    {assemble: 5, instruments: 2, uploading: 1});
  assert.deepEqual(Object.fromEntries(report.candidateHighCpuPhases.map(phase => [phase.serverPhase, phase.returnedHighCpuCalls])),
    {assemble: 9, closes: 2, instruments: 9, uploading: 4});
});

test('reverse-direction pairs disprove universal selected regression, not establish overall optimization', () => {
  const report = correlate(evidence());
  assert.deepEqual(report.selectedCpuDirections, {higher: 23, equal: 1, lower: 6});
  const newSequences = [...new Set(report.additionalCalls.map(call => call.sequence))];
  assert.deepEqual(newSequences, [23, 145, 200, 500, 608, 783]);
  assert.ok(report.comparisons.filter(pair => newSequences.includes(pair.sequence)).every(pair =>
    pair.candidateCpuDisplayMs < pair.baselineCpuDisplayMs && !pair.candidateStrictlyAbove10DisplayMs));
  const peak = report.comparisons.find(pair => pair.sequence === 145);
  assert.equal(peak.serverPhase, 'uploading');
  assert.equal(peak.baselineCpuDisplayMs, 15);
  assert.equal(peak.candidateCpuDisplayMs, 1);
  assert.equal(peak.sdkCallDelta, 0);
  assert.equal(peak.sqlStatementDelta, 0);
  assert.equal(report.comparisons.filter(pair => pair.sdkCallDelta === -1).length, 13);
  assert.ok(report.comparisons.every(pair => pair.sqlStatementDelta === 0 && pair.rowsWrittenDelta === 0));
});

test('duplicate selections, missing halves, duplicated identities and incorrect reuse cannot inflate coverage', () => {
  for (const mutate of [
    data => data.input.rows.pop(),
    data => {data.input.rows[10] = [...data.input.rows[0]];},
    data => {data.input.rows[10][2] = data.input.rows[0][2];},
    data => {data.input.rows[0][2] = data.previous.rows[0][2];},
    data => {data.input.rows[0][1] = 274;},
    data => {data.input.filteredInvocations[0] = {...data.input.filteredInvocations[1]};},
    data => {data.input.reusedSequences = [274];}
  ]) {
    const data = evidence(); mutate(data);
    assert.throws(() => correlate(data));
  }
  const data = evidence(), expected = correlate(data);
  data.input.rows.reverse();
  assert.deepEqual(correlate(data), expected);
});

test('application and client identities, phases, counters, status and CPU precision remain independently validated', () => {
  for (const [column, value] of [['phaseAtEntry', 'uploading'], ['sdkCalls', 99], ['sqlStatements', 99],
    ['queries', 99], ['rowsRead', 99], ['rowsWritten', 99], ['complete', false], ['status', 400],
    ['databaseStatus', 400], ['outcome', 'exceededCpu'], ['cpuDisplayMs', 7.5],
    ['sdkLoggedAt', '2026-12-01T12:00:00.000Z']]) {
    const data = evidence(); setField(data, 0, column, value);
    assert.throws(() => correlate(data));
  }
});

test('observed filtered metadata must exactly match correlated calls, not a guessed nearby invocation', () => {
  for (const mutate of [
    data => {data.input.filteredInvocations[0].cpuDisplayMs = 10;},
    data => {data.input.filteredInvocations[0].requestIdHash = '1'.repeat(64);},
    data => {data.input.filteredInvocations[0].loggedAt = '2026-12-01T11:41:36.000Z';},
    data => {data.input.selector.uiReturnedRows = 7;},
    data => setField(data, 1, 'cpuDisplayMs', 10),
    data => setField(data, 0, 'cpuDisplayMs', 11)
  ]) {
    const data = evidence(); mutate(data);
    assert.throws(() => correlate(data));
  }
});

test('wrong worker mode, namespace, window or schema cannot reuse old selection evidence', () => {
  for (const mutate of [
    data => {data.input.selector.mode = 'assembly-pair';},
    data => {data.input.prefix = 'market-upload-state-ab-01';},
    data => {data.input.timeRange.end = '2026-12-01T11:56:00.000Z';},
    data => {data.input.schema = 2;},
    data => {data.input.columns[2] = 'requestId';},
    data => {data.input.rows[0][0] = 'projection';}
  ]) {
    const data = evidence(); mutate(data);
    assert.throws(() => correlate(data));
  }
});

test('both returned selections are covered without claiming full telemetry, root cause, safety or population win rates', () => {
  const data = evidence();
  data.input.cookie = 'DO-NOT-ARCHIVE';
  data.input.filteredInvocations[0].authorization = 'DO-NOT-ARCHIVE';
  const report = correlate(data);
  assert.equal(report.returnedBaselineHighCpuRowsCorrelated, true);
  assert.equal(report.bothReturnedFilteredSelectionsCorrelated, true);
  assert.ok(!JSON.stringify(report).includes('DO-NOT-ARCHIVE'));
  for (const field of ['completeInvocationEvidence', 'completeRetainedFilteredPopulationProven',
    'fullPopulationCpuDistributionEstimated', 'phaseCpuIndependentlyMeasured', 'exactGraphqlPeakAttributionProven',
    'aggregateCountMismatchResolved', 'cpuRootCauseProven', 'coldStartsProven', 'universalCpuRegressionProven',
    'freeBudgetApproved', 'productionChanged', 'rawSensitiveFieldsArchived']) assert.equal(report[field], false);
});

test('new archive reproduces browser collection hashes and preserves previous evidence and source hashes', () => {
  const data = evidence(), report = correlate(data), archived = load('baseline-high-cpu-log-correlation');
  assert.equal(digest(data.input.rows), data.input.rowsCanonicalSha256);
  assert.equal(digest(data.input.filteredInvocations), data.input.filteredInvocationsCanonicalSha256);
  const {checkedAt, sources, ...actual} = archived;
  assert.ok(Number.isFinite(Date.parse(checkedAt)));
  assert.deepEqual(actual, report);
  for (const prior of load('high-cpu-log-correlation').comparisons) {
    const merged = report.comparisons.find(pair => pair.sequence === prior.sequence);
    for (const [field, value] of Object.entries(prior)) assert.equal(merged[field], value);
  }
  for (const [suffix, hash] of Object.entries(sources)) {
    const bytes = readFileSync(new URL('../market-upload-pair-ab-01-' + suffix + '-v0.3.6.json', import.meta.url));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), hash);
  }
  const generator = readFileSync(new URL('../scripts/correlate-baseline-high-cpu-pair-logs.mjs', import.meta.url), 'utf8');
  assert.match(generator, /flag: 'wx'/);
});
