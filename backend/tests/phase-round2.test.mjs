import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {execFile} from 'node:child_process';
import {phaseRound2Plan as plan} from '../diagnostics/phase-round2-plan.mjs';
import {phaseProbePlan} from '../diagnostics/phase-probe-plan.mjs';
import {createRound2Probe} from '../diagnostics/phase-round2-entry.mjs';
import {assertRound2Session, round2Config, executeRound2} from '../diagnostics/phase-round2-engine.mjs';
import {round2ProbeInput, createRound2Transport, captureRound2Transfer} from '../diagnostics/phase-round2-transport.mjs';
import {rehearseRound2, round2FixtureOriginal} from '../diagnostics/phase-round2-rehearsal.mjs';
import {phaseCloudAttempts, phaseCloudHash} from '../diagnostics/phase-probe-cloud-control.mjs';
import {runRound2Cloud} from '../scripts/cloud-phase-round2.mjs';

const session = () => ({prefix: plan.prefix, account: round2FixtureOriginal.account_id, workerName: plan.workerName, databaseName: plan.databaseName, freshIsolation: true, originalSettingsHash: 'b'.repeat(64), validationToken: 'a'.repeat(64), attempts: 0,
  startedAt: new Date(1000).toISOString(), expiresAt: new Date(1801000).toISOString(), databaseCreationAttempted: true, workerCreationAttempted: false, databaseId: '22222222-2222-4222-8222-222222222222', url: 'https://gaintrace-phase-controls-02.fixture.workers.dev/', address: '192.0.2.1'});

test('round2 names and private state are isolated while preserving 36 slots, four boundaries and lifetime', () => {
  assert.equal(plan.prefix, 'market-phase-controls-02'); assert.equal(plan.workerName, 'gaintrace-phase-controls-02');
  assert.notEqual(plan.prefix, phaseProbePlan.prefix); assert.notEqual(plan.workerName, phaseProbePlan.workerName);
  assert.equal(plan.validRequests + plan.boundaryRequests, 40); assert.equal(plan.lifetimeMs, 1800000);
  assertRound2Session(round2FixtureOriginal, session());
  assert.equal(round2Config(round2FixtureOriginal, session()).main, plan.entry);
  for (const changed of [{prefix: phaseProbePlan.prefix}, {workerName: round2FixtureOriginal.name}, {databaseId: round2FixtureOriginal.d1_databases[0].database_id}, {attempts: 41}]) assert.throws(() => assertRound2Session(round2FixtureOriginal, {...session(), ...changed}));
});

test('new outer namespace gate rejects the old prefix and still requires original authentication before DB access', async () => {
  const now = Date.now(), worker = createRound2Probe({clock: () => now, onEvent() {}});
  const request = () => new Request('https://fixture.invalid/phase-probe', {method: 'POST', body: '{}'});
  const env = {PHASE_PROBE_PREFIX: phaseProbePlan.prefix, DB: {prepare() {throw Error('No DB');}}};
  assert.equal((await worker.fetch(request(), env)).status, 401);
  env.PHASE_PROBE_PREFIX = plan.prefix;
  assert.equal((await worker.fetch(request(), env)).status, 401); assert.equal(env.PHASE_PROBE_PREFIX, plan.prefix);
});

test('full new execution chain seeds, invokes 40 probes and verifies original commits before removing owned resources', async () => {
  const report = await rehearseRound2();
  assert.equal(report.failure, null); assert.equal(report.probeAttempts, 40);
  assert.equal(report.reports.checks.prefix, plan.prefix); assert.equal(report.reports.checks.complete, true);
  assert.equal(report.reports.audit.originalCommitMatches, 18); assert.equal(report.reports.audit.consumedSlots, 36);
  assert.equal(report.reports.cleanup.complete, true); assert.equal(report.privateSessionRemoved, true);
  assert.equal(report.protectedOriginalPresent, true); assert.equal(report.cloudRequests, 0);
  assert.equal(report.modeledMetadataUsed, true); assert.equal(report.modeledControlPlane, true);
});

