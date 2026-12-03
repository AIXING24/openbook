import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {existsSync, readFileSync, writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {analyzePhaseTransfer, createDiagnosedProbeTransport, phaseResponseMarker} from '../diagnostics/phase-transport-diagnostics.mjs';
import {PhaseDiagnosticError, runDiagnosedPhaseClient, runDiagnosedPhaseLifecycle} from '../diagnostics/phase-client-diagnostics.mjs';
import {phaseCloudAttempts} from '../diagnostics/phase-probe-cloud-control.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const outputFile = new URL('../phase-transport-diagnostics-local-v0.3.6.json', import.meta.url);
const reference = JSON.parse(readFileSync(new URL('../market-phase-probe-preparation-v0.3.6.json', import.meta.url))).nativeEvidence;
const selected = phaseCloudAttempts()[0], goodMetadata = JSON.stringify(reference.calls[0].stages);
const frame = (body, status = 200, metadata = goodMetadata) => body + phaseResponseMarker + [status, '0.001', 1, 'control', metadata, ''].join('\n');

try {
  assert.equal(process.argv.length, 2); assert.equal(existsSync(outputFile), false);
  const legacyLocation = new URL('./cloud-phase-probe-control.mjs', import.meta.url), legacySource = readFileSync(legacyLocation, 'utf8');
  const deployment = JSON.parse(readFileSync(new URL('../market-phase-controls-01-deployment-v0.3.6.json', import.meta.url)));
  assert.equal(hash(legacySource), deployment.sourceHashes['scripts/cloud-phase-probe-control.mjs']);
  const start = legacySource.indexOf("const lines = output.split('\\n'), ray = lines.pop()"), end = legacySource.indexOf('\n    }});', start);
  assert.ok(start >= 0 && end > start);
  const legacyParse = Function('output', "'use strict';\n" + legacySource.slice(start, end));
  let legacyStatus = null;
  try {legacyStatus = legacyParse('<html>synthetic failure</html>\n' + [502, '0.001', 1, 'control', '', ''].join('\n')).httpStatus;} catch {}
  assert.equal(legacyStatus, null);
  const incomplete = structuredClone(reference.calls[0].stages); incomplete.admission.metadataComplete = false;
  const specifications = [
    ['control-success', frame('{"ok":true}'), null, null],
    ['dns-exit', '', {code: 6}, 'dns-resolution'],
    ['connect-exit', '', {code: 7}, 'connection'],
    ['curl-timeout-exit', '', {code: 28}, 'curl-timeout'],
    ['tls-exit', '', {code: 35}, 'tls-handshake'],
    ['certificate-exit', '', {code: 60}, 'tls-certificate'],
    ['http2-with-200', frame('{"ok":true}'), {code: 92}, 'http2-stream'],
    ['html-502', frame('<html>private-fixture</html>', 502), null, 'http-unexpected-status'],
    ['html-200', frame('<html>private-fixture</html>'), null, 'response-body-json'],
    ['metadata-non-json', frame('{"ok":true}', 200, '{broken'), null, 'response-metadata-json'],
    ['metadata-shape', frame('{"ok":true}', 200, '42'), null, 'response-metadata-schema'],
    ['metadata-incomplete', frame('{"ok":true}', 200, JSON.stringify(incomplete)), null, 'response-protocol'],
    ['missing-footer', 'private-fixture', null, 'response-framing'],
    ['truncated-footer-with-502', '<' + phaseResponseMarker + '502\n0.001', null, 'response-framing'],
    ['invalid-body-utf8', Buffer.concat([Buffer.from([255]), Buffer.from(frame('').slice(0))]), null, 'response-body-json'],
    ['launch-error', '', {code: 'ENOENT'}, 'process-launch']
  ];
  const cases = specifications.map(([name, stdout, error, expected]) => {
    const result = analyzePhaseTransfer({stdout, stderr: 'private-fixture stderr', error}, selected);
    assert.equal(result.diagnostics.failureCategory, expected);
    return {name, httpStatus: result.httpStatus, diagnostics: result.diagnostics};
  });
  const processCases = [], target = {url: 'https://gaintrace-phase-controls-01.fixture.workers.dev/', address: '192.0.2.1', validationToken: 'a'.repeat(64)};
  let childProcesses = 0;
  for (const [scenario, category] of [['success', null], ['http-html', 'http-unexpected-status'], ['http2-exit', 'http2-stream']]) {
    const invoke = createDiagnosedProbeTransport(target, {execute(binary, args, options, callback) {
      assert.equal(binary, '/usr/bin/curl'); assert.doesNotMatch(JSON.stringify(args), /a{64}/); childProcesses++;
      return execFile(process.execPath, [new URL('../tests/fixtures/phase-curl-child.mjs', import.meta.url).pathname, scenario], options, callback);
    }});
    const result = await invoke(selected); assert.equal(result.diagnostics.failureCategory, category);
    processCases.push({scenario, httpStatus: result.httpStatus, diagnostics: result.diagnostics});
  }
  let failureReport;
  const failedSession = {attempts: 0, expiresAt: new Date(2000000).toISOString()};
  await assert.rejects(() => runDiagnosedPhaseClient(failedSession, {clock: () => 1000, save: async report => {failureReport = structuredClone(report);}, invoke: async () => analyzePhaseTransfer({stdout: frame('<html>private-fixture</html>', 502), stderr: '', error: null}, selected)}), PhaseDiagnosticError);
  assert.equal(failureReport.attempts.length, 1); assert.equal(failureReport.attempts[0].httpStatus, 502);
  const fullSession = {attempts: 0, expiresAt: new Date(2000000).toISOString()};
  const completed = await runDiagnosedPhaseClient(fullSession, {clock: () => 1000, save: async () => {}, invoke: async descriptor => {
    const metadata = descriptor.kind === 'probe' ? JSON.stringify(reference.calls.find(call => call.sequence === descriptor.sequence).stages) : descriptor.kind === 'consumed-slot' ? JSON.stringify({admission: {sdkCalls: 1, sqlStatements: 4, resultRowsJsonBytes: 8, rowsRead: 5, rowsWritten: 2, metadataComplete: true}}) : '';
    const body = descriptor.kind === 'probe' ? '{"ok":true}' : '{"ok":false}';
    return analyzePhaseTransfer({stdout: body + phaseResponseMarker + [descriptor.expectedStatus, '0.001', descriptor.mode ? descriptor.sequence : '', descriptor.mode ?? '', metadata, ''].join('\n'), stderr: '', error: null}, descriptor);
  }});
  assert.equal(completed.attempts.length, 40); assert.equal(fullSession.attempts, 40);
  const lifecycles = [];
  for (const cleanupFails of [false, true]) {
    const callbacks = {deploy: async () => ({}), execute: async () => {throw new PhaseDiagnosticError(cases.find(entry => entry.name === 'html-502').diagnostics);}, audit: async () => {}, observe: async () => {}, cleanup: async () => {if (cleanupFails) throw Error('private-fixture');}};
    try {await runDiagnosedPhaseLifecycle(callbacks);} catch (error) {lifecycles.push(error.report);}
  }
  assert.equal(lifecycles[0].firstFailurePhase, 'execute'); assert.equal(lifecycles[0].cleanupSucceeded, true);
  assert.equal(lifecycles[1].cleanupFailurePhase, 'cleanup'); assert.equal(lifecycles[1].firstFailurePhase, 'execute');
  const sourceFiles = ['diagnostics/phase-transport-diagnostics.mjs', 'diagnostics/phase-client-diagnostics.mjs', 'diagnostics/phase-probe-cloud-control.mjs', 'scripts/cloud-phase-probe-control.mjs', 'scripts/rehearse-phase-transport-diagnostics.mjs', 'tests/fixtures/phase-curl-child.mjs', 'market-phase-controls-01-deployment-v0.3.6.json', 'market-phase-controls-01-checks-v0.3.6.json', 'market-phase-controls-01-cleanup-v0.3.6.json', 'market-evidence.mjs', 'market-validation.mjs'];
  const sourceHashes = Object.fromEntries(sourceFiles.map(name => [name, hash(readFileSync(new URL('../' + name, import.meta.url)))]));
  const report = {version: 'backend v0.3.6 local transport observability candidate', checkedAt: new Date().toISOString(), complete: true,
    networkRequested: false, cloudRequests: 0, portsOpened: false, cloudResourcesCreated: false,
    actualCurlTransferExecuted: false, syntheticChildExecutions: childProcesses, syntheticCurlExitCodes: true,
    historicalSecondFailureDiagnosed: false, cloudErrorFixed: false, freeBudgetApproved: false, rootCauseEstablished: false,
    wiredToExistingClientAndLifecycleOffline: true, wiredIntoLegacyCloudController: false, productionChanged: false,
    legacyParserSameAsExecutedSource: true, legacySynthetic502Status: legacyStatus, candidate502Status: cases.find(entry => entry.name === 'html-502').httpStatus,
    boundedClient: {completeOfflineAttempts: completed.attempts.length, failedCaseAttempts: failedSession.attempts, noRetry: true, retainedFailure: failureReport.attempts[0]},
    sourceHashes, cases, processCases, lifecycles};
  assert.doesNotMatch(JSON.stringify(report), /private-fixture|a{64}|Bearer |@qq\.com|https:\/\/|stderr\s*:/);
  writeFileSync(outputFile, JSON.stringify(report, null, 2) + '\n', {flag: 'wx'});
  console.log(JSON.stringify({complete: true, syntheticCases: cases.length, actualOfflineChildren: childProcesses, boundedOfflineAttempts: completed.attempts.length, networkRequested: false, historicalSecondFailureDiagnosed: false}));
} catch {console.error('Offline diagnostic validation incomplete; raw fixtures and existing reports not published or overwritten.'); process.exitCode = 1;}
