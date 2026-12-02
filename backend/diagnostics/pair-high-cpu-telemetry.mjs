import assert from 'node:assert/strict';
import {pairAbPlan} from './pair-ab-plan.mjs';
import {correlateSelectedPairTelemetry} from './pair-selected-telemetry.mjs';

export const highCpuColumns = Object.freeze(['mode', 'sequence', 'requestIdHash', 'invocationLoggedAt',
  'databaseLoggedAt', 'sdkLoggedAt', 'status', 'outcome', 'cpuDisplayMs', 'action', 'databaseStatus',
  'complete', 'queries', 'rowsRead', 'rowsWritten', 'phaseAtEntry', 'sdkCalls', 'sqlStatements']);

export function correlateHighCpuPairTelemetry(input, checks, cpu) {
  assert.equal(input.schema, 1);
  assert.equal(input.prefix, pairAbPlan.prefix);
  assert.equal(input.collection, 'official-visible-selected-details');
  assert.deepEqual(input.columns, highCpuColumns);
  assert.equal(input.selector.mode, 'assembly-pair');
  assert.equal(input.selector.cpuDisplayStrictlyAboveMs, 10);
  assert.ok(Number.isSafeInteger(input.selector.uiReturnedRows) && input.selector.uiReturnedRows > 0 && input.selector.uiReturnedRows <= 50);
  assert.equal(input.rows.length, input.selector.uiReturnedRows * 2);
  assert.equal(input.selector.segments.length, 3);
  let segmentEnd = input.timeRange.start, segmentRows = 0;
  for (const segment of input.selector.segments) {
    assert.equal(segment.start, segmentEnd);
    assert.ok(Date.parse(segment.end) > Date.parse(segment.start));
    assert.ok(Number.isSafeInteger(segment.uiReturnedRows) && segment.uiReturnedRows >= 0);
    segmentEnd = segment.end;
    segmentRows += segment.uiReturnedRows;
  }
  assert.equal(segmentEnd, input.timeRange.end);
  assert.equal(segmentRows, input.selector.uiReturnedRows);
  const callEvents = [], identities = new Set(), hashes = new Set();
  for (const row of input.rows) {
    assert.ok(Array.isArray(row));
    assert.equal(row.length, highCpuColumns.length);
    const record = Object.fromEntries(highCpuColumns.map((column, index) => [column, row[index]]));
    const target = pairAbPlan.targets.find(item => item.mode === record.mode);
    assert.ok(target);
    const identity = record.mode + ':' + record.sequence;
    assert.ok(!identities.has(identity)); identities.add(identity);
    assert.ok(!hashes.has(record.requestIdHash)); hashes.add(record.requestIdHash);
    const common = {mode: record.mode, scriptName: target.name, sequence: record.sequence, requestIdHash: record.requestIdHash};
    callEvents.push([
      {...common, type: 'invocation', loggedAt: record.invocationLoggedAt, status: record.status,
        outcome: record.outcome, cpuDisplayMs: record.cpuDisplayMs},
      {...common, type: 'database', loggedAt: record.databaseLoggedAt, event: 'gaintrace-upload-step',
        action: record.action, status: record.databaseStatus, complete: record.complete, queries: record.queries,
        rowsRead: record.rowsRead, rowsWritten: record.rowsWritten},
      {...common, type: 'sdk', loggedAt: record.sdkLoggedAt, event: 'gaintrace-pair-io',
        phaseAtEntry: record.phaseAtEntry, sdkCalls: record.sdkCalls, sqlStatements: record.sqlStatements}
    ]);
  }
  const calls = [];
  for (let offset = 0; offset < callEvents.length; offset += 20) {
    const chunk = correlateSelectedPairTelemetry({prefix: input.prefix, collection: input.collection,
      timeRange: input.timeRange, events: callEvents.slice(offset, offset + 20).flat()}, checks, cpu);
    calls.push(...chunk.calls);
  }
  calls.sort((first, second) => first.sequence - second.sequence || first.mode.localeCompare(second.mode));
  const candidates = calls.filter(call => call.mode === input.selector.mode);
  assert.equal(candidates.length, input.selector.uiReturnedRows);
  assert.ok(candidates.every(call => call.strictlyAbove10DisplayMs));
  const observedSegments = input.selector.segments.map(segment => candidates.filter(call =>
    Date.parse(call.loggedAt) >= Date.parse(segment.start) && Date.parse(call.loggedAt) < Date.parse(segment.end)).length);
  assert.deepEqual(observedSegments, input.selector.segments.map(segment => segment.uiReturnedRows));
  const phaseSummary = new Map(), comparisons = [];
  for (const candidate of candidates) {
    const baseline = calls.find(call => call.mode === 'baseline' && call.sequence === candidate.sequence);
    assert.ok(baseline);
    for (const field of ['action', 'serverPhase', 'runIndex', 'runKind', 'instrumentCount', 'requestBytes', 'responseBytes']) {
      assert.equal(candidate[field], baseline[field]);
    }
    const phase = candidate.serverPhase ?? 'none';
    if (!phaseSummary.has(phase)) phaseSummary.set(phase, {serverPhase: candidate.serverPhase, candidateFilteredCalls: 0,
      matchingBaselineAbove10DisplayMs: 0, candidateMaxDisplayMs: 0, baselineMaxDisplayMs: 0,
      fewerSdkCalls: 0, unchangedSdkCalls: 0, higherCpuDisplayMs: 0, equalCpuDisplayMs: 0, lowerCpuDisplayMs: 0});
    const summary = phaseSummary.get(phase);
    summary.candidateFilteredCalls++;
    summary.matchingBaselineAbove10DisplayMs += Number(baseline.strictlyAbove10DisplayMs);
    summary.candidateMaxDisplayMs = Math.max(summary.candidateMaxDisplayMs, candidate.cpuDisplayMs);
    summary.baselineMaxDisplayMs = Math.max(summary.baselineMaxDisplayMs, baseline.cpuDisplayMs);
    summary.fewerSdkCalls += Number(candidate.sdkCalls < baseline.sdkCalls);
    summary.unchangedSdkCalls += Number(candidate.sdkCalls === baseline.sdkCalls);
    summary.higherCpuDisplayMs += Number(candidate.cpuDisplayMs > baseline.cpuDisplayMs);
    summary.equalCpuDisplayMs += Number(candidate.cpuDisplayMs === baseline.cpuDisplayMs);
    summary.lowerCpuDisplayMs += Number(candidate.cpuDisplayMs < baseline.cpuDisplayMs);
    comparisons.push({sequence: candidate.sequence, serverPhase: candidate.serverPhase,
      baselineCpuDisplayMs: baseline.cpuDisplayMs, candidateCpuDisplayMs: candidate.cpuDisplayMs,
      sdkCallDelta: candidate.sdkCalls - baseline.sdkCalls, sqlStatementDelta: candidate.sqlStatements - baseline.sqlStatements,
      rowsReadDelta: candidate.rowsRead - baseline.rowsRead, rowsWrittenDelta: candidate.rowsWritten - baseline.rowsWritten});
  }
  return {version: 'backend v0.3.6 filtered high CPU pair evidence', prefix: input.prefix, timeRange: input.timeRange,
    collection: input.collection, selector: {mode: input.selector.mode, cpuDisplayStrictlyAboveMs: 10,
      uiReturnedRows: input.selector.uiReturnedRows, segments: input.selector.segments.map(segment =>
        ({start: segment.start, end: segment.end, uiReturnedRows: segment.uiReturnedRows}))},
    selectedEventCount: callEvents.length * 3, selectedInvocationCount: calls.length,
    returnedFilteredCandidatesCorrelated: true, matchingBaselineCallsCorrelated: true,
    calls, comparisons, phaseSummary: [...phaseSummary.values()].sort((first, second) =>
      String(first.serverPhase).localeCompare(String(second.serverPhase))),
    completeInvocationEvidence: false, completeRetainedFilteredPopulationProven: false,
    fullBaselineHighCpuSelectionCovered: false, fullPopulationCpuDistributionEstimated: false,
    phaseCpuIndependentlyMeasured: false, exactGraphqlPeakAttributionProven: false,
    aggregateCountMismatchResolved: false, cpuRootCauseProven: false, coldStartsProven: false,
    universalCpuRegressionProven: false, freeBudgetApproved: false, productionChanged: false, rawSensitiveFieldsArchived: false,
    precision: 'Official visible integer CPU values; unknown rounding; 10ms values excluded, not proven safe',
    limitations: ['Selection is conditional on candidate visible CPU >10ms, not a random or full-population sample',
      'Returned filtered rows are correlated; this does not prove complete retained telemetry or resolve adaptive counts',
      'Baselines are matched to selected candidate sequences, not a complete baseline high-CPU search',
      'Server entry phase is not independent function CPU; SDK count and business bytes do not measure D1 decoding or returned bytes']};
}
