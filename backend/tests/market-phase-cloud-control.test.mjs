import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {phaseProbePlan} from '../diagnostics/phase-probe-plan.mjs';
import {assertFreshPhaseCloud, assertPhaseCloudSession, phaseCloudConfig, phaseCloudAttempts, validatedPhaseResponse, runBoundedPhaseClient, phaseCloudLifecycle} from '../diagnostics/phase-probe-cloud-control.mjs';
import {cloudSetupAdapter, curlProbeInput} from '../scripts/cloud-phase-probe-control.mjs';
import {preparePhaseProbeFixtures, seedPhaseProbe, phaseProbeSqliteDatabase} from '../diagnostics/phase-probe-preparation.mjs';

const original = {account_id: 'a'.repeat(32), name: 'gaintrace-batch-validation', d1_databases: [{database_id: '11111111-1111-4111-8111-111111111111'}], triggers: {crons: []}};
const makeSession = () => ({prefix: phaseProbePlan.prefix, account: original.account_id, workerName: phaseProbePlan.workerName, databaseName: phaseProbePlan.databaseName, originalSettingsHash: 'b'.repeat(64), freshIsolation: true, attempts: 0, databaseCreationAttempted: true, workerCreationAttempted: false, databaseId: '22222222-2222-4222-8222-222222222222', validationToken: 'c'.repeat(64), startedAt: new Date(1000).toISOString(), expiresAt: new Date(1000 + phaseProbePlan.lifetimeMs).toISOString()});
const reference = JSON.parse(readFileSync(new URL('../market-phase-probe-preparation-v0.3.6.json', import.meta.url))).nativeEvidence;
function result(selected) {
  return {httpStatus: selected.expectedStatus, elapsedMs: 1, returnedSequence: selected.sequence, returnedMode: selected.mode,
    ok: selected.kind === 'probe', stages: selected.kind === 'probe' ? reference.calls.find(call => call.sequence === selected.sequence).stages : selected.kind === 'consumed-slot' ? {admission: {sdkCalls: 1, sqlStatements: 4, resultRowsJsonBytes: 8, rowsRead: 5, rowsWritten: 2, metadataComplete: true}} : null};
}

test('cloud resource/session guards cannot adopt main, existing targets, expired prefixes or original database IDs', () => {
  const listed = {workers: [{id: original.name}], databases: []};
  assertFreshPhaseCloud(original, [], listed);
  assertPhaseCloudSession(original, makeSession());
  assert.equal(phaseCloudConfig(original, makeSession()).name, phaseProbePlan.workerName);
  assert.deepEqual(phaseCloudConfig(original, makeSession()).triggers.crons, []);
  for (const files of [[phaseProbePlan.prefix + '-failure-v0.3.6.json'], ['.phase-probe-session.local.json']]) assert.throws(() => assertFreshPhaseCloud(original, files, listed));
  assert.throws(() => assertFreshPhaseCloud(original, [], {...listed, workers: [...listed.workers, {id: phaseProbePlan.workerName}]}));
  assert.throws(() => assertFreshPhaseCloud(original, [], {...listed, databases: [{name: phaseProbePlan.databaseName}]}));
  for (const changed of [{databaseId: original.d1_databases[0].database_id}, {prefix: 'market-upload-pair-ab-01'}, {workerName: original.name}, {attempts: 41}, {freshIsolation: false}]) assert.throws(() => assertPhaseCloudSession(original, {...makeSession(), ...changed}));
});

test('40-attempt client counts before sending, strips unknown metadata and cannot be resumed', async () => {
  const session = makeSession(); let calls = 0, checkpoints = 0;
  const report = await runBoundedPhaseClient(session, {clock: () => 2000, save: async () => {checkpoints++;}, invoke: async selected => {calls++; assert.equal(session.attempts, calls); return result(selected);}});
  assert.equal(calls, 40); assert.equal(session.attempts, 40); assert.equal(report.complete, true);
  assert.ok(checkpoints >= 80); assert.equal(report.attempts.length, 40);
  await assert.rejects(() => runBoundedPhaseClient(session, {save() {}, invoke() {throw Error('Must not send');}}), /cannot resume/);
  const selected = phaseCloudAttempts()[0], response = structuredClone(result(selected));
  response.stages.admission.email = 'private-fixture';
  assert.equal(validatedPhaseResponse(selected, response).admission.email, undefined);
});

