import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {analyzePhaseTransfer, capturePhaseCurl, createDiagnosedProbeTransport, phaseCurlArguments, safePhaseDiagnostic, unknownPhaseDiagnostic} from '../diagnostics/phase-transport-diagnostics.mjs';
import {PhaseDiagnosticError, runDiagnosedPhaseClient, runDiagnosedPhaseLifecycle} from '../diagnostics/phase-client-diagnostics.mjs';
import {phaseCloudAttempts} from '../diagnostics/phase-probe-cloud-control.mjs';

const legacyReference = process.env.PHASE_TRANSPORT_REFERENCE === 'legacy';
const marker = '\n__GAINTRACE_PHASE_RESPONSE_V1__\n';
const selected = phaseCloudAttempts()[0];
const frame = (body, status = 200, metadata = '') => body + (legacyReference ? '\n' : marker) + [status, '0.001', '1', 'control', metadata, 'abcdef0123456789-TEST'].join('\n');
const reference = JSON.parse(readFileSync(new URL('../market-phase-probe-preparation-v0.3.6.json', import.meta.url))).nativeEvidence;
const goodMetadata = JSON.stringify(reference.calls[0].stages);
const input = (stdout, error = null, stderr = '') => ({stdout, error, stderr});
const analyze = transfer => analyzePhaseTransfer(transfer, selected);
const session = () => ({attempts: 0, expiresAt: new Date(2000000).toISOString()});

function legacyParse(output) {
  const source = readFileSync(new URL('../scripts/cloud-phase-probe-control.mjs', import.meta.url), 'utf8');
  const deployment = JSON.parse(readFileSync(new URL('../market-phase-controls-01-deployment-v0.3.6.json', import.meta.url)));
  assert.equal(createHash('sha256').update(source).digest('hex'), deployment.sourceHashes['scripts/cloud-phase-probe-control.mjs']);
  const start = source.indexOf("const lines = output.split('\\n'), ray = lines.pop()"), end = source.indexOf('\n    }});', start);
  assert.ok(start >= 0 && end > start);
  const parse = Function('output', "'use strict';\n" + source.slice(start, end));
  try {return parse(output);} catch {return {httpStatus: null};}
}

test('non-JSON HTTP failure retains status before body parsing', async () => {
  const output = frame('<html>synthetic upstream failure</html>', 502);
  const result = legacyReference ? legacyParse(output) : (await import('../diagnostics/phase-transport-diagnostics.mjs')).analyzePhaseTransfer({stdout: output, stderr: '', error: null}, selected);
  assert.equal(result.httpStatus, 502);
  if (!legacyReference) {
    assert.equal(result.diagnostics.failureCategory, 'http-unexpected-status');
    assert.equal(result.diagnostics.bodyFormat, 'non-json');
  }
});

test('curl exit codes classify without stderr guesses and preserve any available HTTP status', () => {
  for (const [code, category] of [[6, 'dns-resolution'], [7, 'connection'], [28, 'curl-timeout'], [35, 'tls-handshake'], [60, 'tls-certificate'], [56, 'receive'], [92, 'http2-stream'], [99, 'curl-exit-other']]) {
    const result = analyze(input(frame('{"ok":true}', 200, goodMetadata), {code}, 'private-fixture'));
    assert.equal(result.httpStatus, 200); assert.equal(result.diagnostics.failureCategory, category);
    assert.equal(result.diagnostics.curlExitCode, code); assert.equal(result.diagnostics.failureStage, 'transport');
    assert.equal(result.diagnostics.rootCauseEstablished, false);
  }
});

