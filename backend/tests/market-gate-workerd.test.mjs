import test from 'node:test';
import assert from 'node:assert/strict';
import {Miniflare, createFetchMock} from 'miniflare';
import {gateCases} from '../diagnostics/gate-cases.mjs';

test('local native Workerd preserves fixed, DST and seeded gate behavior with network disabled', async context => {
  const fetchMock = createFetchMock();
  fetchMock.disableNetConnect();
  const runtime = new Miniflare({modules: true, scriptPath: new URL('./market-gate-runtime.mjs', import.meta.url).pathname, compatibilityDate: '2026-08-06', cf: false, host: '127.0.0.1', port: 0, fetchMock});
  context.after(() => runtime.dispose());
  const response = await runtime.dispatchFetch('https://fixture.invalid/local-gate-differential');
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.cases, gateCases(100).length);
  assert.equal(result.candidateComparisons, result.cases * 5);
  assert.deepEqual(result.mismatches, []);
  assert.equal(result.cpuMeasured, false);
});
