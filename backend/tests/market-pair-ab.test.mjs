import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {readFileSync} from 'node:fs';
import {pairAbPlan, validatePairAbSession} from '../diagnostics/pair-ab-plan.mjs';
import entry from '../diagnostics/pair-ab-entry.mjs';
import {countPairDatabase} from '../diagnostics/pair-ab-entry.mjs';
import {createPairAbTransport, runPairAbChecks} from '../scripts/run-pair-ab-checks.mjs';

function session() {
  const now = Date.now();
  return {prefix: pairAbPlan.prefix, startedAt: new Date(now - 1000).toISOString(), expiresAt: new Date(now + 60000).toISOString(), validationToken: 'b'.repeat(64), targets: pairAbPlan.targets.map((target, index) => ({...target, databaseId: index ? '22222222-2222-2222-2222-222222222222' : '11111111-1111-1111-1111-111111111111', url: 'https://' + target.name + '.fixture.workers.dev/'}))};
}

test('pair comparison session pins names, separate databases, HTTPS and one-hour lifetime', () => {
  assert.equal(validatePairAbSession(session()).targets.length, 2);
  for (const mutate of [value => value.targets.reverse(), value => value.targets[0].name = 'gaintrace-batch-validation', value => value.targets[1].databaseId = value.targets[0].databaseId, value => value.targets[0].url = 'https://other.invalid/', value => value.targets[0].url += '?token=secret', value => value.targets[0].url = value.targets[0].url.replace('https:', 'http:'), value => value.targets[0].address = 'not-an-ip', value => value.expiresAt = new Date(Date.now() + 3600001).toISOString(), value => value.validationToken = '', value => value.prefix = 'market-upload-cloud-01']) {
    const current = session(); mutate(current); assert.throws(() => validatePairAbSession(current));
  }
});

test('cloud comparison retains the baseline state query and denies unknown modes and high sequence', async () => {
  for (const mode of ['baseline', 'assembly-pair']) {
    const statements = [], now = Date.now();
    const db = {prepare(sql) {statements.push(sql); return {bind(id, account) {return {async all() {return {results: [{id, version: 'fixture', expires_at: now + 600000, phase: 'finished', cursor: 1, sessions: 1, prices: 1, actions: 1, instruments: 1, accepted: 4, root: '', active_job: id, active_version: 'fixture'}], meta: {rows_read: 1, rows_written: 0, duration: 0}};}};}};}, async batch() {throw Error('Unexpected write');}};
    const env = {DB: db, PAIR_AB_VALIDATION: 'isolated-assembly-pair-only', PAIR_AB_MODE: mode, VALIDATION_MODE: 'isolated-upload-only', VALIDATION_TOKEN: 'a'.repeat(64), VALIDATION_STARTED_AT: new Date(now - 1000).toISOString(), VALIDATION_EXPIRES_AT: new Date(now + 60000).toISOString()};
    function request(sequence = '1', authorized = true) {return new Request('https://fixture.invalid/local-upload', {method: 'POST', headers: {'x-validation-sequence': sequence, ...(authorized ? {authorization: 'Bearer ' + env.VALIDATION_TOKEN} : {})}, body: JSON.stringify({action: 'state', account: 'fixture-alice', id: 'fixture-job'})});}
    assert.equal((await entry.fetch(request(), {...env, PAIR_AB_MODE: 'assembly-read'})).status, 404);
    assert.equal((await entry.fetch(request('1201'), env)).status, 400);
    assert.equal((await entry.fetch(request('1', false), env)).status, 401);
    assert.equal(statements.length, 0);
    const response = await entry.fetch(request(), env);
    assert.equal(response.status, 200); assert.equal((await response.json()).phase, 'finished');
    assert.equal(statements.length, 1);
    assert.match(statements[0], /SELECT j\.\*,u\.header/);
    assert.deepEqual(JSON.parse(response.headers.get('x-validation-sdk')), {sdkCalls: 1, sqlStatements: 1, phaseAtEntry: 'finished'});
  }
});

