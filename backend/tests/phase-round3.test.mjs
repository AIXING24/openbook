import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {phaseRound3Plan as plan} from '../diagnostics/phase-round3-plan.mjs';
import {createRound3Probe} from '../diagnostics/phase-round3-entry.mjs';
import {createStageEngine} from '../diagnostics/stage-cloud-engine.mjs';
import {rehearseRound3} from '../diagnostics/phase-round3-rehearsal.mjs';
import {phaseCloudHash} from '../diagnostics/phase-probe-cloud-control.mjs';
import {runRound3Cloud} from '../scripts/cloud-phase-round3.mjs';

test('third round binds a new namespace and separates four readiness and forty phase attempts', () => {
  assert.equal(plan.prefix, 'market-phase-controls-03'); assert.equal(plan.totalAttemptLimit, 44); assert.equal(plan.clientAttemptLimit, 40);
  assert.equal(plan.readinessRequests, 4); assert.equal(plan.lifetimeMs, 1800000); assert.ok(createStageEngine(plan).execute);
});
test('full real handler model passes readiness before seed and preserves eighteen phase commits', async () => {
  const report = await rehearseRound3(); assert.equal(report.failure, null); assert.equal(report.readinessAttempts, 4); assert.equal(report.probeAttempts, 40);
  assert.equal(report.reports.readiness.ready, true); assert.equal(report.reports.audit.originalCommitMatches, 18); assert.equal(report.reports.audit.consumedSlots, 36);
  assert.equal(report.reports.cleanup.complete, true); assert.equal(report.privateSessionRemoved, true);
  assert.ok(report.reports.checks.attempts.filter(item => item.kind === 'probe').every(item => item.versionProof.matched));
});
test('wrong deployment version and missing secret never seed the D1 or start business', async () => {
  for (const scenario of ['ready-version-mismatch', 'ready-missing-token']) {
    const report = await rehearseRound3({scenario}); assert.equal(report.readinessAttempts, 4); assert.equal(report.probeAttempts, 0);
    assert.equal(report.reports.seed, undefined); assert.equal(report.reports.failure.detailedPhase, 'readiness'); assert.equal(report.reports.cleanup.complete, true);
  }
});
test('HTML502 or HTTP200 plus curl92 stop after the second business attempt with possible effects recorded', async () => {
  for (const scenario of ['http-html', 'http2-stream']) {
    const report = await rehearseRound3({scenario}); assert.equal(report.readinessAttempts, 4); assert.equal(report.probeAttempts, 2);
    assert.equal(report.reports.failure.attempts, 6); assert.equal(report.reports.failure.detailedPhase, 'execute'); assert.equal(report.reports.cleanup.complete, true);
    assert.equal(report.reports.checks.attempts[1].failureDiagnostic.httpStatus, scenario === 'http-html' ? 502 : 200);
  }
});
test('pre-existing resources, partial deployment and cleanup/report failures preserve original resources', async () => {
  for (const scenario of ['existing-target', 'deploy-failure', 'cleanup-failure', 'reporting-failure']) {
    const report = await rehearseRound3({scenario}); assert.equal(report.protectedOriginalPresent, true);
    if (scenario === 'existing-target') assert.equal(report.reports.cleanup, undefined);
    if (scenario === 'cleanup-failure') assert.equal(report.reports.cleanup.complete, false);
    if (scenario === 'reporting-failure') assert.equal(report.reports.failure.cleanupResult.resourcesRemoved, true);
  }
});
test('unauthorized stage requests never read the D1 binding or emit credential values', async () => {
  const events = [], fields = {PHASE_PROBE_PREFIX: plan.prefix, AUTH_PROBE_RELEASE: plan.release};
  Object.defineProperty(fields, 'DB', {get() {throw Error('No D1 read before authorization');}});
  const worker = createRound3Probe({onEvent: event => events.push(event)});
  const result = await worker.fetch(new Request('https://fixture.invalid/phase-probe', {method: 'POST', headers: {'x-run-attempt': '5'}, body: '{}'}), fields);
  assert.equal(result.status, 401); assert.equal(events[0].clientAttempt, 5); assert.doesNotMatch(JSON.stringify(events), /Bearer |VALIDATION_TOKEN/);
});
test('CLI confirmation rejects before reading existing Cloudflare credentials', async () => {
  await assert.rejects(() => runRound3Cloud('all', '--confirm-scope=market-phase-controls-02'));
  await assert.rejects(() => runRound3Cloud('all', undefined));
});
test('all previously executed second-round and auth-only sources remain byte-identical', () => {
  for (const name of ['market-phase-controls-02-checks-v0.3.6.json', 'market-auth-readiness-01-checks-v0.3.6.json']) {
    const report = JSON.parse(readFileSync(new URL('../' + name, import.meta.url)));
    for (const [path, digest] of Object.entries(report.sourceHashes)) assert.equal(phaseCloudHash(readFileSync(new URL('../' + path, import.meta.url))), digest);
  }
});
