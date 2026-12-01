import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, mkdtempSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {localDiagnosticDatabase} from '../diagnostics/local-sqlite.mjs';
import * as upload from '../diagnostics/evidence-upload.mjs';
import {diagnosticEvidenceStep, diagnosticEvidenceResult, invalidateDiagnosticEvidence} from '../diagnostics/evidence-shards.mjs';
import {profileUploadDatabase} from '../diagnostics/upload-io-profile.mjs';
import {mockMarketEvidence} from '../market-validation.mjs';
import {paddedUploadFixture} from '../scripts/profile-upload-io.mjs';
import {assessValuationEvidence} from '../market-evidence.mjs';
import {gateCases} from '../diagnostics/gate-cases.mjs';

const baseline = process.env.UPLOAD_CANDIDATE_BASELINE === '1';
const candidates = baseline ? null : await import('../diagnostics/upload-io-candidates.mjs');
const batchCandidate = baseline ? null : await import('../diagnostics/assembly-batch.mjs');
const pairCandidate = baseline ? null : await import('../diagnostics/assembly-pair.mjs');
const independentModes = ['assembly-read', 'assembly-batch', 'assembly-pair', 'state-projection'];
const schema = readFileSync(new URL('../diagnostics/shard-schema.sql', import.meta.url), 'utf8');
const owner = 'fixture-alice', clock = 1000000;
function database(mode, raw) {return mode === 'state-projection' && candidates ? candidates.projectUploadStateDatabase(raw) : raw;}
function step(db, id, mode, options = {}) {return diagnosticEvidenceStep(db, owner, id, clock, {...options, ...(mode === 'assembly-read' && candidates ? {assemble: candidates.assembleCombinedUpload} : {}), ...(mode === 'assembly-batch' && batchCandidate ? {assemble: batchCandidate.assembleBatchedUpload} : {}), ...(mode === 'assembly-pair' && pairCandidate ? {assemble: pairCandidate.assemblePairedUpload} : {})});}
async function stage(db, input, key = 'fixture') {
  const packed = await upload.packDiagnosticUpload(input);
  const {id} = await upload.beginDiagnosticUpload(db, owner, key, packed.header, 'version', clock);
  for (const part of packed.parts) assert.equal((await upload.appendDiagnosticUpload(db, owner, id, part, clock)).status, 'accepted');
  assert.equal((await upload.sealDiagnosticUpload(db, owner, id, clock)).status, 'sealed');
  return {id, packed};
}
async function finish(db, id, mode) {
  for (let iteration = 0; iteration < 160; iteration++) {
    const response = await step(db, id, mode);
    if (response.status === 'finished') return diagnosticEvidenceResult(db, owner, id, clock);
    assert.equal(response.status, 'progress');
  }
  throw Error('Synthetic candidate did not finish');
}

test('assembly IO budget: ordinary instrument requires at most four SDK calls', async () => {
  const raw = localDiagnosticDatabase(); raw.exec(schema);
  try {
    const {id} = await stage(raw, mockMarketEvidence(5));
    const measured = profileUploadDatabase(raw);
    assert.equal((await step(measured.database, id, 'assembly-read')).processed, 1);
    assert.ok(measured.profile.sdkCalls <= 4, 'assembly SDK calls: ' + measured.profile.sdkCalls);
  } finally {raw.close();}
});

test('state IO budget: finished padded result is not fetched by progress query', async () => {
  const raw = localDiagnosticDatabase(); raw.exec(schema);
  try {
    const input = await paddedUploadFixture(50), {id} = await stage(raw, input);
    await finish(raw, id, 'baseline');
    const measured = profileUploadDatabase(raw), db = database('state-projection', measured.database);
    assert.equal((await upload.diagnosticUploadState(db, owner, id, clock)).phase, 'finished');
    const bytes = measured.profile.calls.flatMap(call => call.statements).reduce((sum, entry) => sum + entry.rowJsonBytes, 0);
    assert.ok(bytes < 2000, 'state returned row bytes: ' + bytes);
  } finally {raw.close();}
});

async function evaluate(input, mode) {
  const raw = localDiagnosticDatabase(); raw.exec(schema);
  try {
    const db = database(mode, raw), {id} = await stage(db, input);
    const result = await finish(db, id, mode);
    const assembled = raw.prepare('SELECT payload FROM diag_inputs WHERE job=? ORDER BY ordinal').bind(id).all().results.map(row => row.payload);
    return {result, assembled};
  } finally {raw.close();}
}

test('independent candidates preserve every bounded fixed and seeded gate case and exact assembly', async () => {
  let compared = 0, rejected = 0;
  for (const entry of gateCases()) {
    try {await upload.packDiagnosticUpload(entry.input);} catch {rejected++; continue;}
    const reference = await evaluate(entry.input, 'baseline');
    assert.deepEqual(reference.result, assessValuationEvidence(entry.input), entry.name);
    for (const mode of independentModes) assert.deepEqual(await evaluate(entry.input, mode), reference, mode + ': ' + entry.name);
    compared++;
  }
  assert.ok(compared >= 400);
  assert.equal(compared + rejected, gateCases().length);
});

