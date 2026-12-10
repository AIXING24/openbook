import {readFileSync, writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {summarizeRound3Visible} from '../diagnostics/phase-round3-visible-summary.mjs';

const names = ['visible-calls', 'checks', 'readiness', 'cpu-sample-3'];
const bytes = Object.fromEntries(names.map(name => [name, readFileSync(new URL('../market-phase-controls-03-' + name + '-v0.3.6.json', import.meta.url))]));
const reports = Object.fromEntries(Object.entries(bytes).map(([name, content]) => [name, JSON.parse(content)]));
const result = summarizeRound3Visible(reports['visible-calls'], reports.checks, reports.readiness, reports['cpu-sample-3']);
result.inputHashes = Object.fromEntries(Object.entries(bytes).map(([name, content]) => [name, createHash('sha256').update(content).digest('hex')]));
result.executionSourceHashes = reports.checks.sourceHashes;
result.summarySourceHashes = Object.fromEntries(['diagnostics/phase-round3-visible-summary.mjs', 'scripts/summarize-phase-round3-visible.mjs'].map(name => [name, createHash('sha256').update(readFileSync(new URL('../' + name, import.meta.url))).digest('hex')]));
writeFileSync(new URL('../market-phase-controls-03-visible-summary-v0.3.6.json', import.meta.url), JSON.stringify(result, null, 2) + '\n', {flag: 'wx'});
console.log(JSON.stringify({calls: result.linkedCalls, sourcesVerified: result.fullPhaseSourcesVerified, maximumVisibleCpuMs: result.maxVisibleCpuMs,
  visiblyAbove10ms: result.visiblyAbove10ms, atPrecisionBoundary: result.at10msPrecisionBoundary, freeBudgetApproved: result.freeBudgetApproved}));
