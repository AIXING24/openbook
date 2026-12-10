import test from 'node:test';
import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {fileURLToPath} from 'node:url';
import {wrapperVariants, wrapperSources, frozenWrapperSources, validateWrapperMetrics} from '../diagnostics/assembly-wrapper-local.mjs';

const root = fileURLToPath(new URL('../diagnostics/', import.meta.url));
async function moduleFor(variant) {
  const source = wrapperSources(variant);
  const bundle = await build({stdin: {contents: source.entry, resolveDir: root, sourcefile: 'local-test-entry.mjs'},
    bundle: true, write: false, format: 'esm', platform: 'browser', plugins: [{name: 'local-meter', setup(builder) {
      builder.onLoad({filter: /\/phase-probe-entry\.mjs$/}, () => ({contents: source.meter, loader: 'js', resolveDir: root}));
    }}]});
  return import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64'));
}
const id = '22222222-2222-4222-8222-222222222222';
const workerFor = async variant => (await moduleFor(variant)).createAssemblyCloudProbe({clock: () => Date.parse('2026-12-10T00:05:00.000Z'), onEvent: () => {}});
const environment = () => ({VALIDATION_MODE: 'isolated-phase-probes-only', PHASE_PROBE_PREFIX: 'market-phase-controls-05',
  AUTH_PROBE_RELEASE: 'gaintrace-assembly-query-v0.3.6-02', VALIDATION_TOKEN: 'a'.repeat(64),
  VALIDATION_STARTED_AT: '2026-12-10T00:00:00.000Z', VALIDATION_EXPIRES_AT: '2026-12-10T00:30:00.000Z', AUTH_VERSION: {id}});
function request({path = '/not-phase-probe', authorized = true, body = '{}', sequence = '1'} = {}) {
  return new Request('https://fixture.invalid' + path, {method: 'POST', headers: {
    'x-run-attempt': '5', 'x-probe-sequence': sequence, ...(authorized ? {authorization: 'Bearer ' + 'a'.repeat(64)} : {})}, body});
}

test('all seven single-variable source clones compile; full uses the frozen body with only a pinned local clock', async () => {
  const original = frozenWrapperSources();
  assert.equal(wrapperSources('full').meter, original.meter);
  assert.equal(wrapperSources('full').entry.includes('localPinnedClock'), true);
  for (const variant of wrapperVariants) assert.equal(typeof (await moduleFor(variant)).default.fetch, 'function');
  assert.throws(() => wrapperSources('production'));
  assert.throws(() => wrapperSources('bytes-off', {...original, meter: original.meter.replace('current.resultRowsJsonBytes +=', 'changed +=')}));
});

test('cached version hash matches frozen entry across ID changes, malformed binding and throwing getter', async () => {
  const full = await workerFor('full'), cached = await workerFor('version-cache');
  for (const binding of [{id}, {id}, {id: '33333333-3333-4333-8333-333333333333'}, {id: 'invalid'}, null, {get id() {throw Error('local test');}}, {id}]) {
    const env = {...environment(), AUTH_VERSION: binding};
    const original = await full.fetch(request(), env), actual = await cached.fetch(request(), env);
    assert.equal(actual.status, original.status);
    assert.equal(actual.headers.get('x-probe-version'), original.headers.get('x-probe-version'));
    assert.deepEqual(await actual.json(), await original.json());
  }
});

test('every clone rejects bad authorization, expired lifetime, wrong route and oversized body without D1 access', async () => {
  for (const variant of wrapperVariants) {
    const worker = await workerFor(variant), env = environment();
    Object.defineProperty(env, 'DB', {get() {assert.fail('Rejected request reached D1');}});
    assert.equal((await worker.fetch(request({authorized: false}), env)).status, 401);
    assert.equal((await worker.fetch(request(), {...env, VALIDATION_EXPIRES_AT: '2026-12-10T00:04:00.000Z'})).status, 401);
    assert.equal((await worker.fetch(request(), env)).status, 400);
    assert.equal((await worker.fetch(request({path: '/phase-probe', body: 'x'.repeat(1025)}), env)).status, 400);
  }
});

test('control-only graph rejects a valid business slot before claiming anything', async () => {
  const worker = await workerFor('lean-control'), env = environment();
  Object.defineProperty(env, 'DB', {get() {assert.fail('Control-only graph claimed business slot');}});
  assert.equal((await worker.fetch(request({path: '/phase-probe', sequence: '2', body: JSON.stringify({probe: 'fixed-assembly-query', sequence: 2})}), env)).status, 400);
});

test('unknown byte or first-row D1 metadata stays unknown; wrong SDK/SQL and fabricated zero reject', () => {
  const expected = {admission: {sdkCalls: 1, sqlStatements: 4, resultRowsJsonBytes: 20, rowsRead: 8, rowsWritten: 3, metadataComplete: true}};
  validateWrapperMetrics({admission: {...expected.admission, resultRowsJsonBytes: null}}, expected, 'bytes-off');
  validateWrapperMetrics({admission: {...expected.admission, rowsRead: null, rowsWritten: null, metadataComplete: false}}, expected, 'first-native');
  for (const variant of ['first-native', 'first-all']) assert.throws(() => validateWrapperMetrics({admission: {...expected.admission, metadataComplete: false, rowsRead: 0, rowsWritten: 0}}, expected, variant));
  assert.throws(() => validateWrapperMetrics({admission: {...expected.admission, resultRowsJsonBytes: 0}}, expected, 'bytes-off'));
  assert.throws(() => validateWrapperMetrics({admission: {...expected.admission, sqlStatements: 3}}, expected, 'full'));
});

test('native-first pair changes only SDK first/all; identical row-only counters cannot pretend to know scanned rows', async () => {
  const allSource = wrapperSources('first-all').meter, nativeSource = wrapperSources('first-native').meter;
  assert.equal(nativeSource, allSource.replace('const result = await raw.all(); const row = result.results[0] ?? null;', 'const row = await raw.first();'));
  for (const variant of ['first-all', 'first-native']) {
    const source = wrapperSources(variant).meter;
    const start = source.indexOf('export function countPhaseProbeDatabase('), end = source.indexOf('\nfunction authorized(', start);
    const contents = 'const encoder = new TextEncoder();\n' + source.slice(start, end);
    const {countPhaseProbeDatabase} = await import('data:text/javascript;base64,' + Buffer.from(contents).toString('base64'));
    for (const row of [null, {payload: '中\\"', ordinal: 1}]) {
      const calls = [], result = {results: row === null ? [] : [row], meta: {rows_read: 100, rows_written: 0}};
      const statement = {async all() {calls.push('all'); return result;}, async first() {calls.push('first'); return row;}};
      const counted = countPhaseProbeDatabase({prepare: () => statement});
      assert.deepEqual(await counted.database.prepare('SELECT payload,ordinal FROM diag_records LIMIT 1').first(), row);
      assert.deepEqual(calls, [variant === 'first-all' ? 'all' : 'first']);
      assert.equal(counted.stages.admission.sdkCalls, 1);
      assert.equal(counted.stages.admission.rowsRead, null);
      assert.equal(counted.stages.admission.rowsWritten, null);
      assert.equal(counted.stages.admission.metadataComplete, false);
      assert.equal(counted.stages.admission.resultRowsJsonBytes, new TextEncoder().encode(JSON.stringify(result.results)).byteLength);
    }
  }
});
