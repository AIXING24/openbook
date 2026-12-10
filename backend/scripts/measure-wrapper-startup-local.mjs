import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {performance} from 'node:perf_hooks';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';
import {Miniflare, createFetchMock} from 'miniflare';
import {frozenWrapperSources, wrapperSources, sha256} from '../diagnostics/assembly-wrapper-local.mjs';

const destination = new URL('../market-wrapper-startup-local-v0.3.6.json', import.meta.url);
assert.equal(existsSync(destination), false, 'Do not overwrite startup evidence');
const root = fileURLToPath(new URL('../diagnostics/', import.meta.url));
const frozen = frozenWrapperSources(), directory = mkdtempSync(join(tmpdir(), 'gaintrace-wrapper-startup-'));
const runs = [];
try {
  for (let replica = 1; replica <= 3; replica++) for (const variant of replica === 2 ? ['lean-control', 'full'] : ['full', 'lean-control']) {
    const source = wrapperSources(variant, frozen), outfile = join(directory, variant + '.mjs');
    await build({stdin: {contents: source.entry, resolveDir: root, sourcefile: 'local-startup-entry.mjs'},
      bundle: true, outfile, format: 'esm', platform: 'browser', plugins: [{name: 'local-startup-meter', setup(builder) {
        builder.onLoad({filter: /\/phase-probe-entry\.mjs$/}, () => ({contents: source.meter, loader: 'js', resolveDir: root}));
      }}]});
    const mock = createFetchMock(); mock.disableNetConnect();
    const start = performance.now();
    const runtime = new Miniflare({name: 'gaintrace-local-startup', modules: true, modulesRoot: directory,
      scriptPath: outfile, cf: false, compatibilityDate: '2026-08-06', host: '127.0.0.1', port: 0,
      fetchMock: mock, d1Databases: {DB: 'local-startup-' + variant + replica},
      bindings: {VALIDATION_MODE: 'isolated-phase-probes-only', PHASE_PROBE_PREFIX: 'market-phase-controls-05',
        AUTH_PROBE_RELEASE: 'gaintrace-assembly-query-v0.3.6-02', VALIDATION_TOKEN: 'a'.repeat(64),
        VALIDATION_STARTED_AT: '2026-12-10T00:00:00.000Z', VALIDATION_EXPIRES_AT: '2026-12-10T00:30:00.000Z',
        AUTH_VERSION: {id: '22222222-2222-4222-8222-222222222222'}},
      handleRuntimeStdio(stdout, stderr) {stdout.resume(); stderr.resume();}});
    let row;
    try {
      await runtime.getBindings();
      const readyWallMs = performance.now() - start, dispatchStart = performance.now();
      const response = await runtime.dispatchFetch('https://fixture.invalid/not-phase-probe', {method: 'POST',
        headers: {'x-run-attempt': '5', authorization: 'Bearer ' + 'a'.repeat(64)}, body: '{}'});
      const firstDispatchWallMs = performance.now() - dispatchStart;
      assert.equal(response.status, 400);
      assert.deepEqual(await response.json(), {error: 'Fixed comparison route required'});
      row = {replica, variant, readyWallMs, firstDispatchWallMs, responseStatus: 400,
        bundleBytes: readFileSync(outfile).byteLength, sqlExecuted: 0, runtimeDisposed: false};
    } finally {await runtime.dispose(); if (row) row.runtimeDisposed = true;}
    runs.push(row);
    console.log(JSON.stringify({localStartupOnly: true, replica, variant, runtimeDisposed: row.runtimeDisposed}));
  }
} finally {rmSync(directory, {recursive: true, force: true});}
const sourceNames = ['diagnostics/assembly-wrapper-local.mjs', 'scripts/measure-wrapper-startup-local.mjs'];
const report = {version: 'backend v0.3.6 local wrapper startup separation', environment: 'local-native-workerd',
  complete: true, syntheticOnly: true, databaseBound: true, sqlExecuted: 0, calls: 6, runs,
  cleanup: {runtimesDisposed: 6, temporaryArtifactsRemoved: !existsSync(directory)},
  cloudRequests: 0, outboundNetworkDisabled: true, cloudCpuMeasured: false, cpuRootCauseEstablished: false,
  freeBudgetApproved: false, productionChanged: false, executionSourceHashes: frozen.executionSourceHashes,
  diagnosticSourceHashes: Object.fromEntries(sourceNames.map(name => [name, sha256(readFileSync(new URL('../' + name, import.meta.url)))])),
  limitations: 'Host time from Miniflare construction through getBindings includes processes, services, compilation and module evaluation, not isolated module CPU or cloud cold-start billing. First HTTP response separately timed after readiness. D1 is bound but the identical rejected route executes no SQL. Three replicas and reversed second order do not prove universal improvement. Do not attribute prepared-D1 first dispatch timing from the business replay to module initialization.'};
writeFileSync(destination, JSON.stringify(report, null, 2) + '\n', {flag: 'wx'});
