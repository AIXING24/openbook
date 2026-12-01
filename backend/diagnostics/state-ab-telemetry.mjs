import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {stateAbPlan} from './state-ab-plan.mjs';

const actions = ['begin', 'append', 'seal', 'step', 'result', 'state', 'unparsed'];
const outcomes = ['ok', 'exception', 'exceededCpu', 'exceededMemory', 'canceled', 'unknown'];
const fields = ['_timestamp', '$metadata.type', '$metadata.service', '$metadata.requestId', '$workers.cpuTimeMs',
  '$workers.outcome', '$workers.event.request.headers.x-validation-sequence', '$workers.event.response.status',
  '$workers.event.request.method', '$workers.event.request.url', 'event', 'sequence', 'action', 'status',
  'database.complete', 'database.queries', 'database.rowsRead', 'database.rowsWritten'];
const hash = value => createHash('sha256').update(value).digest('hex');
const integer = value => value === '' ? null : /^[0-9]+$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : null;

export function parseTelemetryCsv(text) {
  assert.ok(typeof text === 'string' && Buffer.byteLength(text) <= 24 * 1024 * 1024);
  const rows = [], current = [];
  let cell = '', quoted = false, closed = false;
  const finishCell = () => {current.push(cell); cell = ''; closed = false;};
  const finishRow = () => {finishCell(); rows.push(current.splice(0)); assert.ok(rows.length <= 2001);};
  for (let index = 0; index < text.length; index++) {
    const character = text[index];
    if (quoted) {
      if (character !== '"') cell += character;
      else if (text[index + 1] === '"') {cell += '"'; index++;}
      else {quoted = false; closed = true;}
    } else if (character === ',') finishCell();
    else if (character === '\n' || character === '\r') {finishRow(); if (character === '\r' && text[index + 1] === '\n') index++;}
    else if (character === '"') {assert.ok(cell === '' && !closed); quoted = true;}
    else {assert.ok(!closed); cell += character;}
  }
  assert.equal(quoted, false);
  if (cell !== '' || current.length || closed) finishRow();
  assert.ok(rows.length > 0);
  const headers = rows.shift(); headers[0] = headers[0].replace(/^\uFEFF/, '');
  assert.equal(new Set(headers).size, headers.length);
  assert.ok(fields.every(field => headers.includes(field)));
  const selected = fields.map(field => [field, headers.indexOf(field)]);
  return rows.map(row => {assert.equal(row.length, headers.length); return Object.fromEntries(selected.map(([field, index]) => [field, row[index]]));});
}

export function sanitizeTelemetryCsv(text, target, timeRange) {
  assert.ok(stateAbPlan.targets.includes(target));
  const start = Date.parse(timeRange.start), end = Date.parse(timeRange.end);
  assert.ok(Number.isFinite(start) && Number.isFinite(end) && end > start && end - start <= 3600000);
  const selected = parseTelemetryCsv(text), events = [];
  for (const row of selected) {
    assert.equal(row['$metadata.service'], target.name);
    assert.ok(['cf-worker-event', 'cf-worker'].includes(row['$metadata.type']));
    const loggedAt = row._timestamp, time = Date.parse(loggedAt), requestId = row['$metadata.requestId'];
    assert.ok(Number.isFinite(time) && time >= start && time < end);
    assert.match(requestId, /^[a-f0-9]{32}$/);
    const invocation = row['$metadata.type'] === 'cf-worker-event';
    const sequence = integer(row[invocation ? '$workers.event.request.headers.x-validation-sequence' : 'sequence']);
    assert.ok(sequence >= 1 && sequence <= stateAbPlan.expectedRequestsPerWorker);
    const status = integer(row[invocation ? '$workers.event.response.status' : 'status']);
    assert.ok([200, 400, 401, 405].includes(status));
    const event = {mode: target.mode, type: invocation ? 'invocation' : 'application', loggedAt,
      requestIdHash: hash(requestId), sequence, status};
    if (invocation) {
      const url = new URL(row['$workers.event.request.url']);
      assert.equal(url.origin, 'https://' + target.name + '.aixing24-gaintrace.workers.dev');
      assert.equal(url.pathname, '/local-upload'); assert.equal(url.search, ''); assert.equal(url.hash, '');
      assert.equal(row['$workers.event.request.method'], 'POST');
      const value = row['$workers.cpuTimeMs'];
      assert.ok(value === '' || /^[0-9]+(?:\.[0-9]+)?$/.test(value));
      event.cpuDisplayMs = value === '' ? null : Number(value);
      assert.ok(event.cpuDisplayMs === null || Number.isFinite(event.cpuDisplayMs) && event.cpuDisplayMs >= 0);
      event.outcome = row['$workers.outcome']; assert.ok(outcomes.includes(event.outcome));
    } else {
      assert.equal(row.event, 'gaintrace-upload-step');
      event.action = row.action; assert.ok(actions.includes(event.action));
      event.database = {complete: row['database.complete'] === 'true'};
      for (const field of ['queries', 'rowsRead', 'rowsWritten']) event.database[field] = integer(row['database.' + field]);
      if (Object.values(event.database).some(value => value === null)) event.database.complete = false;
    }
    events.push(event);
  }
  return {mode: target.mode, scriptName: target.name, exportRows: selected.length, exportLimit: 2000,
    potentialExportTruncation: selected.length >= 2000, rawCsvSha256: hash(text), timeRange, events};
}

