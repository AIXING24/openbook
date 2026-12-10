import {readFileSync, writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
import {summarizeAssembly05Visible} from '../diagnostics/assembly-cloud-visible-summary.mjs';
import {summarizeAssembly05Cloud} from '../diagnostics/assembly-cloud-outcome-summary.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const suffixes = ['preflight', 'upload-artifact', 'deployment', 'dns', 'readiness', 'seed', 'checks', 'audit',
  'cpu-sample-1', 'cpu-sample-2', 'cpu-sample-3', 'telemetry-1', 'cleanup', 'lifecycle', 'visible-calls'];
const bytes = Object.fromEntries(suffixes.map(name => [name, readFileSync(new URL('../market-phase-controls-05-' + name + '-v0.3.6.json', import.meta.url))]));
bytes['04-recovery'] = readFileSync(new URL('../market-phase-controls-04-recovery-1796893305331-cleanup-v0.3.6.json', import.meta.url));
const reports = Object.fromEntries(Object.entries(bytes).map(([name, content]) => [name, JSON.parse(content)]));
for (const report of [reports.checks, reports['04-recovery']]) for (const [name, hash] of Object.entries(report.sourceHashes)) {
  assert.equal(sha(readFileSync(new URL('../' + name, import.meta.url))), hash, 'Executed source changed: ' + name);
}
const sources = ['diagnostics/assembly-cloud-visible-summary.mjs', 'diagnostics/assembly-cloud-outcome-summary.mjs', 'scripts/summarize-assembly-cloud-05.mjs'];
const provenance = {inputHashes: Object.fromEntries(Object.entries(bytes).map(([name, content]) => [name, sha(content)])),
  executionSourceHashes: reports.checks.sourceHashes,
  summarySourceHashes: Object.fromEntries(sources.map(name => [name, sha(readFileSync(new URL('../' + name, import.meta.url)))]))};
const visible = summarizeAssembly05Visible(reports['visible-calls'], reports.checks, reports.readiness, reports['cpu-sample-3']);
const outcome = summarizeAssembly05Cloud(reports);
for (const [suffix, result] of [['visible-summary', visible], ['outcome', outcome]]) {
  writeFileSync(new URL('../market-phase-controls-05-' + suffix + '-v0.3.6.json', import.meta.url), JSON.stringify({...result, ...provenance}, null, 2) + '\n', {flag: 'wx'});
}
console.log(JSON.stringify({calls: visible.linkedCalls, commits: outcome.businessPhaseCommitsVerified,
  workerD1: outcome.workerMeasuredD1Totals, managementD1: outcome.managementD1Totals,
  peakCpuMs: outcome.finalOfficialCpuObservation.maxCpuMs, resourcesRemoved: true, freeBudgetApproved: false}));
