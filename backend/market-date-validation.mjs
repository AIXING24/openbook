import originalValidation, {mockMarketEvidence} from './market-validation.mjs';
import {assessValuationEvidence} from './market-evidence.mjs';
import {assessDateCachedEvidence} from './diagnostics/date-evidence.mjs';
import {dateAbKinds} from './market-date-ab.mjs';

const fixtures = new Map([5, 50].map(count => [count, mockMarketEvidence(count)]));
const respond = (body, status = 200) => Response.json(body, {status, headers: {'cache-control': 'no-store'}});

export function marketDateValidation(validation = originalValidation) {
  return {async fetch(request, env) {
    const url = new URL(request.url), kind = url.searchParams.get('kind');
    const authorization = await validation.fetch(new Request(new URL('/validation/status', url), {method: request.method, headers: request.headers}), env);
    if (!authorization.ok) return authorization;
    if (url.pathname !== '/validation/market' || !dateAbKinds.includes(kind)) return respond({error: 'Synthetic date comparison route only'}, 404);
    const count = Number(kind.split('-').at(-1)), assess = kind.startsWith('baseline-') ? assessValuationEvidence : assessDateCachedEvidence;
    const result = assess(fixtures.get(count));
    return respond({version: 'market-date-ab v0.3.6', kind, synthetic: true, status: result.status, instruments: count, issues: result.issues?.length ?? 0, realLedgerWrites: false});
  }};
}

export default marketDateValidation();
