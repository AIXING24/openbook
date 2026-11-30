import {assessValuationEvidence, marketCloseAt} from '../market-evidence.mjs';
import {assessDateCachedEvidence} from './date-evidence.mjs';
import {mockMarketEvidence} from '../market-validation.mjs';
import {runtimeKinds} from './runtime-probes.mjs';

const fixtures = new Map([5, 50].map(count => [count, mockMarketEvidence(count)]));
export default {fetch(request) {
  const url = new URL(request.url), kind = url.searchParams.get('kind'), mode = url.searchParams.get('mode');
  if (request.method !== 'GET' || url.pathname !== '/local-runtime') return Response.json({error: 'Local diagnosis only'}, {status: 404});
  if (kind === 'control') return Response.json({synthetic: true, status: 'control-only', cloudCpuMeasured: false});
  if (kind === 'prewarm') {
    for (const [market, time] of [['us', '16:00'], ['hk', '16:10'], ['sh', '15:00'], ['sz', '15:00']]) marketCloseAt('2026-11-24', market, time);
    return Response.json({synthetic: true, status: 'four-closes-verified', cloudCpuMeasured: false});
  }
  if (!runtimeKinds.includes(kind) || !['single', 'sample'].includes(mode)) return Response.json({error: 'Unsupported local probe'}, {status: 404});
  const count = Number(kind.split('-').at(-1)), fixture = fixtures.get(count), before = JSON.stringify(fixture);
  const gate = kind.startsWith('baseline-') ? assessValuationEvidence : assessDateCachedEvidence, calls = mode === 'sample' ? 512 : 1;
  let verified = 0;
  for (let index = 0; index < calls; index++) {
    const result = gate(fixture);
    if (result.status === 'verified-candidate' && result.prices.length === count) verified++;
  }
  return Response.json({synthetic: true, kind, calls, verified, inputUnchanged: before === JSON.stringify(fixture), cloudCpuMeasured: false});
}};
