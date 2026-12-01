import test from 'node:test';
import assert from 'node:assert/strict';
import {compareCandidateIo} from '../scripts/compare-upload-candidates.mjs';
import runtime from '../diagnostics/upload-candidate-io-runtime.mjs';

function fixture(candidate) {
  const sample = {sequence: 1, run: 0, count: 5, kind: 'baseline', action: 'state', returnedPhase: 'finished', httpStatus: 200, requestBytes: 100, responseBytes: 100, database: {complete: true, rowsRead: 11, rowsWritten: 0}, profile: {phaseAtEntry: 'finished', sdkCalls: 1, sqlStatements: 1, calls: [{rowJsonBytes: 1000}]}};
  return {candidate, complete: true, runtimeDisposed: true, productionTablesAbsent: true, sourceHashes: {entry: 'fixture-source-hash'}, runs: [{count: 5, kind: 'baseline', fullPathCalls: 1, processingSteps: 1, resultStatus: 'verified-candidate', referenceMatches: true}], samples: [sample]};
}

test('comparison records D1 scan-count changes rather than assuming byte savings mean cheaper reads', () => {
  const baseline = fixture('baseline'), candidate = fixture('state-projection');
  candidate.samples[0].database.rowsRead = 12;
  candidate.samples[0].profile.calls[0].rowJsonBytes = 200;
  const result = compareCandidateIo(baseline, candidate);
  assert.equal(result.writesUnchanged, true);
  assert.equal(result.differences[0].rowsReadBefore, 11);
  assert.equal(result.differences[0].rowsReadAfter, 12);
});

test('comparison rejects incomplete runs, changed source, protocol, writes and results', () => {
  const baseline = fixture('baseline');
  for (const mutate of [value => value.complete = false, value => value.sourceHashes.entry = 'other', value => value.samples[0].httpStatus = 400, value => value.samples[0].database.rowsWritten = 1, value => value.runs[0].resultStatus = 'pending', value => value.samples[0].profile.sqlStatements = 2]) {
    const candidate = fixture('state-projection'); mutate(candidate);
    assert.throws(() => compareCandidateIo(baseline, candidate));
  }
});

test('assembly batching comparison refuses extra SQL or returned rows while retaining scan differences', () => {
  const baseline = fixture('baseline'); baseline.samples[0].action = 'step'; baseline.samples[0].returnedPhase = 'assemble'; baseline.samples[0].profile.phaseAtEntry = 'assemble'; baseline.samples[0].profile.sdkCalls = 3;
  for (const mutate of [value => {}, value => value.samples[0].profile.sqlStatements++, value => value.samples[0].profile.calls[0].rowJsonBytes++]) {
    const candidate = structuredClone(baseline); candidate.candidate = 'assembly-batch'; candidate.samples[0].profile.sdkCalls = 1; mutate(candidate);
    if (candidate.samples[0].database.rowsRead === 11 && candidate.samples[0].profile.sqlStatements === 1 && candidate.samples[0].profile.calls[0].rowJsonBytes === 1000) assert.doesNotThrow(() => compareCandidateIo(baseline, candidate));
    else assert.throws(() => compareCandidateIo(baseline, candidate));
  }
  const candidate = structuredClone(baseline); candidate.candidate = 'assembly-batch'; candidate.samples[0].database.rowsRead++;
  const difference = compareCandidateIo(baseline, candidate).differences[0];
  assert.equal(difference.rowsReadAfter - difference.rowsReadBefore, 1);
});

test('candidate entry requires explicit local mode and retains cloud authentication and body guards', async () => {
  const token = 'b'.repeat(64), now = Date.now();
  let touched = false;
  const db = {prepare() {touched = true; throw Error('Unexpected synthetic DB access');}};
  const env = {DB: db, LOCAL_PROFILE_MODE: 'isolated-upload-io-only', VALIDATION_MODE: 'isolated-upload-only', VALIDATION_TOKEN: token, VALIDATION_STARTED_AT: new Date(now - 1000).toISOString(), VALIDATION_EXPIRES_AT: new Date(now + 60000).toISOString()};
  function request(body = '{}', headers = {authorization: 'Bearer ' + token, 'x-validation-sequence': '1'}) {return new Request('https://fixture.invalid/local-upload', {method: 'POST', headers, body});}
  assert.equal((await runtime.fetch(request(), {...env, LOCAL_IO_CANDIDATE: 'combined'})).status, 404);
  for (const mode of ['assembly-read', 'assembly-batch', 'assembly-pair', 'state-projection']) {
    const current = {...env, LOCAL_IO_CANDIDATE: mode};
    assert.equal((await runtime.fetch(request(), {...current, LOCAL_PROFILE_MODE: undefined})).status, 404);
    assert.equal((await (await runtime.fetch(request('{}', {}), current)).json()).status, 401);
    assert.equal((await (await runtime.fetch(request('{}', {authorization: 'Bearer ' + token, 'x-validation-sequence': '2001'}), current)).json()).status, 400);
    assert.equal((await (await runtime.fetch(request(JSON.stringify({account: 'fixture-alice', action: 'failure'})), current)).json()).status, 405);
    assert.equal((await (await runtime.fetch(request(JSON.stringify({account: 'real-account', action: 'begin'})), current)).json()).status, 400);
    assert.equal((await (await runtime.fetch(request(' '.repeat(8193)), current)).json()).status, 400);
  }
  assert.equal(touched, false);
});
