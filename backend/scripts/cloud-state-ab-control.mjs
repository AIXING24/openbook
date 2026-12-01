import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {readFileSync, writeFileSync, existsSync, unlinkSync} from 'node:fs';
import {randomBytes} from 'node:crypto';
import {isIP} from 'node:net';
import {setTimeout as sleep} from 'node:timers/promises';
import {stateAbPlan, validateStateAbSession} from '../diagnostics/state-ab-plan.mjs';
import {stateAbVersion, stateAbHash, assertStateAbOriginal, assertFreshStateAbResources, assertOwnedStateAbSession, stateAbConfig, assertStateAbBindings, summarizeStateAbCpu} from '../diagnostics/state-ab-control.mjs';
import {runStateAbChecks, createStateAbTransport} from './run-state-ab-checks.mjs';

const execute = promisify(execFile);
const original = assertStateAbOriginal(JSON.parse(readFileSync('wrangler.local.json', 'utf8')));
const accountPath = '/accounts/' + original.account_id;
const reportFile = suffix => stateAbPlan.prefix + '-' + suffix + '-v0.3.6.json';
let token, ownsSession = false, phase = 'initialization';
const productionHashes = Object.fromEntries(['market-evidence.mjs', 'market-validation.mjs'].map(file => [file, stateAbHash(readFileSync(file, 'utf8'))]));
assert.deepEqual(productionHashes, {'market-evidence.mjs': '23026240118998159573f87ac8f1d6388149892506e22a9a650bdd3c5527f822', 'market-validation.mjs': '434a9edb023cbf9951a69655a3a4160ff2cb3b88a923af7873ee70974f7b57af'});
const save = (suffix, report) => writeFileSync(reportFile(suffix), JSON.stringify(report, null, 2) + '\n');
const privateSave = session => writeFileSync(stateAbPlan.sessionFile, JSON.stringify(session), {mode: 0o600});
async function api(path, method = 'GET', body) {
  const response = await fetch('https://api.cloudflare.com/client/v4' + path, {method, headers: {authorization: 'Bearer ' + token, 'content-type': 'application/json'}, ...(body ? {body: JSON.stringify(body)} : {}), redirect: 'error', signal: AbortSignal.timeout(30000)});
  const data = await response.json();
  if (!response.ok || data.success === false || data.errors?.length) throw Error('Official state comparison API failed');
  return data;
}
async function resources() {
  const workers = await api(accountPath + '/workers/scripts'), databases = await api(accountPath + '/d1/database?per_page=100');
  assert.ok(Array.isArray(workers.result) && Array.isArray(databases.result));
  assert.ok((databases.result_info?.total_pages ?? 1) <= 1 && databases.result.length < 100);
  return {workers: workers.result, databases: databases.result};
}
async function originalState() {
  const settings = await api(accountPath + '/workers/scripts/' + original.name + '/settings');
  const schedules = await api(accountPath + '/workers/scripts/' + original.name + '/schedules');
  assert.deepEqual(schedules.result?.schedules, []);
  return {settingsHash: stateAbHash(settings.result), schedules};
}
async function preflight() {
  phase = 'preflight';
  for (const suffix of ['preflight', 'deployment', 'checks', 'cpu-initial', 'cpu', 'audit', 'cleanup', 'failure']) assert.ok(!existsSync(reportFile(suffix)), 'State comparison namespace consumed');
  assert.ok(!existsSync(stateAbPlan.sessionFile) && !existsSync(stateAbPlan.configFile));
  const listed = await resources(), state = await originalState();
  assertFreshStateAbResources(original, listed, state.schedules);
  save('preflight', {version: stateAbVersion, checkedAt: new Date().toISOString(), targets: stateAbPlan.targets,
    freshIsolation: true, originalWorkerPresent: true, originalCronCount: 0, originalSettingsHash: state.settingsHash,
    productionHashes, paymentOrPlanChange: false, productionChanged: false});
  console.log(JSON.stringify({phase, freshIsolation: true, originalCronCount: 0}));
  return state;
}
async function deploy() {
  const state = await preflight(); phase = 'deploy';
  const startedAt = new Date().toISOString(), expiresAt = new Date(Date.now() + stateAbPlan.lifetimeMs).toISOString();
  const session = {prefix: stateAbPlan.prefix, account: original.account_id, startedAt, expiresAt,
    originalSettingsHash: state.settingsHash, validationToken: randomBytes(32).toString('hex'),
    targets: stateAbPlan.targets.map(target => ({...target, databaseId: null, databaseCreationAttempted: false, workerCreationAttempted: false}))};
  writeFileSync(stateAbPlan.sessionFile, JSON.stringify(session), {flag: 'wx', mode: 0o600}); ownsSession = true;
  const subdomain = await api(accountPath + '/workers/subdomain'); assert.match(subdomain.result?.subdomain ?? '', /^[a-z0-9-]+$/);
  const schema = readFileSync(stateAbPlan.schema, 'utf8');
  const deployment = {version: stateAbVersion, startedAt, expiresAt, targets: [], syntheticOnly: true,
    sourceSecrets: false, productionChanged: false, entryHash: stateAbHash(readFileSync(stateAbPlan.entry, 'utf8')), schemaHash: stateAbHash(schema), complete: false};
  deployment.sourceHashes = Object.fromEntries(['diagnostics/state-ab-entry.mjs', 'diagnostics/state-ab-plan.mjs', 'diagnostics/state-ab-control.mjs', 'diagnostics/upload-cloud.mjs', 'diagnostics/upload-runtime.mjs', 'diagnostics/upload-io-candidates.mjs', 'diagnostics/evidence-upload.mjs', 'diagnostics/evidence-shards.mjs', 'diagnostics/prepared-evidence.mjs', 'storage.mjs', 'validation.mjs', 'market-evidence.mjs', 'market-validation.mjs', 'scripts/cloud-state-ab-control.mjs', 'scripts/run-state-ab-checks.mjs'].map(file => [file, stateAbHash(readFileSync(file, 'utf8'))]));
  save('deployment', deployment);
  for (const target of session.targets) {
    target.databaseCreationAttempted = true; privateSave(session);
    const database = await api(accountPath + '/d1/database', 'POST', {name: target.dbName});
    assert.equal(database.result?.name, target.dbName); assert.match(database.result?.uuid ?? '', /^[a-f0-9-]{36}$/);
    target.databaseId = database.result.uuid; assertOwnedStateAbSession(original, session); privateSave(session);
    const setup = {queries: 0, rowsRead: 0, rowsWritten: 0};
    for (const sql of schema.split(';').map(value => value.trim()).filter(Boolean)) {
      assert.match(sql, /^CREATE (TABLE|(?:UNIQUE )?INDEX) diag_/);
      const result = await api(accountPath + '/d1/database/' + target.databaseId + '/query', 'POST', {sql});
      assert.equal(result.result?.length, 1);
      for (const statement of result.result) {
        assert.equal(statement.success, true);
        for (const field of ['rows_read', 'rows_written']) assert.ok(Number.isSafeInteger(statement.meta?.[field]) && statement.meta[field] >= 0);
        setup.queries++; setup.rowsRead += statement.meta.rows_read; setup.rowsWritten += statement.meta.rows_written;
      }
    }
    const config = stateAbConfig(original, session, target);
    writeFileSync(stateAbPlan.configFile, JSON.stringify(config), {flag: existsSync(stateAbPlan.configFile) ? 'w' : 'wx', mode: 0o600});
    target.workerCreationAttempted = true; privateSave(session);
    await execute('./node_modules/.bin/wrangler', ['deploy', '--config', stateAbPlan.configFile], {maxBuffer: 1000000, timeout: 120000});
    await new Promise((resolve, reject) => {
      const child = execFile('./node_modules/.bin/wrangler', ['secret', 'bulk', '--config', stateAbPlan.configFile], {maxBuffer: 100000, timeout: 120000}, error => error ? reject(Error('Comparison secret setup failed')) : resolve());
      child.stdin.on('error', () => reject(Error('Comparison secret stdin failed')));
      child.stdin.end(JSON.stringify({VALIDATION_TOKEN: session.validationToken}));
    });
    const settings = await api(accountPath + '/workers/scripts/' + target.name + '/settings');
    const schedules = await api(accountPath + '/workers/scripts/' + target.name + '/schedules');
    assertStateAbBindings(config, settings, schedules);
    target.url = 'https://' + target.name + '.' + subdomain.result.subdomain + '.workers.dev/'; privateSave(session);
    deployment.targets.push({mode: target.mode, name: target.name, dbName: target.dbName, databaseId: target.databaseId, deployedAt: new Date().toISOString(), setupD1Meta: setup, bindingsVerified: true, cronCount: 0});
    save('deployment', deployment); console.log(JSON.stringify({phase, mode: target.mode, syntheticOnly: true, cronCount: 0}));
  }
  validateStateAbSession(session); deployment.complete = true; save('deployment', deployment);
  return session;
}
async function addressFor(hostname) {
  const observations = [];
  for (let attempt = 0; attempt < 3; attempt++) {
    for (const [resolver, base] of [['cloudflare', 'https://cloudflare-dns.com/dns-query?name='], ['google', 'https://dns.google/resolve?name=']]) {
      try {
        const response = await fetch(base + encodeURIComponent(hostname) + '&type=A', {headers: {accept: 'application/dns-json'}, redirect: 'error', signal: AbortSignal.timeout(20000)});
        const data = await response.json();
        const address = data.Answer?.find(answer => answer.type === 1 && answer.name.replace(/\.$/, '') === hostname && isIP(answer.data) === 4)?.data;
        observations.push({resolver, attempt: attempt + 1, checkedAt: new Date().toISOString(), httpStatus: response.status, dnsStatus: data.Status, ipv4Present: Boolean(address)});
        save('dns-' + hostname.split('.')[0], {version: stateAbVersion, observations, verifiedTlsHostnamePreserved: true});
        if (response.ok && data.Status === 0 && address) return address;
      } catch {observations.push({resolver, attempt: attempt + 1, checkedAt: new Date().toISOString(), transportFailed: true}); save('dns-' + hostname.split('.')[0], {version: stateAbVersion, observations});}
    }
    if (attempt < 2) await sleep(30000);
  }
  throw Error('Comparison official DNS not ready');
}
async function checks(session) {
  phase = 'dns-preparation';
  for (const target of session.targets) target.address = await addressFor(new URL(target.url).hostname);
  privateSave(session); validateStateAbSession(session); phase = 'client-checks';
  assert.ok(!existsSync(reportFile('checks')));
  let lastCount = 0;
  const report = await runStateAbChecks({call: createStateAbTransport(session), shouldContinue: () => Date.now() < Date.parse(session.expiresAt), onUpdate: value => {
    save('checks', value);
    if (value.pairs.length >= lastCount + 100) {lastCount = value.pairs.length; console.log(JSON.stringify({phase, completedPairs: lastCount, requestLimit: stateAbPlan.clientRequestLimitTotal}));}
  }});
  console.log(JSON.stringify({phase, complete: report.complete, pairs: report.pairs.length, requests: report.attempts.length}));
}
async function metrics() {
  phase = 'official-cpu';
  if (!existsSync(reportFile('checks'))) return;
  const checks = JSON.parse(readFileSync(reportFile('checks'), 'utf8'));
  if (!checks.attempts.length) return;
  const start = new Date(Math.floor(Date.parse(checks.startedAt) / 60000) * 60000).toISOString();
  const end = new Date(Math.ceil(Date.parse(checks.completedAt ?? checks.attempts.at(-1).completedAt ?? checks.attempts.at(-1).startedAt) / 60000) * 60000).toISOString();
  const query = 'query($accountTag:string,$start:string,$end:string,$scriptName:string){viewer{accounts(filter:{accountTag:$accountTag}){workersInvocationsAdaptive(limit:1000,filter:{scriptName:$scriptName,datetime_geq:$start,datetime_leq:$end}){sum{requests errors subrequests cpuTimeUs} max{cpuTime} quantiles{cpuTimeP50 cpuTimeP99} dimensions{datetime scriptName status}}}}}';
  for (let attempt = 0; attempt < 4; attempt++) {
    const conditions = [];
    for (const target of stateAbPlan.targets) {
      const data = await api('/graphql', 'POST', {query, variables: {accountTag: original.account_id, start, end, scriptName: target.name}});
      const buckets = data.data?.viewer?.accounts?.[0]?.workersInvocationsAdaptive; assert.ok(Array.isArray(buckets));
      assert.ok(buckets.length < 1000, 'Potentially truncated official buckets');
      conditions.push({mode: target.mode, scriptName: target.name, expectedClientRequests: checks.attempts.filter(entry => entry.mode === target.mode).length, buckets});
    }
    const report = {...summarizeStateAbCpu(checks, conditions), queriedAt: new Date().toISOString(), attempt: attempt + 1, timeRange: {start, end}};
    if (attempt === 0) {assert.ok(!existsSync(reportFile('cpu-initial'))); save('cpu-initial', report);}
    save('cpu', report);
    console.log(JSON.stringify({phase, attempt: attempt + 1, conditions: report.conditions.map(condition => ({mode: condition.mode, ...condition.observation}))}));
    if (report.allCountsMatched || attempt === 3) return;
    await sleep(60000);
  }
}
async function audit() {
  phase = 'isolated-database-audit';
  const session = assertOwnedStateAbSession(original, JSON.parse(readFileSync(stateAbPlan.sessionFile, 'utf8'))), targets = [];
  for (const target of session.targets) {
    if (!target.databaseId) continue;
    const database = await api(accountPath + '/d1/database/' + target.databaseId); assert.equal(database.result?.name, target.dbName);
    const sql = "SELECT (SELECT count(*) FROM diag_jobs) jobs,(SELECT count(*) FROM diag_records) records,(SELECT count(*) FROM diag_inputs) assembled,(SELECT count(*) FROM diag_closes) closes,(SELECT count(*) FROM sqlite_master WHERE type='table' AND name LIKE 'gt_%') production_tables";
    const result = await api(accountPath + '/d1/database/' + target.databaseId + '/query', 'POST', {sql});
    const statement = result.result?.[0]; assert.equal(statement?.success, true); assert.equal(statement.results?.[0]?.production_tables, 0);
    targets.push({mode: target.mode, databaseId: target.databaseId, counts: statement.results[0], fileSizeBytes: database.result.file_size ?? null, controlApiD1Meta: {rowsRead: statement.meta?.rows_read, rowsWritten: statement.meta?.rows_written}});
  }
  save('audit', {version: stateAbVersion, checkedAt: new Date().toISOString(), targets, additionalControlQueriesExcludedFromWorkerCpu: true, productionTablesAbsent: true, productionChanged: false});
  console.log(JSON.stringify({phase, targets: targets.length, productionTablesAbsent: true}));
}
async function cleanup() {
  phase = 'cleanup';
  if (!existsSync(stateAbPlan.sessionFile)) return;
  const session = assertOwnedStateAbSession(original, JSON.parse(readFileSync(stateAbPlan.sessionFile, 'utf8')));
  const failures = [];
  for (const target of session.targets) {
    try {
      const listed = await resources();
      if (listed.workers.some(worker => worker.id === target.name)) {assert.equal(target.workerCreationAttempted, true); await api(accountPath + '/workers/scripts/' + target.name, 'DELETE');}
    } catch {failures.push(target.mode + ':worker');}
    try {
      const listed = await resources(), database = listed.databases.find(entry => entry.name === target.dbName);
      if (database) {
        assert.equal(target.databaseCreationAttempted, true);
        if (target.databaseId) assert.equal(database.uuid, target.databaseId);
        assert.ok(!original.d1_databases.some(binding => binding.database_id === database.uuid));
        await api(accountPath + '/d1/database/' + database.uuid, 'DELETE');
      }
    } catch {failures.push(target.mode + ':database');}
  }
  const after = await resources(), state = await originalState();
  const resourcesRemoved = stateAbPlan.targets.every(target => !after.workers.some(worker => worker.id === target.name) && !after.databases.some(database => database.name === target.dbName));
  const originalUnchanged = after.workers.some(worker => worker.id === original.name) && state.settingsHash === session.originalSettingsHash;
  const algorithmsUnchanged = Object.entries(productionHashes).every(([file, hash]) => stateAbHash(readFileSync(file, 'utf8')) === hash);
  const complete = resourcesRemoved && originalUnchanged && algorithmsUnchanged && failures.length === 0;
  if (complete) for (const file of [stateAbPlan.configFile, stateAbPlan.sessionFile]) if (existsSync(file)) unlinkSync(file);
  save('cleanup', {version: stateAbVersion, checkedAt: new Date().toISOString(), complete, resourcesRemoved, originalWorkerPresent: after.workers.some(worker => worker.id === original.name), originalSettingsUnchanged: originalUnchanged, originalCronCount: 0, algorithmsUnchanged, privateSessionRemoved: complete, isolatedSecretsRemovedWithWorkers: resourcesRemoved, failures, paymentOrPlanChange: false});
  console.log(JSON.stringify({phase, complete, resourcesRemoved, originalUnchanged})); assert.ok(complete, 'Comparison cleanup incomplete');
}
try {
  const command = process.argv[2]; assert.ok(['preflight', 'all', 'cleanup'].includes(command) && process.argv.length === 3);
  phase = 'official-cli-auth';
  const credentials = await execute('./node_modules/.bin/wrangler', ['auth', 'token', '--json', '--config', 'wrangler.local.json'], {maxBuffer: 100000, timeout: 15000});
  token = JSON.parse(credentials.stdout).token; assert.ok(typeof token === 'string' && token);
  if (command === 'preflight') await preflight();
  if (command === 'cleanup') await cleanup();
  if (command === 'all') {
    try {
      const session = await deploy();
      let failed = false;
      try {await checks(session);} catch {failed = true; save('failure', {version: stateAbVersion, checkedAt: new Date().toISOString(), phase, clientIncomplete: true, rawDataWithheld: true});}
      await audit(); await metrics();
      if (failed) throw Error('Comparison client incomplete');
    } catch {
      if (ownsSession && !existsSync(reportFile('failure'))) save('failure', {version: stateAbVersion, checkedAt: new Date().toISOString(), phase, rawDataWithheld: true});
      throw Error('Bounded state comparison unfinished');
    } finally {if (ownsSession) await cleanup();}
  }
} catch {
  console.error('Isolated state comparison incomplete at ' + phase + '; credentials, raw responses and CLI output withheld. Consult sanitized reports; do not rerun a consumed namespace.');
  process.exitCode = 1;
}
