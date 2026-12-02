import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import {mockMarketEvidence} from '../market-validation.mjs';
import {localDiagnosticDatabase} from './local-sqlite.mjs';
import {packDiagnosticUpload, beginDiagnosticUpload, appendDiagnosticUpload, sealDiagnosticUpload, uploadBounds} from './evidence-upload.mjs';
import {diagnosticEvidenceStep} from './evidence-shards.mjs';
import {pairedUploadStep} from './assembly-pair.mjs';
import {preparedEvidenceGate} from './prepared-evidence.mjs';
import {sampleSummary, originalGateHash, originalValidationHash} from './runtime-probes.mjs';

const schema = readFileSync(new URL('./shard-schema.sql', import.meta.url), 'utf8');
const account = 'fixture-alice', clock = 1000000;
const encoder = new TextEncoder();
const uuidPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
export const phaseControlCases = Object.freeze([
  Object.freeze({name: 'small-upload', historicalSequence: 145, count: 50, phase: 'uploading', cursor: 102, ordinal: 48}),
  Object.freeze({name: 'ordinary-assembly', historicalSequence: 23, count: 5, phase: 'assemble', cursor: 1, ordinal: 1}),
  Object.freeze({name: 'instrument-validation', historicalSequence: 608, count: 5, phase: 'instruments', cursor: 2, ordinal: 2})
]);
const hash = value => createHash('sha256').update(value).digest('hex');
const normalizedText = value => JSON.stringify(value, (key, entry) => typeof entry === 'string' && uuidPattern.test(entry) ? '(synthetic-uuid)' : entry);
const byteSize = value => encoder.encode(JSON.stringify(value)).byteLength;
function freeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const entry of Object.values(value)) freeze(entry);
    Object.freeze(value);
  }
  return value;
}

export function phaseControlInput(name, padded = false) {
  const selected = phaseControlCases.find(entry => entry.name === name);
  assert.ok(selected, 'Unknown local phase control');
  assert.equal(typeof padded, 'boolean');
  const input = mockMarketEvidence(selected.count);
  const record = selected.phase === 'uploading' ? input.actionChecks[selected.ordinal] : input.prices[selected.ordinal];
  if (padded) {
    record.diagnosticPadding = '';
    record.diagnosticPadding = 'x'.repeat(uploadBounds.recordBytes - byteSize(record));
    assert.equal(byteSize(record), uploadBounds.recordBytes);
  }
  return {selected, input, selectedRecordBytes: byteSize(record)};
}

function captureDatabase(database) {
  const calls = [], owned = new WeakMap();
  async function record(operation, queries, execute) {
    const result = await execute();
    const text = JSON.stringify(result);
    assert.ok(typeof text === 'string');
    calls.push(freeze({operation, statements: queries.map(({sql, values}) => ({sql, values: structuredClone(values)})), text, value: JSON.parse(text)}));
    return result;
  }
  function prepare(sql, values = []) {
    const raw = database.prepare(sql).bind(...values), descriptor = {sql, values};
    const query = {
      bind(...bound) {return prepare(sql, bound);},
      first() {return record('first', [descriptor], () => raw.first());},
      all() {return record('all', [descriptor], () => raw.all());},
      run() {return record('run', [descriptor], () => raw.run());}
    };
    owned.set(query, {raw, descriptor});
    return query;
  }
  return {calls, database: {prepare, batch(queries) {
    const entries = queries.map(query => owned.get(query));
    assert.ok(entries.every(Boolean), 'Capture requires owned statements');
    return record('batch', entries.map(entry => entry.descriptor), () => database.batch(entries.map(entry => entry.raw)));
  }}};
}

export function replayPhaseDatabase(calls, decoding = 'materialized') {
  assert.ok(['materialized', 'json'].includes(decoding), 'Unknown local decoding mode');
  assert.ok(Array.isArray(calls) && calls.length > 0 && calls.length <= 8);
  let cursor = 0;
  const owned = new WeakMap();
  async function consume(operation, statements) {
    const expected = calls[cursor++];
    assert.ok(expected, 'Unexpected replay call');
    assert.equal(operation, expected.operation, 'Replay operation mismatch');
    assert.equal(normalizedText(statements), normalizedText(expected.statements), 'Replay SQL/bindings mismatch');
    return decoding === 'json' ? JSON.parse(expected.text) : expected.value;
  }
  function prepare(sql, values = []) {
    const descriptor = {sql, values};
    const query = {
      bind(...bound) {return prepare(sql, bound);},
      first() {return consume('first', [descriptor]);},
      all() {return consume('all', [descriptor]);},
      run() {return consume('run', [descriptor]);}
    };
    owned.set(query, descriptor);
    return query;
  }
  return {database: {prepare, batch(queries) {
    const descriptors = queries.map(query => owned.get(query));
    assert.ok(descriptors.every(Boolean), 'Replay requires owned statements');
    return consume('batch', descriptors);
  }}, finish() {assert.equal(cursor, calls.length, 'Unconsumed replay calls');}};
}

