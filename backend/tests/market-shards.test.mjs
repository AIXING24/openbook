import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, writeFileSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {preparedEvidenceGate} from '../diagnostics/prepared-evidence.mjs';
import {localDiagnosticDatabase} from '../diagnostics/local-sqlite.mjs';
import {stageDiagnosticEvidence, diagnosticEvidenceStep, diagnosticEvidenceResult, invalidateDiagnosticEvidence} from '../diagnostics/evidence-shards.mjs';
import {assessValuationEvidence, marketCloseAt} from '../market-evidence.mjs';
import {mockMarketEvidence} from '../market-validation.mjs';
import {gateCases} from '../diagnostics/gate-cases.mjs';

const schema = readFileSync(new URL('../diagnostics/shard-schema.sql', import.meta.url), 'utf8');
const account = 'fixture-alice', clock = 1000000;
function setup() {const db = localDiagnosticDatabase(); db.exec(schema); return db;}
async function finish(db, owner, id) {
  const steps = [];
  for (let attempt = 0; attempt < 110; attempt++) {
    const step = await diagnosticEvidenceStep(db, owner, id, clock);
    steps.push(step);
    if (step.status === 'finished') return {steps, result: await diagnosticEvidenceResult(db, owner, id, clock)};
    assert.equal(step.status, 'progress');
    assert.ok(step.processed <= 1);
    assert.ok(step.closeConversions <= 1);
  }
  throw Error('Local shards did not complete');
}

test('prepared diagnostic changes only the resolver seam and the external seen set, not validation branches', () => {
  const original = readFileSync(new URL('../market-evidence.mjs', import.meta.url), 'utf8').split('export function assessValuationEvidence')[1].trim();
  const prepared = readFileSync(new URL('../diagnostics/prepared-evidence.mjs', import.meta.url), 'utf8').split('return function assessValuationEvidence')[1].trim();
  assert.equal(prepared, original.replace('  const seen=new Set();\n', '').replace('marketCloseAt(session.priceDate,mkt,session.closeTime)', 'resolveClose(session.priceDate,mkt,session.closeTime)').replace(/\}\s*$/, '};\n}'));
});

test('prepared whole-gate preserves every fixed and seeded result, exception, issue order and input', () => {
  for (const entry of gateCases()) {
    const before = structuredClone(entry.input);
    const outcome = evaluate => {try {return {result: evaluate(entry.input)};} catch (error) {return {error: error.name, message: error.message};}};
    assert.deepEqual(outcome(preparedEvidenceGate(marketCloseAt)), outcome(assessValuationEvidence), entry.name);
    assert.deepEqual(entry.input, before);
  }
});

test('every stageable fixed or seeded JSON case also matches across durable SQL shard boundaries', async () => {
  let compared = 0, rejected = 0;
  for (const entry of gateCases()) {
    const db = setup();
    try {
      let id;
      try {id = await stageDiagnosticEvidence(db, account, entry.input, entry.name, clock);} catch (error) {
        assert.ok(['Unsupported local evidence shape', 'Local prototype evidence exceeds bound'].includes(error.message), entry.name + ': unexpected staging error');
        rejected++; continue;
      }
      const expected = assessValuationEvidence(entry.input);
      assert.deepEqual((await finish(db, account, id)).result, expected, entry.name);
      compared++;
    } finally {db.close();}
  }
  assert.ok(compared >= 400, 'Too few cases crossed the real shard seam');
  assert.equal(compared + rejected, gateCases().length);
  writeFileSync(new URL('../market-shards-differential-local-v0.3.6.json', import.meta.url), JSON.stringify({version: 'backend v0.3.6 local shard differential', checkedAt: new Date().toISOString(), totalCases: compared + rejected, comparedThroughSqlShards: compared, rejectedOutsidePrototypeShapeOrSize: rejected, matchedResultsAndIssueOrder: true, syntheticOnly: true, cloudRequests: 0, cloudCpuMeasured: false, freeBudgetApproved: false}, null, 2) + '\n');
});

test('five and fifty instruments stage one exact close key then one instrument per durable call', async () => {
  const db = setup();
  try {
    for (const count of [5, 50]) {
      const input = mockMarketEvidence(count), id = await stageDiagnosticEvidence(db, account, input, 'ledger1/approval1/source' + count, clock);
      assert.equal(await diagnosticEvidenceResult(db, account, id, clock), null);
      const {result, steps} = await finish(db, account, id);
      assert.deepEqual(result, assessValuationEvidence(input));
      assert.equal(steps.filter(step => step.phase === 'closes' && step.processed).length, 4);
      assert.equal(steps.filter(step => step.phase === 'instruments' && step.processed).length, count);
      assert.equal(steps.length, count + 7);
      assert.deepEqual(await diagnosticEvidenceStep(db, account, id, clock), {status: 'already-finished'});
    }
  } finally {db.close();}
});

