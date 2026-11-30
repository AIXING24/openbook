export const dateAbKinds = ['baseline-5', 'dateonly-5', 'baseline-50', 'dateonly-50'];
export const dateAbLimitations = 'Whole-request CPU with shared status authorization and identical response schema. Both fixtures prebuilt at module scope; original and date-only gates share the unchanged IANA formatter module. Six samples per condition, interleaved forward/reverse order; same isolate or cold start not proven. No production replacement, source or ledger. Small observed distributions and paired differences are not causal estimates, long-run headroom or billing verification.';

export function dateAbMarketKinds(runId) {
  if (runId !== 'cpu-date-ab-01') throw Error('A fixed date-only comparison run is required');
  const wave = [...dateAbKinds, ...dateAbKinds.toReversed()];
  return [...Array.from({length: 3}, () => wave).flat(), 'unauthorized', 'blocked-source'];
}

export function dateAbResultPassed(kind, result) {
  if (kind === 'unauthorized') return result.httpStatus === 401;
  if (kind === 'blocked-source') return result.httpStatus === 404;
  return dateAbKinds.includes(kind) && result.httpStatus === 200 && result.payload?.kind === kind && result.payload.status === 'verified-candidate' && result.payload.synthetic === true && result.payload.realLedgerWrites === false && result.payload.instruments === Number(kind.split('-').at(-1)) && result.payload.issues === 0;
}

export function summarizeDateAb(correlation) {
  const groups = dateAbKinds.map(kind => {
    const calls = correlation.calls.filter(call => call.clientKind === kind);
    const samples = calls.map(call => call.correlatedBucketMaximumCpuMs).filter(value => Number.isFinite(value) && value >= 0);
    const complete = correlation.sequenceComplete === true && correlation.bucketCorrelationComplete === true && calls.length === 6 && samples.length === 6 && calls.every(call => call.clientHttpStatus === 200 && call.outcome === 'ok');
    const sorted = samples.toSorted((first, second) => first - second), max = sorted.at(-1) ?? null;
    return {kind, expectedCalls: 6, observedCalls: calls.length, samplesMs: samples, complete, maxCpuMs: max, medianCpuMs: sorted.length ? (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2 : null, status: max !== null && max > 10 ? 'peak-reproduced' : complete ? 'no-peak-observed' : 'inconclusive'};
  });
  const pairs = [];
  for (let sequence = 1; sequence <= 23; sequence += 2) {
    const first = correlation.calls.find(call => call.clientSequence === sequence), second = correlation.calls.find(call => call.clientSequence === sequence + 1);
    if (!first || !second || !dateAbKinds.includes(first.clientKind) || !dateAbKinds.includes(second.clientKind) || first.clientKind.split('-').at(-1) !== second.clientKind.split('-').at(-1) || first.clientKind.split('-')[0] === second.clientKind.split('-')[0]) continue;
    const baseline = first.clientKind.startsWith('baseline-') ? first : second, candidate = first === baseline ? second : first;
    const valid = correlation.sequenceComplete === true && correlation.bucketCorrelationComplete === true && [baseline, candidate].every(call => Number.isFinite(call.correlatedBucketMaximumCpuMs) && call.correlatedBucketMaximumCpuMs >= 0 && call.clientHttpStatus === 200 && call.outcome === 'ok');
    pairs.push({sequences: [sequence, sequence + 1], instruments: Number(first.clientKind.split('-').at(-1)), firstVariant: first.clientKind.split('-')[0], baselineCpuMs: baseline.correlatedBucketMaximumCpuMs, candidateCpuMs: candidate.correlatedBucketMaximumCpuMs, candidateMinusBaselineMs: valid ? candidate.correlatedBucketMaximumCpuMs - baseline.correlatedBucketMaximumCpuMs : null});
  }
  return {groups, pairs, coldStartsProven: false, universalFreeHeadroomProven: false, rootCauseProven: false};
}