export async function capturePhaseControl(name, mode = 'baseline', padded = false) {
  assert.ok(['baseline', 'assembly-pair'].includes(mode), 'Unknown local algorithm');
  const fixture = phaseControlInput(name, padded), {selected, input} = fixture;
  const packed = await packDiagnosticUpload(input), raw = localDiagnosticDatabase();
  raw.exec(schema);
  try {
    const started = await beginDiagnosticUpload(raw, account, 'phase-control', packed.header, 'phase-control', clock);
    assert.equal(started.status, 'started');
    const id = started.id, step = mode === 'baseline' ? diagnosticEvidenceStep : pairedUploadStep;
    let part = null;
    if (selected.phase === 'uploading') {
      part = packed.parts[selected.cursor];
      assert.equal(part.kind, 'actionChecks');
      assert.equal(part.ordinal, selected.ordinal);
      for (const entry of packed.parts.slice(0, selected.cursor)) assert.equal((await appendDiagnosticUpload(raw, account, id, entry, clock)).status, 'accepted');
    } else {
      for (const entry of packed.parts) assert.equal((await appendDiagnosticUpload(raw, account, id, entry, clock)).status, 'accepted');
      assert.equal((await sealDiagnosticUpload(raw, account, id, clock)).status, 'sealed');
      let reached = false;
      for (let attempt = 0; attempt < 120; attempt++) {
        const job = raw.prepare('SELECT phase,cursor FROM diag_jobs WHERE id=?').bind(id).first();
        if (job.phase === selected.phase && job.cursor === selected.cursor) {reached = true; break;}
        assert.equal((await step(raw, account, id, clock)).status, 'progress');
      }
      assert.ok(reached, 'Local phase preparation exceeded bound');
    }
    const invoke = database => part ? appendDiagnosticUpload(database, account, id, part, clock) : step(database, account, id, clock);
    const captured = captureDatabase(raw), response = await invoke(captured.database);
    assert.deepEqual(response, part ? {status: 'accepted'} : {status: 'progress', phase: selected.phase, processed: 1, closeConversions: 0});
    const committed = selected.phase === 'uploading'
      ? raw.prepare('SELECT payload FROM diag_records WHERE job=? AND sequence=?').bind(id, part.sequence).first().payload
      : raw.prepare('SELECT payload,result FROM diag_inputs WHERE job=? AND ordinal=?').bind(id, selected.cursor).first();
    const calls = freeze(captured.calls);
    const sqlStatements = calls.reduce((total, call) => total + call.statements.length, 0);
    assert.equal(calls.length, selected.phase === 'uploading' ? 2 : selected.phase === 'assemble' ? mode === 'baseline' ? 7 : 6 : 5);
    assert.equal(sqlStatements, selected.phase === 'uploading' ? 4 : selected.phase === 'assemble' ? 8 : 6);
    const body = part ? {action: 'append', account, id, part} : {action: 'step', account, id};
    assert.ok(byteSize(body) <= uploadBounds.requestBytes);
    if (part && !padded) assert.equal(byteSize(body), 337, 'Historical small-upload shape changed');
    return {selected, mode, padded, selectedRecordBytes: fixture.selectedRecordBytes, calls, invoke, response: freeze(response), committed, bodyBytes: byteSize(body)};
  } finally {raw.close();}
}

export async function replayPhaseControl(capture, decoding = 'materialized', calls = capture.calls) {
  const replay = replayPhaseDatabase(calls, decoding);
  const response = await capture.invoke(replay.database);
  replay.finish();
  assert.deepEqual(response, capture.response, 'Replay response differs from executed SQLite path');
  return response;
}

export async function replayAdapterControl(calls, decoding = 'materialized') {
  const replay = replayPhaseDatabase(calls, decoding);
  let result;
  for (const call of calls) {
    const queries = call.statements.map(entry => replay.database.prepare(entry.sql).bind(...entry.values));
    result = call.operation === 'batch' ? await replay.database.batch(queries) : await queries[0][call.operation]();
  }
  replay.finish();
  return result;
}

