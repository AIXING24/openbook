import {readFileSync, writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {summarizeRound2Cloud} from '../diagnostics/phase-round2-cloud-summary.mjs';

const suffixes = ['preflight', 'deployment', 'seed', 'checks', 'audit', 'cpu-sample-1', 'cpu-sample-2', 'cpu-sample-3', 'cleanup', 'lifecycle', 'failure'];
const bytes = Object.fromEntries(suffixes.map(suffix => [suffix, readFileSync(new URL('../market-phase-controls-02-' + suffix + '-v0.3.6.json', import.meta.url))]));
const summary = summarizeRound2Cloud(Object.fromEntries(Object.entries(bytes).map(([suffix, content]) => [suffix, JSON.parse(content)])));
summary.inputHashes = Object.fromEntries(Object.entries(bytes).map(([suffix, content]) => [suffix, createHash('sha256').update(content).digest('hex')]));
summary.summarySourceHashes = Object.fromEntries(['diagnostics/phase-round2-cloud-summary.mjs', 'scripts/summarize-phase-round2.mjs'].map(name => [name, createHash('sha256').update(readFileSync(new URL('../' + name, import.meta.url))).digest('hex')]));
writeFileSync(new URL('../market-phase-controls-02-summary-v0.3.6.json', import.meta.url), JSON.stringify(summary, null, 2) + '\n', {flag: 'wx'});
console.log(JSON.stringify({attempts: summary.attemptsCharged, failureHttpStatus: summary.failureDiagnostic.httpStatus, resourcesRemoved: summary.resourcesRemoved, freeBudgetApproved: summary.freeBudgetApproved}));
