import assert from 'node:assert/strict';
import {assemblyCloudPlan as plan} from './assembly-cloud-plan-05.mjs';
import {assessCpuObservation} from '../market-cpu-repeat.mjs';

const columns = ['clientAttempt', 'requestAlias', 'timestampMs', 'cpuTimeMs', 'wallTimeMs', 'outcome', 'markerKind', 'httpStatus', 'eventCount', 'sequence', 'mode', 'padded', 'round', 'stages'];
const metrics = ['metadataComplete', 'resultRowsJsonBytes', 'rowsRead', 'rowsWritten', 'sdkCalls', 'sqlStatements'];
const stageNames = ['admission', 'business', 'release'];

function decodeStages(packed) {
  if (packed === null) return null;
  assert.ok(Array.isArray(packed) && packed.length === stageNames.length);
  return Object.fromEntries(packed.flatMap((values, index) => {
    if (values === null) return [];
    assert.ok(Array.isArray(values) && values.length === metrics.length);
    assert.equal(values[0], true);
    assert.ok(values.slice(1).every(value => Number.isSafeInteger(value) && value >= 0));
    return [[stageNames[index], Object.fromEntries(metrics.map((key, field) => [key, values[field]]))]];
  }));
}

function statistics(values) {
  const sorted = [...values].sort((left, right) => left - right), middle = Math.floor(sorted.length / 2);
  return {min: sorted[0], median: sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2,
    max: sorted.at(-1), visiblyAbove10ms: sorted.filter(value => value > 10).length, at10msPrecisionBoundary: sorted.filter(value => value === 10).length};
}

