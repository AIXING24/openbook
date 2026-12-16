import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {isIP} from 'node:net';
import {assemblyCloudPlan} from './version-hash-plan-06.mjs';
import {phaseDiagnosticWriteout, analyzePhaseTransfer} from './version-hash-transfer-analysis-06.mjs';

export function assemblyProbeInput(session, selected) {
  const url = new URL(session.url);
  assert.equal(url.protocol, 'https:'); assert.equal(url.username, ''); assert.equal(url.password, ''); assert.equal(url.port, ''); assert.equal(url.pathname, '/'); assert.equal(url.search, ''); assert.equal(url.hash, '');
  assert.match(url.hostname, /^gaintrace-phase-controls-06\.[a-z0-9-]+\.workers\.dev$/);
  assert.equal(session.prefix, assemblyCloudPlan.prefix); assert.match(session.validationToken, /^[a-f0-9]{64}$/);
  assert.equal(isIP(session.address), 4);
  assert.ok(['/phase-probe', '/not-phase-probe'].includes(selected.path));
  const body = typeof selected.body === 'string' ? selected.body : JSON.stringify(selected.body);
  assert.ok(Buffer.byteLength(body) <= 1025);
  assert.ok(Number.isInteger(selected.sequence) && selected.sequence >= 1 && selected.sequence <= assemblyCloudPlan.validRequests);
  assert.ok(Number.isInteger(session.readyAttempts + session.attempts) && session.readyAttempts + session.attempts >= 5 && session.readyAttempts + session.attempts <= assemblyCloudPlan.totalAttemptLimit);
  const config = 'url = ' + JSON.stringify(url.origin + selected.path) + '\n' +
    (selected.authorized ? 'header = ' + JSON.stringify('Authorization: Bearer ' + session.validationToken) + '\n' : '') +
    'header = "Content-Type: application/json"\nheader = ' + JSON.stringify('X-Probe-Sequence: ' + selected.sequence) + '\n' + 'data = ' + JSON.stringify(body) + '\n';
  return {config: config + 'header = ' + JSON.stringify('X-Run-Attempt: ' + (session.readyAttempts + session.attempts)) + '\n', hostname: url.hostname};
}

export function captureAssemblyTransfer(config, {resolve, execute = execFile} = {}) {
  let hostname;
  const seen = new Set(); let targetUrl, requestMethod;
  for (const line of config.split('\n').filter(Boolean)) {
    const entry = line.match(/^(url|header|data|request) = (.*)$/); assert.ok(entry, 'Only fixed HTTPS directives permitted');
    const value = JSON.parse(entry[2]); assert.equal(typeof value, 'string');
    if (entry[1] === 'header') {
      assert.ok(/^Authorization: Bearer [A-Za-z0-9._~+/=-]{20,4096}$/.test(value) || value === 'Content-Type: application/json' || /^Content-Type: multipart\/form-data; boundary=----formdata-undici-[0-9]{12}$/.test(value) || value === 'Accept: application/dns-json' || /^X-Probe-Sequence: ([1-9]|[12][0-9]|3[0-6])$/.test(value) || /^X-Auth-Sequence: [1-4]$/.test(value) || /^X-Run-Attempt: ([1-9]|[1-3][0-9]|4[0-4])$/.test(value));
      const name = value.split(':')[0]; assert.ok(!seen.has(name)); seen.add(name);
    } else {
      assert.ok(!seen.has(entry[1])); seen.add(entry[1]);
      if (entry[1] === 'url') {
        const url = new URL(value); targetUrl = url; hostname = url.hostname;
        assert.equal(url.protocol, 'https:'); assert.equal(url.username, ''); assert.equal(url.password, ''); assert.equal(url.port, ''); assert.equal(url.hash, '');
        if (/^gaintrace-phase-controls-06\.[a-z0-9-]+\.workers\.dev$/.test(hostname)) {assert.equal(url.search, ''); assert.ok(['/phase-probe', '/not-phase-probe', '/auth-readiness'].includes(url.pathname));}
        else if (hostname === 'api.cloudflare.com') assert.ok(/^\/client\/v4\/(?:accounts\/[a-f0-9]{32}\/|graphql$)/.test(url.pathname));
        else assert.ok(['cloudflare-dns.com', 'dns.google'].includes(hostname) && ['/dns-query', '/resolve'].includes(url.pathname));
      } else if (entry[1] === 'request') {assert.ok(['GET', 'POST', 'PUT', 'DELETE'].includes(value)); requestMethod = value;}
      else assert.ok(Buffer.byteLength(value) <= 2000000);
    }
  }
  if (requestMethod === 'PUT') assert.ok(targetUrl.hostname === 'api.cloudflare.com' && /^\/client\/v4\/accounts\/[a-f0-9]{32}\/workers\/scripts\/gaintrace-phase-controls-06(?:\/secrets)?$/.test(targetUrl.pathname));
  assert.ok(seen.has('url')); if (resolve) assert.ok(resolve.startsWith(hostname + ':443:'));
  const args = ['--disable', '--config', '-', '--silent', '--show-error', '--max-time', '30', '--proto', '=https', '--max-redirs', '0', '--write-out', phaseDiagnosticWriteout + '\n__GAINTRACE_VERSION_V1__%header{x-probe-version}\n%header{x-probe-hash-policy}\n%header{x-probe-cache-hit}'];
  if (resolve) {
    const matched = resolve.match(/^(gaintrace-phase-controls-06\.[a-z0-9-]+\.workers\.dev):443:(.+)$/);
    assert.ok(matched && isIP(matched[2]) === 4); args.push('--resolve', resolve);
  }
  return new Promise(resolveTransfer => {
    try {
      const child = execute('/usr/bin/curl', args, {encoding: 'buffer', maxBuffer: 2000000, timeout: 35000}, (error, stdout, stderr) => resolveTransfer({error: error ?? null, stdout: stdout ?? Buffer.alloc(0), stderr: stderr ?? Buffer.alloc(0)}));
      child.stdin.on('error', error => resolveTransfer({error, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0)})); child.stdin.end(config);
    } catch (error) {resolveTransfer({error, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0)});}
  });
}