test('HTML502 is classified at request two and no remaining budget or old target is replayed', async () => {
  const report = await rehearseRound2({scenario: 'http-html'});
  assert.equal(report.probeAttempts, 2); assert.equal(report.reports.checks.attempts[1].httpStatus, 502);
  assert.equal(report.reports.checks.attempts[1].failureDiagnostic.failureCategory, 'http-unexpected-status');
  assert.equal(report.reports.lifecycle.firstFailurePhase, 'execute'); assert.equal(report.reports.lifecycle.cleanupSucceeded, true);
  assert.equal(report.reports.audit.consumedSlots, 1); assert.equal(report.reports.cleanup.complete, true);
});

test('HTTP200 plus curl92 still fails and preserves first phase while acknowledging possible server effects', async () => {
  const report = await rehearseRound2({scenario: 'http2-stream'});
  assert.equal(report.probeAttempts, 2); assert.equal(report.reports.checks.attempts[1].httpStatus, 200);
  assert.equal(report.reports.checks.attempts[1].passed, false);
  assert.equal(report.reports.checks.attempts[1].failureDiagnostic.curlExitCode, 92);
  assert.equal(report.reports.audit.consumedSlots, 2); assert.equal(report.reports.failure.rootPhase, 'execute');
  assert.equal(report.privateSessionRemoved, true);
});

test('partial deploy and lost create response independently delete only fresh owned targets', async () => {
  for (const scenario of ['deploy-failure', 'lost-create-response']) {
    const report = await rehearseRound2({scenario});
    assert.equal(report.probeAttempts, 0); assert.equal(report.reports.failure.rootPhase, 'deploy');
    assert.equal(report.simulatedDatabaseRemoved, true); assert.equal(report.simulatedWorkerRemoved, true);
    assert.equal(report.reports.cleanup.complete, true); assert.equal(report.protectedOriginalPresent, true);
  }
});

test('cleanup failure leaves truthful residue/private-state flags, separate from completed client execution', async () => {
  const report = await rehearseRound2({scenario: 'cleanup-failure'});
  assert.equal(report.probeAttempts, 40); assert.equal(report.reports.checks.complete, true);
  assert.equal(report.reports.cleanup.complete, false); assert.equal(report.reports.cleanup.resourcesRemoved, false);
  assert.equal(report.privateSessionRemoved, false); assert.equal(report.simulatedWorkerRemoved, false);
  assert.equal(report.reports.lifecycle.cleanupFailurePhase, 'cleanup'); assert.equal(report.protectedOriginalPresent, true);
});

test('reporting failure cannot turn successful resource deletion into a resource cleanup failure', async () => {
  const report = await rehearseRound2({scenario: 'reporting-failure'});
  assert.equal(report.simulatedDatabaseRemoved, true); assert.equal(report.simulatedWorkerRemoved, true); assert.equal(report.privateSessionRemoved, true);
  assert.equal(report.failure.report.reportingFailurePhase, 'cleanup'); assert.equal(report.failure.report.cleanupSucceeded, true);
  assert.equal(report.failure.report.cleanupFailurePhase, null); assert.equal(report.reports.failure.rootPhase, 'reporting');
  assert.equal(report.reports.failure.cleanupResult.resourcesRemoved, true);
});

test('expired or pre-existing targets cause no probes and do not get adopted/deleted', async () => {
  const expired = await rehearseRound2({scenario: 'expired'});
  assert.equal(expired.probeAttempts, 0); assert.equal(expired.reports.cleanup.complete, true);
  const existing = await rehearseRound2({scenario: 'existing-target'});
  assert.equal(existing.probeAttempts, 0); assert.equal(existing.simulatedWorkerRemoved, false);
  assert.equal(existing.reports.cleanup, undefined); assert.equal(existing.privateSessionRemoved, true);
});

