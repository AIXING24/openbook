import assert from 'node:assert/strict';
import {readFileSync, writeFileSync, mkdtempSync, rmSync, existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, dirname} from 'node:path';
import {performance} from 'node:perf_hooks';
import {pathToFileURL, fileURLToPath} from 'node:url';
import {build} from 'esbuild';
import {Miniflare, createFetchMock} from 'miniflare';
import {wrapperVariants, wrapperCycles, wrapperReplicas, frozenWrapperSources, wrapperSources,
  sha256, summarizeLocalSamples, validateWrapperMetrics} from '../diagnostics/assembly-wrapper-local.mjs';
import {prepareAssemblyFixtures, seedAssemblyFixtures, checkAssemblyCommit} from '../diagnostics/assembly-cloud-preparation.mjs';
import {assemblyCloudPlan as plan, assemblyCloudAttempts} from '../diagnostics/assembly-cloud-plan-05.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const tables = ['diag_contexts', 'diag_records', 'diag_uploads', 'diag_inputs', 'diag_closes', 'diag_jobs',
  'diag_phase_slots', 'diag_phase_budget', 'diag_phase_payloads'];
const archived = JSON.parse(readFileSync(new URL('../market-phase-controls-05-checks-v0.3.6.json', import.meta.url)));
const requestUrl = path => 'https://fixture.invalid' + path;
function request(descriptor, clientAttempt) {
  return {url: requestUrl(descriptor.path), init: {method: 'POST', headers: {'content-type': 'application/json',
    'x-run-attempt': String(clientAttempt), 'x-probe-sequence': String(descriptor.sequence),
    ...(descriptor.ready ? {'x-auth-sequence': String(descriptor.sequence)} : {}),
    ...(descriptor.authorized ? {authorization: 'Bearer ' + 'a'.repeat(64)} : {})},
    body: typeof descriptor.body === 'string' ? descriptor.body : JSON.stringify(descriptor.body)}};
}
async function reset(database, fixtures) {
  for (const table of tables) await database.prepare('DELETE FROM ' + table).run();
  const statements = [];
  for (const [table, rows] of Object.entries(fixtures.tables)) for (const row of rows) {
    const columns = Object.keys(row);
    statements.push(database.prepare('INSERT INTO ' + table + '(' + columns.join(',') + ') VALUES(' + columns.map(() => '?').join(',') + ')').bind(...Object.values(row)));
  }
  for (let offset = 0; offset < statements.length; offset += 50) await database.batch(statements.slice(offset, offset + 50));
}

async function bundled(variant, frozen, directory) {
  const changed = wrapperSources(variant, frozen), outfile = join(directory, variant + '.mjs');
  const bundle = await build({entryPoints: [join(root, 'diagnostics/assembly-cloud-entry-05.mjs')], outfile,
    bundle: true, format: 'esm', platform: 'browser', target: 'es2022', metafile: true,
    plugins: [{name: 'local-frozen-wrapper-seams', setup(builder) {
      builder.onLoad({filter: /\/(assembly-cloud-entry-05|phase-probe-entry)\.mjs$/}, args => ({
        contents: args.path.endsWith('/assembly-cloud-entry-05.mjs') ? changed.entry : changed.meter,
        loader: 'js', resolveDir: join(root, 'diagnostics')}));
    }}]});
  const content = readFileSync(outfile);
  assert.ok(!content.toString().includes('a'.repeat(64)), 'No local binding token in artifact');
  return {outfile, bytes: content.byteLength, sha256: sha256(content), modules: Object.keys(bundle.metafile.inputs).length,
    changedSourceHashes: changed.sourceHashes};
}

