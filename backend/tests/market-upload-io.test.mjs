import test from 'node:test';
import assert from 'node:assert/strict';
import {profileUploadDatabase, utf8JsonBytes, summarizeUploadIo} from '../diagnostics/upload-io-profile.mjs';
import runtime from '../diagnostics/upload-io-runtime.mjs';

test('IO profiler counts SDK calls separately from batch statements and preserves raw results', async () => {
  const row = {phase: 'assemble', payload: '{"value":"汉"}', metadata: '{}'}, readResult = {results: [row], meta: {rows_read: 1, rows_written: 0}}, writeResult = {results: [], meta: {changes: 1}};
  let boundValue, prepares = 0;
  const database = {prepare() {prepares++; return {bind(...values) {boundValue = values; return this;}, first: async () => row, all: async () => readResult, run: async () => writeResult};}, batch: async queries => queries.map(() => writeResult)};
  const measured = profileUploadDatabase(database);
  assert.equal(await measured.database.prepare('SELECT payload FROM diag_records').bind('fixture').all(), readResult);
  assert.deepEqual(boundValue, ['fixture']);
  const batch = [measured.database.prepare('UPDATE diag_jobs SET phase=?').bind('closes'), measured.database.prepare('INSERT INTO diag_inputs VALUES(?)').bind('汉')];
  assert.deepEqual(await measured.database.batch(batch), [writeResult, writeResult]);
  assert.equal(prepares, 3);
  assert.equal(measured.profile.sdkCalls, 2); assert.equal(measured.profile.sqlStatements, 3); assert.equal(measured.profile.batchCalls, 1);
  assert.equal(measured.profile.phaseAtEntry, 'assemble');
  assert.equal(measured.profile.calls[0].rowJsonBytes, utf8JsonBytes([row]));
  assert.equal(measured.profile.calls[0].statements[0].jsonColumnBytes.payload, new TextEncoder().encode(row.payload).byteLength);
  const summary = summarizeUploadIo([{action: 'step', returnedPhase: 'assemble', profile: measured.profile}]);
  assert.equal(summary[0].perRequest.sdkCalls.max, 2); assert.equal(summary[0].perRequest.sqlStatements.max, 3);
  assert.equal(summary[0].perRequest.maxRecordReadRowJsonBytes.max, utf8JsonBytes([row]));
  assert.equal(summary[0].perRequest.maxRecordSdkReadRowJsonBytes.max, utf8JsonBytes([row]));
  assert.equal(summary[0].perRequest.maxSdkReadJsonBytes.max, utf8JsonBytes(readResult));
  assert.doesNotMatch(JSON.stringify(measured.profile), /fixture|SELECT payload|"value"|"汉"/);
});
test('IO peaks distinguish a SELECT statement from its grouped SDK batch without summing maxima', async () => {
  const first = {results: [{payload: '汉'}]}, second = {results: [{payload: 'fixture'}]};
  const raw = {prepare() {return {bind() {return this;}};}, async batch() {return [first, second];}};
  const measured = profileUploadDatabase(raw);
  await measured.database.batch([1, 2].map(() => measured.database.prepare('SELECT payload FROM diag_records')));
  measured.profile.phaseAtEntry = 'assemble';
  const sample = {action: 'step', returnedPhase: 'assemble', profile: measured.profile};
  const stage = summarizeUploadIo([sample, sample])[0];
  const statementPeak = Math.max(utf8JsonBytes(first.results), utf8JsonBytes(second.results));
  const batchPeak = utf8JsonBytes(first.results) + utf8JsonBytes(second.results);
  assert.equal(stage.totals.maxRecordReadRowJsonBytes, statementPeak);
  assert.equal(stage.totals.maxRecordSdkReadRowJsonBytes, batchPeak);
  assert.equal(stage.totals.maxSdkReadJsonBytes, utf8JsonBytes([first, second]));
  assert.ok(batchPeak > statementPeak);
});
test('IO measurement uses UTF8, distinguishes missing size and rejects phase/count mismatches', async () => {
  assert.equal(utf8JsonBytes('汉'), 5);
  assert.throws(() => utf8JsonBytes(undefined));
  const measured = profileUploadDatabase({prepare: () => ({bind() {return this;}, all: async () => ({results: [{phase: 'closes', payload: 1n}]})})});
  await measured.database.prepare('SELECT payload FROM diag_records').all();
  assert.equal(measured.profile.bytesComplete, false);
  assert.throws(() => summarizeUploadIo([{action: 'step', returnedPhase: 'closes', profile: measured.profile}]));
  const empty = {sdkCalls: 0, sqlStatements: 0, bytesComplete: true, phaseAtEntry: 'assemble', calls: []};
  assert.throws(() => summarizeUploadIo([{action: 'step', returnedPhase: 'closes', profile: empty}]));
});
test('profiler forwards database failures and rejects foreign batch statements', async () => {
  const failure = Error('local fixture failure');
  const measured = profileUploadDatabase({prepare: () => ({bind() {return this;}, all: async () => {throw failure;}})});
  await assert.rejects(measured.database.prepare('SELECT payload FROM diag_records').all(), error => error === failure);
  await assert.rejects(measured.database.batch([{}]));
});
test('profiling entry is unavailable without the explicit local-only mode', async () => {
  const response = await runtime.fetch(new Request('https://fixture.invalid/local-upload', {method: 'POST', body: '{}'}), {DB: {prepare() {throw Error('Database must not be accessed');}}});
  assert.equal(response.status, 404);
});
