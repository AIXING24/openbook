import assert from 'node:assert/strict';
import {execFile, spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {X509Certificate} from 'node:crypto';
import {getCACertificates} from 'node:tls';
import {mkdtempSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

const execute = promisify(execFile);
const cloudflareHosts = ['dash.cloudflare.com', 'api.cloudflare.com'];

export function authoritiesFromVerifiedChain(text, hostname) {
  assert.ok(cloudflareHosts.includes(hostname));
  const blocks = text.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) ?? [];
  assert.ok(blocks.length >= 2 && blocks.length <= 8);
  const certificates = blocks.map(block => new X509Certificate(block));
  assert.equal(certificates[0].ca, false);
  assert.ok(certificates[0].checkHost(hostname));
  const root = certificates.at(-1);
  assert.ok(root.ca && root.subject === root.issuer && root.verify(root.publicKey));
  for (let index = 0; index < certificates.length - 1; index++) {
    const certificate = certificates[index], issuer = certificates[index + 1];
    assert.ok(issuer.ca && certificate.checkIssued(issuer) && certificate.verify(issuer.publicKey));
  }
  return blocks.slice(1);
}

export async function loadCloudflareAuthorities() {
  const authorities = getCACertificates('system').filter(block => new X509Certificate(block).ca);
  for (const hostname of cloudflareHosts) {
    const result = await execute('/usr/bin/security', ['verify-cert', '-p', 'ssl', '-s', hostname, '-P', 'https://' + hostname + '/'], {timeout: 25000, maxBuffer: 200000});
    authorities.push(...authoritiesFromVerifiedChain(result.stdout, hostname));
  }
  const unique = new Map(authorities.map(block => [new X509Certificate(block).fingerprint256, block]));
  assert.ok(unique.size > 0 && unique.size <= 200);
  return [...unique.values()];
}

export function cloudflareTrustedCommand(command) {
  if (command === 'login') return ['node_modules/wrangler/bin/wrangler.js', 'login', '--browser=false', '--scopes', 'account:read', 'workers_scripts:write', 'd1:write'];
  if (command === 'validate-state-ab') return ['scripts/cloud-state-ab-control.mjs', 'all'];
  if (command === 'validate-pair-ab') return ['scripts/cloud-pair-ab-control.mjs', 'all'];
  assert.equal(command, 'probe');
  const probe = 'for (const [hostname,path] of [["dash.cloudflare.com","/oauth2/token"],["api.cloudflare.com","/client/v4"]]) { try { const response = await fetch("https://" + hostname + path, {redirect:"manual",signal:AbortSignal.timeout(12000)}); console.log(JSON.stringify({hostname,tlsVerified:true,httpStatus:response.status})); await response.body?.cancel(); } catch(error) { console.log(JSON.stringify({hostname,tlsVerified:false,errorCode:error.cause?.code??error.name})); process.exitCode=1; } }';
  return ['--input-type=module', '-e', probe];
}

async function runChild(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {env, stdio: 'inherit'});
    child.once('error', () => reject(Error('Trusted Cloudflare child unavailable')));
    child.once('exit', (code, signal) => signal ? reject(Error('Trusted Cloudflare child interrupted')) : resolve(code));
  });
}

export async function withCloudflareTrust(command, {loadAuthorities = loadCloudflareAuthorities, run = runChild, environment = process.env, temporaryRoot = tmpdir()} = {}) {
  const args = cloudflareTrustedCommand(command);
  assert.notEqual(environment.NODE_TLS_REJECT_UNAUTHORIZED, '0');
  const authorities = await loadAuthorities();
  assert.ok(authorities.length > 0 && authorities.every(block => new X509Certificate(block).ca));
  const directory = mkdtempSync(join(temporaryRoot, 'gaintrace-cloudflare-trust-'));
  try {
    const bundle = join(directory, 'verified-ca.pem');
    writeFileSync(bundle, authorities.join('\n') + '\n', {flag: 'wx', mode: 0o600});
    const code = await run(args, {...environment, NODE_EXTRA_CA_CERTS: bundle});
    assert.ok(Number.isInteger(code) && code >= 0 && code <= 255);
    return code;
  } finally {rmSync(directory, {recursive: true, force: true});}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    assert.equal(process.argv.length, 3);
    process.exitCode = await withCloudflareTrust(process.argv[2]);
  } catch {
    console.error('Cloudflare trusted-process setup incomplete; no TLS bypass, trust-store changes, raw certificates or credentials disclosed.');
    process.exitCode = 1;
  }
}
