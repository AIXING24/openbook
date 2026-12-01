import assert from 'node:assert/strict';
import {readFileSync, writeFileSync, existsSync} from 'node:fs';
import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {pairAbPlan, validatePairAbSession} from '../diagnostics/pair-ab-plan.mjs';
import {mockMarketEvidence} from '../market-validation.mjs';
import {packDiagnosticUpload, uploadBounds} from '../diagnostics/evidence-upload.mjs';
import {assessValuationEvidence} from '../market-evidence.mjs';
import {assemblyReturnBoundaryFixture} from '../diagnostics/assembly-return-fixtures.mjs';
import {paddedUploadFixture} from './profile-upload-io.mjs';

const byteSize = value => new TextEncoder().encode(JSON.stringify(value)).byteLength;
const hashValue = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function databaseTotal(stages) {
  return stages.reduce((total, stage) => {
    if (stage.database) for (const field of ['queries', 'rowsRead', 'rowsWritten']) total[field] += stage.database[field];
    return total;
  }, {queries: 0, rowsRead: 0, rowsWritten: 0});
}

export function createPairAbTransport(session, execute = execFile) {
  validatePairAbSession(session);
  return async (mode, body, sequence, authorized) => {
    validatePairAbSession(session);
    const target = session.targets.find(entry => entry.mode === mode);
    assert.ok(target && Number.isInteger(sequence) && sequence >= 1 && sequence <= pairAbPlan.clientRequestLimitPerWorker);
    const text = JSON.stringify(body); assert.ok(new TextEncoder().encode(text).byteLength <= uploadBounds.requestBytes);
    const config = 'url = ' + JSON.stringify(target.url + 'local-upload') + '\n' +
      (authorized ? 'header = ' + JSON.stringify('Authorization: Bearer ' + session.validationToken) + '\n' : '') +
      'header = "Content-Type: application/json"\nheader = ' + JSON.stringify('X-Validation-Sequence: ' + sequence) + '\n' +
      'data = ' + JSON.stringify(text) + '\n';
    const args = ['--disable', '--config', '-', '--silent', '--show-error', '--max-time', '30', '--proto', '=https', '--max-redirs', '0', '--write-out', '\n%{http_code}\n%{time_total}\n%header{x-validation-db}\n%header{x-validation-sdk}\n%header{x-validation-sequence}'];
    if (target.address) args.push('--resolve', new URL(target.url).hostname + ':443:' + target.address);
    return new Promise((resolve, reject) => {
      const child = execute('/usr/bin/curl', args, {maxBuffer: 1048576, timeout: 35000}, (error, stdout) => {
        if (error) return reject(Error('Bounded comparison transport failed'));
        try {
          const lines = stdout.split('\n'), returnedSequence = lines.pop(), sdk = lines.pop(), database = lines.pop(), elapsedSeconds = Number(lines.pop()), httpStatus = Number(lines.pop());
          assert.ok(Number.isFinite(elapsedSeconds) && elapsedSeconds >= 0);
          resolve({httpStatus, sequence: returnedSequence ? Number(returnedSequence) : null, database: database ? JSON.parse(database) : null, sdk: sdk ? JSON.parse(sdk) : null, curlElapsedMs: elapsedSeconds * 1000, payload: JSON.parse(lines.join('\n'))});
        } catch {reject(Error('Bounded comparison response invalid'));}
      });
      child.stdin.on('error', () => reject(Error('Comparison stdin failed'))); child.stdin.end(config);
    });
  };
}

