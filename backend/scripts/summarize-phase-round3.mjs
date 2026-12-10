import {readFileSync, writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {summarizeRound3Cloud} from '../diagnostics/phase-round3-cloud-summary.mjs';

const suffixes = ['preflight', 'deployment', 'readiness', 'seed', 'checks', 'audit', 'cpu-sample-1', 'cpu-sample-2', 'cpu-sample-3', 'telemetry-1', 'cleanup', 'lifecycle'];
const bytes = Object.fromEntries(suffixes.map(suffix => [suffix, readFileSync(new URL('../market-phase-controls-03-' + suffix + '-v0.3.6.json', import.meta.url))]));
const summary = summarizeRound3Cloud(Object.fromEntries(Object.entries(bytes).map(([suffix, content]) => [suffix, JSON.parse(content)])));
summary.inputHashes = Object.fromEntries(Object.entries(bytes).map(([suffix, content]) => [suffix, createHash('sha256').update(content).digest('hex')]));
summary.summarySourceHashes = Object.fromEntries(['diagnostics/phase-round3-cloud-summary.mjs', 'scripts/summarize-phase-round3.mjs'].map(name => [name, createHash('sha256').update(readFileSync(new URL('../' + name, import.meta.url))).digest('hex')]));
writeFileSync(new URL('../market-phase-controls-03-summary-v0.3.6.json', import.meta.url), JSON.stringify(summary, null, 2) + '\n', {flag: 'wx'});
console.log(JSON.stringify({attempts: summary.attemptsCharged, commits: summary.businessPhaseCommitsVerified,
  peakCpuMs: summary.finalOfficialCpuObservation.maxCpuMs, resourcesRemoved: summary.resourcesRemoved, freeBudgetApproved: summary.freeBudgetApproved}));
