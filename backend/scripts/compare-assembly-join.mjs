import assert from 'node:assert/strict';
import {readFileSync, writeFileSync, existsSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {Miniflare, createFetchMock} from 'miniflare';
import {mockMarketEvidence} from '../market-validation.mjs';
import {assessValuationEvidence} from '../market-evidence.mjs';
import {packDiagnosticUpload, uploadBounds} from '../diagnostics/evidence-upload.mjs';
import {assemblyReturnBoundaryFixture} from '../diagnostics/assembly-return-fixtures.mjs';

const schema = readFileSync(new URL('../diagnostics/shard-schema.sql', import.meta.url), 'utf8');
const fields = ['sdkCalls', 'sqlStatements', 'resultRowsJsonBytes', 'rowsRead', 'rowsWritten'];
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

async function fixtures() {
  const padded = mockMarketEvidence(5); padded.actionChecks[1].diagnosticPadding = 'x'.repeat(3800);
  const specific = mockMarketEvidence(5); specific.sessions.push({...specific.sessions[0], tc: specific.instruments[0].tc});
  const duplicate = structuredClone(specific); duplicate.sessions.push({...duplicate.sessions.at(-1)});
  const missing = mockMarketEvidence(5); missing.prices.shift();
  return [
    {name: 'generic-5', input: mockMarketEvidence(5)}, {name: 'generic-50', input: mockMarketEvidence(50)},
    {name: 'padded-5', input: padded}, {name: 'specific-5', input: specific},
    {name: 'duplicate-specific-5', input: duplicate}, {name: 'missing-price-5', input: missing},
    {name: 'escaped-near-limit-5', input: (await assemblyReturnBoundaryFixture(true)).input}
  ];
}

async function runMode(mode, prepared) {
  const fetchMock = createFetchMock(); fetchMock.disableNetConnect();
  const runtime = new Miniflare({modules: true, scriptPath: new URL('../diagnostics/assembly-join-runtime.mjs', import.meta.url).pathname,
    compatibilityDate: '2026-08-06', cf: false, host: '127.0.0.1', port: 0, fetchMock,
    d1Databases: {DB: 'local-assembly-join-' + mode}, bindings: {LOCAL_DIAGNOSTICS: 'synthetic-upload-only', ASSEMBLY_QUERY_MODE: mode},
    handleRuntimeStdio(stdout, stderr) {stdout.resume(); stderr.resume();}});
  const runs = [], samples = [], totals = Object.fromEntries(fields.map(field => [field, 0]));
  let disposed = false;
  try {
    const {DB: database} = await runtime.getBindings(); await database.exec(schema);
    async function call(action, values = {}, account = 'fixture-alice', expectedHttp = 200) {
      const requestText = JSON.stringify({action, account, ...values});
      assert.ok(new TextEncoder().encode(requestText).byteLength <= uploadBounds.requestBytes);
      const response = await runtime.dispatchFetch('https://fixture.invalid/local-upload', {method: 'POST', body: requestText});
      assert.equal(response.status, expectedHttp);
      const metrics = JSON.parse(response.headers.get('x-local-metrics'));
      assert.equal(metrics.metadataComplete, true);
      for (const field of fields) {
        assert.ok(Number.isSafeInteger(metrics[field]) && metrics[field] >= 0);
        totals[field] += metrics[field];
      }
      const body = await response.json();
      samples.push({action, status: response.status, phase: body.phase ?? null, processed: body.processed ?? null,
        metrics, resultHash: body.result ? hash(JSON.stringify(body.result)) : null});
      return body;
    }
    for (const [index, fixture] of prepared.entries()) {
      const start = samples.length;
      const {id} = await call('begin', {header: fixture.packed.header, key: 'joined-native-' + index, version: 'fixture-version'});
      assert.equal((await call('step', {id})).status, 'upload-incomplete');
      assert.equal((await call('step', {id}, 'fixture-bob')).status, 'not-found');
      for (const part of fixture.packed.parts) assert.equal((await call('append', {id, part})).status, 'accepted');
      assert.equal((await call('seal', {id})).status, 'sealed');
      let completed = false, steps = 0;
      for (; steps < 120; steps++) {
        const result = await call('step', {id});
        if (result.status === 'finished') {completed = true; break;}
        assert.equal(result.status, 'progress');
        assert.equal((await call('result', {id})).result, null);
      }
      assert.equal(completed, true);
      const result = (await call('result', {id})).result;
      assert.deepEqual(result, fixture.reference);
      assert.equal((await call('step', {id})).status, 'already-finished');
      const assembled = (await database.prepare('SELECT ordinal,payload,result FROM diag_inputs WHERE job=? ORDER BY ordinal').bind(id).all()).results;
      runs.push({name: fixture.name, count: fixture.input.instruments.length, samples: samples.slice(start),
        assembledHash: hash(JSON.stringify(assembled)), resultHash: hash(JSON.stringify(result)), resultStatus: result.status,
        payloads: assembled.map(row => row.payload), steps: steps + 1});
    }
    const isolated = await call('begin', {header: prepared[0].packed.header, key: 'revision-boundary', version: 'fixture-version'});
    await call('invalidate', {date: prepared[0].input.date});
    assert.equal((await call('step', {id: isolated.id})).status, 'revision-changed');
    const oversized = await runtime.dispatchFetch('https://fixture.invalid/local-upload', {method: 'POST', body: JSON.stringify({account: 'fixture-alice', padding: '中'.repeat(3000)})});
    assert.equal(oversized.status, 400);
    const production = await database.prepare("SELECT count(*) count FROM sqlite_master WHERE type='table' AND name LIKE 'gt_%'").first();
    assert.equal(production.count, 0);
    return {mode, runs, totals, requests: samples.length, oversizedRequestRejected: true, revisionAndOwnerBoundariesPassed: true, productionTablesAbsent: true};
  } finally {await runtime.dispose(); disposed = true; assert.equal(disposed, true);}
}

export async function collectAssemblyJoinComparison() {
  const prepared = await fixtures();
  for (const fixture of prepared) {
    fixture.packed = await packDiagnosticUpload(fixture.input);
    fixture.reference = assessValuationEvidence(fixture.input);
  }
  const baseline = await runMode('baseline', prepared), joined = await runMode('joined', prepared);
  assert.equal(baseline.requests, joined.requests);
  const comparisons = [];
  for (const [index, reference] of baseline.runs.entries()) {
    const candidate = joined.runs[index];
    assert.equal(candidate.assembledHash, reference.assembledHash);
    assert.equal(candidate.resultHash, reference.resultHash);
    assert.deepEqual(candidate.payloads, reference.payloads);
    assert.equal(candidate.samples.length, reference.samples.length);
    const phaseMetrics = [];
    for (const [sampleIndex, original] of reference.samples.entries()) {
      const actual = candidate.samples[sampleIndex];
      for (const key of ['action', 'status', 'phase', 'processed', 'resultHash']) assert.equal(actual[key], original[key]);
      assert.equal(actual.metrics.rowsWritten, original.metrics.rowsWritten);
      const assembled = original.action === 'step' && original.phase === 'assemble';
      assert.equal(actual.metrics.sdkCalls, original.metrics.sdkCalls - (assembled ? 1 : 0));
      assert.equal(actual.metrics.sqlStatements, original.metrics.sqlStatements - (assembled ? 1 : 0));
      if (assembled) phaseMetrics.push({processed: actual.processed, baseline: original.metrics, joined: actual.metrics});
    }
    comparisons.push({name: reference.name, count: reference.count, requests: reference.samples.length, resultStatus: reference.resultStatus,
      resultHash: reference.resultHash, assembledHash: reference.assembledHash, completePayloadsMatched: true, assembly: phaseMetrics});
  }
  const sourceNames = ['diagnostics/assembly-join.mjs', 'diagnostics/assembly-join-runtime.mjs', 'diagnostics/evidence-upload.mjs',
    'diagnostics/evidence-shards.mjs', 'diagnostics/upload-runtime.mjs', 'diagnostics/phase-probe-entry.mjs', 'diagnostics/shard-schema.sql',
    'diagnostics/assembly-return-fixtures.mjs', 'market-validation.mjs', 'market-evidence.mjs', 'scripts/compare-assembly-join.mjs'];
  return {version: 'backend v0.3.6 joined assembly local candidate', environment: 'local-native-workerd-d1',
    complete: true, fixtureCount: prepared.length, comparisons, modes: [baseline, joined].map(mode => ({mode: mode.mode, totals: mode.totals,
      requests: mode.requests, runtimeDisposed: true, productionTablesAbsent: mode.productionTablesAbsent,
      oversizedRequestRejected: mode.oversizedRequestRejected, revisionAndOwnerBoundariesPassed: mode.revisionAndOwnerBoundariesPassed})),
    sourceHashes: Object.fromEntries(sourceNames.map(name => [name, hash(readFileSync(new URL('../' + name, import.meta.url)))])),
    nativeScanDifferencesRetained: true, byteUnits: 'UTF8 JSON of returned D1 row arrays; not full SDK or wire bytes',
    cloudRequests: 0, cloudCpuMeasured: false, freeBudgetApproved: false, cpuRootCauseEstablished: false,
    productionChanged: false, sourceNetworkDisabled: true};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const destination = new URL('../market-assembly-join-local-v0.3.6.json', import.meta.url);
  assert.equal(existsSync(destination), false, 'Archived local result already exists');
  const result = await collectAssemblyJoinComparison();
  writeFileSync(destination, JSON.stringify(result, null, 2) + '\n', {flag: 'wx'});
  console.log(JSON.stringify({complete: result.complete, fixtures: result.fixtureCount, modes: result.modes, cloudCpuMeasured: false}));
}