function annotateProtocol(checks) {
  assert.equal(checks.prefix, stateAbPlan.prefix); assert.equal(checks.complete, true);
  assert.equal(checks.pairs.length, stateAbPlan.expectedRequestsPerWorker);
  const annotations = new Map();
  let offset = 0;
  for (const run of checks.runs) {
    assert.equal(run.processingSteps, 2 * run.count + 8);
    const pairs = checks.pairs.slice(offset, offset + run.fullPathCallsPerWorker);
    assert.equal(pairs[0].action, 'begin'); assert.equal(pairs.at(-1).action, 'state');
    let ordinal = 0;
    for (const pair of pairs) {
      const inferredPhase = pair.action !== 'step' ? pair.action : ordinal <= run.count ? 'assemble' : ordinal <= run.count + 5 ? 'closes' : ordinal <= 2 * run.count + 6 ? 'instruments' : 'finalize';
      if (pair.action === 'step') ordinal++;
      annotations.set(pair.sequence, {run: run.index, count: run.count, kind: run.kind, inferredPhase});
    }
    assert.equal(ordinal, run.processingSteps); offset += pairs.length;
    if (run.index === 1 || run.kind === 'padded-valid') {
      for (const pair of checks.pairs.slice(offset, offset + stateAbPlan.repeatStates)) {
        assert.equal(pair.action, 'state'); annotations.set(pair.sequence, {run: run.index, count: run.count, kind: run.kind, inferredPhase: 'repeat-state'});
      }
      offset += stateAbPlan.repeatStates;
    }
  }
  assert.equal(offset, checks.pairs.length - 4);
  return annotations;
}

