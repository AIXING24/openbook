import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {test} from 'node:test';
import {Miniflare, createFetchMock} from 'miniflare';
import {validatedAssemblyResponse} from '../diagnostics/assembly-cloud-client.mjs';
import {phaseVersionHash} from '../diagnostics/phase-version-proof.mjs';
import {createVersionHashPolicy} from '../diagnostics/version-hash-cache.mjs';
import {assemblyCloudAttempts, assemblyCloudPlan as plan, assemblyRequestBody} from '../diagnostics/version-hash-plan-06.mjs';
import {prepareAssemblyFixtures, seedAssemblyFixtures, checkAssemblyCommit} from '../diagnostics/version-hash-preparation-06.mjs';
import {buildWorkerUpload} from '../diagnostics/worker-upload-artifact.mjs';

const entry = new URL('../' + plan.entry, import.meta.url).pathname;
const token = 'a'.repeat(64);
const versionId = '22222222-2222-4222-8222-222222222222';
const otherId = '33333333-3333-4333-8333-333333333333';
const hash = id => createHash('sha256').update(id).digest('hex');
const version = id => ({AUTH_VERSION: {id}});

test('fresh computes for every call and cached proofs follow the bound version', async () => {
  let computations = 0;
  const select = createVersionHashPolicy(environment => {
    computations++;
    return phaseVersionHash(environment);
  });

  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await select(version(versionId), 'fresh'), {hash: hash(versionId), cacheHit: false});
  }
  assert.deepEqual(await select(version(versionId), 'cached'), {hash: hash(versionId), cacheHit: false});
  assert.deepEqual(await select(version(versionId), 'cached'), {hash: hash(versionId), cacheHit: true});
  assert.deepEqual(await select(version(otherId), 'cached'), {hash: hash(otherId), cacheHit: false});
  assert.deepEqual(await select(version(versionId), 'cached'), {hash: hash(versionId), cacheHit: false});
  assert.equal(computations, 5);
});

test('unavailable or invalid metadata never returns an earlier proof', async () => {
  const select = createVersionHashPolicy();
  await select(version(versionId), 'cached');
  for (const environment of [{}, version('invalid'), {get AUTH_VERSION() {throw Error('unavailable');}}]) {
    for (const policy of plan.versionPolicies) {
      assert.deepEqual(await select(environment, policy), {hash: null, cacheHit: false});
    }
  }
  await assert.rejects(select(version(versionId), 'unexpected'), /Fixed version hash policy/);
});

test('the plan has 18 adjacent pairs and balances their order', () => {
  const attempts = assemblyCloudAttempts();
  assert.equal(attempts.length + plan.readinessRequests, plan.totalAttemptLimit);
  const probes = attempts.filter(attempt => attempt.kind === 'probe');
  assert.equal(probes.length, 36);
  const pairKeys = new Set();
  const firstCached = [];
  for (let i = 0; i < probes.length; i += 2) {
    const [left, right] = probes.slice(i, i + 2);
    assert.equal(left.sequence, i + 1);
    assert.equal(right.sequence, i + 2);
    assert.deepEqual([left.round, left.mode, left.padded], [right.round, right.mode, right.padded]);
    assert.notEqual(left.versionPolicy, right.versionPolicy);
    pairKeys.add(JSON.stringify([left.round, left.mode, left.padded]));
    if (left.versionPolicy === 'cached') firstCached.push(left);
  }
  assert.equal(pairKeys.size, 18);
  assert.equal(firstCached.length, 9);
});

function bindings(start) {
  return {
    VALIDATION_MODE: plan.mode,
    PHASE_PROBE_PREFIX: plan.prefix,
    AUTH_PROBE_RELEASE: plan.release,
    VALIDATION_STARTED_AT: new Date(start).toISOString(),
    VALIDATION_EXPIRES_AT: new Date(start + plan.lifetimeMs).toISOString()
  };
}

function invoke(runtime, descriptor, attempt) {
  return runtime.dispatchFetch('https://fixture.invalid' + descriptor.path, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-run-attempt': String(attempt),
      [descriptor.path === plan.readinessPath ? 'x-auth-sequence' : 'x-probe-sequence']: String(descriptor.sequence),
      ...(descriptor.authorized ? {authorization: 'Bearer ' + token} : {})
    },
    body: typeof descriptor.body === 'string' ? descriptor.body : JSON.stringify(descriptor.body)
  });
}

