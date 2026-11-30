import {mockMarketEvidence} from '../market-validation.mjs';
import {stageDiagnosticEvidence, diagnosticEvidenceStep, diagnosticEvidenceResult, invalidateDiagnosticEvidence} from './evidence-shards.mjs';

export default {async fetch(request, env) {
  if (env.LOCAL_DIAGNOSTICS !== 'synthetic-shards-only' || new URL(request.url).pathname !== '/local-shards' || request.method !== 'POST') return Response.json({error: 'Local synthetic diagnostics only'}, {status: 404});
  const body = await request.json(), clock = 1000000, account = body.account;
  if (!['fixture-alice', 'fixture-bob'].includes(account)) return Response.json({error: 'Synthetic account required'}, {status: 400});
  if (body.action === 'stage') {
    if (![5, 50].includes(body.count) || !['valid', 'missing-price', 'bad-fx', 'duplicate', 'early'].includes(body.scenario)) return Response.json({error: 'Fixed fixture required'}, {status: 400});
    const input = mockMarketEvidence(body.count);
    if (body.scenario === 'missing-price') input.prices.pop();
    if (body.scenario === 'bad-fx') input.fx.rates.USD = -1;
    if (body.scenario === 'duplicate') input.instruments[4] = {...input.instruments[0]};
    if (body.scenario === 'early') {input.now = Date.parse('2026-11-24T22:00:00Z'); input.dateBasis = 'legacy'; input.fx.rates.USD = -1;}
    const id = await stageDiagnosticEvidence(env.DB, account, input, body.version ?? 'fixture-v1', clock);
    return Response.json({id, synthetic: true});
  }
  if (body.action === 'step') return Response.json(await diagnosticEvidenceStep(env.DB, account, body.id, clock));
  if (body.action === 'result') return Response.json({result: await diagnosticEvidenceResult(env.DB, account, body.id, clock), cloudCpuMeasured: false});
  if (body.action === 'race') return Response.json(await diagnosticEvidenceStep(env.DB, account, body.id, clock, {beforeCommit: async () => {await diagnosticEvidenceStep(env.DB, account, body.id, clock);}}));
  if (body.action === 'failure') {
    const db = {prepare: env.DB.prepare.bind(env.DB), batch: statements => env.DB.batch([...statements, env.DB.prepare('INSERT INTO diag_absent VALUES(1)')])};
    try {await diagnosticEvidenceStep(db, account, body.id, clock);} catch {return Response.json({status: 'injected-failure'});}
    throw Error('Expected local batch failure');
  }
  if (body.action === 'invalidate') {await invalidateDiagnosticEvidence(env.DB, account, '2026-11-24', 'fixture-invalidated'); return Response.json({status: 'invalidated'});}
  return Response.json({error: 'Unknown local probe'}, {status: 404});
}};
