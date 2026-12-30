import assert from 'node:assert/strict';
import test from 'node:test';
import {replay} from '../diagnostics/us-eod-detached-audit.mjs';

test('independent old-snapshot audits preserve fault recovery and one write per trading day', async () => {
  for (const size of [5,15]) {
    const inline = await replay(size, 'inline');
    const detached = await replay(size, 'detached');
    assert.equal(inline.ticks, detached.ticks);
    assert.equal(inline.signature, detached.signature);
  }
});
