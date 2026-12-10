import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';

export const wrapperVariants = Object.freeze(['full', 'bytes-off', 'version-cache', 'log-off', 'first-all', 'first-native', 'lean-control']);
export const wrapperCycles = 3;
export const wrapperReplicas = 3;
export const sha256 = value => createHash('sha256').update(value).digest('hex');
const entryName = 'diagnostics/assembly-cloud-entry-05.mjs', meterName = 'diagnostics/phase-probe-entry.mjs';

export function frozenWrapperSources() {
  const manifest = JSON.parse(readFileSync(new URL('../market-phase-controls-05-checks-v0.3.6.json', import.meta.url)));
  for (const [name, expected] of Object.entries(manifest.sourceHashes)) {
    assert.equal(sha256(readFileSync(new URL('../' + name, import.meta.url))), expected, 'Frozen execution source changed: ' + name);
  }
  return {entry: readFileSync(new URL('./assembly-cloud-entry-05.mjs', import.meta.url), 'utf8'),
    meter: readFileSync(new URL('./phase-probe-entry.mjs', import.meta.url), 'utf8'), executionSourceHashes: manifest.sourceHashes};
}

function replaceOnce(source, before, after) {
  assert.equal(source.split(before).length, 2, 'Expected exactly one diagnostic seam');
  return source.replace(before, after);
}

export function wrapperSources(variant, frozen = frozenWrapperSources()) {
  assert.ok(wrapperVariants.includes(variant));
  let entry = replaceOnce(frozen.entry, 'export default createAssemblyCloudProbe();',
    "const localPinnedClock = Date.parse('2026-12-10T00:05:00.000Z');\nexport default createAssemblyCloudProbe({clock: () => localPinnedClock});"), meter = frozen.meter;
  if (variant === 'bytes-off') meter = replaceOnce(meter,
    'current.resultRowsJsonBytes += encoder.encode(JSON.stringify(result.results)).byteLength;',
    'current.resultRowsJsonBytes = null; // Local diagnosis: byte measurement disabled, not zero.');
  if (variant === 'version-cache') {
    entry = replaceOnce(entry, 'hash = await phaseVersionHash(environment);', 'hash = await localMemoVersion(environment);');
    entry += `\nlet localVersionId, localVersionHash;
async function localMemoVersion(environment) {
  try {
    const id = environment.AUTH_VERSION?.id;
    if (typeof id === 'string' && id === localVersionId && localVersionHash) return localVersionHash;
    const hash = await phaseVersionHash(environment);
    localVersionId = id; localVersionHash = hash;
    return hash;
  } catch {return null;}
}\n`;
  }
  if (variant === 'log-off') entry = replaceOnce(entry,
    'onEvent = value => console.log(JSON.stringify(value))', 'onEvent = () => {}');
  if (variant === 'first-all' || variant === 'first-native') {
    const query = variant === 'first-all' ? 'const result = await raw.all(); const row = result.results[0] ?? null;' : 'const row = await raw.first();';
    meter = replaceOnce(meter,
      'async first() {const result = await raw.all(); record([result]); return result.results[0] ?? null;}',
      `async first() {${query} recordFirst(row); return row;}`);
    meter = replaceOnce(meter,
      'else {current.rowsRead += result.meta.rows_read; current.rowsWritten += result.meta.rows_written;}',
      'else if (current.metadataComplete) {current.rowsRead += result.meta.rows_read; current.rowsWritten += result.meta.rows_written;}');
    meter = replaceOnce(meter, '  function wrap(raw) {', `  function recordFirst(row) {
    const current = counters(); current.sdkCalls++; current.sqlStatements++;
    current.resultRowsJsonBytes += encoder.encode(JSON.stringify(row === null ? [] : [row])).byteLength;
    current.rowsRead = null; current.rowsWritten = null; current.metadataComplete = false;
  }
  function wrap(raw) {`);
  }
  if (variant === 'lean-control') {
    entry = replaceOnce(entry, "import {diagnosticEvidenceStep} from './evidence-shards.mjs';\n", '');
    entry = replaceOnce(entry, "import {joinedAssemblyStep} from './assembly-join.mjs';\n", '');
    entry = replaceOnce(entry, "const step = selected.mode === 'joined' ? joinedAssemblyStep : diagnosticEvidenceStep;",
      "const step = async () => {throw Error('Local control-only module graph');};");
    entry = replaceOnce(entry, 'const counted = countPhaseProbeDatabase(environment.DB)',
      "if (selected.mode !== 'control') return response({error: 'Local control-only graph'}, 400);\n      const counted = countPhaseProbeDatabase(environment.DB)");
    const start = meter.indexOf('export function countPhaseProbeDatabase('), end = meter.indexOf('\nfunction authorized(', start);
    assert.ok(start >= 0 && end > start);
    meter = 'const encoder = new TextEncoder();\n' + meter.slice(start, end);
  }
  return {entry, meter, variant, sourceHashes: {entry: sha256(entry), meter: sha256(meter)},
    byteMeasurementEnabled: variant !== 'bytes-off', firstReadMetadataAvailable: !variant.startsWith('first-'),
    controlOnly: variant === 'lean-control'};
}

export function summarizeLocalSamples(samples) {
  assert.ok(samples.length > 0 && samples.every(value => Number.isFinite(value) && value >= 0));
  const sorted = [...samples].sort((a, b) => a - b);
  return {count: sorted.length, min: sorted[0], median: sorted[Math.floor(sorted.length / 2)],
    max: sorted.at(-1), p95: sorted[Math.ceil(sorted.length * 0.95) - 1]};
}

export function validateWrapperMetrics(actual, expected, variant) {
  assert.deepEqual(Object.keys(actual).sort(), Object.keys(expected).sort());
  for (const [stage, original] of Object.entries(expected)) {
    const current = actual[stage];
    for (const key of ['sdkCalls', 'sqlStatements']) assert.equal(current[key], original[key]);
    if (variant.startsWith('first-') && current.metadataComplete === false) {
      assert.equal(current.rowsRead, null); assert.equal(current.rowsWritten, null);
    } else {
      assert.equal(current.metadataComplete, true);
      assert.equal(current.rowsWritten, original.rowsWritten);
      // Local D1 scanning may vary; returned bytes and SDK/SQL count are checked independently.
      assert.ok(Number.isSafeInteger(current.rowsRead) && current.rowsRead >= 0);
    }
    if (variant === 'bytes-off') assert.equal(current.resultRowsJsonBytes, current.sdkCalls ? null : 0);
    else assert.equal(current.resultRowsJsonBytes, original.resultRowsJsonBytes);
  }
}
