import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {localDiagnosticDatabase} from '../diagnostics/local-sqlite.mjs';
import {mockMarketEvidence} from '../market-validation.mjs';
import * as upload from '../diagnostics/evidence-upload.mjs';
import {diagnosticEvidenceStep, invalidateDiagnosticEvidence} from '../diagnostics/evidence-shards.mjs';
import {profileUploadDatabase} from '../diagnostics/upload-io-profile.mjs';

const baseline = process.env.ASSEMBLY_JOIN_BASELINE === '1';
const step = baseline ? diagnosticEvidenceStep : (await import('../diagnostics/assembly-join.mjs')).joinedAssemblyStep;
const schema = readFileSync(new URL('../diagnostics/shard-schema.sql', import.meta.url), 'utf8');
const account = 'fixture-alice', clock = 1000000;

async function stage(database, input = mockMarketEvidence(5)) {
  const packed = await upload.packDiagnosticUpload(input);
  const {id} = await upload.beginDiagnosticUpload(database, account, 'assembly-join-fixture', packed.header, 'fixture-version', clock);
  for (const part of packed.parts) assert.equal((await upload.appendDiagnosticUpload(database, account, id, part, clock)).status, 'accepted');
  assert.equal((await upload.sealDiagnosticUpload(database, account, id, clock)).status, 'sealed');
  return id;
}

test('joined assembly query budget removes one SDK read without batching related payloads', async () => {
  const raw = localDiagnosticDatabase(); raw.exec(schema);
  try {
    const id = await stage(raw), measured = profileUploadDatabase(raw);
    assert.equal((await step(measured.database, account, id, clock)).processed, 1);
    assert.equal(measured.profile.sdkCalls, 6);
    assert.equal(measured.profile.sqlStatements, 7);
    assert.equal(measured.profile.calls.filter(call => call.operation === 'batch').length, 1);
    assert.equal(measured.profile.calls.at(-1).statements.length, 2);
  } finally {raw.close();}
});

async function run(input, selected = step, mutate = () => {}, options = () => ({})) {
  const raw = localDiagnosticDatabase(); raw.exec(schema);
  try {
    const id = await stage(raw, input); mutate(raw, id);
    const measured = profileUploadDatabase(raw);
    let response, error;
    try {response = await selected(measured.database, account, id, clock, options(raw, id));}
    catch (caught) {error = caught.name;}
    return {response, error, profile: measured.profile,
      job: raw.prepare('SELECT phase,cursor FROM diag_jobs WHERE id=?').bind(id).first(),
      rows: raw.prepare('SELECT ordinal,payload,result FROM diag_inputs WHERE job=? ORDER BY ordinal').bind(id).all().results};
  } finally {raw.close();}
}

test('joined query keeps complete assembled payloads for generic, specific, duplicated and padded evidence', async () => {
  for (const variant of ['generic', 'specific', 'duplicate-specific', 'missing-price', 'padded', 'null-instrument']) {
    const input = mockMarketEvidence(5);
    if (variant.includes('specific')) input.sessions.push({...input.sessions[0], tc: input.instruments[0].tc});
    if (variant === 'duplicate-specific') input.sessions.push({...input.sessions.at(-1)});
    if (variant === 'missing-price') input.prices.shift();
    if (variant === 'padded') input.actionChecks[0].diagnosticPadding = 'x'.repeat(3800);
    const mutate = variant === 'null-instrument' ? (raw, id) => raw.prepare("UPDATE diag_records SET payload='null' WHERE job=? AND kind='instruments' AND ordinal=0").bind(id).run() : () => {};
    const original = await run(input, diagnosticEvidenceStep, mutate, () => ({})), candidate = await run(input, step, mutate, () => ({}));
    for (const key of ['response', 'error', 'job', 'rows']) assert.deepEqual(candidate[key], original[key], variant + ':' + key);
    assert.equal(candidate.profile.sdkCalls, original.profile.sdkCalls - 1);
    assert.equal(candidate.profile.sqlStatements, original.profile.sqlStatements - 1);
  }
});

