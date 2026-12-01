import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {localDiagnosticDatabase} from '../diagnostics/local-sqlite.mjs';
import {mockMarketEvidence} from '../market-validation.mjs';
import * as upload from '../diagnostics/evidence-upload.mjs';
import {diagnosticEvidenceStep, invalidateDiagnosticEvidence} from '../diagnostics/evidence-shards.mjs';
import {profileUploadDatabase} from '../diagnostics/upload-io-profile.mjs';
import {assembleBatchedUpload} from '../diagnostics/assembly-batch.mjs';
import {assemblyReturnBoundaryFixture} from '../diagnostics/assembly-return-fixtures.mjs';

const schema = readFileSync(new URL('../diagnostics/shard-schema.sql', import.meta.url), 'utf8');
const owner = 'fixture-alice', clock = 1000000;
const referenceMode = process.env.ASSEMBLY_PAIR_REFERENCE;
const assemble = referenceMode === 'triple' ? assembleBatchedUpload : referenceMode === 'baseline' ? undefined : (await import('../diagnostics/assembly-pair.mjs')).assemblePairedUpload;

async function stage(database, input = mockMarketEvidence(5)) {
  const packed = await upload.packDiagnosticUpload(input);
  const {id} = await upload.beginDiagnosticUpload(database, owner, 'fixture', packed.header, 'version', clock);
  for (const part of packed.parts) assert.equal((await upload.appendDiagnosticUpload(database, owner, id, part, clock)).status, 'accepted');
  assert.equal((await upload.sealDiagnosticUpload(database, owner, id, clock)).status, 'sealed');
  return id;
}

test('pair IO budget keeps original SQL and at most two SELECTs per batch with fewer SDK calls', async () => {
  const raw = localDiagnosticDatabase(); raw.exec(schema);
  try {
    const id = await stage(raw), measured = profileUploadDatabase(raw);
    assert.equal((await diagnosticEvidenceStep(measured.database, owner, id, clock, {assemble})).processed, 1);
    assert.ok(measured.profile.sdkCalls <= 6, 'assembly SDK calls: ' + measured.profile.sdkCalls);
    assert.equal(measured.profile.sqlStatements, 8);
    const batches = measured.profile.calls.filter(call => call.operation === 'batch' && call.statements.every(entry => entry.verb === 'SELECT'));
    assert.ok(batches.length > 0);
    assert.ok(batches.every(call => call.statements.length <= 2), 'read batch width: ' + Math.max(...batches.map(call => call.statements.length)));
  } finally {raw.close();}
});

async function measure(input, selectedAssembler) {
  const raw = localDiagnosticDatabase(); raw.exec(schema);
  try {
    const id = await stage(raw, input), queries = [];
    const traced = {prepare(sql) {return {bind(...values) {
      if (sql.startsWith('SELECT')) queries.push(JSON.stringify({sql, values: values.map(value => value === id ? 'fixture-job' : value)}));
      return raw.prepare(sql).bind(...values);
    }};}, batch: raw.batch};
    const measured = profileUploadDatabase(traced);
    assert.equal((await diagnosticEvidenceStep(measured.database, owner, id, clock, {assemble: selectedAssembler})).processed, 1);
    return {profile: measured.profile, queries: queries.sort(), payload: raw.prepare('SELECT payload FROM diag_inputs WHERE job=? AND ordinal=0').bind(id).first().payload};
  } finally {raw.close();}
}

