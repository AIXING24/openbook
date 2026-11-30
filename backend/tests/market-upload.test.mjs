import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, writeFileSync, mkdtempSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {gateCases} from '../diagnostics/gate-cases.mjs';
import {localDiagnosticDatabase} from '../diagnostics/local-sqlite.mjs';
import * as upload from '../diagnostics/evidence-upload.mjs';
import {mockMarketEvidence} from '../market-validation.mjs';
import {assessValuationEvidence} from '../market-evidence.mjs';
import {diagnosticEvidenceStep, diagnosticEvidenceResult, invalidateDiagnosticEvidence} from '../diagnostics/evidence-shards.mjs';

const schema = readFileSync(new URL('../diagnostics/shard-schema.sql', import.meta.url), 'utf8');
const owner = 'fixture-alice', clock = 1000000;
function setup() {const db = localDiagnosticDatabase(); db.exec(schema); return db;}
async function finish(db, id) {
  for (let step = 0; step < 160; step++) {
    const result = await diagnosticEvidenceStep(db, owner, id, clock);
    assert.ok((result.processed ?? 0) <= 1);
    if (result.status === 'finished') return diagnosticEvidenceResult(db, owner, id, clock);
    assert.equal(result.status, 'progress');
    assert.equal(await diagnosticEvidenceResult(db, owner, id, clock), null);
  }
  throw Error('Upload fixture did not finish');
}

test('bounded upload never exposes or advances unsealed evidence and matches the original after assembly', async () => {
  const db = setup();
  try {
    for (const count of [5, 50]) {
      const input = mockMarketEvidence(count), packed = await upload.packDiagnosticUpload(input);
      const {id} = await upload.beginDiagnosticUpload(db, owner, 'fixture-' + count, packed.header, 'version-1', clock);
      assert.equal((await diagnosticEvidenceStep(db, owner, id, clock)).status, 'upload-incomplete');
      assert.equal((await upload.sealDiagnosticUpload(db, owner, id, clock)).status, 'upload-incomplete');
      for (const part of packed.parts) {
        assert.equal((await upload.appendDiagnosticUpload(db, owner, id, part, clock)).status, 'accepted');
        assert.equal(await diagnosticEvidenceResult(db, owner, id, clock), null);
      }
      assert.equal((await upload.sealDiagnosticUpload(db, owner, id, clock)).status, 'sealed');
      assert.deepEqual(await finish(db, id), assessValuationEvidence(input));
    }
  } finally {db.close();}
});

test('fixed and seeded bounded upload cases preserve reference outcomes and issue order', async () => {
  let compared = 0, rejected = 0;
  for (const entry of gateCases()) {
    let packed;
    try {packed = await upload.packDiagnosticUpload(entry.input);} catch {rejected++; continue;}
    const db = setup();
    try {
      const expected = assessValuationEvidence(entry.input);
      const {id} = await upload.beginDiagnosticUpload(db, owner, 'differential', packed.header, 'version', clock);
      for (const part of packed.parts) assert.equal((await upload.appendDiagnosticUpload(db, owner, id, part, clock)).status, 'accepted');
      assert.equal((await upload.sealDiagnosticUpload(db, owner, id, clock)).status, 'sealed');
      assert.deepEqual(await finish(db, id), expected, entry.name);
      compared++;
    } finally {db.close();}
  }
  assert.ok(compared >= 400);
  assert.equal(compared + rejected, gateCases().length);
  writeFileSync(new URL('../market-upload-differential-local-v0.3.6.json', import.meta.url), JSON.stringify({version: 'backend v0.3.6 bounded upload differential', checkedAt: new Date().toISOString(), syntheticOnly: true, cloudCpuMeasured: false, freeBudgetApproved: false, totalCases: compared + rejected, comparedThroughUploadAndSql: compared, rejectedOutsideBounds: rejected, resultAndIssueOrderMatch: true}, null, 2) + '\n');
});

