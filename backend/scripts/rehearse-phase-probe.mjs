import assert from 'node:assert/strict';
import {existsSync, readFileSync, writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {rehearsePhaseProbe, rehearseNativePhaseProbe} from '../diagnostics/phase-probe-preparation.mjs';

const output = new URL('../market-phase-probe-preparation-v0.3.6.json', import.meta.url);
try {
  assert.equal(process.argv.length, 2);
  assert.equal(existsSync(output), false, 'Preparation report already archived');
  const report = await rehearsePhaseProbe();
  report.nativeEvidence = await rehearseNativePhaseProbe();
  report.sourceHashes['scripts/rehearse-phase-probe.mjs'] = createHash('sha256').update(readFileSync(new URL(import.meta.url))).digest('hex');
  writeFileSync(output, JSON.stringify(report, null, 2) + '\n', {flag: 'wx'});
  console.log(JSON.stringify({complete: true, validRequestsPerLocalMode: report.validRequests, boundariesPerLocalMode: report.boundaries.length, seedRows: report.seededRows, seedJsonBytes: report.seedJsonBytes, nativeDisposed: report.nativeEvidence.runtimeDisposed, cloudRequests: 0}));
} catch {
  console.error('Bounded phase preparation incomplete; raw fixtures and existing archives not published.');
  process.exitCode = 1;
}