async function runVariant({variant, replica, fixtures, artifact}) {
  const mock = createFetchMock(); mock.disableNetConnect();
  const runtime = new Miniflare({name: 'gaintrace-local-wrapper', modules: true, modulesRoot: dirname(artifact.outfile), scriptPath: artifact.outfile,
    compatibilityDate: '2026-08-06', cf: false, host: '127.0.0.1', port: 0, fetchMock: mock,
    d1Databases: {DB: 'local-wrapper-' + variant + '-' + replica},
    bindings: {VALIDATION_MODE: plan.mode, PHASE_PROBE_PREFIX: plan.prefix, AUTH_PROBE_RELEASE: plan.release,
      VALIDATION_TOKEN: 'a'.repeat(64), VALIDATION_STARTED_AT: '2026-12-10T00:00:00.000Z',
      VALIDATION_EXPIRES_AT: '2026-12-10T00:30:00.000Z', AUTH_VERSION: {id: '22222222-2222-4222-8222-222222222222'}},
    handleRuntimeStdio(stdout, stderr) {stdout.resume(); stderr.resume();}});
  const samples = [], boundaryStatuses = [], readinessStatuses = [];
  let commits = 0, calls = 0, firstWallMs, disposed = false;
  try {
    const database = (await runtime.getBindings()).DB;
    assert.equal(await seedAssemblyFixtures(database, fixtures), 332);
    const invoke = async (descriptor, clientAttempt) => {
      const {url, init} = request(descriptor, clientAttempt), start = performance.now();
      const response = await runtime.dispatchFetch(url, init), wallMs = performance.now() - start;
      const text = await response.text(); calls++;
      assert.equal(response.status, descriptor.expectedStatus);
      const result = JSON.parse(text);
      return {response, result, wallMs};
    };
    const expected = assemblyCloudAttempts();
    for (let cycle = 1; cycle <= wrapperCycles; cycle++) {
      if (cycle > 1) await reset(database, fixtures);
      for (const [index, descriptor] of expected.entries()) {
        if (variant === 'lean-control' && descriptor.kind === 'probe' && descriptor.mode !== 'control') continue;
        const {response, result, wallMs} = await invoke(descriptor, index + 5);
        if (cycle === 1 && index === 0) firstWallMs = wallMs;
        if (descriptor.kind === 'probe') {
          assert.deepEqual(result, {ok: true});
          const metrics = JSON.parse(response.headers.get('x-probe-meta'));
          validateWrapperMetrics(metrics, archived.attempts[index].stages, variant);
          assert.equal(response.headers.get('x-probe-version'), sha256('22222222-2222-4222-8222-222222222222'));
          const fixture = fixtures.business.find(item => item.selected.sequence === descriptor.sequence);
          if (fixture) {await checkAssemblyCommit(database, fixture); commits++;}
          samples.push({cycle, sequence: descriptor.sequence, mode: descriptor.mode, padded: descriptor.padded,
            round: descriptor.round, wallMs, metrics});
        } else boundaryStatuses.push({cycle, kind: descriptor.kind, status: response.status});
      }
      assert.equal((await database.prepare('SELECT active_token FROM diag_phase_budget WHERE id=1').first()).active_token, null);
      assert.equal((await database.prepare('SELECT count(*) count FROM diag_phase_slots WHERE used=1').first()).count, variant === 'lean-control' ? 6 : 18);
    }
    for (let sequence = 1; sequence <= 4; sequence++) {
      const descriptor = {ready: true, authorized: true, sequence, path: plan.readinessPath,
        body: {probe: 'fixed-stage-readiness', sequence}, expectedStatus: 200};
      const {result} = await invoke(descriptor, sequence);
      assert.equal(result.ready, true); assert.equal(result.databaseAccessed, false);
      readinessStatuses.push(200);
    }
    assert.equal((await database.prepare("SELECT count(*) count FROM sqlite_master WHERE type='table' AND name GLOB 'gt_*'").first()).count, 0);
    if (variant === 'lean-control') {
      const selected = expected.find(item => item.mode === 'baseline');
      assert.equal((await invoke({...selected, expectedStatus: 400}, 6)).response.status, 400);
    }
  } finally {await runtime.dispose(); disposed = true;}
  return {variant, replica, calls, originalCommitsMatched: commits, firstControlDispatchWallMs: firstWallMs,
    runtimeDisposed: disposed, controlOnly: variant === 'lean-control', localBoundaryStatuses: boundaryStatuses,
    readinessStatuses, samples, timingUnits: 'Host dispatch wall ms excluding response-body read and assertions; includes IPC/HTTP/D1 wait, not billed CPU'};
}

