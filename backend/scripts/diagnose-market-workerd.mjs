import assert from 'node:assert/strict';
import {readFileSync, writeFileSync} from 'node:fs';
import {performance} from 'node:perf_hooks';
import {Miniflare, createFetchMock} from 'miniflare';
import {runtimeKinds, sampleSummary, summarizeCpuProfile, summarizeHeapProfile} from '../diagnostics/runtime-probes.mjs';

function bounded(promise, milliseconds = 10000) {
  let timer;
  return Promise.race([promise, new Promise((resolve, reject) => {timer = setTimeout(() => reject(Error('Local runtime diagnostic timed out')), milliseconds);})]).finally(() => clearTimeout(timer));
}
async function connect(runtime) {
  const inspector = await bounded(runtime.getInspectorURL());
  const discovery = new URL('/json/list', inspector);
  discovery.protocol = 'http:';
  assert.equal(discovery.hostname, '127.0.0.1');
  const targets = await bounded((await fetch(discovery, {signal: AbortSignal.timeout(10000)})).json());
  const matching = targets.filter(target => target.id === 'core:user:gaintrace-local-runtime');
  assert.equal(matching.length, 1);
  const target = new URL(matching[0].webSocketDebuggerUrl);
  assert.equal(target.hostname, '127.0.0.1');
  const socket = new WebSocket(target), pending = new Map();
  let sequence = 0;
  try {
    await bounded(new Promise((resolve, reject) => {socket.addEventListener('open', resolve, {once: true}); socket.addEventListener('error', () => reject(Error('Local inspector connection failed')), {once: true});}));
  } catch (error) {socket.close(); throw error;}
  socket.addEventListener('message', event => {
    const message = JSON.parse(event.data), task = pending.get(message.id);
    if (!task) return;
    pending.delete(message.id);
    if (message.error) task.reject(Object.assign(Error('Inspector method unavailable'), {code: message.error.code}));
    else task.resolve(message.result);
  });
  return {post(method, params = {}) {
    const id = ++sequence;
    return bounded(new Promise((resolve, reject) => {pending.set(id, {resolve, reject}); socket.send(JSON.stringify({id, method, params}));})).finally(() => pending.delete(id));
  }, close() {for (const task of pending.values()) task.reject(Error('Inspector closed')); pending.clear(); socket.close();}};
}

const runs = [];
for (const [index, kind] of ['control', ...runtimeKinds, ...runtimeKinds.toReversed()].entries()) {
  const prewarm = index > 4, fetchMock = createFetchMock();
  fetchMock.disableNetConnect();
  const runtime = new Miniflare({name: 'gaintrace-local-runtime', modules: true, scriptPath: new URL('../diagnostics/native-runtime.mjs', import.meta.url).pathname, compatibilityDate: '2026-08-06', cf: false, host: '127.0.0.1', port: 0, inspectorPort: 0, inspectorHost: '127.0.0.1', fetchMock});
  let inspector;
  try {
    await bounded(runtime.ready);
    async function call(targetKind = kind, mode = 'single') {
      const response = await bounded(runtime.dispatchFetch('https://fixture.invalid/local-runtime?kind=' + targetKind + '&mode=' + mode));
      assert.equal(response.status, 200);
      const result = await response.json();
      assert.equal(result.synthetic, true);
      assert.equal(result.cloudCpuMeasured, false);
      if (runtimeKinds.includes(targetKind)) {assert.equal(result.verified, mode === 'sample' ? 512 : 1); assert.equal(result.inputUnchanged, true);}
      return result;
    }
    let prewarmWallMs = null;
    if (prewarm) {const start = performance.now(); await call('prewarm'); prewarmWallMs = performance.now() - start;}
    const wallSamples = [];
    for (let attempt = 0; attempt < 33; attempt++) {const start = performance.now(); await call(); wallSamples.push(performance.now() - start);}
    const run = {kind, prewarm, localRuntimeFresh: true, prewarmWallMs, firstWallMs: wallSamples[0], repeatedWallMs: sampleSummary(wallSamples.slice(1)), wallSamples, allResultsVerified: true};
    if (prewarm && kind.endsWith('-50')) {
      inspector = await connect(runtime);
      await inspector.post('Profiler.enable');
      await inspector.post('Profiler.setSamplingInterval', {interval: 1000});
      await inspector.post('Profiler.start');
      for (let batch = 0; batch < 4; batch++) await call(kind, 'sample');
      run.cpuProfile = {...summarizeCpuProfile((await inspector.post('Profiler.stop')).profile), gateCalls: 2048, repeatedWithinRequest: true};
      try {
        await inspector.post('HeapProfiler.enable');
        await inspector.post('HeapProfiler.startSampling', {samplingInterval: 1024, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true});
        for (let batch = 0; batch < 4; batch++) await call(kind, 'sample');
        run.heapProfile = {...summarizeHeapProfile((await inspector.post('HeapProfiler.stopSampling')).profile), gateCalls: 2048, repeatedWithinRequest: true};
      } catch (error) {
        if (![-32601, -32000].includes(error.code)) throw error;
        run.heapProfile = {available: false, inspectorErrorCode: error.code, reason: 'Sampling method not available; no allocation claim'};
      }
    }
    runs.push(run);
  } finally {inspector?.close(); await bounded(runtime.dispose());}
}
const historical = JSON.parse(readFileSync(new URL('../market-cpu-date-ab-01-correlation-v0.3.6.json', import.meta.url), 'utf8'));
assert.equal(historical.status, 'peak-reproduced');
const report = {version: 'backend v0.3.6 local Workerd diagnostic', measuredAt: new Date().toISOString(), runtime: {name: 'Workerd via Miniflare', miniflareVersion: JSON.parse(readFileSync(new URL('../node_modules/miniflare/package.json', import.meta.url), 'utf8')).version, compatibilityDate: '2026-08-06'}, syntheticOnly: true, cloudRequests: 0, outboundNetworkDisabled: true, databaseBound: false, cronEnabled: false, productionAlgorithmChanged: false, cloudCpuMeasured: false, cloudRootCauseProven: false, universalFreeHeadroomProven: false, historicalCloudPeakMs: historical.maxCorrelatedBucketCpuMs, cleanup: {runtimesDisposed: runs.length, inspectorsClosed: 2}, limitations: 'Nine local Workerd instances, one sample per first/prewarm condition. Host wall time includes IPC, HTTP, scheduling and body decoding, not billed CPU; do not subtract it as pure gate cost. CPU profiler records sampled self stacks with idle/harness preserved. Heap profiler is statistical, not retained memory or exact allocations. Profiling batches intentionally repeat 512 gates per synthetic request to gather samples; they cannot estimate a real one-gate request budget. Debugger connection itself changes runtime behavior. No cloud CPU, isolate-placement, JIT/GC causality or fix claimed.', runs};
writeFileSync(new URL('../market-runtime-workerd-local-v0.3.6.json', import.meta.url), JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify({runs: runs.map(run => ({kind: run.kind, prewarm: run.prewarm, firstWallMs: run.firstWallMs, repeatedMedianWallMs: run.repeatedWallMs.median, cpu: run.cpuProfile, heap: run.heapProfile})), cleanup: report.cleanup}, null, 2));
