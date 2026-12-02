import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, existsSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {phaseProbePlan, phaseProbeRequests, phaseProbeRequestBody, fixedPhaseResult} from '../diagnostics/phase-probe-plan.mjs';
import {createPhaseProbe} from '../diagnostics/phase-probe-entry.mjs';
import {preparePhaseProbeFixtures, seedPhaseProbe, phaseProbeSqliteDatabase, localPhaseProbeRequest, phaseProbeEnvironment, rehearsePhaseProbe} from '../diagnostics/phase-probe-preparation.mjs';

test('cloud preparation pins a fresh namespace, one worker/database and exactly 40 non-retried attempts', () => {
  assert.equal(phaseProbePlan.prefix, 'market-phase-controls-01');
  assert.equal(phaseProbePlan.workers, 1); assert.equal(phaseProbePlan.databases, 1);
  assert.equal(phaseProbePlan.clientAttemptLimit, 40);
  assert.equal(phaseProbePlan.validRequests + phaseProbePlan.boundaryRequests, 40);
  assert.equal(phaseProbePlan.retryAllowed, false); assert.equal(phaseProbePlan.cronCount, 0);
  const slots = phaseProbeRequests();
  assert.equal(slots.length, 36); assert.equal(new Set(slots.map(slot => slot.sequence)).size, 36);
  for (const mode of phaseProbePlan.modes) for (const padded of [false, true]) assert.equal(slots.filter(slot => slot.mode === mode && slot.padded === padded).length, 3);
  assert.ok(Object.isFrozen(slots));
  for (const size of [false, true]) assert.equal(new TextEncoder().encode(fixedPhaseResult(size)).byteLength, size ? 4096 : 1024);
  for (const sequence of [0, 37, 1.5]) assert.throws(() => phaseProbeRequestBody(sequence));
});

test('36 seeded slots and four boundaries run original phases with exact commit and query budgets', async () => {
  const report = await rehearsePhaseProbe();
  assert.equal(report.complete, true); assert.equal(report.validRequests, 36);
  assert.equal(report.boundaries.length, 4); assert.equal(report.businessJobs, 18);
  assert.equal(report.commitMatchesUnwrappedOriginal, true); assert.equal(report.slotsConsumedOnce, true);
  assert.equal(report.admissionReleased, true); assert.equal(report.nativeWorkerdExecuted, false);
  assert.equal(report.fixtureRowCounts.diag_phase_slots, 36); assert.equal(report.fixtureRowCounts.diag_jobs, 18);
  for (const field of ['cpuMeasured', 'cloudD1BytesMeasured', 'freeBudgetApproved', 'rootCauseEstablished', 'productionChanged', 'cloudResourcesCreated']) assert.equal(report[field], false);
  assert.equal(report.cloudRequests, 0);
  assert.ok(report.calls.every(call => Object.values(call.stages).every(stage => stage.metadataComplete === (stage.sdkCalls === 0))));
  assert.doesNotMatch(JSON.stringify(report), /Bearer |fixture-alice|active_token|claim_token|diagnosticPadding|@qq\.com/);
});

test('authentication, route, size, header and fixed-body failures make no database calls', async () => {
  const now = Date.now(), worker = createPhaseProbe({clock: () => now, onEvent() {}}), env = phaseProbeEnvironment(now);
  const database = {prepare() {throw Error('Database must not be reached');}, batch() {throw Error('Database must not be reached');}};
  const cases = [
    {request: localPhaseProbeRequest(1, {authorized: false}), status: 401},
    {request: localPhaseProbeRequest(1, {path: '/other'}), status: 400},
    {request: localPhaseProbeRequest(1, {body: 'x'.repeat(1025)}), status: 400},
    {request: localPhaseProbeRequest(1, {body: {...phaseProbeRequestBody(1), mode: 'arbitrary'}}), status: 400},
    {request: localPhaseProbeRequest(1, {body: {...phaseProbeRequestBody(1), sequence: 37}}), status: 400},
    {request: localPhaseProbeRequest(1, {body: phaseProbeRequestBody(2)}), status: 400}
  ];
  for (const entry of cases) assert.equal((await worker.fetch(entry.request, {...env, DB: database})).status, entry.status);
  for (const changed of [{PHASE_PROBE_PREFIX: 'market-upload-pair-ab-01'}, {VALIDATION_EXPIRES_AT: new Date(now - 1).toISOString()}, {VALIDATION_STARTED_AT: new Date(now + 1).toISOString()}, {VALIDATION_EXPIRES_AT: new Date(now + 3600000).toISOString()}]) assert.equal((await worker.fetch(localPhaseProbeRequest(1), {...env, ...changed, DB: database})).status, 401);
});

test('UTF8 streaming bounds and malformed text reject before admission', async () => {
  const now = Date.now(), worker = createPhaseProbe({clock: () => now, onEvent() {}}), env = phaseProbeEnvironment(now);
  for (const bytes of [new TextEncoder().encode('汉'.repeat(350)), new Uint8Array([255])]) {
    const request = new Request('https://fixture.invalid/phase-probe', {method: 'POST', headers: {authorization: 'Bearer ' + 'a'.repeat(64), 'x-probe-sequence': '1'}, body: bytes});
    assert.equal((await worker.fetch(request, env)).status, 400);
  }
});

