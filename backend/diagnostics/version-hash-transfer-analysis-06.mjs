import assert from 'node:assert/strict';
import {assemblyCloudPlan as phaseProbePlan} from './version-hash-plan-06.mjs';
import {validatedAssemblyResponse as validatedPhaseResponse} from './version-hash-client-06.mjs';

export const phaseResponseMarker = '\n__GAINTRACE_PHASE_RESPONSE_V1__\n';
export const phaseDiagnosticWriteout = phaseResponseMarker + '%{http_code}\n%{time_total}\n%header{x-probe-sequence}\n%header{x-probe-mode}\n%header{x-probe-meta}\n%header{cf-ray}';
const maxOutputBytes = 2000000;
const processCodes = ['ENOENT', 'EACCES', 'EPERM', 'EPIPE', 'ETIMEDOUT', 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'];
const signals = ['SIGTERM', 'SIGKILL', 'SIGINT'];
const transportCodes = {5: 'proxy-resolution', 6: 'dns-resolution', 7: 'connection', 16: 'http2-framing', 22: 'curl-http-error', 28: 'curl-timeout', 35: 'tls-handshake', 51: 'tls-certificate', 52: 'empty-reply', 55: 'send', 56: 'receive', 58: 'tls-client-certificate', 60: 'tls-certificate', 77: 'tls-ca-file', 92: 'http2-stream', 97: 'proxy-handshake'};
const counterFields = ['sdkCalls', 'sqlStatements', 'resultRowsJsonBytes', 'rowsRead', 'rowsWritten'];

function buffer(value) {
  assert.ok(typeof value === 'string' || Buffer.isBuffer(value) || value === undefined);
  return Buffer.isBuffer(value) ? value : Buffer.from(value ?? '');
}
function decode(value) {return new TextDecoder('utf-8', {fatal: true}).decode(value);}
function metadata(text) {
  if (!text) return {format: 'missing', value: null};
  let parsed;
  try {parsed = JSON.parse(text);} catch {return {format: 'non-json', value: null};}
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {format: 'invalid-schema', value: null};
  const stages = {};
  for (const [stage, counters] of Object.entries(parsed)) {
    if (!['admission', 'business', 'release'].includes(stage) || !counters || typeof counters !== 'object' || Array.isArray(counters)) return {format: 'invalid-schema', value: null};
    if (!counterFields.every(field => Number.isSafeInteger(counters[field]) && counters[field] >= 0) || typeof counters.metadataComplete !== 'boolean') return {format: 'invalid-schema', value: null};
    stages[stage] = Object.fromEntries([...counterFields, 'metadataComplete'].map(field => [field, counters[field]]));
  }
  return {format: 'json-counters', value: stages};
}

export function unknownPhaseDiagnostic() {
  return {schema: 1, failureCategory: 'invocation-exception', failureStage: 'invoke', curlExitCode: null, processCode: null, signal: null,
    httpStatus: null, elapsedMs: null, stdoutBytes: 0, stderrBytes: 0, bodyBytes: null, framing: 'not-observed', bodyFormat: 'not-decoded', metadataFormat: 'not-decoded',
    headerPresence: {sequence: false, mode: false, metadata: false, ray: false}, rawDataWithheld: true, rootCauseEstablished: false};
}

export function safePhaseDiagnostic(value) {
  const fallback = unknownPhaseDiagnostic();
  const categories = [null, ...Object.values(transportCodes), 'process-output-limit', 'process-timeout', 'process-terminated', 'process-stdin', 'process-launch', 'curl-exit-other', 'response-framing', 'http-unexpected-status', 'response-body-json', 'response-metadata-json', 'response-metadata-schema', 'response-protocol', 'invocation-exception'];
  const count = entry => Number.isSafeInteger(entry) && entry >= 0;
  if (!value || value.schema !== 1 || !categories.includes(value.failureCategory) || ![null, 'transport', 'framing', 'http', 'body', 'metadata', 'protocol', 'invoke'].includes(value.failureStage)) return fallback;
  if (!(value.curlExitCode === null || count(value.curlExitCode) && value.curlExitCode <= 255) || ![null, ...processCodes].includes(value.processCode) || ![null, ...signals].includes(value.signal)) return fallback;
  if (!(value.httpStatus === null || Number.isInteger(value.httpStatus) && value.httpStatus >= 100 && value.httpStatus <= 599) || !(value.elapsedMs === null || Number.isFinite(value.elapsedMs) && value.elapsedMs >= 0)) return fallback;
  if (![value.stdoutBytes, value.stderrBytes].every(count) || !(value.bodyBytes === null || count(value.bodyBytes))) return fallback;
  if (!['complete', 'missing-marker', 'invalid-footer', 'not-observed'].includes(value.framing) || !['not-decoded', 'json-object', 'json-other', 'non-json', 'invalid-utf8'].includes(value.bodyFormat) || !['not-decoded', 'missing', 'non-json', 'invalid-schema', 'json-counters'].includes(value.metadataFormat)) return fallback;
  if (!value.headerPresence || !['sequence', 'mode', 'metadata', 'ray'].every(field => typeof value.headerPresence[field] === 'boolean')) return fallback;
  const result = Object.fromEntries(Object.keys(fallback).filter(key => key !== 'headerPresence').map(key => [key, value[key]]));
  result.headerPresence = Object.fromEntries(['sequence', 'mode', 'metadata', 'ray'].map(field => [field, value.headerPresence[field]]));
  result.rawDataWithheld = true; result.rootCauseEstablished = false;
  return result;
}
export function analyzePhaseTransfer({stdout, stderr, error}, selected) {
  assert.ok(selected && Number.isInteger(selected.expectedStatus));
  const output = buffer(stdout), errors = buffer(stderr), separator = Buffer.from(phaseResponseMarker), markerIndex = output.lastIndexOf(separator);
  const curlExitCode = !error ? 0 : Number.isInteger(error.code) && error.code >= 0 && error.code <= 255 ? error.code : null;
  const processCode = processCodes.includes(error?.code) ? error.code : null;
  const signal = signals.includes(error?.signal) ? error.signal : null;
  const diagnostics = {schema: 1, failureCategory: null, failureStage: null, curlExitCode, processCode, signal, httpStatus: null, elapsedMs: null,
    stdoutBytes: output.byteLength, stderrBytes: errors.byteLength, bodyBytes: markerIndex >= 0 ? markerIndex : null,
    framing: markerIndex < 0 ? 'missing-marker' : 'invalid-footer', bodyFormat: 'not-decoded', metadataFormat: 'not-decoded',
    headerPresence: {sequence: false, mode: false, metadata: false, ray: false}, rawDataWithheld: true, rootCauseEstablished: false};
  const result = {httpStatus: null, elapsedMs: null, returnedSequence: null, returnedMode: null, stages: null, ok: false, diagnostics};
  let footer = [];
  if (markerIndex >= 0) {
    try {footer = decode(output.subarray(markerIndex + separator.byteLength)).split('\n');} catch {}
    if (/^[1-5][0-9]{2}$/.test(footer[0] ?? '')) result.httpStatus = Number(footer[0]);
    if (/^[0-9]+(?:\.[0-9]+)?$/.test(footer[1] ?? '')) {
      const elapsed = Number(footer[1]) * 1000;
      if (Number.isFinite(elapsed) && elapsed >= 0) result.elapsedMs = elapsed;
    }
    if (footer.length === 6 && result.elapsedMs !== null) diagnostics.framing = 'complete';
    diagnostics.headerPresence = {sequence: Boolean(footer[2]), mode: Boolean(footer[3]), metadata: Boolean(footer[4]), ray: Boolean(footer[5])};
    if (/^[1-9][0-9]?$/.test(footer[2] ?? '') && Number(footer[2]) <= phaseProbePlan.validRequests) result.returnedSequence = Number(footer[2]);
    if (phaseProbePlan.modes.includes(footer[3])) result.returnedMode = footer[3];
    const parsedMetadata = metadata(footer[4]); diagnostics.metadataFormat = parsedMetadata.format; result.stages = parsedMetadata.value;
    try {
      const text = decode(output.subarray(0, markerIndex));
      try {
        const body = JSON.parse(text);
        diagnostics.bodyFormat = body && typeof body === 'object' && !Array.isArray(body) ? 'json-object' : 'json-other';
        result.ok = diagnostics.bodyFormat === 'json-object' && body.ok === true;
      } catch {diagnostics.bodyFormat = 'non-json';}
    } catch {diagnostics.bodyFormat = 'invalid-utf8';}
  }
  diagnostics.httpStatus = result.httpStatus; diagnostics.elapsedMs = result.elapsedMs;
  function fail(category, stage) {diagnostics.failureCategory = category; diagnostics.failureStage = stage;}
  if (processCode === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' || output.byteLength > maxOutputBytes || errors.byteLength > maxOutputBytes) fail('process-output-limit', 'transport');
  else if (processCode === 'ETIMEDOUT') fail('process-timeout', 'transport');
  else if (signal) fail('process-terminated', 'transport');
  else if (processCode === 'EPIPE') fail('process-stdin', 'transport');
  else if (processCode) fail('process-launch', 'transport');
  else if (error) fail(transportCodes[curlExitCode] ?? 'curl-exit-other', 'transport');
  else if (diagnostics.framing !== 'complete' || result.httpStatus === null) fail('response-framing', 'framing');
  else if (result.httpStatus !== selected.expectedStatus) fail('http-unexpected-status', 'http');
  else if (diagnostics.bodyFormat !== 'json-object') fail('response-body-json', 'body');
  else if (['probe', 'consumed-slot'].includes(selected.kind) && diagnostics.metadataFormat !== 'json-counters') fail(diagnostics.metadataFormat === 'non-json' ? 'response-metadata-json' : 'response-metadata-schema', 'metadata');
  else {
    try {validatedPhaseResponse(selected, result);} catch {fail('response-protocol', 'protocol');}
  }
  return result;
}
