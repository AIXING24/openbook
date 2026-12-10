import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';

const digest = value => createHash('sha256').update(value).digest('hex');
const counterFields = ['sdkCalls', 'sqlStatements', 'resultRowsJsonBytes', 'rowsRead', 'rowsWritten'];
function sourceObject(value) {
  if (typeof value === 'string') {try {value = JSON.parse(value);} catch {return null;}}
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (typeof value.event === 'string') return value;
  if (typeof value.message === 'string') {try {const parsed = JSON.parse(value.message); if (parsed && typeof parsed === 'object' && typeof parsed.event === 'string') return parsed;} catch {}}
  return null;
}
function safeCounters(stages) {
  if (!stages || typeof stages !== 'object' || Array.isArray(stages)) return null;
  if (!Object.keys(stages).every(name => ['admission', 'business', 'release'].includes(name))) return null;
  const output = {};
  for (const name of ['admission', 'business', 'release'].filter(name => stages[name] !== undefined)) {
    const values = stages[name];
    if (!['admission', 'business', 'release'].includes(name) || !values || !counterFields.every(field => Number.isSafeInteger(values[field]) && values[field] >= 0) || typeof values.metadataComplete !== 'boolean') return null;
    output[name] = Object.fromEntries([...counterFields, 'metadataComplete'].map(field => [field, values[field]]));
  }
  return output;
}

export function correlateStageTelemetry(events, {workerName, from, to, expected}) {
  const groups = new Map(), ids = new Set(); let rejected = 0;
  for (const event of events) {
    const meta = event?.$metadata;
    if (typeof meta?.id !== 'string' || typeof meta.requestId !== 'string' || meta.service !== workerName || !Number.isFinite(event.timestamp) || event.timestamp < from || event.timestamp > to) {rejected++; continue;}
    if (ids.has(meta.id)) continue; ids.add(meta.id);
    if (!groups.has(meta.requestId)) groups.set(meta.requestId, {cpu: [], markers: [], business: []});
    const group = groups.get(meta.requestId), metrics = event.$workers;
    if (typeof metrics?.cpuTimeMs === 'number') {
      if (metrics.scriptName === workerName && Number.isFinite(metrics.cpuTimeMs) && metrics.cpuTimeMs >= 0 && Number.isFinite(metrics.wallTimeMs) && metrics.wallTimeMs >= 0) {
        group.cpu.push({cpuTimeMs: metrics.cpuTimeMs, wallTimeMs: metrics.wallTimeMs, outcome: ['ok', 'exception', 'exceededCpu', 'exceededMemory', 'canceled', 'unknown'].includes(metrics.outcome) ? metrics.outcome : null});
      } else rejected++;
    }
    const source = sourceObject(event.source);
    if (source?.event === 'gaintrace-stage-invocation' && Number.isInteger(source.clientAttempt) && source.clientAttempt >= 1 && source.clientAttempt <= 48 && Number.isInteger(source.status) && source.status >= 100 && source.status <= 599) {
      group.markers.push({clientAttempt: source.clientAttempt, kind: source.kind, status: source.status,
        versionHash: typeof source.versionHash === 'string' && /^[a-f0-9]{64}$/.test(source.versionHash) ? source.versionHash : null});
    }
    if (source?.event === 'gaintrace-phase-probe' && Number.isInteger(source.clientAttempt)) {
      const stages = safeCounters(source.stages);
      if (stages && typeof source.mode === 'string' && typeof source.padded === 'boolean' && Number.isInteger(source.sequence) && Number.isInteger(source.round)) group.business.push({clientAttempt: source.clientAttempt, sequence: source.sequence, mode: source.mode, padded: source.padded, round: source.round, stages});
    }
  }
  const candidates = new Map();
  for (const [id, group] of groups) {
    if (group.cpu.length !== 1 || group.markers.length !== 1) continue;
    const marker = group.markers[0];
    if (!candidates.has(marker.clientAttempt)) candidates.set(marker.clientAttempt, []);
    candidates.get(marker.clientAttempt).push({requestIdHash: digest(id), ...group.cpu[0], ...marker, business: group.business});
  }
  const records = [], missing = [], conflicts = [];
  for (const item of expected) {
    const matched = candidates.get(item.clientAttempt) ?? [];
    if (matched.length !== 1) {(matched.length ? conflicts : missing).push(item.clientAttempt); continue;}
    const record = matched[0];
    if (record.kind !== (item.kind === 'readiness' ? 'readiness' : 'phase')) {conflicts.push(item.clientAttempt); continue;}
    if (item.httpStatus !== null && item.httpStatus !== undefined && record.status !== item.httpStatus) {conflicts.push(item.clientAttempt); continue;}
    if (record.versionHash !== item.expectedVersionHash) {conflicts.push(item.clientAttempt); continue;}
    const business = record.business.filter(value => value.clientAttempt === item.clientAttempt);
    if (item.kind === 'probe' && (business.length !== 1 || business[0].sequence !== item.sequence || business[0].mode !== item.mode || business[0].padded !== item.padded || business[0].round !== item.round)) {conflicts.push(item.clientAttempt); continue;}
    if (item.stages && business.length === 1 && JSON.stringify(safeCounters(item.stages)) !== JSON.stringify(business[0].stages)) {conflicts.push(item.clientAttempt); continue;}
    records.push({clientAttempt: item.clientAttempt, kind: item.kind, sequence: item.sequence, mode: item.mode ?? null, padded: item.padded ?? null,
      requestIdHash: record.requestIdHash, cpuTimeMs: record.cpuTimeMs, wallTimeMs: record.wallTimeMs, outcome: record.outcome,
      serverHttpStatus: record.status, versionMatched: true, stages: business.length === 1 ? business[0].stages : null});
  }
  return {expectedCalls: expected.length, linkedCalls: records.length, missing, conflicts, rejectedEvents: rejected, uniqueLogEvents: ids.size,
    complete: records.length === expected.length && !missing.length && !conflicts.length && rejected === 0,
    records, cpuUnits: 'ms; official invocation log values rounded down', exactFractionalCpuProven: false, freeBudgetApproved: false};
}

export async function collectStageTelemetry({api, account, workerName, from, to, expected, pause = async () => {}, publish = async () => {}}) {
  assert.match(account, /^[a-f0-9]{32}$/); assert.match(workerName, /^gaintrace-phase-controls-[0-9]{2}$/);
  assert.ok(Number.isSafeInteger(from) && Number.isSafeInteger(to) && from < to && to - from <= 1800000);
  let last;
  for (let sample = 1; sample <= 3; sample++) {
    const body = {queryId: workerName + '-bounded-events', timeframe: {from, to}, view: 'events', limit: 512, dry: true,
      parameters: {filterCombination: 'and', filters: [{key: '$metadata.service', operation: 'eq', type: 'string', value: workerName}]}};
    try {
      const response = await api('/accounts/' + account + '/workers/observability/telemetry/query', 'POST', body);
      const events = response.result?.events?.events; assert.ok(Array.isArray(events));
      const linked = correlateStageTelemetry(events, {workerName, from, to, expected});
      last = {sample, available: true, timeRange: {from, to}, ...linked, queryCompleted: response.result?.run?.status === 'COMPLETED', truncated: events.length === 512 || (response.result?.events?.count ?? events.length) > events.length};
      last.complete = linked.complete && last.queryCompleted && !last.truncated;
    } catch (error) {
      last = {sample, available: false, complete: false, httpStatus: error?.diagnostics?.httpStatus ?? null, rawDataWithheld: true};
    }
    await publish(last);
    if (last.complete || !last.available) break; if (sample < 3) await pause(15000);
  }
  return last;
}