async function seeded() {
  const database = phaseProbeSqliteDatabase(), fixtures = await preparePhaseProbeFixtures();
  await seedPhaseProbe(database, fixtures);
  const now = Date.now(), events = [], worker = createPhaseProbe({clock: () => now, onEvent: value => events.push(value)});
  return {database, fixtures, events, worker, env: {...phaseProbeEnvironment(now), DB: database}};
}

test('a consumed slot cannot run business twice or alter another slot/context', async () => {
  const current = await seeded();
  try {
    const selected = phaseProbeRequests().find(slot => slot.mode === 'upload');
    assert.equal((await current.worker.fetch(localPhaseProbeRequest(selected.sequence), current.env)).status, 200);
    const before = current.database.prepare('SELECT * FROM diag_contexts').first();
    assert.equal((await current.worker.fetch(localPhaseProbeRequest(selected.sequence), current.env)).status, 409);
    assert.deepEqual(current.database.prepare('SELECT * FROM diag_contexts').first(), before);
    assert.equal(current.events.at(-1).stages.business, undefined);
    assert.equal(current.database.prepare('SELECT count(*) total FROM diag_phase_slots WHERE used=1').first().total, 1);
    assert.equal(current.database.prepare('SELECT active_token FROM diag_phase_budget').first().active_token, null);
  } finally {current.database.close();}
});

test('an active lease denies another request without consuming its slot or releasing the existing lease', async () => {
  const current = await seeded();
  try {
    current.database.prepare('UPDATE diag_phase_budget SET active_token=? WHERE id=1').bind('fixture-active-lease').run();
    assert.equal((await current.worker.fetch(localPhaseProbeRequest(1), current.env)).status, 409);
    assert.equal(current.database.prepare('SELECT count(*) total FROM diag_phase_slots WHERE used=1').first().total, 0);
    assert.equal(current.database.prepare('SELECT active_token FROM diag_phase_budget').first().active_token, 'fixture-active-lease');
  } finally {current.database.close();}
});

test('business failure consumes its slot, releases admission and does not turn into a successful retry', async () => {
  const current = await seeded();
  try {
    const selected = phaseProbeRequests().find(slot => slot.mode === 'upload');
    current.database.exec('DROP TABLE diag_records');
    assert.equal((await current.worker.fetch(localPhaseProbeRequest(selected.sequence), current.env)).status, 500);
    assert.equal(current.database.prepare('SELECT active_token FROM diag_phase_budget').first().active_token, null);
    assert.equal((await current.worker.fetch(localPhaseProbeRequest(selected.sequence), current.env)).status, 409);
  } finally {current.database.close();}
});

test('admission SQL failure rolls back consumption and cannot leave a partial lease', async () => {
  const current = await seeded();
  try {
    current.database.exec('DROP TABLE diag_contexts');
    assert.equal((await current.worker.fetch(localPhaseProbeRequest(1), current.env)).status, 500);
    assert.equal(current.database.prepare('SELECT active_token FROM diag_phase_budget').first().active_token, null);
    assert.equal(current.database.prepare('SELECT count(*) total FROM diag_phase_slots WHERE used=1').first().total, 0);
  } finally {current.database.close();}
});

test('preparation never overwrites an existing schema or adopts production tables', async () => {
  const database = phaseProbeSqliteDatabase();
  try {
    const fixtures = await preparePhaseProbeFixtures();
    await seedPhaseProbe(database, fixtures);
    await assert.rejects(() => seedPhaseProbe(database, fixtures));
    assert.equal(database.prepare("SELECT count(*) total FROM sqlite_master WHERE type='table' AND name GLOB 'gt_*'").first().total, 0);
  } finally {database.close();}
});

test('production-shaped tables stop preparation before any diagnostic schema is written', async () => {
  const database = phaseProbeSqliteDatabase();
  try {
    database.exec('CREATE TABLE gt_accounts(id TEXT PRIMARY KEY)');
    await assert.rejects(() => seedPhaseProbe(database, {tables: {}}), /Fresh diagnostic database/);
    assert.equal(database.prepare("SELECT count(*) total FROM sqlite_master WHERE type='table' AND name GLOB 'diag_*'").first().total, 0);
  } finally {database.close();}
});

test('archived preparation preserves exact sources and cannot claim cloud execution', () => {
  const location = new URL('../market-phase-probe-preparation-v0.3.6.json', import.meta.url);
  if (!existsSync(location)) return;
  const report = JSON.parse(readFileSync(location));
  assert.equal(report.complete, true); assert.equal(report.validRequests + report.boundaries.length, 40);
  assert.equal(report.cloudRequests, 0); assert.equal(report.cloudResourcesCreated, false);
  assert.equal(report.nativeEvidence.complete, true); assert.equal(report.nativeEvidence.nativeWorkerdExecuted, true);
  assert.equal(report.nativeEvidence.runtimeDisposed, true); assert.equal(report.nativeEvidence.outboundNetworkDisabled, true);
  for (const [file, digest] of Object.entries(report.sourceHashes)) assert.equal(createHash('sha256').update(readFileSync(new URL('../' + file, import.meta.url))).digest('hex'), digest, file);
});
