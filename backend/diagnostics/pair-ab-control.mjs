import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {pairAbPlan} from './pair-ab-plan.mjs';
import {assessCpuObservation} from '../market-cpu-repeat.mjs';

export const pairAbVersion = 'backend v0.3.6 isolated assembly pair cloud';
export const pairAbHash = value => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');

export function assertPairAbNamespaceFresh(files) {
  assert.ok(Array.isArray(files));
  assert.ok(!files.some(file => file.startsWith(pairAbPlan.prefix + '-')));
  assert.ok(!files.includes(pairAbPlan.sessionFile) && !files.includes(pairAbPlan.configFile));
}

export function assertPairAbOriginal(original) {
  assert.match(original?.account_id ?? '', /^[a-f0-9]{32}$/);
  assert.equal(original.name, 'gaintrace-batch-validation');
  assert.ok(Array.isArray(original.d1_databases) && original.d1_databases.length > 0);
  assert.ok(original.d1_databases.every(binding => /^[a-f0-9-]{36}$/.test(binding.database_id ?? '')));
  assert.ok(Array.isArray(original.triggers?.crons) && original.triggers.crons.length === 0);
  return original;
}

export function assertFreshPairAbResources(original, listed, schedules) {
  assertPairAbOriginal(original);
  assert.ok(Array.isArray(listed.workers) && Array.isArray(listed.databases));
  assert.ok(listed.workers.some(worker => worker.id === original.name));
  assert.deepEqual(schedules?.result?.schedules, []);
  for (const target of pairAbPlan.targets) {
    assert.ok(!listed.workers.some(worker => worker.id === target.name));
    assert.ok(!listed.databases.some(database => database.name === target.dbName));
  }
}

export function assertOwnedPairAbSession(original, session) {
  assertPairAbOriginal(original);
  assert.equal(session?.prefix, pairAbPlan.prefix);
  assert.equal(session.account, original.account_id);
  assert.match(session.originalSettingsHash ?? '', /^[a-f0-9]{64}$/);
  assert.ok(Array.isArray(session.targets) && session.targets.length === 2);
  const ids = new Set();
  for (const [index, target] of session.targets.entries()) {
    const expected = pairAbPlan.targets[index];
    for (const field of ['mode', 'name', 'dbName']) assert.equal(target[field], expected[field]);
    assert.equal(typeof target.databaseCreationAttempted, 'boolean');
    assert.equal(typeof target.workerCreationAttempted, 'boolean');
    if (target.databaseId !== null) {
      assert.match(target.databaseId, /^[a-f0-9-]{36}$/);
      assert.ok(!ids.has(target.databaseId)); ids.add(target.databaseId);
      assert.ok(!original.d1_databases.some(binding => binding.database_id === target.databaseId));
      assert.equal(target.databaseCreationAttempted, true);
    }
    if (target.workerCreationAttempted) assert.ok(target.databaseId);
  }
  return session;
}

export function pairAbConfig(original, session, target) {
  assertOwnedPairAbSession(original, session);
  assert.ok(session.targets.includes(target) && target.databaseId);
  return {name: target.name, main: pairAbPlan.entry, account_id: original.account_id,
    compatibility_date: '2026-08-06', workers_dev: true, preview_urls: false,
    vars: {VALIDATION_MODE: 'isolated-upload-only', VALIDATION_STARTED_AT: session.startedAt,
      VALIDATION_EXPIRES_AT: session.expiresAt, PAIR_AB_VALIDATION: 'isolated-assembly-pair-only', PAIR_AB_MODE: target.mode},
    d1_databases: [{binding: 'DB', database_name: target.dbName, database_id: target.databaseId}],
    observability: {enabled: true, head_sampling_rate: 1}, triggers: {crons: []}};
}

export function assertPairAbBindings(config, settings, schedules) {
  const bindings = settings?.result?.bindings;
  assert.equal(bindings?.length, Object.keys(config.vars).length + 2);
  for (const [name, value] of Object.entries(config.vars)) assert.ok(bindings.some(binding => binding.name === name && binding.type === 'plain_text' && binding.text === value));
  assert.ok(bindings.some(binding => binding.name === 'DB' && binding.type === 'd1' && binding.id === config.d1_databases[0].database_id));
  assert.ok(bindings.some(binding => binding.name === 'VALIDATION_TOKEN' && binding.type === 'secret_text'));
  assert.deepEqual(schedules?.result?.schedules, []);
}

export function summarizePairAbCpu(checks, conditions) {
  assert.ok(Array.isArray(checks.attempts) && checks.attempts.length <= pairAbPlan.clientRequestLimitTotal);
  assert.equal(conditions.length, 2);
  const groups = conditions.map((condition, index) => {
    const target = pairAbPlan.targets[index];
    assert.equal(condition.mode, target.mode); assert.equal(condition.scriptName, target.name);
    const attempts = checks.attempts.filter(attempt => attempt.mode === target.mode);
    assert.equal(condition.expectedClientRequests, attempts.length);
    return {...condition, observation: attempts.length ? assessCpuObservation(condition) : {status: 'inconclusive', observedRequests: 0, countsMatched: false, maxCpuMs: null}};
  });
  return {version: pairAbVersion, conditions: groups,
    units: 'Official GraphQL CPU microseconds converted to milliseconds; not client wall time or D1 SQL duration',
    completeClientFlow: checks.complete === true,
    allCountsMatched: groups.every(group => group.observation.countsMatched),
    anyPeakObserved: groups.some(group => group.observation.status === 'peak-reproduced'),
    individualInvocationCpuProven: false, coldStartsProven: false, freeBudgetApproved: false,
    phaseAttributionProven: false, productionChanged: false};
}
