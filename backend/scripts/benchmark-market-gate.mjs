import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync, writeFileSync} from 'node:fs';
import {performance} from 'node:perf_hooks';
import {gateVariants, probeEvidenceGate, gateOutcome} from '../diagnostics/evidence-gate.mjs';
import {gateCases} from '../diagnostics/gate-cases.mjs';
import {mockMarketEvidence} from '../market-validation.mjs';

const sourceHash = createHash('sha256').update(readFileSync(new URL('../market-validation.mjs', import.meta.url))).digest('hex');
assert.equal(sourceHash, '434a9edb023cbf9951a69655a3a4160ff2cb3b88a923af7873ee70974f7b57af');
const cases = gateCases();
for (const {name, input} of cases) {
  const before = structuredClone(input), expected = gateOutcome(input, 'reference');
  for (const variant of gateVariants.slice(1)) {
    assert.deepEqual(gateOutcome(input, variant), expected, name + '/' + variant);
    assert.deepEqual(input, before);
  }
}
const batchSize = 100, measuredBatches = 15, warmupCalls = 50;
const report = {version: 'backend v0.3.6 candidate', measuredAt: new Date().toISOString(), sourceModuleHash: sourceHash, diagnosticModuleHash: createHash('sha256').update(readFileSync(new URL('../diagnostics/evidence-gate.mjs', import.meta.url))).digest('hex'), runtime: {name: 'Node.js', version: process.version, architecture: process.arch}, syntheticOnly: true, cloudRequests: 0, productionAlgorithmChanged: false, differentialCases: cases.length, differentialComparisons: cases.length * 4, batchSize, measuredBatches, warmupCallsPerVariantAndSize: warmupCalls, timingUnit: 'Local Node wall-clock milliseconds per invocation, averaged within a batch', cloudCpuMeasured: false, coldStartsProven: false, universalFreeHeadroomProven: false, limitations: 'Preconstructed synthetic fixtures; warmed IANA/JIT; rotating variant order; no upstream, D1 or HTTP. Metrics collected separately outside timed loops. Mirror preserves the algorithm with diagnostic seams and is not the original performance baseline. Local wall time and batch medians do not demonstrate Cloudflare CPU headroom, tail latency, billing or the cause of a cloud spike. Instrumentation counts only gate-side validation, excluding validation inside the unchanged IANA helper. Candidates are local diagnostics, not production replacements.', results: []};
for (const count of [5, 50]) {
  const input = mockMarketEvidence(count), samples = new Map(gateVariants.map(variant => [variant, []]));
  for (const variant of gateVariants) for (let iteration = 0; iteration < warmupCalls; iteration++) probeEvidenceGate(input, variant);
  for (let batch = 0; batch < measuredBatches; batch++) {
    const offset = batch % gateVariants.length;
    const order = [...gateVariants.slice(offset), ...gateVariants.slice(0, offset)];
    for (const variant of order) {
      const startedAt = performance.now();
      for (let iteration = 0; iteration < batchSize; iteration++) {
        const result = probeEvidenceGate(input, variant);
        if (result.status !== 'verified-candidate' || result.prices.length !== count) throw Error('Measured synthetic result changed');
      }
      samples.get(variant).push((performance.now() - startedAt) / batchSize);
    }
  }
  for (const variant of gateVariants) {
    const values = samples.get(variant), sorted = values.toSorted((first, second) => first - second), metrics = variant === 'reference' ? null : {};
    if (metrics) probeEvidenceGate(input, variant, metrics);
    report.results.push({instruments: count, variant, batchMeanMs: values, medianBatchMeanMs: sorted[Math.floor(sorted.length / 2)], minBatchMeanMs: sorted[0], maxBatchMeanMs: sorted.at(-1), operationsPerInvocation: metrics});
  }
}
writeFileSync(new URL('../market-gate-local-v0.3.6.json', import.meta.url), JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify({...report, results: report.results.map(({batchMeanMs, ...result}) => result)}, null, 2));