test('pair preserves exact SELECTs, parameters, payload and row totals in ordinary and near-limit fixtures', async context => {
  const fixtures = [{input: mockMarketEvidence(5), variant: 'ordinary'}, await assemblyReturnBoundaryFixture(false), await assemblyReturnBoundaryFixture(true)];
  for (const fixture of fixtures) {
    const original = await measure(fixture.input), triple = await measure(fixture.input, assembleBatchedUpload), paired = await measure(fixture.input, assemble);
    assert.deepEqual(paired.queries, original.queries);
    assert.equal(paired.payload, original.payload);
    assert.equal(paired.payload, triple.payload);
    const rows = measured => measured.profile.calls.reduce((sum, call) => sum + call.rowJsonBytes, 0);
    assert.equal(rows(paired), rows(original));
    assert.ok(paired.profile.sdkCalls < original.profile.sdkCalls);
    assert.equal(paired.profile.sdkCalls, fixture.variant === 'ordinary' ? 6 : 5);
    const peak = measured => Math.max(...measured.profile.calls.filter(call => call.statements.every(entry => entry.verb === 'SELECT' && entry.table === 'diag_records')).map(call => call.rowJsonBytes));
    assert.ok(peak(paired) <= peak(triple));
    context.diagnostic(JSON.stringify({modelOnly: true, variant: fixture.variant, baselineRowPeak: peak(original), tripleRowPeak: peak(triple), pairRowPeak: peak(paired), assembledBytes: new TextEncoder().encode(paired.payload).byteLength}));
  }
});

function intercept(database, onBatch) {
  const reads = new WeakSet();
  return {prepare(sql) {return {bind(...values) {
    const query = database.prepare(sql).bind(...values);
    if (sql.startsWith('SELECT')) reads.add(query);
    return query;
  }};}, batch(queries) {return onBatch(queries, queries.every(query => reads.has(query)));}};
}

test('pair read failure, missing/failed result and later write failure leave cursor and inputs unchanged', async () => {
  for (const fault of ['read-failure', 'missing-result', 'failed-result', 'write-failure']) {
    const raw = localDiagnosticDatabase(); raw.exec(schema);
    try {
      const id = await stage(raw);
      const broken = intercept(raw, (queries, readBatch) => {
        if (readBatch) {
          if (fault === 'read-failure') throw Error('Synthetic pair read failure');
          const results = raw.batch(queries);
          if (fault === 'missing-result') return results.slice(0, -1);
          if (fault === 'failed-result') return results.map(result => ({...result, success: false}));
          return results;
        }
        return raw.batch([...queries, raw.prepare('INSERT INTO diag_absent VALUES(1)')]);
      });
      await assert.rejects(diagnosticEvidenceStep(broken, owner, id, clock, {assemble}));
      assert.equal((await upload.diagnosticUploadState(raw, owner, id, clock)).cursor, 0);
      assert.equal(raw.prepare('SELECT count(*) count FROM diag_inputs WHERE job=?').bind(id).first().count, 0);
    } finally {raw.close();}
  }
});

test('pair reads do not replace the original cursor and revision CAS guards', async () => {
  for (const change of ['cursor', 'revision']) {
    const raw = localDiagnosticDatabase(); raw.exec(schema);
    try {
      const id = await stage(raw);
      const racing = intercept(raw, async (queries, readBatch) => {
        const results = raw.batch(queries);
        if (readBatch) {
          if (change === 'cursor') await diagnosticEvidenceStep(raw, owner, id, clock);
          else await invalidateDiagnosticEvidence(raw, owner, '2026-11-24', 'changed');
        }
        return results;
      });
      assert.equal((await diagnosticEvidenceStep(racing, owner, id, clock, {assemble})).status, 'conflict');
      assert.equal(raw.prepare('SELECT count(*) count FROM diag_inputs WHERE job=?').bind(id).first().count, change === 'cursor' ? 1 : 0);
    } finally {raw.close();}
  }
});

test('selected session parse failure occurs before any price/action read batch', async () => {
  for (const specific of [false, true]) {
    const raw = localDiagnosticDatabase(); raw.exec(schema);
    try {
      const input = mockMarketEvidence(5);
      if (specific) input.sessions.push({...input.sessions[0], tc: input.instruments[0].tc});
      const id = await stage(raw, input);
      raw.prepare("UPDATE diag_records SET payload='{' WHERE job=? AND kind='sessions' AND ordinal=?").bind(id, specific ? input.sessions.length - 1 : 0).run();
      let batches = 0;
      const tracked = intercept(raw, queries => {batches++; return raw.batch(queries);});
      await assert.rejects(diagnosticEvidenceStep(tracked, owner, id, clock, {assemble}), SyntaxError);
      assert.equal(batches, 0);
      assert.equal((await upload.diagnosticUploadState(raw, owner, id, clock)).cursor, 0);
    } finally {raw.close();}
  }
});