test('round2 curl factory uses only its new hostname, stdin credential and classified child flow', async () => {
  assert.throws(() => round2ProbeInput({...session(), url: 'https://gaintrace-phase-controls-01.fixture.workers.dev/'}, phaseCloudAttempts()[0]));
  assert.throws(() => captureRound2Transfer('url = "http://other.example"\ninsecure = true\n'));
  const invoke = createRound2Transport(session(), {execute(binary, args, options, callback) {
    assert.equal(binary, '/usr/bin/curl'); assert.ok(args.includes('gaintrace-phase-controls-02.fixture.workers.dev:443:192.0.2.1'));
    assert.doesNotMatch(JSON.stringify(args), /a{64}/);
    return execFile(process.execPath, [new URL('./fixtures/phase-curl-child.mjs', import.meta.url).pathname, 'http2-exit'], options, callback);
  }});
  const result = await invoke(phaseCloudAttempts()[0]); assert.equal(result.httpStatus, 200); assert.equal(result.diagnostics.failureCategory, 'http2-stream');
});

test('cloud CLI confirmation is checked before credentials/configuration and cannot run on generic continue', async () => {
  await assert.rejects(() => runRound2Cloud('all', '--confirm-scope=market-phase-controls-01'));
  await assert.rejects(() => runRound2Cloud('all', undefined));
});

test('expired owned session can recover cleanup without new deployment, probes or deleting original resources', async () => {
  const original = round2FixtureOriginal, accountPath = '/accounts/' + original.account_id, current = session();
  const settings = {name: original.name, bindings: [{type: 'd1', name: 'DB', id: original.d1_databases[0].database_id}]};
  current.originalSettingsHash = phaseCloudHash(settings); current.workerCreationAttempted = true;
  let workerExists = true, databaseExists = true, privateRemoved = false;
  const deleted = [], reports = {};
  await executeRound2({original, recoverySession: current, store: {removePrivate: async () => {privateRemoved = true;}, publish: async (key, value) => {reports[key] = value;}}, api: async (path, method) => {
    if (path === accountPath + '/workers/scripts') return {result: [{id: original.name}, ...(workerExists ? [{id: plan.workerName}] : [])]};
    if (path === accountPath + '/d1/database?per_page=100') return {result: databaseExists ? [{name: plan.databaseName, uuid: current.databaseId}] : [], result_info: {total_pages: 1}};
    if (path === accountPath + '/workers/scripts/' + original.name + '/settings') return {result: settings};
    if (path === accountPath + '/workers/scripts/' + original.name + '/schedules') return {result: {schedules: []}};
    assert.equal(method, 'DELETE'); deleted.push(path);
    if (path === accountPath + '/workers/scripts/' + plan.workerName) workerExists = false;
    else {assert.equal(path, accountPath + '/d1/database/' + current.databaseId); databaseExists = false;}
    return {result: {}};
  }});
  assert.equal(deleted.length, 2); assert.equal(privateRemoved, true); assert.equal(reports.cleanup.complete, true);
});

test('all previously executed and archived diagnostic sources remain byte-identical', () => {
  for (const artifact of ['market-phase-controls-01-deployment-v0.3.6.json', 'phase-transport-diagnostics-local-v0.3.6.json']) {
    const report = JSON.parse(readFileSync(new URL('../' + artifact, import.meta.url)));
    for (const [name, digest] of Object.entries(report.sourceHashes)) assert.equal(phaseCloudHash(readFileSync(new URL('../' + name, import.meta.url))), digest, name);
  }
});

test('archived new-round preparation proves local integration only and preserves selected source hashes', () => {
  const report = JSON.parse(readFileSync(new URL('../phase-round2-preparation-local-v0.3.6.json', import.meta.url)));
  assert.equal(report.complete, true); assert.equal(report.controlPlaneAuthorizationObtained, false);
  assert.equal(report.cloudRequests, 0); assert.equal(report.cloudResourcesCreated, false); assert.equal(report.cpuMeasured, false);
  assert.equal(report.models.length, 9); assert.equal(report.native.probeAttempts, 40);
  assert.equal(report.native.reports.audit.originalCommitMatches, 18); assert.equal(report.native.nativeRuntimeDisposed, true);
  for (const [name, digest] of Object.entries(report.sourceHashes)) assert.equal(phaseCloudHash(readFileSync(new URL('../' + name, import.meta.url))), digest, name);
  assert.doesNotMatch(JSON.stringify(report), /private-fixture|Bearer |a{64}|@qq\.com|active_token|claim_token/);
});
