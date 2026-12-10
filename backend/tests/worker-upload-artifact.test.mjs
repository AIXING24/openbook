import test from 'node:test';
import assert from 'node:assert/strict';
import {inspectWorkerUpload} from '../diagnostics/worker-upload-artifact.mjs';

const boundary = '----formdata-undici-123456789012';
const config = {main: 'diagnostics/example.mjs', compatibility_date: '2026-08-06', vars: {FIXTURE: 'synthetic'}, d1_databases: [{database_id: '22222222-2222-4222-8222-222222222222'}]};
const metadata = () => ({main_module: 'example.js', compatibility_date: config.compatibility_date, bindings: [
  {name: 'FIXTURE', type: 'plain_text', text: 'synthetic'}, {name: 'DB', type: 'd1', id: config.d1_databases[0].database_id}, {name: 'AUTH_VERSION', type: 'version_metadata'}]});
function fixture(meta = metadata(), names = ['example.js']) {
  const part = (name, body) => '--' + boundary + '\r\nContent-Disposition: form-data; name="' + name + '"\r\n\r\n' + body + '\r\n';
  return Buffer.from(part('metadata', JSON.stringify(meta)) + names.map(name => part(name, 'export default {fetch(){return new Response("fixture");}};')).join('') + '--' + boundary + '--');
}

test('multipart inspection keeps exact bytes and checks expected bindings and executable module', () => {
  const bytes = fixture(), result = inspectWorkerUpload(bytes, config);
  assert.equal(result.text, bytes.toString('utf8'));
  assert.equal(result.byteLength, bytes.length);
  assert.deepEqual(result.parts, ['metadata', 'example.js']);
});
for (const [name, change] of [
  ['different database', value => value.bindings[1].id = 'other'],
  ['wrong namespace configuration', value => value.bindings[0].text = 'other'],
  ['embedded secret', value => value.bindings.push({name: 'TOKEN', type: 'secret_text', text: 'private-fixture'})],
  ['different executable', value => value.main_module = 'unknown.js'],
]) {
  test('rejects ' + name, () => {const value = metadata(); change(value); assert.throws(() => inspectWorkerUpload(fixture(value), config));});
}
test('unexpected or duplicate multipart sections cannot become an upload artifact', () => {
  assert.throws(() => inspectWorkerUpload(fixture(metadata(), ['example.js', 'private.txt']), config));
  assert.throws(() => inspectWorkerUpload(fixture(metadata(), ['example.js', 'example.js']), config));
  assert.throws(() => inspectWorkerUpload(Buffer.from('not multipart'), config));
});
