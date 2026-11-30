import assert from 'node:assert/strict';
import {readFileSync, writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {localDiagnosticDatabase} from '../diagnostics/local-sqlite.mjs';
import {beginDiagnosticUpload, appendDiagnosticUpload, sealDiagnosticUpload, packDiagnosticUpload, uploadBounds} from '../diagnostics/evidence-upload.mjs';
import {diagnosticEvidenceStep, diagnosticEvidenceResult} from '../diagnostics/evidence-shards.mjs';
import {mockMarketEvidence} from '../market-validation.mjs';
import {assessValuationEvidence} from '../market-evidence.mjs';
import {originalGateHash, originalValidationHash} from '../diagnostics/runtime-probes.mjs';

for (const [name, expected] of [['market-evidence.mjs', originalGateHash], ['market-validation.mjs', originalValidationHash]]) assert.equal(createHash('sha256').update(readFileSync(new URL('../' + name, import.meta.url))).digest('hex'), expected);
const schema = readFileSync(new URL('../diagnostics/shard-schema.sql', import.meta.url), 'utf8'), runs = [], clock = 1000000, owner = 'fixture-alice';
for (const count of [5, 50, 50, 5, 5, 50]) {
  const db = localDiagnosticDatabase(), input = mockMarketEvidence(count), packed = await packDiagnosticUpload(input), samples = [];
  db.exec(schema);
  async function measure(action, callback, inputBytes = 0) {
    const start = performance.now(), cpu = process.cpuUsage(), before = {...db.metrics};
    const result = await callback(), used = process.cpuUsage(cpu);
    samples.push({action, phase: result.phase ?? null, processed: result.processed ?? 0, closeConversions: result.closeConversions ?? 0, inputBytes, wallMs: performance.now() - start, nodeProcessCpuMs: (used.user + used.system) / 1000, reads: db.metrics.reads - before.reads, writeStatements: db.metrics.writes - before.writes, changedRows: db.metrics.changedRows - before.changedRows});
    return result;
  }
  try {
    const {id} = await measure('begin', () => beginDiagnosticUpload(db, owner, 'fixture', packed.header, 'fixture-version', clock), new TextEncoder().encode(packed.header).byteLength);
    for (const part of packed.parts) assert.equal((await measure('append', () => appendDiagnosticUpload(db, owner, id, part, clock), new TextEncoder().encode(part.text).byteLength)).status, 'accepted');
    assert.equal((await measure('seal', () => sealDiagnosticUpload(db, owner, id, clock))).status, 'sealed');
    let steps = 0;
    while (steps++ < 160) {
      const result = await measure('step', () => diagnosticEvidenceStep(db, owner, id, clock));
      if (result.status === 'finished') break;
      assert.equal(result.status, 'progress');
    }
    assert.ok(steps < 160);
    const result = await measure('result', async () => ({result: await diagnosticEvidenceResult(db, owner, id, clock)}));
    assert.deepEqual(result.result, assessValuationEvidence(input));
    assert.equal(steps, count * 2 + 8);
    runs.push({instruments: count, uploadedRecords: packed.parts.length, processingSteps: steps, fullPathCalls: samples.length, referenceMatches: true, maxProcessedPerStep: Math.max(...samples.map(sample => sample.processed)), sqliteCallCountsNotBilledRows: {...db.metrics}, samples});
  } finally {db.close();}
}
const report = {version: 'backend v0.3.6 local bounded upload', measuredAt: new Date().toISOString(), runtime: {name: 'Node.js and local SQLite', node: process.version, sharedModuleCache: true}, syntheticOnly: true, productionAlgorithmChanged: false, cloudRequests: 0, cloudCpuMeasured: false, freeBudgetApproved: false, includesBeginUploadSealAssemblyGateAndResult: true, clientFixtureConstructionAndPackingExcluded: true, measurementsIncludeInstrumentation: true, queryScansAndIndexWritesNotMeasured: true, bounds: uploadBounds, runs};
writeFileSync(new URL('../market-upload-local-v0.3.6.json', import.meta.url), JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify({runs: runs.length, calls: runs.reduce((sum, run) => sum + run.fullPathCalls, 0), fiveCalls: runs[0].fullPathCalls, fiftyCalls: runs[1].fullPathCalls, maxNodeProcessCpuMs: Math.max(...runs.flatMap(run => run.samples.map(sample => sample.nodeProcessCpuMs))), cloudCpuMeasured: false, freeBudgetApproved: false}));
