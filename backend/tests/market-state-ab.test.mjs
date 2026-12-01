import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {readFileSync} from 'node:fs';
import {stateAbPlan, validateStateAbSession} from '../diagnostics/state-ab-plan.mjs';
import entry from '../diagnostics/state-ab-entry.mjs';
import {createStateAbTransport, runStateAbChecks} from '../scripts/run-state-ab-checks.mjs';

function session() {
  const now = Date.now();
  return {prefix: stateAbPlan.prefix, startedAt: new Date(now - 1000).toISOString(), expiresAt: new Date(now + 60000).toISOString(), validationToken: 'b'.repeat(64), targets: stateAbPlan.targets.map((target, index) => ({...target, databaseId: index ? '22222222-2222-2222-2222-222222222222' : '11111111-1111-1111-1111-111111111111', url: 'https://' + target.name + '.fixture.workers.dev/'}))};
}

test('state comparison session pins names, separate databases, HTTPS and one-hour lifetime', () => {
  assert.equal(validateStateAbSession(session()).targets.length, 2);
  for (const mutate of [value => value.targets.reverse(), value => value.targets[0].name = 'gaintrace-batch-validation', value => value.targets[1].databaseId = value.targets[0].databaseId, value => value.targets[0].url = 'https://other.invalid/', value => value.targets[0].url += '?token=secret', value => value.targets[0].url = value.targets[0].url.replace('https:', 'http:'), value => value.targets[0].address = 'not-an-ip', value => value.expiresAt = new Date(Date.now() + 3600001).toISOString(), value => value.validationToken = '', value => value.prefix = 'market-upload-cloud-01']) {
    const current = session(); mutate(current); assert.throws(() => validateStateAbSession(current));
  }
});

test('cloud comparison changes only the state projection and denies unknown modes and high sequence', async () => {
  for (const mode of ['baseline', 'state-projection']) {
    const statements = [], now = Date.now();
    const db = {prepare(sql) {statements.push(sql); return {bind(id, account) {return {async all() {return {results: [{id, version: 'fixture', expires_at: now + 600000, phase: 'finished', cursor: 1, sessions: 1, prices: 1, actions: 1, instruments: 1, accepted: 4, root: '', active_job: id, active_version: 'fixture'}], meta: {rows_read: 1, rows_written: 0, duration: 0}};}};}};}, async batch() {throw Error('Unexpected write');}};
    const env = {DB: db, STATE_AB_VALIDATION: 'isolated-state-projection-only', STATE_AB_MODE: mode, VALIDATION_MODE: 'isolated-upload-only', VALIDATION_TOKEN: 'a'.repeat(64), VALIDATION_STARTED_AT: new Date(now - 1000).toISOString(), VALIDATION_EXPIRES_AT: new Date(now + 60000).toISOString()};
    function request(sequence = '1', authorized = true) {return new Request('https://fixture.invalid/local-upload', {method: 'POST', headers: {'x-validation-sequence': sequence, ...(authorized ? {authorization: 'Bearer ' + env.VALIDATION_TOKEN} : {})}, body: JSON.stringify({action: 'state', account: 'fixture-alice', id: 'fixture-job'})});}
    assert.equal((await entry.fetch(request(), {...env, STATE_AB_MODE: 'assembly-read'})).status, 404);
    assert.equal((await entry.fetch(request('1001'), env)).status, 400);
    assert.equal((await entry.fetch(request('1', false), env)).status, 401);
    assert.equal(statements.length, 0);
    const response = await entry.fetch(request(), env);
    assert.equal(response.status, 200); assert.equal((await response.json()).phase, 'finished');
    assert.equal(statements.length, 1);
    if (mode === 'baseline') assert.match(statements[0], /SELECT j\.\*,u\.header/);
    else {assert.match(statements[0], /SELECT j\.id,j\.version/); assert.doesNotMatch(statements[0], /j\.\*|u\.header|j\.result|j\.metadata/);}
  }
});

test('comparison transport keeps credentials in stdin and retains HTTPS/no-redirect bounds', async () => {
  const current = session(), calls = [];
  const execute = (binary, args, options, callback) => {
    const child = {stdin: new EventEmitter()};
    child.stdin.end = text => {
      calls.push({binary, args, options, text});
      callback(null, '{"status":"progress"}\n200\n0.1\n{"queries":1,"rowsRead":1,"rowsWritten":0,"complete":true}\n1');
    };
    return child;
  };
  const result = await createStateAbTransport(current, execute)('baseline', {action: 'state', account: 'fixture-alice'}, 1, true);
  assert.equal(result.httpStatus, 200); assert.equal(result.curlElapsedMs, 100);
  assert.equal(calls.length, 1); assert.equal(calls[0].binary, '/usr/bin/curl');
  assert.ok(!calls[0].args.join(' ').includes(current.validationToken)); assert.ok(calls[0].text.includes('Bearer ' + current.validationToken));
  assert.ok(calls[0].args.includes('--disable') && calls[0].args.includes('=https'));
  assert.equal(calls[0].args.includes('-k'), false); assert.equal(calls[0].args.includes('--location'), false);
  assert.equal(calls[0].options.maxBuffer, 1048576); assert.equal(calls[0].options.timeout, 35000);
  await assert.rejects(createStateAbTransport(current, execute)('baseline', {padding: 'x'.repeat(8192)}, 1, true));
  await assert.rejects(createStateAbTransport(current, execute)('unknown', {}, 1, true));
  assert.equal(calls.length, 1);
});

test('failed second dispatch preserves both attempts without pretending the pair completed', async () => {
  let calls = 0;
  await assert.rejects(runStateAbChecks({call: async () => {
    calls++;
    if (calls === 2) throw Error('Synthetic transport failure');
    return {httpStatus: 200, sequence: 1, payload: {status: 'started', id: 'fixture-id'}, database: {queries: 4, rowsRead: 0, rowsWritten: 2, complete: true}};
  }}), error => {
    assert.equal(error.stateAbReport.complete, false);
    assert.equal(error.stateAbReport.pairs.length, 0);
    assert.equal(error.stateAbReport.attempts.length, 2);
    assert.equal(error.stateAbReport.attempts[0].passed, true);
    assert.equal(error.stateAbReport.attempts[1].transportFailed, true);
    return true;
  });
});

test('comparison cancellation stops before credentials or any request can be dispatched', async () => {
  let calls = 0;
  await assert.rejects(runStateAbChecks({call: async () => {calls++;}, shouldContinue: () => false}));
  assert.equal(calls, 0);
  const source = readFileSync(new URL('../diagnostics/state-ab-entry.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /profileUploadDatabase|combinedUploadStep|MASSIVE_API_KEY|scheduled|gt_/);
  assert.equal(stateAbPlan.clientRequestLimitTotal, 2000);
  assert.equal(stateAbPlan.expectedRequestsPerWorker, 908);
});
