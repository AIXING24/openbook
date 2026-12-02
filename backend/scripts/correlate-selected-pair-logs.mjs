import assert from 'node:assert/strict';
import {readFileSync, writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {pairAbPlan} from '../diagnostics/pair-ab-plan.mjs';
import {correlateSelectedPairTelemetry} from '../diagnostics/pair-selected-telemetry.mjs';

try {
  assert.equal(process.argv.length, 2);
  const sources = {};
  const load = suffix => {
    const bytes = readFileSync(pairAbPlan.prefix + '-' + suffix + '-v0.3.6.json');
    sources[suffix] = createHash('sha256').update(bytes).digest('hex');
    return JSON.parse(bytes);
  };
  const report = correlateSelectedPairTelemetry(load('selected-log-input'), load('checks'), load('cpu'));
  report.checkedAt = new Date().toISOString();
  report.sources = sources;
  writeFileSync(pairAbPlan.prefix + '-selected-log-correlation-v0.3.6.json', JSON.stringify(report, null, 2) + '\n', {flag: 'wx'});
  console.log(JSON.stringify({selectedInvocationsVerified: report.selectedInvocationsVerified,
    selectedInvocationCount: report.selectedInvocationCount, completeInvocationEvidence: report.completeInvocationEvidence,
    exactGraphqlPeakAttributionProven: report.exactGraphqlPeakAttributionProven, freeBudgetApproved: report.freeBudgetApproved}));
} catch {
  console.error('Selected pair log correlation failed; no historical evidence overwritten');
  process.exitCode = 1;
}