test('missing prices, provider approvals, finality, FX, actions and duplicate symbols retain pending and issue order', async () => {
  const mutations = [
    input => {input.prices.pop();},
    input => {input.prices[0].status = 'provisional';},
    input => {input.prices[0].closeAt += 3600000;},
    input => {input.approvedProviders['isolated-fixture'] = false;},
    input => {input.approvedProviders['ecb-reference'] = false;},
    input => {input.fx.rates.USD = -1;},
    input => {input.fxDate = '2026-11-25';},
    input => {input.actionChecks[0].unresolved = true;},
    input => {input.instruments[4] = {...input.instruments[0]};},
    input => {input.instruments[0] = null;},
    input => {input.sessions[0].closeTime = '15:30';},
    input => {input.sessions[1].closeMechanism = 'unknown';},
    input => {input.dateBasis = 'legacy'; input.now = Date.parse('2026-11-24T22:00:00Z'); input.fx.rates.USD = -1; input.prices[0].status = 'provisional';},
    input => {input.sessions.push({...input.sessions[0]});},
    input => {input.prices.push({...input.prices[0]});},
    input => {input.actionChecks.push({...input.actionChecks[0]});},
  ];
  const db = setup();
  try {
    for (const [index, mutate] of mutations.entries()) {
      const input = mockMarketEvidence(5); mutate(input);
      const expected = assessValuationEvidence(input);
      const id = await stageDiagnosticEvidence(db, account, input, 'case' + index, clock);
      assert.deepEqual((await finish(db, account, id)).result, expected, 'mutation ' + index);
      assert.equal(expected.status, 'pending');
    }
  } finally {db.close();}
});

test('partial work survives closing and reopening SQLite without publishing intermediate prices', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'gaintrace-shards-')), filename = join(folder, 'diagnostic.sqlite');
  let db = localDiagnosticDatabase(filename);
  try {
    db.exec(schema);
    const input = mockMarketEvidence(50), id = await stageDiagnosticEvidence(db, account, input, 'resume', clock);
    for (let step = 0; step < 11; step++) await diagnosticEvidenceStep(db, account, id, clock);
    assert.equal(await diagnosticEvidenceResult(db, account, id, clock), null);
    const before = db.prepare('SELECT phase,cursor FROM diag_jobs WHERE id=?').bind(id).first();
    db.close(); db = localDiagnosticDatabase(filename);
    assert.deepEqual(db.prepare('SELECT phase,cursor FROM diag_jobs WHERE id=?').bind(id).first(), before);
    assert.deepEqual((await finish(db, account, id)).result, assessValuationEvidence(input));
  } finally {db.close(); rmSync(folder, {recursive: true, force: true});}
});

test('racing callers use the same CAS for the checkpoint and output, so one cannot publish twice', async () => {
  const db = setup();
  try {
    const id = await stageDiagnosticEvidence(db, account, mockMarketEvidence(5), 'race', clock);
    const outer = await diagnosticEvidenceStep(db, account, id, clock, {beforeCommit: async () => assert.equal((await diagnosticEvidenceStep(db, account, id, clock)).status, 'progress')});
    assert.equal(outer.status, 'conflict');
    assert.equal(db.prepare('SELECT cursor FROM diag_jobs WHERE id=?').bind(id).first().cursor, 1);
    assert.equal(db.prepare("SELECT count(*) total FROM diag_closes WHERE job=? AND state='resolved'").bind(id).first().total, 1);
    assert.deepEqual((await finish(db, account, id)).result, assessValuationEvidence(mockMarketEvidence(5)));
  } finally {db.close();}
});

test('a failed SQL batch rolls back both the cursor and close proof, then retry succeeds', async () => {
  const db = setup();
  try {
    const id = await stageDiagnosticEvidence(db, account, mockMarketEvidence(5), 'failure', clock);
    const failing = {prepare: db.prepare, batch: queries => db.batch([...queries, db.prepare('INSERT INTO diag_missing_table VALUES(1)')])};
    await assert.rejects(diagnosticEvidenceStep(failing, account, id, clock));
    assert.equal(db.prepare('SELECT cursor FROM diag_jobs WHERE id=?').bind(id).first().cursor, 0);
    assert.equal(db.prepare("SELECT count(*) total FROM diag_closes WHERE job=? AND state='resolved'").bind(id).first().total, 0);
    assert.equal((await diagnosticEvidenceStep(db, account, id, clock)).status, 'progress');
  } finally {db.close();}
});

test('account, date, version and expiry fence partial and finished candidates without changing other accounts', async () => {
  const db = setup();
  try {
    const id = await stageDiagnosticEvidence(db, account, mockMarketEvidence(5), 'ledger1/approval1/source1', clock);
    assert.deepEqual(await diagnosticEvidenceStep(db, 'fixture-bob', id, clock), {status: 'not-found'});
    assert.equal(await diagnosticEvidenceResult(db, 'fixture-bob', id, clock), null);
    await diagnosticEvidenceStep(db, account, id, clock, {beforeCommit: () => invalidateDiagnosticEvidence(db, account, '2026-11-24', 'ledger1/approval2/source1')});
    assert.equal(db.prepare('SELECT cursor FROM diag_jobs WHERE id=?').bind(id).first().cursor, 0);
    assert.deepEqual(await diagnosticEvidenceStep(db, account, id, clock), {status: 'revision-changed'});
    const fresh = await stageDiagnosticEvidence(db, account, mockMarketEvidence(5), 'ledger2/approval2/source2', clock);
    await finish(db, account, fresh);
    assert.equal(await diagnosticEvidenceResult(db, account, id, clock), null);
    assert.equal(await diagnosticEvidenceResult(db, account, fresh, clock + 600000), null);
    assert.deepEqual(await diagnosticEvidenceStep(db, account, fresh, clock + 600000), {status: 'expired'});
    await invalidateDiagnosticEvidence(db, account, '2026-11-24', 'ledger3/approval2/source2');
    assert.equal(await diagnosticEvidenceResult(db, account, fresh, clock), null);
  } finally {db.close();}
});

