import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {probeEvidenceGate, gateVariants, gateOutcome} from '../diagnostics/evidence-gate.mjs';
import {gateCases} from '../diagnostics/gate-cases.mjs';
import {mockMarketEvidence} from '../market-validation.mjs';

test('diagnostic candidates preserve all results, issue order, errors and inputs across fixed and seeded cases', () => {
  for (const {name, input} of gateCases()) {
    const original = structuredClone(input), expected = gateOutcome(input, 'reference');
    for (const variant of gateVariants.slice(1)) {
      assert.deepEqual(gateOutcome(input, variant), expected, name + '/' + variant);
      assert.deepEqual(input, original, name + '/' + variant + '/mutation');
    }
  }
});

test('per-request caches reduce repeated parsing without dropping any guard or changing the four close keys', () => {
  for (const count of [5, 50]) {
    const input = mockMarketEvidence(count), results = new Map();
    for (const variant of gateVariants.slice(1)) {
      const metrics = {};
      assert.equal(probeEvidenceGate(input, variant, metrics).status, 'verified-candidate');
      assert.equal(metrics.closeResolutions, 4);
      results.set(variant, metrics);
    }
    const mirror = results.get('mirror'), urls = results.get('url-cache'), dates = results.get('date-cache'), index = results.get('lookup-index');
    assert.equal(mirror.urlChecks, 3 * count + 1);
    assert.equal(mirror.urlParses, mirror.urlChecks);
    assert.equal(urls.urlChecks, mirror.urlChecks);
    assert.equal(urls.urlParses, 4);
    assert.equal(mirror.dateChecks, 4 * count + 2);
    assert.equal(dates.dateChecks, mirror.dateChecks);
    assert.equal(dates.dateParses, 2);
    assert.equal(mirror.scanRows, 8 * count + 2 * count * count);
    assert.equal(index.scanRows, 8);
    assert.equal(index.indexRows, 2 * count + 8);
    assert.equal(urls.dateParses, mirror.dateParses);
    assert.equal(dates.urlParses, mirror.urlParses);
    assert.equal(index.urlParses, mirror.urlParses);
  }
});

test('cache lifetime never crosses requests or carries approval decisions forward', () => {
  for (const variant of ['url-cache', 'date-cache']) {
    const input = mockMarketEvidence(5);
    assert.equal(probeEvidenceGate(input, variant).status, 'verified-candidate');
    input.prices[0].sourceUrl = 'http://fixture.invalid/price';
    assert.equal(probeEvidenceGate(input, variant).status, 'pending');
    const restored = mockMarketEvidence(5);
    restored.approvedProviders['isolated-fixture'] = false;
    assert.equal(probeEvidenceGate(restored, variant).status, 'pending');
  }
});

test('diagnostic helpers do not replace original candidate source or accept arbitrary variants', () => {
  assert.throws(() => probeEvidenceGate(mockMarketEvidence(5), 'combined'));
  assert.equal(createHash('sha256').update(readFileSync(new URL('../market-validation.mjs', import.meta.url))).digest('hex'), '434a9edb023cbf9951a69655a3a4160ff2cb3b88a923af7873ee70974f7b57af');
});
