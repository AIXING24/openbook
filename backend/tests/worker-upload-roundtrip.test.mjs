import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {buildWorkerUpload} from '../diagnostics/worker-upload-artifact.mjs';

test('official dry-run multipart binds expected D1 and survives actual curl stdin serialization byte-for-byte', async () => {
  const config = {name: 'gaintrace-local-upload-contract', main: 'diagnostics/assembly-cloud-entry.mjs', account_id: 'a'.repeat(32),
    compatibility_date: '2026-08-06', workers_dev: true, preview_urls: false,
    vars: {VALIDATION_MODE: 'isolated-phase-probes-only', PHASE_PROBE_PREFIX: 'market-phase-controls-04', AUTH_PROBE_RELEASE: 'gaintrace-assembly-query-v0.3.6-01',
      VALIDATION_STARTED_AT: new Date(1000000).toISOString(), VALIDATION_EXPIRES_AT: new Date(2800000).toISOString()},
    d1_databases: [{binding: 'DB', database_name: 'local-fixture', database_id: '22222222-2222-4222-8222-222222222222'}],
    version_metadata: {binding: 'AUTH_VERSION'}, observability: {enabled: true, head_sampling_rate: 1}, triggers: {crons: []}};
  const artifact = await buildWorkerUpload(config);
  const server = createServer((request, response) => {
    const chunks = []; request.on('data', chunk => chunks.push(chunk));
    request.on('end', () => {
      const bytes = Buffer.concat(chunks);
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length,
        method: request.method, contentType: request.headers['content-type']}));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address(); assert.equal(address.address, '127.0.0.1');
    const configText = 'url = ' + JSON.stringify('http://127.0.0.1:' + address.port + '/upload') + '\nrequest = "PUT"\nheader = ' +
      JSON.stringify('Content-Type: ' + artifact.contentType) + '\ndata = ' + JSON.stringify(artifact.text) + '\n';
    const output = await new Promise((resolve, reject) => {
      const child = execFile('/usr/bin/curl', ['--disable', '--config', '-', '--silent', '--show-error', '--max-time', '10', '--proto', '=http', '--max-redirs', '0'],
        {encoding: 'utf8', maxBuffer: 2000000, timeout: 12000}, (error, stdout) => error ? reject(error) : resolve(stdout));
      child.stdin.on('error', reject); child.stdin.end(configText);
    });
    const result = JSON.parse(output);
    assert.equal(result.sha256, artifact.sha256); assert.equal(result.bytes, artifact.byteLength);
    assert.equal(result.method, 'PUT'); assert.equal(result.contentType, artifact.contentType);
  } finally {await new Promise(resolve => server.close(resolve));}
});