test('missing staged rows cannot advance into a publishable result', async () => {
  const db = setup();
  try {
    const id = await stageDiagnosticEvidence(db, account, mockMarketEvidence(5), 'hole', clock);
    db.prepare('DELETE FROM diag_inputs WHERE job=? AND ordinal=0').bind(id).run();
    for (let attempt = 0; attempt < 5; attempt++) await diagnosticEvidenceStep(db, account, id, clock);
    assert.deepEqual(await diagnosticEvidenceStep(db, account, id, clock), {status: 'pending', reason: 'missing-input'});
    assert.equal(await diagnosticEvidenceResult(db, account, id, clock), null);
  } finally {db.close();}
});

test('closed sessions and carried FX retain exact original semantics and separate valuation dates', async () => {
  const db = setup();
  try {
    const original = mockMarketEvidence(5), oldId = await stageDiagnosticEvidence(db, account, original, 'previous-date', clock);
    const carried = structuredClone(original);
    carried.date = '2026-11-25'; carried.now = Date.parse('2026-11-26T00:30:00Z');
    for (const session of carried.sessions) {session.date = carried.date; session.open = false;}
    for (const check of carried.actionChecks) check.throughDate = carried.date;
    const newId = await stageDiagnosticEvidence(db, account, carried, 'next-date', clock);
    assert.deepEqual((await finish(db, account, newId)).result, assessValuationEvidence(carried));
    assert.deepEqual((await finish(db, account, oldId)).result, assessValuationEvidence(original));
    assert.equal((await diagnosticEvidenceResult(db, account, newId, clock)).fx.carriedFromPreviousReferenceDate, true);
    assert.ok((await diagnosticEvidenceResult(db, account, newId, clock)).prices.every(price => price.carriedFromPreviousSession));
  } finally {db.close();}
});

test('incomplete finalization stays recoverable and does not commit a finished checkpoint', async () => {
  const db = setup();
  try {
    const id = await stageDiagnosticEvidence(db, account, mockMarketEvidence(5), 'incomplete', clock);
    for (let attempt = 0; attempt < 11; attempt++) await diagnosticEvidenceStep(db, account, id, clock);
    assert.equal(db.prepare('SELECT phase FROM diag_jobs WHERE id=?').bind(id).first().phase, 'finalize');
    db.prepare('UPDATE diag_inputs SET result=NULL WHERE job=? AND ordinal=0').bind(id).run();
    assert.equal((await diagnosticEvidenceStep(db, account, id, clock)).status, 'conflict');
    assert.equal(db.prepare('SELECT phase FROM diag_jobs WHERE id=?').bind(id).first().phase, 'finalize');
    assert.equal(await diagnosticEvidenceResult(db, account, id, clock), null);
  } finally {db.close();}
});

test('unsupported shapes and oversized snapshots are rejected without leaving a partial job', async () => {
  const db = setup();
  try {
    for (const mutate of [input => {input.sessions = null;}, input => {input.instruments = [];}, input => {input.approvedProviders = null;}, input => {input.sessions[0].sourceUrl = 'https://fixture.invalid/' + 'x'.repeat(25000);}, input => {input.prices[0].sourceUrl = 'https://fixture.invalid/' + 'x'.repeat(13000);}]) {
      const input = mockMarketEvidence(5); mutate(input);
      await assert.rejects(stageDiagnosticEvidence(db, account, input, 'bad', clock));
      assert.equal(db.prepare('SELECT count(*) total FROM diag_jobs').first().total, 0);
    }
  } finally {db.close();}
});

test('recorded shard measurements bound one close and one instrument but cannot approve cloud CPU', () => {
  const report = JSON.parse(readFileSync(new URL('../market-shards-local-v0.3.6.json', import.meta.url), 'utf8'));
  assert.equal(report.runs.length, 6);
  assert.equal(report.cloudRequests, 0);
  assert.equal(report.cloudCpuMeasured, false);
  assert.equal(report.freeBudgetApproved, false);
  for (const run of report.runs) {
    assert.equal(run.steps, run.instruments + 7);
    assert.equal(run.resultMatchesOriginal, true);
    assert.equal(run.maxCloseConversionsPerStep, 1);
    assert.equal(run.maxInstrumentsPerStep, 1);
    assert.equal(run.samples.reduce((total, sample) => total + sample.closeConversions, 0), 4);
    assert.equal(run.samples.filter(sample => sample.phase === 'instruments').reduce((total, sample) => total + sample.processed, 0), run.instruments);
  }
});
