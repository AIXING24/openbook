import assert from 'node:assert/strict';
import {mockMarketEvidence} from '../market-validation.mjs';
import {uploadBounds, packDiagnosticUpload} from './evidence-upload.mjs';
import {utf8JsonBytes} from './upload-io-profile.mjs';

export async function assemblyReturnBoundaryFixture(escaped = false) {
  assert.equal(typeof escaped, 'boolean');
  const input = mockMarketEvidence(5), character = escaped ? '\\' : '汉', targetBytes = escaped ? 3950 : uploadBounds.recordBytes;
  input.sessions.push({...input.sessions[0], tc: input.instruments[0].tc}, {...input.sessions[0], tc: input.instruments[0].tc});
  for (const name of ['prices', 'actionChecks']) input[name].push({...input[name][0]});
  for (const name of ['sessions', 'prices', 'actionChecks', 'instruments']) input[name] = input[name].map(record => {
    const row = {...record, diagnosticPadding: ''}, remaining = targetBytes - utf8JsonBytes(row), width = utf8JsonBytes(character) - 2;
    assert.ok(remaining > 0);
    row.diagnosticPadding = character.repeat(Math.floor(remaining / width)) + 'x'.repeat(remaining % width);
    assert.equal(utf8JsonBytes(row), targetBytes); return row;
  });
  const packed = await packDiagnosticUpload(input);
  for (const part of packed.parts) assert.ok(utf8JsonBytes({action: 'append', account: 'fixture-alice', id: '0'.repeat(36), part}) <= uploadBounds.requestBytes);
  return {count: 5, kind: 'padded-ambiguous', variant: escaped ? 'specific-escaped-near-request-limit' : 'specific-utf8-record-limit', recordBytes: targetBytes, input};
}