test('specific precedence, generic fallback, null keys and first-two duplicate ordering are unchanged', async () => {
  const mutations = [
    input => input.sessions.push({...input.sessions[0], tc: input.instruments[0].tc}),
    input => input.sessions.push({...input.sessions[0], tc: input.instruments[0].tc}, {...input.sessions[0], tc: input.instruments[0].tc}),
    input => input.sessions.push({...input.sessions[0], tc: ''}, {...input.sessions[0], tc: 0}),
    input => input.instruments[0].tc = null,
    input => input.instruments[0].tc = 7,
    input => input.instruments[0].tc = '',
    input => input.instruments[0].mkt = null,
    input => input.instruments[0].mkt = 7,
    input => {for (const kind of ['sessions', 'prices', 'actionChecks']) input[kind].push({...input[kind][0], diagnosticOrder: 1}, {...input[kind][0], diagnosticOrder: 2});},
    input => input.sessions.reverse(),
    input => {input.sessions = []; input.prices = []; input.actionChecks = [];}
  ];
  for (const mutate of mutations) {
    const input = mockMarketEvidence(5); mutate(input);
    const reference = await evaluate(input, 'baseline');
    for (const mode of independentModes) assert.deepEqual(await evaluate(input, mode), reference);
  }
});

test('combined reader does not parse unselected generic or third duplicate payloads', async () => {
  for (const mode of ['baseline', 'assembly-read', 'assembly-batch', 'assembly-pair']) {
    const raw = localDiagnosticDatabase(); raw.exec(schema);
    try {
      const input = mockMarketEvidence(5);
      input.sessions.push({...input.sessions[0], tc: input.instruments[0].tc});
      input.prices.push({...input.prices[0]}, {...input.prices[0]});
      const {id} = await stage(raw, input);
      raw.prepare("UPDATE diag_records SET payload='{' WHERE job=? AND ((kind='sessions' AND ordinal=0) OR (kind='prices' AND ordinal=?))").bind(id, input.prices.length - 1).run();
      assert.equal((await step(raw, id, mode)).processed, 1);
      const piece = JSON.parse(raw.prepare('SELECT payload FROM diag_inputs WHERE job=? AND ordinal=0').bind(id).first().payload);
      assert.equal(piece.sessions.length, 1); assert.equal(piece.prices.length, 2);
    } finally {raw.close();}
  }
});

