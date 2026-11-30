import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {readFileSync, writeFileSync, existsSync, unlinkSync} from 'node:fs';
import {randomBytes, createHash} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import {assessCpuObservation} from '../market-cpu-repeat.mjs';

const execute = promisify(execFile), name = 'gaintrace-upload-validation', dbName = 'gaintrace-upload-validation-db', prefix = 'market-upload-cloud-01', sessionFile = '.upload-session.local.json';
const original = JSON.parse(readFileSync('wrangler.local.json', 'utf8'));
let token;
let ownsCurrentSession = false;
async function api(path, method = 'GET', body) {
  const response = await fetch('https://api.cloudflare.com/client/v4' + path, {method, headers: {authorization: 'Bearer ' + token, 'content-type': 'application/json'}, ...(body ? {body: JSON.stringify(body)} : {}), redirect: 'error', signal: AbortSignal.timeout(30000)});
  const data = await response.json();
  if (!response.ok || data.success === false || data.errors?.length) throw Error('Official API check failed');
  return data;
}
const accountPath = '/accounts/' + original.account_id;
const save = (suffix, report) => writeFileSync(prefix + '-' + suffix + '-v0.3.6.json', JSON.stringify(report, null, 2) + '\n');
function privateSave(session) {writeFileSync(sessionFile, JSON.stringify(session), {mode: 0o600});}
async function resources() {
  const workers = await api(accountPath + '/workers/scripts'), databases = await api(accountPath + '/d1/database?per_page=100');
  if (!Array.isArray(workers.result) || !Array.isArray(databases.result) || (databases.result_info?.total_pages ?? 1) > 1) throw Error('Unbounded resource inventory');
  return {workers: workers.result, databases: databases.result};
}
async function preflight() {
  const listed = await resources(), schedules = await api(accountPath + '/workers/scripts/' + original.name + '/schedules');
  if (!listed.workers.some(worker => worker.id === original.name) || listed.workers.some(worker => worker.id === name) || listed.databases.some(db => db.name === dbName) || !Array.isArray(schedules.result?.schedules) || schedules.result.schedules.length !== 0 || existsSync(sessionFile) || existsSync('wrangler.upload.local.json')) throw Error('Fresh isolation not established');
  save('preflight', {version: 'backend v0.3.6 bounded upload cloud', checkedAt: new Date().toISOString(), officialAuthAvailable: true, freshWorkerName: name, freshDatabaseName: dbName, originalWorkerPresent: true, originalCronCount: 0, paymentOrPlanChange: false, productionChanged: false});
  console.log(JSON.stringify({phase: 'preflight', freshIsolation: true, originalCronCount: 0}));
}
async function deploy() {
  if (existsSync(prefix + '-deployment-v0.3.6.json') || existsSync(prefix + '-checks-v0.3.6.json')) throw Error('Diagnostic namespace already consumed');
  await preflight();
  const startedAt = new Date().toISOString(), expiresAt = new Date(Date.now() + 3600000).toISOString();
  const session = {name, dbName, account: original.account_id, databaseId: null, startedAt, expiresAt, validationToken: randomBytes(32).toString('hex'), workerCreationAttempted: false};
  writeFileSync(sessionFile, JSON.stringify(session), {flag: 'wx', mode: 0o600});
  ownsCurrentSession = true;
  const database = await api(accountPath + '/d1/database', 'POST', {name: dbName});
  if (database.result?.name !== dbName || !/^[a-f0-9-]{36}$/.test(database.result?.uuid ?? '')) throw Error('Unexpected isolated database');
  session.databaseId = database.result.uuid; privateSave(session);
  const schema = readFileSync('diagnostics/shard-schema.sql', 'utf8'), setup = {queries: 0, rowsRead: 0, rowsWritten: 0, complete: true};
  for (const sql of schema.split(';').map(value => value.trim()).filter(Boolean)) {
    if (!/^CREATE (TABLE|(?:UNIQUE )?INDEX) diag_/.test(sql)) throw Error('Non-diagnostic schema');
    const result = await api(accountPath + '/d1/database/' + session.databaseId + '/query', 'POST', {sql});
    for (const statement of result.result ?? []) {
      if (!statement.success) throw Error('Schema creation failed');
      setup.queries++;
      if (!Number.isSafeInteger(statement.meta?.rows_read) || !Number.isSafeInteger(statement.meta?.rows_written)) setup.complete = false;
      else {setup.rowsRead += statement.meta.rows_read; setup.rowsWritten += statement.meta.rows_written;}
    }
  }
  const config = JSON.parse(readFileSync('wrangler.upload.example.json', 'utf8'));
  if (config.name !== name || config.main !== 'diagnostics/upload-cloud.mjs' || config.triggers?.crons?.length || config.d1_databases || config.kv_namespaces || config.queues) throw Error('Unexpected isolated configuration');
  config.account_id = original.account_id;
  Object.assign(config.vars, {VALIDATION_STARTED_AT: startedAt, VALIDATION_EXPIRES_AT: expiresAt});
  config.d1_databases = [{binding: 'DB', database_name: dbName, database_id: session.databaseId}];
  writeFileSync('wrangler.upload.local.json', JSON.stringify(config), {flag: 'wx', mode: 0o600});
  session.workerCreationAttempted = true; privateSave(session);
  await execute('./node_modules/.bin/wrangler', ['deploy', '--config', 'wrangler.upload.local.json'], {maxBuffer: 1000000, timeout: 120000});
  await new Promise((resolve, reject) => {
    const child = execFile('./node_modules/.bin/wrangler', ['secret', 'bulk', '--config', 'wrangler.upload.local.json'], {maxBuffer: 100000, timeout: 120000}, error => error ? reject(Error('Isolated authorization setup failed')) : resolve());
    child.stdin.on('error', () => reject(Error('Secret input unavailable')));
    child.stdin.end(JSON.stringify({VALIDATION_TOKEN: session.validationToken}));
  });
  const settings = await api(accountPath + '/workers/scripts/' + name + '/settings'), schedules = await api(accountPath + '/workers/scripts/' + name + '/schedules');
  const bindings = settings.result?.bindings;
  if (!Array.isArray(bindings) || bindings.length !== 5 || !bindings.some(binding => binding.name === 'DB' && binding.id === session.databaseId) || !bindings.some(binding => binding.name === 'VALIDATION_TOKEN' && binding.type === 'secret_text') || schedules.result?.schedules?.length !== 0) throw Error('Isolated bindings not verified');
  save('deployment', {version: 'backend v0.3.6 bounded upload cloud', name, dbName, deployedAt: new Date().toISOString(), startedAt, expiresAt, isolated: true, syntheticOnly: true, sourceSecrets: false, cronCount: 0, productionChanged: false, setupD1Meta: setup, entryHash: createHash('sha256').update(readFileSync(config.main)).digest('hex'), schemaHash: createHash('sha256').update(schema).digest('hex'), firstRequestColdStartProven: false});
  console.log(JSON.stringify({phase: 'deployed', name, dbName, syntheticOnly: true, cronCount: 0}));
}
async function metrics() {
  const checks = JSON.parse(readFileSync(prefix + '-checks-v0.3.6.json', 'utf8'));
  const start = new Date(Math.floor(Date.parse(checks.startedAt) / 60000) * 60000).toISOString(), end = new Date(Math.ceil(Date.parse(checks.completedAt ?? checks.updatedAt) / 60000) * 60000).toISOString();
  const query = 'query($accountTag:string,$start:string,$end:string,$scriptName:string){viewer{accounts(filter:{accountTag:$accountTag}){workersInvocationsAdaptive(limit:1000,filter:{scriptName:$scriptName,datetime_geq:$start,datetime_leq:$end}){sum{requests errors subrequests cpuTimeUs} max{cpuTime} quantiles{cpuTimeP50 cpuTimeP99} dimensions{datetime scriptName status}}}}}';
  for (let attempt = 0; attempt < 4; attempt++) {
    const data = await api('/graphql', 'POST', {query, variables: {accountTag: original.account_id, start, end, scriptName: name}});
    const buckets = data.data?.viewer?.accounts?.[0]?.workersInvocationsAdaptive;
    if (!Array.isArray(buckets)) throw Error('Official CPU unavailable');
    const report = {version: 'backend v0.3.6 bounded upload cloud', queriedAt: new Date().toISOString(), timeRange: {start, end}, scriptName: name, expectedClientRequests: checks.stages.length, buckets, allInvocationsIndividuallyProven: false, coldStartsProven: false, universalFreeHeadroomProven: false, units: 'Official GraphQL cpuTime microseconds, not wall time or SQL duration'};
    report.observation = assessCpuObservation(report);
    save(attempt === 0 ? 'cpu-initial' : 'cpu', report);
    console.log(JSON.stringify({phase: 'cpu', attempt: attempt + 1, ...report.observation}));
    if (report.observation.countsMatched || attempt === 3) {save('cpu', report); return;}
    await sleep(60000);
  }
}
async function audit() {
  const session = JSON.parse(readFileSync(sessionFile, 'utf8'));
  if (session.name !== name || session.dbName !== dbName || session.account !== original.account_id || !session.databaseId || original.d1_databases?.some(db => db.database_id === session.databaseId)) throw Error('Audit isolation mismatch');
  const sql = "SELECT (SELECT count(*) FROM diag_jobs) jobs,(SELECT count(*) FROM diag_records) records,(SELECT count(*) FROM diag_inputs) assembled,(SELECT count(*) FROM diag_closes) closes,(SELECT count(*) FROM sqlite_master WHERE type='table' AND name LIKE 'gt_%') production_tables";
  const result = await api(accountPath + '/d1/database/' + session.databaseId + '/query', 'POST', {sql}), database = await api(accountPath + '/d1/database/' + session.databaseId);
  const statement = result.result?.[0];
  if (!statement?.success || database.result?.name !== dbName || statement.results?.[0]?.production_tables !== 0) throw Error('Isolated schema audit failed');
  const report = {version: 'backend v0.3.6 bounded upload cloud audit', checkedAt: new Date().toISOString(), isolatedDatabaseName: dbName, counts: statement.results[0], fileSizeBytes: database.result.file_size ?? null, additionalControlApiQueryMeta: {rowsRead: statement.meta.rows_read, rowsWritten: statement.meta.rows_written}, workerRequestCpuExcluded: true, productionTablesAbsent: true, storageProjectionProven: false};
  save('audit', report); console.log(JSON.stringify({phase: 'audit', ...report}));
}
async function cleanup() {
  if (!existsSync(sessionFile)) return;
  const session = JSON.parse(readFileSync(sessionFile, 'utf8'));
  if (session.name !== name || session.dbName !== dbName || session.account !== original.account_id || name === original.name || original.d1_databases?.some(db => db.database_id === session.databaseId)) throw Error('Cleanup identity mismatch');
  const listed = await resources();
  if (listed.workers.some(worker => worker.id === name)) await api(accountPath + '/workers/scripts/' + name, 'DELETE');
  const database = listed.databases.find(db => db.name === dbName);
  if (database) {
    if (session.databaseId && database.uuid !== session.databaseId) throw Error('Cleanup database mismatch');
    await api(accountPath + '/d1/database/' + database.uuid, 'DELETE');
  }
  const after = await resources(), schedules = await api(accountPath + '/workers/scripts/' + original.name + '/schedules');
  if (after.workers.some(worker => worker.id === name) || after.databases.some(db => db.name === dbName) || !after.workers.some(worker => worker.id === original.name) || schedules.result?.schedules?.length !== 0) throw Error('Independent cleanup failed');
  for (const file of [sessionFile, 'wrangler.upload.local.json']) if (existsSync(file)) unlinkSync(file);
  const report = {version: 'backend v0.3.6 bounded upload cloud', checkedAt: new Date().toISOString(), isolatedWorkerRemoved: true, isolatedDatabaseRemoved: true, isolatedSecretRemovedWithWorker: true, originalWorkerPresent: true, originalCronCount: 0, productionChanged: false};
  save('cleanup', report); console.log(JSON.stringify({phase: 'cleanup', ...report}));
}
try {
  if (!['preflight', 'all', 'metrics', 'audit', 'cleanup'].includes(process.argv[2]) || process.argv.length !== 3) throw Error('Invalid fixed diagnostic command');
  const credentials = await execute('./node_modules/.bin/wrangler', ['auth', 'token', '--json', '--config', 'wrangler.local.json'], {maxBuffer: 100000});
  token = JSON.parse(credentials.stdout).token;
  if (typeof token !== 'string' || !token) throw Error('Official CLI auth unavailable');
  if (process.argv[2] === 'preflight') await preflight();
  if (process.argv[2] === 'metrics') await metrics();
  if (process.argv[2] === 'cleanup') await cleanup();
  if (process.argv[2] === 'audit') await audit();
  if (process.argv[2] === 'all') {
    try {
      await deploy();
      let failed = false;
      try {
        const result = await execute(process.execPath, ['scripts/cloud-upload-checks.mjs'], {maxBuffer: 100000, timeout: 900000});
        console.log(result.stdout.trim());
      } catch {failed = true;}
      await audit();
      await metrics();
      if (failed) throw Error('Client flow incomplete');
    } finally {if (ownsCurrentSession) await cleanup();}
  }
} catch {
  console.error('Bounded cloud validation incomplete; raw credentials, CLI output and API bodies withheld. Check sanitized reports and isolated cleanup status.');
  process.exitCode = 1;
}