test('joined query does not bypass malformed selected payload or parse an unused generic session', async () => {
  for (const variant of ['instrument', 'selected-session', 'unused-generic']) {
    const input = mockMarketEvidence(5);
    if (variant === 'unused-generic') input.sessions.push({...input.sessions[0], tc: input.instruments[0].tc});
    const mutate = (raw, id) => raw.prepare("UPDATE diag_records SET payload='{' WHERE job=? AND kind=? AND ordinal=0").bind(id, variant === 'instrument' ? 'instruments' : 'sessions').run();
    const original = await run(input, diagnosticEvidenceStep, mutate, () => ({})), candidate = await run(input, step, mutate, () => ({}));
    for (const key of ['response', 'error', 'job', 'rows']) assert.deepEqual(candidate[key], original[key]);
    assert.equal(candidate.error, variant === 'unused-generic' ? undefined : 'SyntaxError');
  }
});

test('joined query retains cursor/revision conflicts and missing input behavior', async () => {
  for (const variant of ['cursor', 'revision', 'missing-input']) {
    const input = mockMarketEvidence(5);
    const mutate = variant === 'missing-input' ? (raw, id) => raw.prepare("DELETE FROM diag_records WHERE job=? AND kind='instruments' AND ordinal=0").bind(id).run() : () => {};
    const options = (raw, id) => ({beforeCommit: async () => {
      if (variant === 'cursor') await diagnosticEvidenceStep(raw, account, id, clock);
      if (variant === 'revision') await invalidateDiagnosticEvidence(raw, account, input.date, 'changed');
    }});
    const original = await run(input, diagnosticEvidenceStep, mutate, options), candidate = await run(input, step, mutate, options);
    for (const key of ['response', 'error', 'job', 'rows']) assert.deepEqual(candidate[key], original[key]);
    assert.equal(candidate.response.status, variant === 'missing-input' ? 'pending' : 'conflict');
  }
});

test('joined query retains owner and expiry rejection before assembly work', async () => {
  const raw = localDiagnosticDatabase(); raw.exec(schema);
  try {
    const id = await stage(raw);
    assert.deepEqual(await step(raw, 'fixture-bob', id, clock), {status: 'not-found'});
    assert.deepEqual(await step(raw, account, id, clock + 600000), {status: 'expired'});
    assert.equal(raw.prepare('SELECT cursor FROM diag_jobs WHERE id=?').bind(id).first().cursor, 0);
    assert.equal(raw.prepare('SELECT count(*) count FROM diag_inputs WHERE job=?').bind(id).first().count, 0);
  } finally {raw.close();}
});

test('joined read failure and incomplete result cannot advance the cursor', async () => {
  for (const fault of ['read-failure', 'missing-column']) {
    const raw = localDiagnosticDatabase(); raw.exec(schema);
    try {
      const id = await stage(raw);
      const broken = {prepare(sql) {
        if (!sql.includes('r.payload assembly_payload')) return raw.prepare(sql);
        return {bind(...values) {return {first() {
          if (fault === 'read-failure') throw Error('Synthetic joined read failure');
          const row = raw.prepare(sql).bind(...values).first(); delete row.assembly_payload; return row;
        }};}};
      }, batch: queries => raw.batch(queries)};
      await assert.rejects(step(broken, account, id, clock));
      assert.equal(raw.prepare('SELECT cursor FROM diag_jobs WHERE id=?').bind(id).first().cursor, 0);
      assert.equal(raw.prepare('SELECT count(*) count FROM diag_inputs WHERE job=?').bind(id).first().count, 0);
    } finally {raw.close();}
  }
});

test('joined assembly write failure rolls back guard and inserted input together', async () => {
  const raw = localDiagnosticDatabase(); raw.exec(schema);
  try {
    const id = await stage(raw);
    const broken = {prepare: raw.prepare, batch: queries => raw.batch([...queries, raw.prepare('INSERT INTO diag_absent VALUES(1)')])};
    await assert.rejects(step(broken, account, id, clock));
    assert.equal(raw.prepare('SELECT cursor FROM diag_jobs WHERE id=?').bind(id).first().cursor, 0);
    assert.equal(raw.prepare('SELECT count(*) count FROM diag_inputs WHERE job=?').bind(id).first().count, 0);
  } finally {raw.close();}
});
