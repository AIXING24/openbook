import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {runtimePlan, runtimeKinds, originalGateHash, originalValidationHash, sampleSummary, summarizeCpuProfile, summarizeHeapProfile, gcOverlap} from '../diagnostics/runtime-probes.mjs';
import nativeRuntime from '../diagnostics/native-runtime.mjs';

test('runtime diagnosis fixes fresh-process order and single-variable controls without source or production changes', () => {
  const plan = runtimePlan();
  assert.equal(plan.length, 63);
  assert.deepEqual(plan.filter(item => item.replica === 2 && item.path === 'gate' && !item.prewarm && !item.jitless).map(item => item.kind), runtimeKinds.toReversed());
  assert.equal(plan.filter(item => item.jitless).length, 12);
  assert.ok(plan.filter(item => item.jitless).every(item => item.path === 'gate' && item.prewarm));
  for (const [name, expected] of [['market-evidence.mjs', originalGateHash], ['market-validation.mjs', originalValidationHash]]) {
    assert.equal(createHash('sha256').update(readFileSync(new URL('../' + name, import.meta.url))).digest('hex'), expected);
  }
});

test('sample summaries preserve maxima, reject empty or nonfinite samples and never imply cloud CPU', () => {
  const input = [10.481, 1, 12.217, 2];
  assert.deepEqual(sampleSummary(input), {count: 4, min: 1, median: 6.2405, p95: 12.217, max: 12.217});
  assert.deepEqual(input, [10.481, 1, 12.217, 2]);
  for (const bad of [[], [NaN], [-1], [Infinity]]) assert.throws(() => sampleSummary(bad));
});

test('CPU samples retain GC, idle and native categories but discard arbitrary source paths', () => {
  const profile = {nodes: [{id: 1, callFrame: {functionName: 'localParts', url: 'file:///private/user/market-evidence.mjs', lineNumber: 4}}, {id: 2, callFrame: {functionName: '(garbage collector)', url: ''}}, {id: 3, callFrame: {functionName: 'privateUserName', url: 'file:///private/account.js'}}], samples: [1, 1, 2, 3]};
  const summary = summarizeCpuProfile(profile);
  assert.equal(summary.samples, 4);
  assert.equal(summary.frames[0].function, 'localParts');
  assert.equal(summary.frames[0].selfSamples, 2);
  assert.ok(summary.frames.some(frame => frame.function === '(garbage collector)'));
  assert.ok(!JSON.stringify(summary).includes('private'));
  assert.throws(() => summarizeCpuProfile({...profile, samples: [99]}));
});

test('heap sampling aggregates self sizes without counting children twice or exposing raw callframes', () => {
  const profile = {head: {selfSize: 0, callFrame: {functionName: '(root)'}, children: [{selfSize: 1024, callFrame: {functionName: 'assessValuationEvidence', url: 'file:///local/market-evidence.mjs', lineNumber: 22}, children: [{selfSize: 2048, callFrame: {functionName: 'secret', url: 'file:///private/secret.js'}}]}]}};
  const summary = summarizeHeapProfile(profile);
  assert.equal(summary.sampledBytes, 3072);
  assert.ok(!JSON.stringify(summary).includes('secret'));
});

test('GC overlap uses interval intersection rather than assigning every collection to every slow call', () => {
  const samples = [{startMs: 1, endMs: 3, cpuMs: 1, wallMs: 2}, {startMs: 5, endMs: 8, cpuMs: 2, wallMs: 3}];
  assert.deepEqual(gcOverlap(samples, [{startMs: 2, durationMs: 1}, {startMs: 10, durationMs: 3}]), [{sample: 1, cpuMs: 1, wallMs: 2, gcEvents: 1, gcWallMs: 1}]);
  assert.deepEqual(gcOverlap(samples, [{startMs: 3, durationMs: 2}]), []);
});

