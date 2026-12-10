import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {existsSync, readFileSync, writeFileSync, readdirSync, unlinkSync, lstatSync, mkdtempSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
import {isIP} from 'node:net';
import {setTimeout as pause} from 'node:timers/promises';
import {phaseAuthPlan as plan} from '../diagnostics/phase-auth-plan.mjs';
import {runAuthCloud, assertAuthCloudSession} from '../diagnostics/phase-auth-cloud.mjs';
import {loadCloudflareAuthorities} from './with-cloudflare-trust.mjs';
import {assertPairAbOriginal} from '../diagnostics/pair-ab-control.mjs';

const execute = promisify(execFile), sessionPath = '.auth-readiness-session.local.json', configPath = '.auth-readiness-config.local.json';
const marker = '\n__GAINTRACE_AUTH_TRANSFER_V1__\n';
export async function runAuthReadinessCloud(command, confirmation) {
  assert.ok(['all', 'cleanup'].includes(command)); assert.equal(confirmation, '--confirm-scope=' + plan.prefix);
  const original = assertPairAbOriginal(JSON.parse(readFileSync('wrangler.local.json')));
  const sourceNames = ['diagnostics/phase-auth-plan.mjs', 'diagnostics/phase-auth-status.mjs', 'diagnostics/phase-auth-entry.mjs', 'diagnostics/phase-auth-client.mjs', 'diagnostics/phase-auth-cloud.mjs', 'scripts/cloud-auth-readiness.mjs'];
  const sourceHashes = Object.fromEntries(sourceNames.map(name => [name, createHash('sha256').update(readFileSync(name)).digest('hex')]));
  let token, environment, temporary;
  const recoveryTag = command === 'cleanup' ? 'recovery-' + Date.now() + '-' : '';
  const written = new Set();
  const verifyPrivate = () => {
    const info = lstatSync(sessionPath); assert.ok(info.isFile() && !info.isSymbolicLink() && (info.mode & 0o777) === 0o600);
    const current = JSON.parse(readFileSync(sessionPath)); assertAuthCloudSession(original, current); return current;
  };
  const store = {
    files: async () => readdirSync('.'),
    publish: async (suffix, report) => {
      const name = plan.prefix + '-' + recoveryTag + suffix + '-v0.3.6.json';
      writeFileSync(name, JSON.stringify({...report, sourceHashes}, null, 2) + '\n', {flag: written.has(name) ? 'w' : 'wx'}); written.add(name);
      console.log(JSON.stringify({stage: suffix, complete: report.complete ?? null, ready: report.ready ?? null, attempts: report.attempts?.length ?? report.attempts ?? null}));
    },
    createPrivate: async session => writeFileSync(sessionPath, JSON.stringify(session), {flag: 'wx', mode: 0o600}),
    savePrivate: async session => {const current = verifyPrivate(); assert.equal(current.validationToken, session.validationToken); assert.equal(current.startedAt, session.startedAt); assert.equal(current.expiresAt, session.expiresAt); assert.ok(session.attempts >= current.attempts); writeFileSync(sessionPath, JSON.stringify(session), {mode: 0o600});},
    removePrivate: async session => {
      const current = verifyPrivate(); assert.equal(current.validationToken, session.validationToken);
      for (const name of [configPath, sessionPath]) if (existsSync(name)) unlinkSync(name);
    },
  };
  async function transfer(url, method, bearer, body, sequence, address) {
    const parsed = new URL(url); assert.equal(parsed.protocol, 'https:'); assert.equal(parsed.username, ''); assert.equal(parsed.password, ''); assert.equal(parsed.port, ''); assert.equal(parsed.hash, '');
    if (parsed.hostname === 'api.cloudflare.com') assert.ok(parsed.pathname.startsWith('/client/v4/accounts/' + original.account_id + '/'));
    else if (['cloudflare-dns.com', 'dns.google'].includes(parsed.hostname)) {assert.ok(['/dns-query', '/resolve'].includes(parsed.pathname)); assert.equal(bearer, undefined);}
    else {assert.match(parsed.hostname, /^gaintrace-auth-readiness-01\.[a-z0-9-]+\.workers\.dev$/); assert.ok([plan.path, '/not-auth-readiness'].includes(parsed.pathname)); assert.equal(parsed.search, '');}
    assert.ok(['GET', 'POST', 'DELETE'].includes(method));
    if (bearer !== undefined) assert.match(bearer, /^[A-Za-z0-9._~+/=-]{20,4096}$/);
    const dnsRequest = ['cloudflare-dns.com', 'dns.google'].includes(parsed.hostname);
    const config = 'url = ' + JSON.stringify(url) + '\nrequest = ' + JSON.stringify(method) + '\n' + (dnsRequest ? 'header = "Accept: application/dns-json"\n' : 'header = "Content-Type: application/json"\n') +
      (bearer ? 'header = ' + JSON.stringify('Authorization: Bearer ' + bearer) + '\n' : '') +
      (sequence ? 'header = ' + JSON.stringify('X-Auth-Sequence: ' + sequence) + '\n' : '') +
      (body ? 'data = ' + JSON.stringify(JSON.stringify(body)) + '\n' : '');
    const args = ['--disable', '--config', '-', '--silent', '--show-error', '--max-time', '30', '--proto', '=https', '--max-redirs', '0', '--write-out', marker + '%{http_code}\n'];
    if (address) {assert.match(parsed.hostname, /^gaintrace-auth-readiness-01\.[a-z0-9-]+\.workers\.dev$/); assert.equal(isIP(address), 4); args.push('--resolve', parsed.hostname + ':443:' + address);}
    const result = await new Promise(resolve => {
      const child = execFile('/usr/bin/curl', args, {encoding: 'buffer', timeout: 35000, maxBuffer: 2000000}, (error, stdout) => resolve({error, stdout: stdout ?? Buffer.alloc(0)}));
      child.stdin.on('error', error => resolve({error, stdout: Buffer.alloc(0)})); child.stdin.end(config);
    });
    const index = result.stdout.lastIndexOf(Buffer.from(marker));
    const httpStatus = index < 0 ? null : +result.stdout.subarray(index + Buffer.byteLength(marker)).toString().trim();
    if (result.error || !Number.isInteger(httpStatus) || httpStatus < 100 || httpStatus > 599) {
      const failure = Error('Auth transport incomplete'); failure.diagnostic = {httpStatus: Number.isInteger(httpStatus) ? httpStatus : null, curlExitCode: Number.isInteger(result.error?.code) ? result.error.code : null}; throw failure;
    }
    let decoded;
    try {decoded = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(result.stdout.subarray(0, index)));} catch {}
    return {httpStatus, body: decoded};
  }
  const api = async (path, method = 'GET') => {
    assert.ok(path.startsWith('/accounts/' + original.account_id + '/'));
    const result = await transfer('https://api.cloudflare.com/client/v4' + path, method, token);
    assert.ok(result.httpStatus >= 200 && result.httpStatus < 300 && result.body?.success === true); return result.body;
  };
  const operator = {
    deploy: async config => {writeFileSync(configPath, JSON.stringify(config), {flag: 'wx', mode: 0o600}); await execute('./node_modules/.bin/wrangler', ['deploy', '--config', configPath], {env: environment, timeout: 120000, maxBuffer: 1000000});},
    secret: async secret => new Promise((resolve, reject) => {
      const child = execFile('./node_modules/.bin/wrangler', ['secret', 'bulk', '--config', configPath], {env: environment, timeout: 120000, maxBuffer: 1000000}, error => error ? reject(Error('Secret operation failed; raw output withheld')) : resolve());
      child.stdin.on('error', () => reject(Error('Secret input failed'))); child.stdin.end(JSON.stringify({VALIDATION_TOKEN: secret}));
    }),
  };
  async function resolveWorker(session) {
    const hostname = new URL(session.url).hostname;
    for (const base of ['https://cloudflare-dns.com/dns-query?name=', 'https://dns.google/resolve?name=']) {
      const response = await transfer(base + encodeURIComponent(hostname) + '&type=A', 'GET');
      const address = response.body?.Answer?.find(answer => answer.type === 1 && answer.name.replace(/\.$/, '') === hostname && isIP(answer.data) === 4)?.data;
      if (response.httpStatus === 200 && response.body?.Status === 0 && address) {session.address = address; await store.savePrivate(session); return;}
    }
    throw Error('Worker address not ready; no probe retry');
  }
  try {
    assert.notEqual(process.env.NODE_TLS_REJECT_UNAUTHORIZED, '0');
    temporary = mkdtempSync(join(tmpdir(), 'gaintrace-auth-ca-')); const bundle = join(temporary, 'verified-ca.pem');
    writeFileSync(bundle, (await loadCloudflareAuthorities()).join('\n'), {flag: 'wx', mode: 0o600}); environment = {...process.env, NODE_EXTRA_CA_CERTS: bundle, WRANGLER_SEND_METRICS: 'false'};
    const credentials = await execute('./node_modules/.bin/wrangler', ['auth', 'token', '--json', '--config', 'wrangler.local.json'], {env: environment, timeout: 30000, maxBuffer: 100000});
    token = JSON.parse(credentials.stdout).token;
    await runAuthCloud({original, api, operator, store, pause, invoke: async (session, descriptor) => {if (!session.address) await resolveWorker(session); return transfer(session.url + descriptor.path, 'POST', descriptor.authorized ? session.validationToken : undefined, descriptor.body, descriptor.sequence, session.address);},
      ...(command === 'cleanup' ? {recoverySession: verifyPrivate()} : {})});
  } finally {if (temporary) rmSync(temporary, {recursive: true, force: true});}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {assert.equal(process.argv.length, 4); await runAuthReadinessCloud(process.argv[2], process.argv[3]);}
  catch {console.error('Auth cloud validation incomplete; raw credentials withheld. Check cleanup record; do not rerun a consumed namespace.'); process.exitCode = 1;}
}
