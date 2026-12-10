import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {summarizeAssembly05Visible} from '../diagnostics/assembly-cloud-visible-summary.mjs';
import {summarizeAssembly05Cloud} from '../diagnostics/assembly-cloud-outcome-summary.mjs';

const names = ['preflight', 'upload-artifact', 'deployment', 'dns', 'readiness', 'seed', 'checks', 'audit',
  'cpu-sample-1', 'cpu-sample-2', 'cpu-sample-3', 'telemetry-1', 'cleanup', 'lifecycle', 'visible-calls'];
function evidence() {
  const reports = Object.fromEntries(names.map(name => [name, JSON.parse(readFileSync(new URL('../market-phase-controls-05-' + name + '-v0.3.6.json', import.meta.url)))]));
  reports['04-recovery'] = JSON.parse(readFileSync(new URL('../market-phase-controls-04-recovery-1796893305331-cleanup-v0.3.6.json', import.meta.url)));
  return reports;
}
const visible = r => summarizeAssembly05Visible(r['visible-calls'], r.checks, r.readiness, r['cpu-sample-3']);

test('actual 26 calls, 75 events and 19 full phase sources close without inventing fractional attribution', () => {
  const result = visible(evidence());
  assert.equal(result.linkedCalls, 26);
  assert.equal(result.uniqueEvents, 75);
  assert.equal(result.fullPhaseSourcesVerified, 19);
  assert.equal(result.groups.find(g => g.mode === 'joined' && !g.padded).cpuDisplayMs.max, 15);
  assert.equal(result.groups.find(g => g.mode === 'control' && g.padded).cpuDisplayMs.max, 15);
  assert.equal(result.groups.find(g => g.mode === 'joined' && g.padded).cpuDisplayMs.median, 5);
  assert.deepEqual(result.groups.find(g => g.mode === 'joined' && g.padded).businessReadRowRange, {min: 22, max: 23});
  for (const key of ['exactGraphqlPeakAttributionProven', 'cpuRootCauseEstablished', 'freeBudgetApproved', 'independentlyMeasuredStageFunctionCpu']) assert.equal(result[key], false);
});

test('actual query savings, D1 subtotals, CPU gaps, paired results and cleanup remain distinct', () => {
  const result = summarizeAssembly05Cloud(evidence());
  assert.deepEqual(result.workerMeasuredD1Totals, {sdkCalls: 115, sqlStatements: 184, resultRowsJsonBytes: 44870, rowsRead: 478, rowsWritten: 134});
  assert.deepEqual(result.managementD1Totals, {queries: 78, rowsRead: 101, rowsWritten: 1222});
  assert.deepEqual(result.knownD1Subtotal, {sqlResultItems: 262, rowsRead: 579, rowsWritten: 1356});
  assert.deepEqual(result.officialCpuObservations.map(o => o.observedRequests), [9, 9, 26]);
  assert.equal(result.finalOfficialCpuObservation.maxCpuMs, 25.699);
  assert.equal(result.phaseClientWindowMs, 33570);
  assert.deepEqual(result.pairedVisibleCpu.map(g => g.pairs.map(p => p.joinedMinusBaselineDisplayMs)), [[5, -4, 0], [-15, -8, -5]]);
  assert.equal(result.databaseNaming.namingMismatch, true);
  assert.equal(result.databaseNaming.differentUuidVerified, true);
  assert.equal(result.resourcesRemoved, true);
  for (const key of ['universalImprovementProven', 'freeBudgetApproved', 'stageCpuRootCauseEstablished', 'scheduledCompletionTested', 'exactGraphqlPeakAttributionProven']) assert.equal(result[key], false);
});

for (const [name, modify] of [
  ['missing CPU cannot become zero', r => r['visible-calls'].records[22][3] = null],
  ['duplicate invocation alias', r => r['visible-calls'].records[1][1] = r['visible-calls'].records[0][1]],
  ['wrong version', r => r['visible-calls'].versionHash = 'c'.repeat(64)],
  ['wrong mode', r => r['visible-calls'].records[6][10] = 'baseline'],
  ['wrong padding', r => r['visible-calls'].records[6][11] = true],
  ['missing full phase source', r => r['visible-calls'].records[6][13] = null],
  ['changed application counters', r => r['visible-calls'].records[6][13][1][4]++],
  ['invented final CPU count', r => r['cpu-sample-3'].condition.expectedClientRequests = 25],
  ['mixed execution sources', r => r['cpu-sample-2'].sourceHashes = {}],
  ['incomplete cleanup', r => r.cleanup.resourcesRemoved = false],
  ['unremoved private session', r => r.cleanup.privateSessionRemoved = false],
  ['unverified old04 cleanup', r => r['04-recovery'].complete = false],
  ['old D1 UUID reused', r => r.deployment.databaseId = r['04-recovery'].databaseId],
  ['renamed executed database hidden', r => r.deployment.databaseName = 'gaintrace-phase-controls-db-05'],
  ['wrong upload bytes', r => r['upload-artifact'].artifactBytes--],
  ['wrong phase descriptor', r => r.checks.attempts[0].sequence = 2],
  ['unverified original business writes', r => r.audit.originalCommitMatches = 11],
  ['unexpected extra event', r => r['visible-calls'].collection.uniqueEvents++],
]) test('rejects ' + name, () => {
  const reports = evidence(); modify(reports);
  assert.throws(() => summarizeAssembly05Cloud(reports));
});

test('execution source bytes match both frozen cloud05 and historical cloud04 manifests', () => {
  for (const report of [evidence().checks, evidence()['04-recovery']]) for (const [name, hash] of Object.entries(report.sourceHashes)) {
    assert.equal(createHash('sha256').update(readFileSync(new URL('../' + name, import.meta.url))).digest('hex'), hash, name);
  }
});