export async function runPairAbChecks({call, clock = Date.now, onUpdate = () => {}, shouldContinue = () => true}) {
  assert.equal(typeof call, 'function');
  const modes = pairAbPlan.targets.map(target => target.mode), modeStages = Object.fromEntries(modes.map(mode => [mode, []]));
  const report = {version: pairAbPlan.version, prefix: pairAbPlan.prefix, startedAt: new Date(clock()).toISOString(), complete: false, syntheticOnly: true, sourceNetworkRequested: false, modesNotCombined: true, cpuMeasured: false, scheduledCompletionTested: false, freeBudgetApproved: false, productionChanged: false, phaseFromServerJobRow: true, instrumentationIncludesSdkCountersAndApplicationLogs: true, sdkCallsNotPhysicalRoundTrips: true, byteUnits: 'UTF8 JSON of business HTTP payload, not wire or D1 row bytes', clientRequestLimitTotal: pairAbPlan.clientRequestLimitTotal, attempts: [], pairs: [], runs: [], boundaries: []};
  async function pair(action, fields = {}, {owner = 'fixture-alice', authorized = true, expectedHttp = 200, label = action} = {}) {
    assert.ok(shouldContinue());
    assert.ok(report.pairs.length * 2 + 2 <= pairAbPlan.clientRequestLimitTotal);
    const sequence = report.pairs.length + 1;
    assert.ok(sequence <= pairAbPlan.clientRequestLimitPerWorker);
    const order = sequence % 2 ? modes : [...modes].reverse(), results = {}, stages = [];
    for (const mode of order) {
      assert.ok(shouldContinue());
      const body = {action, account: owner, ...(typeof fields === 'function' ? fields(mode) : fields)};
      assert.ok(byteSize(body) <= uploadBounds.requestBytes);
      const started = clock(), attempt = {mode, sequence, action, label, startedAt: new Date(started).toISOString(), completedAt: null, httpStatus: null, passed: false, transportFailed: false};
      report.attempts.push(attempt); onUpdate(report);
      let result;
      try {result = await call(mode, body, sequence, authorized);} catch {attempt.completedAt = new Date(clock()).toISOString(); attempt.transportFailed = true; onUpdate(report); throw Error('Comparison dispatch incomplete');}
      const completed = clock();
      const metadataValid = result.database?.complete === true && ['queries', 'rowsRead', 'rowsWritten'].every(name => Number.isSafeInteger(result.database[name]) && result.database[name] >= 0);
      const sdkValid = result.sdk && ['sdkCalls', 'sqlStatements'].every(name => Number.isSafeInteger(result.sdk[name]) && result.sdk[name] >= 0) && result.sdk.sqlStatements === result.database?.queries && result.sdk.sdkCalls <= result.sdk.sqlStatements && [null, 'uploading', 'assemble', 'closes', 'instruments', 'finalize', 'finished'].includes(result.sdk.phaseAtEntry);
      const passed = result.httpStatus === expectedHttp && (authorized ? result.sequence === sequence && metadataValid && sdkValid : result.sequence === null && result.database === null && result.sdk === null);
      const stage = {mode, sequence, action, label, startedAt: new Date(started).toISOString(), completedAt: new Date(completed).toISOString(), clientWallMs: completed - started, curlElapsedMs: result.curlElapsedMs ?? null, httpStatus: result.httpStatus, requestBytes: byteSize(body), responseBytes: byteSize(result.payload), database: result.database, sdk: result.sdk, passed};
      Object.assign(attempt, {completedAt: stage.completedAt, httpStatus: stage.httpStatus, passed, stage}); onUpdate(report);
      modeStages[mode].push(stage); stages.push(stage); results[mode] = result.payload;
      assert.ok(passed, 'Comparison request did not satisfy protocol');
    }
    const baseline = stages.find(stage => stage.mode === 'baseline'), candidate = stages.find(stage => stage.mode === 'assembly-pair');
    assert.equal(candidate.requestBytes, baseline.requestBytes); assert.equal(candidate.responseBytes, baseline.responseBytes);
    if (authorized) {assert.equal(candidate.database.queries, baseline.database.queries); assert.equal(candidate.database.rowsWritten, baseline.database.rowsWritten); assert.equal(candidate.sdk.phaseAtEntry, baseline.sdk.phaseAtEntry); assert.ok(candidate.sdk.sdkCalls <= baseline.sdk.sdkCalls);}
    if (action === 'begin' && expectedHttp === 200) {
      assert.equal(typeof results.baseline.id, 'string'); assert.equal(typeof results['assembly-pair'].id, 'string');
      assert.deepEqual({...results['assembly-pair'], id: null}, {...results.baseline, id: null});
    } else assert.deepEqual(results['assembly-pair'], results.baseline);
    report.pairs.push({sequence, action, label, executionOrder: order, stages, protocolMatches: true}); onUpdate(report);
    return results;
  }
  try {
    const fixtures = pairAbPlan.counts.map(count => ({count, kind: 'normal', input: mockMarketEvidence(count)}));
    fixtures.push({count: 50, kind: 'padded-valid', input: await paddedUploadFixture(50)}, {count: 5, kind: 'padded-ambiguous', input: await paddedUploadFixture(5, true)});
    for (const escaped of [false, true]) {const boundary = await assemblyReturnBoundaryFixture(escaped); fixtures.push({...boundary, kind: boundary.variant});}
    let lastIds;
    for (const [index, fixture] of fixtures.entries()) {
      const packed = await packDiagnosticUpload(fixture.input), first = report.pairs.length, started = clock();
      const begin = await pair('begin', {key: 'pair-ab-' + index, header: packed.header, version: 'pair-ab-' + index});
      const ids = Object.fromEntries(modes.map(mode => [mode, begin[mode].id])); lastIds = ids;
      for (const part of packed.parts) assert.equal((await pair('append', mode => ({id: ids[mode], part}))).baseline.status, 'accepted');
      assert.equal((await pair('seal', mode => ({id: ids[mode]}))).baseline.status, 'sealed');
      let steps = 0;
      while (steps++ < 160) {
        const response = (await pair('step', mode => ({id: ids[mode]}))).baseline;
        assert.ok((response.processed ?? 0) <= 1 && (response.closeConversions ?? 0) <= 1);
        if (response.status === 'finished') break;
        assert.equal(response.status, 'progress');
      }
      assert.equal(steps, 2 * fixture.count + 8);
      const result = await pair('result', mode => ({id: ids[mode]}));
      for (const mode of modes) assert.deepEqual(result[mode].result, assessValuationEvidence(fixture.input));
      assert.equal((await pair('state', mode => ({id: ids[mode]}))).baseline.phase, 'finished');
      const completed = clock(), selected = report.pairs.slice(first).flatMap(entry => entry.stages);
      report.runs.push({index, count: fixture.count, kind: fixture.kind, uploadedRecords: packed.parts.length, processingSteps: steps, fullPathCallsPerWorker: report.pairs.length - first, pairedClientWallMs: completed - started, referenceHash: hashValue(result.baseline.result), referenceMatches: true, groups: modes.map(mode => {
        const ownStages = selected.filter(stage => stage.mode === mode);
        return {mode, database: databaseTotal(ownStages), sdkCalls: ownStages.reduce((sum, stage) => sum + (stage.sdk?.sdkCalls ?? 0), 0), sumRequestWallMs: ownStages.reduce((sum, stage) => sum + stage.clientWallMs, 0), observedPairedCompletionMs: Date.parse(ownStages.at(-1).completedAt) - Date.parse(ownStages[0].startedAt)};
      })}); onUpdate(report);
      
    }
    for (const probe of [
      {action: 'state', fields: {id: 'not-a-job'}, options: {authorized: false, expectedHttp: 401, label: 'unauthorized'}, expected: undefined},
      {action: 'failure', fields: {}, options: {expectedHttp: 405, label: 'disabled-action'}, expected: undefined},
      {action: 'state', fields: mode => ({id: lastIds[mode]}), options: {owner: 'fixture-bob', label: 'other-owner'}, expected: 'not-found'},
      {action: 'begin', fields: {}, options: {owner: 'not-a-fixture', expectedHttp: 400, label: 'invalid-account'}, expected: undefined}
    ]) {
      const result = await pair(probe.action, probe.fields, probe.options);
      if (probe.expected) assert.equal(result.baseline.status, probe.expected);
      report.boundaries.push({label: probe.options.label, passed: true});
    }
    assert.equal(report.pairs.length, pairAbPlan.expectedRequestsPerWorker);
    assert.equal(report.attempts.length, report.pairs.length * 2);
    report.groups = modes.map(mode => ({mode, requests: modeStages[mode].length, database: databaseTotal(modeStages[mode]), sdkCalls: modeStages[mode].reduce((sum, stage) => sum + (stage.sdk?.sdkCalls ?? 0), 0), phases: [...new Set(modeStages[mode].map(stage => stage.sdk?.phaseAtEntry ?? 'none'))].map(phase => {
      const selected = modeStages[mode].filter(stage => (stage.sdk?.phaseAtEntry ?? 'none') === phase);
      return {phase, requests: selected.length, sdkCalls: selected.reduce((sum, stage) => sum + (stage.sdk?.sdkCalls ?? 0), 0), sqlStatements: selected.reduce((sum, stage) => sum + (stage.sdk?.sqlStatements ?? 0), 0), database: databaseTotal(selected), responseBytes: selected.reduce((sum, stage) => sum + stage.responseBytes, 0)};
    })}));
    report.complete = true; report.completedAt = new Date(clock()).toISOString(); onUpdate(report); return report;
  } catch (error) {
    report.complete = false; report.completedAt = new Date(clock()).toISOString(); report.completedPairs = report.pairs.length;
    onUpdate(report); error.pairAbReport = report; throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    assert.equal(process.argv.length, 2);
    const output = pairAbPlan.prefix + '-checks-v0.3.6.json';
    assert.ok(!existsSync(output), 'Comparison namespace already consumed');
    const session = validatePairAbSession(JSON.parse(readFileSync(pairAbPlan.sessionFile, 'utf8')));
    const report = await runPairAbChecks({call: createPairAbTransport(session), shouldContinue: () => Date.now() < Date.parse(session.expiresAt), onUpdate: value => writeFileSync(output, JSON.stringify(value, null, 2) + '\n', {flag: existsSync(output) ? 'w' : 'wx'})});
    console.log(JSON.stringify({complete: report.complete, pairs: report.pairs.length, clientRequests: report.pairs.length * 2, cloudCpuMeasured: false}));
  } catch {console.error('State comparison incomplete; credentials and response contents withheld. No cloud CPU conclusion.'); process.exitCode = 1;}
}
