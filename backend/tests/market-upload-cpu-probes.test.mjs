import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import probes, {probeModes, probeOperation, smallProbeText, largeProbeText, probeGate} from '../diagnostics/upload-cpu-probes.mjs';
import {marketCloseAt} from '../market-evidence.mjs';

test('fixed CPU probes independently vary JSON, D1 call count, volume, batch writes and metering', async () => {
  for (const mode of probeModes) {
    let reads = 0, writes = 0;
    function query(key = 'small') {return {bind(value) {return query(value);}, async first() {reads++; return {payload: key === 'large' ? largeProbeText : smallProbeText};}, async all() {reads++; return {results: [{payload: key === 'large' ? largeProbeText : smallProbeText}], meta: {rows_read: 1, rows_written: 0, duration: 0}};}};}
    const database = {prepare: () => query(), batch: async queries => {writes += queries.length; return queries.map(() => ({meta: {rows_read: 1, rows_written: 1}}));}};
    const result = await probeOperation(mode, database);
    assert.equal(result.checked, true);
    assert.equal(reads, ['control', 'json4', 'gate'].includes(mode) ? 0 : mode === 'db1' ? 1 : 4);
    assert.equal(writes, mode === 'write4' ? 2 : 0);
    assert.equal(Boolean(result.metrics), mode === 'meter4');
  }
});
test('pure single-instrument gate retains checks and uses only a locally verified synthetic close', () => {
  assert.equal(probeGate().status, 'verified-candidate');
  assert.equal(marketCloseAt('2026-11-24', 'us', '16:00'), Date.parse('2026-11-24T21:00:00Z'));
  const source = readFileSync(new URL('../diagnostics/upload-cpu-probes.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /MASSIVE_API_KEY|gt_|(?:await|return) fetch\(/);
  assert.match(source, /size > 1024/);
});
test('probe authentication and mode guard reject before database access', async () => {
  const response = await probes.fetch(new Request('https://fixture.invalid/cpu-probe', {method: 'POST', body: '{}'}), {});
  assert.equal(response.status, 401);
  await assert.rejects(probeOperation('arbitrary-sql', {}));
});