export function createAssemblyTransport(session, {execute = execFile} = {}) {
  return async selected => {
    const input = assemblyProbeInput(session, selected);
    const transfer = await captureAssemblyTransfer(input.config, {resolve: input.hostname + ':443:' + session.address, execute});
    const parsed = splitVersionTransfer(transfer);
    const result = analyzePhaseTransfer(parsed.transfer, selected);
    result.versionProof = parsed.proof;
    const proof = parsed.proof;
    const valid = proof.versionHash === session.expectedVersionHash && proof.policy === selected.versionPolicy &&
      typeof proof.cacheHit === 'boolean' && (proof.policy !== 'fresh' || !proof.cacheHit);
    if (!valid && !result.diagnostics.failureCategory) {
      result.diagnostics.failureCategory = 'response-protocol'; result.diagnostics.failureStage = 'protocol';
    }
    return result;
  };
}

export function splitVersionTransfer(transfer) {
  const output = Buffer.isBuffer(transfer.stdout) ? transfer.stdout : Buffer.from(transfer.stdout ?? '');
  const marker = Buffer.from('\n__GAINTRACE_VERSION_V1__'), index = output.lastIndexOf(marker);
  const fields = index < 0 ? [] : output.subarray(index + marker.length).toString('utf8').split('\n');
  const [version, policy, hit] = fields.length === 3 ? fields : [];
  const proof = {
    versionHash: /^[a-f0-9]{64}$/.test(version ?? '') ? version : null,
    policy: assemblyCloudPlan.versionPolicies.includes(policy) ? policy : null,
    cacheHit: hit === '1' ? true : hit === '0' ? false : null
  };
  return {transfer: {...transfer, stdout: index < 0 ? output : output.subarray(0, index)}, proof};
}

export async function assemblyReadinessTransfer(session, descriptor, options = {}) {
  const url = new URL(session.url), hostname = url.hostname;
  if (!/^gaintrace-phase-controls-06\.[a-z0-9-]+\.workers\.dev$/.test(hostname)) throw Error('Fixed stage hostname required');
  if (!Number.isInteger(descriptor.sequence) || descriptor.sequence < 1 || descriptor.sequence > 4 || descriptor.path !== '/auth-readiness') throw Error('Fixed readiness slot required');
  const config = 'url = ' + JSON.stringify(url.origin + descriptor.path) + '\nrequest = "POST"\nheader = "Content-Type: application/json"\n' +
    'header = ' + JSON.stringify('Authorization: Bearer ' + session.validationToken) + '\nheader = ' + JSON.stringify('X-Auth-Sequence: ' + descriptor.sequence) +
    '\nheader = ' + JSON.stringify('X-Run-Attempt: ' + descriptor.sequence) + '\ndata = ' + JSON.stringify(JSON.stringify(descriptor.body)) + '\n';
  const raw = await captureAssemblyTransfer(config, {...options, resolve: hostname + ':443:' + session.address});
  const {transfer: parsed, proof} = splitVersionTransfer(raw);
  const output = parsed.stdout;
  const marker = Buffer.from('\n__GAINTRACE_PHASE_RESPONSE_V1__\n'), index = output.lastIndexOf(marker);
  const status = index < 0 ? null : +output.subarray(index + marker.length).toString().split('\n')[0];
  const result = analyzePhaseTransfer(parsed, {kind: 'management', expectedStatus: status ?? 200});
  if (result.diagnostics.failureCategory) {const failure = Error('Readiness transfer failed'); failure.diagnostic = result.diagnostics; throw failure;}
  const body = JSON.parse(output.subarray(0, index).toString('utf8'));
  if (body.versionHash !== proof.versionHash || proof.policy !== 'fresh' || proof.cacheHit !== false) {
    throw Error('Readiness version proof mismatch');
  }
  return {httpStatus: result.httpStatus, body};
}
