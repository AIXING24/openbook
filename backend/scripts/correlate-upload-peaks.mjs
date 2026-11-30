import {readFileSync, writeFileSync} from 'node:fs';

const prefix = 'market-upload-cloud-01', checks = JSON.parse(readFileSync(prefix + '-checks-v0.3.6.json', 'utf8')), cpu = JSON.parse(readFileSync(prefix + '-cpu-v0.3.6.json', 'utf8'));
const annotated = [];
let offset = 0;
for (const run of checks.runs) {
  let ordinal = 0;
  for (const stage of checks.stages.slice(offset, offset + run.fullPathCalls)) {
    let phase = stage.action;
    if (stage.action === 'step') {
      if (run.processingSteps !== 2 * run.count + 8) throw Error('Unsupported phase inference');
      phase = ordinal <= run.count ? 'assemble' : ordinal <= run.count + 5 ? 'closes' : ordinal <= run.count * 2 + 6 ? 'instruments' : 'finalize';
      ordinal++;
    }
    annotated.push({...stage, run: run.index, count: run.count, inferredPhase: phase});
  }
  offset += run.fullPathCalls;
}
const peaks = cpu.buckets.filter(bucket => bucket.max.cpuTime > 10000).map(bucket => {
  const start = Date.parse(bucket.dimensions.datetime), end = start + 1000;
  return {bucketStart: bucket.dimensions.datetime, requests: bucket.sum.requests, maxCpuMs: bucket.max.cpuTime / 1000, possibleClientCalls: annotated.filter(stage => Date.parse(stage.startedAt) < end && Date.parse(stage.completedAt) >= start).map(stage => ({sequence: stage.sequence, run: stage.run, count: stage.count, action: stage.action, inferredPhase: stage.inferredPhase}))};
});
const report = {version: 'backend v0.3.6 bounded upload CPU candidate correlation', checkedAt: new Date().toISOString(), maxCpuMs: cpu.observation.maxCpuMs, cpuCountMatchesClient: cpu.observation.countsMatched, bucketTimeGranularitySeconds: 1, exactInvocationAttributionProven: false, phaseInferredFromFixedProtocolNotServerPhaseLog: true, clockSkewNotIndependentlyMeasured: true, peaks, limitations: 'Time-overlapping calls are only candidates. A bucket maximum cannot be assigned to one call or interpreted as an additive CPU component. Extra/missing aggregate requests remain unresolved.'};
writeFileSync(prefix + '-peak-candidates-v0.3.6.json', JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify({peakBuckets: peaks.length, candidatePhases: [...new Set(peaks.flatMap(peak => peak.possibleClientCalls.map(call => call.inferredPhase)))], exactInvocationAttributionProven: false}));
