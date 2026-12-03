import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {isIP} from 'node:net';
import {phaseRound2Plan} from './phase-round2-plan.mjs';
import {phaseDiagnosticWriteout, analyzePhaseTransfer} from './phase-transport-diagnostics.mjs';

export function round2ProbeInput(session, selected) {
  const url = new URL(session.url);
  assert.equal(url.protocol, 'https:'); assert.equal(url.username, ''); assert.equal(url.password, ''); assert.equal(url.port, ''); assert.equal(url.pathname, '/'); assert.equal(url.search, ''); assert.equal(url.hash, '');
  assert.match(url.hostname, /^gaintrace-phase-controls-02\.[a-z0-9-]+\.workers\.dev$/);
  assert.equal(session.prefix, phaseRound2Plan.prefix); assert.match(session.validationToken, /^[a-f0-9]{64}$/);
  assert.equal(isIP(session.address), 4);
  assert.ok(['/phase-probe', '/not-phase-probe'].includes(selected.path));
  const body = typeof selected.body === 'string' ? selected.body : JSON.stringify(selected.body);
  assert.ok(Buffer.byteLength(body) <= 1025);
  assert.ok(Number.isInteger(selected.sequence) && selected.sequence >= 1 && selected.sequence <= 36);
  const config = 'url = ' + JSON.stringify(url.origin + selected.path) + '\n' +
    (selected.authorized ? 'header = ' + JSON.stringify('Authorization: Bearer ' + session.validationToken) + '\n' : '') +
    'header = "Content-Type: application/json"\nheader = ' + JSON.stringify('X-Probe-Sequence: ' + selected.sequence) + '\n' + 'data = ' + JSON.stringify(body) + '\n';
  return {config, hostname: url.hostname};
}

export function captureRound2Transfer(config, {resolve, execute = execFile} = {}) {
  let hostname;
  const seen = new Set();
  for (const line of config.split('\n').filter(Boolean)) {
    const entry = line.match(/^(url|header|data|request) = (.*)$/); assert.ok(entry, 'Only fixed HTTPS directives permitted');
    const value = JSON.parse(entry[2]); assert.equal(typeof value, 'string');
    if (entry[1] === 'header') {
      assert.ok(/^Authorization: Bearer [A-Za-z0-9._~+/=-]{20,4096}$/.test(value) || value === 'Content-Type: application/json' || value === 'Accept: application/dns-json' || /^X-Probe-Sequence: ([1-9]|[12][0-9]|3[0-6])$/.test(value));
      const name = value.split(':')[0]; assert.ok(!seen.has(name)); seen.add(name);
    } else {
      assert.ok(!seen.has(entry[1])); seen.add(entry[1]);
      if (entry[1] === 'url') {
        const url = new URL(value); hostname = url.hostname;
        assert.equal(url.protocol, 'https:'); assert.equal(url.username, ''); assert.equal(url.password, ''); assert.equal(url.port, ''); assert.equal(url.hash, '');
        if (/^gaintrace-phase-controls-02\.[a-z0-9-]+\.workers\.dev$/.test(hostname)) {assert.equal(url.search, ''); assert.ok(['/phase-probe', '/not-phase-probe'].includes(url.pathname));}
        else if (hostname === 'api.cloudflare.com') assert.ok(/^\/client\/v4\/(?:accounts\/[a-f0-9]{32}\/|graphql$)/.test(url.pathname));
        else assert.ok(['cloudflare-dns.com', 'dns.google'].includes(hostname) && ['/dns-query', '/resolve'].includes(url.pathname));
      } else if (entry[1] === 'request') assert.ok(['GET', 'POST', 'DELETE'].includes(value));
      else assert.ok(Buffer.byteLength(value) <= 2000000);
    }
  }
  assert.ok(seen.has('url')); if (resolve) assert.ok(resolve.startsWith(hostname + ':443:'));
  const args = ['--disable', '--config', '-', '--silent', '--show-error', '--max-time', '30', '--proto', '=https', '--max-redirs', '0', '--write-out', phaseDiagnosticWriteout];
  if (resolve) {
    const matched = resolve.match(/^(gaintrace-phase-controls-02\.[a-z0-9-]+\.workers\.dev):443:(.+)$/);
    assert.ok(matched && isIP(matched[2]) === 4); args.push('--resolve', resolve);
  }
  return new Promise(resolveTransfer => {
    try {
      const child = execute('/usr/bin/curl', args, {encoding: 'buffer', maxBuffer: 2000000, timeout: 35000}, (error, stdout, stderr) => resolveTransfer({error: error ?? null, stdout: stdout ?? Buffer.alloc(0), stderr: stderr ?? Buffer.alloc(0)}));
      child.stdin.on('error', error => resolveTransfer({error, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0)})); child.stdin.end(config);
    } catch (error) {resolveTransfer({error, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0)});}
  });
}

export function createRound2Transport(session, {execute = execFile} = {}) {
  return async selected => {
    const input = round2ProbeInput(session, selected);
    const transfer = await captureRound2Transfer(input.config, {resolve: input.hostname + ':443:' + session.address, execute});
    return analyzePhaseTransfer(transfer, selected);
  };
}
