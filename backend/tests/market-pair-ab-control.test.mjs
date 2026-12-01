import test from 'node:test';
import assert from 'node:assert/strict';
import {pairAbPlan} from '../diagnostics/pair-ab-plan.mjs';
import {assertPairAbNamespaceFresh} from '../diagnostics/pair-ab-control.mjs';
import {assertPairAbOriginal, assertFreshPairAbResources, assertOwnedPairAbSession, pairAbConfig, assertPairAbBindings, summarizePairAbCpu} from '../diagnostics/pair-ab-control.mjs';

const original = {account_id: 'a'.repeat(32), name: 'gaintrace-batch-validation', triggers: {crons: []}, d1_databases: [{database_id: '00000000-0000-0000-0000-000000000099'}]};
const schedules = {result: {schedules: []}};
test('namespace freshness refuses every prior report including DNS and partial cleanup', () => {
  assertPairAbNamespaceFresh(['market-upload-state-ab-01-checks-v0.3.6.json', 'market-pair-ab-preparation-local-v0.3.6.json']);
  for (const file of [pairAbPlan.sessionFile, pairAbPlan.configFile, pairAbPlan.prefix + '-dns-partial.json', pairAbPlan.prefix + '-failure-v0.3.6.json']) assert.throws(() => assertPairAbNamespaceFresh([file]));
});
function session() {
  return {prefix: pairAbPlan.prefix, account: original.account_id, originalSettingsHash: 'c'.repeat(64), startedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60000).toISOString(), targets: pairAbPlan.targets.map((target, index) => ({...target, databaseId: '00000000-0000-0000-0000-' + String(index + 1).padStart(12, '0'), databaseCreationAttempted: true, workerCreationAttempted: true}))};
}
test('fresh preflight rejects used names, nonempty cron and unexpected original target', () => {
  const inventory = {workers: [{id: original.name}], databases: []};
  assertFreshPairAbResources(original, inventory, schedules);
  assert.throws(() => assertPairAbOriginal({...original, name: 'gaintrace-market-validation'}));
  assert.throws(() => assertFreshPairAbResources(original, {workers: [], databases: []}, schedules));
  assert.throws(() => assertFreshPairAbResources(original, inventory, {result: {schedules: [{cron: '* * * * *'}]}}));
  for (const target of pairAbPlan.targets) {
    assert.throws(() => assertFreshPairAbResources(original, {...inventory, workers: [...inventory.workers, {id: target.name}]}, schedules));
    assert.throws(() => assertFreshPairAbResources(original, {...inventory, databases: [{name: target.dbName}]}, schedules));
  }
});
test('cleanup ownership validates IDs without requiring an unexpired session', () => {
  const owned = session(); owned.expiresAt = '2020-01-01T00:00:00.000Z';
  assert.equal(assertOwnedPairAbSession(original, owned), owned);
  for (const mutate of [value => value.account = 'b'.repeat(32), value => value.targets[0].name = original.name,
    value => value.targets[0].databaseId = original.d1_databases[0].database_id,
    value => value.targets[1].databaseId = value.targets[0].databaseId,
    value => value.targets[0].databaseCreationAttempted = false]) {
    const current = session(); mutate(current); assert.throws(() => assertOwnedPairAbSession(original, current));
  }
  const partial = session(); partial.targets[1].databaseId = null; partial.targets[1].workerCreationAttempted = false;
  assertOwnedPairAbSession(original, partial);
});
test('configuration and final bindings isolate mode, diagnostic entry, database and secret', () => {
  const owned = session();
  for (const target of owned.targets) {
    const config = pairAbConfig(original, owned, target);
    assert.equal(config.main, pairAbPlan.entry); assert.deepEqual(config.triggers.crons, []);
    assert.equal(config.vars.PAIR_AB_MODE, target.mode); assert.equal(config.vars.VALIDATION_TOKEN, undefined);
    assert.equal(config.limits, undefined); assert.equal(config.queues, undefined); assert.equal(config.kv_namespaces, undefined);
    const bindings = [...Object.entries(config.vars).map(([name, text]) => ({name, text, type: 'plain_text'})), {name: 'DB', type: 'd1', id: target.databaseId}, {name: 'VALIDATION_TOKEN', type: 'secret_text'}];
    assertPairAbBindings(config, {result: {bindings}}, schedules);
    assert.throws(() => assertPairAbBindings(config, {result: {bindings: [...bindings, {name: 'MASSIVE_KEY', type: 'secret_text'}]}}, schedules));
    const wrong = structuredClone(bindings); wrong.find(binding => binding.name === 'PAIR_AB_MODE').text = 'assembly-read';
    assert.throws(() => assertPairAbBindings(config, {result: {bindings: wrong}}, schedules));
    assert.throws(() => assertPairAbBindings(config, {result: {bindings}}, {result: {schedules: [{cron: '* * * * *'}]}}));
  }
});
test('official CPU preserves missing counts and peaks without claiming per-call attribution or free approval', () => {
  const checks = {complete: true, attempts: pairAbPlan.targets.flatMap(target => Array.from({length: 2}, () => ({mode: target.mode})))};
  const conditions = pairAbPlan.targets.map((target, index) => ({mode: target.mode, scriptName: target.name, expectedClientRequests: 2, buckets: [{sum: {requests: index ? 1 : 2, errors: 0, subrequests: 0}, max: {cpuTime: index ? 4000 : 16320}}]}));
  const result = summarizePairAbCpu(checks, conditions);
  assert.equal(result.conditions[0].observation.maxCpuMs, 16.32); assert.equal(result.anyPeakObserved, true);
  assert.equal(result.conditions[1].observation.status, 'inconclusive'); assert.equal(result.allCountsMatched, false);
  for (const field of ['individualInvocationCpuProven', 'coldStartsProven', 'freeBudgetApproved', 'phaseAttributionProven']) assert.equal(result[field], false);
  assert.throws(() => summarizePairAbCpu(checks, [...conditions].reverse()));
  assert.throws(() => summarizePairAbCpu(checks, conditions.map(condition => ({...condition, expectedClientRequests: 3}))));
});