export function correlateStateAbTelemetry(exports, checks, cpu) {
  assert.equal(exports.length, 2); assert.equal(cpu.conditions.length, 2);
  const annotations = annotateProtocol(checks);
  const groups = stateAbPlan.targets.map((target, index) => {
    const exported = exports[index]; assert.equal(exported.mode, target.mode); assert.equal(exported.scriptName, target.name);
    assert.deepEqual(exported.timeRange, cpu.timeRange);
    const invocations = exported.events.filter(event => event.type === 'invocation');
    const applications = exported.events.filter(event => event.type === 'application');
    const calls = invocations.map(event => {
      const pair = checks.pairs[event.sequence - 1]; assert.equal(pair.sequence, event.sequence);
      const stage = pair.stages.find(stage => stage.mode === target.mode); assert.ok(stage);
      const logs = applications.filter(log => log.requestIdHash === event.requestIdHash);
      const log = logs.length === 1 ? logs[0] : null;
      const metadataMatches = stage.database === null ? logs.length === 0 : log?.database.complete === true && ['queries', 'rowsRead', 'rowsWritten'].every(field => log.database[field] === stage.database[field]);
      const applicationMatches = stage.httpStatus === 401 ? logs.length === 0 : log?.sequence === event.sequence && log.status === event.status && (log.action === stage.action || log.action === 'unparsed' && [400, 405].includes(stage.httpStatus));
      return {...event, clientAction: stage.action, clientLabel: stage.label, ...annotations.get(event.sequence),
        loggedAction: log?.action ?? null, applicationCount: logs.length, database: log?.database ?? null,
        statusMatches: event.status === stage.httpStatus, applicationMatches, metadataMatches,
        clientClockDeltaMs: Date.parse(event.loggedAt) - Date.parse(stage.completedAt)};
    }).sort((first, second) => first.sequence - second.sequence);
    const counts = checks.pairs.map(pair => calls.filter(call => call.sequence === pair.sequence).length);
    const sequenceComplete = calls.length === checks.pairs.length && counts.every(count => count === 1) && new Set(calls.map(call => call.requestIdHash)).size === calls.length && !exported.potentialExportTruncation;
    const applicationCoverageComplete = sequenceComplete && applications.length === checks.pairs.filter(pair => pair.stages.find(stage => stage.mode === target.mode).httpStatus !== 401).length && calls.every(call => call.applicationMatches && call.metadataMatches);
    const cpuComplete = sequenceComplete && calls.every(call => call.cpuDisplayMs !== null);
    const condition = cpu.conditions[index]; assert.equal(condition.mode, target.mode); assert.equal(condition.scriptName, target.name);
    const displayValues = calls.filter(call => call.cpuDisplayMs !== null).map(call => call.cpuDisplayMs);
    const phases = [...new Set(calls.map(call => call.inferredPhase ?? call.clientLabel))].map(phase => {
      const selected = calls.filter(call => (call.inferredPhase ?? call.clientLabel) === phase);
      const values = selected.filter(call => call.cpuDisplayMs !== null).map(call => call.cpuDisplayMs);
      return {phase, calls: selected.length, above10DisplayMs: values.filter(value => value > 10).length,
        exactly10DisplayMs: values.filter(value => value === 10).length, maxDisplayMs: values.length ? Math.max(...values) : null,
        sdkQueries: selected.reduce((sum, call) => sum + (call.database?.queries ?? 0), 0),
        rowsRead: selected.reduce((sum, call) => sum + (call.database?.rowsRead ?? 0), 0),
        rowsWritten: selected.reduce((sum, call) => sum + (call.database?.rowsWritten ?? 0), 0)};
    });
    return {mode: target.mode, exportRows: exported.exportRows, invocationCount: calls.length, applicationCount: applications.length,
      sequenceComplete, applicationCoverageComplete, cpuComplete, statusesMatch: calls.every(call => call.statusMatches),
      outcomesOk: calls.every(call => call.outcome === 'ok'), maxDisplayedCpuMs: displayValues.length ? Math.max(...displayValues) : null,
      above10DisplayMs: displayValues.filter(value => value > 10).length, exactly10DisplayMs: displayValues.filter(value => value === 10).length,
      missingSequences: checks.pairs.filter((pair, position) => counts[position] === 0).map(pair => pair.sequence),
      duplicateSequences: checks.pairs.filter((pair, position) => counts[position] > 1).map(pair => pair.sequence),
      aggregateObservation: condition.observation, aggregateCountDifference: condition.observation.observedRequests - calls.length,
      phases, peaks: calls.filter(call => call.cpuDisplayMs !== null && call.cpuDisplayMs >= 10), calls};
  });
  return {version: 'backend v0.3.6 state AB historical invocation correlation', groups,
    completeInvocationEvidence: groups.every(group => group.sequenceComplete && group.cpuComplete && group.applicationCoverageComplete && group.statusesMatch),
    precision: 'Official exported $workers.cpuTimeMs values; integer display resolution, not exact microsecond CPU',
    requestCorrelation: 'Explicit validation sequence header and requestId hash; application log joined by requestId, not guessed from time',
    phaseInferredFromFixedProtocolNotServerPhaseLog: true, exactGraphqlPeakAttributionProven: false,
    aggregateCountMismatchResolved: false, rawSensitiveFieldsArchived: false, cloudD1RowBytesMeasured: false,
    coldStartsProven: false, freeBudgetApproved: false, productionChanged: false,
    limitations: ['Integer CPU values equal to 10 do not prove below-threshold headroom', 'Complete invocation logs do not repair historical adaptive GraphQL counts', 'Step subphases inferred from fixed protocol are not standalone phase CPU measurements', 'No cold-start, isolate equivalence or root-cause proof; no new cloud business requests']};
}