test('native diagnostic exposes only fixed local synthetic routes and explicitly denies cloud CPU claims', async () => {
  for (const kind of runtimeKinds) {
    const result = await nativeRuntime.fetch(new Request('https://fixture.invalid/local-runtime?kind=' + kind + '&mode=single')).json();
    assert.equal(result.verified, 1);
    assert.equal(result.inputUnchanged, true);
    assert.equal(result.cloudCpuMeasured, false);
  }
  const repeated = await nativeRuntime.fetch(new Request('https://fixture.invalid/local-runtime?kind=baseline-5&mode=sample')).json();
  assert.equal(repeated.calls, 512);
  assert.equal(repeated.verified, 512);
  for (const url of ['https://fixture.invalid/validation/market?kind=summary', 'https://fixture.invalid/local-runtime?kind=summary&mode=single', 'https://fixture.invalid/local-runtime?kind=baseline-5&mode=arbitrary']) assert.equal(nativeRuntime.fetch(new Request(url)).status, 404);
  assert.equal(nativeRuntime.fetch(new Request('https://fixture.invalid/local-runtime?kind=baseline-5&mode=single', {method: 'POST'})).status, 404);
});

test('recorded local probes preserve all samples and cannot turn the historical cloud CPU failure green', () => {
  const report = JSON.parse(readFileSync(new URL('../market-runtime-local-v0.3.6.json', import.meta.url), 'utf8'));
  assert.equal(report.cloudRequests, 0);
  assert.equal(report.cloudCpuMeasured, false);
  assert.equal(report.cloudRootCauseProven, false);
  assert.equal(report.universalFreeHeadroomProven, false);
  assert.equal(report.historicalCloud.peakMs, 12.217);
  assert.equal(report.historicalCloud.status, 'peak-reproduced');
  assert.equal(report.measurements.length, 63);
  assert.equal(report.profiles.length, 4);
  assert.deepEqual(report.measurements.map(item => item.options), runtimePlan());
  for (const measurement of report.measurements) {
    assert.equal(measurement.samples.length, 129);
    assert.equal(measurement.allResultsVerified, true);
    assert.equal(measurement.inputUnchanged, true);
    assert.deepEqual(measurement.repeatedCpuMs, sampleSummary(measurement.samples.slice(1).map(sample => sample.cpuMs)));
  }
  for (const profile of report.profiles) {
    assert.equal(profile.cpuCalls, 4000);
    assert.equal(profile.heapCalls, 2000);
    assert.ok(profile.cpu.samples > 0);
    assert.ok(profile.heap.sampledBytes > 0);
    assert.equal(profile.allResultsVerified, true);
  }
});

test('native profiling keeps IPC wall time, sampled stacks and historical cloud CPU separate', () => {
  const report = JSON.parse(readFileSync(new URL('../market-runtime-workerd-local-v0.3.6.json', import.meta.url), 'utf8'));
  assert.equal(report.runs.length, 9);
  assert.equal(report.cloudRequests, 0);
  assert.equal(report.outboundNetworkDisabled, true);
  assert.equal(report.databaseBound, false);
  assert.equal(report.cronEnabled, false);
  assert.equal(report.cloudCpuMeasured, false);
  assert.equal(report.cloudRootCauseProven, false);
  assert.equal(report.universalFreeHeadroomProven, false);
  assert.equal(report.historicalCloudPeakMs, 12.217);
  assert.deepEqual(report.cleanup, {runtimesDisposed: 9, inspectorsClosed: 2});
  for (const run of report.runs) {
    assert.equal(run.wallSamples.length, 33);
    assert.equal(run.allResultsVerified, true);
    assert.deepEqual(run.repeatedWallMs, sampleSummary(run.wallSamples.slice(1)));
  }
  const profiles = report.runs.filter(run => run.cpuProfile);
  assert.equal(profiles.length, 2);
  for (const run of profiles) {
    assert.equal(run.cpuProfile.gateCalls, 2048);
    assert.equal(run.cpuProfile.repeatedWithinRequest, true);
    assert.ok(run.cpuProfile.samples > 0);
    assert.equal(run.cpuProfile.frames.reduce((total, row) => total + row.selfSamples, 0), run.cpuProfile.samples);
    assert.ok(run.heapProfile.sampledBytes > 0 || run.heapProfile.available === false);
  }
});
