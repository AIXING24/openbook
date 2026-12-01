import assert from 'node:assert/strict';
import {readFileSync, writeFileSync, existsSync} from 'node:fs';
import {stateAbPlan} from '../diagnostics/state-ab-plan.mjs';
import {summarizeStateAbCloud} from '../diagnostics/state-ab-summary.mjs';

assert.equal(process.argv.length, 2);
const output = stateAbPlan.prefix + '-summary-v0.3.6.json';
assert.ok(!existsSync(output), 'State comparison summary already exists');
const load = suffix => JSON.parse(readFileSync(stateAbPlan.prefix + '-' + suffix + '-v0.3.6.json', 'utf8'));
const summary = summarizeStateAbCloud(load('checks'), load('cpu'), load('deployment'), load('audit'), load('cleanup'));
summary.summarizedAt = new Date().toISOString();
writeFileSync(output, JSON.stringify(summary, null, 2) + '\n', {flag: 'wx'});
console.log(JSON.stringify({functionalComplete: summary.functionalComplete, cleanupVerified: summary.cleanupVerified,
  clientRequests: summary.clientRequests, cpuCountsMatched: summary.cpuCountsMatched,
  cpuConditions: summary.cpuConditions, groups: summary.groups.map(group => ({mode: group.mode, ...group.verifiedPairedStages})), freeBudgetApproved: false}));
