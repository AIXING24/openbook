import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, statSync, existsSync} from 'node:fs';
import {getCACertificates} from 'node:tls';
import {dirname} from 'node:path';
import {authoritiesFromVerifiedChain, cloudflareTrustedCommand, withCloudflareTrust} from '../scripts/with-cloudflare-trust.mjs';

const certificate = getCACertificates('bundled')[0];

test('trusted wrapper permits only the fixed probe, official login and isolated validation commands', () => {
  assert.deepEqual(cloudflareTrustedCommand('login'), ['node_modules/wrangler/bin/wrangler.js', 'login', '--browser=false', '--scopes', 'account:read', 'workers_scripts:write', 'd1:write']);
  assert.deepEqual(cloudflareTrustedCommand('validate-state-ab'), ['scripts/cloud-state-ab-control.mjs', 'all']);
  assert.deepEqual(cloudflareTrustedCommand('validate-pair-ab'), ['scripts/cloud-pair-ab-control.mjs', 'all']);
  assert.equal(cloudflareTrustedCommand('probe')[0], '--input-type=module');
  for (const command of ['deploy', 'cleanup', 'eval', '', undefined]) assert.throws(() => cloudflareTrustedCommand(command));
});
test('verified chain selection rejects unknown hosts, missing chains and a CA masquerading as the host leaf', () => {
  assert.throws(() => authoritiesFromVerifiedChain('', 'dash.cloudflare.com'));
  assert.throws(() => authoritiesFromVerifiedChain(certificate, 'other.example'));
  assert.throws(() => authoritiesFromVerifiedChain(certificate + '\n' + certificate, 'dash.cloudflare.com'));
});
test('per-process CA bundle remains private, does not mutate parent environment and is removed on success', async () => {
  const environment = {PATH: process.env.PATH, NODE_EXTRA_CA_CERTS: 'previous-local-path'}, original = {...environment};
  let bundle;
  const result = await withCloudflareTrust('probe', {loadAuthorities: async () => [certificate], environment, run: async (args, childEnvironment) => {
    bundle = childEnvironment.NODE_EXTRA_CA_CERTS;
    assert.equal(statSync(bundle).mode & 0o777, 0o600);
    assert.equal(statSync(dirname(bundle)).mode & 0o777, 0o700);
    assert.equal(readFileSync(bundle, 'utf8'), certificate + '\n');
    assert.equal(childEnvironment.NODE_TLS_REJECT_UNAUTHORIZED, undefined);
    assert.ok(!args.includes('-k') && !args.includes('--insecure'));
    assert.equal(args[0], '--input-type=module'); return 0;
  }});
  assert.equal(result, 0); assert.deepEqual(environment, original); assert.equal(existsSync(dirname(bundle)), false);
});
test('failed child removes only its temporary CA bundle; disabled verification is rejected before OS access', async () => {
  let bundle, loads = 0;
  const loadAuthorities = async () => {loads++; return [certificate];};
  await assert.rejects(withCloudflareTrust('probe', {loadAuthorities, environment: {}, run: async (args, environment) => {bundle = environment.NODE_EXTRA_CA_CERTS; throw Error('fixture failure');}}));
  assert.equal(existsSync(dirname(bundle)), false);
  await assert.rejects(withCloudflareTrust('probe', {loadAuthorities, environment: {NODE_TLS_REJECT_UNAUTHORIZED: '0'}}));
  assert.equal(loads, 1);
  await assert.rejects(withCloudflareTrust('arbitrary', {loadAuthorities})); assert.equal(loads, 1);
});
