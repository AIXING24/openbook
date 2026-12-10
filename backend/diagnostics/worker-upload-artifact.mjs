import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtempSync, writeFileSync, readFileSync, rmSync} from 'node:fs';
import {join, resolve, basename} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';

const execute = promisify(execFile);

export function inspectWorkerUpload(bytes, config) {
  assert.ok(Buffer.isBuffer(bytes) && bytes.length > 0 && bytes.length <= 2000000);
  const text = new TextDecoder('utf-8', {fatal: true}).decode(bytes);
  const first = text.match(/^--(----formdata-undici-[0-9]{12})\r\n/); assert.ok(first, 'Official multipart boundary required');
  const boundary = first[1], sections = text.split('--' + boundary);
  assert.equal(sections[0], ''); assert.ok(/^--\r?\n?$/.test(sections.at(-1)));
  const parts = sections.slice(1, -1).map(section => {
    assert.ok(section.startsWith('\r\n') && section.endsWith('\r\n'));
    const start = section.indexOf('\r\n\r\n'); assert.ok(start > 0);
    const headers = section.slice(2, start), name = /Content-Disposition: form-data; name="([^"]+)"/.exec(headers)?.[1];
    assert.ok(name && /^[A-Za-z0-9_.-]+$/.test(name));
    return {name, headers, body: section.slice(start + 4, -2)};
  });
  assert.equal(new Set(parts.map(part => part.name)).size, parts.length);
  const metadataPart = parts.find(part => part.name === 'metadata'); assert.ok(metadataPart);
  const metadata = JSON.parse(metadataPart.body), main = basename(config.main).replace(/\.mjs$/, '.js');
  assert.equal(metadata.main_module, main);
  assert.ok(parts.some(part => part.name === main && part.body.length > 0));
  assert.ok(parts.every(part => ['metadata', main, main + '.map'].includes(part.name)));
  assert.equal(metadata.compatibility_date, config.compatibility_date);
  assert.ok(Array.isArray(metadata.bindings));
  assert.equal(metadata.bindings.length, Object.keys(config.vars).length + 2);
  for (const [name, value] of Object.entries(config.vars)) assert.ok(metadata.bindings.some(binding => binding.type === 'plain_text' && binding.name === name && binding.text === value));
  assert.ok(metadata.bindings.some(binding => binding.type === 'd1' && binding.name === 'DB' && binding.id === config.d1_databases[0].database_id));
  assert.ok(metadata.bindings.some(binding => binding.type === 'version_metadata' && binding.name === 'AUTH_VERSION'));
  assert.equal(metadata.bindings.some(binding => binding.type === 'secret_text'), false);
  return {text, contentType: 'multipart/form-data; boundary=' + boundary, byteLength: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'), mainModule: main, parts: parts.map(part => part.name)};
}

export async function buildWorkerUpload(config, {environment = process.env, cli = './node_modules/.bin/wrangler'} = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'gaintrace-worker-upload-'));
  try {
    const source = {...config, main: resolve(config.main)}, path = join(directory, 'wrangler.json'), output = join(directory, 'worker.multipart');
    writeFileSync(path, JSON.stringify(source), {flag: 'wx', mode: 0o600});
    await execute(cli, ['deploy', '--dry-run', '--config', path, '--outfile', output], {
      env: {...environment, WRANGLER_SEND_METRICS: 'false'}, timeout: 120000, maxBuffer: 1000000});
    return inspectWorkerUpload(readFileSync(output), source);
  } finally {rmSync(directory, {recursive: true, force: true});}
}

function scopedWorkerPath(config, policy) {
  assert.match(config.account_id, /^[a-f0-9]{32}$/);
  assert.equal(config.name, policy.workerName);
  assert.match(config.name, /^gaintrace-phase-controls-[0-9]{2}$/);
  assert.equal(config.vars.PHASE_PROBE_PREFIX, policy.prefix);
  assert.equal(config.vars.AUTH_PROBE_RELEASE, policy.release);
  assert.equal(config.vars.VALIDATION_MODE, 'isolated-phase-probes-only');
  assert.equal(config.workers_dev, true); assert.equal(config.preview_urls, false);
  assert.deepEqual(config.triggers.crons, []);
  return '/accounts/' + config.account_id + '/workers/scripts/' + config.name;
}

export async function deployWorkerArtifact(config, policy, {build = buildWorkerUpload, upload, api}) {
  const path = scopedWorkerPath(config, policy), built = await build(config);
  const artifact = inspectWorkerUpload(Buffer.from(built.text), config);
  const uploaded = await upload(path, artifact); assert.equal(uploaded.success, true);
  const routed = await api(path + '/subdomain', 'POST', {enabled: true, previews_enabled: false});
  assert.equal(routed.success, true);
  return {artifactHash: artifact.sha256, artifactBytes: artifact.byteLength, parts: artifact.parts, uploadVerified: true, subdomainConfigured: true};
}

export async function setWorkerArtifactSecret(config, policy, value, api) {
  const path = scopedWorkerPath(config, policy); assert.match(value, /^[a-f0-9]{64}$/);
  const result = await api(path + '/secrets', 'PUT', {name: 'VALIDATION_TOKEN', type: 'secret_text', text: value});
  assert.equal(result.success, true);
}