test('begin and append retries are content-addressed, scoped and strictly ordered', async () => {
  const db = setup();
  try {
    const packed = await upload.packDiagnosticUpload(mockMarketEvidence(5));
    const start = await upload.beginDiagnosticUpload(db, owner, 'retries', packed.header, 'version', clock), id = start.id;
    assert.equal((await upload.beginDiagnosticUpload(db, owner, 'retries', packed.header, 'version', clock)).id, id);
    const changed = JSON.parse(packed.header); changed.metadata.dateBasis = 'legacy';
    assert.equal((await upload.beginDiagnosticUpload(db, owner, 'retries', JSON.stringify(changed), 'version', clock)).status, 'content-conflict');
    assert.equal((await upload.appendDiagnosticUpload(db, owner, id, packed.parts[1], clock)).status, 'out-of-order');
    assert.equal((await upload.appendDiagnosticUpload(db, owner, id, {...packed.parts[0], kind: 'prices'}, clock)).status, 'out-of-order');
    assert.equal((await upload.appendDiagnosticUpload(db, owner, id, packed.parts[0], clock)).status, 'accepted');
    assert.equal((await upload.appendDiagnosticUpload(db, owner, id, packed.parts[0], clock)).status, 'duplicate');
    assert.equal((await upload.appendDiagnosticUpload(db, owner, id, {...packed.parts[0], text: 'null'}, clock)).status, 'content-conflict');
    assert.equal((await upload.appendDiagnosticUpload(db, 'fixture-bob', id, packed.parts[1], clock)).status, 'not-found');
    for (const part of packed.parts.slice(1)) await upload.appendDiagnosticUpload(db, owner, id, part, clock);
    assert.equal((await upload.appendDiagnosticUpload(db, owner, id, {...packed.parts[0], sequence: packed.parts.length}, clock)).status, 'out-of-order');
    await upload.sealDiagnosticUpload(db, owner, id, clock);
    assert.equal((await upload.sealDiagnosticUpload(db, owner, id, clock)).status, 'already-sealed');
    assert.equal((await upload.appendDiagnosticUpload(db, owner, id, packed.parts[0], clock)).status, 'duplicate');
    await finish(db, id);
    assert.equal((await upload.appendDiagnosticUpload(db, owner, id, packed.parts[0], clock)).status, 'duplicate');
  } finally {db.close();}
});

test('upload survives file close/reopen with hash and checkpoint intact', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'gaintrace-upload-')), filename = join(folder, 'fixture.sqlite');
  let db = localDiagnosticDatabase(filename);
  try {
    db.exec(schema);
    const input = mockMarketEvidence(50), packed = await upload.packDiagnosticUpload(input);
    const {id} = await upload.beginDiagnosticUpload(db, owner, 'restart', packed.header, 'version', clock);
    for (const part of packed.parts.slice(0, 17)) await upload.appendDiagnosticUpload(db, owner, id, part, clock);
    const before = await upload.diagnosticUploadState(db, owner, id, clock);
    db.close(); db = localDiagnosticDatabase(filename);
    assert.deepEqual(await upload.diagnosticUploadState(db, owner, id, clock), before);
    assert.equal((await upload.beginDiagnosticUpload(db, owner, 'restart', packed.header, 'version', clock)).accepted, 17);
    for (const part of packed.parts.slice(17)) await upload.appendDiagnosticUpload(db, owner, id, part, clock);
    await upload.sealDiagnosticUpload(db, owner, id, clock);
    for (let step = 0; step < 13; step++) await diagnosticEvidenceStep(db, owner, id, clock);
    db.close(); db = localDiagnosticDatabase(filename);
    assert.deepEqual(await finish(db, id), assessValuationEvidence(input));
  } finally {db.close(); rmSync(folder, {recursive: true, force: true});}
});