export function summarizeAssembly05Visible(input, checks, readiness, cpu) {
  assert.equal(input.environment, 'cloud-authorized-ui-readonly');
  assert.equal(input.workerName, plan.workerName);
  assert.deepEqual(input.columns, columns);
  assert.deepEqual(input.metricFields, metrics);
  assert.equal(checks.prefix, plan.prefix);
  assert.equal(readiness.prefix, plan.prefix);
  assert.equal(checks.complete, true);
  assert.equal(readiness.complete, true);
  assert.equal(checks.attempts.length, 22);
  assert.equal(readiness.attempts.length, 4);
  assert.deepEqual(checks.sourceHashes, readiness.sourceHashes);
  assert.deepEqual(checks.sourceHashes, cpu.sourceHashes);
  const observation = assessCpuObservation(cpu.condition);
  assert.deepEqual(observation, cpu.observation);
  assert.equal(cpu.condition.scriptName, plan.workerName);
  assert.equal(cpu.condition.expectedClientRequests, 26);
  assert.equal(observation.countsMatched, true);
  assert.deepEqual(input.timeRange, {from: cpu.timeRange.start, to: cpu.timeRange.end});
  assert.equal(input.collection.displayedEvents, 75);
  assert.equal(input.collection.uniqueEvents, 75);
  assert.equal(input.collection.requestAliases, 26);
  assert.equal(input.collection.cpuRows, 26);
  assert.equal(input.collection.markerRows, 26);
  assert.equal(input.collection.fullPhaseSourcesRead, 19);
  assert.equal(input.collection.readinessSourceRows, 4);
  assert.equal(input.collection.newWorkerRequests, 0);
  assert.equal(input.collection.rawDataWithheld, true);
  assert.equal(input.collection.permissionExpanded, false);
  assert.equal(input.records.length, 26);
  const attempts = new Set(), aliases = new Set(), start = Date.parse(input.timeRange.from), end = Date.parse(input.timeRange.to);
  const calls = input.records.map(packed => {
    assert.ok(Array.isArray(packed) && packed.length === columns.length);
    const call = Object.fromEntries(columns.map((key, index) => [key, packed[index]]));
    assert.ok(Number.isInteger(call.clientAttempt) && call.clientAttempt >= 1 && call.clientAttempt <= 26);
    assert.ok(Number.isInteger(call.requestAlias) && call.requestAlias >= 1 && call.requestAlias <= 26);
    assert.ok(!attempts.has(call.clientAttempt) && !aliases.has(call.requestAlias));
    attempts.add(call.clientAttempt); aliases.add(call.requestAlias);
    for (const key of ['cpuTimeMs', 'wallTimeMs']) assert.ok(Number.isSafeInteger(call[key]) && call[key] >= 0);
    assert.ok(Number.isSafeInteger(call.timestampMs) && call.timestampMs >= start && call.timestampMs <= end);
    assert.equal(call.outcome, 'ok');
    call.stages = decodeStages(call.stages);
    const expected = call.clientAttempt <= 4 ? readiness.attempts[call.clientAttempt - 1] : checks.attempts[call.clientAttempt - 5];
    assert.equal(expected.passed, true);
    assert.equal(call.httpStatus, expected.httpStatus);
    if (call.clientAttempt <= 4) {
      assert.equal(call.markerKind, 'readiness');
      assert.equal(input.versionHash, expected.status.versionHash);
      assert.equal(expected.status.versionMatched, true);
      assert.equal(call.stages, null);
      for (const key of ['sequence', 'mode', 'padded', 'round']) assert.equal(call[key], null);
    } else {
      assert.equal(call.markerKind, 'phase');
      assert.equal(input.versionHash, expected.versionProof.versionHash);
      assert.equal(expected.versionProof.matched, true);
      assert.deepEqual(call.stages, expected.stages);
      if (expected.kind === 'probe') {
        for (const key of ['sequence', 'mode', 'padded', 'round']) assert.equal(call[key], expected[key]);
      }
    }
    assert.equal(call.eventCount, call.clientAttempt >= 23 && call.clientAttempt <= 25 ? 2 : 3);
    return {...call, kind: call.clientAttempt <= 4 ? 'readiness' : expected.kind, versionMatched: true, clientAndApplicationMetricsMatched: true};
  });
  assert.equal(calls.reduce((total, call) => total + call.eventCount, 0), input.collection.uniqueEvents);
  const groups = plan.modes.flatMap(mode => [false, true].map(padded => {
    const selected = calls.filter(call => call.kind === 'probe' && call.mode === mode && call.padded === padded);
    assert.equal(selected.length, 3);
    for (const call of selected) for (const stage of ['admission', 'business', 'release']) for (const key of ['sdkCalls', 'sqlStatements', 'resultRowsJsonBytes', 'rowsWritten', 'metadataComplete']) assert.equal(call.stages[stage][key], selected[0].stages[stage][key]);
    return {mode, padded, samples: selected.length, clientAttempts: selected.map(call => call.clientAttempt),
      cpuDisplayMs: statistics(selected.map(call => call.cpuTimeMs)), stages: selected[0].stages, businessReadRowRange: {min: Math.min(...selected.map(call => call.stages.business.rowsRead)), max: Math.max(...selected.map(call => call.stages.business.rowsRead))}};
  }));
  return {version: 'backend v0.3.6 assembly05 visible CPU correlation', prefix: plan.prefix,
    timeRange: input.timeRange, uniqueEvents: input.collection.uniqueEvents, linkedCalls: calls.length,
    completeInvocationEvidence: true, fullPhaseSourcesVerified: 19, groups, calls,
    officialCpuObservation: observation, maxVisibleCpuMs: Math.max(...calls.map(call => call.cpuTimeMs)),
    visiblyAbove10ms: calls.filter(call => call.cpuTimeMs > 10).map(call => call.clientAttempt),
    at10msPrecisionBoundary: calls.filter(call => call.cpuTimeMs === 10).map(call => call.clientAttempt),
    identifierHandling: input.identifierHandling, cpuUnits: input.cpuUnits,
    individualInvocationAttributionProven: true, exactGraphqlPeakAttributionProven: false,
    independentlyMeasuredStageFunctionCpu: false, cpuRootCauseEstablished: false,
    newWorkerRequests: 0, permissionExpanded: false, freeBudgetApproved: false,
    coldStartsProven: false, scheduledCompletionTested: false, productionChanged: false};
}
