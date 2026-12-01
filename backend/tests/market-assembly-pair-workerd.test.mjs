import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {Miniflare, createFetchMock} from 'miniflare';
import {collectAssemblyPairComparison} from '../scripts/compare-assembly-pair.mjs';
import {mockMarketEvidence} from '../market-validation.mjs';
import * as upload from '../diagnostics/evidence-upload.mjs';
import {diagnosticEvidenceStep, invalidateDiagnosticEvidence} from '../diagnostics/evidence-shards.mjs';
import {assemblePairedUpload} from '../diagnostics/assembly-pair.mjs';

test('native Workerd compares baseline, triple and pair including near-limit escaped and specific fixtures', async context => {
  context.diagnostic('Local synthetic Workerd/D1 only, external fetch disabled, no cloud CPU conclusion');
  const report = await collectAssemblyPairComparison({counts: [5, 50]});
  assert.equal(report.complete, true);
  assert.ok(report.reports.every(current => current.runtimeDisposed && current.productionTablesAbsent && current.samples.length > 613));
  assert.deepEqual(report.modes.map(current => current.assemblyMaxSdkCalls), [7, 5, 6]);
  assert.ok(report.modes.every(current => current.assemblyMaxSqlStatements === 8));
  assert.equal(report.boundaries.length, 2);
  assert.equal(report.cloudCpuMeasured, false);
  assert.equal(report.cloudCpuFixProven, false);
  assert.equal(report.theoreticalWireByteLimitProven, false);
});

test('native D1 pair preserves commit rollback and post-read cursor/revision CAS', async context => {
  const fetchMock = createFetchMock(); fetchMock.disableNetConnect();
  const runtime = new Miniflare({modules: true, script: 'export default {fetch() {return new Response("Local synthetic pair checks");}};', compatibilityDate: '2026-08-06', cf: false, host: '127.0.0.1', port: 0, fetchMock, d1Databases: {DB: 'local-assembly-pair-boundaries'}, handleRuntimeStdio(stdout, stderr) {stdout.resume(); stderr.resume();}});
  context.after(() => runtime.dispose());
  const {DB: raw} = await runtime.getBindings();
  await raw.exec(readFileSync(new URL('../diagnostics/shard-schema.sql', import.meta.url), 'utf8'));
  const owner = 'fixture-alice', clock = 1000000;
  for (const change of ['write-failure', 'read-failure', 'cursor', 'revision']) {
    const packed = await upload.packDiagnosticUpload(mockMarketEvidence(5));
    const {id} = await upload.beginDiagnosticUpload(raw, owner, change, packed.header, 'version-' + change, clock);
    for (const part of packed.parts) assert.equal((await upload.appendDiagnosticUpload(raw, owner, id, part, clock)).status, 'accepted');
    assert.equal((await upload.sealDiagnosticUpload(raw, owner, id, clock)).status, 'sealed');
    const reads = new WeakSet();
    let readBatchSeen = false;
    const guarded = {prepare(sql) {return {bind(...values) {
      const query = raw.prepare(sql).bind(...values);
      if (sql.startsWith('SELECT')) reads.add(query);
      return query;
    }};}, async batch(queries) {
      if (queries.every(query => reads.has(query))) {
        readBatchSeen = true;
        if (change === 'read-failure') return raw.batch([...queries, raw.prepare('SELECT * FROM diag_absent')]);
        const results = await raw.batch(queries);
        assert.ok(results.every(result => result.meta.rows_written === 0));
        if (change === 'cursor') await diagnosticEvidenceStep(raw, owner, id, clock);
        if (change === 'revision') await invalidateDiagnosticEvidence(raw, owner, '2026-11-24', 'changed');
        return results;
      }
      if (change === 'write-failure') return raw.batch([...queries, raw.prepare('INSERT INTO diag_absent VALUES(1)')]);
      return raw.batch(queries);
    }};
    if (change.endsWith('failure')) await assert.rejects(diagnosticEvidenceStep(guarded, owner, id, clock, {assemble: assemblePairedUpload}));
    else assert.equal((await diagnosticEvidenceStep(guarded, owner, id, clock, {assemble: assemblePairedUpload})).status, 'conflict');
    assert.equal(readBatchSeen, true);
    assert.equal((await raw.prepare('SELECT cursor FROM diag_jobs WHERE id=?').bind(id).first()).cursor, change === 'cursor' ? 1 : 0);
    assert.equal((await raw.prepare('SELECT count(*) count FROM diag_inputs WHERE job=?').bind(id).first()).count, change === 'cursor' ? 1 : 0);
  }
  assert.equal((await raw.prepare("SELECT count(*) count FROM sqlite_master WHERE type='table' AND name LIKE 'gt_%'").first()).count, 0);
});