function jsonPayloads(capture) {
  const texts = [];
  function visit(value) {
    if (!value || typeof value !== 'object') return;
    for (const [key, entry] of Object.entries(value)) {
      if (['payload', 'metadata'].includes(key) && typeof entry === 'string') texts.push(entry);
      else if (entry && typeof entry === 'object') visit(entry);
    }
  }
  for (const call of capture.calls.filter(call => call.statements.every(entry => entry.sql.startsWith('SELECT')))) visit(call.value);
  if (capture.selected.phase === 'uploading') texts.push(capture.committed);
  return texts;
}

function preparedGateControl(capture) {
  assert.equal(capture.selected.phase, 'instruments');
  const job = capture.calls[0].value;
  const piece = JSON.parse(capture.calls[1].value.payload), metadata = JSON.parse(job.metadata);
  metadata.sessions = piece.sessions ?? metadata.sessions;
  const input = freeze({...metadata, instruments: [piece.instrument], prices: piece.prices, actionChecks: piece.actionChecks});
  const previous = capture.calls[2].value, proof = capture.calls[3].value;
  assert.ok(proof?.state === 'resolved' && Number.isFinite(proof.timestamp));
  const resolve = (date, market, time) => {
    assert.equal(JSON.stringify([date, market, time]), proof.close_key);
    return proof.timestamp;
  };
  const invoke = () => preparedEvidenceGate(resolve, new Set(previous ? [piece.instrument.tc] : []))(input);
  assert.deepEqual(invoke(), JSON.parse(capture.committed.result));
  return invoke;
}

export function phaseControlSummary(capture) {
  const calls = capture.calls.map(call => {
    const read = call.statements.every(entry => entry.sql.startsWith('SELECT'));
    const results = call.operation === 'batch' ? call.value : [call.value];
    const rows = results.map(result => call.operation === 'first' ? result ? [result] : [] : result?.results ?? []);
    return {operation: call.operation, sqlStatements: call.statements.length, read, sdkResultJsonBytes: encoder.encode(call.text).byteLength, rowArrayJsonBytes: rows.reduce((total, entries) => total + byteSize(entries), 0)};
  });
  return {
    case: capture.selected.name, historicalSequence: capture.selected.historicalSequence, phase: capture.selected.phase,
    count: capture.selected.count, cursor: capture.selected.cursor, mode: capture.mode, padded: capture.padded,
    selectedRecordBytes: capture.selectedRecordBytes, bodyJsonBytes: capture.bodyBytes,
    sdkCalls: calls.length, sqlStatements: calls.reduce((total, call) => total + call.sqlStatements, 0),
    sdkResultJsonBytes: calls.reduce((total, call) => total + call.sdkResultJsonBytes, 0),
    maxReadSdkResultJsonBytes: Math.max(...calls.filter(call => call.read).map(call => call.sdkResultJsonBytes)),
    rowArrayJsonBytes: calls.reduce((total, call) => total + call.rowArrayJsonBytes, 0),
    tapeSha256: hash(normalizedText(capture.calls.map(({operation, statements, value}) => ({operation, statements, value})))),
    committedSha256: hash(normalizedText(capture.committed)), calls
  };
}

