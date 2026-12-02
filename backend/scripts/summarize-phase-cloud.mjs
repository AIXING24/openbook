import assert from 'node:assert/strict';
import {readFileSync, writeFileSync} from 'node:fs';
import {phaseCloudHash} from '../diagnostics/phase-probe-cloud-control.mjs';
import {summarizePhaseCloudEvidence} from '../diagnostics/phase-probe-cloud-summary.mjs';

try {
  assert.equal(process.argv.length, 2);
  const inputs = Object.fromEntries(['preflight', 'deployment', 'seed', 'checks', 'audit', 'cpu-sample-3', 'cleanup', 'visible-evidence'].map(suffix => [suffix, new URL('../market-phase-controls-01-' + suffix + '-v0.3.6.json', import.meta.url)]));
  const sources = Object.fromEntries(Object.entries(inputs).map(([key, location]) => [key, JSON.parse(readFileSync(location))]));
  const summary = summarizePhaseCloudEvidence({...sources, cpu: sources['cpu-sample-3'], visible: sources['visible-evidence']});
  summary.inputHashes = Object.fromEntries(Object.entries(inputs).map(([key, location]) => [key, phaseCloudHash(readFileSync(location))]));
  summary.summarySourceHashes = Object.fromEntries(['diagnostics/phase-probe-cloud-summary.mjs', 'scripts/summarize-phase-cloud.mjs'].map(name => [name, phaseCloudHash(readFileSync(new URL('../' + name, import.meta.url)))]));
  writeFileSync(new URL('../market-phase-controls-01-summary-v0.3.6.json', import.meta.url), JSON.stringify(summary, null, 2) + '\n', {flag: 'wx'});
  console.log(JSON.stringify({clientComplete: summary.clientFlowComplete, attemptsCharged: summary.attemptsCharged, passedRequests: summary.passedRequests, knownD1Subtotal: summary.knownD1MetadataSubtotal, resourcesRemoved: summary.resourcesRemoved, freeBudgetApproved: false}));
} catch {console.error('Partial cloud evidence summary incomplete; previous reports and raw data not overwritten.'); process.exitCode = 1;}