test('process launch, output limits and termination remain distinct from a reported curl timeout', () => {
  for (const [error, category] of [[{code: 'ENOENT'}, 'process-launch'], [{code: 'EPIPE'}, 'process-stdin'], [{code: 'ETIMEDOUT'}, 'process-timeout'], [{code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'}, 'process-output-limit'], [{signal: 'SIGTERM', killed: true}, 'process-terminated']]) {
    const result = analyze(input('', error));
    assert.equal(result.diagnostics.failureCategory, category); assert.equal(result.httpStatus, null);
  }
});

test('body and metadata failures do not erase 200 status or become transport/CPU diagnoses', () => {
  for (const [body, metadataText, category] of [['<html>private-fixture</html>', goodMetadata, 'response-body-json'], ['{"ok":true}', '{broken', 'response-metadata-json'], ['{"ok":true}', '42', 'response-metadata-schema'], ['{"ok":true}', '', 'response-metadata-schema']]) {
    const result = analyze(input(frame(body, 200, metadataText)));
    assert.equal(result.httpStatus, 200); assert.equal(result.diagnostics.failureCategory, category);
  }
  const incomplete = structuredClone(reference.calls[0].stages); incomplete.admission.metadataComplete = false;
  assert.equal(analyze(input(frame('{"ok":true}', 200, JSON.stringify(incomplete)))).diagnostics.failureCategory, 'response-protocol');
});

test('missing/truncated footers and invalid UTF8 are bounded while retaining parsable status', () => {
  assert.equal(analyze(input('private-fixture')).diagnostics.failureCategory, 'response-framing');
  const partial = analyze(input('<' + marker + '502\n0.001'));
  assert.equal(partial.httpStatus, 502); assert.equal(partial.diagnostics.framing, 'invalid-footer');
  const invalid = Buffer.concat([Buffer.from([255]), Buffer.from(marker + [200, '0.001', 1, 'control', goodMetadata, ''].join('\n'))]);
  const result = analyze(input(invalid));
  assert.equal(result.httpStatus, 200); assert.equal(result.diagnostics.bodyFormat, 'invalid-utf8');
});

test('unknown error fields, stderr/body contents and metadata extras cannot enter the diagnostic DTO', () => {
  const extra = structuredClone(reference.calls[0].stages); extra.admission.private = 'private-fixture';
  const result = analyze(input(frame('{"ok":true,"private":"private-fixture"}', 200, JSON.stringify(extra)), null, 'private-fixture'));
  assert.equal(result.diagnostics.failureCategory, null);
  assert.equal(result.stages.admission.private, undefined);
  assert.doesNotMatch(JSON.stringify(result), /private-fixture/);
  const diagnostic = {...result.diagnostics, private: 'private-fixture', headerPresence: {...result.diagnostics.headerPresence, private: 'private-fixture'}};
  assert.doesNotMatch(JSON.stringify(safePhaseDiagnostic(diagnostic)), /private-fixture/);
  const failure = new PhaseDiagnosticError(diagnostic);
  assert.ok(Object.isFrozen(failure.diagnostics)); assert.ok(Object.isFrozen(failure.diagnostics.headerPresence));
  assert.doesNotMatch(JSON.stringify(failure), /private-fixture/);
});

test('fixed curl arguments cannot add retries, redirects, arbitrary targets or TLS bypass through configuration', async () => {
  const base = 'url = "https://gaintrace-phase-controls-01.fixture.workers.dev/phase-probe"\nheader = "Content-Type: application/json"\nheader = "X-Probe-Sequence: 1"\ndata = "{}"\n';
  assert.ok(!phaseCurlArguments().some(value => ['-k', '--insecure', '--retry', '-L'].includes(value)));
  for (const config of [base + 'insecure = true\n', base.replace('https:', 'http:'), base.replace('gaintrace-phase-controls-01.fixture.workers.dev', 'other.example'), base + 'header = "Authorization: arbitrary"\n']) assert.throws(() => capturePhaseCurl(config, {execute() {throw Error('Must not execute');}}));
  assert.throws(() => phaseCurlArguments('other.example:443:192.0.2.1'));
});

test('actual child callback/stdin/buffer flow records a nonzero exit without exposing configuration in argv', async () => {
  const target = {url: 'https://gaintrace-phase-controls-01.fixture.workers.dev/', address: '192.0.2.1', validationToken: 'a'.repeat(64)};
  for (const [scenario, category] of [['success', null], ['http-html', 'http-unexpected-status'], ['http2-exit', 'http2-stream']]) {
    let called = 0;
    const invoke = createDiagnosedProbeTransport(target, {execute(binary, args, options, callback) {
      called++; assert.equal(binary, '/usr/bin/curl'); assert.doesNotMatch(JSON.stringify(args), /a{64}/);
      assert.equal(options.encoding, 'buffer'); assert.equal(options.timeout, 35000);
      return execFile(process.execPath, [new URL('./fixtures/phase-curl-child.mjs', import.meta.url).pathname, scenario], options, callback);
    }});
    const result = await invoke(selected); assert.equal(called, 1);
    assert.equal(result.diagnostics.failureCategory, category);
    assert.equal(result.httpStatus, scenario === 'http-html' ? 502 : 200);
    assert.doesNotMatch(JSON.stringify(result), /private-fixture|a{64}/);
  }
});

test('classified transport errors cannot be accepted as success even when body/status appear valid', async () => {
  const current = session(); let calls = 0, saved;
  await assert.rejects(() => runDiagnosedPhaseClient(current, {clock: () => 1000, save: async report => {saved = structuredClone(report);}, invoke: async () => {calls++; return analyze(input(frame('{"ok":true}', 200, goodMetadata), {code: 92}));}}), PhaseDiagnosticError);
  assert.equal(calls, 1); assert.equal(current.attempts, 1);
  assert.equal(saved.attempts[0].httpStatus, 200); assert.equal(saved.attempts[0].passed, false);
  assert.equal(saved.attempts[0].failureDiagnostic.failureCategory, 'http2-stream');
});

test('diagnosed client persists 502 and classification at the existing counted failure seam', async () => {
  let saved, calls = 0;
  await assert.rejects(() => runDiagnosedPhaseClient(session(), {clock: () => 1000, save: async report => {saved = structuredClone(report);}, invoke: async () => {calls++; return analyze(input(frame('<html>private-fixture</html>', 502)));}}), PhaseDiagnosticError);
  assert.equal(calls, 1); assert.equal(saved.attempts[0].httpStatus, 502);
  assert.equal(saved.attempts[0].failureDiagnostic.bodyFormat, 'non-json');
  assert.equal(saved.attempts[0].failureDiagnostic.failureCategory, 'http-unexpected-status');
  assert.doesNotMatch(JSON.stringify(saved), /private-fixture/);
});

test('existing 40-attempt stop/expiry contract is retained for a complete offline classified run', async () => {
  const current = session(); let calls = 0;
  const report = await runDiagnosedPhaseClient(current, {clock: () => 1000, save: async () => {}, invoke: async descriptor => {
    calls++;
    const metadataText = descriptor.kind === 'probe' ? JSON.stringify(reference.calls.find(call => call.sequence === descriptor.sequence).stages) : descriptor.kind === 'consumed-slot' ? JSON.stringify({admission: {sdkCalls: 1, sqlStatements: 4, resultRowsJsonBytes: 8, rowsRead: 5, rowsWritten: 2, metadataComplete: true}}) : '';
    const body = descriptor.kind === 'probe' ? '{"ok":true}' : '{"ok":false}';
    const output = body + marker + [descriptor.expectedStatus, '0.001', descriptor.mode ? descriptor.sequence : '', descriptor.mode ?? '', metadataText, ''].join('\n');
    return analyzePhaseTransfer(input(output), descriptor);
  }});
  assert.equal(calls, 40); assert.equal(current.attempts, 40); assert.equal(report.complete, true);
  await assert.rejects(() => runDiagnosedPhaseClient(current, {save() {}, invoke() {throw Error('Must not send');}}));
  await assert.rejects(() => runDiagnosedPhaseClient({attempts: 0, expiresAt: new Date(1).toISOString()}, {clock: () => 1000, save() {}, invoke() {throw Error('Must not send');}}));
});

test('first failure phase and diagnostic survive successful cleanup rather than becoming cleanup errors', async () => {
  let saved, cleanups = 0;
  const diagnostic = analyze(input(frame('<', 502))).diagnostics;
  const callbacks = {deploy: async () => ({}), execute: async () => {throw new PhaseDiagnosticError(diagnostic);}, audit: async () => {}, observe: async () => {}, cleanup: async () => {cleanups++;}};
  await assert.rejects(() => runDiagnosedPhaseLifecycle(callbacks, {save: async report => {saved = report;}}), error => {
    assert.equal(error.name, 'PhaseLifecycleDiagnosticError'); assert.equal(error.report.firstFailurePhase, 'execute'); return true;
  });
  assert.equal(cleanups, 1); assert.equal(saved.firstFailurePhase, 'execute'); assert.equal(saved.cleanupFailurePhase, null);
  assert.equal(saved.cleanupSucceeded, true); assert.equal(saved.firstFailureDiagnostic.httpStatus, 502);
});

test('cleanup and reporting errors stay separate and still cannot prevent the cleanup attempt', async () => {
  let cleanups = 0;
  const callbacks = {deploy: async () => ({}), execute: async () => {throw Error('private-fixture');}, audit: async () => {}, observe: async () => {}, cleanup: async () => {cleanups++; throw Error('private-fixture');}};
  await assert.rejects(() => runDiagnosedPhaseLifecycle(callbacks), error => {
    assert.equal(error.report.firstFailurePhase, 'execute'); assert.equal(error.report.cleanupFailurePhase, 'cleanup'); assert.equal(error.report.cleanupSucceeded, false);
    assert.doesNotMatch(JSON.stringify(error), /private-fixture/); return true;
  });
  callbacks.cleanup = async () => {cleanups++;}; callbacks.execute = async () => ({});
  await assert.rejects(() => runDiagnosedPhaseLifecycle(callbacks, {save: async () => {throw Error('private-fixture');}}), error => {
    assert.equal(error.report.reportingFailurePhase, 'deploy'); assert.equal(error.report.cleanupFailurePhase, null); assert.equal(error.report.cleanupSucceeded, true); return true;
  });
  assert.equal(cleanups, 2);
});

test('unknown invocation exceptions and diagnostic extension fields never persist raw errors', async () => {
  let saved;
  await assert.rejects(() => runDiagnosedPhaseClient(session(), {clock: () => 1000, save: async report => {saved = report;}, invoke: async () => {throw Error('private-fixture');}}));
  assert.equal(saved.attempts[0].failureDiagnostic.failureCategory, 'invocation-exception');
  assert.doesNotMatch(JSON.stringify(saved), /private-fixture/);
  assert.deepEqual(safePhaseDiagnostic({schema: 1, failureCategory: 'private-fixture'}), unknownPhaseDiagnostic());
});

test('offline archive preserves selected sources and explicitly leaves historical cloud diagnosis unresolved', () => {
  const report = JSON.parse(readFileSync(new URL('../phase-transport-diagnostics-local-v0.3.6.json', import.meta.url)));
  assert.equal(report.complete, true); assert.equal(report.cases.length, 16); assert.equal(report.syntheticChildExecutions, 3);
  assert.equal(report.boundedClient.completeOfflineAttempts, 40); assert.equal(report.boundedClient.failedCaseAttempts, 1);
  assert.equal(report.legacySynthetic502Status, null); assert.equal(report.candidate502Status, 502);
  assert.equal(report.networkRequested, false); assert.equal(report.cloudRequests, 0); assert.equal(report.portsOpened, false);
  assert.equal(report.historicalSecondFailureDiagnosed, false); assert.equal(report.cloudErrorFixed, false);
  assert.equal(report.wiredIntoLegacyCloudController, false); assert.equal(report.wiredToExistingClientAndLifecycleOffline, true);
  for (const [name, digest] of Object.entries(report.sourceHashes)) assert.equal(createHash('sha256').update(readFileSync(new URL('../' + name, import.meta.url))).digest('hex'), digest, name);
  assert.doesNotMatch(JSON.stringify(report), /private-fixture|a{64}|Bearer |@qq\.com|https:\/\//);
});