export async function collectPhaseLocalControls({batches = 9, iterations = 40, warmup = 10} = {}) {
  assert.ok(Number.isInteger(batches) && batches >= 3 && batches <= 15 && batches % 2 === 1);
  assert.ok(Number.isInteger(iterations) && iterations >= 1 && iterations <= 100);
  assert.ok(Number.isInteger(warmup) && warmup >= 1 && warmup <= 20);
  const captures = [], cells = [];
  for (const selected of phaseControlCases) for (const padded of [false, true]) {
    const pair = [];
    for (const mode of ['baseline', 'assembly-pair']) {
      const capture = await capturePhaseControl(selected.name, mode, padded);
      captures.push(capture); pair.push(capture);
      for (const decoding of ['materialized', 'json']) {
        await replayPhaseControl(capture, decoding);
        cells.push({capture, control: 'real-phase-replay', decoding, invoke: () => replayPhaseControl(capture, decoding), samples: []});
        cells.push({capture, control: 'adapter-tape-only', decoding, invoke: () => replayAdapterControl(capture.calls, decoding), samples: []});
      }
      const texts = jsonPayloads(capture);
      cells.push({capture, control: 'payload-json-roundtrip-only', decoding: 'json', invoke: () => texts.reduce((total, text) => total + JSON.stringify(JSON.parse(text)).length, 0), samples: []});
      if (selected.phase === 'instruments') cells.push({capture, control: 'prepared-gate-only', decoding: 'preparsed', invoke: preparedGateControl(capture), samples: []});
    }
    assert.deepEqual(pair[0].committed, pair[1].committed, 'Algorithm committed contents differ');
    const before = phaseControlSummary(pair[0]), after = phaseControlSummary(pair[1]);
    assert.equal(before.rowArrayJsonBytes, after.rowArrayJsonBytes);
  }
  for (const cell of cells) for (let iteration = 0; iteration < warmup; iteration++) await cell.invoke();
  for (let batch = 0; batch < batches; batch++) {
    const rotated = [...cells.slice(batch), ...cells.slice(0, batch)];
    const ordered = batch % 2 ? rotated.toReversed() : rotated;
    for (const cell of ordered) {
      const startCpu = process.cpuUsage(), startWall = performance.now();
      for (let iteration = 0; iteration < iterations; iteration++) await cell.invoke();
      const wallMs = performance.now() - startWall, cpu = process.cpuUsage(startCpu);
      cell.samples.push({wallMsPerOperation: wallMs / iterations, processCpuMsPerOperation: (cpu.user + cpu.system) / 1000 / iterations});
    }
  }
  const sourceFiles = ['diagnostics/phase-local-controls.mjs', 'diagnostics/local-sqlite.mjs', 'diagnostics/shard-schema.sql', 'diagnostics/evidence-upload.mjs', 'diagnostics/evidence-shards.mjs', 'diagnostics/assembly-pair.mjs', 'diagnostics/prepared-evidence.mjs', 'diagnostics/runtime-probes.mjs', 'storage.mjs', 'validation.mjs', 'market-evidence.mjs', 'market-validation.mjs', 'market-upload-pair-ab-01-checks-v0.3.6.json', 'market-upload-pair-ab-01-baseline-high-cpu-log-correlation-v0.3.6.json'];
  const sourceHashes = Object.fromEntries(sourceFiles.map(file => [file, hash(readFileSync(new URL('../' + file, import.meta.url)))]));
  assert.equal(sourceHashes['market-evidence.mjs'], originalGateHash);
  assert.equal(sourceHashes['market-validation.mjs'], originalValidationHash);
  return {
    version: 'backend v0.3.6 bounded local phase controls', checkedAt: new Date().toISOString(), complete: true,
    syntheticOnly: true, cloudRequests: 0, sourceNetworkRequested: false, localSqliteFixtures: captures.length,
    phaseReplayCorrectnessChecked: true, committedPairEqualityChecked: true,
    exactHistoricalRequestReplay: false, tokenIdentityOrCasProvenByReplay: false,
    cloudCpuMeasured: false, cloudCpuFixProven: false, cloudD1BytesMeasured: false, freeBudgetApproved: false,
    scheduledCompletionTested: false, productionChanged: false, rootCauseEstablished: false,
    limits: {batches, iterations, warmup, cells: cells.length, timedOperations: cells.length * batches * iterations},
    method: {
      timing: 'Serial warmed Node process CPU and wall batches; includes harness, assertions and background threads; not Cloudflare CPU or billing',
      replay: 'Real phase functions, frozen captured SQLite result objects or JSON.parse of the same envelopes; no SQL execution during timing; not the Cloudflare D1 SDK',
      bindings: 'Exact SQL and non-UUID bindings checked; UUID identities normalized only for fresh replay tokens and hashes; no transactional or ownership proof',
      sizes: 'UTF8 JSON of local SQLite result shapes, not native D1 metadata, wire bytes, physical round trips or rows scanned',
      controls: 'Adapter-only and JSON-roundtrip controls are not full business phases; prepared gate excludes input parsing, SQL, commit, HTTP and authentication',
      inference: 'No subtraction of timings, no latency threshold assertions, no cold-isolate/GC/JIT or cloud root-cause attribution',
      historicalShape: 'Synthetic stage counterparts for sequences 145/23/608, not captured historic bodies or isolate state; only one ignored record field padded'
    }, sourceHashes,
    fixtures: captures.map(phaseControlSummary),
    measurements: cells.map(cell => ({case: cell.capture.selected.name, mode: cell.capture.mode, padded: cell.capture.padded, control: cell.control, decoding: cell.decoding,
      wallMsPerOperation: sampleSummary(cell.samples.map(sample => sample.wallMsPerOperation)),
      processCpuMsPerOperation: sampleSummary(cell.samples.map(sample => sample.processCpuMsPerOperation)), samples: cell.samples}))
  };
}
