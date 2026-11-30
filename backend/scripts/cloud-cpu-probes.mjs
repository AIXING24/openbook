import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {existsSync, readFileSync, writeFileSync, renameSync, unlinkSync} from 'node:fs';
import {randomBytes, createHash} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import {probeModes, probeWorker, probePrefix as initialPrefix, smallProbeText, largeProbeText} from '../diagnostics/upload-cpu-probes.mjs';
import {assessCpuObservation} from '../market-cpu-repeat.mjs';

const execute = promisify(execFile), dbName = 'gaintrace-cpu-probes-db', sessionFile = '.cpu-probes-session.local.json', configFile = 'wrangler.cpu-probes.local.json';
const original = JSON.parse(readFileSync('wrangler.local.json', 'utf8')), accountPath = '/accounts/' + original.account_id;
const version = 'backend v0.3.6 isolated CPU probes';
const retryPrefixes = {'--retry-02': 'market-upload-cpu-probes-02', '--retry-03': 'market-upload-cpu-probes-03'};
const probePrefix = retryPrefixes[process.argv[3]] ?? initialPrefix;
let token, session, phase = 'arguments';
function save(suffix, report) {
  const path = probePrefix + '-' + suffix + '-v0.3.6.json', temporary = path + '.local.json';
  writeFileSync(temporary, JSON.stringify(report, null, 2) + '\n', {mode: 0o600}); renameSync(temporary, path);
}
function privateSave() {writeFileSync(sessionFile, JSON.stringify(session), {mode: 0o600});}
async function api(path, method = 'GET', body) {
  const response = await fetch('https://api.cloudflare.com/client/v4' + path, {method, headers: {authorization: 'Bearer ' + token, 'content-type': 'application/json'}, ...(body ? {body: JSON.stringify(body)} : {}), redirect: 'error', signal: AbortSignal.timeout(30000)});
  const data = await response.json();
  if (!response.ok || data.success === false || data.errors?.length) throw Error('Official API failed');
  return data;
}
async function resources() {
  const workers = await api(accountPath + '/workers/scripts'), databases = await api(accountPath + '/d1/database?per_page=100');
  assert.ok(Array.isArray(workers.result) && Array.isArray(databases.result) && (databases.result_info?.total_pages ?? 1) <= 1);
  return {workers: workers.result, databases: databases.result};
}
async function preflight() {
  const listed = await resources(), schedules = await api(accountPath + '/workers/scripts/' + original.name + '/schedules');
  assert.ok(listed.workers.some(worker => worker.id === original.name));
  assert.ok(probeModes.every(mode => !listed.workers.some(worker => worker.id === probeWorker(mode))));
  assert.ok(!listed.databases.some(database => database.name === dbName));
  assert.ok(Array.isArray(schedules.result?.schedules)); assert.equal(schedules.result.schedules.length, 0);
  assert.ok(!existsSync(sessionFile) && !existsSync(configFile));
  assert.ok(!existsSync(probePrefix + '-deployment-v0.3.6.json') && !existsSync(probePrefix + '-checks-v0.3.6.json'));
  save('preflight', {version, checkedAt: new Date().toISOString(), freshIsolation: true, originalWorkerPresent: true, originalCronCount: 0, syntheticOnly: true, paymentOrPlanChange: false});
}
async function query(sql, params = []) {
  const result = await api(accountPath + '/d1/database/' + session.databaseId + '/query', 'POST', {sql, params});
  assert.ok(Array.isArray(result.result) && result.result.every(statement => statement.success));
  return result.result;
}
async function deploy() {
  phase = 'preflight'; await preflight();
  session = {databaseId: null, dbName, account: original.account_id, attemptedWorkers: [], startedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 3600000).toISOString(), validationToken: randomBytes(32).toString('hex')};
  writeFileSync(sessionFile, JSON.stringify(session), {mode: 0o600, flag: 'wx'});
  phase = 'database-create';
  const database = await api(accountPath + '/d1/database', 'POST', {name: dbName});
  assert.equal(database.result?.name, dbName); assert.match(database.result?.uuid ?? '', /^[a-f0-9-]{36}$/);
  session.databaseId = database.result.uuid; privateSave();
  const setup = [];
  for (const [sql, params] of [
    ['CREATE TABLE diag_probe(id TEXT PRIMARY KEY,payload TEXT NOT NULL)', []],
    ['CREATE TABLE diag_probe_counter(id TEXT PRIMARY KEY,value INTEGER NOT NULL)', []],
    ['INSERT INTO diag_probe VALUES(?,?)', ['small', smallProbeText]],
    ['INSERT INTO diag_probe VALUES(?,?)', ['large', largeProbeText]],
    ['INSERT INTO diag_probe_counter VALUES(?,?)', ['synthetic-only', 0]]
  ]) for (const statement of await query(sql, params)) setup.push({rowsRead: statement.meta?.rows_read ?? null, rowsWritten: statement.meta?.rows_written ?? null});
  const deployed = [];
  for (const mode of probeModes) {
    phase = 'deploy-' + mode;
    const name = probeWorker(mode);
    const config = {name, main: 'diagnostics/upload-cpu-entry.mjs', account_id: original.account_id, compatibility_date: '2026-08-06', workers_dev: true, preview_urls: false, vars: {PROBE_MODE: mode, VALIDATION_MODE: 'isolated-cpu-probes-only', VALIDATION_STARTED_AT: session.startedAt, VALIDATION_EXPIRES_AT: session.expiresAt}, d1_databases: [{binding: 'DB', database_name: dbName, database_id: session.databaseId}], observability: {enabled: true, head_sampling_rate: 1}, triggers: {crons: []}};
    writeFileSync(configFile, JSON.stringify(config), {mode: 0o600});
    session.attemptedWorkers.push(name); privateSave();
    await execute('./node_modules/.bin/wrangler', ['deploy', '--config', configFile], {maxBuffer: 1000000, timeout: 120000});
    await new Promise((resolve, reject) => {
      const child = execFile('./node_modules/.bin/wrangler', ['secret', 'bulk', '--config', configFile], {maxBuffer: 100000, timeout: 120000}, error => error ? reject(Error('Test secret setup failed')) : resolve());
      child.stdin.on('error', () => reject(Error('Secret stdin failed'))); child.stdin.end(JSON.stringify({VALIDATION_TOKEN: session.validationToken}));
    });
    const settings = await api(accountPath + '/workers/scripts/' + name + '/settings'), schedules = await api(accountPath + '/workers/scripts/' + name + '/schedules');
    const bindings = settings.result?.bindings;
    assert.equal(bindings?.length, 6);
    assert.ok(bindings.some(binding => binding.name === 'DB' && binding.id === session.databaseId));
    assert.ok(bindings.some(binding => binding.name === 'VALIDATION_TOKEN' && binding.type === 'secret_text'));
    assert.equal(schedules.result?.schedules?.length, 0);
    deployed.push({mode, scriptName: name, cronCount: 0});
    save('deployment', {version, startedAt: session.startedAt, expiresAt: session.expiresAt, deployed, complete: deployed.length === probeModes.length, setupD1Meta: setup, entryHash: createHash('sha256').update(readFileSync(config.main)).digest('hex'), syntheticOnly: true, sourceSecrets: false, productionChanged: false});
    console.log(JSON.stringify({phase: 'deployed', mode}));
  }
}
async function addressFor(hostname) {
  phase = 'dns-preparation';
  const observations = [];
  for (let attempt = 0; attempt < 3; attempt++) {
    for (const [resolver, base] of [['cloudflare', 'https://cloudflare-dns.com/dns-query?name='], ['google', 'https://dns.google/resolve?name=']]) {
      try {
        const response = await fetch(base + encodeURIComponent(hostname) + '&type=A', {headers: {accept: 'application/dns-json'}, redirect: 'error', signal: AbortSignal.timeout(20000)});
        const data = await response.json(), address = data.Answer?.find(answer => answer.type === 1 && answer.name.replace(/\.$/, '') === hostname && /^(?:\d{1,3}\.){3}\d{1,3}$/.test(answer.data))?.data;
        observations.push({resolver, attempt: attempt + 1, checkedAt: new Date().toISOString(), httpStatus: response.status, dnsStatus: data.Status, ipv4Present: Boolean(address)});
        save('dns-' + hostname.split('.')[0], {version, observations});
        if (response.ok && data.Status === 0 && address) return address;
      } catch {
        observations.push({resolver, attempt: attempt + 1, checkedAt: new Date().toISOString(), transportFailed: true});
        save('dns-' + hostname.split('.')[0], {version, observations});
      }
    }
    if (attempt < 2) await sleep(60000);
  }
  throw Error('Bounded test DNS unavailable');
}
async function checks() {
  phase = 'client-checks';
  const subdomain = await api(accountPath + '/workers/subdomain'); assert.match(subdomain.result?.subdomain ?? '', /^[a-z0-9-]+$/);
  const hosts = {};
  for (const mode of probeModes) {
    const hostname = probeWorker(mode) + '.' + subdomain.result.subdomain + '.workers.dev';
    hosts[mode] = {hostname, address: await addressFor(hostname)};
  }
  const report = {version, startedAt: new Date().toISOString(), stages: [], complete: false, requestBudget: 192, syntheticOnly: true, dnsQualification: 'DoH resolution pinned only to test hostnames; TLS remains verified, not a phone reachability test'};
  phase = 'client-checks';
  save('checks', report);
  try {
    for (let round = 0; round < 24; round++) for (const mode of round < 12 ? probeModes : [...probeModes].reverse()) {
      assert.ok(report.stages.length < 192 && Date.now() < Date.parse(session.expiresAt));
      const sequence = report.stages.length + 1, startedAt = new Date().toISOString(), {hostname, address} = hosts[mode];
      const config = 'url = "https://' + hostname + '/cpu-probe"\nheader = "Authorization: Bearer ' + session.validationToken + '"\nheader = "Content-Type: application/json"\nheader = "X-Probe-Sequence: ' + sequence + '"\ndata = ' + JSON.stringify(JSON.stringify({probe: 'fixed-synthetic-only'})) + '\n';
      const result = await new Promise(resolve => {
        const child = execFile('/usr/bin/curl', ['--disable', '--config', '-', '--resolve', hostname + ':443:' + address, '--silent', '--show-error', '--max-time', '30', '--proto', '=https', '--max-redirs', '0', '--write-out', '\n%{http_code}\n%{time_total}\n%header{x-probe-mode}\n%header{x-probe-sequence}\n%header{x-probe-d1}'], {maxBuffer: 100000, timeout: 35000}, (error, stdout) => {
          if (error) return resolve({transportFailed: true});
          try {
            const lines = stdout.split('\n'), databaseText = lines.pop(), returnedSequence = Number(lines.pop()), returnedMode = lines.pop(), elapsedMs = Number(lines.pop()) * 1000, httpStatus = Number(lines.pop()), payload = JSON.parse(lines.join('\n'));
            resolve({httpStatus, returnedSequence, returnedMode, elapsedMs, database: databaseText ? JSON.parse(databaseText) : null, ok: payload.ok === true});
          } catch {resolve({invalidResponse: true});}
        });
        child.stdin.on('error', () => resolve({transportFailed: true})); child.stdin.end(config);
      });
      const passed = result.httpStatus === 200 && result.returnedSequence === sequence && result.returnedMode === mode && result.ok && (mode === 'meter4' ? result.database?.complete === true && result.database.queries === 4 && result.database.rowsWritten === 0 : result.database === null);
      report.stages.push({sequence, round, mode, scriptName: probeWorker(mode), startedAt, completedAt: new Date().toISOString(), clientWallMs: Date.now() - Date.parse(startedAt), httpStatus: result.httpStatus ?? null, elapsedMs: result.elapsedMs ?? null, database: result.database ?? null, transportFailed: result.transportFailed ?? false, passed: Boolean(passed)});
      save('checks', report); assert.ok(passed, 'Fixed cloud probe failed');
      await sleep(1000);
    }
    report.complete = true;
  } finally {report.completedAt = new Date().toISOString(); save('checks', report);}
  console.log(JSON.stringify({phase: 'client-checks', complete: report.complete, calls: report.stages.length}));
}
async function audit() {
  phase = 'audit';
  const statements = await query("SELECT (SELECT count(*) FROM diag_probe) payloads,(SELECT value FROM diag_probe_counter WHERE id='synthetic-only') updates,(SELECT count(*) FROM sqlite_master WHERE type='table' AND name LIKE 'gt_%') production_tables");
  const row = statements[0]?.results?.[0];
  save('audit', {version, checkedAt: new Date().toISOString(), counts: row, additionalControlApiQueryMeta: {rowsRead: statements[0]?.meta?.rows_read ?? null, rowsWritten: statements[0]?.meta?.rows_written ?? null}, workerCpuExcluded: true});
  assert.deepEqual(row, {payloads: 2, updates: 48, production_tables: 0});
}
async function metrics() {
  phase = 'metrics';
  const checksReport = JSON.parse(readFileSync(probePrefix + '-checks-v0.3.6.json', 'utf8'));
  const start = new Date(Math.floor(Date.parse(checksReport.startedAt) / 60000) * 60000).toISOString(), end = new Date(Math.ceil(Date.parse(checksReport.completedAt) / 60000) * 60000).toISOString();
  const queryText = 'query($accountTag:string,$start:string,$end:string,$scriptName:string){viewer{accounts(filter:{accountTag:$accountTag}){workersInvocationsAdaptive(limit:1000,filter:{scriptName:$scriptName,datetime_geq:$start,datetime_leq:$end}){sum{requests errors subrequests cpuTimeUs} max{cpuTime} quantiles{cpuTimeP50 cpuTimeP99} dimensions{datetime scriptName status}}}}}';
  for (let attempt = 0; attempt < 4; attempt++) {
    const report = {version, queriedAt: new Date().toISOString(), attempt: attempt + 1, timeRange: {start, end}, conditions: [], complete: false, units: 'Official GraphQL CPU microseconds, not wall time or SQL duration', allInvocationsIndividuallyProven: false, coldStartsProven: false, universalFreeHeadroomProven: false};
    for (const mode of probeModes) {
      const data = await api('/graphql', 'POST', {query: queryText, variables: {accountTag: original.account_id, start, end, scriptName: probeWorker(mode)}});
      const buckets = data.data?.viewer?.accounts?.[0]?.workersInvocationsAdaptive;
      assert.ok(Array.isArray(buckets) && buckets.every(bucket => bucket.dimensions?.scriptName === probeWorker(mode)));
      const condition = {mode, scriptName: probeWorker(mode), expectedClientRequests: checksReport.stages.filter(stage => stage.mode === mode).length, buckets};
      condition.observation = assessCpuObservation(condition); report.conditions.push(condition);
      save(attempt === 0 ? 'cpu-initial' : 'cpu', report);
      console.log(JSON.stringify({phase: 'cpu', attempt: attempt + 1, mode, ...condition.observation}));
    }
    report.complete = true;
    save(attempt === 0 ? 'cpu-initial' : 'cpu', report); save('cpu', report);
    if (report.conditions.every(condition => condition.observation.countsMatched) || attempt === 3) break;
    await sleep(60000);
  }
}
async function cleanup() {
  if (!session) return;
  phase = 'cleanup';
  assert.equal(session.account, original.account_id); assert.equal(session.dbName, dbName);
  assert.ok(session.attemptedWorkers.every(name => probeModes.some(mode => probeWorker(mode) === name) && name !== original.name));
  assert.ok(!original.d1_databases?.some(database => database.database_id === session.databaseId));
  const before = await resources(), failures = [];
  for (const name of session.attemptedWorkers) if (before.workers.some(worker => worker.id === name)) {
    try {await api(accountPath + '/workers/scripts/' + name, 'DELETE');} catch {failures.push(name);}
  }
  const database = before.databases.find(database => database.name === dbName);
  if (database) {
    if (session.databaseId) assert.equal(database.uuid, session.databaseId);
    try {await api(accountPath + '/d1/database/' + database.uuid, 'DELETE');} catch {failures.push(dbName);}
  }
  const after = await resources(), schedules = await api(accountPath + '/workers/scripts/' + original.name + '/schedules');
  const workersRemoved = probeModes.every(mode => !after.workers.some(worker => worker.id === probeWorker(mode))), databaseRemoved = !after.databases.some(database => database.name === dbName), originalPresent = after.workers.some(worker => worker.id === original.name);
  const complete = workersRemoved && databaseRemoved && originalPresent && schedules.result?.schedules?.length === 0;
  save('cleanup', {version, checkedAt: new Date().toISOString(), workersRemoved, databaseRemoved, testSecretsRemovedWithWorkers: workersRemoved, originalWorkerPresent: originalPresent, originalCronCount: schedules.result?.schedules?.length ?? null, complete, failedDeletes: failures, productionChanged: false});
  if (complete) for (const file of [sessionFile, configFile]) if (existsSync(file)) unlinkSync(file);
  assert.ok(complete, 'Independent cleanup incomplete');
  console.log(JSON.stringify({phase: 'cleanup', complete: true}));
}
try {
  assert.ok((process.argv.length === 3 || process.argv.length === 4 && Object.hasOwn(retryPrefixes, process.argv[3])) && ['preflight', 'all', 'metrics', 'cleanup'].includes(process.argv[2]));
  phase = 'official-auth';
  const credentials = await execute('./node_modules/.bin/wrangler', ['auth', 'token', '--json', '--config', 'wrangler.local.json'], {maxBuffer: 100000, timeout: 30000});
  token = JSON.parse(credentials.stdout).token; assert.ok(typeof token === 'string' && token.length > 0);
  if (process.argv[2] === 'preflight') await preflight();
  if (process.argv[2] === 'metrics') await metrics();
  if (process.argv[2] === 'cleanup') {
    assert.ok(existsSync(sessionFile)); session = JSON.parse(readFileSync(sessionFile, 'utf8')); await cleanup();
  }
  if (process.argv[2] === 'all') try {await deploy(); await checks(); await audit(); await metrics();} catch {
    save('failure', {version, failedAt: new Date().toISOString(), phase, incomplete: true, sensitiveDetailsWithheld: true});
    throw Error('Fixed diagnostic incomplete');
  } finally {await cleanup();}
} catch {
  console.error(JSON.stringify({phase, incomplete: true, details: 'Raw credentials, CLI output and API bodies withheld; inspect sanitized reports and cleanup status'}));
  process.exitCode = 1;
}
