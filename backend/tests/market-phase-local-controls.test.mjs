import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, existsSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {phaseControlCases, phaseControlInput, capturePhaseControl, replayPhaseDatabase, replayPhaseControl, replayAdapterControl, phaseControlSummary, collectPhaseLocalControls} from '../diagnostics/phase-local-controls.mjs';

test('phase fixtures pin historical stage counterparts and only pad one legal record', () => {
  assert.deepEqual(phaseControlCases.map(entry => entry.historicalSequence), [145, 23, 608]);
  for (const selected of phaseControlCases) {
    const ordinary = phaseControlInput(selected.name), padded = phaseControlInput(selected.name, true);
    assert.equal(padded.selectedRecordBytes, 4096);
    assert.ok(ordinary.selectedRecordBytes < padded.selectedRecordBytes);
    const records = selected.phase === 'uploading' ? padded.input.actionChecks : padded.input.prices;
    delete records[selected.ordinal].diagnosticPadding;
    assert.deepEqual(padded.input, ordinary.input);
  }
  assert.throws(() => phaseControlInput('real-ledger'));
  assert.throws(() => phaseControlInput('small-upload', 'yes'));
});

test('real SQLite phases match both replay codecs, query budgets and paired committed contents', async () => {
  for (const selected of phaseControlCases) for (const padded of [false, true]) {
    const baseline = await capturePhaseControl(selected.name, 'baseline', padded);
    const paired = await capturePhaseControl(selected.name, 'assembly-pair', padded);
    assert.deepEqual(paired.committed, baseline.committed);
    for (const capture of [baseline, paired]) {
      for (const decoding of ['materialized', 'json']) {
        assert.deepEqual(await replayPhaseControl(capture, decoding), capture.response);
        assert.deepEqual(await replayAdapterControl(capture.calls, decoding), capture.calls.at(-1).value);
      }
      assert.ok(Object.isFrozen(capture.calls[0].value));
      assert.equal(phaseControlSummary(capture).sqlStatements, selected.phase === 'uploading' ? 4 : selected.phase === 'assemble' ? 8 : 6);
    }
    assert.equal(phaseControlSummary(baseline).rowArrayJsonBytes, phaseControlSummary(paired).rowArrayJsonBytes);
    if (selected.phase === 'assemble') assert.equal(baseline.calls.length - paired.calls.length, 1);
    else assert.equal(baseline.calls.length, paired.calls.length);
    if (selected.phase === 'uploading' && !padded) assert.equal(baseline.bodyBytes, 337);
  }
});

test('replay rejects missing or extra calls, altered SQL and non-UUID bindings', async () => {
  const capture = await capturePhaseControl('ordinary-assembly');
  await assert.rejects(() => replayPhaseControl(capture, 'json', capture.calls.slice(0, -1)), /Unexpected replay call/);
  await assert.rejects(() => replayPhaseControl(capture, 'json', [...capture.calls, capture.calls[0]]), /Unconsumed/);
  for (const field of ['sql', 'values']) {
    const altered = structuredClone(capture.calls);
    if (field === 'sql') altered[1].statements[0].sql += ' LIMIT 1';
    else altered[1].statements[0].values[1] = 999;
    await assert.rejects(() => replayPhaseControl(capture, 'json', altered), /SQL\/bindings/);
  }
  assert.throws(() => replayPhaseDatabase(capture.calls, 'network'));
  await assert.rejects(() => capturePhaseControl('ordinary-assembly', 'production'));
});

test('replay detects a changed write acknowledgement rather than accepting any successful return', async () => {
  const capture = await capturePhaseControl('small-upload');
  const altered = structuredClone(capture.calls);
  altered.at(-1).value[0].meta.changes = 0;
  altered.at(-1).text = JSON.stringify(altered.at(-1).value);
  for (const decoding of ['materialized', 'json']) await assert.rejects(() => replayPhaseControl(capture, decoding, altered), /response differs/);
});

