import test from 'node:test';
import assert from 'node:assert/strict';
import {captureAssemblyTransfer} from '../diagnostics/assembly-cloud-transport-05.mjs';

const base = 'https://api.cloudflare.com/client/v4/accounts/' + 'a'.repeat(32) + '/workers/scripts/';
const input = (name, type = 'application/json') => 'url = ' + JSON.stringify(base + name) + '\nrequest = "PUT"\nheader = ' +
  JSON.stringify('Content-Type: ' + type) + '\ndata = "synthetic multipart body"\n';
test('multipart upload uses stdin and strict HTTPS for only the new target', async () => {
  const config = input('gaintrace-phase-controls-05', 'multipart/form-data; boundary=----formdata-undici-123456789012');
  let called = false;
  await captureAssemblyTransfer(config, {execute(binary, args, options, callback) {
    called = true; assert.equal(binary, '/usr/bin/curl'); assert.ok(args.includes('=https'));
    assert.equal(args.includes('synthetic multipart body'), false);
    return {stdin: {on() {}, end(value) {assert.equal(value, config); callback(null, Buffer.from('{}'), Buffer.alloc(0));}}};
  }});
  assert.equal(called, true);
});
test('PUT to the original worker or another target is rejected before curl', () => {
  for (const name of ['gaintrace-batch-validation', 'gaintrace-phase-controls-04', 'gaintrace-phase-controls-05/subdomain']) {
    assert.throws(() => captureAssemblyTransfer(input(name), {execute() {throw Error('Should not execute curl');}}));
  }
});
