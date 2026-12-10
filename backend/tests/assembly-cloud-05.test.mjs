import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {assemblyCloudPlan as plan, assemblyCloudRequests, assemblyCloudAttempts} from '../diagnostics/assembly-cloud-plan-05.mjs';
import {rehearseAssemblyCloud} from '../diagnostics/assembly-cloud-rehearsal-05.mjs';
import {prepareAssemblyFixtures} from '../diagnostics/assembly-cloud-preparation.mjs';
import {createAssemblyCloudProbe} from '../diagnostics/assembly-cloud-entry-05.mjs';
import {captureAssemblyTransfer} from '../diagnostics/assembly-cloud-transport-05.mjs';
import {runAssemblyCloud} from '../scripts/cloud-assembly-query-05.mjs';
import {phaseCloudHash} from '../diagnostics/phase-probe-cloud-control.mjs';

test('assembly cloud plan has eighteen balanced controls, twelve unique jobs and twenty-six attempts', async () => {
  assert.equal(plan.totalAttemptLimit, 26); assert.equal(plan.clientAttemptLimit, 22);
  assert.equal(assemblyCloudAttempts().length, 22);
  const requests = assemblyCloudRequests();
  for (const mode of plan.modes) for (const padded of [false, true]) assert.equal(requests.filter(request => request.mode === mode && request.padded === padded).length, 3);
  const fixtures = await prepareAssemblyFixtures();
  assert.equal(fixtures.business.length, 12);
  assert.equal(new Set(fixtures.tables.diag_uploads.map(upload => upload.upload_key)).size, 12);
  assert.equal(Object.values(fixtures.tables).reduce((total, rows) => total + rows.length, 0), 332);
});

test('assembly model executes ready gates and fixed phases with twelve matched original commits', async () => {
  const report = await rehearseAssemblyCloud();
  assert.equal(report.failure, null); assert.equal(report.readinessAttempts, 4); assert.equal(report.probeAttempts, 22);
  assert.equal(report.reports.audit.originalCommitMatches, 12); assert.equal(report.reports.audit.consumedSlots, 18);
  assert.equal(report.reports.cleanup.complete, true); assert.equal(report.privateSessionRemoved, true);
});

test('wrong version and absent secret prevent seed and business without reusing readiness requests', async () => {
  for (const scenario of ['ready-version-mismatch', 'ready-missing-token']) {
    const report = await rehearseAssemblyCloud({scenario});
    assert.equal(report.readinessAttempts, 4); assert.equal(report.probeAttempts, 0);
    assert.equal(report.reports.seed, undefined); assert.equal(report.reports.cleanup.complete, true);
    assert.equal(report.reports.failure.detailedPhase, 'readiness');
  }
});

test('HTML and partial HTTP2 failure stop after two attempts while preserving possible effects and cleanup', async () => {
  for (const scenario of ['http-html', 'http2-stream']) {
    const report = await rehearseAssemblyCloud({scenario});
    assert.equal(report.readinessAttempts, 4); assert.equal(report.probeAttempts, 2);
    assert.equal(report.reports.failure.attempts, 6); assert.equal(report.reports.cleanup.complete, true);
    assert.equal(report.reports.checks.attempts[1].failureDiagnostic.httpStatus, scenario === 'http-html' ? 502 : 200);
  }
});

test('existing resources and deployment/cleanup/reporting faults never delete original resources', async () => {
  for (const scenario of ['existing-target', 'deploy-failure', 'lost-create-response', 'cleanup-failure', 'reporting-failure']) {
    const report = await rehearseAssemblyCloud({scenario});
    assert.equal(report.protectedOriginalPresent, true);
    if (scenario === 'existing-target') assert.equal(report.reports.cleanup, undefined);
    if (scenario === 'cleanup-failure') assert.equal(report.reports.cleanup.complete, false);
    if (scenario === 'reporting-failure') assert.equal(report.reports.failure.cleanupResult.resourcesRemoved, true);
  }
});

test('authorization rejection never accesses the D1 binding or logs credential values', async () => {
  const events = [], environment = {PHASE_PROBE_PREFIX: plan.prefix, AUTH_PROBE_RELEASE: plan.release};
  Object.defineProperty(environment, 'DB', {get() {throw Error('Unexpected unauthorized D1 access');}});
  const result = await createAssemblyCloudProbe({onEvent: event => events.push(event)}).fetch(new Request('https://fixture.invalid/phase-probe', {method: 'POST', headers: {'x-run-attempt': '5'}, body: '{}'}), environment);
  assert.equal(result.status, 401); assert.doesNotMatch(JSON.stringify(events), /Bearer |VALIDATION_TOKEN/);
});

test('wrong CLI confirmation and oversized header counter reject before credentials or curl execution', async () => {
  await assert.rejects(() => runAssemblyCloud('all', '--confirm-scope=market-phase-controls-03'));
  assert.throws(() => captureAssemblyTransfer('url = "https://gaintrace-phase-controls-05.fixture.workers.dev/phase-probe"\nheader = "X-Run-Attempt: 27"\n', {execute() {throw Error('Should not execute curl');}}));
});

test('all original cloud and joined-native source bytes remain frozen', () => {
  for (const file of ['market-phase-controls-03-checks-v0.3.6.json', 'market-assembly-join-local-v0.3.6.json']) {
    const report = JSON.parse(readFileSync(new URL('../' + file, import.meta.url)));
    for (const [name, hash] of Object.entries(report.sourceHashes)) assert.equal(phaseCloudHash(readFileSync(new URL('../' + name, import.meta.url))), hash);
  }
});