test('one-field size controls keep query shapes while separating upload bytes from returned bytes', async () => {
  for (const selected of phaseControlCases) {
    const ordinary = await capturePhaseControl(selected.name);
    const padded = await capturePhaseControl(selected.name, 'baseline', true);
    const before = phaseControlSummary(ordinary), after = phaseControlSummary(padded);
    assert.equal(before.sdkCalls, after.sdkCalls);
    assert.equal(before.sqlStatements, after.sqlStatements);
    assert.deepEqual(ordinary.calls.map(call => call.statements.map(entry => entry.sql)), padded.calls.map(call => call.statements.map(entry => entry.sql)));
    if (selected.phase === 'uploading') {
      assert.ok(after.bodyJsonBytes > before.bodyJsonBytes);
      assert.equal(after.sdkResultJsonBytes, before.sdkResultJsonBytes);
      assert.equal(after.rowArrayJsonBytes, before.rowArrayJsonBytes);
    } else {
      assert.equal(after.bodyJsonBytes, before.bodyJsonBytes);
      assert.ok(after.sdkResultJsonBytes > before.sdkResultJsonBytes);
      assert.ok(after.maxReadSdkResultJsonBytes > before.maxReadSdkResultJsonBytes);
    }
  }
});

test('synthetic UUIDs do not make captured tape or commit fingerprints nondeterministic', async () => {
  for (const selected of phaseControlCases) {
    const first = phaseControlSummary(await capturePhaseControl(selected.name));
    const second = phaseControlSummary(await capturePhaseControl(selected.name));
    assert.equal(first.tapeSha256, second.tapeSha256);
    assert.equal(first.committedSha256, second.committedSha256);
  }
});

test('real validation output changes are caught by captured commit bindings', async () => {
  const capture = await capturePhaseControl('instrument-validation');
  const altered = structuredClone(capture.calls);
  const piece = JSON.parse(altered[1].value.payload);
  piece.prices[0].currency = 'INVALID';
  altered[1].value.payload = JSON.stringify(piece);
  altered[1].text = JSON.stringify(altered[1].value);
  for (const decoding of ['materialized', 'json']) await assert.rejects(() => replayPhaseControl(capture, decoding, altered), /SQL\/bindings/);
});

test('local controls retain finite serial samples and explicitly reject cloud or transactional claims', async () => {
  const report = await collectPhaseLocalControls({batches: 3, iterations: 1, warmup: 1});
  assert.equal(report.fixtures.length, 12);
  assert.equal(report.measurements.length, 64);
  assert.equal(report.limits.timedOperations, 192);
  assert.equal(report.phaseReplayCorrectnessChecked, true);
  assert.equal(report.committedPairEqualityChecked, true);
  for (const field of ['cloudCpuMeasured', 'cloudCpuFixProven', 'cloudD1BytesMeasured', 'freeBudgetApproved', 'productionChanged', 'rootCauseEstablished', 'scheduledCompletionTested', 'exactHistoricalRequestReplay', 'tokenIdentityOrCasProvenByReplay']) assert.equal(report[field], false);
  for (const row of report.measurements) {
    assert.equal(row.samples.length, 3);
    for (const value of row.samples) assert.ok(Object.values(value).every(entry => Number.isFinite(entry) && entry >= 0));
    if (row.control === 'prepared-gate-only') assert.equal(row.case, 'instrument-validation');
  }
  for (const row of report.fixtures) {
    assert.match(row.tapeSha256, /^[a-f0-9]{64}$/);
    assert.match(row.committedSha256, /^[a-f0-9]{64}$/);
  }
  assert.doesNotMatch(JSON.stringify(report), /fixture-alice|diagnosticPadding|FIXTURE[0-9]|active_job|Bearer |@qq\.com/);
});

test('phase timing request bounds cannot be silently expanded', async () => {
  for (const options of [{batches: 2}, {batches: 17}, {iterations: 0}, {iterations: 101}, {warmup: 0}, {warmup: 21}]) await assert.rejects(() => collectPhaseLocalControls(options));
});

test('immutable local archive matches current sources and complete bounded measurement cells', () => {
  const location = new URL('../market-phase-local-controls-v0.3.6.json', import.meta.url);
  if (!existsSync(location)) return;
  const report = JSON.parse(readFileSync(location));
  assert.equal(report.complete, true);
  assert.deepEqual(report.limits, {batches: 9, iterations: 40, warmup: 10, cells: 64, timedOperations: 23040});
  assert.equal(report.localSqliteFixtures, 12);
  assert.equal(report.measurements.length, 64);
  for (const [file, digest] of Object.entries(report.sourceHashes)) assert.equal(createHash('sha256').update(readFileSync(new URL('../' + file, import.meta.url))).digest('hex'), digest, file);
  for (const row of report.measurements) assert.equal(row.samples.length, 9);
});
