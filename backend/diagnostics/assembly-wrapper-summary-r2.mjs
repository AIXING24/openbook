import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {wrapperVariants, wrapperSources, validateWrapperMetrics} from './assembly-wrapper-local.mjs';
import {assemblyCloudRequests} from './assembly-cloud-plan-05.mjs';

function median(values) {
  assert.ok(values.length && values.every(value => Number.isFinite(value) && value >= 0));
  const sorted = [...values].sort((a, b) => a - b), mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function summarizeWrapperLocal(local, startup, failed) {
  for (const report of [local, startup]) {
    assert.equal(report.complete, true);
    for (const key of ['cloudCpuMeasured', 'cpuRootCauseEstablished', 'freeBudgetApproved', 'productionChanged']) assert.equal(report[key], false);
    assert.equal(report.cloudRequests, 0);
    assert.equal(report.outboundNetworkDisabled, true);
    assert.equal(report.cleanup.temporaryArtifactsRemoved, true);
  }
  assert.equal(local.environment, 'local-native-workerd-d1');
  assert.deepEqual(local.variants, wrapperVariants);
  assert.equal(local.runs.length, 21);
  assert.equal(local.calls, 1365);
  assert.equal(local.originalCommitsMatched, 648);
  assert.equal(local.cleanup.runtimesDisposed, 21);
  assert.equal(local.replicas, 3);
  assert.equal(local.cycles, 3);
  assert.equal(startup.calls, 6);
  assert.equal(startup.runs.length, 6);
  assert.equal(startup.sqlExecuted, 0);
  assert.equal(startup.cleanup.runtimesDisposed, 6);
  assert.deepEqual(startup.executionSourceHashes, local.executionSourceHashes);
  assert.equal(failed.complete, false);
  assert.equal(failed.businessRequests, 0);
  assert.equal(failed.cloudRequests, 0);
  assert.equal(failed.runtimeStarted, false);
  assert.equal(failed.temporaryArtifactsRemoved, true);
  const identities = new Set();
  const descriptors = assemblyCloudRequests();
  const archived = JSON.parse(readFileSync(new URL('../market-phase-controls-05-checks-v0.3.6.json', import.meta.url)));
  for (const run of local.runs) {
    assert.ok(wrapperVariants.includes(run.variant));
    assert.ok([1, 2, 3].includes(run.replica));
    const key = run.variant + ':' + run.replica;
    assert.ok(!identities.has(key)); identities.add(key);
    assert.equal(run.runtimeDisposed, true);
    assert.equal(run.calls, run.controlOnly ? 35 : 70);
    assert.equal(run.samples.length, run.controlOnly ? 18 : 54);
    assert.equal(run.originalCommitsMatched, run.controlOnly ? 0 : 36);
    assert.equal(run.controlOnly, run.variant === 'lean-control');
    assert.deepEqual(run.readinessStatuses, [200, 200, 200, 200]);
    assert.equal(run.localBoundaryStatuses.length, 12);
    for (let cycle = 1; cycle <= 3; cycle++) {
      assert.deepEqual(run.localBoundaryStatuses.filter(item => item.cycle === cycle).map(item => item.status), [401, 400, 400, 409]);
      const samples = run.samples.filter(sample => sample.cycle === cycle);
      assert.equal(new Set(samples.map(sample => sample.sequence)).size, run.controlOnly ? 6 : 18);
      for (const sample of samples) {
        const expected = descriptors[sample.sequence - 1];
        for (const key of ['sequence', 'mode', 'padded', 'round']) assert.equal(sample[key], expected[key]);
        validateWrapperMetrics(sample.metrics, archived.attempts[sample.sequence - 1].stages, run.variant);
      }
    }
  }
  assert.equal(local.runs.reduce((sum, run) => sum + run.calls, 0), local.calls);
  assert.equal(local.runs.reduce((sum, run) => sum + run.originalCommitsMatched, 0), local.originalCommitsMatched);
  assert.deepEqual(local.artifacts.map(item => item.variant), wrapperVariants);
  for (const artifact of local.artifacts) {
    const source = wrapperSources(artifact.variant);
    assert.deepEqual(artifact.changedSourceHashes, source.sourceHashes);
  }
  const groups = wrapperVariants.flatMap(variant => ['control', 'baseline', 'joined'].flatMap(mode => [false, true].flatMap(padded => {
    const selected = local.runs.filter(run => run.variant === variant).flatMap(run => run.samples.filter(sample => sample.mode === mode && sample.padded === padded && sample.cycle > 1));
    if (!selected.length) return [];
    assert.equal(selected.length, 18);
    return [{variant, mode, padded, repeatedSamples: 18, repeatedHostWallMedianMs: median(selected.map(sample => sample.wallMs))}];
  })));
  const comparisons = [['version-cache', 'full'], ['log-off', 'full'], ['bytes-off', 'full'], ['first-native', 'first-all']].map(([candidate, baseline]) => {
    const pairs = ['control', 'baseline', 'joined'].flatMap(mode => [false, true].map(padded => ({mode, padded,
      replicas: [1, 2, 3].map(replica => {
        const value = variant => median(local.runs.find(run => run.variant === variant && run.replica === replica).samples
          .filter(sample => sample.mode === mode && sample.padded === padded && sample.cycle > 1).map(sample => sample.wallMs));
        const candidateMs = value(candidate), baselineMs = value(baseline);
        return {replica, candidateMs, baselineMs, differenceMs: candidateMs - baselineMs};
      })})));
    return {candidate, baseline, pairs,
      lowerReplicaMedians: pairs.flatMap(pair => pair.replicas).filter(pair => pair.differenceMs < 0).length,
      higherReplicaMedians: pairs.flatMap(pair => pair.replicas).filter(pair => pair.differenceMs > 0).length};
  });
  const startupIdentities = new Set();
  for (const run of startup.runs) {
    assert.ok([1, 2, 3].includes(run.replica) && ['full', 'lean-control'].includes(run.variant));
    const key = run.variant + ':' + run.replica;
    assert.ok(!startupIdentities.has(key)); startupIdentities.add(key);
    assert.equal(run.runtimeDisposed, true);
    assert.equal(run.responseStatus, 400);
    assert.equal(run.sqlExecuted, 0);
    assert.ok(Number.isFinite(run.readyWallMs) && run.readyWallMs >= 0);
    assert.ok(Number.isFinite(run.firstDispatchWallMs) && run.firstDispatchWallMs >= 0);
  }
  return {version: 'backend v0.3.6 wrapper local verified summary', calls: 1371, originalCommitsMatched: 648,
    runtimesDisposed: 27, startupFailureRetained: true, complete: true,
    groups, comparisons, startupPairs: [1, 2, 3].map(replica => ({replica,
      full: startup.runs.find(run => run.replica === replica && run.variant === 'full'),
      leanControl: startup.runs.find(run => run.replica === replica && run.variant === 'lean-control')})),
    originalEvenSampleMedianConvention: 'Original replay groups use upper middle; this derived summary recomputes conventional average-of-two median from raw samples. Original report preserved.',
    artifacts: local.artifacts, exactCpuStageAttributionProven: false, cloudCpuMeasured: false,
    universalImprovementProven: false, cpuRootCauseEstablished: false, freeBudgetApproved: false,
    historicalCloudPeakMs: 25.699, historicalVerdictPreserved: true, temporaryArtifactsRemoved: true,
    cloudRequests: 0, productionChanged: false,
    nextFocus: 'Cloud-only single-variable version-hash comparison with the same module graph, authorization and confirmed business commits; preserve both lower and higher local replicas. No production adoption.'};
}
