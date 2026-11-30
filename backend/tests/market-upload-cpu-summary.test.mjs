import test from 'node:test';
import assert from 'node:assert/strict';
import {probeModes, probeWorker} from '../diagnostics/upload-cpu-probes.mjs';
import {summarizeProbes} from '../scripts/summarize-cpu-probes.mjs';

function fixture() {
  const checks = {complete: true, stages: probeModes.flatMap(mode => Array.from({length: 24}, () => ({mode, passed: true})))};
  const cpu = {complete: true, conditions: probeModes.map(mode => ({mode, scriptName: probeWorker(mode), expectedClientRequests: 24, buckets: Array.from({length: 24}, () => ({dimensions: {scriptName: probeWorker(mode)}, sum: {requests: 1, errors: 0, subrequests: 0}, max: {cpuTime: 2500}}))}))};
  return {checks, cpu, cleanup: {complete: true}};
}
test('official CPU peak and sample count mismatches stay distinct', () => {
  const {checks, cpu, cleanup} = fixture();
  cpu.conditions[3].buckets[0].max.cpuTime = 16320;
  cpu.conditions[4].buckets.pop();
  const result = summarizeProbes(checks, cpu, cleanup);
  assert.equal(result.anyPeak, true); assert.equal(result.allCountsMatched, false);
  assert.equal(result.conditions[3].maxCpuMs, 16.32); assert.equal(result.conditions[3].status, 'peak-reproduced');
  assert.equal(result.conditions[4].status, 'inconclusive'); assert.equal(result.conditions[3].singleBucketMedianMs, 2.5);
});
test('CPU summaries reject incomplete flows, mixed script identities and missing cleanup', () => {
  for (const change of [value => {value.checks.complete = false;}, value => {value.cleanup.complete = false;}, value => {value.cpu.conditions[0].buckets[0].dimensions.scriptName = 'production';}]) {
    const value = fixture(); change(value); assert.throws(() => summarizeProbes(value.checks, value.cpu, value.cleanup));
  }
});
