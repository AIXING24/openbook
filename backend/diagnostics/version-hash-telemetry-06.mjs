import {createHash} from 'node:crypto';
import {collectStageTelemetry} from './stage-telemetry.mjs';
import {assemblyCloudRequests, assemblyCloudPlan as plan} from './version-hash-plan-06.mjs';

function invocationMarker(source) {
  try {
    if (typeof source === 'string') source = JSON.parse(source);
    if (typeof source?.message === 'string' && !source.event) source = JSON.parse(source.message);
    return source?.event === 'gaintrace-stage-invocation' ? source : null;
  } catch {
    return null;
  }
}

export function summarizeVersionHashPairs(records) {
  const verified = new Map(records.map(record => [record.clientAttempt, record]));
  const slots = assemblyCloudRequests();
  const pairs = [];
  for (let index = 0; index < slots.length; index += 2) {
    const first = slots[index];
    const second = slots[index + 1];
    const cachedSlot = first.versionPolicy === 'cached' ? first : second;
    const freshSlot = cachedSlot === first ? second : first;
    const cached = verified.get(plan.readinessRequests + cachedSlot.sequence);
    const fresh = verified.get(plan.readinessRequests + freshSlot.sequence);
    const pair = {mode: first.mode, padded: first.padded, round: first.round, firstPolicy: first.versionPolicy,
      cachedAttempt: plan.readinessRequests + cachedSlot.sequence, freshAttempt: plan.readinessRequests + freshSlot.sequence};
    if (!cached || !fresh || cached.serverHttpStatus !== 200 || fresh.serverHttpStatus !== 200 ||
        cached.outcome !== 'ok' || fresh.outcome !== 'ok') {
      pairs.push({...pair, status: 'unavailable', deltaCpuMs: null});
    } else {
      const equalMetrics = ['admission', 'business', 'release'].every(stage =>
        ['sdkCalls', 'sqlStatements', 'resultRowsJsonBytes', 'rowsWritten'].every(key =>
          fresh.stages?.[stage]?.[key] !== undefined && fresh.stages[stage][key] === cached.stages?.[stage]?.[key]));
      const status = !equalMetrics ? 'different-work' : cached.cacheHit === true ? 'cache-hit' : 'cache-miss';
      pairs.push({...pair, status, deltaCpuMs: status === 'cache-hit' ? cached.cpuTimeMs - fresh.cpuTimeMs : null});
    }
  }
  return {pairs, cacheHitPairs: pairs.filter(pair => pair.status === 'cache-hit').length,
    cacheMissPairs: pairs.filter(pair => pair.status === 'cache-miss').length};
}

export async function collectVersionHashTelemetry({api, workerName, from, to, expected, publish, ...options}) {
  const byAttempt = new Map(expected.map(item => [item.clientAttempt, item]));
  let markers, latest;
  await collectStageTelemetry({...options, workerName, from, to, expected,
    async api(path, method, body) {
      markers = new Map();
      const result = await api(path, method, body);
      const seen = new Set();
      for (const event of result.result?.events?.events ?? []) {
        const meta = event?.$metadata;
        if (meta?.service !== workerName || typeof meta.requestId !== 'string' || typeof meta.id !== 'string' || seen.has(meta.id) ||
            !Number.isFinite(event.timestamp) || event.timestamp < from || event.timestamp > to) continue;
        seen.add(meta.id);
        const marker = invocationMarker(event.source);
        if (marker) markers.set(createHash('sha256').update(meta.requestId).digest('hex'), marker);
      }
      return result;
    },
    async publish(result) {
      const proofConflicts = [];
      const records = [];
      for (const record of result.records ?? []) {
        const marker = markers.get(record.requestIdHash);
        const expectedProof = byAttempt.get(record.clientAttempt);
        const policy = expectedProof?.versionPolicy;
        const hit = expectedProof?.cacheHit;
        if (!marker || marker.clientAttempt !== record.clientAttempt || marker.versionPolicy !== policy ||
            typeof hit !== 'boolean' || marker.hashCacheHit !== hit) {
          proofConflicts.push(record.clientAttempt);
          continue;
        }
        records.push({...record, versionPolicy: policy, cacheHit: hit});
      }
      latest = {...result, records, linkedCalls: records.length, proofConflicts,
        complete: result.complete && proofConflicts.length === 0, ...summarizeVersionHashPairs(records)};
      await publish(latest);
    }
  });
  return latest;
}