test('comparison transport keeps credentials in stdin and retains HTTPS/no-redirect bounds', async () => {
  const current = session(), calls = [];
  const execute = (binary, args, options, callback) => {
    const child = {stdin: new EventEmitter()};
    child.stdin.end = text => {
      calls.push({binary, args, options, text});
      callback(null, '{"status":"progress"}\n200\n0.1\n{"queries":1,"rowsRead":1,"rowsWritten":0,"complete":true}\n{"sdkCalls":1,"sqlStatements":1,"phaseAtEntry":"finished"}\n1');
    };
    return child;
  };
  const result = await createPairAbTransport(current, execute)('baseline', {action: 'state', account: 'fixture-alice'}, 1, true);
  assert.equal(result.httpStatus, 200); assert.equal(result.curlElapsedMs, 100);
  assert.equal(calls.length, 1); assert.equal(calls[0].binary, '/usr/bin/curl');
  assert.ok(!calls[0].args.join(' ').includes(current.validationToken)); assert.ok(calls[0].text.includes('Bearer ' + current.validationToken));
  assert.ok(calls[0].args.includes('--disable') && calls[0].args.includes('=https'));
  assert.equal(calls[0].args.includes('-k'), false); assert.equal(calls[0].args.includes('--location'), false);
  assert.equal(calls[0].options.maxBuffer, 1048576); assert.equal(calls[0].options.timeout, 35000);
  await assert.rejects(createPairAbTransport(current, execute)('baseline', {padding: 'x'.repeat(8192)}, 1, true));
  await assert.rejects(createPairAbTransport(current, execute)('unknown', {}, 1, true));
  assert.equal(calls.length, 1);
});

test('failed second dispatch preserves both attempts without pretending the pair completed', async () => {
  let calls = 0;
  await assert.rejects(runPairAbChecks({call: async () => {
    calls++;
    if (calls === 2) throw Error('Synthetic transport failure');
    return {httpStatus: 200, sequence: 1, payload: {status: 'started', id: 'fixture-id'}, database: {queries: 4, rowsRead: 0, rowsWritten: 2, complete: true}, sdk: {sdkCalls: 4, sqlStatements: 4, phaseAtEntry: null}};
  }}), error => {
    assert.equal(error.pairAbReport.complete, false);
    assert.equal(error.pairAbReport.pairs.length, 0);
    assert.equal(error.pairAbReport.attempts.length, 2);
    assert.equal(error.pairAbReport.attempts[0].passed, true);
    assert.equal(error.pairAbReport.attempts[1].transportFailed, true);
    return true;
  });
});

