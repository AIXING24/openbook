import assert from 'node:assert/strict';
import {readFileSync, writeFileSync, existsSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {pairAbPlan} from '../diagnostics/pair-ab-plan.mjs';
import {summarizePairAbCloud} from '../diagnostics/pair-ab-summary.mjs';

assert.equal(process.argv.length, 2);
const path = suffix => new URL('../' + pairAbPlan.prefix + '-' + suffix + '-v0.3.6.json', import.meta.url);
assert.ok(!existsSync(path('summary')), 'Cloud summary already exists');
const suffixes = ['checks', 'cpu', 'deployment', 'audit', 'cleanup'], sources = {};
const reports = suffixes.map(suffix => {
  const text = readFileSync(path(suffix), 'utf8'); sources[suffix] = createHash('sha256').update(text).digest('hex'); return JSON.parse(text);
});
const summary = {...summarizePairAbCloud(...reports), summarizedAt: new Date().toISOString(), sources};
writeFileSync(path('summary'), JSON.stringify(summary, null, 2) + '\n', {flag: 'wx'});
console.log(JSON.stringify({functionalComplete: summary.functionalComplete, cleanupVerified: summary.cleanupVerified, requests: summary.clientRequests, cpuCountsMatched: summary.cpuCountsMatched, anyCpuAbove10MsObserved: summary.anyCpuAbove10MsObserved, freeBudgetApproved: summary.freeBudgetApproved}));
