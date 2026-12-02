import assert from 'node:assert/strict';
import {readFileSync, writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {pairAbPlan} from '../diagnostics/pair-ab-plan.mjs';
import {correlateHighCpuPairTelemetry} from '../diagnostics/pair-high-cpu-telemetry.mjs';
import {correlateSelectedPairTelemetry} from '../diagnostics/pair-selected-telemetry.mjs';

try {
  assert.equal(process.argv.length, 2);
  const sources = {};
  const load = suffix => {
    const bytes = readFileSync(pairAbPlan.prefix + '-' + suffix + '-v0.3.6.json');
    sources[suffix] = createHash('sha256').update(bytes).digest('hex');
    return JSON.parse(bytes);
  };
  const input = load('high-cpu-log-input'), checks = load('checks'), cpu = load('cpu');
  assert.equal(createHash('sha256').update(JSON.stringify(input.rows)).digest('hex'), input.rowsCanonicalSha256);
  const report = correlateHighCpuPairTelemetry(input, checks, cpu);
  const prior = correlateSelectedPairTelemetry(load('selected-log-input'), checks, cpu);
  assert.deepEqual(report.calls.filter(call => input.reusedSelectionSequences.includes(call.sequence)), prior.calls);
  report.checkedAt = new Date().toISOString();
  report.sources = sources;
  writeFileSync(pairAbPlan.prefix + '-high-cpu-log-correlation-v0.3.6.json', JSON.stringify(report, null, 2) + '\n', {flag: 'wx'});
  console.log(JSON.stringify({selectedInvocationCount: report.selectedInvocationCount,
    returnedFilteredCandidatesCorrelated: report.returnedFilteredCandidatesCorrelated,
    completeInvocationEvidence: report.completeInvocationEvidence, freeBudgetApproved: report.freeBudgetApproved}));
} catch {
  console.error('Filtered high CPU pair log correlation failed; no historical evidence overwritten');
  process.exitCode = 1;
}
