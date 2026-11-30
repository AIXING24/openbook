import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFileSync, writeFileSync} from 'node:fs';
import {promisify} from 'node:util';
import {runtimePlan, runtimeKinds, originalGateHash, originalValidationHash, sampleSummary} from '../diagnostics/runtime-probes.mjs';

const execute = promisify(execFile), file = new URL('./probe-market-runtime-child.mjs', import.meta.url).pathname;
const hash = name => createHash('sha256').update(readFileSync(new URL('../' + name, import.meta.url))).digest('hex');
assert.equal(hash('market-evidence.mjs'), originalGateHash);
assert.equal(hash('market-validation.mjs'), originalValidationHash);
const historical = JSON.parse(readFileSync(new URL('../market-cpu-date-ab-01-correlation-v0.3.6.json', import.meta.url), 'utf8'));
assert.equal(historical.status, 'peak-reproduced');
assert.equal(historical.maxCorrelatedBucketCpuMs, 12.217);
async function run(mode, options) {
  const args = [...(options.jitless ? ['--jitless'] : []), file, mode, JSON.stringify(options)];
  const result = await execute(process.execPath, args, {timeout: 15000, maxBuffer: 1000000});
  assert.ok(!result.stderr || options.jitless && /^Warning: disabling flag --expose_wasm due to conflicting flags\s*$/.test(result.stderr));
  return JSON.parse(result.stdout);
}
const measurements = [];
for (const options of runtimePlan()) measurements.push(await run('measure', options));
const profiles = [];
for (const kind of runtimeKinds) profiles.push(await run('profile', {kind, path: 'gate', prewarm: true, jitless: false}));
const groups = [];
for (const options of runtimePlan().filter(item => item.replica === 1)) {
  const matching = measurements.filter(item => item.options.kind === options.kind && item.options.path === options.path && item.options.prewarm === options.prewarm && item.options.jitless === options.jitless);
  groups.push({kind: options.kind, path: options.path, prewarm: options.prewarm, jitless: options.jitless, firstCpuMs: sampleSummary(matching.map(item => item.first.cpuMs)), repeatedCpuMs: sampleSummary(matching.flatMap(item => item.samples.slice(1).map(sample => sample.cpuMs))), prewarmCpuMs: options.prewarm ? sampleSummary(matching.map(item => item.prewarm.cpuMs)) : null, gcOverlaps: matching.reduce((total, item) => total + item.gcOverlaps.length, 0)});
}
const report = {version: 'backend v0.3.6 local diagnostic', measuredAt: new Date().toISOString(), runtime: {name: 'Node.js', version: process.version, v8: process.versions.v8, architecture: process.arch, platform: process.platform}, syntheticOnly: true, cloudRequests: 0, productionAlgorithmChanged: false, sourceHashes: {gate: hash('market-evidence.mjs'), validation: hash('market-validation.mjs'), candidate: hash('diagnostics/date-evidence.mjs')}, historicalCloud: {status: historical.status, peakMs: historical.maxCorrelatedBucketCpuMs, preserved: true}, cloudCpuMeasured: false, cloudRootCauseProven: false, universalFreeHeadroomProven: false, processCount: measurements.length + profiles.length, callsPerMeasuredProcess: 129, profileRuns: profiles.length, limitations: 'Fresh local Node process, not a Cloudflare isolate. Per-call process.cpuUsage includes all process threads and instrumentation; wall time includes scheduling. Imports, Intl prewarm and request construction reported separately. Prewarming moves cost, it does not remove it. Gate path is await-wrapped for matching timing instrumentation; wrapped path includes body consumption and assertion overhead. No forced GC, OS scheduling control or exact allocation counting. Profiler and jitless are separate diagnostic interventions, not cloud causal evidence or a proposed patch.', groups, measurements, profiles};
writeFileSync(new URL('../market-runtime-local-v0.3.6.json', import.meta.url), JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify({processCount: report.processCount, historicalCloud: report.historicalCloud, groups, profiles: profiles.map(profile => ({kind: profile.options.kind, cpuSamples: profile.cpu.samples, topCpuFrames: profile.cpu.frames.slice(0, 5), sampledHeapBytes: profile.heap.sampledBytes, topHeapFrames: profile.heap.frames.slice(0, 5)}))}, null, 2));
