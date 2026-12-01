import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {localDiagnosticDatabase} from '../diagnostics/local-sqlite.mjs';
import {mockMarketEvidence} from '../market-validation.mjs';
import * as upload from '../diagnostics/evidence-upload.mjs';
import {diagnosticEvidenceStep, invalidateDiagnosticEvidence} from '../diagnostics/evidence-shards.mjs';
import {profileUploadDatabase, utf8JsonBytes} from '../diagnostics/upload-io-profile.mjs';
import {assembleBatchedUpload} from '../diagnostics/assembly-batch.mjs';
import {meteredDatabase} from '../diagnostics/upload-cloud.mjs';

const schema = readFileSync(new URL('../diagnostics/shard-schema.sql', import.meta.url), 'utf8');
const owner = 'fixture-alice', clock = 1000000;
const baseline = process.env.ASSEMBLY_BATCH_BASELINE === '1';

async function stage(raw, specific = false, input = mockMarketEvidence(5)) {
  if (specific) input.sessions.push({...input.sessions[0], tc: input.instruments[0].tc});
  const packed = await upload.packDiagnosticUpload(input);
  const {id} = await upload.beginDiagnosticUpload(raw, owner, 'fixture', packed.header, 'version', clock);
  for (const part of packed.parts) assert.equal((await upload.appendDiagnosticUpload(raw, owner, id, part, clock)).status, 'accepted');
  assert.equal((await upload.sealDiagnosticUpload(raw, owner, id, clock)).status, 'sealed');
  return id;
}

async function measure(specific, assemble, input) {
  const raw = localDiagnosticDatabase(); raw.exec(schema);
  try {
    const id = await stage(raw, specific, input), queries = [];
    const traced = {prepare(sql) {return {bind(...values) {
      if (sql.startsWith('SELECT')) queries.push({sql, values: values.map(value => value === id ? 'fixture-job' : value)});
      return raw.prepare(sql).bind(...values);
    }};}, batch: raw.batch};
    const measured = profileUploadDatabase(traced);
    assert.equal((await diagnosticEvidenceStep(measured.database, owner, id, clock, assemble ? {assemble} : {})).processed, 1);
    return {profile: measured.profile, queries: queries.map(query => JSON.stringify(query)).sort(), payload: raw.prepare('SELECT payload FROM diag_inputs WHERE job=? AND ordinal=0').bind(id).first().payload};
  } finally {raw.close();}
}

test('assembly batch IO budget reduces SDK calls without extra SQL or returned columns', async () => {
  const assemble = baseline ? null : assembleBatchedUpload;
  for (const specific of [false, true]) {
    const reference = await measure(specific, null), current = await measure(specific, assemble), {profile} = current;
    assert.ok(profile.sdkCalls <= (specific ? 4 : 5), 'assembly SDK calls: ' + profile.sdkCalls);
    assert.equal(profile.sqlStatements, specific ? 7 : 8);
    assert.deepEqual(current.queries, reference.queries);
    assert.equal(current.payload, reference.payload);
    const reads = value => value.calls.flatMap(call => call.statements).filter(entry => entry.verb === 'SELECT').map(({sdkJsonBytes, ...entry}) => JSON.stringify(entry)).sort();
    assert.deepEqual(reads(profile), reads(reference.profile));
  }
});

test('padded specific duplicate batches retain byte guards but expose a separate large SDK return boundary', async context => {
  for (const character of ['汉', '\\']) {
    const input = mockMarketEvidence(5);
    input.sessions.push({...input.sessions[0], tc: input.instruments[0].tc}, {...input.sessions[0], tc: input.instruments[0].tc});
    for (const name of ['prices', 'actionChecks']) input[name].push({...input[name][0]});
    for (const name of ['sessions', 'prices', 'actionChecks', 'instruments']) input[name] = input[name].map(record => {
      const row = {...record, diagnosticPadding: ''};
      const remaining = 3800 - utf8JsonBytes(row), width = utf8JsonBytes(character) - 2;
      row.diagnosticPadding = character.repeat(Math.floor(remaining / width)) + 'x'.repeat(remaining % width);
      assert.equal(utf8JsonBytes(row), 3800); return row;
    });
    const reference = await measure(false, null, input), candidate = await measure(false, assembleBatchedUpload, input);
    assert.deepEqual(candidate.queries, reference.queries);
    assert.equal(candidate.payload, reference.payload);
    assert.ok(new TextEncoder().encode(candidate.payload).byteLength <= upload.uploadBounds.assembledBytes);
    const reads = profile => profile.calls.filter(call => call.statements.every(entry => entry.verb === 'SELECT' && entry.table === 'diag_records'));
    const peak = profile => Math.max(...reads(profile).map(call => call.rowJsonBytes));
    assert.ok(peak(candidate.profile) > peak(reference.profile));
    if (character === '\\') assert.ok(peak(candidate.profile) > 32000);
    context.diagnostic(JSON.stringify({model: 'Node SQLite, not native D1 or cloud CPU', variant: character === '汉' ? 'UTF8-specific-duplicates' : 'escaped-specific-duplicates', previousSdkReadRowPeak: peak(reference.profile), batchSdkReadRowPeak: peak(candidate.profile), assemblyBytes: new TextEncoder().encode(candidate.payload).byteLength}));
  }
});

