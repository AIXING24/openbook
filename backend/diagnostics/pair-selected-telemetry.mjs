import assert from 'node:assert/strict';
import {pairAbPlan} from './pair-ab-plan.mjs';

const eventTypes = ['invocation', 'database', 'sdk'];
const phases = ['uploading', 'assemble', 'closes', 'instruments', 'finalize', 'finished'];
const nonnegative = value => Number.isSafeInteger(value) && value >= 0;

export function correlateSelectedPairTelemetry(input, checks, cpu) {
  assert.equal(input.prefix, pairAbPlan.prefix);
  assert.equal(checks.prefix, pairAbPlan.prefix);
  assert.equal(checks.complete, true);
  assert.equal(checks.pairs.length, pairAbPlan.expectedRequestsPerWorker);
  assert.deepEqual(input.timeRange, cpu.timeRange);
  assert.equal(input.collection, 'official-visible-selected-details');
  assert.ok(Array.isArray(input.events) && input.events.length > 0 && input.events.length <= 60);
  const start = Date.parse(input.timeRange.start), end = Date.parse(input.timeRange.end);
  assert.ok(Number.isFinite(start) && Number.isFinite(end) && end > start && end - start <= 3600000);
  const selected = new Map();
  for (const event of input.events) {
    const target = pairAbPlan.targets.find(item => item.mode === event.mode);
    assert.ok(target && target.name === event.scriptName);
    assert.ok(eventTypes.includes(event.type));
    assert.ok(Number.isSafeInteger(event.sequence) && event.sequence >= 1 && event.sequence <= checks.pairs.length);
    assert.match(event.requestIdHash, /^[a-f0-9]{64}$/);
    const loggedAt = Date.parse(event.loggedAt);
    assert.ok(Number.isFinite(loggedAt) && loggedAt >= start && loggedAt < end);
    const key = event.mode + ':' + event.sequence;
    if (!selected.has(key)) selected.set(key, []);
    selected.get(key).push(event);
  }
  const calls = [];
  for (const events of selected.values()) {
    assert.equal(events.length, 3);
    assert.equal(new Set(events.map(event => event.type)).size, 3);
    assert.equal(new Set(events.map(event => event.requestIdHash)).size, 1);
    const invocation = events.find(event => event.type === 'invocation');
    const database = events.find(event => event.type === 'database');
    const sdk = events.find(event => event.type === 'sdk');
    assert.ok(nonnegative(invocation.cpuDisplayMs));
    assert.equal(invocation.outcome, 'ok');
    assert.equal(database.event, 'gaintrace-upload-step');
    assert.equal(sdk.event, 'gaintrace-pair-io');
    assert.ok(sdk.phaseAtEntry === null || phases.includes(sdk.phaseAtEntry));
    for (const field of ['sdkCalls', 'sqlStatements']) assert.ok(nonnegative(sdk[field]));
    assert.equal(database.complete, true);
    for (const field of ['queries', 'rowsRead', 'rowsWritten']) assert.ok(nonnegative(database[field]));
    const pair = checks.pairs.find(item => item.sequence === invocation.sequence);
    assert.equal(pair.protocolMatches, true);
    const stage = pair.stages.find(item => item.mode === invocation.mode);
    assert.ok(stage?.passed);
    assert.equal(invocation.status, stage.httpStatus);
    assert.equal(database.status, stage.httpStatus);
    assert.equal(database.action, stage.action);
    for (const field of ['queries', 'rowsRead', 'rowsWritten']) assert.equal(database[field], stage.database[field]);
    for (const field of ['sdkCalls', 'sqlStatements', 'phaseAtEntry']) assert.equal(sdk[field], stage.sdk[field]);
    assert.equal(sdk.sqlStatements, database.queries);
    let offset = 0, run = null;
    for (const candidate of checks.runs) {
      if (invocation.sequence > offset && invocation.sequence <= offset + candidate.fullPathCallsPerWorker) run = candidate;
      offset += candidate.fullPathCallsPerWorker;
    }
    assert.ok(run);
    const condition = cpu.conditions.find(item => item.mode === invocation.mode);
    assert.equal(condition.scriptName, invocation.scriptName);
    const peakBuckets = condition.buckets.filter(bucket => bucket.max.cpuTime / 1000 === condition.observation.maxCpuMs);
    calls.push({mode: invocation.mode, scriptName: invocation.scriptName, sequence: invocation.sequence,
      requestIdHash: invocation.requestIdHash, loggedAt: invocation.loggedAt, status: invocation.status,
      outcome: invocation.outcome, cpuDisplayMs: invocation.cpuDisplayMs, strictlyAbove10DisplayMs: invocation.cpuDisplayMs > 10,
      action: database.action, serverPhase: sdk.phaseAtEntry, runIndex: run.index, runKind: run.kind, instrumentCount: run.count,
      sdkCalls: sdk.sdkCalls, sqlStatements: sdk.sqlStatements, rowsRead: database.rowsRead, rowsWritten: database.rowsWritten,
      requestBytes: stage.requestBytes, responseBytes: stage.responseBytes, clientWallMs: stage.clientWallMs,
      clientAndApplicationMetricsMatch: true,
      aggregateObservation: {maxCpuMs: condition.observation.maxCpuMs, observedRequests: condition.observation.observedRequests,
        expectedClientRequests: checks.pairs.length, countsMatched: condition.observation.countsMatched},
      aggregatePeakBuckets: peakBuckets.map(bucket => ({datetime: bucket.dimensions.datetime, maxCpuMs: bucket.max.cpuTime / 1000,
        requests: bucket.sum.requests, sharesDisplayedSecond: Math.floor(Date.parse(invocation.loggedAt) / 1000) === Date.parse(bucket.dimensions.datetime) / 1000}))});
  }
  assert.equal(new Set(calls.map(call => call.requestIdHash)).size, calls.length);
  calls.sort((first, second) => first.sequence - second.sequence || first.mode.localeCompare(second.mode));
  return {version: 'backend v0.3.6 selected pair invocation evidence', prefix: pairAbPlan.prefix,
    timeRange: input.timeRange, collection: input.collection, selectedEventCount: input.events.length,
    selectedInvocationCount: calls.length, selectedInvocationsVerified: true, calls,
    completeInvocationEvidence: false, phaseCpuIndependentlyMeasured: false, exactGraphqlPeakAttributionProven: false,
    aggregateCountMismatchResolved: false, rawSensitiveFieldsArchived: false, coldStartsProven: false,
    cpuRootCauseProven: false, universalCpuRegressionProven: false, freeBudgetApproved: false, productionChanged: false,
    precision: 'Official visible integer CPU values; no assumption of rounding or truncation; not exact GraphQL microseconds',
    limitations: ['Selected visible details only, not full invocation or application coverage',
      'Explicit sequence and same requestId hash establish application correlation, not clock proximity',
      'Server entry phase is not a separately measured function CPU duration',
      'Matching displayed seconds do not establish exact GraphQL peak attribution or resolve adaptive counts',
      'SDK calls are not SQL statements or proven physical round trips; fewer calls do not guarantee CPU headroom']};
}
