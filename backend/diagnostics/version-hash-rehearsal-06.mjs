import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {phaseProbeSqliteDatabase} from './phase-probe-preparation.mjs';
import {createAssemblyCloudProbe} from './version-hash-entry-06.mjs';
import {assemblyCloudPlan as plan} from './version-hash-plan-06.mjs';
import {createAssemblyCloudEngine} from './version-hash-engine-06.mjs';
import {phaseResponseMarker} from './phase-transport-diagnostics.mjs';
import {phaseCloudHash} from './phase-probe-cloud-control.mjs';
import {createAssemblyTransport, assemblyReadinessTransfer} from './version-hash-transport-06.mjs';

export const assemblyFixtureOriginal = Object.freeze({account_id: 'a'.repeat(32), name: 'gaintrace-batch-validation', d1_databases: [{database_id: '11111111-1111-4111-8111-111111111111'}], triggers: {crons: []}});
const {execute: executeAssembly} = createAssemblyCloudEngine(plan);
const fixtureId = '22222222-2222-4222-8222-222222222222';

export async function rehearseAssemblyCloud({scenario = 'success', native = false} = {}) {
  assert.ok(['success', 'http-html', 'http2-stream', 'deploy-failure', 'lost-create-response', 'cleanup-failure', 'cleanup-recovery', 'reporting-failure', 'expired', 'existing-target', 'ready-version-mismatch', 'ready-missing-token', 'business-version-mismatch', 'business-policy-mismatch'].includes(scenario));
  const original = assemblyFixtureOriginal, accountPath = '/accounts/' + original.account_id;
  const workers = new Map([[original.name, {id: original.name}]]), databases = new Map([[original.d1_databases[0].database_id, {name: 'original-protected', uuid: original.d1_databases[0].database_id}]]);
  if (scenario === 'existing-target') workers.set(plan.workerName, {id: plan.workerName});
  const publicReports = new Map(), events = [], operations = [], callbacks = [];
  let privateSession = null, database, runtime, config, secretRegistered = false, transfers = 0, readyTransfers = 0, currentClock = Date.now(), runtimeDisposed = false;
  let recoveryEnabled = false, initialCleanup = null;
  const originalSettings = {name: original.name, bindings: [{type: 'd1', name: 'DB', id: original.d1_databases[0].database_id}]};
  const settings = () => ({bindings: [...Object.entries(config.vars).map(([name, text]) => ({name, text, type: 'plain_text'})), {name: 'DB', type: 'd1', id: fixtureId}, {name: 'AUTH_VERSION', type: 'version_metadata'}, ...(secretRegistered ? [{name: 'VALIDATION_TOKEN', type: 'secret_text'}] : [])]});
  const api = async (path, method = 'GET', body) => {
    operations.push({path, method});
    if (path === accountPath + '/workers/scripts' && method === 'GET') return {result: [...workers.values()]};
    if (path === accountPath + '/d1/database?per_page=100') return {result: [...databases.values()], result_info: {total_pages: 1}};
    if (path === accountPath + '/workers/scripts/' + original.name + '/settings') return {result: originalSettings};
    if (path === accountPath + '/workers/scripts/' + original.name + '/schedules') return {result: {schedules: []}};
    if (path === accountPath + '/workers/subdomain') return {result: {subdomain: 'fixture'}};
    if (path === accountPath + '/d1/database' && method === 'POST') {
      assert.equal(body.name, plan.databaseName); databases.set(fixtureId, {name: body.name, uuid: fixtureId});
      if (native) {
        const {Miniflare, createFetchMock} = await import('miniflare'); const fetchMock = createFetchMock(); fetchMock.disableNetConnect();
        runtime = new Miniflare({modules: true, scriptPath: new URL('./version-hash-entry-06.mjs', import.meta.url).pathname, compatibilityDate: '2026-08-06', cf: false, host: '127.0.0.1', port: 0, fetchMock,
          d1Databases: {DB: 'local-assembly-query-only'}, bindings: {VALIDATION_MODE: 'isolated-phase-probes-only', PHASE_PROBE_PREFIX: plan.prefix, AUTH_PROBE_RELEASE: plan.release, VALIDATION_TOKEN: privateSession.validationToken,
          VALIDATION_STARTED_AT: privateSession.startedAt, VALIDATION_EXPIRES_AT: privateSession.expiresAt, AUTH_VERSION: {id: fixtureId}}});
        database = (await runtime.getBindings()).DB;
      } else database = phaseProbeSqliteDatabase();
      if (scenario === 'lost-create-response') throw Error('private-fixture');
      return {result: {name: body.name, uuid: fixtureId}};
    }
    if (path === accountPath + '/d1/database/' + fixtureId + '/query') {
      assert.ok(body.params.length <= 100); const result = await database.prepare(body.sql).bind(...body.params).all();
      if (!native) {result.meta.rows_read = result.results.length; result.meta.rows_written = result.meta.changes;}
      return {result: [result]};
    }
    if (path === accountPath + '/workers/scripts/' + plan.workerName + '/deployments') {
      const id = native ? (await runtime.getBindings()).AUTH_VERSION.id : fixtureId;
      return {result: {deployments: [{versions: [{version_id: id, percentage: 100}]}]}};
    }
    if (path === accountPath + '/workers/scripts/' + plan.workerName + '/settings') return {result: settings()};
    if (path === accountPath + '/workers/scripts/' + plan.workerName + '/schedules') return {result: {schedules: []}};
    if (path === accountPath + '/workers/scripts/' + plan.workerName && method === 'DELETE') {
      if (scenario === 'cleanup-failure' || scenario === 'cleanup-recovery' && !recoveryEnabled) throw Error('private-fixture');
      workers.delete(plan.workerName); return {result: {}};
    }
    if (path === accountPath + '/d1/database/' + fixtureId && method === 'DELETE') {
      databases.delete(fixtureId); if (runtime) {await runtime.dispose(); runtimeDisposed = true; runtime = null;} else database.close(); return {result: {}};
    }
    if (path === '/graphql') {
      assert.equal(body.variables.scriptName, plan.workerName);
      return {data: {viewer: {accounts: [{workersInvocationsAdaptive: []}]}}};
    }
    throw Error('Unexpected fixture API operation');
  };
  const store = {
    files: async () => [...publicReports.keys()].map(suffix => plan.prefix + '-' + suffix),
    publish: async (suffix, value) => {if (scenario === 'reporting-failure' && suffix === 'cleanup') throw Error('private-fixture'); publicReports.set(suffix, structuredClone(value));},
    createPrivate: async value => {assert.equal(privateSession, null); privateSession = structuredClone(value);},
    privateSave: async value => {privateSession = structuredClone(value);},
    removePrivate: async () => {privateSession = null;}
  };
  const operator = {
    deploy: async value => {callbacks.push('deploy'); config = value; assert.equal(config.name, plan.workerName); if (scenario === 'deploy-failure') throw Error('private-fixture'); workers.set(plan.workerName, {id: plan.workerName});},
    secret: async (value, token) => {callbacks.push('secret'); assert.equal(value.vars.PHASE_PROBE_PREFIX, plan.prefix); assert.equal(token, privateSession.validationToken); secretRegistered = true;}
  };
  const wrapModel = raw => {
    const owned = new WeakMap();
    const addMeta = result => ({...result, meta: {...result.meta, rows_read: result.results?.length ?? 0, rows_written: result.meta?.changes ?? 0}});
    const wrap = statement => {
      const query = {bind(...values) {return wrap(statement.bind(...values));}, async all() {return addMeta(await statement.all());}, async run() {return addMeta(await statement.run());}};
      owned.set(query, statement); return query;
    };
    return {prepare: sql => wrap(raw.prepare(sql)), async batch(queries) {return (await raw.batch(queries.map(query => owned.get(query)))).map(addMeta);}};
  };
  const modelProbe = createAssemblyCloudProbe({clock: () => currentClock, onEvent: value => events.push(value)});
  const transfer = async (session, descriptor, readiness = false) => {
    if (readiness) {readyTransfers++; assert.equal(privateSession.readyAttempts, readyTransfers);}
    else {transfers++; assert.equal(privateSession.attempts, transfers);} assert.equal(session.prefix, plan.prefix);
    assert.ok(session.url.includes(plan.workerName));
    const transportOptions = {execute(binary, args, options, callback) {
      assert.equal(binary, '/usr/bin/curl'); assert.doesNotMatch(JSON.stringify(args), /a{64}/); assert.equal(options.encoding, 'buffer');
      return {stdin: {on() {}, end: input => {
        const requestData = {headers: {}};
        for (const line of input.split('\n').filter(Boolean)) {
          const match = line.match(/^(url|header|data|request) = (.*)$/); assert.ok(match); const value = JSON.parse(match[2]);
          if (match[1] === 'header') {const index = value.indexOf(':'); requestData.headers[value.slice(0, index)] = value.slice(index + 1).trim();}
          else requestData[match[1]] = value;
        }
        Promise.resolve().then(async () => {
          if (!readiness && scenario === 'http-html' && transfers === 2) return callback(null, Buffer.from('<html>private-fixture</html>' + phaseResponseMarker + [502, '0.001', '', '', '', ''].join('\n')), Buffer.alloc(0));
          const request = new Request(requestData.url, {method: 'POST', headers: requestData.headers, body: requestData.data});
          let result;
          if (native) result = await runtime.dispatchFetch(request.url, {method: request.method, headers: Object.fromEntries(request.headers), body: await request.arrayBuffer()});
          else result = await modelProbe.fetch(request, {DB: wrapModel(database), ...config.vars,
            AUTH_VERSION: {id: (scenario === 'ready-version-mismatch' || scenario === 'business-version-mismatch' && !readiness && transfers === 2) ? '33333333-3333-4333-8333-333333333333' : fixtureId},
            VALIDATION_TOKEN: scenario === 'ready-missing-token' ? undefined : session.validationToken});
          const stdout = await result.text() + phaseResponseMarker + [result.status, '0.001', result.headers.get('x-probe-sequence') ?? '', result.headers.get('x-probe-mode') ?? '', result.headers.get('x-probe-meta') ?? '', ''].join('\n') + '\n__GAINTRACE_VERSION_V1__' + [(result.headers.get('x-probe-version') ?? ''),
            !readiness && scenario === 'business-policy-mismatch' && transfers === 2 ? 'fresh' : (result.headers.get('x-probe-hash-policy') ?? ''),
            (result.headers.get('x-probe-cache-hit') ?? '')].join('\n');
          callback(!readiness && scenario === 'http2-stream' && transfers === 2 ? {code: 92} : null, Buffer.from(stdout), Buffer.from('private-fixture'));
        }).catch(error => callback(error, Buffer.alloc(0), Buffer.alloc(0)));
      }}};
    }};
    return readiness ? assemblyReadinessTransfer(session, descriptor, transportOptions) : createAssemblyTransport(session, transportOptions)(descriptor);
  };
  let failure = null;
  try {
    await executeAssembly({original, api, store, operator, transfer, readinessTransfer: (session, descriptor) => transfer(session, descriptor, true), clock: () => currentClock, pause: async duration => {currentClock += duration;}, resolveAddress: async hostname => {assert.ok(hostname.startsWith(plan.workerName + '.')); return '192.0.2.1';},
      environment: 'local-rehearsal', tokenFactory: () => 'a'.repeat(64), ...(scenario === 'expired' ? {clock: () => Date.now() + (callbacks.includes('deploy') ? 4000000 : 0)} : {})});
  } catch (error) {failure = error.report ? {name: error.name, report: error.report, failureReportWriteFailed: error.failureReportWriteFailed ?? false} : {name: 'fixture-error', report: null};}
  finally {
    try {
      if (scenario === 'cleanup-recovery' && privateSession) {
        initialCleanup = publicReports.get('cleanup');
        recoveryEnabled = true;
        await executeAssembly({original, api, store, recoverySession: privateSession});
      }
    } finally {
      if (runtime) {await runtime.dispose(); runtimeDisposed = true;}
      if (!native && database && databases.has(fixtureId)) database.close();
    }
  }
  assert.ok(!operations.some(operation => operation.method === 'DELETE' && operation.path.endsWith(original.name)));
  assert.ok(!operations.some(operation => operation.path.includes(original.d1_databases[0].database_id) && operation.method !== 'GET'));
  const report = {version: plan.version, scenario, nativeWorkerdExecuted: native, modeledMetadataUsed: !native, modeledControlPlane: true,
    cloudResourcesCreated: false, cloudRequests: 0, networkRequested: false, cpuMeasured: false, freeBudgetApproved: false, rootCauseEstablished: false,
    probeAttempts: transfers, readinessAttempts: readyTransfers, privateSessionRemoved: privateSession === null, simulatedWorkerRemoved: !workers.has(plan.workerName), simulatedDatabaseRemoved: !databases.has(fixtureId),
    nativeRuntimeDisposed: native ? runtimeDisposed : null, failure, initialCleanup, reports: Object.fromEntries(publicReports), operatorCallbacks: callbacks,
    protectedOriginalPresent: workers.has(original.name) && databases.has(original.d1_databases[0].database_id)};
  assert.doesNotMatch(JSON.stringify(report), /private-fixture|Bearer |a{64}|@qq\.com|active_token|claim_token/);
  return report;
}
