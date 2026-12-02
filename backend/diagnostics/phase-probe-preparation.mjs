import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {localDiagnosticDatabase} from './local-sqlite.mjs';
import {phaseControlInput} from './phase-local-controls.mjs';
import {packDiagnosticUpload, beginDiagnosticUpload, appendDiagnosticUpload, sealDiagnosticUpload} from './evidence-upload.mjs';
import {diagnosticEvidenceStep} from './evidence-shards.mjs';
import {phaseProbePlan, phaseProbeRequests, phaseProbeRequestBody, fixedPhaseResult, fixedPhaseUploadPart} from './phase-probe-plan.mjs';
import {createPhaseProbe} from './phase-probe-entry.mjs';
import {originalGateHash, originalValidationHash} from './runtime-probes.mjs';

const shardSchema = readFileSync(new URL('./shard-schema.sql', import.meta.url), 'utf8');
const probeSchema = 'CREATE TABLE diag_phase_budget(id INTEGER PRIMARY KEY CHECK(id=1),active_token TEXT); CREATE TABLE diag_phase_slots(sequence INTEGER PRIMARY KEY CHECK(sequence BETWEEN 1 AND 36),mode TEXT NOT NULL,padded INTEGER NOT NULL,job TEXT,used INTEGER NOT NULL DEFAULT 0 CHECK(used IN(0,1)),claim_token TEXT UNIQUE); CREATE TABLE diag_phase_payloads(id TEXT PRIMARY KEY,payload TEXT NOT NULL);';
const tableNames = ['diag_jobs', 'diag_closes', 'diag_inputs', 'diag_uploads', 'diag_records'];
const account = 'fixture-alice', clock = 1000000;
const caseNames = {upload: 'small-upload', assemble: 'ordinary-assembly', instruments: 'instrument-validation'};
const hash = value => createHash('sha256').update(value).digest('hex');

export function phaseProbeSqliteDatabase() {
  const database = new DatabaseSync(':memory:');
  function query(sql, values = []) {
    function execute() {
      const statement = database.prepare(sql), returnsRows = /^SELECT\b/.test(sql) || /\bRETURNING\b/.test(sql);
      const results = returnsRows ? statement.all(...values) : [];
      const changes = /^SELECT\b/.test(sql) ? 0 : returnsRows ? database.prepare('SELECT changes() changes').get().changes : statement.run(...values).changes;
      return {success: true, results, meta: {changes}};
    }
    return {bind(...bound) {return query(sql, bound);}, first() {return execute().results[0] ?? null;}, all: execute, run: execute};
  }
  return {prepare: query, exec(sql) {database.exec(sql);}, batch(queries) {
    database.exec('BEGIN IMMEDIATE');
    try {const results = queries.map(statement => statement.run()); database.exec('COMMIT'); return results;}
    catch (error) {database.exec('ROLLBACK'); throw error;}
  }, close() {database.close();}};
}

async function businessFixture(selected) {
  const {input, selected: shape} = phaseControlInput(caseNames[selected.mode], selected.padded);
  const packed = await packDiagnosticUpload(input), database = localDiagnosticDatabase();
  database.exec(shardSchema);
  try {
    const started = await beginDiagnosticUpload(database, account, 'phase-slot-' + selected.sequence, packed.header, 'phase-probe', clock);
    assert.equal(started.status, 'started');
    const id = started.id, part = selected.mode === 'upload' ? packed.parts[shape.cursor] : null;
    if (part) assert.deepEqual(part, fixedPhaseUploadPart(selected.padded), 'Compiled upload input differs from original fixture');
    for (const entry of part ? packed.parts.slice(0, shape.cursor) : packed.parts) assert.equal((await appendDiagnosticUpload(database, account, id, entry, clock)).status, 'accepted');
    if (!part) {
      assert.equal((await sealDiagnosticUpload(database, account, id, clock)).status, 'sealed');
      let reached = false;
      for (let attempt = 0; attempt < 120; attempt++) {
        const job = database.prepare('SELECT phase,cursor FROM diag_jobs WHERE id=?').bind(id).first();
        if (job.phase === shape.phase && job.cursor === shape.cursor) {reached = true; break;}
        assert.equal((await diagnosticEvidenceStep(database, account, id, clock)).status, 'progress');
      }
      assert.ok(reached);
    }
    const tables = Object.fromEntries(tableNames.map(table => [table, database.prepare('SELECT * FROM ' + table).all().results]));
    const context = database.prepare('SELECT * FROM diag_contexts').first();
    const result = part ? await appendDiagnosticUpload(database, account, id, part, clock) : await diagnosticEvidenceStep(database, account, id, clock);
    assert.equal(result.status, part ? 'accepted' : 'progress');
    const lookup = part ? {table: 'diag_records', column: 'sequence', ordinal: part.sequence} : {table: 'diag_inputs', column: 'ordinal', ordinal: shape.cursor};
    const committed = database.prepare('SELECT * FROM ' + lookup.table + ' WHERE job=? AND ' + lookup.column + '=?').bind(id, lookup.ordinal).first();
    const job = database.prepare('SELECT phase,cursor FROM diag_jobs WHERE id=?').bind(id).first();
    return {selected, id, part, tables, context, expected: {lookup, committed, job}};
  } finally {database.close();}
}