export async function collectWrapperLocal() {
  const frozen = frozenWrapperSources(), fixtures = await prepareAssemblyFixtures();
  const directory = mkdtempSync(join(tmpdir(), 'gaintrace-wrapper-local-'));
  const runs = [], artifacts = [];
  let temporaryArtifactsRemoved = false;
  try {
    for (const variant of wrapperVariants) artifacts.push({variant, ...await bundled(variant, frozen, directory)});
    for (let replica = 1; replica <= wrapperReplicas; replica++) {
      const order = replica === 2 ? [...wrapperVariants].reverse() : [...wrapperVariants];
      for (const variant of order) {
        const run = await runVariant({variant, replica, fixtures, artifact: artifacts.find(item => item.variant === variant)});
        runs.push(run);
        console.log(JSON.stringify({localOnly: true, variant, replica, calls: run.calls, commits: run.originalCommitsMatched, runtimeDisposed: run.runtimeDisposed}));
      }
    }
  } finally {rmSync(directory, {recursive: true, force: true}); temporaryArtifactsRemoved = !existsSync(directory);}
  const groups = wrapperVariants.flatMap(variant => ['control', 'baseline', 'joined'].flatMap(mode => [false, true].flatMap(padded => {
    const selected = runs.filter(run => run.variant === variant).flatMap(run => run.samples.filter(sample => sample.mode === mode && sample.padded === padded));
    if (!selected.length) return [];
    return [{variant, mode, padded, samples: selected.length,
      firstCycleWallMs: summarizeLocalSamples(selected.filter(sample => sample.cycle === 1).map(sample => sample.wallMs)),
      repeatedCycleWallMs: summarizeLocalSamples(selected.filter(sample => sample.cycle > 1).map(sample => sample.wallMs))}];
  })));
  const firstControls = wrapperVariants.map(variant => ({variant, valuesMs: runs.filter(run => run.variant === variant).map(run => run.firstControlDispatchWallMs)}));
  const sourceNames = ['diagnostics/assembly-wrapper-local.mjs', 'scripts/diagnose-assembly-wrapper-local.mjs'];
  return {version: 'backend v0.3.6 assembly wrapper local isolation', environment: 'local-native-workerd-d1',
    complete: true, syntheticOnly: true, cloudRequests: 0, outboundNetworkDisabled: true, cronEnabled: false,
    productionChanged: false, cloudCpuMeasured: false, cpuRootCauseEstablished: false, freeBudgetApproved: false,
    historicalCloudPeakMs: 25.699, historicalVerdictPreserved: true,
    variants: wrapperVariants, replicas: wrapperReplicas, cycles: wrapperCycles,
    calls: runs.reduce((total, run) => total + run.calls, 0), originalCommitsMatched: runs.reduce((total, run) => total + run.originalCommitsMatched, 0),
    artifacts: artifacts.map(({outfile, ...publicArtifact}) => publicArtifact), firstControls, groups, runs,
    executionSourceHashes: frozen.executionSourceHashes,
    diagnosticSourceHashes: Object.fromEntries(sourceNames.map(name => [name, sha256(readFileSync(new URL('../' + name, import.meta.url)))])),
    cleanup: {runtimesDisposed: runs.filter(run => run.runtimeDisposed).length, temporaryArtifactsRemoved},
    limitations: 'Fresh local Workerd with prepared D1, not Cloudflare placement or billing CPU. First business control is deliberately called before readiness for local cold-path observation; this is not a cloud deployment sequence. Three replicas with one reversed order; first cycle already warms later slots. Reset/setup/audit outside dispatch timing. Native-first vs all-first share identical row-only counters, unavailable row-read/write metadata stays null. Bytes-off reports null for unmeasured byte counts. Lean graph supports control only and refuses business. Log-off removes emission serialization only, still constructs events and response headers. No wall-time subtraction is pure CPU; no root cause, cold-start causality, universal fix or production adoption claimed.'};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const destination = new URL('../market-assembly-wrapper-local-v0.3.6.json', import.meta.url);
  assert.equal(existsSync(destination), false, 'Local archive already exists; do not overwrite');
  const report = await collectWrapperLocal();
  writeFileSync(destination, JSON.stringify(report, null, 2) + '\n', {flag: 'wx'});
  console.log(JSON.stringify({complete: report.complete, calls: report.calls, originalCommitsMatched: report.originalCommitsMatched, cleanup: report.cleanup, cloudCpuMeasured: false}));
}
