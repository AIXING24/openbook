import assert from 'node:assert/strict';
import {readFileSync, writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {collectCandidateComparison} from './compare-upload-candidates.mjs';

export async function collectAssemblyBatchComparison(options = {}) {
  const report = await collectCandidateComparison({...options, modes: ['baseline', 'assembly-read', 'assembly-batch']});
  const modes = report.reports.map(current => {
    const sums = field => current.samples.reduce((sum, sample) => sum + sample[field], 0);
    const assembly = current.runs.flatMap(run => run.stages.filter(stage => stage.stage === 'assemble'));
    const peak = field => Math.max(...assembly.map(stage => stage.perRequest[field].max));
    return {candidate: current.candidate, requests: current.samples.length, sdkCalls: sums('sdkCalls'), sqlStatements: sums('sqlStatements'), rowsRead: current.samples.reduce((sum, sample) => sum + sample.database.rowsRead, 0), rowsWritten: current.samples.reduce((sum, sample) => sum + sample.database.rowsWritten, 0), rowJsonBytes: sums('rowJsonBytes'), sdkJsonBytes: sums('sdkJsonBytes'), assemblyMaxSdkCalls: peak('sdkCalls'), assemblyMaxSqlStatements: peak('sqlStatements'), assemblyMaxReadRowJsonBytes: peak('maxReadRowJsonBytes'), assemblyMaxSdkReadRowJsonBytes: peak('maxSdkReadRowJsonBytes'), assemblyMaxSdkReadJsonBytes: peak('maxSdkReadJsonBytes'), assemblyMaxRecordReadRowJsonBytes: peak('maxRecordReadRowJsonBytes'), assemblyMaxRecordSdkReadRowJsonBytes: peak('maxRecordSdkReadRowJsonBytes')};
  });
  const [reference, , candidate] = modes;
  assert.ok(candidate.sdkCalls < reference.sdkCalls);
  for (const name of ['requests', 'sqlStatements', 'rowsWritten', 'rowJsonBytes', 'assemblyMaxReadRowJsonBytes', 'assemblyMaxRecordReadRowJsonBytes']) assert.equal(candidate[name], reference[name], name);
  const readScanDeltas = report.comparisons.find(current => current.candidate === 'assembly-batch').differences.map(current => ({sequence: current.sequence, run: current.run, stage: current.stage, delta: current.rowsReadAfter - current.rowsReadBefore})).filter(current => current.delta !== 0);
  const scriptHash = createHash('sha256').update(readFileSync(new URL('./compare-assembly-batch.mjs', import.meta.url))).digest('hex');
  return {...report, version: 'backend v0.3.6 independent local assembly batching', scriptHash, cloudQueryUnitClarification: 'Historical database.queries counts SQL result entries including each batch member, not SDK batch invocations', sdkCallBudgetReduced: true, writesUnchanged: true, scanCountsEqualInTheseNativeRuns: readScanDeltas.length === 0, nativeScanDifferencesRetained: true, readScanDeltas, returnedRowTotalsAndStatementPeaksUnchanged: true, readBatchPeakMustBeEvaluatedSeparately: true, modes};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    assert.equal(process.argv.length, 2);
    const output = new URL('../market-assembly-batch-local-v0.3.6.json', import.meta.url);
    const report = await collectAssemblyBatchComparison();
    writeFileSync(output, JSON.stringify(report, null, 2) + '\n', {flag: 'wx'});
    console.log(JSON.stringify({complete: true, requests: report.modes.reduce((sum, mode) => sum + mode.requests, 0), cloudCpuMeasured: false}));
    for (const mode of report.modes) console.log(JSON.stringify(mode));
  } catch {console.error('Local assembly comparison incomplete; raw synthetic contents withheld. Existing reports not overwritten.'); process.exitCode = 1;}
}
