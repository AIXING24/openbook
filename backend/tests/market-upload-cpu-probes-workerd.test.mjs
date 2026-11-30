import test from 'node:test';
import assert from 'node:assert/strict';
import {Miniflare, createFetchMock} from 'miniflare';
import {probeModes, smallProbeText, largeProbeText} from '../diagnostics/upload-cpu-probes.mjs';

test('eight CPU conditions execute with native D1, fixed input and no outbound network', async () => {
  const fetchMock = createFetchMock(); fetchMock.disableNetConnect();
  const token = 'a'.repeat(64), now = Date.now();
  for (const mode of probeModes) {
    const runtime = new Miniflare({modules: true, scriptPath: new URL('../diagnostics/upload-cpu-entry.mjs', import.meta.url).pathname, compatibilityDate: '2026-08-06', cf: false, host: '127.0.0.1', port: 0, fetchMock, d1Databases: {DB: 'local-cpu-' + mode}, bindings: {PROBE_MODE: mode, VALIDATION_MODE: 'isolated-cpu-probes-only', VALIDATION_TOKEN: token, VALIDATION_STARTED_AT: new Date(now - 1000).toISOString(), VALIDATION_EXPIRES_AT: new Date(now + 300000).toISOString()}});
    try {
      const {DB: database} = await runtime.getBindings();
      await database.exec('CREATE TABLE diag_probe(id TEXT PRIMARY KEY,payload TEXT NOT NULL); CREATE TABLE diag_probe_counter(id TEXT PRIMARY KEY,value INTEGER NOT NULL);');
      await database.batch([database.prepare('INSERT INTO diag_probe VALUES(?,?)').bind('small', smallProbeText), database.prepare('INSERT INTO diag_probe VALUES(?,?)').bind('large', largeProbeText), database.prepare('INSERT INTO diag_probe_counter VALUES(?,?)').bind('synthetic-only', 0)]);
      const headers = {authorization: 'Bearer ' + token, 'x-probe-sequence': '1'};
      const response = await runtime.dispatchFetch('https://fixture.invalid/cpu-probe', {method: 'POST', headers, body: JSON.stringify({probe: 'fixed-synthetic-only'})});
      assert.equal(response.status, 200, mode); assert.deepEqual(await response.json(), {ok: true});
      assert.equal(response.headers.get('x-probe-mode'), mode);
      if (mode === 'meter4') {
        const metrics = JSON.parse(response.headers.get('x-probe-d1'));
        assert.equal(metrics.complete, true); assert.equal(metrics.queries, 4); assert.equal(metrics.rowsWritten, 0);
      } else assert.equal(response.headers.get('x-probe-d1'), null);
      assert.equal((await database.prepare('SELECT value FROM diag_probe_counter').first()).value, mode === 'write4' ? 2 : 0);
      assert.equal((await database.prepare("SELECT count(*) count FROM sqlite_master WHERE type='table' AND name LIKE 'gt_%'").first()).count, 0);
      assert.equal((await runtime.dispatchFetch('https://fixture.invalid/cpu-probe', {method: 'POST', body: '{}'})).status, 401);
      for (const body of ['{}', 'invalid', JSON.stringify({probe: 'fixed-synthetic-only', extra: 'x'.repeat(1024)})]) assert.equal((await runtime.dispatchFetch('https://fixture.invalid/cpu-probe', {method: 'POST', headers, body})).status, 400);
      assert.equal((await runtime.dispatchFetch('https://fixture.invalid/cpu-probe', {method: 'POST', headers: {...headers, 'x-probe-sequence': '201'}, body: '{}'})).status, 400);
    } finally {await runtime.dispose();}
  }
});
