import assert from 'node:assert/strict';
import {readFileSync, writeFileSync} from 'node:fs';
import {summarizeWrapperLocal} from '../diagnostics/assembly-wrapper-summary-r2.mjs';
import {sha256} from '../diagnostics/assembly-wrapper-local.mjs';

const names = ['market-assembly-wrapper-local-v0.3.6.json', 'market-wrapper-startup-local-v0.3.6.json', 'market-assembly-wrapper-startup-failure-v0.3.6.json'];
const bytes = names.map(name => readFileSync(new URL('../' + name, import.meta.url)));
const reports = bytes.map(content => JSON.parse(content));
for (const report of reports.slice(0, 2)) for (const hashes of [report.executionSourceHashes, report.diagnosticSourceHashes]) for (const [name, hash] of Object.entries(hashes)) {
  assert.equal(sha256(readFileSync(new URL('../' + name, import.meta.url))), hash, name);
}
const summary = summarizeWrapperLocal(...reports);
summary.inputHashes = Object.fromEntries(names.map((name, index) => [name, sha256(bytes[index])]));
summary.summarySourceHashes = Object.fromEntries(['diagnostics/assembly-wrapper-summary-r2.mjs', 'scripts/summarize-wrapper-local-r2.mjs'].map(name => [name, sha256(readFileSync(new URL('../' + name, import.meta.url)))]));
writeFileSync(new URL('../market-wrapper-local-summary-r2-v0.3.6.json', import.meta.url), JSON.stringify(summary, null, 2) + '\n', {flag: 'wx'});
console.log(JSON.stringify({calls: summary.calls, commits: summary.originalCommitsMatched, cleanup: summary.runtimesDisposed,
  comparisons: summary.comparisons.map(({candidate, lowerReplicaMedians, higherReplicaMedians}) => ({candidate, lowerReplicaMedians, higherReplicaMedians})), cloudCpuMeasured: false}));
