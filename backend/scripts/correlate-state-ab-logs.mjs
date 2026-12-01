import assert from 'node:assert/strict';
import {readFileSync, writeFileSync, existsSync} from 'node:fs';
import {stateAbPlan} from '../diagnostics/state-ab-plan.mjs';
import {sanitizeTelemetryCsv, correlateStateAbTelemetry} from '../diagnostics/state-ab-telemetry.mjs';

try {
  assert.equal(process.argv.length, 4);
  const prefix = stateAbPlan.prefix;
  const load = suffix => JSON.parse(readFileSync(prefix + '-' + suffix + '-v0.3.6.json', 'utf8'));
  const checks = load('checks'), cpu = load('cpu');
  const output = prefix + '-log-correlation-v0.3.6.json';
  assert.ok(!existsSync(output));
  const exports = stateAbPlan.targets.map((target, index) => sanitizeTelemetryCsv(readFileSync(process.argv[index + 2], 'utf8'), target, cpu.timeRange));
  const report = correlateStateAbTelemetry(exports, checks, cpu);
  report.checkedAt = new Date().toISOString();
  report.exports = exports.map(({events, ...metadata}) => metadata);
  writeFileSync(output, JSON.stringify(report, null, 2) + '\n', {flag: 'wx'});
  console.log(JSON.stringify({completeInvocationEvidence: report.completeInvocationEvidence,
    groups: report.groups.map(group => ({mode: group.mode, invocations: group.invocationCount, applications: group.applicationCount,
      sequenceComplete: group.sequenceComplete, cpuComplete: group.cpuComplete, maxDisplayedCpuMs: group.maxDisplayedCpuMs,
      above10DisplayMs: group.above10DisplayMs, exactly10DisplayMs: group.exactly10DisplayMs,
      aggregateCountDifference: group.aggregateCountDifference,
      peakSequences: group.peaks.map(call => ({sequence: call.sequence, cpuDisplayMs: call.cpuDisplayMs, action: call.clientAction, inferredPhase: call.inferredPhase, run: call.run}))})), freeBudgetApproved: false}, null, 2));
} catch {
  console.error('Historical comparison evidence invalid or already archived; raw exports and credentials withheld.');
  process.exitCode = 1;
}
