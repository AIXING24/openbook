import test from 'node:test';
import assert from 'node:assert/strict';
import {deployWorkerArtifact, setWorkerArtifactSecret} from '../diagnostics/worker-upload-artifact.mjs';

const policy = {prefix: 'market-phase-controls-05', workerName: 'gaintrace-phase-controls-05', release: 'fixture-release'};
const config = {name: policy.workerName, account_id: 'a'.repeat(32), main: 'fixture.mjs', compatibility_date: '2026-08-06',
  workers_dev: true, preview_urls: false, triggers: {crons: []}, vars: {VALIDATION_MODE: 'isolated-phase-probes-only', PHASE_PROBE_PREFIX: policy.prefix, AUTH_PROBE_RELEASE: policy.release},
  d1_databases: [{database_id: '22222222-2222-4222-8222-222222222222'}]};
function artifact() {
  const boundary = '----formdata-undici-123456789012';
  const metadata = {main_module: 'fixture.js', compatibility_date: config.compatibility_date,
    bindings: [...Object.entries(config.vars).map(([name, text]) => ({name, text, type: 'plain_text'})),
      {name: 'DB', type: 'd1', id: config.d1_databases[0].database_id}, {name: 'AUTH_VERSION', type: 'version_metadata'}]};
  const part = (name, text) => '--' + boundary + '\r\nContent-Disposition: form-data; name="' + name + '"\r\n\r\n' + text + '\r\n';
  return {text: part('metadata', JSON.stringify(metadata)) + part('fixture.js', 'export default {};') + '--' + boundary + '--'};
}
test('validated upload precedes explicit scoped subdomain configuration and secret write', async () => {
  const calls = [], build = async () => artifact();
  const api = async (path, method, body) => {calls.push({path, method, body}); return {success: true};};
  const result = await deployWorkerArtifact(config, policy, {build, api, upload: async (path, body) => {calls.push({path, method: 'PUT', multipart: body.byteLength}); return {success: true};}});
  assert.equal(result.uploadVerified, true);
  await setWorkerArtifactSecret(config, policy, 'b'.repeat(64), api);
  assert.deepEqual(calls.map(call => call.path.split('/').at(-1)), [policy.workerName, 'subdomain', 'secrets']);
  assert.deepEqual(calls[1].body, {enabled: true, previews_enabled: false});
  assert.equal(calls[2].body.name, 'VALIDATION_TOKEN');
});
test('failed upload never configures routes or treats deployment as ready', async () => {
  let routed = false;
  await assert.rejects(() => deployWorkerArtifact(config, policy, {build: async () => artifact(), upload: async () => ({success: false}), api: async () => {routed = true;}}));
  assert.equal(routed, false);
});
test('different worker or release rejects before building and sending', async () => {
  for (const changed of [{...config, name: 'gaintrace-batch-validation'}, {...config, vars: {...config.vars, AUTH_PROBE_RELEASE: 'other'}}]) {
    let built = false;
    await assert.rejects(() => deployWorkerArtifact(changed, policy, {build: async () => {built = true;}, upload: async () => {}, api: async () => {}}));
    assert.equal(built, false);
  }
});
test('routing failure and malformed secret are not silently accepted', async () => {
  await assert.rejects(() => deployWorkerArtifact(config, policy, {build: async () => artifact(), upload: async () => ({success: true}), api: async () => ({success: false})}));
  await assert.rejects(() => setWorkerArtifactSecret(config, policy, 'invalid', async () => {throw Error('Should not write secret');}));
});