for (const mode of independentModes) {
  test(mode + ' preserves atomic assembly rollback, cursor race and revision invalidation', async () => {
    const raw = localDiagnosticDatabase(); raw.exec(schema);
    try {
      const db = database(mode, raw), {id} = await stage(db, mockMarketEvidence(5));
      const broken = {prepare: db.prepare.bind(db), batch: statements => db.batch([...statements, db.prepare('INSERT INTO diag_absent VALUES(1)')])};
      await assert.rejects(step(broken, id, mode));
      assert.equal((await upload.diagnosticUploadState(db, owner, id, clock)).cursor, 0);
      assert.equal(raw.prepare('SELECT count(*) count FROM diag_inputs WHERE job=?').bind(id).first().count, 0);
      assert.equal((await step(db, id, mode, {beforeCommit: () => step(db, id, mode)})).status, 'conflict');
      assert.equal((await upload.diagnosticUploadState(db, owner, id, clock)).cursor, 1);
      assert.equal(raw.prepare('SELECT count(*) count FROM diag_inputs WHERE job=?').bind(id).first().count, 1);
      assert.equal((await step(db, id, mode, {beforeCommit: () => invalidateDiagnosticEvidence(db, owner, '2026-11-24', 'changed')})).status, 'conflict');
      assert.equal(raw.prepare('SELECT count(*) count FROM diag_inputs WHERE job=?').bind(id).first().count, 1);
      assert.equal(await diagnosticEvidenceResult(db, owner, id, clock), null);
      assert.equal((await upload.diagnosticUploadState(db, owner, id, clock)).status, 'revision-changed');
    } finally {raw.close();}
  });

  test(mode + ' preserves retries, ownership, expiry, upload races and seal protection', async () => {
    const raw = localDiagnosticDatabase(); raw.exec(schema);
    try {
      const db = database(mode, raw), packed = await upload.packDiagnosticUpload(mockMarketEvidence(5));
      const {id} = await upload.beginDiagnosticUpload(db, owner, 'retry', packed.header, 'version', clock);
      assert.equal((await upload.beginDiagnosticUpload(db, owner, 'retry', packed.header, 'version', clock)).id, id);
      const changed = JSON.parse(packed.header); changed.metadata.dateBasis = 'legacy';
      assert.equal((await upload.beginDiagnosticUpload(db, owner, 'retry', JSON.stringify(changed), 'version', clock)).status, 'content-conflict');
      assert.equal((await upload.diagnosticUploadState(db, 'fixture-bob', id, clock)).status, 'not-found');
      assert.equal((await upload.appendDiagnosticUpload(db, 'fixture-bob', id, packed.parts[0], clock)).status, 'not-found');
      assert.equal((await diagnosticEvidenceStep(db, 'fixture-bob', id, clock)).status, 'not-found');
      assert.equal((await upload.sealDiagnosticUpload(db, owner, id, clock)).status, 'upload-incomplete');
      assert.equal((await step(db, id, mode)).status, 'upload-incomplete');
      assert.equal((await upload.appendDiagnosticUpload(db, owner, id, packed.parts[1], clock)).status, 'out-of-order');
      const broken = {prepare: db.prepare.bind(db), batch: statements => db.batch([...statements, db.prepare('INSERT INTO diag_absent VALUES(1)')])};
      await assert.rejects(upload.appendDiagnosticUpload(broken, owner, id, packed.parts[0], clock));
      assert.equal((await upload.diagnosticUploadState(db, owner, id, clock)).accepted, 0);
      assert.equal((await upload.appendDiagnosticUpload(db, owner, id, packed.parts[0], clock, {beforeCommit: () => upload.appendDiagnosticUpload(db, owner, id, packed.parts[0], clock)})).status, 'conflict');
      assert.equal((await upload.appendDiagnosticUpload(db, owner, id, {...packed.parts[0], text: 'null'}, clock)).status, 'content-conflict');
      for (const part of packed.parts.slice(1)) await upload.appendDiagnosticUpload(db, owner, id, part, clock);
      assert.equal((await upload.sealDiagnosticUpload(db, owner, id, clock, {beforeCommit: () => upload.sealDiagnosticUpload(db, owner, id, clock)})).status, 'conflict');
      await finish(db, id, mode);
      assert.equal((await upload.appendDiagnosticUpload(db, owner, id, packed.parts[0], clock)).status, 'duplicate');
      assert.equal((await upload.beginDiagnosticUpload(db, owner, 'retry', JSON.stringify(changed), 'version', clock)).status, 'content-conflict');
      assert.equal((await upload.diagnosticUploadState(db, owner, id, clock + 600000)).status, 'expired');
      assert.equal((await upload.sealDiagnosticUpload(db, owner, id, clock + 600000)).status, 'expired');
      assert.equal((await diagnosticEvidenceStep(db, owner, id, clock + 600000)).status, 'expired');
    } finally {raw.close();}
  });

  test(mode + ' restores file checkpoints without recalculating or exposing partial results', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'gaintrace-io-candidate-')), filename = join(folder, 'fixture.sqlite');
    let raw = localDiagnosticDatabase(filename); raw.exec(schema);
    try {
      let db = database(mode, raw);
      const input = mockMarketEvidence(5), {id, packed} = await stage(db, input);
      await step(db, id, mode);
      const checkpoint = await upload.diagnosticUploadState(db, owner, id, clock);
      raw.close(); raw = localDiagnosticDatabase(filename); db = database(mode, raw);
      assert.deepEqual(await upload.diagnosticUploadState(db, owner, id, clock), checkpoint);
      assert.equal(await diagnosticEvidenceResult(db, owner, id, clock), null);
      assert.equal((await upload.beginDiagnosticUpload(db, owner, 'fixture', packed.header, 'version', clock)).phase, 'assemble');
      assert.deepEqual(await finish(db, id, mode), assessValuationEvidence(input));
    } finally {raw.close(); rmSync(folder, {recursive: true, force: true});}
  });
}

test('independent candidates retain missing assembly and UTF8 size guards before committing', async () => {
  for (const mode of ['baseline', ...independentModes]) {
    const raw = localDiagnosticDatabase(); raw.exec(schema);
    try {
      const db = database(mode, raw), {id} = await stage(db, mockMarketEvidence(5));
      raw.prepare("DELETE FROM diag_records WHERE job=? AND kind='instruments' AND ordinal=0").bind(id).run();
      assert.deepEqual(await step(db, id, mode), {status: 'pending', reason: 'missing-upload-input'});
      const oversized = JSON.stringify({tc: mockMarketEvidence(5).instruments[0].tc, mkt: 'US', diagnosticPadding: '汉'.repeat(10001)});
      raw.prepare("INSERT INTO diag_records(job,sequence,kind,ordinal,payload,generic) VALUES(?,999,'instruments',0,?,0)").bind(id, oversized).run();
      await assert.rejects(step(db, id, mode), /exceeds bound/);
      assert.equal((await upload.diagnosticUploadState(db, owner, id, clock)).cursor, 0);
      assert.equal(raw.prepare('SELECT count(*) count FROM diag_inputs WHERE job=?').bind(id).first().count, 0);
    } finally {raw.close();}
  }
});
