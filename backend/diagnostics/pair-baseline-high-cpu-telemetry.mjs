import assert from 'node:assert/strict';
import {pairAbPlan} from './pair-ab-plan.mjs';
import {correlateSelectedPairTelemetry} from './pair-selected-telemetry.mjs';
import {correlateHighCpuPairTelemetry, highCpuColumns} from './pair-high-cpu-telemetry.mjs';

export function correlateIndependentBaselineTelemetry(input, previousInput, checks, cpu) {
  assert.equal(input.schema, 1);
  assert.equal(input.prefix, pairAbPlan.prefix);
  assert.equal(input.collection, 'official-visible-selected-details');
  assert.deepEqual(input.timeRange, previousInput.timeRange);
  assert.deepEqual(input.columns, highCpuColumns);
  assert.equal(input.selector.mode, 'baseline');
  assert.equal(input.selector.cpuDisplayStrictlyAboveMs, 10);
  assert.ok(Number.isSafeInteger(input.selector.uiReturnedRows) && input.selector.uiReturnedRows > 0 && input.selector.uiReturnedRows <= 50);
  assert.equal(input.filteredInvocations.length, input.selector.uiReturnedRows);
  const previous = correlateHighCpuPairTelemetry(previousInput, checks, cpu);
  const existingSequences = new Set(previous.calls.map(call => call.sequence));
  const selectedSequences = new Set();
  for (const record of input.filteredInvocations) {
    assert.ok(Number.isSafeInteger(record.sequence) && !selectedSequences.has(record.sequence));
    selectedSequences.add(record.sequence);
  }
  const reusedSequences = [...selectedSequences].filter(sequence => existingSequences.has(sequence)).sort((first, second) => first - second);
  assert.deepEqual(input.reusedSequences, reusedSequences);
  const additionalSequences = [...selectedSequences].filter(sequence => !existingSequences.has(sequence));
  assert.equal(input.rows.length, additionalSequences.length * 2);
  const events = [];
  for (const row of input.rows) {
    assert.ok(Array.isArray(row));
    assert.equal(row.length, highCpuColumns.length);
    const record = Object.fromEntries(highCpuColumns.map((column, index) => [column, row[index]]));
    assert.ok(additionalSequences.includes(record.sequence));
    const target = pairAbPlan.targets.find(item => item.mode === record.mode);
    assert.ok(target);
    const common = {mode: record.mode, scriptName: target.name, sequence: record.sequence, requestIdHash: record.requestIdHash};
    events.push([
      {...common, type: 'invocation', loggedAt: record.invocationLoggedAt, status: record.status,
        outcome: record.outcome, cpuDisplayMs: record.cpuDisplayMs},
      {...common, type: 'database', loggedAt: record.databaseLoggedAt, event: 'gaintrace-upload-step',
        action: record.action, status: record.databaseStatus, complete: record.complete, queries: record.queries,
        rowsRead: record.rowsRead, rowsWritten: record.rowsWritten},
      {...common, type: 'sdk', loggedAt: record.sdkLoggedAt, event: 'gaintrace-pair-io', phaseAtEntry: record.phaseAtEntry,
        sdkCalls: record.sdkCalls, sqlStatements: record.sqlStatements}
    ]);
  }
  const additionalCalls = [];
  for (let offset = 0; offset < events.length; offset += 20) {
    additionalCalls.push(...correlateSelectedPairTelemetry({prefix: input.prefix, timeRange: input.timeRange,
      collection: input.collection, events: events.slice(offset, offset + 20).flat()}, checks, cpu).calls);
  }
  additionalCalls.sort((first, second) => first.sequence - second.sequence || first.mode.localeCompare(second.mode));
  const allCalls = [...previous.calls, ...additionalCalls];
  assert.equal(new Set(allCalls.map(call => call.mode + ':' + call.sequence)).size, allCalls.length);
  assert.equal(new Set(allCalls.map(call => call.requestIdHash)).size, allCalls.length);
  const baselineCalls = allCalls.filter(call => call.mode === 'baseline' && call.strictlyAbove10DisplayMs);
  assert.deepEqual(baselineCalls.map(call => call.sequence).sort((first, second) => first - second),
    [...selectedSequences].sort((first, second) => first - second));
  for (const record of input.filteredInvocations) {
    const call = baselineCalls.find(item => item.sequence === record.sequence);
    assert.ok(call);
    for (const field of ['sequence', 'requestIdHash', 'loggedAt', 'cpuDisplayMs']) assert.equal(record[field], call[field]);
  }
  const candidateHighCalls = allCalls.filter(call => call.mode === 'assembly-pair' && call.strictlyAbove10DisplayMs);
  assert.equal(candidateHighCalls.length, previous.selector.uiReturnedRows);
  const unionSequences = [...new Set(allCalls.map(call => call.sequence))].sort((first, second) => first - second);
  assert.equal(allCalls.length, unionSequences.length * 2);
  const comparisons = [];
  for (const sequence of unionSequences) {
    const baseline = allCalls.find(call => call.mode === 'baseline' && call.sequence === sequence);
    const candidate = allCalls.find(call => call.mode === 'assembly-pair' && call.sequence === sequence);
    assert.ok(baseline && candidate);
    for (const field of ['action', 'serverPhase', 'runIndex', 'runKind', 'instrumentCount', 'requestBytes', 'responseBytes']) {
      assert.equal(baseline[field], candidate[field]);
    }
    assert.ok(baseline.strictlyAbove10DisplayMs || candidate.strictlyAbove10DisplayMs);
    comparisons.push({sequence, serverPhase: baseline.serverPhase, action: baseline.action,
      baselineCpuDisplayMs: baseline.cpuDisplayMs, candidateCpuDisplayMs: candidate.cpuDisplayMs,
      baselineStrictlyAbove10DisplayMs: baseline.strictlyAbove10DisplayMs,
      candidateStrictlyAbove10DisplayMs: candidate.strictlyAbove10DisplayMs,
      sdkCallDelta: candidate.sdkCalls - baseline.sdkCalls, sqlStatementDelta: candidate.sqlStatements - baseline.sqlStatements,
      rowsReadDelta: candidate.rowsRead - baseline.rowsRead, rowsWrittenDelta: candidate.rowsWritten - baseline.rowsWritten});
  }
  const summarizePhases = calls => {
    const phases = new Map();
    for (const call of calls) {
      const key = call.serverPhase ?? 'none';
      if (!phases.has(key)) phases.set(key, {serverPhase: call.serverPhase, returnedHighCpuCalls: 0, maxCpuDisplayMs: 0});
      const phase = phases.get(key);
      phase.returnedHighCpuCalls++;
      phase.maxCpuDisplayMs = Math.max(phase.maxCpuDisplayMs, call.cpuDisplayMs);
    }
    return [...phases.values()].sort((first, second) => String(first.serverPhase).localeCompare(String(second.serverPhase)));
  };
  return {version: 'backend v0.3.6 independent baseline high CPU and selected union evidence', prefix: input.prefix,
    timeRange: input.timeRange, collection: input.collection,
    selector: {mode: 'baseline', cpuDisplayStrictlyAboveMs: 10, uiReturnedRows: input.selector.uiReturnedRows},
    returnedBaselineInvocations: input.filteredInvocations.map(record => ({sequence: record.sequence,
      requestIdHash: record.requestIdHash, loggedAt: record.loggedAt, cpuDisplayMs: record.cpuDisplayMs})),
    previousCandidateFilteredCount: previous.selector.uiReturnedRows, independentBaselineFilteredCount: baselineCalls.length,
    overlappingFilteredSequences: reusedSequences, unionSelectedPairCount: unionSequences.length,
    uniqueSelectedInvocationCount: allCalls.length, uniqueSelectedEventCount: allCalls.length * 3,
    additionalInvocationCount: additionalCalls.length, additionalEventCount: events.length * 3,
    additionalCalls, comparisons, baselineHighCpuPhases: summarizePhases(baselineCalls), candidateHighCpuPhases: summarizePhases(candidateHighCalls),
    selectedCpuDirections: {higher: comparisons.filter(pair => pair.candidateCpuDisplayMs > pair.baselineCpuDisplayMs).length,
      equal: comparisons.filter(pair => pair.candidateCpuDisplayMs === pair.baselineCpuDisplayMs).length,
      lower: comparisons.filter(pair => pair.candidateCpuDisplayMs < pair.baselineCpuDisplayMs).length},
    returnedBaselineHighCpuRowsCorrelated: true, bothReturnedFilteredSelectionsCorrelated: true,
    completeInvocationEvidence: false, completeRetainedFilteredPopulationProven: false, fullPopulationCpuDistributionEstimated: false,
    phaseCpuIndependentlyMeasured: false, exactGraphqlPeakAttributionProven: false, aggregateCountMismatchResolved: false,
    cpuRootCauseProven: false, coldStartsProven: false, universalCpuRegressionProven: false,
    freeBudgetApproved: false, productionChanged: false, rawSensitiveFieldsArchived: false,
    precision: 'Official visible integer CPU; unknown rounding; exactly 10ms does not prove CPU safety',
    limitations: ['Both independently returned >10ms selections are correlated, not all 1016 invocations per worker',
      'The selected union is conditional on either mode having high displayed CPU; directions are not full-population win rates',
      'UI counts cannot establish retained completeness or resolve adaptive GraphQL counts',
      'Server entry phases and business bytes are not separate function CPU or cloud D1 return-byte measurements']};
}
