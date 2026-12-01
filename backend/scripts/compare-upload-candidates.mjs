import assert from 'node:assert/strict';
import {readFileSync, writeFileSync, renameSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {collectLocalUploadIo} from './profile-upload-io.mjs';

export function compareCandidateIo(baseline, candidate) {
  assert.ok(baseline.complete && candidate.complete && baseline.runtimeDisposed && candidate.runtimeDisposed);
  assert.ok(baseline.productionTablesAbsent && candidate.productionTablesAbsent);
  assert.equal(baseline.candidate, 'baseline');
  assert.ok(['assembly-read', 'assembly-batch', 'assembly-pair', 'state-projection'].includes(candidate.candidate));
  assert.deepEqual(candidate.sourceHashes, baseline.sourceHashes);
  assert.equal(baseline.samples.length, candidate.samples.length);
  assert.equal(baseline.runs.length, candidate.runs.length);
  for (const [index, reference] of baseline.runs.entries()) {
    const current = candidate.runs[index];
    for (const name of ['count', 'kind', 'fixtureVariant', 'recordBytes', 'fullPathCalls', 'processingSteps', 'resultStatus', 'referenceMatches']) assert.equal(current[name], reference[name]);
  }
  const differences = [];
  for (const [index, previous] of baseline.samples.entries()) {
    const current = candidate.samples[index];
    for (const name of ['sequence', 'run', 'count', 'kind', 'fixtureVariant', 'action', 'returnedPhase', 'httpStatus', 'requestBytes', 'responseBytes']) assert.equal(current[name], previous[name]);
    assert.ok(previous.database.complete && current.database.complete);
    assert.equal(current.database.rowsWritten, previous.database.rowsWritten);
    const stage = current.action === 'step' ? current.profile.phaseAtEntry : current.action;
    assert.equal(current.profile.phaseAtEntry, previous.profile.phaseAtEntry);
    const changedStage = candidate.candidate.startsWith('assembly-') ? stage === 'assemble' : ['append', 'seal', 'state'].includes(stage);
    if (!changedStage) {
      assert.equal(current.profile.sdkCalls, previous.profile.sdkCalls);
      assert.equal(current.profile.sqlStatements, previous.profile.sqlStatements);
    }
    if (candidate.candidate === 'state-projection') {
      assert.equal(current.profile.sdkCalls, previous.profile.sdkCalls);
      assert.equal(current.profile.sqlStatements, previous.profile.sqlStatements);
    }
    const previousBytes = previous.profile.calls.reduce((sum, call) => sum + call.rowJsonBytes, 0);
    const currentBytes = current.profile.calls.reduce((sum, call) => sum + call.rowJsonBytes, 0);
    if (['assembly-batch', 'assembly-pair'].includes(candidate.candidate)) {
      assert.equal(current.profile.sqlStatements, previous.profile.sqlStatements);
      assert.equal(currentBytes, previousBytes);
    }
    differences.push({sequence: current.sequence, run: current.run, stage, sdkCallsBefore: previous.profile.sdkCalls, sdkCallsAfter: current.profile.sdkCalls, sqlStatementsBefore: previous.profile.sqlStatements, sqlStatementsAfter: current.profile.sqlStatements, rowBytesBefore: previousBytes, rowBytesAfter: currentBytes, rowsReadBefore: previous.database.rowsRead, rowsReadAfter: current.database.rowsRead, rowsWritten: current.database.rowsWritten});
  }
  return {candidate: candidate.candidate, comparisons: differences.length, writesUnchanged: true, resultAndProtocolMatchReference: true, differences};
}

function compact(report) {
  const {samples, ...metadata} = report;
  return {...metadata, samples: samples.map(sample => {
    const {profile, ...fields} = sample;
    return {...fields, phaseAtEntry: profile.phaseAtEntry, sdkCalls: profile.sdkCalls, sqlStatements: profile.sqlStatements, batchCalls: profile.batchCalls, rowJsonBytes: profile.calls.reduce((sum, call) => sum + call.rowJsonBytes, 0), sdkJsonBytes: profile.calls.reduce((sum, call) => sum + call.sdkJsonBytes, 0)};
  })};
}

export async function collectCandidateComparison({modes = ['baseline', 'assembly-read', 'state-projection'], ...options} = {}) {
  assert.ok(Array.isArray(modes) && modes.length >= 2 && modes.length <= 4 && modes[0] === 'baseline' && new Set(modes).size === modes.length && modes.slice(1).every(mode => ['assembly-read', 'assembly-batch', 'assembly-pair', 'state-projection'].includes(mode)));
  const reports = [];
  for (const candidate of modes) reports.push(await collectLocalUploadIo({...options, candidate}));
  const comparisons = reports.slice(1).map(candidate => compareCandidateIo(reports[0], candidate));
  const comparisonSourceHash = createHash('sha256').update(readFileSync(new URL('./compare-upload-candidates.mjs', import.meta.url))).digest('hex');
  return {version: 'backend v0.3.6 independent local IO candidates', checkedAt: new Date().toISOString(), comparisonSourceHash, syntheticOnly: true, cloudRequests: 0, cloudCpuMeasured: false, freeBudgetApproved: false, productionChanged: false, modesNotCombined: true, complete: true, reports: reports.map(compact), comparisons};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    assert.equal(process.argv.length, 2);
    const report = await collectCandidateComparison();
    const output = new URL('../market-upload-candidates-local-v0.3.6.json', import.meta.url);
    writeFileSync(output.pathname + '.local.json', JSON.stringify(report, null, 2) + '\n'); renameSync(output.pathname + '.local.json', output);
    console.log(JSON.stringify({complete: true, modes: report.reports.length, requests: report.reports.reduce((sum, current) => sum + current.samples.length, 0), cloudCpuMeasured: false}));
    for (const current of report.reports) console.log(JSON.stringify({mode: current.candidate, sdkCalls: current.samples.reduce((sum, sample) => sum + sample.sdkCalls, 0), rowsRead: current.samples.reduce((sum, sample) => sum + sample.database.rowsRead, 0), rowsWritten: current.samples.reduce((sum, sample) => sum + sample.database.rowsWritten, 0)}));
  } catch {console.error('Local candidate comparison incomplete. No cloud CPU conclusion; raw synthetic contents withheld.'); process.exitCode = 1;}
}
