import assert from 'node:assert/strict';
import {isIP} from 'node:net';

export const pairAbPlan = Object.freeze({
  version: 'backend v0.3.6 assembly pair cloud preparation',
  prefix: 'market-upload-pair-ab-01',
  sessionFile: '.pair-ab-session.local.json',
  configFile: 'wrangler.pair-ab.local.json',
  entry: 'diagnostics/pair-ab-entry.mjs',
  schema: 'diagnostics/shard-schema.sql',
  counts: Object.freeze([5, 50, 50, 5]),
  expectedRequestsPerWorker: 1016,
  clientRequestLimitPerWorker: 1200,
  clientRequestLimitTotal: 2400,
  lifetimeMs: 3600000,
  targets: Object.freeze([
    Object.freeze({mode: 'baseline', name: 'gaintrace-pair-baseline-01', dbName: 'gaintrace-pair-baseline-db-01'}),
    Object.freeze({mode: 'assembly-pair', name: 'gaintrace-pair-read-01', dbName: 'gaintrace-pair-read-db-01'})
  ])
});

export function validatePairAbSession(session, now = Date.now()) {
  assert.ok(Number.isFinite(now));
  assert.equal(session?.prefix, pairAbPlan.prefix);
  const start = Date.parse(session.startedAt), expiry = Date.parse(session.expiresAt);
  assert.ok(Number.isFinite(start) && Number.isFinite(expiry) && expiry > start && expiry - start <= pairAbPlan.lifetimeMs && now >= start && now < expiry);
  assert.match(session.validationToken ?? '', /^[a-f0-9]{64}$/);
  assert.ok(Array.isArray(session.targets) && session.targets.length === 2);
  const databases = new Set();
  for (const [index, target] of session.targets.entries()) {
    const expected = pairAbPlan.targets[index];
    for (const field of ['mode', 'name', 'dbName']) assert.equal(target[field], expected[field]);
    assert.match(target.databaseId ?? '', /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/);
    assert.ok(!databases.has(target.databaseId)); databases.add(target.databaseId);
    const url = new URL(target.url);
    assert.equal(url.protocol, 'https:'); assert.equal(url.username, ''); assert.equal(url.password, '');
    assert.equal(url.port, ''); assert.equal(url.pathname, '/'); assert.equal(url.search, ''); assert.equal(url.hash, '');
    assert.match(url.hostname, new RegExp('^' + expected.name + '[.][a-z0-9-]+[.]workers[.]dev$'));
    if (target.address !== undefined) assert.equal(isIP(target.address), 4);
  }
  return session;
}
