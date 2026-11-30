import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync, writeFileSync} from 'node:fs';
import {performance} from 'node:perf_hooks';
import {localDiagnosticDatabase} from '../diagnostics/local-sqlite.mjs';
import {stageDiagnosticEvidence, diagnosticEvidenceStep, diagnosticEvidenceResult} from '../diagnostics/evidence-shards.mjs';
import {assessValuationEvidence} from '../market-evidence.mjs';
import {mockMarketEvidence} from '../market-validation.mjs';
import {sampleSummary, originalGateHash, originalValidationHash} from '../diagnostics/runtime-probes.mjs';

const hash = name => createHash('sha256').update(readFileSync(new URL('../' + name, import.meta.url))).digest('hex');
assert.equal(hash('market-evidence.mjs'), originalGateHash);
assert.equal(hash('market-validation.mjs'), originalValidationHash);
const schema = readFileSync(new URL('../diagnostics/shard-schema.sql', import.meta.url), 'utf8'), runs = [];
for (const count of [5, 50, 50, 5, 5, 50]) {
  const db = localDiagnosticDatabase(), input = mockMarketEvidence(count), clock = 1000000, owner = 'fixture-alice';
  try {
    db.exec(schema);
    const id = await stageDiagnosticEvidence(db, owner, input, 'mock-ledger1/approval1/evidence1', clock), stagedMetrics = {...db.metrics}, samples = [];
    while (samples.length < 110) {
      const start = performance.now(), cpu = process.cpuUsage(), result = await diagnosticEvidenceStep(db, owner, id, clock), used = process.cpuUsage(cpu);
      samples.push({...result, wallMs: performance.now() - start, cpuMs: (used.user + used.system) / 1000});
      if (result.status === 'finished') break;
      assert.equal(result.status, 'progress');
      assert.equal(await diagnosticEvidenceResult(db, owner, id, clock), null);
    }
    assert.equal(samples.at(-1).status, 'finished');
    const result = await diagnosticEvidenceResult(db, owner, id, clock);
    assert.deepEqual(result, assessValuationEvidence(input));
    assert.equal(samples.filter(sample => sample.phase === 'closes' && sample.processed).length, 4);
    assert.equal(samples.filter(sample => sample.phase === 'instruments' && sample.processed).length, count);
    const phases = ['closes', 'instruments', 'finalize'].map(phase => ({phase, cpuMs: sampleSummary(samples.filter(sample => sample.phase === phase).map(sample => sample.cpuMs))}));
    runs.push({instruments: count, steps: samples.length, maxCloseConversionsPerStep: Math.max(...samples.map(sample => sample.closeConversions)), maxInstrumentsPerStep: Math.max(...samples.filter(sample => sample.phase === 'instruments').map(sample => sample.processed)), resultMatchesOriginal: true, stagingMetrics: stagedMetrics, totalMetricsIncludingVisibilityChecks: {...db.metrics}, phases, samples});
  } finally {db.close();}
}
const report = {version: 'backend v0.3.6 local shard prototype', measuredAt: new Date().toISOString(), runtime: {name: 'Node.js and local SQLite', node: process.version, architecture: process.arch}, syntheticOnly: true, cloudRequests: 0, productionAlgorithmChanged: false, cloudCpuMeasured: false, freeBudgetApproved: false, sourceHashes: {gate: hash('market-evidence.mjs'), validation: hash('market-validation.mjs'), preparedGate: hash('diagnostics/prepared-evidence.mjs')}, limitations: 'Proof of a durable seam only, not a production migration. Mock staging uploads the full fixture outside measured step calls and is not yet bounded ingestion. Metadata limited to 24KB, each stored input to 12KB, lists to 50; step reads metadata and at most one instrument. Final aggregation is SQL over all up-to-50 results, not constant database work; local statement/changed-row counts exclude index charges and are not D1 billing. Node process CPU includes instrumentation and SQLite, not Cloudflare CPU. One Node process keeps module caches across six runs; no cold-isolate or cloud peak-fix claim. Version labels model ledger/approval/evidence epochs but actual invalidation producers and authentication are not integrated. New diagnostic tables only; no gt_* tables or live accounts.', runs};
writeFileSync(new URL('../market-shards-local-v0.3.6.json', import.meta.url), JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify({runs: runs.map(run => ({instruments: run.instruments, steps: run.steps, maxCloseConversionsPerStep: run.maxCloseConversionsPerStep, maxInstrumentsPerStep: run.maxInstrumentsPerStep, phases: run.phases, localStatements: run.totalMetricsIncludingVisibilityChecks})), cloudCpuMeasured: false, freeBudgetApproved: false}, null, 2));