test('transport failure is charged once and aborts without retry or sending the remaining budget', async () => {
  const session = makeSession(); let calls = 0;
  await assert.rejects(() => runBoundedPhaseClient(session, {clock: () => 2000, save: async () => {}, invoke: async selected => {calls++; if (calls === 3) throw Error('fixture transport failure'); return result(selected);}}), /no retry/);
  assert.equal(calls, 3); assert.equal(session.attempts, 3);
});

test('a failed runtime status is retained without archiving its raw error response or retrying', async () => {
  let report, calls = 0;
  await assert.rejects(() => runBoundedPhaseClient(makeSession(), {clock: () => 2000, save: async value => {report = value;}, invoke: async () => {calls++; return {httpStatus: 500, elapsedMs: 2, stages: null, error: 'private-fixture'};}}));
  assert.equal(calls, 1); assert.equal(report.attempts[0].httpStatus, 500); assert.equal(report.attempts[0].passed, false);
  assert.doesNotMatch(JSON.stringify(report), /private-fixture/);
});

test('expiry and malformed counters/status stop before an extra request can be sent', async () => {
  await assert.rejects(() => runBoundedPhaseClient(makeSession(), {clock: () => 4000000, save() {}, invoke() {throw Error('Must not send');}}));
  const selected = phaseCloudAttempts()[8];
  for (const changed of [{httpStatus: 500}, {returnedSequence: 1}, {stages: null}]) assert.throws(() => validatedPhaseResponse(selected, {...result(selected), ...changed}));
  const response = structuredClone(result(selected)); response.stages.business.metadataComplete = false;
  assert.throws(() => validatedPhaseResponse(selected, response));
});

test('independent cleanup runs exactly once after partial deploy, client, audit or observation failure', async () => {
  for (const failure of ['deploy', 'execute', 'audit', 'observe', null]) {
    const stages = [], callbacks = Object.fromEntries(['deploy', 'execute', 'audit', 'observe', 'cleanup'].map(stage => [stage, async () => {stages.push(stage); if (stage === failure) throw Error('fixture failure'); return {};}]));
    if (failure) await assert.rejects(() => phaseCloudLifecycle(callbacks)); else await phaseCloudLifecycle(callbacks);
    assert.equal(stages.filter(stage => stage === 'cleanup').length, 1); assert.equal(stages.at(-1), 'cleanup');
  }
});

test('REST seed grouping respects 100 parameters, does not assume transactionality and preserves all fixture rows', async () => {
  const database = phaseProbeSqliteDatabase(); let queries = 0;
  try {
    const fixtures = await preparePhaseProbeFixtures();
    const setup = cloudSetupAdapter(async (sql, values) => {queries++; assert.ok(values.length <= 100); return [database.prepare(sql).bind(...values).all()];});
    assert.equal(await seedPhaseProbe(setup, fixtures), 1024);
    assert.equal(database.prepare('SELECT count(*) total FROM diag_records').first().total, 840);
    assert.equal(database.prepare('SELECT count(*) total FROM diag_jobs').first().total, 18);
    assert.ok(queries < 200);
    await assert.rejects(() => setup.batch([setup.prepare('DELETE FROM gt_accounts')]));
  } finally {database.close();}
});

test('probe HTTPS target remains fixed and a token is supplied only via curl stdin configuration', () => {
  const session = {...makeSession(), url: 'https://gaintrace-phase-controls-01.fixture.workers.dev/', address: '192.0.2.1'};
  assert.match(curlProbeInput(session, phaseCloudAttempts()[0]).config, /Authorization: Bearer/);
  assert.doesNotMatch(curlProbeInput(session, phaseCloudAttempts()[36]).config, /Authorization/);
  assert.throws(() => curlProbeInput({...session, url: 'https://other.example/'}, phaseCloudAttempts()[0]));
  assert.throws(() => curlProbeInput(session, {...phaseCloudAttempts()[0], path: '/arbitrary'}));
});
