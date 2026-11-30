import assert from 'node:assert/strict';
import {Session} from 'node:inspector';
import {performance, PerformanceObserver} from 'node:perf_hooks';
import {promisify} from 'node:util';
import {runtimeKinds, sampleSummary, summarizeCpuProfile, summarizeHeapProfile, gcOverlap} from '../diagnostics/runtime-probes.mjs';

const mode = process.argv[2], options = JSON.parse(process.argv[3] ?? '{}');
assert.ok(['measure', 'profile'].includes(mode));
assert.ok(runtimeKinds.includes(options.kind) || options.kind === 'control');
assert.ok(['gate', 'wrapped'].includes(options.path));
assert.equal(typeof options.prewarm, 'boolean');
globalThis.fetch = async () => {throw Error('Local diagnosis forbids outbound requests');};
const events = [], observer = new PerformanceObserver(list => {
  for (const entry of list.getEntries()) events.push({startMs: entry.startTime, durationMs: entry.duration, kind: entry.detail.kind});
});
observer.observe({entryTypes: ['gc']});
const importStart = performance.now(), importCpu = process.cpuUsage();
const original = await import('../market-evidence.mjs');
const candidate = await import('../diagnostics/date-evidence.mjs');
const {default: originalValidation, mockMarketEvidence} = await import('../market-validation.mjs');
const {default: wrappedValidation} = await import('../market-date-validation.mjs');
const moduleCpu = process.cpuUsage(importCpu), importWallMs = performance.now() - importStart;
const count = options.kind === 'control' ? 0 : Number(options.kind.split('-').at(-1));
const fixture = count ? mockMarketEvidence(count) : null;
const fixtureBefore = JSON.stringify(fixture), now = Date.now();
const env = {VALIDATION_MODE: 'isolated-market-only', VALIDATION_STARTED_AT: new Date(now - 1000).toISOString(), VALIDATION_EXPIRES_AT: new Date(now + 600000).toISOString(), VALIDATION_TOKEN: 'd'.repeat(64)};
const url = options.kind === 'control' ? 'https://fixture.invalid/validation/status' : 'https://fixture.invalid/validation/market?kind=' + options.kind;
const request = new Request(url, {headers: {authorization: 'Bearer ' + env.VALIDATION_TOKEN}});
const gate = options.kind.startsWith('dateonly-') ? candidate.assessDateCachedEvidence : original.assessValuationEvidence;
const validation = options.kind === 'control' ? originalValidation : wrappedValidation;
async function invoke() {
  if (options.path === 'gate') return gate(fixture);
  const response = await validation.fetch(request, env);
  assert.equal(response.status, 200);
  return response.json();
}
function verify(result) {
  if (options.kind === 'control') assert.equal(result.databaseBound, false);
  else {
    assert.equal(result.status, 'verified-candidate');
    if (options.path === 'gate') assert.equal(result.prices.length, count);
    else {assert.equal(result.instruments, count); assert.equal(result.issues, 0);}
  }
}
let prewarm = null;
if (options.prewarm) {
  const start = performance.now(), cpu = process.cpuUsage();
  const keys = [['us', '16:00'], ['hk', '16:10'], ['sh', '15:00'], ['sz', '15:00']];
  const closes = keys.map(([market, time]) => original.marketCloseAt('2026-11-24', market, time));
  const used = process.cpuUsage(cpu);
  prewarm = {wallMs: performance.now() - start, cpuMs: (used.user + used.system) / 1000, closeKeys: closes.length};
}

if (mode === 'measure') {
  const samples = [];
  for (let index = 0; index < 129; index++) {
    const startMs = performance.now(), cpu = process.cpuUsage();
    const result = await invoke(), used = process.cpuUsage(cpu), endMs = performance.now();
    samples.push({startMs, endMs, wallMs: endMs - startMs, cpuMs: (used.user + used.system) / 1000});
    verify(result);
  }
  assert.equal(JSON.stringify(fixture), fixtureBefore);
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  observer.disconnect();
  console.log(JSON.stringify({options, processFresh: true, import: {wallMs: importWallMs, cpuMs: (moduleCpu.user + moduleCpu.system) / 1000}, prewarm, first: samples[0], repeatedCpuMs: sampleSummary(samples.slice(1).map(sample => sample.cpuMs)), repeatedWallMs: sampleSummary(samples.slice(1).map(sample => sample.wallMs)), samples, gcEvents: events, gcOverlaps: gcOverlap(samples, events), allResultsVerified: true, inputUnchanged: true}));
} else {
  assert.equal(options.path, 'gate');
  for (let index = 0; index < 64; index++) verify(await invoke());
  const session = new Session();
  session.connect();
  const post = promisify(session.post.bind(session));
  try {
    await post('Profiler.enable');
    await post('Profiler.setSamplingInterval', {interval: 1000});
    await post('Profiler.start');
    for (let index = 0; index < 4000; index++) verify(await invoke());
    const cpu = summarizeCpuProfile((await post('Profiler.stop')).profile);
    await post('HeapProfiler.enable');
    await post('HeapProfiler.startSampling', {samplingInterval: 1024, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true});
    for (let index = 0; index < 2000; index++) verify(await invoke());
    const heap = summarizeHeapProfile((await post('HeapProfiler.stopSampling')).profile);
    assert.equal(JSON.stringify(fixture), fixtureBefore);
    console.log(JSON.stringify({options, cpuCalls: 4000, heapCalls: 2000, warmupCalls: 64, cpu, heap, allResultsVerified: true, inputUnchanged: true}));
  } finally {session.disconnect(); observer.disconnect();}
}