test('comparison cancellation stops before credentials or any request can be dispatched', async () => {
  let calls = 0;
  await assert.rejects(runPairAbChecks({call: async () => {calls++;}, shouldContinue: () => false}));
  assert.equal(calls, 0);
  const source = readFileSync(new URL('../diagnostics/pair-ab-entry.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /profileUploadDatabase|combinedUploadStep|MASSIVE_API_KEY|scheduled|gt_/);
  assert.equal(pairAbPlan.clientRequestLimitTotal, 2400);
  assert.equal(pairAbPlan.expectedRequestsPerWorker, 1016);
});

test('SDK counters distinguish first/all/run from a two-statement batch and reject foreign statements', async () => {
  const events = [], database = {prepare(sql) {
    return {sql, bind() {return this;}, async first() {events.push('first'); return {phase: 'assemble'};}, async all() {events.push('all'); return {results: []};}, async run() {events.push('run'); return {meta: {changes: 0}};}};
  }, async batch(queries) {events.push('batch'); return queries.map(() => ({results: []}));}};
  const counted = countPairDatabase(database);
  await assert.rejects(counted.database.batch([database.prepare('foreign')]), /owned statements/);
  assert.equal(counted.metrics.sdkCalls, 0);
  await counted.database.prepare('job').bind('fixture').first();
  await counted.database.prepare('all').all(); await counted.database.prepare('run').run();
  await counted.database.batch([counted.database.prepare('price'), counted.database.prepare('action').bind('fixture')]);
  assert.deepEqual(counted.metrics, {sdkCalls: 4, sqlStatements: 5, phaseAtEntry: 'assemble'});
  assert.deepEqual(events, ['first', 'all', 'run', 'batch']);
});

test('entry rejects invalid modes, sequence formats, expired authorization and oversized bodies before DB work', async () => {
  let databaseCalls = 0;
  const now = Date.now(), env = {DB: {prepare() {databaseCalls++; throw Error('Unexpected database access');}}, PAIR_AB_VALIDATION: 'isolated-assembly-pair-only', PAIR_AB_MODE: 'baseline', VALIDATION_MODE: 'isolated-upload-only', VALIDATION_TOKEN: 'a'.repeat(64), VALIDATION_STARTED_AT: new Date(now - 1000).toISOString(), VALIDATION_EXPIRES_AT: new Date(now + 60000).toISOString()};
  function request(sequence = '1', body = '{}', method = 'POST', path = '/local-upload') {return new Request('https://fixture.invalid' + path, {method, headers: {authorization: 'Bearer ' + env.VALIDATION_TOKEN, 'x-validation-sequence': sequence}, ...(method === 'POST' ? {body} : {})});}
  for (const sequence of ['0', '-1', '01', '1.0', '1201', '99999', '']) assert.equal((await entry.fetch(request(sequence), env)).status, 400);
  assert.equal((await entry.fetch(request(), {...env, PAIR_AB_VALIDATION: ''})).status, 404);
  assert.equal((await entry.fetch(request(), {...env, VALIDATION_EXPIRES_AT: new Date(now - 1).toISOString()})).status, 401);
  assert.equal((await entry.fetch(request('1', '{}', 'GET'), env)).status, 400);
  assert.equal((await entry.fetch(request('1', '{}', 'POST', '/other'), env)).status, 400);
  assert.equal((await entry.fetch(request('1200', '{invalid'), env)).status, 400);
  assert.equal((await entry.fetch(request('1', JSON.stringify({action: 'failure', account: 'fixture-alice'})), env)).status, 405);
  assert.equal((await entry.fetch(request('1', JSON.stringify({padding: 'x'.repeat(8192)})), env)).status, 400);
  assert.equal(databaseCalls, 0);
});

test('client rejects disagreeing SDK/SQL metadata and preserves the failed stage without retry', async () => {
  let calls = 0;
  await assert.rejects(runPairAbChecks({call: async () => {
    calls++;
    return {httpStatus: 200, sequence: 1, payload: {status: 'started', id: 'fixture-id'}, database: {queries: 4, rowsRead: 0, rowsWritten: 2, complete: true}, sdk: {sdkCalls: 3, sqlStatements: 5, phaseAtEntry: null}};
  }}), error => {
    assert.equal(error.pairAbReport.complete, false); assert.equal(error.pairAbReport.attempts.length, 1);
    assert.equal(error.pairAbReport.attempts[0].stage.sdk.sqlStatements, 5); assert.equal(error.pairAbReport.pairs.length, 0);
    return true;
  });
  assert.equal(calls, 1);
});

test('transport omits authorization on a negative probe and parses absent measurement headers', async () => {
  const current = session(); let input;
  const execute = (binary, args, options, callback) => {
    const child = {stdin: new EventEmitter()};
    child.stdin.end = text => {input = text; callback(null, '{"error":"authorization required"}\n401\n0.1\n\n\n');};
    return child;
  };
  const result = await createPairAbTransport(current, execute)('baseline', {action: 'state', account: 'fixture-alice'}, 1, false);
  assert.equal(result.httpStatus, 401); assert.equal(result.database, null); assert.equal(result.sdk, null); assert.equal(result.sequence, null);
  assert.ok(!input.includes(current.validationToken));
});
