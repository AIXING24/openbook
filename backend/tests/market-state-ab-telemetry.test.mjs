import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {stateAbPlan} from '../diagnostics/state-ab-plan.mjs';
import {parseTelemetryCsv, sanitizeTelemetryCsv, correlateStateAbTelemetry} from '../diagnostics/state-ab-telemetry.mjs';

const headers = ['_timestamp', '$metadata.type', '$metadata.service', '$metadata.requestId', '$workers.cpuTimeMs',
  '$workers.outcome', '$workers.event.request.headers.x-validation-sequence', '$workers.event.response.status',
  '$workers.event.request.method', '$workers.event.request.url', 'event', 'sequence', 'action', 'status',
  'database.complete', 'database.queries', 'database.rowsRead', 'database.rowsWritten', 'authorization'];
const timeRange = {start: '2026-12-01T05:32:00.000Z', end: '2026-12-01T05:45:00.000Z'};
function csvFixture() {
  const fields = ['2026-12-01T05:33:00.000Z', 'cf-worker-event', stateAbPlan.targets[0].name, 'a'.repeat(32), '0',
    'ok', '1', '200', 'POST', 'https://gaintrace-state-baseline-01.aixing24-gaintrace.workers.dev/local-upload',
    '', '', '', '', '', '', '', '', 'SENSITIVE-SENTINEL,"quoted"\r\nvalue'];
  const encode = value => '"' + value.replaceAll('"', '""') + '"';
  return '\uFEFF' + headers.join(',') + '\r\n' + fields.map(encode).join(',') + '\r\n';
}
function pairedEvidence() {
  const checks = JSON.parse(readFileSync(new URL('../market-upload-state-ab-01-checks-v0.3.6.json', import.meta.url), 'utf8'));
  const cpu = JSON.parse(readFileSync(new URL('../market-upload-state-ab-01-cpu-v0.3.6.json', import.meta.url), 'utf8'));
  const exports = stateAbPlan.targets.map(target => ({mode: target.mode, scriptName: target.name, exportRows: 1815,
    timeRange: cpu.timeRange, potentialExportTruncation: false, events: checks.pairs.flatMap(pair => {
      const stage = pair.stages.find(stage => stage.mode === target.mode);
      const common = {mode: target.mode, loggedAt: stage.completedAt, requestIdHash: String(pair.sequence).padStart(64, '0'), sequence: pair.sequence, status: stage.httpStatus};
      const invocation = {...common, type: 'invocation', cpuDisplayMs: pair.sequence === 22 ? 15 : 1, outcome: 'ok'};
      return stage.database === null ? [invocation] : [invocation, {...common, type: 'application', action: [400, 405].includes(stage.httpStatus) ? 'unparsed' : stage.action, database: stage.database}];
    })}));
  return {checks, cpu, exports};
}
test('CSV handles BOM, CRLF, commas, escaped quotes and multiline ignored cells without exporting sensitive columns', () => {
  const parsed = parseTelemetryCsv(csvFixture()); assert.equal(parsed.length, 1);
  const sanitized = sanitizeTelemetryCsv(csvFixture(), stateAbPlan.targets[0], timeRange);
  assert.equal(sanitized.events[0].cpuDisplayMs, 0); assert.equal(sanitized.events[0].sequence, 1);
  assert.equal(JSON.stringify(parsed).includes('SENSITIVE-SENTINEL'), false);
  assert.equal(JSON.stringify(sanitized).includes('SENSITIVE-SENTINEL'), false);
  assert.equal(JSON.stringify(sanitized).includes('authorization'), false);
  assert.equal(JSON.stringify(sanitized).includes('a'.repeat(32)), false);
});
test('CSV rejects broken quoting, duplicate or missing headers, wrong resource, sequence and window', () => {
  for (const text of ['"unfinished', csvFixture().replace('authorization', 'action'), csvFixture().replace('$workers.cpuTimeMs', 'missing-cpu'),
    csvFixture().replace('gaintrace-state-baseline-01', 'gaintrace-state-projection-01'),
    csvFixture().replace('"1","200"', '"909","200"'), csvFixture().replace('05:33:00', '06:33:00')]) {
    assert.throws(() => sanitizeTelemetryCsv(text, stateAbPlan.targets[0], timeRange));
  }
  const missingCpu = sanitizeTelemetryCsv(csvFixture().replace('"0","ok"', '"","ok"'), stateAbPlan.targets[0], timeRange);
  assert.equal(missingCpu.events[0].cpuDisplayMs, null);
  assert.throws(() => sanitizeTelemetryCsv(csvFixture().replace('"0","ok"', '"0xF","ok"'), stateAbPlan.targets[0], timeRange));
});
test('explicit sequences and request IDs separate 908 invocations from 907 application logs without repairing GraphQL counts', () => {
  const evidence = pairedEvidence(), report = correlateStateAbTelemetry(evidence.exports, evidence.checks, evidence.cpu);
  assert.equal(report.completeInvocationEvidence, true);
  for (const group of report.groups) {
    assert.equal(group.invocationCount, 908); assert.equal(group.applicationCount, 907);
    assert.equal(group.maxDisplayedCpuMs, 15); assert.equal(group.above10DisplayMs, 1);
    assert.equal(group.peaks[0].clientAction, 'step'); assert.equal(group.peaks[0].inferredPhase, 'assemble');
  }
  assert.equal(report.groups[0].aggregateCountDifference, 5); assert.equal(report.groups[1].aggregateCountDifference, -12);
  for (const field of ['aggregateCountMismatchResolved', 'exactGraphqlPeakAttributionProven', 'coldStartsProven', 'freeBudgetApproved']) assert.equal(report[field], false);
});
test('duplicates, missing invocation/application/CPU, metadata and status mismatches preserve incomplete evidence', () => {
  for (const mutate of [
    data => data.exports[0].events.push({...data.exports[0].events[0]}),
    data => data.exports[0].events.shift(),
    data => data.exports[0].events.splice(1, 1),
    data => {data.exports[0].events[0].cpuDisplayMs = null;},
    data => {data.exports[0].events[1].database.queries++;},
    data => {data.exports[0].events[0].status = 400;},
    data => {data.exports[0].potentialExportTruncation = true;}
  ]) {
    const evidence = pairedEvidence(); evidence.exports = structuredClone(evidence.exports); mutate(evidence);
    assert.equal(correlateStateAbTelemetry(evidence.exports, evidence.checks, evidence.cpu).completeInvocationEvidence, false);
  }
});
test('unknown export mode, mismatched window and corrupt protocol inference are rejected', () => {
  for (const mutate of [data => {data.exports[0].mode = 'other';}, data => {data.exports[0].timeRange = {...timeRange, end: '2026-12-01T05:46:00.000Z'};},
    data => {data.checks.runs[0].processingSteps++;}]) {
    const evidence = pairedEvidence(); mutate(evidence);
    assert.throws(() => correlateStateAbTelemetry(evidence.exports, evidence.checks, evidence.cpu));
  }
});
test('archived sanitized real logs keep complete calls, reproduced peaks and unresolved aggregate counts', () => {
  const report = JSON.parse(readFileSync(new URL('../market-upload-state-ab-01-log-correlation-v0.3.6.json', import.meta.url), 'utf8'));
  assert.equal(report.completeInvocationEvidence, true);
  for (const group of report.groups) {
    assert.equal(group.invocationCount, 908); assert.equal(group.applicationCount, 907);
    assert.equal(group.above10DisplayMs, 5); assert.equal(group.outcomesOk, true);
    assert.equal(group.calls.reduce((total, call) => total + (call.database?.queries ?? 0), 0), 4470);
    assert.equal(group.phases.find(phase => phase.phase === 'repeat-state').above10DisplayMs, 0);
  }
  assert.equal(report.aggregateCountMismatchResolved, false); assert.equal(report.freeBudgetApproved, false);
  const serialized = JSON.stringify(report);
  for (const field of ['authorization', 'Bearer ', 'cf-connecting-ip', 'latitude', 'longitude', 'x-forwarded-proto']) assert.equal(serialized.includes(field), false);
});
