import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {localDiagnosticDatabase} from '../diagnostics/local-sqlite.mjs';
import {stateAbPlan} from '../diagnostics/state-ab-plan.mjs';
import entry from '../diagnostics/state-ab-entry.mjs';
import {runStateAbChecks} from '../scripts/run-state-ab-checks.mjs';

function modelDatabase(database) {
  function wrap(raw) {
    return {bind(...values) {return wrap(raw.bind(...values));}, all() {const result = raw.all(); return {...result, meta: {rows_read: result.results.length, rows_written: 0, duration: 0}};}, run() {const result = raw.run(); return {...result, meta: {...result.meta, rows_read: 0, rows_written: result.meta.changes, duration: 0}};}};
  }
  return {prepare(sql) {return wrap(database.prepare(sql));}, batch: database.batch.bind(database)};
}

test('socket-free SQLite rehearsal verifies 1816 actual algorithm requests, with explicitly modelled metadata', async () => {
  const databases = new Map(), now = Date.now(), token = 'b'.repeat(64), log = console.log;
  try {
    console.log = () => {};
    for (const target of stateAbPlan.targets) {
      const raw = localDiagnosticDatabase(); databases.set(target.mode, raw);
      raw.exec(readFileSync(new URL('../diagnostics/shard-schema.sql', import.meta.url), 'utf8'));
    }
    const report = await runStateAbChecks({call: async (mode, body, sequence, authorized) => {
      const request = new Request('https://fixture.invalid/local-upload', {method: 'POST', headers: {'x-validation-sequence': String(sequence), ...(authorized ? {authorization: 'Bearer ' + token} : {})}, body: JSON.stringify(body)});
      const response = await entry.fetch(request, {DB: modelDatabase(databases.get(mode)), STATE_AB_VALIDATION: 'isolated-state-projection-only', STATE_AB_MODE: mode, VALIDATION_MODE: 'isolated-upload-only', VALIDATION_TOKEN: token, VALIDATION_STARTED_AT: new Date(now - 1000).toISOString(), VALIDATION_EXPIRES_AT: new Date(now + 900000).toISOString()});
      return {httpStatus: response.status, payload: await response.json(), database: response.headers.has('x-validation-db') ? JSON.parse(response.headers.get('x-validation-db')) : null, sequence: response.headers.has('x-validation-sequence') ? Number(response.headers.get('x-validation-sequence')) : null};
    }});
    assert.equal(report.complete, true); assert.equal(report.pairs.length, 908); assert.equal(report.attempts.length, 1816);
    assert.equal(report.runs.length, 5); assert.ok(report.runs.every(run => run.referenceMatches));
    assert.equal(report.pairs.filter(pair => pair.label === 'repeat-state-normal').length, 12);
    assert.equal(report.pairs.filter(pair => pair.label === 'repeat-state-padded').length, 12);
    assert.equal(report.boundaries.length, 4);
    for (const [index, pair] of report.pairs.entries()) assert.deepEqual(pair.executionOrder, index % 2 ? ['state-projection', 'baseline'] : ['baseline', 'state-projection']);
    for (const database of databases.values()) assert.equal(database.prepare("SELECT count(*) count FROM sqlite_master WHERE type='table' AND name LIKE 'gt_%'").first().count, 0);
    const sources = {};
    for (const path of ['diagnostics/state-ab-entry.mjs', 'diagnostics/state-ab-plan.mjs', 'scripts/run-state-ab-checks.mjs', 'tests/market-state-ab.test.mjs', 'tests/market-state-ab-workerd.test.mjs', 'tests/market-state-ab-sqlite.test.mjs', 'market-evidence.mjs', 'market-validation.mjs']) sources[path] = createHash('sha256').update(readFileSync(new URL('../' + path, import.meta.url))).digest('hex');
    const output = {version: 'backend v0.3.6 state AB socket-free local preparation', checkedAt: new Date().toISOString(), complete: true, syntheticOnly: true, runtime: 'Node SQLite and direct Request/Response, no sockets', nativeWorkerdExecuted: false, cloudRequests: 0, cloudCpuMeasured: false, realD1MetadataMeasured: false, modelledMetadataUsedOnlyForProtocolChecks: true, freeBudgetApproved: false, scheduledCompletionTested: false, productionChanged: false, sourceHashes: sources, pairs: report.pairs.length, dispatches: report.attempts.length, completedRunsPerMode: report.runs.length, boundaries: report.boundaries.length, repeatedStatesPerSample: stateAbPlan.repeatStates, originalAlgorithmResultsMatch: report.runs.every(run => run.referenceMatches), productionTablesAbsent: true, nativeApprovalUnavailable: true, deployed: false, githubPushCompleted: false};
    writeFileSync(new URL('../market-state-ab-preparation-local-v0.3.6.json', import.meta.url), JSON.stringify(output, null, 2) + '\n');
  } finally {console.log = log; for (const database of databases.values()) database.close();}
});
