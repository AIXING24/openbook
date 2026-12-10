import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {phaseCloudHash} from './phase-probe-cloud-control.mjs';
import {assertPairAbOriginal} from './pair-ab-control.mjs';
import {prepareAssemblyFixtures, seedAssemblyFixtures, checkAssemblyCommit} from './assembly-cloud-preparation.mjs';
import {cloudSetupAdapter} from '../scripts/cloud-phase-probe-control.mjs';
import {runDiagnosedPhaseLifecycle} from './phase-client-diagnostics.mjs';
import {runAssemblyClient} from './assembly-cloud-client.mjs';
import {assessCpuObservation} from '../market-cpu-repeat.mjs';

import {runStageReadiness} from './stage-readiness-client.mjs';

export function createAssemblyCloudEngine(plan) {
  assert.equal(plan.prefix, 'market-phase-controls-05');
  assert.equal(plan.clientAttemptLimit, 22); assert.equal(plan.totalAttemptLimit, 22 + plan.readinessRequests);
  assert.ok(plan.totalAttemptLimit <= 48); assert.equal(plan.mode, 'isolated-phase-probes-only');
function assertStageSession(original, session) {
  assertPairAbOriginal(original);
  for (const [key, value] of Object.entries({prefix: plan.prefix, workerName: plan.workerName, databaseName: plan.databaseName, account: original.account_id})) assert.equal(session[key], value);
  assert.equal(session.freshIsolation, true); assert.match(session.originalSettingsHash, /^[a-f0-9]{64}$/);
  assert.match(session.validationToken, /^[a-f0-9]{64}$/);
  assert.ok(Number.isInteger(session.attempts) && session.attempts >= 0 && session.attempts <= plan.clientAttemptLimit);
  assert.ok(Number.isInteger(session.readyAttempts) && session.readyAttempts >= 0 && session.readyAttempts <= plan.readinessRequests);
  assert.ok(session.attempts + session.readyAttempts <= plan.totalAttemptLimit);
  const start = Date.parse(session.startedAt), expiry = Date.parse(session.expiresAt);
  assert.ok(Number.isFinite(start) && Number.isFinite(expiry) && expiry > start && expiry - start <= plan.lifetimeMs);
  for (const name of ['databaseCreationAttempted', 'workerCreationAttempted']) assert.equal(typeof session[name], 'boolean');
  if (session.databaseId !== null) {
    assert.match(session.databaseId, /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/);
    assert.ok(!original.d1_databases.some(binding => binding.database_id === session.databaseId));
    assert.equal(session.databaseCreationAttempted, true);
  }
  if (session.workerCreationAttempted) assert.ok(session.databaseId);
}

function stageConfig(original, session) {
  assertStageSession(original, session); assert.ok(session.databaseId);
  return {name: plan.workerName, main: plan.entry, account_id: original.account_id, compatibility_date: '2026-08-06', workers_dev: true, preview_urls: false,
    vars: {VALIDATION_MODE: 'isolated-phase-probes-only', PHASE_PROBE_PREFIX: plan.prefix, AUTH_PROBE_RELEASE: plan.release, VALIDATION_STARTED_AT: session.startedAt, VALIDATION_EXPIRES_AT: session.expiresAt},
    d1_databases: [{binding: 'DB', database_name: plan.databaseName, database_id: session.databaseId}], version_metadata: {binding: 'AUTH_VERSION'}, observability: {enabled: true, head_sampling_rate: 1}, triggers: {crons: []}};
}

async function executeStage({original, api, operator, store, transfer, readinessTransfer, observeTelemetry = async () => {}, resolveAddress, clock = Date.now, pause = async () => {}, tokenFactory = () => randomBytes(32).toString('hex'), environment = 'local-rehearsal', recoverySession}) {
  assertPairAbOriginal(original); assert.ok(['local-rehearsal', 'cloud-authorized'].includes(environment));
  const accountPath = '/accounts/' + original.account_id;
  let session = recoverySession, owned = Boolean(recoverySession), phase = 'preflight', checks, readinessReport, cleanupReport, cleanupPublished = false, firstDetailedFailure;
  const totals = {setup: {queries: 0, rowsRead: 0, rowsWritten: 0}, audit: {queries: 0, rowsRead: 0, rowsWritten: 0}};
  const publish = (suffix, report) => store.publish(suffix, {version: plan.version, environment, ...report});
  async function persist() {assertStageSession(original, session); await store.privateSave(session);}
  async function call(path, method = 'GET', body) {
    assert.ok(path.startsWith(accountPath + '/') || path === '/graphql');
    if (owned && phase !== 'cleanup') assert.ok(clock() < Date.parse(session.expiresAt) - 30000, 'Stage lifetime nearly exhausted');
    return api(path, method, body);
  }
  async function resources() {
    const workers = await call(accountPath + '/workers/scripts'), databases = await call(accountPath + '/d1/database?per_page=100');
    assert.ok(Array.isArray(workers.result) && Array.isArray(databases.result));
    assert.ok((databases.result_info?.total_pages ?? 1) <= 1 && databases.result.length < 100); return {workers: workers.result, databases: databases.result};
  }
  async function originalState() {
    const settings = await call(accountPath + '/workers/scripts/' + original.name + '/settings'), schedules = await call(accountPath + '/workers/scripts/' + original.name + '/schedules');
    assert.deepEqual(schedules.result?.schedules, []); return phaseCloudHash(settings.result);
  }
  async function query(sql, params = []) {
    assertStageSession(original, session); assert.ok(session.databaseId && params.length <= 100);
    const result = await call(accountPath + '/d1/database/' + session.databaseId + '/query', 'POST', {sql, params});
    assert.ok(Array.isArray(result.result));
    for (const statement of result.result) {
      assert.equal(statement.success, true);
      for (const field of ['rows_read', 'rows_written']) assert.ok(Number.isSafeInteger(statement.meta?.[field]) && statement.meta[field] >= 0);
      const group = phase === 'audit' ? totals.audit : totals.setup; group.queries++; group.rowsRead += statement.meta.rows_read; group.rowsWritten += statement.meta.rows_written;
    }
    return result.result;
  }
  async function deploy() {
    const listed = await resources(), files = await store.files();
    assert.ok(!files.some(name => name.startsWith(plan.prefix + '-') || [plan.sessionFile, plan.configFile].includes(name)), 'Stage already consumed');
    assert.ok(listed.workers.some(worker => worker.id === original.name));
    assert.ok(!listed.workers.some(worker => worker.id === plan.workerName) && !listed.databases.some(database => database.name === plan.databaseName));
    const originalSettingsHash = await originalState();
    await publish('preflight', {freshIsolation: true, originalSettingsHash, originalCronCount: 0, cloudResourcesCreated: false});
    const startedMillis = clock();
    session = {prefix: plan.prefix, workerName: plan.workerName, databaseName: plan.databaseName, account: original.account_id, freshIsolation: true, originalSettingsHash,
      attempts: 0, readyAttempts: 0, startedAt: new Date(startedMillis).toISOString(), expiresAt: new Date(startedMillis + plan.lifetimeMs).toISOString(), validationToken: tokenFactory(),
      databaseCreationAttempted: false, workerCreationAttempted: false, databaseId: null};
    assertStageSession(original, session); await store.createPrivate(session); owned = true;
    phase = 'create-database'; session.databaseCreationAttempted = true; await persist();
    const created = await call(accountPath + '/d1/database', 'POST', {name: plan.databaseName});
    assert.equal(created.result.name, plan.databaseName); session.databaseId = created.result.uuid; await persist();
    phase = 'deploy-worker'; const config = stageConfig(original, session);
    session.workerCreationAttempted = true; await persist(); await operator.deploy(config); await operator.secret(config, session.validationToken);
    const settings = await call(accountPath + '/workers/scripts/' + plan.workerName + '/settings'), schedules = await call(accountPath + '/workers/scripts/' + plan.workerName + '/schedules');
    const bindings = settings.result?.bindings; assert.equal(bindings?.length, Object.keys(config.vars).length + 3);
    for (const [name, text] of Object.entries(config.vars)) assert.ok(bindings.some(binding => binding.name === name && binding.type === 'plain_text' && binding.text === text));
    assert.ok(bindings.some(binding => binding.name === 'DB' && binding.type === 'd1' && binding.id === session.databaseId));
    assert.ok(bindings.some(binding => binding.name === 'VALIDATION_TOKEN' && binding.type === 'secret_text'));
    assert.ok(bindings.some(binding => binding.name === 'AUTH_VERSION' && binding.type === 'version_metadata'));
    assert.deepEqual(schedules.result?.schedules, []);
    const deployments = await call(accountPath + '/workers/scripts/' + plan.workerName + '/deployments');
    const versions = deployments.result?.deployments?.[0]?.versions;
    assert.equal(versions?.length, 1); assert.equal(versions[0].percentage, 100);
    assert.match(versions[0].version_id, /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/);
    session.expectedVersionHash = phaseCloudHash(versions[0].version_id);
    const subdomain = await call(accountPath + '/workers/subdomain'); assert.match(subdomain.result.subdomain, /^[a-z0-9-]+$/);
    session.url = 'https://' + plan.workerName + '.' + subdomain.result.subdomain + '.workers.dev/'; await persist();
    await publish('deployment', {workerName: plan.workerName, databaseName: plan.databaseName, databaseId: session.databaseId, cronCount: 0, complete: true, bindingsVerified: true, syntheticOnly: true});
    phase = 'readiness'; if (!session.address) session.address = await resolveAddress(new URL(session.url).hostname); await persist();
    readinessReport = await runStageReadiness(plan, session, {clock, pause, invoke: descriptor => readinessTransfer(session, descriptor), save: async report => {
      readinessReport = report; await persist(); await publish('readiness', report);
    }});
    phase = 'seed'; const fixtures = await prepareAssemblyFixtures();
    session.fixtureManifest = fixtures.business.map(fixture => ({id: fixture.id, selected: fixture.selected, expected: fixture.expected})); await persist();
    const seededRows = await seedAssemblyFixtures(cloudSetupAdapter(query), fixtures);
    await publish('seed', {seededRows, controlApiD1Meta: totals.setup, seedJsonBytes: Buffer.byteLength(JSON.stringify(fixtures.tables)), seedSha256: phaseCloudHash(fixtures.tables), syntheticOnly: true});
    return session;
  }
  async function audit() {
    phase = 'audit'; const database = cloudSetupAdapter(query);
    const passed = new Set(checks.attempts.filter(attempt => attempt.passed && attempt.kind === 'probe').map(attempt => attempt.sequence));
    const verified = session.fixtureManifest.filter(fixture => passed.has(fixture.selected.sequence));
    for (const fixture of verified) await checkAssemblyCommit(database, fixture);
    const slots = await database.prepare('SELECT count(*) total FROM diag_phase_slots WHERE used=1').first(), lease = await database.prepare('SELECT active_token FROM diag_phase_budget WHERE id=1').first(), tables = await database.prepare("SELECT count(*) total FROM sqlite_master WHERE type='table' AND name GLOB 'gt_*'").first();
    if (checks.complete) {assert.equal(slots.total, plan.validRequests); assert.equal(lease.active_token, null); assert.equal(verified.length, plan.seededBusinessJobs);}
    assert.equal(tables.total, 0);
    await publish('audit', {consumedSlots: slots.total, leaseReleased: lease.active_token === null, originalCommitMatches: verified.length, controlApiD1Meta: totals.audit, productionTables: 0, complete: checks.complete});
  }
  async function observe() {
    phase = 'observe'; if (!checks.attempts.length) return;
    const start = new Date(Math.floor(Date.parse(readinessReport?.attempts?.[0]?.startedAt ?? checks.startedAt) / 60000) * 60000).toISOString(), end = new Date(Math.ceil(Date.parse(checks.completedAt) / 60000) * 60000).toISOString();
    const graph = 'query($accountTag:string,$start:string,$end:string,$scriptName:string){viewer{accounts(filter:{accountTag:$accountTag}){workersInvocationsAdaptive(limit:1000,filter:{scriptName:$scriptName,datetime_geq:$start,datetime_leq:$end}){sum{requests errors subrequests cpuTimeUs} max{cpuTime} quantiles{cpuTimeP50 cpuTimeP99} dimensions{datetime scriptName status}}}}}';
    for (let sample = 1; sample <= 3; sample++) {
      const result = await call('/graphql', 'POST', {query: graph, variables: {accountTag: original.account_id, start, end, scriptName: plan.workerName}});
      const buckets = result.data?.viewer?.accounts?.[0]?.workersInvocationsAdaptive;
      assert.ok(Array.isArray(buckets) && buckets.length < 1000 && buckets.every(bucket => bucket.dimensions?.scriptName === plan.workerName));
      const condition = {scriptName: plan.workerName, expectedClientRequests: checks.attempts.length + session.readyAttempts, buckets}, observation = assessCpuObservation(condition);
      await publish('cpu-sample-' + sample, {condition, observation, timeRange: {start, end}, individualInvocationCpuProven: false, freeBudgetApproved: false, rootCauseEstablished: false});
      if (observation.countsMatched || sample === 3) break; await pause(60000);
    }
    await observeTelemetry({session, readinessReport, checks, call, pause, publish});
  }
  async function execute() {
    phase = 'resolve'; session.address = await resolveAddress(new URL(session.url).hostname); await persist(); phase = 'execute';
    try {
      const result = await runAssemblyClient(session, {clock, wait: () => pause(1200), invoke: descriptor => transfer(session, descriptor), save: async report => {
        checks = {...report, version: plan.version, prefix: plan.prefix};
        if (session.lastVersionProof) {
          const latest = checks.attempts.at(-1); if (latest && session.lastVersionProof.attempt === latest.attempt) latest.versionProof = session.lastVersionProof.proof;
        } await persist(); await publish('checks', checks);
      }});
      return {...result, version: plan.version, prefix: plan.prefix};
    } catch (error) {
      firstDetailedFailure ??= phase;
      if (checks) {
        try {await audit();} catch {await publish('partial-audit-failure', {incomplete: true, rawDataWithheld: true});}
        try {await observe();} catch {await publish('partial-observation-failure', {incomplete: true, rawDataWithheld: true});}
      }
      throw error;
    }
  }
  async function cleanup() {
    if (!owned) return;
    phase = 'cleanup'; assertStageSession(original, session); const failures = [];
    try {const listed = await resources(); if (session.workerCreationAttempted && listed.workers.some(worker => worker.id === plan.workerName)) {
      const settings = await call(accountPath + '/workers/scripts/' + plan.workerName + '/settings');
      for (const [name, text] of [['PHASE_PROBE_PREFIX', plan.prefix], ['AUTH_PROBE_RELEASE', plan.release]]) assert.ok(settings.result?.bindings?.some(binding => binding.name === name && binding.text === text));
      await call(accountPath + '/workers/scripts/' + plan.workerName, 'DELETE');
    }} catch {failures.push('worker-deletion');}
    try {
      const listed = await resources(), targets = listed.databases.filter(database => database.name === plan.databaseName); assert.ok(targets.length <= 1);
      if (session.databaseCreationAttempted && targets.length) {
        const id = targets[0].uuid; assert.ok(!original.d1_databases.some(binding => binding.database_id === id)); if (session.databaseId) assert.equal(id, session.databaseId);
        await call(accountPath + '/d1/database/' + id, 'DELETE');
      }
    } catch {failures.push('database-deletion');}
    let resourcesRemoved = false, originalSettingsUnchanged = false;
    try {const listed = await resources(); resourcesRemoved = !listed.workers.some(worker => worker.id === plan.workerName) && !listed.databases.some(database => database.name === plan.databaseName); originalSettingsUnchanged = await originalState() === session.originalSettingsHash && listed.workers.some(worker => worker.id === original.name);} catch {failures.push('verification');}
    let privateSessionRemoved = false;
    if (resourcesRemoved && originalSettingsUnchanged && failures.length === 0) {
      try {await store.removePrivate(); privateSessionRemoved = true;} catch {failures.push('private-removal');}
    }
    const complete = resourcesRemoved && originalSettingsUnchanged && privateSessionRemoved && failures.length === 0;
    cleanupReport = {workerName: plan.workerName, databaseName: plan.databaseName, databaseId: session.databaseId, complete, resourcesRemoved, originalSettingsUnchanged, originalCronCount: 0, privateSessionRemoved, failures};
    assert.ok(complete, 'Stage cleanup incomplete');
  }
  if (recoverySession) {
    assertStageSession(original, session);
    try {await cleanup();} finally {if (cleanupReport) await publish('cleanup', cleanupReport);}
    return;
  }
  try {
    const guard = callback => async (...args) => {try {return await callback(...args);} catch (error) {firstDetailedFailure ??= phase; throw error;}};
    return await runDiagnosedPhaseLifecycle({deploy: guard(deploy), execute: guard(execute), audit: guard(audit), observe: guard(observe), cleanup}, {save: async report => {
      if (cleanupReport && !cleanupPublished) {await publish('cleanup', cleanupReport); cleanupPublished = true;}
      await publish('lifecycle', report);
    }});
  } catch (error) {
    try {
      await publish('failure', {attempts: (session?.attempts ?? 0) + (session?.readyAttempts ?? 0), detailedPhase: firstDetailedFailure ?? phase, rootPhase: error.report?.firstFailurePhase ?? (error.report?.reportingFailurePhase ? 'reporting' : phase),
        lifecycle: error.report ?? null, cleanupResult: cleanupReport ?? null, controlApiD1Meta: totals, rawDataWithheld: true, cloudFlowComplete: false});
    } catch {error.failureReportWriteFailed = true;}
    throw error;
  }
}
  return {assertSession: assertStageSession, config: stageConfig, execute: executeStage};
}