export async function preparePhaseProbeFixtures() {
  const slots = phaseProbeRequests(), business = [];
  for (const selected of slots.filter(slot => caseNames[slot.mode])) business.push(await businessFixture(selected));
  assert.equal(business.length, phaseProbePlan.seededBusinessJobs);
  const tables = Object.fromEntries(tableNames.map(table => [table, business.flatMap(fixture => fixture.tables[table])]));
  tables.diag_contexts = [business[0].context];
  tables.diag_phase_budget = [{id: 1, active_token: null}];
  tables.diag_phase_slots = slots.map(selected => {
    const fixture = business.find(entry => entry.selected.sequence === selected.sequence);
    return {sequence: selected.sequence, mode: selected.mode, padded: Number(selected.padded), job: fixture?.id ?? null, used: 0, claim_token: null};
  });
  tables.diag_phase_payloads = [{id: 'ordinary', payload: fixedPhaseResult(false)}, {id: 'padded', payload: fixedPhaseResult(true)}];
  return {business, tables};
}

export async function seedPhaseProbe(database, fixtures) {
  const existing = await database.prepare("SELECT count(*) total FROM sqlite_master WHERE type='table' AND (name GLOB 'gt_*' OR name GLOB 'diag_*')").first();
  assert.equal(existing.total, 0, 'Fresh diagnostic database required');
  await database.exec(shardSchema + probeSchema);
  const statements = [];
  for (const [table, rows] of Object.entries(fixtures.tables)) {
    assert.ok([...tableNames, 'diag_contexts', 'diag_phase_budget', 'diag_phase_slots', 'diag_phase_payloads'].includes(table));
    for (const row of rows) {
      const columns = Object.keys(row);
      statements.push(database.prepare('INSERT INTO ' + table + '(' + columns.join(',') + ') VALUES(' + columns.map(() => '?').join(',') + ')').bind(...Object.values(row)));
    }
  }
  for (let offset = 0; offset < statements.length; offset += 50) await database.batch(statements.slice(offset, offset + 50));
  return statements.length;
}

export async function checkPhaseProbeCommit(database, fixture) {
  const {lookup, committed, job} = fixture.expected;
  const actual = await database.prepare('SELECT * FROM ' + lookup.table + ' WHERE job=? AND ' + lookup.column + '=?').bind(fixture.id, lookup.ordinal).first();
  assert.deepEqual(JSON.parse(JSON.stringify(actual)), JSON.parse(JSON.stringify(committed)), 'Seeded phase commit differs from unwrapped original');
  assert.deepEqual(JSON.parse(JSON.stringify(await database.prepare('SELECT phase,cursor FROM diag_jobs WHERE id=?').bind(fixture.id).first())), JSON.parse(JSON.stringify(job)));
}

export function phaseProbeEnvironment(now, token = 'a'.repeat(64)) {
  return {VALIDATION_MODE: 'isolated-phase-probes-only', PHASE_PROBE_PREFIX: phaseProbePlan.prefix, VALIDATION_TOKEN: token, VALIDATION_STARTED_AT: new Date(now - 1000).toISOString(), VALIDATION_EXPIRES_AT: new Date(now + 300000).toISOString()};
}

export function localPhaseProbeRequest(sequence, {authorized = true, path = '/phase-probe', body = phaseProbeRequestBody(sequence)} = {}) {
  return new Request('https://fixture.invalid' + path, {method: 'POST', headers: {'content-type': 'application/json', 'x-probe-sequence': String(sequence), ...(authorized ? {authorization: 'Bearer ' + 'a'.repeat(64)} : {})}, body: typeof body === 'string' ? body : JSON.stringify(body)});
}

