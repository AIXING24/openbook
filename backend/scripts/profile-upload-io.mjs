import assert from 'node:assert/strict';
import {readFileSync, writeFileSync, renameSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {Miniflare, createFetchMock} from 'miniflare';
import {mockMarketEvidence} from '../market-validation.mjs';
import {assessValuationEvidence} from '../market-evidence.mjs';
import {packDiagnosticUpload, uploadBounds} from '../diagnostics/evidence-upload.mjs';
import {summarizeUploadIo, utf8JsonBytes} from '../diagnostics/upload-io-profile.mjs';
import {assemblyReturnBoundaryFixture} from '../diagnostics/assembly-return-fixtures.mjs';

export async function paddedUploadFixture(count, ambiguous = false) {
  const input = mockMarketEvidence(count);
  if (ambiguous) {
    input.sessions.push(structuredClone(input.sessions[0]));
    for (const name of ['prices', 'actionChecks']) input[name] = [structuredClone(input[name][0]), ...input[name].slice(0, -1)];
  }
  for (const name of ['sessions', 'prices', 'actionChecks', 'instruments']) input[name] = input[name].map(row => {
    const value = {...row, diagnosticPadding: ''}, remaining = 3800 - utf8JsonBytes(value);
    assert.ok(remaining > 0);
    value.diagnosticPadding = '汉'.repeat(Math.floor(remaining / 3)) + 'x'.repeat(remaining % 3);
    assert.equal(utf8JsonBytes(value), 3800); return value;
  });
  input.diagnosticPadding = '';
  const packed = await packDiagnosticUpload(input), remaining = 3800 - new TextEncoder().encode(packed.header).byteLength;
  assert.ok(remaining > 0);
  input.diagnosticPadding = '汉'.repeat(Math.floor(remaining / 3)) + 'x'.repeat(remaining % 3);
  return input;
}

export async function collectLocalUploadIo({counts = [5, 50, 50, 5, 5, 50], stress = true, assemblyBoundaries = false, candidate = 'baseline'} = {}) {
  assert.ok(Array.isArray(counts) && counts.length > 0 && counts.length <= 6 && counts.every(count => [5, 50].includes(count)) && typeof stress === 'boolean');
  assert.equal(typeof assemblyBoundaries, 'boolean');
  assert.ok(['baseline', 'assembly-read', 'assembly-batch', 'assembly-pair', 'state-projection'].includes(candidate));
  const fetchMock = createFetchMock(); fetchMock.disableNetConnect();
  const now = Date.now(), token = 'b'.repeat(64);
  const entry = candidate === 'baseline' ? 'upload-io-runtime.mjs' : 'upload-candidate-io-runtime.mjs';
  const runtime = new Miniflare({modules: true, scriptPath: new URL('../diagnostics/' + entry, import.meta.url).pathname, compatibilityDate: '2026-08-06', cf: false, host: '127.0.0.1', port: 0, fetchMock, handleRuntimeStdio(stdout, stderr) {stdout.resume(); stderr.resume();}, d1Databases: {DB: 'local-upload-io-profile'}, bindings: {LOCAL_PROFILE_MODE: 'isolated-upload-io-only', LOCAL_IO_CANDIDATE: candidate, VALIDATION_MODE: 'isolated-upload-only', VALIDATION_TOKEN: token, VALIDATION_STARTED_AT: new Date(now - 1000).toISOString(), VALIDATION_EXPIRES_AT: new Date(now + 900000).toISOString()}});
  const report = {version: 'backend v0.3.6 local upload IO profile', measuredAt: new Date().toISOString(), runtime: 'Local native Workerd and D1, driver ' + process.version, syntheticOnly: true, sourceNetworkDisabled: true, cloudRequests: 0, cloudCpuMeasured: false, physicalNetworkRoundTripsMeasured: false, productionChanged: false, freeBudgetApproved: false, byteUnits: 'UTF8 JSON encoding of SDK-visible objects and returned row arrays, not transport wire bytes', measurementsIncludeInstrumentation: true, runtimeStdioDiscardedInDriver: true, originalCloudMeteringRetained: true, phaseFromServerJobRowNotProtocolInference: true, sourceHashes: {}, runs: [], samples: [], complete: false, runtimeDisposed: false};
  for (const name of ['market-evidence.mjs', 'market-validation.mjs', 'diagnostics/upload-cloud.mjs', 'diagnostics/upload-runtime.mjs', 'diagnostics/evidence-upload.mjs', 'diagnostics/evidence-shards.mjs', 'diagnostics/prepared-evidence.mjs', 'diagnostics/shard-schema.sql', 'diagnostics/upload-io-profile.mjs', 'diagnostics/upload-io-runtime.mjs', 'scripts/profile-upload-io.mjs']) report.sourceHashes[name] = createHash('sha256').update(readFileSync(new URL('../' + name, import.meta.url))).digest('hex');
  report.candidate = candidate;
  for (const name of ['diagnostics/upload-io-candidates.mjs', 'diagnostics/upload-candidate-io-runtime.mjs', 'diagnostics/assembly-batch.mjs', 'diagnostics/assembly-pair.mjs', 'diagnostics/assembly-return-fixtures.mjs']) report.sourceHashes[name] = createHash('sha256').update(readFileSync(new URL('../' + name, import.meta.url))).digest('hex');
  try {
    const {DB: database} = await runtime.getBindings();
    await database.exec(readFileSync(new URL('../diagnostics/shard-schema.sql', import.meta.url), 'utf8'));
    const cases = counts.map(count => ({count, kind: 'baseline', input: mockMarketEvidence(count)}));
    if (stress) cases.push({count: 50, kind: 'padded-valid', input: await paddedUploadFixture(50)}, {count: 5, kind: 'padded-ambiguous', input: await paddedUploadFixture(5, true)});
    if (assemblyBoundaries) cases.push(await assemblyReturnBoundaryFixture(false), await assemblyReturnBoundaryFixture(true));
    for (const [index, fixture] of cases.entries()) {
      const packed = await packDiagnosticUpload(fixture.input), first = report.samples.length;
      async function call(action, fields = {}) {
        const sequence = report.samples.length + 1, body = JSON.stringify({action, account: 'fixture-alice', ...fields});
        assert.ok(new TextEncoder().encode(body).byteLength <= uploadBounds.requestBytes);
        const response = await runtime.dispatchFetch('https://fixture.invalid/local-upload', {method: 'POST', headers: {authorization: 'Bearer ' + token, 'x-validation-sequence': String(sequence)}, body});
        const envelope = await response.json();
        report.samples.push({sequence, run: index, count: fixture.count, kind: fixture.kind, fixtureVariant: fixture.variant ?? null, action, returnedPhase: envelope.body?.phase ?? null, httpStatus: envelope.status, requestBytes: new TextEncoder().encode(body).byteLength, responseBytes: utf8JsonBytes(envelope.body), database: envelope.database, profile: envelope.profile});
        assert.equal(response.status, 200); assert.equal(envelope.status, 200);
        assert.equal(envelope.profile.bytesComplete, true); assert.equal(envelope.database.complete, true);
        assert.equal(envelope.profile.sqlStatements, envelope.database.queries);
        return envelope.body;
      }
      const {id} = await call('begin', {key: 'run-' + index, header: packed.header, version: 'cloud-fixture-' + index});
      for (const part of packed.parts) assert.equal((await call('append', {id, part})).status, 'accepted');
      assert.equal((await call('seal', {id})).status, 'sealed');
      let steps = 0;
      while (steps++ < 160) {
        const result = await call('step', {id});
        assert.ok((result.processed ?? 0) <= 1 && (result.closeConversions ?? 0) <= 1);
        if (result.status === 'finished') break;
        assert.equal(result.status, 'progress');
      }
      assert.equal(steps, 2 * fixture.count + 8);
      const result = (await call('result', {id})).result, reference = assessValuationEvidence(fixture.input);
      assert.deepEqual(result, reference);
      assert.equal(result.status, fixture.kind === 'padded-ambiguous' ? 'pending' : 'verified-candidate');
      if (fixture.kind !== 'baseline') assert.equal((await call('state', {id})).phase, 'finished');
      const samples = report.samples.slice(first);
      report.runs.push({index, count: fixture.count, kind: fixture.kind, fixtureVariant: fixture.variant ?? null, recordBytes: fixture.recordBytes ?? null, uploadedRecords: packed.parts.length, fullPathCalls: samples.length, processingSteps: steps, resultStatus: result.status, referenceMatches: true, stages: summarizeUploadIo(samples)});
    }
    assert.equal((await database.prepare("SELECT count(*) count FROM sqlite_master WHERE type='table' AND name LIKE 'gt_%'").first()).count, 0);
    report.productionTablesAbsent = true; report.complete = true;
    return report;
  } catch (error) {
    report.failureAtSequence = report.samples.at(-1)?.sequence ?? null;
    error.localIoReport = report; throw error;
  } finally {await runtime.dispose(); report.runtimeDisposed = true;}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const output = new URL('../market-upload-io-local-v0.3.6.json', import.meta.url);
  function save(report) {
    writeFileSync(output.pathname + '.local.json', JSON.stringify(report, null, 2) + '\n'); renameSync(output.pathname + '.local.json', output);
  }
  try {
    assert.equal(process.argv.length, 2);
    const report = await collectLocalUploadIo(); save(report);
    console.log(JSON.stringify({complete: report.complete, runs: report.runs.length, calls: report.samples.length, runtimeDisposed: report.runtimeDisposed, cloudCpuMeasured: false}));
    for (const run of report.runs) console.log(JSON.stringify({count: run.count, kind: run.kind, calls: run.fullPathCalls, maxSdkCallsPerRequest: Math.max(...run.stages.map(stage => stage.perRequest.sdkCalls.max)), maxReturnedRowBytesPerRequest: Math.max(...run.stages.map(stage => stage.perRequest.rowJsonBytes.max))}));
  } catch (error) {
    if (error.localIoReport) save(error.localIoReport);
    console.error('Local synthetic IO profiling incomplete; inspect sanitized report. Raw request and database contents withheld.'); process.exitCode = 1;
  }
}