test('native Workerd and D1 complete the readiness gate, all pairs and all boundaries', async () => {
  const fetchMock = createFetchMock();
  fetchMock.disableNetConnect();
  const runtime = new Miniflare({
    modules: true,
    scriptPath: entry,
    compatibilityDate: '2026-08-06',
    cf: false,
    host: '127.0.0.1',
    port: 0,
    fetchMock,
    d1Databases: {DB: 'local-version-hash-06'},
    bindings: {...bindings(Date.now() - 1000), VALIDATION_TOKEN: token, AUTH_VERSION: {id: versionId}},
    handleRuntimeStdio(stdout, stderr) {stdout.resume(); stderr.resume();}
  });
  try {
    const database = (await runtime.getBindings()).DB;
    const boundVersionId = (await runtime.getBindings()).AUTH_VERSION.id;
    const expectedHash = hash(boundVersionId);
    for (let sequence = 1; sequence <= plan.readinessRequests; sequence++) {
      const response = await invoke(runtime, {path: plan.readinessPath, sequence, authorized: true,
        body: {probe: 'fixed-stage-readiness', sequence}}, sequence);
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.equal(body.ready, true);
      assert.equal(body.versionHash, expectedHash);
      assert.equal(body.databaseAccessed, false);
      assert.equal(response.headers.get('x-probe-cache-hit'), '0');
    }
    const fixtures = await prepareAssemblyFixtures();
    assert.equal(await seedAssemblyFixtures(database, fixtures), 662);
    const attempts = assemblyCloudAttempts();
    const request = {path: '/phase-probe', sequence: 1, authorized: true, body: assemblyRequestBody(1)};
    for (const attempt of [6, 41, 42, 43, 44]) {
      const rejected = await invoke(runtime, request, attempt);
      assert.equal(rejected.status, 400);
      await rejected.arrayBuffer();
    }
    assert.equal((await database.prepare('SELECT count(*) total FROM diag_phase_slots WHERE used=1').first()).total, 0);

    let misses = 0, hits = 0, matches = 0;
    let pairStart;
    for (const [index, descriptor] of attempts.entries()) {
      const response = await invoke(runtime, descriptor, plan.readinessRequests + index + 1);
      assert.equal(response.status, descriptor.expectedStatus);
      assert.equal(response.headers.get('x-probe-version'), expectedHash);
      assert.equal(response.headers.get('x-probe-hash-policy'), descriptor.versionPolicy);
      const cacheHit = response.headers.get('x-probe-cache-hit');
      const body = await response.json();
      const stages = JSON.parse(response.headers.get('x-probe-meta') ?? 'null');
      if (descriptor.versionPolicy === 'fresh') assert.equal(cacheHit, '0');
      else if (cacheHit === '1') hits++;
      else {assert.equal(cacheHit, '0'); misses++;}

      if (descriptor.kind === 'probe') {
        validatedAssemblyResponse(descriptor, {
          httpStatus: response.status,
          elapsedMs: 0,
          returnedSequence: Number(response.headers.get('x-probe-sequence')),
          returnedMode: response.headers.get('x-probe-mode'),
          ok: body.ok,
          stages
        });
        if (index % 2 === 0) pairStart = stages;
        else {
          for (const [stage, expected] of Object.entries(pairStart)) {
            const {rowsRead: firstReads, ...first} = expected;
            const {rowsRead: secondReads, ...second} = stages[stage];
            assert.deepEqual(second, first);
            assert.ok(firstReads >= 0 && secondReads >= 0);
          }
        }
        const fixture = fixtures.business.find(item => item.selected.sequence === descriptor.sequence);
        if (fixture) {await checkAssemblyCommit(database, fixture); matches++;}
      } else if (descriptor.kind === 'consumed-slot') {
        assert.equal(body.ok, false);
        assert.equal(stages.admission.sdkCalls, 2);
        assert.equal(stages.admission.sqlStatements, 5);
        assert.equal(stages.business, undefined);
        assert.equal(stages.release, undefined);
      } else assert.equal(stages, null);
    }
    assert.equal(misses, 1);
    assert.equal(hits, 17);
    assert.equal(matches, 24);
    assert.equal((await database.prepare('SELECT count(*) total FROM diag_phase_slots WHERE used=1').first()).total, 36);
    assert.equal((await database.prepare('SELECT active_token FROM diag_phase_budget WHERE id=1').first()).active_token, null);
    assert.equal((await database.prepare("SELECT count(*) total FROM sqlite_master WHERE type='table' AND name GLOB 'gt_*'").first()).total, 0);
  } finally {
    await runtime.dispose();
  }
});

test('Wrangler dry-run compiles and validates the diagnostic multipart upload', async () => {
  const artifact = await buildWorkerUpload({
    name: plan.workerName,
    main: entry,
    account_id: 'a'.repeat(32),
    compatibility_date: '2026-08-06',
    workers_dev: true,
    preview_urls: false,
    vars: bindings(1000000),
    d1_databases: [{binding: 'DB', database_name: plan.databaseName, database_id: versionId}],
    version_metadata: {binding: 'AUTH_VERSION'},
    observability: {enabled: true, head_sampling_rate: 1},
    triggers: {crons: []}
  }, {environment: {PATH: process.env.PATH, NODE_ENV: 'test'}});
  assert.ok(artifact.byteLength > 0);
  assert.deepEqual([...artifact.parts].sort(), ['metadata', 'version-hash-entry-06.js', 'version-hash-entry-06.js.map']);
});
