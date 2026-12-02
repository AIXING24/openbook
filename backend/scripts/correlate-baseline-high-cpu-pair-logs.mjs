import assert from 'node:assert/strict';
import {readFileSync, writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {pairAbPlan} from '../diagnostics/pair-ab-plan.mjs';
import {correlateIndependentBaselineTelemetry} from '../diagnostics/pair-baseline-high-cpu-telemetry.mjs';

try {
  assert.equal(process.argv.length, 2);
  const sources = {};
  const load = suffix => {
    const bytes = readFileSync(pairAbPlan.prefix + '-' + suffix + '-v0.3.6.json');
    sources[suffix] = createHash('sha256').update(bytes).digest('hex');
    return JSON.parse(bytes);
  };
  const input = load('baseline-high-cpu-log-input');
  const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  assert.equal(digest(input.rows), input.rowsCanonicalSha256);
  assert.equal(digest(input.filteredInvocations), input.filteredInvocationsCanonicalSha256);
  const report = correlateIndependentBaselineTelemetry(input, load('high-cpu-log-input'), load('checks'), load('cpu'));
  report.checkedAt = new Date().toISOString();
  report.sources = sources;
  writeFileSync(pairAbPlan.prefix + '-baseline-high-cpu-log-correlation-v0.3.6.json', JSON.stringify(report, null, 2) + '\n', {flag: 'wx'});
  console.log(JSON.stringify({baselineFilteredCount: report.independentBaselineFilteredCount,
    unionSelectedPairCount: report.unionSelectedPairCount, completeInvocationEvidence: report.completeInvocationEvidence,
    freeBudgetApproved: report.freeBudgetApproved}));
} catch {
  console.error('Independent baseline log correlation failed; no historical evidence overwritten');
  process.exitCode = 1;
}
