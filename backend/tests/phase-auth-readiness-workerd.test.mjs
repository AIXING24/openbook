import test from 'node:test';
import assert from 'node:assert/strict';
import {Miniflare, createFetchMock} from 'miniflare';
import {phaseAuthPlan as plan} from '../diagnostics/phase-auth-plan.mjs';

test('native no-D1 readiness entry preserves valid, missing-token, expired and malformed-request gates', async () => {
  let requests = 0, disposed = 0;
  for (const scenario of ['ready', 'missing-token', 'expired']) {
    const now = Date.now(), fetchMock = createFetchMock(); fetchMock.disableNetConnect();
    const runtime = new Miniflare({modules: true, scriptPath: new URL('../diagnostics/phase-auth-entry.mjs', import.meta.url).pathname,
      compatibilityDate: '2026-08-06', cf: false, host: '127.0.0.1', port: 0, fetchMock, versionMetadata: 'AUTH_VERSION',
      bindings: {VALIDATION_MODE: plan.mode, PHASE_PROBE_PREFIX: plan.prefix, AUTH_PROBE_RELEASE: plan.release,
        VALIDATION_STARTED_AT: new Date(now - (scenario === 'expired' ? 700000 : 1000)).toISOString(),
        VALIDATION_EXPIRES_AT: new Date(now + (scenario === 'expired' ? -100000 : 599000)).toISOString(),
        ...(scenario === 'missing-token' ? {} : {VALIDATION_TOKEN: 'a'.repeat(64)})}});
    try {
      const bindings = await runtime.getBindings(); assert.equal(bindings.DB, undefined);
      const invoke = (body, path = plan.path, auth = 'Bearer ' + 'a'.repeat(64)) => {
        requests++;
        return runtime.dispatchFetch('https://fixture.invalid' + path, {method: 'POST', headers: {'content-type': 'application/json', 'x-auth-sequence': '1', authorization: auth}, body});
      };
      const response = await invoke('{"probe":"fixed-auth-readiness","sequence":1}');
      const result = await response.json();
      assert.equal(response.status, scenario === 'ready' ? 200 : 401);
      assert.equal(result.reason, scenario === 'ready' ? 'ready' : scenario === 'missing-token' ? 'tokenFormatValid' : 'unexpired');
      assert.equal(result.databaseAccessed, false); assert.equal(result.globalDeploymentReadyProven, false);
      assert.match(result.versionHash, /^[a-f0-9]{64}$/);
      assert.doesNotMatch(JSON.stringify(result), /a{64}|Bearer |VALIDATION_TOKEN/);
      assert.equal((await invoke('x'.repeat(513))).status, 400);
      assert.equal((await invoke('{}', '/wrong')).status, 400);
      if (scenario === 'ready') assert.equal((await invoke('{"probe":"fixed-auth-readiness","sequence":1}', plan.path, 'Bearer ' + 'b'.repeat(64))).status, 401);
    } finally {await runtime.dispose(); disposed++;}
  }
  assert.equal(requests, 10); assert.equal(disposed, 3);
});
