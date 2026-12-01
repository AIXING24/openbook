import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {Miniflare, createFetchMock} from 'miniflare';
import {stateAbPlan} from '../diagnostics/state-ab-plan.mjs';
import {runStateAbChecks} from '../scripts/run-state-ab-checks.mjs';

test('native Workerd exercises all 1816 paired requests without source network or a cloud deployment', async () => {
  const runtimes = new Map(), now = Date.now(), token = 'b'.repeat(64);
  try {
    for (const target of stateAbPlan.targets) {
      const fetchMock = createFetchMock(); fetchMock.disableNetConnect();
      const runtime = new Miniflare({modules: true, scriptPath: new URL('../diagnostics/state-ab-entry.mjs', import.meta.url).pathname, compatibilityDate: '2026-08-06', cf: false, host: '127.0.0.1', port: 0, fetchMock, handleRuntimeStdio(stdout, stderr) {stdout.resume(); stderr.resume();}, d1Databases: {DB: 'local-state-ab-' + target.mode}, bindings: {STATE_AB_VALIDATION: 'isolated-state-projection-only', STATE_AB_MODE: target.mode, VALIDATION_MODE: 'isolated-upload-only', VALIDATION_TOKEN: token, VALIDATION_STARTED_AT: new Date(now - 1000).toISOString(), VALIDATION_EXPIRES_AT: new Date(now + 900000).toISOString()}});
      runtimes.set(target.mode, runtime);
      const {DB: database} = await runtime.getBindings();
      await database.exec(readFileSync(new URL('../diagnostics/shard-schema.sql', import.meta.url), 'utf8'));
    }
    const report = await runStateAbChecks({call: async (mode, body, sequence, authorized) => {
      const response = await runtimes.get(mode).dispatchFetch('https://fixture.invalid/local-upload', {method: 'POST', headers: {'x-validation-sequence': String(sequence), ...(authorized ? {authorization: 'Bearer ' + token} : {})}, body: JSON.stringify(body)});
      return {httpStatus: response.status, payload: await response.json(), database: response.headers.has('x-validation-db') ? JSON.parse(response.headers.get('x-validation-db')) : null, sequence: response.headers.has('x-validation-sequence') ? Number(response.headers.get('x-validation-sequence')) : null};
    }});
    assert.equal(report.complete, true); assert.equal(report.pairs.length, 908); assert.equal(report.attempts.length, 1816);
    assert.equal(report.cpuMeasured, false); assert.equal(report.freeBudgetApproved, false);
    assert.equal(report.runs.length, 5); assert.ok(report.runs.every(run => run.referenceMatches));
    assert.equal(report.pairs.filter(pair => pair.label === 'repeat-state-normal').length, 12);
    assert.equal(report.pairs.filter(pair => pair.label === 'repeat-state-padded').length, 12);
    assert.equal(report.boundaries.length, 4);
    for (const [index, pair] of report.pairs.entries()) assert.deepEqual(pair.executionOrder, index % 2 ? ['state-projection', 'baseline'] : ['baseline', 'state-projection']);
    for (const runtime of runtimes.values()) {
      const {DB: database} = await runtime.getBindings();
      assert.equal((await database.prepare("SELECT count(*) count FROM sqlite_master WHERE type='table' AND name LIKE 'gt_%'").first()).count, 0);
    }
  } finally {await Promise.all([...runtimes.values()].map(runtime => runtime.dispose()));}
});
