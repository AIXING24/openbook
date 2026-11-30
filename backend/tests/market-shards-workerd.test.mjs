import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, writeFileSync} from 'node:fs';
import {Miniflare, createFetchMock} from 'miniflare';
import {assessValuationEvidence} from '../market-evidence.mjs';
import {mockMarketEvidence} from '../market-validation.mjs';

test('local Workerd and D1 execute durable evidence shards without production tables, source access or cloud CPU claims', async context => {
  const fetchMock = createFetchMock(); fetchMock.disableNetConnect();
  const runtime = new Miniflare({modules: true, scriptPath: new URL('../diagnostics/shards-runtime.mjs', import.meta.url).pathname, compatibilityDate: '2026-08-06', cf: false, host: '127.0.0.1', port: 0, fetchMock, d1Databases: {DB: 'local-evidence-shards'}, bindings: {LOCAL_DIAGNOSTICS: 'synthetic-shards-only'}});
  const evidence = {version: 'backend v0.3.6 local Workerd shard validation', syntheticOnly: true, cloudRequests: 0, cloudCpuMeasured: false, freeBudgetApproved: false, sourceNetworkDisabled: true, productionTablesCreated: false, scenarios: [], completedChecks: []};
  context.after(async () => {
    await runtime.dispose();
    evidence.runtimeDisposed = true;
    evidence.complete = evidence.completedChecks.length === 4;
    evidence.checkedAt = new Date().toISOString();
    writeFileSync(new URL('../market-shards-workerd-local-v0.3.6.json', import.meta.url), JSON.stringify(evidence, null, 2) + '\n');
  });
  const {DB: db} = await runtime.getBindings();
  await db.exec(readFileSync(new URL('../diagnostics/shard-schema.sql', import.meta.url), 'utf8'));
  const account = 'fixture-alice';
  async function call(action, fields = {}, owner = account) {
    const response = await runtime.dispatchFetch('https://fixture.invalid/local-shards', {method: 'POST', body: JSON.stringify({action, account: owner, ...fields})});
    assert.equal(response.status, 200);
    return response.json();
  }
  async function finish(id) {
    let calls = 0;
    while (calls++ < 110) {
      const response = await call('step', {id});
      if (response.status === 'finished') return calls;
      assert.equal(response.status, 'progress');
      assert.ok(response.processed <= 1);
      assert.ok(response.closeConversions <= 1);
    }
    throw Error('Native shard fixture did not finish');
  }
  await context.test('five/fifty results match unchanged reference and no partial output is visible', async () => {
    for (const count of [5, 50]) {
      const {id} = await call('stage', {count, scenario: 'valid'});
      assert.equal((await call('result', {id})).result, null);
      const steps = await finish(id);
      assert.equal(steps, count + 7);
      const result = await call('result', {id});
      assert.equal(result.cloudCpuMeasured, false);
      assert.deepEqual(result.result, assessValuationEvidence(mockMarketEvidence(count)));
      evidence.scenarios.push({count, scenario: 'valid', steps, resultMatchesOriginal: true});
    }
    evidence.completedChecks.push('reference-and-partial-visibility');
  });
  await context.test('pending cases preserve missing-price, FX, cross-shard duplicates and common issue order', async () => {
    for (const scenario of ['missing-price', 'bad-fx', 'duplicate', 'early']) {
      const {id} = await call('stage', {count: 5, scenario});
      const steps = await finish(id);
      const input = mockMarketEvidence(5);
      if (scenario === 'missing-price') input.prices.pop();
      if (scenario === 'bad-fx') input.fx.rates.USD = -1;
      if (scenario === 'duplicate') input.instruments[4] = {...input.instruments[0]};
      if (scenario === 'early') {input.now = Date.parse('2026-11-24T22:00:00Z'); input.dateBasis = 'legacy'; input.fx.rates.USD = -1;}
      assert.deepEqual((await call('result', {id})).result, assessValuationEvidence(input));
      evidence.scenarios.push({count: 5, scenario, steps, resultMatchesOriginal: true});
    }
    evidence.completedChecks.push('pending-and-issue-order');
  });
  await context.test('native D1 rolls back failing batches and guards interleaved callers', async () => {
    const {id} = await call('stage', {count: 5, scenario: 'valid'});
    assert.equal((await call('failure', {id})).status, 'injected-failure');
    assert.equal((await db.prepare('SELECT cursor FROM diag_jobs WHERE id=?').bind(id).first()).cursor, 0);
    assert.equal((await call('race', {id})).status, 'conflict');
    assert.equal((await db.prepare('SELECT cursor FROM diag_jobs WHERE id=?').bind(id).first()).cursor, 1);
    await finish(id);
    assert.deepEqual((await call('result', {id})).result, assessValuationEvidence(mockMarketEvidence(5)));
    evidence.completedChecks.push('atomic-rollback-and-race');
  });
  await context.test('owner and version scopes block stale reads before and after completion', async () => {
    const {id} = await call('stage', {count: 5, scenario: 'valid'});
    assert.equal((await call('step', {id}, 'fixture-bob')).status, 'not-found');
    assert.equal((await call('result', {id}, 'fixture-bob')).result, null);
    await finish(id);
    await call('invalidate', {id});
    assert.equal((await call('result', {id})).result, null);
    assert.equal((await call('step', {id})).status, 'revision-changed');
    const tables = (await db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'gt_%'").all()).results;
    assert.equal(tables.length, 0);
    evidence.completedChecks.push('owner-version-and-no-production-tables');
  });
});
