import assert from 'node:assert/strict';
import {readFileSync, writeFileSync, existsSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {Miniflare, createFetchMock} from 'miniflare';
import {localDiagnosticDatabase} from '../diagnostics/local-sqlite.mjs';
import entry from '../diagnostics/pair-ab-entry.mjs';
import {pairAbPlan} from '../diagnostics/pair-ab-plan.mjs';
import {runPairAbChecks} from './run-pair-ab-checks.mjs';

function modelDatabase(database) {
  function wrap(raw) {
    return {bind(...values) {return wrap(raw.bind(...values));}, all() {const result = raw.all(); return {...result, meta: {rows_read: result.results.length, rows_written: 0, duration: 0}};}, run() {
      const result = raw.run();
      return {...result, meta: {...result.meta, rows_read: result.results?.length ?? 0, rows_written: result.meta.changes, duration: 0}};
    }};
  }
  return {prepare(sql) {return wrap(database.prepare(sql));}, batch: database.batch.bind(database)};
}

export async function rehearsePairAb({native = false} = {}) {
  assert.equal(typeof native, 'boolean');
  const runtimes = new Map(), databases = new Map(), environments = new Map(), now = Date.now(), token = 'b'.repeat(64), log = console.log;
  const schema = readFileSync(new URL('../diagnostics/shard-schema.sql', import.meta.url), 'utf8');
  try {
    console.log = () => {};
    for (const target of pairAbPlan.targets) {
      const bindings = {PAIR_AB_VALIDATION: 'isolated-assembly-pair-only', PAIR_AB_MODE: target.mode, VALIDATION_MODE: 'isolated-upload-only', VALIDATION_TOKEN: token, VALIDATION_STARTED_AT: new Date(now - 1000).toISOString(), VALIDATION_EXPIRES_AT: new Date(now + 900000).toISOString()};
      if (native) {
        const fetchMock = createFetchMock(); fetchMock.disableNetConnect();
        const runtime = new Miniflare({modules: true, scriptPath: new URL('../diagnostics/pair-ab-entry.mjs', import.meta.url).pathname, compatibilityDate: '2026-08-06', cf: false, host: '127.0.0.1', port: 0, fetchMock, handleRuntimeStdio(stdout, stderr) {stdout.resume(); stderr.resume();}, d1Databases: {DB: 'local-pair-ab-' + target.mode}, bindings});
        runtimes.set(target.mode, runtime);
        const {DB: database} = await runtime.getBindings(); databases.set(target.mode, database); await database.exec(schema);
      } else {
        const database = localDiagnosticDatabase(); databases.set(target.mode, database); database.exec(schema);
        environments.set(target.mode, {...bindings, DB: modelDatabase(database)});
      }
    }
    const report = await runPairAbChecks({call: async (mode, body, sequence, authorized) => {
      const options = {method: 'POST', headers: {'x-validation-sequence': String(sequence), ...(authorized ? {authorization: 'Bearer ' + token} : {})}, body: JSON.stringify(body)};
      const response = native ? await runtimes.get(mode).dispatchFetch('https://fixture.invalid/local-upload', options) : await entry.fetch(new Request('https://fixture.invalid/local-upload', options), environments.get(mode));
      return {httpStatus: response.status, payload: await response.json(), database: response.headers.has('x-validation-db') ? JSON.parse(response.headers.get('x-validation-db')) : null, sdk: response.headers.has('x-validation-sdk') ? JSON.parse(response.headers.get('x-validation-sdk')) : null, sequence: response.headers.has('x-validation-sequence') ? Number(response.headers.get('x-validation-sequence')) : null};
    }});
    for (const database of databases.values()) assert.equal((await database.prepare("SELECT count(*) count FROM sqlite_master WHERE type='table' AND name LIKE 'gt_%'").first()).count, 0);
    return {...report, runtime: native ? 'Local native Workerd/D1' : 'Socket-free Node SQLite', nativeWorkerdExecuted: native, realLocalD1MetadataMeasured: native, modelledMetadataUsed: !native, productionTablesAbsent: true, sourceNetworkDisabled: true, cloudRequests: 0};
  } finally {
    console.log = log;
    await Promise.all([...runtimes.values()].map(runtime => runtime.dispose()));
    if (!native) for (const database of databases.values()) database.close();
  }
}

export function pairAbPreparationSummary(report) {
  assert.equal(report.complete, true);
  return {runtime: report.runtime, complete: report.complete, nativeWorkerdExecuted: report.nativeWorkerdExecuted, realLocalD1MetadataMeasured: report.realLocalD1MetadataMeasured, modelledMetadataUsed: report.modelledMetadataUsed, pairs: report.pairs.length, dispatches: report.attempts.length, boundaries: report.boundaries.length, productionTablesAbsent: report.productionTablesAbsent, groups: report.groups, runs: report.runs, maxRequestBytes: Math.max(...report.pairs.flatMap(pair => pair.stages.map(stage => stage.requestBytes))), sourceNetworkDisabled: true, runtimesDisposedBeforeReturn: true};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    assert.equal(process.argv.length, 2);
    const output = new URL('../market-pair-ab-preparation-local-v0.3.6-r2.json', import.meta.url);
    assert.ok(!existsSync(output), 'Preparation report already exists');
    const sourceHashes = {};
    for (const file of ['diagnostics/pair-ab-plan.mjs', 'diagnostics/pair-ab-entry.mjs', 'diagnostics/pair-ab-control.mjs', 'diagnostics/assembly-pair.mjs', 'diagnostics/assembly-return-fixtures.mjs', 'diagnostics/upload-cloud.mjs', 'diagnostics/upload-runtime.mjs', 'diagnostics/upload-io-profile.mjs', 'diagnostics/local-sqlite.mjs', 'diagnostics/evidence-upload.mjs', 'diagnostics/evidence-shards.mjs', 'diagnostics/prepared-evidence.mjs', 'diagnostics/shard-schema.sql', 'scripts/run-pair-ab-checks.mjs', 'scripts/rehearse-pair-ab.mjs', 'scripts/profile-upload-io.mjs', 'scripts/cloud-pair-ab-control.mjs', 'scripts/with-cloudflare-trust.mjs', 'tests/market-pair-ab.test.mjs', 'tests/market-pair-ab-control.test.mjs', 'tests/market-pair-ab-sqlite.test.mjs', 'tests/market-pair-ab-workerd.test.mjs', 'tests/market-pair-ab-report.test.mjs', 'tests/cloudflare-trust.test.mjs', 'storage.mjs', 'validation.mjs', 'market-cpu-repeat.mjs', 'market-evidence.mjs', 'market-validation.mjs']) sourceHashes[file] = createHash('sha256').update(readFileSync(new URL('../' + file, import.meta.url))).digest('hex');
    const socketFree = pairAbPreparationSummary(await rehearsePairAb()), native = pairAbPreparationSummary(await rehearsePairAb({native: true}));
    const report = {version: pairAbPlan.version, checkedAt: new Date().toISOString(), complete: true, syntheticOnly: true, sourceHashes, plan: pairAbPlan, socketFree, native, cloudRequests: 0, cloudCpuMeasured: false, cloudCleanupVerified: false, deployed: false, freeBudgetApproved: false, scheduledCompletionTested: false, productionChanged: false, countersAndLogsAddSymmetricOverhead: true};
    writeFileSync(output, JSON.stringify(report, null, 2) + '\n', {flag: 'wx'});
    console.log(JSON.stringify({complete: true, dispatchesPerRehearsal: native.dispatches, cloudRequests: 0, cloudCpuMeasured: false}));
  } catch {console.error('Local pair preparation incomplete; no cloud CPU or budget conclusion.'); process.exitCode = 1;}
}
