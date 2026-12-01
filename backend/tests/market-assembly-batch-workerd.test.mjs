import test from 'node:test';
import assert from 'node:assert/strict';
import {collectAssemblyBatchComparison} from '../scripts/compare-assembly-batch.mjs';
import {readFileSync} from 'node:fs';
import {Miniflare, createFetchMock} from 'miniflare';
import {mockMarketEvidence} from '../market-validation.mjs';
import * as upload from '../diagnostics/evidence-upload.mjs';
import {diagnosticEvidenceStep, invalidateDiagnosticEvidence} from '../diagnostics/evidence-shards.mjs';
import {assembleBatchedUpload} from '../diagnostics/assembly-batch.mjs';

test('native Workerd and D1 batch independent assembly reads with scan evidence and unchanged SQL, writes and outputs', async context => {
  context.diagnostic('Local listeners and synthetic D1 only, external fetch disabled; no cloud CPU claim');
  const report = await collectAssemblyBatchComparison({counts: [5, 50], stress: true});
  assert.equal(report.complete, true);
  assert.equal(report.modes.length, 3);
  assert.ok(report.reports.every(current => current.runtimeDisposed && current.samples.length === 613));
  const [baseline, combined, batched] = report.modes;
  assert.equal(baseline.assemblyMaxSdkCalls, 7);
  assert.equal(combined.assemblyMaxSdkCalls, 4);
  assert.equal(batched.assemblyMaxSdkCalls, 5);
  assert.equal(batched.assemblyMaxSqlStatements, 8);
  assert.ok(batched.assemblyMaxRecordSdkReadRowJsonBytes > baseline.assemblyMaxRecordSdkReadRowJsonBytes);
  assert.equal(report.cloudCpuMeasured, false);
  assert.equal(report.freeBudgetApproved, false);
  assert.equal(report.nativeScanDifferencesRetained, true);
});

test('native D1 retains read order, commit rollback and CAS after a competing read-batch window', async context => {
  const fetchMock = createFetchMock(); fetchMock.disableNetConnect();
  const runtime = new Miniflare({modules: true, script: 'export default {fetch() {return new Response("Local synthetic D1 checks");}};', compatibilityDate: '2026-08-06', cf: false, host: '127.0.0.1', port: 0, fetchMock, d1Databases: {DB: 'local-assembly-batch-boundaries'}, handleRuntimeStdio(stdout, stderr) {stdout.resume(); stderr.resume();}});
  context.after(() => runtime.dispose());
  const {DB: raw} = await runtime.getBindings();
  await raw.exec(readFileSync(new URL('../diagnostics/shard-schema.sql', import.meta.url), 'utf8'));
  const owner = 'fixture-alice', clock = 1000000;
  const ordered = await raw.batch([raw.prepare('SELECT ? value').bind('first'), raw.prepare('SELECT ? value').bind('汉')]);
  assert.deepEqual(ordered.map(result => result.results[0].value), ['first', '汉']);
  assert.ok(ordered.every(result => result.meta.rows_written === 0));
  for (const change of ['write-failure', 'read-failure', 'cursor', 'revision']) {
    const packed = await upload.packDiagnosticUpload(mockMarketEvidence(5));
    const {id} = await upload.beginDiagnosticUpload(raw, owner, change, packed.header, 'version-' + change, clock);
    for (const part of packed.parts) assert.equal((await upload.appendDiagnosticUpload(raw, owner, id, part, clock)).status, 'accepted');
    assert.equal((await upload.sealDiagnosticUpload(raw, owner, id, clock)).status, 'sealed');
    let readBatchSeen = false;
    const guarded = {prepare: raw.prepare.bind(raw), async batch(queries) {
      if (queries.length === 3) {
        readBatchSeen = true;
        if (change === 'read-failure') return raw.batch([...queries, raw.prepare('SELECT * FROM diag_absent')]);
        const results = await raw.batch(queries);
        if (change === 'cursor') await diagnosticEvidenceStep(raw, owner, id, clock);
        if (change === 'revision') await invalidateDiagnosticEvidence(raw, owner, '2026-11-24', 'changed');
        return results;
      }
      if (change === 'write-failure') return raw.batch([...queries, raw.prepare('INSERT INTO diag_absent VALUES(1)')]);
      return raw.batch(queries);
    }};
    if (change.endsWith('failure')) await assert.rejects(diagnosticEvidenceStep(guarded, owner, id, clock, {assemble: assembleBatchedUpload}));
    else assert.equal((await diagnosticEvidenceStep(guarded, owner, id, clock, {assemble: assembleBatchedUpload})).status, 'conflict');
    assert.equal(readBatchSeen, true);
    const job = await raw.prepare('SELECT cursor FROM diag_jobs WHERE id=?').bind(id).first();
    assert.equal(job.cursor, change === 'cursor' ? 1 : 0);
    assert.equal((await raw.prepare('SELECT count(*) count FROM diag_inputs WHERE job=?').bind(id).first()).count, change === 'cursor' ? 1 : 0);
  }
  assert.equal((await raw.prepare("SELECT count(*) count FROM sqlite_master WHERE type='table' AND name LIKE 'gt_%'").first()).count, 0);
});
