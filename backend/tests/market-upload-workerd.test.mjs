import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, writeFileSync} from 'node:fs';
import {Miniflare, createFetchMock} from 'miniflare';
import {packDiagnosticUpload, uploadBounds} from '../diagnostics/evidence-upload.mjs';
import {mockMarketEvidence} from '../market-validation.mjs';
import {assessValuationEvidence} from '../market-evidence.mjs';

test('bounded upload executes through native local Workerd and D1 without cloud or source access', async context => {
  const fetchMock = createFetchMock(); fetchMock.disableNetConnect();
  const runtime = new Miniflare({modules: true, scriptPath: new URL('../diagnostics/upload-runtime.mjs', import.meta.url).pathname, compatibilityDate: '2026-08-06', cf: false, host: '127.0.0.1', port: 0, fetchMock, d1Databases: {DB: 'local-bounded-upload'}, bindings: {LOCAL_DIAGNOSTICS: 'synthetic-upload-only'}});
  const evidence = {version: 'backend v0.3.6 local Workerd bounded upload', syntheticOnly: true, sourceNetworkDisabled: true, cloudRequests: 0, cloudCpuMeasured: false, freeBudgetApproved: false, productionTablesCreated: false, completedChecks: [], scenarios: [], samples: []};
  context.after(async () => {
    await runtime.dispose();
    evidence.runtimeDisposed = true;
    evidence.complete = evidence.completedChecks.length === 4;
    evidence.checkedAt = new Date().toISOString();
    writeFileSync(new URL('../market-upload-workerd-local-v0.3.6.json', import.meta.url), JSON.stringify(evidence, null, 2) + '\n');
  });
  const {DB: db} = await runtime.getBindings();
  await db.exec(readFileSync(new URL('../diagnostics/shard-schema.sql', import.meta.url), 'utf8'));
  let serial = 0;
  async function call(action, fields = {}, owner = 'fixture-alice') {
    const text = JSON.stringify({action, account: owner, ...fields}), start = performance.now();
    const response = await runtime.dispatchFetch('https://fixture.invalid/local-upload', {method: 'POST', body: text});
    const resultText = await response.text();
    evidence.samples.push({action, requestBytes: new TextEncoder().encode(text).byteLength, responseBytes: new TextEncoder().encode(resultText).byteLength, wallMsIncludingLocalBridge: performance.now() - start, status: response.status});
    assert.equal(response.status, 200);
    assert.ok(evidence.samples.at(-1).requestBytes <= uploadBounds.requestBytes);
    return JSON.parse(resultText);
  }
  async function run(input) {
    const packed = await packDiagnosticUpload(input), first = evidence.samples.length;
    const {id} = await call('begin', {header: packed.header, key: 'native-' + serial++, version: 'fixture-version'});
    assert.equal((await call('step', {id})).status, 'upload-incomplete');
    for (const part of packed.parts) assert.equal((await call('append', {id, part})).status, 'accepted');
    assert.equal((await call('seal', {id})).status, 'sealed');
    let steps = 0;
    while (steps++ < 160) {
      const response = await call('step', {id});
      assert.ok((response.processed ?? 0) <= 1);
      assert.ok((response.closeConversions ?? 0) <= 1);
      if (response.status === 'finished') break;
      assert.equal(response.status, 'progress');
      assert.equal((await call('result', {id})).result, null);
    }
    assert.ok(steps < 160);
    assert.deepEqual((await call('result', {id})).result, assessValuationEvidence(input));
    return {id, steps, uploadedRecords: packed.parts.length, requestsIncludingPartialVisibilityChecks: evidence.samples.length - first};
  }
  await context.test('five/fifty inputs are built outside Worker and include begin/append/seal in the measured route', async () => {
    for (const count of [5, 50]) {
      const runEvidence = await run(mockMarketEvidence(count));
      assert.equal(runEvidence.steps, count * 2 + 8);
      evidence.scenarios.push({count, scenario: 'valid', ...runEvidence, id: undefined, referenceMatches: true});
    }
    evidence.completedChecks.push('whole-path-and-reference');
  });
  await context.test('native pending outcomes retain finality, duplicate/calendar and FX checks', async () => {
    for (const scenario of ['missing-price', 'duplicate', 'calendar-duplicate', 'bad-fx']) {
      const input = mockMarketEvidence(5);
      if (scenario === 'missing-price') input.prices.pop();
      if (scenario === 'duplicate') input.instruments[4] = {...input.instruments[0]};
      if (scenario === 'calendar-duplicate') input.sessions.push({...input.sessions[0]});
      if (scenario === 'bad-fx') input.fx.rates.USD = -1;
      const runEvidence = await run(input);
      evidence.scenarios.push({count: 5, scenario, ...runEvidence, id: undefined, referenceMatches: true});
    }
    evidence.completedChecks.push('pending-and-duplicates');
  });
  await context.test('native D1 keeps uploaded record, close index, hash chain and checkpoint atomic', async () => {
    const packed = await packDiagnosticUpload(mockMarketEvidence(5));
    const {id} = await call('begin', {header: packed.header, key: 'failure-and-race', version: 'fixture-version'});
    assert.equal((await call('failure', {id, part: packed.parts[0]})).status, 'injected-failure');
    assert.equal((await call('state', {id})).accepted, 0);
    assert.equal((await db.prepare('SELECT count(*) count FROM diag_records WHERE job=?').bind(id).first()).count, 0);
    assert.equal((await db.prepare('SELECT count(*) count FROM diag_closes WHERE job=?').bind(id).first()).count, 0);
    assert.equal((await call('race', {id, part: packed.parts[0]})).status, 'conflict');
    assert.equal((await call('state', {id})).accepted, 1);
    assert.equal((await call('append', {id, part: packed.parts[0]})).status, 'duplicate');
    assert.equal((await call('append', {id, part: {...packed.parts[0], text: 'null'}})).status, 'content-conflict');
    for (const part of packed.parts.slice(1)) await call('append', {id, part});
    assert.equal((await call('seal', {id})).status, 'sealed');
    evidence.completedChecks.push('atomic-failure-and-race');
  });
  await context.test('owner/revision isolation and actual streamed request limit prevent partial promotion', async () => {
    const packed = await packDiagnosticUpload(mockMarketEvidence(5));
    const {id} = await call('begin', {header: packed.header, key: 'isolation', version: 'fixture-version'});
    assert.equal((await call('append', {id, part: packed.parts[0]}, 'fixture-bob')).status, 'not-found');
    await call('invalidate', {date: '2026-11-24'});
    assert.equal((await call('append', {id, part: packed.parts[0]})).status, 'revision-changed');
    assert.equal((await call('result', {id})).result, null);
    const response = await runtime.dispatchFetch('https://fixture.invalid/local-upload', {method: 'POST', body: JSON.stringify({account: 'fixture-alice', action: 'begin', padding: '中'.repeat(3000)})});
    assert.equal(response.status, 400);
    const tables = (await db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'gt_%'").all()).results;
    assert.equal(tables.length, 0);
    const source = readFileSync(new URL('../diagnostics/upload-runtime.mjs', import.meta.url), 'utf8');
    assert.doesNotMatch(source, /mockMarketEvidence|stageDiagnosticEvidence|request\.json\(/);
    evidence.completedChecks.push('scope-byte-limit-and-no-production');
  });
});