test('read-batch failures and incomplete SDK results cannot write a partial assembly', async () => {
  for (const failure of ['throw', 'missing-result', 'failed-result']) {
    const raw = localDiagnosticDatabase(); raw.exec(schema);
    try {
      const id = await stage(raw);
      const broken = {prepare: raw.prepare, batch(queries) {
        if (queries.length === 3) {
          if (failure === 'throw') throw Error('Synthetic read failure');
          const results = raw.batch(queries);
          return failure === 'missing-result' ? results.slice(0, -1) : results.map(result => ({...result, success: false}));
        }
        return raw.batch(queries);
      }};
      await assert.rejects(diagnosticEvidenceStep(broken, owner, id, clock, {assemble: assembleBatchedUpload}), /Synthetic read failure|Incomplete diagnostic read batch/);
      assert.equal((await upload.diagnosticUploadState(raw, owner, id, clock)).cursor, 0);
      assert.equal(raw.prepare('SELECT count(*) count FROM diag_inputs WHERE job=?').bind(id).first().count, 0);
    } finally {raw.close();}
  }
});

test('a competing step or revision change after the read batch still fails the original CAS', async () => {
  for (const change of ['cursor', 'revision']) {
    const raw = localDiagnosticDatabase(); raw.exec(schema);
    try {
      const id = await stage(raw);
      const racing = {prepare: raw.prepare, async batch(queries) {
        const results = raw.batch(queries);
        if (queries.length === 3) {
          if (change === 'cursor') await diagnosticEvidenceStep(raw, owner, id, clock);
          else await invalidateDiagnosticEvidence(raw, owner, '2026-11-24', 'changed');
        }
        return results;
      }};
      assert.equal((await diagnosticEvidenceStep(racing, owner, id, clock, {assemble: assembleBatchedUpload})).status, 'conflict');
      assert.equal(raw.prepare('SELECT count(*) count FROM diag_inputs WHERE job=?').bind(id).first().count, change === 'cursor' ? 1 : 0);
    } finally {raw.close();}
  }
});

test('commit-batch failure rolls back the cursor and input after all assembly reads have succeeded', async () => {
  const raw = localDiagnosticDatabase(); raw.exec(schema);
  try {
    const id = await stage(raw);
    let readCompleted = false;
    const broken = {prepare: raw.prepare, batch(queries) {
      if (queries.length === 3) {readCompleted = true; return raw.batch(queries);}
      return raw.batch([...queries, raw.prepare('INSERT INTO diag_absent VALUES(1)')]);
    }};
    await assert.rejects(diagnosticEvidenceStep(broken, owner, id, clock, {assemble: assembleBatchedUpload}));
    assert.equal(readCompleted, true);
    assert.equal((await upload.diagnosticUploadState(raw, owner, id, clock)).cursor, 0);
    assert.equal(raw.prepare('SELECT count(*) count FROM diag_inputs WHERE job=?').bind(id).first().count, 0);
  } finally {raw.close();}
});

test('historical cloud database.queries counts SQL result entries, not batch SDK invocations', async () => {
  const result = {results: [], meta: {rows_read: 0, rows_written: 0}};
  const raw = {prepare() {return {bind() {return this;}};}, async batch(queries) {return queries.map(() => result);}};
  const profiled = profileUploadDatabase(raw), metered = meteredDatabase(profiled.database);
  await metered.database.batch([0, 1, 2].map(() => metered.database.prepare('SELECT payload FROM diag_records').bind('fixture')));
  assert.equal(profiled.profile.sdkCalls, 1);
  assert.equal(profiled.profile.sqlStatements, 3);
  assert.equal(metered.metrics.queries, 3);
});
