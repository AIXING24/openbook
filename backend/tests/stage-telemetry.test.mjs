import test from 'node:test';
import assert from 'node:assert/strict';
import {correlateStageTelemetry, collectStageTelemetry} from '../diagnostics/stage-telemetry.mjs';

const workerName = 'gaintrace-phase-controls-03', version = 'b'.repeat(64);
const counters = {sdkCalls: 1, sqlStatements: 4, resultRowsJsonBytes: 22, rowsRead: 9, rowsWritten: 4, metadataComplete: true};
const expected = [{clientAttempt: 5, kind: 'probe', sequence: 1, mode: 'control', padded: false, round: 1, httpStatus: 200, expectedVersionHash: version, stages: {admission: counters}}];
const event = (id, source, cpu) => ({$metadata: {id, requestId: 'platform-opaque-id', service: workerName}, timestamp: 1000, source,
  $workers: {scriptName: workerName, ...(cpu === undefined ? {} : {cpuTimeMs: cpu, wallTimeMs: 5, outcome: 'ok'})}});
const records = () => [
  event('log-marker', {event: 'gaintrace-stage-invocation', clientAttempt: 5, kind: 'phase', status: 200, versionHash: version, ignoredSecret: 'private-fixture'}),
  event('log-phase', JSON.stringify({event: 'gaintrace-phase-probe', clientAttempt: 5, sequence: 1, mode: 'control', padded: false, round: 1, stages: {admission: counters}})),
  event('log-invocation', 'POST /phase-probe', 0),
];
test('platform invocation IDs connect CPU zero and header counters without retaining raw IDs or unknown fields', () => {
  const output = correlateStageTelemetry(records(), {workerName, from: 0, to: 2000, expected});
  assert.equal(output.complete, true); assert.equal(output.records[0].cpuTimeMs, 0); assert.equal(output.records[0].stages.admission.rowsRead, 9);
  assert.doesNotMatch(JSON.stringify(output), /platform-opaque-id|private-fixture|ignoredSecret/);
});
test('duplicate invocation data conflicts and missing CPU never becomes zero', () => {
  const duplicate = correlateStageTelemetry([...records(), event('another-cpu', '', 2)], {workerName, from: 0, to: 2000, expected});
  assert.equal(duplicate.complete, false);
  const missing = correlateStageTelemetry(records().slice(0, 2), {workerName, from: 0, to: 2000, expected});
  assert.equal(missing.complete, false); assert.equal(missing.records.length, 0);
});
test('wrong worker/version/counters cannot be associated by time proximity', () => {
  for (const modify of [data => data[2].$workers.scriptName = 'other-worker', data => data[0].source.versionHash = 'c'.repeat(64), data => data[1].source = {...JSON.parse(data[1].source), stages: {admission: {...counters, rowsRead: 999}}}]) {
    const data = records(); modify(data); assert.equal(correlateStageTelemetry(data, {workerName, from: 0, to: 2000, expected}).complete, false);
  }
});
test('official REST query is ad-hoc dry events and stops without requesting new scopes on 403', async () => {
  let called = 0;
  const result = await collectStageTelemetry({account: 'a'.repeat(32), workerName, from: 0, to: 2000, expected, api: async (path, method, body) => {
    called++; assert.ok(path.endsWith('/workers/observability/telemetry/query')); assert.equal(method, 'POST'); assert.equal(body.dry, true); assert.equal(body.view, 'events');
    const error = Error('private-fixture'); error.diagnostics = {httpStatus: 403}; throw error;
  }});
  assert.equal(called, 1); assert.equal(result.httpStatus, 403); assert.equal(result.available, false); assert.doesNotMatch(JSON.stringify(result), /private-fixture/);
});
test('completed bounded response links expected calls and does not equate logs with invocations', async () => {
  const result = await collectStageTelemetry({account: 'a'.repeat(32), workerName, from: 0, to: 2000, expected, api: async () => ({result: {run: {status: 'COMPLETED'}, events: {count: 3, events: records()}}})});
  assert.equal(result.complete, true); assert.equal(result.uniqueLogEvents, 3); assert.equal(result.linkedCalls, 1); assert.equal(result.freeBudgetApproved, false);
});
