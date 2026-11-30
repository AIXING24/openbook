import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {Miniflare, createFetchMock} from 'miniflare';
import {mockMarketEvidence} from '../market-validation.mjs';
import {packDiagnosticUpload} from '../diagnostics/evidence-upload.mjs';

test('cloud entry authenticates in native Workerd, meters D1 and uses server time without outgoing network', async context => {
  const fetchMock = createFetchMock(); fetchMock.disableNetConnect();
  const now = Date.now(), token = 'a'.repeat(64);
  const runtime = new Miniflare({modules: true, scriptPath: new URL('../diagnostics/upload-cloud.mjs', import.meta.url).pathname, compatibilityDate: '2026-08-06', cf: false, host: '127.0.0.1', port: 0, fetchMock, d1Databases: {DB: 'local-cloud-upload-check'}, bindings: {VALIDATION_MODE: 'isolated-upload-only', VALIDATION_TOKEN: token, VALIDATION_STARTED_AT: new Date(now - 1000).toISOString(), VALIDATION_EXPIRES_AT: new Date(now + 300000).toISOString()}});
  context.after(() => runtime.dispose());
  const {DB: db} = await runtime.getBindings();
  await db.exec(readFileSync(new URL('../diagnostics/shard-schema.sql', import.meta.url), 'utf8'));
  async function call(action, fields = {}) {
    return runtime.dispatchFetch('https://fixture.invalid/local-upload', {method: 'POST', headers: {authorization: 'Bearer ' + token, 'x-validation-sequence': '1'}, body: JSON.stringify({action, account: 'fixture-alice', ...fields})});
  }
  const packed = await packDiagnosticUpload(mockMarketEvidence(5)), begin = await call('begin', {header: packed.header, key: 'native-cloud', version: 'version'});
  assert.equal(begin.status, 200);
  const {id} = await begin.json(), metrics = JSON.parse(begin.headers.get('x-validation-db'));
  assert.equal(metrics.complete, true); assert.ok(metrics.rowsWritten > 0);
  const job = await db.prepare('SELECT expires_at FROM diag_jobs WHERE id=?').bind(id).first();
  assert.ok(job.expires_at > now + 590000);
  const append = await call('append', {id, part: packed.parts[0]});
  assert.equal(append.status, 200);
  assert.equal((await append.json()).status, 'accepted');
  assert.equal(JSON.parse(append.headers.get('x-validation-db')).complete, true);
  assert.equal((await call('failure')).status, 405);
  assert.equal((await runtime.dispatchFetch('https://fixture.invalid/local-upload', {method: 'POST', body: '{}'})).status, 401);
  assert.equal((await db.prepare("SELECT count(*) count FROM sqlite_master WHERE type='table' AND name LIKE 'gt_%'").first()).count, 0);
});