test('missing records, root mismatch and missing assembly input cannot expose a candidate', async () => {
  const db = setup();
  try {
    const packed = await upload.packDiagnosticUpload(mockMarketEvidence(5));
    for (const mode of ['hash', 'missing', 'assembly']) {
      const header = JSON.parse(packed.header); if (mode === 'hash') header.root = '0'.repeat(64);
      const {id} = await upload.beginDiagnosticUpload(db, owner, mode, JSON.stringify(header), 'version', clock);
      for (const part of packed.parts) await upload.appendDiagnosticUpload(db, owner, id, part, clock);
      if (mode === 'missing') db.prepare('DELETE FROM diag_records WHERE job=? AND sequence=0').bind(id).run();
      const sealed = await upload.sealDiagnosticUpload(db, owner, id, clock);
      assert.equal(sealed.status, mode === 'hash' ? 'hash-mismatch' : mode === 'missing' ? 'conflict' : 'sealed');
      if (mode === 'assembly') {
        db.prepare("DELETE FROM diag_records WHERE job=? AND kind='instruments' AND ordinal=0").bind(id).run();
        assert.equal((await diagnosticEvidenceStep(db, owner, id, clock)).reason, 'missing-upload-input');
      }
      assert.equal(await diagnosticEvidenceResult(db, owner, id, clock), null);
    }
  } finally {db.close();}
});

test('upload and seal CAS fence races, rollback, expiry and revision changes', async () => {
  const db = setup();
  try {
    const packed = await upload.packDiagnosticUpload(mockMarketEvidence(5));
    let {id} = await upload.beginDiagnosticUpload(db, owner, 'race', packed.header, 'version', clock);
    const broken = {prepare: db.prepare, batch: queries => db.batch([...queries, db.prepare('INSERT INTO diag_absent VALUES(1)')])};
    await assert.rejects(upload.appendDiagnosticUpload(broken, owner, id, packed.parts[0], clock));
    assert.equal((await upload.diagnosticUploadState(db, owner, id, clock)).accepted, 0);
    assert.equal(db.prepare('SELECT count(*) count FROM diag_closes WHERE job=?').bind(id).first().count, 0);
    assert.equal((await upload.appendDiagnosticUpload(db, owner, id, packed.parts[0], clock, {beforeCommit: () => upload.appendDiagnosticUpload(db, owner, id, packed.parts[0], clock)})).status, 'conflict');
    assert.equal((await upload.diagnosticUploadState(db, owner, id, clock)).accepted, 1);
    for (const part of packed.parts.slice(1)) await upload.appendDiagnosticUpload(db, owner, id, part, clock);
    assert.equal((await upload.sealDiagnosticUpload(db, owner, id, clock, {beforeCommit: () => upload.sealDiagnosticUpload(db, owner, id, clock)})).status, 'conflict');
    await finish(db, id);
    await invalidateDiagnosticEvidence(db, owner, '2026-11-24', 'changed');
    assert.equal((await upload.beginDiagnosticUpload(db, owner, 'race', packed.header, 'version', clock)).status, 'revision-changed');
    assert.equal((await upload.appendDiagnosticUpload(db, owner, id, packed.parts[0], clock)).status, 'revision-changed');
    assert.equal(await diagnosticEvidenceResult(db, owner, id, clock), null);
    ({id} = await upload.beginDiagnosticUpload(db, owner, 'expiry', packed.header, 'version', clock));
    assert.equal((await upload.appendDiagnosticUpload(db, owner, id, packed.parts[0], clock + 600000)).status, 'expired');
    assert.equal((await upload.sealDiagnosticUpload(db, owner, id, clock + 600000)).status, 'expired');
    assert.equal((await upload.appendDiagnosticUpload(db, owner, id, packed.parts[0], clock, {beforeCommit: () => invalidateDiagnosticEvidence(db, owner, '2026-11-24', 'changed')})).status, 'conflict');
  } finally {db.close();}
});

