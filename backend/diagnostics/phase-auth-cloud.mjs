import assert from 'node:assert/strict';
import {randomBytes, createHash} from 'node:crypto';
import {phaseAuthPlan as plan, authReadinessConfig} from './phase-auth-plan.mjs';
import {runAuthReadinessClient} from './phase-auth-client.mjs';
import {assertPairAbOriginal} from './pair-ab-control.mjs';

const hash = value => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');
export function assertAuthCloudSession(original, session) {
  assertPairAbOriginal(original);
  assert.equal(session.account, original.account_id); assert.equal(session.prefix, plan.prefix); assert.equal(session.workerName, plan.workerName);
  assert.match(session.validationToken, /^[a-f0-9]{64}$/); assert.match(session.originalSettingsHash, /^[a-f0-9]{64}$/);
  assert.ok(Number.isSafeInteger(session.attempts) && session.attempts >= 0 && session.attempts <= 8);
  assert.equal(Date.parse(session.expiresAt) - Date.parse(session.startedAt), plan.lifetimeMs);
  assert.equal(typeof session.workerCreationAttempted, 'boolean');
}

export async function runAuthCloud({original, api, operator, store, invoke, pause, clock = Date.now, tokenFactory = () => randomBytes(32).toString('hex'), recoverySession}) {
  assertPairAbOriginal(original);
  const accountPath = '/accounts/' + original.account_id;
  let session = recoverySession, owned = Boolean(session), phase = 'preflight', failure, cleanupResult, reportingFailure, transferFailure;
  const publish = async (name, report) => {
    try {await store.publish(name, {version: plan.version, ...report});}
    catch {reportingFailure ??= name; throw Error('Auth report publication failed');}
  };
  const workers = async () => {const response = await api(accountPath + '/workers/scripts'); assert.ok(Array.isArray(response.result)); return response.result;};
  async function originalState() {
    const settings = await api(accountPath + '/workers/scripts/' + original.name + '/settings');
    const schedules = await api(accountPath + '/workers/scripts/' + original.name + '/schedules');
    assert.deepEqual(schedules.result?.schedules, []); return hash(settings.result);
  }
  async function cleanup() {
    if (!owned) return;
    assertAuthCloudSession(original, session); const failures = [];
    try {
      if ((await workers()).some(worker => worker.id === plan.workerName)) {
        assert.equal(session.workerCreationAttempted, true);
        const settings = await api(accountPath + '/workers/scripts/' + plan.workerName + '/settings');
        for (const [name, value] of [['PHASE_PROBE_PREFIX', plan.prefix], ['AUTH_PROBE_RELEASE', plan.release]]) assert.ok(settings.result?.bindings?.some(binding => binding.name === name && binding.text === value));
        await api(accountPath + '/workers/scripts/' + plan.workerName, 'DELETE');
      }
    } catch {failures.push('worker-removal');}
    let resourcesRemoved = false, originalUnchanged = false, privateRemoved = false;
    try {const list = await workers(); resourcesRemoved = !list.some(worker => worker.id === plan.workerName); originalUnchanged = list.some(worker => worker.id === original.name) && await originalState() === session.originalSettingsHash;} catch {failures.push('verification');}
    if (resourcesRemoved && originalUnchanged && !failures.length) {
      try {await store.removePrivate(session); privateRemoved = true;} catch {failures.push('private-removal');}
    }
    cleanupResult = {resourcesRemoved, originalUnchanged, privateRemoved, failures, complete: resourcesRemoved && originalUnchanged && privateRemoved && !failures.length};
    await publish('cleanup', cleanupResult); assert.equal(cleanupResult.complete, true);
  }
  try {
    if (session) {phase = 'cleanup'; assertAuthCloudSession(original, session); await cleanup(); return;}
    const list = await workers();
    assert.ok(list.some(worker => worker.id === original.name)); assert.ok(!list.some(worker => worker.id === plan.workerName));
    assert.ok(!(await store.files()).some(name => name.startsWith(plan.prefix + '-') || ['.auth-readiness-session.local.json', '.auth-readiness-config.local.json'].includes(name)));
    const originalSettingsHash = await originalState(), start = clock();
    session = {account: original.account_id, prefix: plan.prefix, workerName: plan.workerName, validationToken: tokenFactory(), originalSettingsHash,
      attempts: 0, startedAt: new Date(start).toISOString(), expiresAt: new Date(start + plan.lifetimeMs).toISOString(), workerCreationAttempted: false};
    assertAuthCloudSession(original, session); await store.createPrivate(session); owned = true;
    await publish('preflight', {freshIsolation: true, originalSettingsHash, databasesCreated: 0, cronCount: 0});
    phase = 'deploy'; session.workerCreationAttempted = true; await store.savePrivate(session);
    const config = authReadinessConfig(original.account_id, session.startedAt);
    await operator.deploy(config); await operator.secret(session.validationToken);
    phase = 'verify-deployment';
    const settings = await api(accountPath + '/workers/scripts/' + plan.workerName + '/settings');
    const bindings = settings.result?.bindings;
    assert.equal(bindings?.length, Object.keys(config.vars).length + 2);
    for (const [name, text] of Object.entries(config.vars)) assert.ok(bindings.some(binding => binding.name === name && binding.type === 'plain_text' && binding.text === text));
    assert.ok(bindings.some(binding => binding.name === 'VALIDATION_TOKEN' && binding.type === 'secret_text'));
    assert.ok(bindings.some(binding => binding.name === 'AUTH_VERSION' && binding.type === 'version_metadata'));
    const schedules = await api(accountPath + '/workers/scripts/' + plan.workerName + '/schedules'); assert.deepEqual(schedules.result?.schedules, []);
    const deployments = await api(accountPath + '/workers/scripts/' + plan.workerName + '/deployments');
    const versions = deployments.result?.deployments?.[0]?.versions;
    assert.equal(versions?.length, 1); assert.equal(versions[0].percentage, 100);
    assert.match(versions[0].version_id, /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/);
    session.expectedVersionHash = hash(versions[0].version_id);
    const domain = await api(accountPath + '/workers/subdomain'); assert.match(domain.result?.subdomain, /^[a-z0-9-]+$/);
    session.url = 'https://' + plan.workerName + '.' + domain.result.subdomain + '.workers.dev'; await store.savePrivate(session);
    await publish('deployment', {workerName: plan.workerName, bindingsVerified: true, expectedVersionHash: session.expectedVersionHash, databasesCreated: 0, cronCount: 0});
    phase = 'readiness'; assert.ok(clock() < Date.parse(session.expiresAt) - 120000);
    const result = await runAuthReadinessClient(session, {clock, pause, invoke: async descriptor => {
      try {return await invoke(session, descriptor);}
      catch (error) {
        transferFailure = {};
        if (Number.isInteger(error?.diagnostic?.httpStatus) && error.diagnostic.httpStatus >= 100 && error.diagnostic.httpStatus <= 599) transferFailure.httpStatus = error.diagnostic.httpStatus;
        if (Number.isInteger(error?.diagnostic?.curlExitCode) && error.diagnostic.curlExitCode >= 0 && error.diagnostic.curlExitCode <= 255) transferFailure.curlExitCode = error.diagnostic.curlExitCode;
        throw error;
      }
    }, save: async (report, current) => {await store.savePrivate(current); await publish('checks', report);}});
    await publish('result', {complete: result.complete, ready: result.ready, authReady: result.authReady, expectedVersionChecked: result.expectedVersionChecked, requests: result.attempts.length,
      globalDeploymentReadyProven: false, cloudRootCauseEstablished: false, freeBudgetApproved: false});
    assert.equal(result.ready, true, 'Expected deployment is not request-ready');
  } catch (error) {
    failure = {phase: reportingFailure ? 'reporting' : phase, reportingPhase: reportingFailure ?? null, attempts: session?.attempts ?? 0, rawDataWithheld: true, ...transferFailure};
  } finally {
    if (!recoverySession) {
      try {await cleanup();} catch {failure ??= {phase: reportingFailure ? 'reporting' : 'cleanup', reportingPhase: reportingFailure ?? null, attempts: session?.attempts ?? 0, rawDataWithheld: true};}
    }
  }
  if (failure) {await publish('failure', {...failure, cleanupResult}); throw Error('Auth readiness cloud run incomplete; raw data withheld');}
}
