import test from 'node:test';
import assert from 'node:assert/strict';
import cloud, {meteredDatabase} from '../diagnostics/upload-cloud.mjs';

test('D1 SDK metadata preserves query behavior and includes every successful batch statement', async () => {
  const rawResult = {results: [{value: 7}], meta: {rows_read: 3, rows_written: 2, duration: 1.5}};
  const raw = {bind() {return raw;}, all: async () => rawResult, run: async () => rawResult};
  const database = {prepare: () => raw, batch: async queries => {assert.ok(queries.every(query => query === raw)); return queries.map(() => rawResult);}};
  const metered = meteredDatabase(database), query = metered.database.prepare('SELECT 7').bind(7);
  assert.deepEqual(await query.first(), {value: 7});
  assert.equal(await query.all(), rawResult);
  await query.run(); await metered.database.batch([query, query]);
  assert.deepEqual(metered.metrics, {queries: 5, rowsRead: 15, rowsWritten: 10, sqlDurationMs: 7.5, complete: true});
});

test('missing or invalid D1 row metadata stays incomplete rather than guessing billed counts', async () => {
  for (const meta of [{}, {rows_read: -1, rows_written: 1}, {rows_read: 1, rows_written: 1.5}]) {
    const metered = meteredDatabase({prepare: () => ({all: async () => ({results: [], meta})})});
    assert.equal(await metered.database.prepare('SELECT 1').first(), null);
    assert.equal(metered.metrics.complete, false);
    assert.equal(metered.metrics.rowsRead, 0);
  }
});

test('cloud authorization, bounded lifetime and sequence validation deny before any D1 access', async () => {
  const now = Date.now(), token = 'a'.repeat(64), environment = {VALIDATION_MODE: 'isolated-upload-only', VALIDATION_TOKEN: token, VALIDATION_STARTED_AT: new Date(now - 1000).toISOString(), VALIDATION_EXPIRES_AT: new Date(now + 300000).toISOString()};
  for (const changes of [{headers: {}}, {env: {VALIDATION_EXPIRES_AT: new Date(now - 1).toISOString()}}, {env: {VALIDATION_STARTED_AT: new Date(now - 3600001).toISOString()}}, {headers: {authorization: 'Bearer ' + token, 'x-validation-sequence': '2001'}}]) {
    const response = await cloud.fetch(new Request('https://fixture.invalid/local-upload', {method: 'POST', headers: changes.headers ?? {authorization: 'Bearer ' + token, 'x-validation-sequence': '1'}, body: '{}'}), {...environment, ...changes.env});
    assert.ok([400, 401].includes(response.status));
  }
});

test('cloud scaffold cannot read source secrets, migrate production tables or publish the local fault injector', async () => {
  const {readFileSync} = await import('node:fs');
  const entry = readFileSync(new URL('../diagnostics/upload-cloud.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(entry, /MASSIVE_API_KEY|gt_|mockMarketEvidence|(?:await|return) fetch\(/);
  const config = JSON.parse(readFileSync(new URL('../wrangler.upload.example.json', import.meta.url), 'utf8'));
  assert.equal(config.name, 'gaintrace-upload-validation');
  assert.deepEqual(config.triggers.crons, []);
  assert.equal(config.d1_databases, undefined);
  assert.match(entry, /actions: \['begin', 'append', 'seal', 'state', 'step', 'result'\]/);
});
