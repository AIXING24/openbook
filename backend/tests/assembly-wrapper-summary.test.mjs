import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {sha256} from '../diagnostics/assembly-wrapper-local.mjs';
import {summarizeWrapperLocal} from '../diagnostics/assembly-wrapper-summary-r2.mjs';

function evidence() {
  return ['market-assembly-wrapper-local-v0.3.6.json', 'market-wrapper-startup-local-v0.3.6.json', 'market-assembly-wrapper-startup-failure-v0.3.6.json']
    .map(name => JSON.parse(readFileSync(new URL('../' + name, import.meta.url))));
}
test('actual business, startup, cleanup and adverse replicas remain separate; conventional median is recomputed', () => {
  const reports = evidence(), result = summarizeWrapperLocal(...reports);
  assert.equal(result.calls, 1371);
  assert.equal(result.originalCommitsMatched, 648);
  assert.equal(result.runtimesDisposed, 27);
  assert.deepEqual(result.comparisons.map(item => [item.lowerReplicaMedians, item.higherReplicaMedians]), [[12, 6], [12, 6], [7, 11], [10, 8]]);
  const values = reports[0].runs.filter(run => run.variant === 'full').flatMap(run => run.samples.filter(sample => sample.mode === 'control' && !sample.padded && sample.cycle > 1).map(sample => sample.wallMs)).sort((a, b) => a - b);
  assert.equal(result.groups[0].repeatedHostWallMedianMs, (values[8] + values[9]) / 2);
  assert.equal(result.historicalCloudPeakMs, 25.699);
  for (const key of ['cloudCpuMeasured', 'freeBudgetApproved', 'cpuRootCauseEstablished', 'universalImprovementProven', 'exactCpuStageAttributionProven']) assert.equal(result[key], false);
});

for (const [name, change] of [
  ['missing local runtime cleanup', r => r[0].runs[0].runtimeDisposed = false],
  ['missing temporary artifacts cleanup', r => r[1].cleanup.temporaryArtifactsRemoved = false],
  ['duplicate replica', r => r[0].runs[1].variant = r[0].runs[0].variant],
  ['incomplete original commits', r => r[0].originalCommitsMatched = 647],
  ['wrong slot mode', r => r[0].runs[0].samples[1].mode = 'joined'],
  ['wrong SDK count', r => r[0].runs[0].samples[1].metrics.business.sdkCalls++],
  ['byte unknown fabricated as zero', r => r[0].runs.find(run => run.variant === 'bytes-off').samples[0].metrics.admission.resultRowsJsonBytes = 0],
  ['native first metadata invented', r => r[0].runs.find(run => run.variant === 'first-native').samples[1].metrics.business.rowsRead = 0],
  ['wrong boundary success', r => r[0].runs[0].localBoundaryStatuses[0].status = 200],
  ['CPU budget falsely approved', r => r[0].freeBudgetApproved = true],
  ['startup duplicate', r => r[1].runs[1] = r[1].runs[0]],
  ['startup-only failure overwritten as success', r => r[2].complete = true],
]) test('rejects ' + name, () => {const reports = evidence(); change(reports); assert.throws(() => summarizeWrapperLocal(...reports));});

test('executed source and wrapper clone hashes still match all captured reports', () => {
  const reports = evidence();
  for (const report of reports.slice(0, 2)) for (const hashes of [report.executionSourceHashes, report.diagnosticSourceHashes]) for (const [name, expected] of Object.entries(hashes)) {
    assert.equal(sha256(readFileSync(new URL('../' + name, import.meta.url))), expected, name);
  }
  const script = readFileSync(new URL('../scripts/diagnose-assembly-wrapper-local.mjs', import.meta.url), 'utf8')
    .replace("import {join, dirname} from 'node:path';", "import {join} from 'node:path';")
    .replace('modules: true, modulesRoot: dirname(artifact.outfile), scriptPath: artifact.outfile,', 'modules: true, scriptPath: artifact.outfile,');
  assert.equal(sha256(script), reports[2].attemptedScriptSha256);
  assert.equal(sha256(readFileSync(new URL('../diagnostics/assembly-wrapper-local.mjs', import.meta.url))), reports[2].attemptedWrapperSourceSha256);
});

test('both once-written derived summaries retain exact inputs and generating source bytes', () => {
  for (const suffix of ['', '-r2']) {
    const summary = JSON.parse(readFileSync(new URL('../market-wrapper-local-summary' + suffix + '-v0.3.6.json', import.meta.url)));
    for (const hashes of [summary.inputHashes, summary.summarySourceHashes]) for (const [name, expected] of Object.entries(hashes)) {
      assert.equal(sha256(readFileSync(new URL('../' + name, import.meta.url))), expected, name);
    }
  }
});
