import assert from 'node:assert/strict';
import {isIP} from 'node:net';

export const stateAbPlan = Object.freeze({
  version: 'backend v0.3.6 state projection cloud preparation',
  prefix: 'market-upload-state-ab-01',
  sessionFile: '.state-ab-session.local.json',
  configFile: 'wrangler.state-ab.local.json',
  entry: 'diagnostics/state-ab-entry.mjs',
  schema: 'diagnostics/shard-schema.sql',
  counts: Object.freeze([5, 50, 50, 5]),
  repeatStates: 12,
  expectedRequestsPerWorker: 908,
  clientRequestLimitPerWorker: 1000,
  clientRequestLimitTotal: 2000,
  lifetimeMs: 3600000,
  targets: Object.freeze([
    Object.freeze({mode: 'baseline', name: 'gaintrace-state-baseline-01', dbName: 'gaintrace-state-baseline-db-01'}),
    Object.freeze({mode: 'state-projection', name: 'gaintrace-state-projection-01', dbName: 'gaintrace-state-projection-db-01'})
  ])
});

export function validateStateAbSession(session, now = Date.now()) {
  assert.ok(Number.isFinite(now));
  assert.equal(session?.prefix, stateAbPlan.prefix);
  const start = Date.parse(session.startedAt), expiry = Date.parse(session.expiresAt);
  assert.ok(Number.isFinite(start) && Number.isFinite(expiry) && expiry > start && expiry - start <= stateAbPlan.lifetimeMs && now >= start && now < expiry);
  assert.match(session.validationToken ?? '', /^[a-f0-9]{64}$/);
  assert.ok(Array.isArray(session.targets) && session.targets.length === 2);
  const databases = new Set();
  for (const [index, target] of session.targets.entries()) {
    const expected = stateAbPlan.targets[index];
    assert.equal(target.mode, expected.mode); assert.equal(target.name, expected.name); assert.equal(target.dbName, expected.dbName);
    assert.match(target.databaseId ?? '', /^[a-f0-9-]{36}$/);
    assert.ok(!databases.has(target.databaseId)); databases.add(target.databaseId);
    const url = new URL(target.url);
    assert.equal(url.protocol, 'https:'); assert.equal(url.username, ''); assert.equal(url.password, '');
    assert.equal(url.port, ''); assert.equal(url.pathname, '/'); assert.equal(url.search, ''); assert.equal(url.hash, '');
    assert.match(url.hostname, new RegExp('^' + expected.name + '[.][a-z0-9-]+[.]workers[.]dev$'));
    if (target.address !== undefined) assert.equal(isIP(target.address), 4);
  }
  return session;
}