export async function rehearsePhaseProbe({database, fetchProbe, fixtures, native = false} = {}) {
  fixtures ??= await preparePhaseProbeFixtures();
  const owned = !database;
  database ??= phaseProbeSqliteDatabase();
  const now = Date.now(), env = {...phaseProbeEnvironment(now), DB: database}, events = [];
  const worker = createPhaseProbe({clock: () => now, onEvent: event => {events.push(event);}});
  const invoke = fetchProbe ?? (request => worker.fetch(request, env));
  try {
    const seededRows = await seedPhaseProbe(database, fixtures), calls = [];
    for (const selected of phaseProbeRequests()) {
      const result = await invoke(localPhaseProbeRequest(selected.sequence));
      assert.equal(result.status, 200, 'Valid bounded phase probe failed');
      assert.deepEqual(await result.json(), {ok: true});
      const stages = JSON.parse(result.headers.get('x-probe-meta'));
      assert.equal(stages.admission.sdkCalls, 1); assert.equal(stages.admission.sqlStatements, 4);
      assert.equal(stages.release.sdkCalls, 1); assert.equal(stages.release.sqlStatements, 1);
      const expectedSdk = {control: 0, 'json-result': 0, 'd1-result': 1, upload: 2, assemble: 7, instruments: 5}[selected.mode];
      const expectedSql = {control: 0, 'json-result': 0, 'd1-result': 1, upload: 4, assemble: 8, instruments: 6}[selected.mode];
      assert.equal(stages.business.sdkCalls, expectedSdk); assert.equal(stages.business.sqlStatements, expectedSql);
      const fixture = fixtures.business.find(entry => entry.selected.sequence === selected.sequence);
      if (fixture) await checkPhaseProbeCommit(database, fixture);
      calls.push({...selected, status: result.status, stages});
    }
    const boundaries = [
      {name: 'unauthorized', request: localPhaseProbeRequest(1, {authorized: false}), status: 401},
      {name: 'wrong-route', request: localPhaseProbeRequest(1, {path: '/not-phase-probe'}), status: 400},
      {name: 'oversized-body', request: localPhaseProbeRequest(1, {body: 'x'.repeat(1025)}), status: 400},
      {name: 'consumed-slot', request: localPhaseProbeRequest(1), status: 409}
    ];
    for (const boundary of boundaries) {
      const result = await invoke(boundary.request);
      assert.equal(result.status, boundary.status);
      if (boundary.name !== 'consumed-slot') assert.equal(result.headers.has('x-probe-meta'), false);
      else assert.equal(JSON.parse(result.headers.get('x-probe-meta')).business, undefined);
    }
    assert.equal(calls.length + boundaries.length, phaseProbePlan.clientAttemptLimit);
    assert.equal((await database.prepare('SELECT count(*) total FROM diag_phase_slots WHERE used=1').first()).total, 36);
    assert.equal((await database.prepare('SELECT active_token FROM diag_phase_budget WHERE id=1').first()).active_token, null);
    const sourceFiles = ['diagnostics/phase-probe-plan.mjs', 'diagnostics/phase-probe-entry.mjs', 'diagnostics/phase-probe-preparation.mjs', 'diagnostics/phase-local-controls.mjs', 'diagnostics/evidence-upload.mjs', 'diagnostics/evidence-shards.mjs', 'diagnostics/prepared-evidence.mjs', 'diagnostics/shard-schema.sql', 'market-evidence.mjs', 'market-validation.mjs'];
    const sourceHashes = Object.fromEntries(sourceFiles.map(file => [file, hash(readFileSync(new URL('../' + file, import.meta.url)))]));
    assert.equal(sourceHashes['market-evidence.mjs'], originalGateHash);
    assert.equal(sourceHashes['market-validation.mjs'], originalValidationHash);
    return {version: phaseProbePlan.version, checkedAt: new Date().toISOString(), prefix: phaseProbePlan.prefix, complete: true, nativeWorkerdExecuted: native,
      syntheticOnly: true, cloudRequests: 0, cloudResourcesCreated: false, sourceNetworkRequested: false, cpuMeasured: false, cloudD1BytesMeasured: false,
      freeBudgetApproved: false, rootCauseEstablished: false, scheduledCompletionTested: false, productionChanged: false,
      requestLimit: phaseProbePlan.clientAttemptLimit, validRequests: calls.length, businessJobs: fixtures.business.length, seededRows,
      seedJsonBytes: new TextEncoder().encode(JSON.stringify(fixtures.tables)).byteLength,
      fixtureRowCounts: Object.fromEntries(Object.entries(fixtures.tables).map(([table, rows]) => [table, rows.length])),
      commitMatchesUnwrappedOriginal: true, slotsConsumedOnce: true, admissionReleased: true, sourceHashes,
      localMetadataIsNotCloudEvidence: true, observerIncludedInFutureCpu: true, firstRequestNotProvenCold: true,
      commonSqlPerValidRequest: 5, commonSdkPerValidRequest: 2, calls,
      boundaries: boundaries.map(({name, status}) => ({name, status}))};
  } finally {if (owned) database.close();}
}

export async function rehearseNativePhaseProbe() {
  const {Miniflare, createFetchMock} = await import('miniflare');
  const fixtures = await preparePhaseProbeFixtures(), now = Date.now();
  const fetchMock = createFetchMock(); fetchMock.disableNetConnect();
  const runtime = new Miniflare({modules: true, scriptPath: new URL('./phase-probe-entry.mjs', import.meta.url).pathname, compatibilityDate: '2026-08-06', cf: false, host: '127.0.0.1', port: 0, fetchMock, d1Databases: {DB: 'local-phase-probe-only'}, bindings: phaseProbeEnvironment(now)});
  let report;
  try {
    const {DB: database} = await runtime.getBindings();
    report = await rehearsePhaseProbe({database, fixtures, fetchProbe: async request => runtime.dispatchFetch(request.url, {method: request.method, headers: Object.fromEntries(request.headers), body: await request.arrayBuffer()}), native: true});
    assert.ok(report.calls.every(call => Object.values(call.stages).every(stage => stage.metadataComplete === true)));
  } finally {await runtime.dispose();}
  return {...report, runtimeDisposed: true, outboundNetworkDisabled: true};
}
