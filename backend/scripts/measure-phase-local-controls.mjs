import assert from 'node:assert/strict';
import {existsSync, readFileSync, writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {collectPhaseLocalControls} from '../diagnostics/phase-local-controls.mjs';

const output = new URL('../market-phase-local-controls-v0.3.6.json', import.meta.url);
try {
  assert.equal(process.argv.length, 2);
  assert.equal(existsSync(output), false, 'Local phase report already archived');
  const report = await collectPhaseLocalControls();
  report.sourceHashes['scripts/measure-phase-local-controls.mjs'] = createHash('sha256').update(readFileSync(new URL(import.meta.url))).digest('hex');
  writeFileSync(output, JSON.stringify(report, null, 2) + '\n', {flag: 'wx'});
  console.log(JSON.stringify({complete: true, fixtures: report.localSqliteFixtures, cells: report.limits.cells, timedOperations: report.limits.timedOperations, cloudCpuMeasured: false}));
} catch {
  console.error('Local phase controls incomplete; existing archives and raw synthetic records not published.');
  process.exitCode = 1;
}
