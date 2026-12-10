import assert from 'node:assert/strict';
import {runAuthCloud} from './phase-auth-cloud.mjs';
import {phaseAuthPlan as plan} from './phase-auth-plan.mjs';
import {createAuthReadinessProbe} from './phase-auth-entry.mjs';

export async function rehearseAuthCloud(scenario = 'success') {
  const original = {account_id: 'a'.repeat(32), name: 'gaintrace-batch-validation', d1_databases: [{database_id: '11111111-1111-4111-8111-111111111111'}], triggers: {crons: []}};
  const root = '/accounts/' + original.account_id, versionId = '22222222-2222-4222-8222-222222222222';
  let session, config, exists = scenario === 'existing', secret, time = 1000000, calls = 0;
  const reports = {}, deletions = [], apiPaths = [];
  const bindings = () => [...Object.entries(config.vars).map(([name, text]) => ({name, text, type: 'plain_text'})), {name: 'VALIDATION_TOKEN', type: 'secret_text'}, {name: 'AUTH_VERSION', type: 'version_metadata'}];
  const store = {files: async () => [], createPrivate: async value => {session = structuredClone(value);}, savePrivate: async value => {session = structuredClone(value);}, removePrivate: async () => {session = null;}, publish: async (name, report) => {
    if (scenario === 'report-failure' && name === 'cleanup') throw Error('private fixture'); reports[name] = structuredClone(report);
  }};
  const api = async (path, method = 'GET') => {
    apiPaths.push(path); assert.ok(!path.includes('/d1/'));
    if (path === root + '/workers/scripts') return {result: [{id: original.name}, ...(exists ? [{id: plan.workerName}] : [])]};
    if (path === root + '/workers/scripts/' + original.name + '/settings') return {result: {name: original.name}};
    if (path.endsWith('/schedules')) return {result: {schedules: []}};
    if (path === root + '/workers/scripts/' + plan.workerName + '/settings') return {result: {bindings: scenario === 'wrong-owner' ? bindings().map(binding => binding.name === 'AUTH_PROBE_RELEASE' ? {...binding, text: 'another-owner'} : binding) : bindings()}};
    if (path.endsWith('/deployments')) return {result: {deployments: [{versions: [{version_id: versionId, percentage: 100}]}]}};
    if (path === root + '/workers/subdomain') return {result: {subdomain: 'fixture'}};
    assert.equal(method, 'DELETE'); assert.equal(path, root + '/workers/scripts/' + plan.workerName); if (scenario === 'cleanup-failure') throw Error('private fixture'); exists = false; deletions.push(path); return {success: true};
  };
  const worker = createAuthReadinessProbe({clock: () => time, onEvent() {}});
  let failed = false;
  try {
    await runAuthCloud({original, api, store, clock: () => time, pause: async duration => {time += duration;}, tokenFactory: () => 'a'.repeat(64),
      operator: {deploy: async value => {config = value; exists = true; if (scenario === 'deploy-failure') throw Error('private fixture');}, secret: async value => {secret = value; if (scenario === 'expired') time += 700000;}},
      invoke: async (current, descriptor) => {
        calls++; if (scenario === 'transport') {const error = Error('private fixture'); error.diagnostic = {httpStatus: 200, curlExitCode: 92}; throw error;}
        const env = {...config.vars, VALIDATION_TOKEN: scenario === 'lag' && calls < 3 ? undefined : secret, AUTH_VERSION: {id: scenario === 'wrong-version' ? '33333333-3333-4333-8333-333333333333' : versionId}};
        const response = await worker.fetch(new Request(current.url + descriptor.path, {method: 'POST', headers: {'x-auth-sequence': String(descriptor.sequence), ...(descriptor.authorized ? {authorization: 'Bearer ' + secret} : {})}, body: JSON.stringify(descriptor.body)}), env);
        return {httpStatus: response.status, body: await response.json()};
      }});
  } catch {failed = true;}
  assert.doesNotMatch(JSON.stringify(reports), /a{64}|Bearer |private fixture/);
  return {scenario, failed, calls, workerRemoved: !exists, privateRemoved: session === null || session === undefined, reports, originalDeleted: deletions.some(path => path.endsWith(original.name)), d1ApiCalls: apiPaths.filter(path => path.includes('/d1/')).length};
}

