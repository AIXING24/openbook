import assert from 'node:assert/strict';
import {readFileSync, writeFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {probeModes, probeWorker, probePrefix} from '../diagnostics/upload-cpu-probes.mjs';
import {assessCpuObservation} from '../market-cpu-repeat.mjs';

export function summarizeProbes(checks, cpu, cleanup) {
  assert.ok(checks.complete && checks.stages.length === 192 && checks.stages.every(stage => stage.passed));
  assert.ok(cpu.complete && cpu.conditions.length === 8 && cleanup.complete);
  const conditions = probeModes.map(mode => {
    const calls = checks.stages.filter(stage => stage.mode === mode), reports = cpu.conditions.filter(condition => condition.mode === mode);
    assert.equal(calls.length, 24); assert.equal(reports.length, 1);
    const condition = reports[0]; assert.equal(condition.scriptName, probeWorker(mode)); assert.equal(condition.expectedClientRequests, calls.length);
    assert.ok(condition.buckets.every(bucket => bucket.dimensions.scriptName === condition.scriptName));
    const observation = assessCpuObservation(condition);
    const singles = condition.buckets.filter(bucket => bucket.sum.requests === 1).map(bucket => bucket.max.cpuTime / 1000).sort((first, second) => first - second);
    const middle = Math.floor(singles.length / 2), singleBucketMedianMs = !singles.length ? null : singles.length % 2 ? singles[middle] : (singles[middle - 1] + singles[middle]) / 2;
    return {mode, ...observation, singleRequestBuckets: singles.length, singleBucketMedianMs, overThresholdBuckets: condition.buckets.filter(bucket => bucket.max.cpuTime > 10000).length, cpuUnits: 'ms converted from official GraphQL microseconds'};
  });
  return {version: 'backend v0.3.6 CPU isolation summary', generatedAt: new Date().toISOString(), clientRequests: 192, conditions, resourcesRemoved: true, allCountsMatched: conditions.every(condition => condition.countsMatched), anyPeak: conditions.some(condition => condition.status === 'peak-reproduced'), attribution: 'Condition identified by distinct scriptName, not individual invocation ID; bucket medians are not pooled GraphQL percentiles', limitations: ['Different workers and isolates; no proven cold-start pairing or additive CPU decomposition', 'meter4 varies existing all/first adaptation plus metrics, console and response header together', 'Synthetic SELECT/UPDATE do not reproduce actual assembly, JOIN, CAS or full upload state', 'gate uses prepared fixed close; does not exercise IANA/Intl conversion', 'No production fix or universal free-budget acceptance is established']};
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const retries = {'--retry-02': 'market-upload-cpu-probes-02', '--retry-03': 'market-upload-cpu-probes-03'};
  assert.ok(process.argv.length === 2 || process.argv.length === 3 && Object.hasOwn(retries, process.argv[2]));
  const prefix = retries[process.argv[2]] ?? probePrefix;
  const load = suffix => JSON.parse(readFileSync(prefix + '-' + suffix + '-v0.3.6.json', 'utf8'));
  const summary = summarizeProbes(load('checks'), load('cpu'), load('cleanup'));
  writeFileSync(prefix + '-summary-v0.3.6.json', JSON.stringify(summary, null, 2) + '\n');
  console.log(JSON.stringify(summary, null, 2));
}
