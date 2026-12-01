import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {pairAbPlan} from '../diagnostics/pair-ab-plan.mjs';
import {summarizePairAbCloud} from '../diagnostics/pair-ab-summary.mjs';

const path = suffix => new URL('../' + pairAbPlan.prefix + '-' + suffix + '-v0.3.6.json', import.meta.url);

test('archived cloud summary reconciles all 2032 requests and keeps CPU and scheduling gates closed', () => {
  const reports = ['checks', 'cpu', 'deployment', 'audit', 'cleanup'].map(suffix => JSON.parse(readFileSync(path(suffix), 'utf8')));
  const {summarizedAt, sources, ...summary} = JSON.parse(readFileSync(path('summary'), 'utf8'));
  assert.ok(Number.isFinite(Date.parse(summarizedAt)) && Object.keys(sources).length === 5);
  assert.deepEqual(summary, summarizePairAbCloud(...reports));
  assert.equal(summary.functionalComplete, true); assert.equal(summary.deploymentComplete, true); assert.equal(summary.isolatedDatabaseAuditComplete, true); assert.equal(summary.cleanupVerified, true);
  assert.equal(summary.clientRequests, 2032); assert.equal(summary.verifiedPairs, 1016); assert.equal(summary.sdkCallsSavedForVerifiedPairs, 175);
  for (const field of ['freeBudgetApproved', 'scheduledCompletionTested', 'cloudD1RowBytesMeasured', 'phaseCpuAttributed', 'individualInvocationCpuProven', 'coldStartsProven', 'productionChanged', 'originalCloudFailuresSuperseded']) assert.equal(summary[field], false);
  assert.equal(reports[0].sourceNetworkRequested, false); assert.equal(reports[0].syntheticOnly, true);
  assert.ok(reports[0].pairs.every(pair => pair.stages.every(stage => stage.requestBytes <= 8192)));
});

test('actual cloud evidence hashes, tested deployment sources and cleaned isolation are immutable', () => {
  const summary = JSON.parse(readFileSync(path('summary'), 'utf8'));
  for (const [suffix, hash] of Object.entries(summary.sources)) assert.equal(createHash('sha256').update(readFileSync(path(suffix))).digest('hex'), hash);
  const deployment = JSON.parse(readFileSync(path('deployment'), 'utf8'));
  for (const [file, hash] of Object.entries(deployment.sourceHashes)) assert.equal(createHash('sha256').update(readFileSync(new URL('../' + file, import.meta.url))).digest('hex'), hash, file);
  assert.ok(Date.parse(deployment.expiresAt) - Date.parse(deployment.startedAt) <= 3600000);
  assert.notEqual(deployment.targets[0].databaseId, deployment.targets[1].databaseId);
  assert.deepEqual(deployment.targets.map(target => target.name), pairAbPlan.targets.map(target => target.name));
  assert.ok(deployment.targets.every(target => target.cronCount === 0 && target.bindingsVerified));
  const cleanup = JSON.parse(readFileSync(path('cleanup'), 'utf8'));
  assert.equal(cleanup.complete, true); assert.equal(cleanup.originalSettingsUnchanged, true); assert.equal(cleanup.privateSessionRemoved, true); assert.equal(cleanup.isolatedSecretsRemovedWithWorkers, true);
  assert.equal(deployment.sourceHashes['market-evidence.mjs'], '23026240118998159573f87ac8f1d6388149892506e22a9a650bdd3c5527f822');
  assert.equal(deployment.sourceHashes['market-validation.mjs'], '434a9edb023cbf9951a69655a3a4160ff2cb3b88a923af7873ee70974f7b57af');
});