test('manifest totals, byte limits and reserved metadata cannot be bypassed across fragments', async () => {
  const db = setup();
  try {
    const packed = await upload.packDiagnosticUpload(mockMarketEvidence(5));
    for (const mutate of [value => value.counts.prices = 51, value => value.counts.instruments = 0, value => value.counts.sessions = -1, value => value.metadata.sessions = [], value => value.metadata.padding = 'x'.repeat(4096)]) {
      const header = JSON.parse(packed.header); mutate(header);
      await assert.rejects(upload.beginDiagnosticUpload(db, owner, 'bad', JSON.stringify(header), 'version', clock));
    }
    assert.equal(db.prepare('SELECT count(*) count FROM diag_jobs').first().count, 0);
    const {id} = await upload.beginDiagnosticUpload(db, owner, 'bound', packed.header, 'version', clock);
    await assert.rejects(upload.appendDiagnosticUpload(db, owner, id, {...packed.parts[0], text: JSON.stringify('中'.repeat(1400))}, clock));
    await assert.rejects(upload.appendDiagnosticUpload(db, owner, id, {...packed.parts[0], text: '{'}, clock));
    assert.equal((await upload.diagnosticUploadState(db, owner, id, clock)).accepted, 0);
  } finally {db.close();}
});

test('assembly checkpoint and indexed evidence commit together and reject a changed context', async () => {
  const db = setup();
  try {
    const packed = await upload.packDiagnosticUpload(mockMarketEvidence(5));
    const {id} = await upload.beginDiagnosticUpload(db, owner, 'assembly-atomic', packed.header, 'version', clock);
    for (const part of packed.parts) await upload.appendDiagnosticUpload(db, owner, id, part, clock);
    await upload.sealDiagnosticUpload(db, owner, id, clock);
    const broken = {prepare: db.prepare, batch: queries => db.batch([...queries, db.prepare('INSERT INTO diag_absent VALUES(1)')])};
    await assert.rejects(diagnosticEvidenceStep(broken, owner, id, clock));
    assert.equal((await upload.diagnosticUploadState(db, owner, id, clock)).cursor, 0);
    assert.equal(db.prepare('SELECT count(*) count FROM diag_inputs WHERE job=?').bind(id).first().count, 0);
    assert.equal((await diagnosticEvidenceStep(db, owner, id, clock, {beforeCommit: () => diagnosticEvidenceStep(db, owner, id, clock)})).status, 'conflict');
    assert.equal((await upload.diagnosticUploadState(db, owner, id, clock)).cursor, 1);
    assert.equal(db.prepare('SELECT count(*) count FROM diag_inputs WHERE job=?').bind(id).first().count, 1);
    assert.equal((await diagnosticEvidenceStep(db, owner, id, clock, {beforeCommit: () => invalidateDiagnosticEvidence(db, owner, '2026-11-24', 'changed')})).status, 'conflict');
    assert.equal(db.prepare('SELECT count(*) count FROM diag_inputs WHERE job=?').bind(id).first().count, 1);
    assert.equal(await diagnosticEvidenceResult(db, owner, id, clock), null);
  } finally {db.close();}
});

test('duplicates spread across the upload and specific calendars preserve the original whole-collection decision', async () => {
  const db = setup();
  try {
    for (const kind of ['prices', 'actionChecks', 'sessions']) {
      const input = mockMarketEvidence(5);
      input[kind].push({...input[kind][0]}, {...input[kind][0]});
      if (kind === 'sessions') input.sessions.push({...input.sessions[0], tc: input.instruments[0].tc});
      const packed = await upload.packDiagnosticUpload(input);
      const {id} = await upload.beginDiagnosticUpload(db, owner, 'cross-' + kind, packed.header, 'version', clock);
      for (const part of packed.parts) await upload.appendDiagnosticUpload(db, owner, id, part, clock);
      await upload.sealDiagnosticUpload(db, owner, id, clock);
      assert.deepEqual(await finish(db, id), assessValuationEvidence(input));
    }
  } finally {db.close();}
});
