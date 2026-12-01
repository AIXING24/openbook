import assert from 'node:assert/strict';
import {readFileSync, writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {collectCandidateComparison} from './compare-upload-candidates.mjs';

export async function collectAssemblyPairComparison(options = {}) {
  const report = await collectCandidateComparison({...options, assemblyBoundaries: true, modes: ['baseline', 'assembly-batch', 'assembly-pair']});
  const modes = report.reports.map(current => {
    const sum = field => current.samples.reduce((total, sample) => total + sample[field], 0);
    const assembly = current.runs.map(run => run.stages.find(stage => stage.stage === 'assemble'));
    const peak = field => Math.max(...assembly.map(stage => stage.perRequest[field].max));
    return {candidate: current.candidate, requests: current.samples.length, sdkCalls: sum('sdkCalls'), sqlStatements: sum('sqlStatements'), rowsRead: current.samples.reduce((total, sample) => total + sample.database.rowsRead, 0), rowsWritten: current.samples.reduce((total, sample) => total + sample.database.rowsWritten, 0), rowJsonBytes: sum('rowJsonBytes'), sdkJsonBytes: sum('sdkJsonBytes'), assemblyMaxSdkCalls: peak('sdkCalls'), assemblyMaxSqlStatements: peak('sqlStatements'), assemblyMaxRecordReadRowJsonBytes: peak('maxRecordReadRowJsonBytes'), assemblyMaxRecordSdkReadRowJsonBytes: peak('maxRecordSdkReadRowJsonBytes'), assemblyMaxSdkReadJsonBytes: peak('maxSdkReadJsonBytes')};
  });
  const [baseline, triple, pair] = modes;
  assert.ok(baseline.sdkCalls > pair.sdkCalls && pair.sdkCalls > triple.sdkCalls);
  for (const candidate of [triple, pair]) for (const field of ['requests', 'sqlStatements', 'rowsWritten', 'rowJsonBytes', 'assemblyMaxRecordReadRowJsonBytes']) assert.equal(candidate[field], baseline[field]);
  assert.ok(pair.assemblyMaxRecordSdkReadRowJsonBytes < triple.assemblyMaxRecordSdkReadRowJsonBytes);
  const boundaries = report.reports[0].runs.filter(run => run.fixtureVariant).map(run => ({variant: run.fixtureVariant, recordBytes: run.recordBytes, modes: report.reports.map(current => {
    const target = current.runs[run.index], assembly = target.stages.find(stage => stage.stage === 'assemble');
    return {candidate: current.candidate, requests: target.fullPathCalls, sdkCalls: assembly.perRequest.sdkCalls.max, recordReadRowPeak: assembly.perRequest.maxRecordReadRowJsonBytes.max, sdkReadRowPeak: assembly.perRequest.maxRecordSdkReadRowJsonBytes.max, sdkReadJsonPeak: assembly.perRequest.maxSdkReadJsonBytes.max};
  })}));
  for (const boundary of boundaries) {
    assert.ok(boundary.modes[2].sdkReadRowPeak < boundary.modes[1].sdkReadRowPeak);
    assert.ok(boundary.modes[2].sdkReadRowPeak > boundary.modes[0].sdkReadRowPeak);
  }
  const scriptHash = createHash('sha256').update(readFileSync(new URL('./compare-assembly-pair.mjs', import.meta.url))).digest('hex');
  return {...report, version: 'backend v0.3.6 independent two-read assembly comparison', scriptHash, modes, boundaries, returnedRowsAndWritesUnchanged: true, nativeScanDifferencesRetained: true, theoreticalWireByteLimitProven: false, cloudCpuFixProven: false};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    assert.equal(process.argv.length, 2);
    const report = await collectAssemblyPairComparison();
    writeFileSync(new URL('../market-assembly-pair-local-v0.3.6.json', import.meta.url), JSON.stringify(report, null, 2) + '\n', {flag: 'wx'});
    console.log(JSON.stringify({complete: true, requests: report.modes.reduce((sum, current) => sum + current.requests, 0), cloudCpuMeasured: false}));
    for (const current of report.modes) console.log(JSON.stringify(current));
    for (const boundary of report.boundaries) console.log(JSON.stringify(boundary));
  } catch {console.error('Local two-read comparison incomplete; existing reports and raw synthetic contents not published.'); process.exitCode = 1;}
}
