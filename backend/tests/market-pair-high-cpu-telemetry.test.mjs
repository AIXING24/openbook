import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {correlateHighCpuPairTelemetry, highCpuColumns} from '../diagnostics/pair-high-cpu-telemetry.mjs';

const load = suffix => JSON.parse(readFileSync(new URL('../market-upload-pair-ab-01-' + suffix + '-v0.3.6.json', import.meta.url)));
const evidence = () => ({input: load('high-cpu-log-input'), checks: load('checks'), cpu: load('cpu')});
const correlate = data => correlateHighCpuPairTelemetry(data.input, data.checks, data.cpu);
const setField = (data, index, column, value) => {data.input.rows[index][highCpuColumns.indexOf(column)] = value;};

test('all 24 returned candidate records and their same-input baselines match three log types and client evidence', () => {
  const report = correlate(evidence());
  assert.equal(report.selectedInvocationCount, 48);
  assert.equal(report.selectedEventCount, 144);
  assert.equal(report.returnedFilteredCandidatesCorrelated, true);
  assert.equal(report.matchingBaselineCallsCorrelated, true);
  assert.equal(report.comparisons.length, 24);
  assert.deepEqual(Object.fromEntries(report.phaseSummary.map(summary => [summary.serverPhase, summary.candidateFilteredCalls])),
    {assemble: 9, closes: 2, instruments: 9, uploading: 4});
  assert.ok(report.calls.every(call => call.clientAndApplicationMetricsMatch && call.status === 200 && call.outcome === 'ok'));
});

test('SDK savings and CPU direction remain separate, conditional sample facts', () => {
  const report = correlate(evidence());
  assert.equal(report.comparisons.filter(pair => pair.sdkCallDelta === -1).length, 9);
  assert.equal(report.comparisons.filter(pair => pair.sdkCallDelta === 0).length, 15);
  assert.ok(report.comparisons.every(pair => pair.sqlStatementDelta === 0 && pair.rowsWrittenDelta === 0));
  assert.deepEqual(report.comparisons.filter(pair => pair.rowsReadDelta !== 0).map(pair => [pair.sequence, pair.rowsReadDelta]),
    [[595, 1], [784, 1]]);
  assert.equal(report.comparisons.filter(pair => pair.candidateCpuDisplayMs > pair.baselineCpuDisplayMs).length, 23);
  assert.equal(report.comparisons.filter(pair => pair.candidateCpuDisplayMs === pair.baselineCpuDisplayMs).length, 1);
  assert.equal(report.calls.filter(call => call.mode === 'baseline' && call.strictlyAbove10DisplayMs).length, 2);
  assert.equal(report.comparisons.find(pair => pair.sequence === 499).baselineCpuDisplayMs, 11);
});

test('reordered chunks cannot change facts; duplicate identities or hashes across chunks are rejected', () => {
  const data = evidence(), expected = correlate(data);
  data.input.rows.reverse();
  assert.deepEqual(correlate(data), expected);
  for (const mutate of [
    input => {input.rows[40] = [...input.rows[0]];},
    input => {input.rows[40][2] = input.rows[0][2];}
  ]) {
    const altered = evidence(); mutate(altered.input);
    assert.throws(() => correlate(altered));
  }
});

test('missing counterparts, unsupported schema or columns and malformed rows are rejected', () => {
  for (const mutate of [
    input => input.rows.pop(),
    input => {input.schema = 2;},
    input => {input.columns[2] = 'requestId';},
    input => {input.rows[0].push('unexpected');},
    input => {input.rows[0][0] = 'unknown';},
    input => {input.selector.uiReturnedRows = 51;}
  ]) {
    const data = evidence(); mutate(data.input);
    assert.throws(() => correlate(data));
  }
});

test('observed window boundaries and segment counts must agree with candidate records', () => {
  for (const mutate of [
    data => {data.input.selector.segments[0].uiReturnedRows--;},
    data => {data.input.selector.segments[1].start = '2026-12-01T11:44:01.000Z';},
    data => {data.input.timeRange.end = '2026-12-01T11:56:00.000Z';},
    data => setField(data, 0, 'invocationLoggedAt', '2026-12-01T11:45:00.000Z'),
    data => setField(data, 0, 'sdkLoggedAt', '2026-12-01T12:00:00.000Z')
  ]) {
    const data = evidence(); mutate(data);
    assert.throws(() => correlate(data));
  }
});

test('CPU exactly 10 or fractional display, wrong outcome or status never enters strict filtered evidence', () => {
  for (const [column, value] of [['cpuDisplayMs', 10], ['cpuDisplayMs', 11.5], ['outcome', 'exceededCpu'],
    ['status', 400], ['databaseStatus', 400]]) {
    const data = evidence(); setField(data, 0, column, value);
    assert.throws(() => correlate(data));
  }
});

test('server phase, SDK, SQL and row counters are independently matched against immutable stages', () => {
  for (const [column, value] of [['phaseAtEntry', 'assemble'], ['sdkCalls', 99], ['sqlStatements', 99],
    ['queries', 99], ['rowsRead', 99], ['rowsWritten', 99], ['complete', false], ['action', 'step']]) {
    const data = evidence(); setField(data, 0, column, value);
    assert.throws(() => correlate(data));
  }
});

test('selected evidence cannot become full-population statistics, root cause or Free approval', () => {
  const data = evidence();
  data.input.authorization = 'DO-NOT-ARCHIVE';
  data.input.selector.cookie = 'DO-NOT-ARCHIVE';
  const report = correlate(data);
  assert.ok(!JSON.stringify(report).includes('DO-NOT-ARCHIVE'));
  for (const field of ['completeInvocationEvidence', 'completeRetainedFilteredPopulationProven',
    'fullBaselineHighCpuSelectionCovered', 'fullPopulationCpuDistributionEstimated', 'phaseCpuIndependentlyMeasured',
    'exactGraphqlPeakAttributionProven', 'aggregateCountMismatchResolved', 'cpuRootCauseProven', 'coldStartsProven',
    'universalCpuRegressionProven', 'freeBudgetApproved', 'productionChanged', 'rawSensitiveFieldsArchived']) {
    assert.equal(report[field], false);
  }
});

test('archive reproduces the collection hash, prior 212 pair and immutable evidence source hashes', () => {
  const data = evidence(), actual = correlate(data), archived = load('high-cpu-log-correlation');
  assert.equal(createHash('sha256').update(JSON.stringify(data.input.rows)).digest('hex'), data.input.rowsCanonicalSha256);
  assert.deepEqual(actual.calls.filter(call => call.sequence === 212), load('selected-log-correlation').calls);
  const {checkedAt, sources, ...rest} = archived;
  assert.ok(Number.isFinite(Date.parse(checkedAt)));
  assert.deepEqual(rest, actual);
  for (const [suffix, expectedHash] of Object.entries(sources)) {
    const bytes = readFileSync(new URL('../market-upload-pair-ab-01-' + suffix + '-v0.3.6.json', import.meta.url));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), expectedHash);
  }
  const generator = readFileSync(new URL('../scripts/correlate-high-cpu-pair-logs.mjs', import.meta.url), 'utf8');
  assert.match(generator, /flag: 'wx'/);
});
