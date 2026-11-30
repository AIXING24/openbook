import {preparedEvidenceGate} from './prepared-evidence.mjs';
import {meteredDatabase} from './upload-cloud.mjs';

export const probeModes = Object.freeze(['control', 'json4', 'db1', 'db4', 'meter4', 'large4', 'write4', 'gate']);
export const probeWorker = mode => 'gaintrace-cpu-probe-' + mode;
export const probePrefix = 'market-upload-cpu-probes-01';
export const smallProbeText = JSON.stringify({value: 'x'.repeat(1000)});
export const largeProbeText = JSON.stringify({value: 'x'.repeat(32000)});
const date = '2026-11-24', now = Date.parse('2026-11-25T00:30:00Z'), closeAt = Date.parse(date + 'T21:00:00Z');
const evidence = {date, now, dateBasis: 'market-local', approvedProviders: {'isolated-fixture': true}, instruments: [{tc: 'usFIXTURE', mkt: 'us', cur: 'USD', historyFrom: '2026-11-01'}], sessions: [{mkt: 'us', date, open: true, status: 'verified', priceDate: date, closeTime: '16:00', readyAt: closeAt + 900000, sourceUrl: 'https://fixture.invalid/calendar'}], prices: [{tc: 'usFIXTURE', date, px: 100, currency: 'USD', provider: 'isolated-fixture', adjustment: 'unadjusted', session: 'regular', status: 'final', closeAt, observedAt: now, sourceUrl: 'https://fixture.invalid/price'}], actionChecks: [{tc: 'usFIXTURE', state: 'reconciled', unresolved: false, fromDate: '2026-11-01', throughDate: date, sourceUrl: 'https://fixture.invalid/actions'}], fxDate: date, fx: {asOfDate: date, provider: 'isolated-fixture', basis: 'ECB_REFERENCE', approximate: false, rates: {CNY: 1, USD: 0.15, HKD: 1.2}, sourceUrl: 'https://fixture.invalid/fx', observedAt: now}};

export function probeGate() {
  return preparedEvidenceGate((day, market, time) => {
    if (day !== date || market !== 'us' || time !== '16:00') throw Error('Fixed synthetic close only');
    return closeAt;
  })(evidence);
}

export async function probeOperation(mode, database) {
  if (!probeModes.includes(mode)) throw Error('Fixed probe mode required');
  const metered = mode === 'meter4' ? meteredDatabase(database) : null, db = metered?.database ?? database;
  let checked = true;
  if (mode === 'gate') checked = probeGate().status === 'verified-candidate';
  else if (mode === 'json4') for (let index = 0; index < 4; index++) checked = JSON.parse(smallProbeText).value.length === 1000 && checked;
  else if (mode !== 'control') {
    const key = mode === 'large4' ? 'large' : 'small', count = mode === 'db1' ? 1 : 4;
    for (let index = 0; index < count; index++) {
      const row = await db.prepare('SELECT payload FROM diag_probe WHERE id=?').bind(key).first();
      checked = typeof row?.payload === 'string' && JSON.parse(row.payload).value.length === (key === 'large' ? 32000 : 1000) && checked;
    }
    if (mode === 'write4') await db.batch([db.prepare("UPDATE diag_probe_counter SET value=value+1 WHERE id='synthetic-only'"), db.prepare("UPDATE diag_probe_counter SET value=value+1 WHERE id='synthetic-only'")]);
  }
  return {checked, metrics: metered?.metrics ?? null};
}

export default {async fetch(request, env) {
  const now = Date.now(), start = Date.parse(env.VALIDATION_STARTED_AT), expiry = Date.parse(env.VALIDATION_EXPIRES_AT);
  if (env.VALIDATION_MODE !== 'isolated-cpu-probes-only' || !probeModes.includes(env.PROBE_MODE) || !Number.isFinite(start) || !Number.isFinite(expiry) || expiry <= start || expiry - start > 3600000 || now < start || now >= expiry || !/^[a-f0-9]{64}$/.test(env.VALIDATION_TOKEN ?? '') || request.headers.get('authorization') !== 'Bearer ' + env.VALIDATION_TOKEN) return Response.json({error: 'Isolated CPU probe authorization required'}, {status: 401});
  const sequence = request.headers.get('x-probe-sequence');
  if (request.method !== 'POST' || new URL(request.url).pathname !== '/cpu-probe' || !/^[1-9][0-9]{0,2}$/.test(sequence ?? '') || Number(sequence) > 200) return Response.json({error: 'Fixed probe request required'}, {status: 400});
  const reader = request.body?.getReader();
  if (!reader) return Response.json({error: 'Fixed probe body required'}, {status: 400});
  let size = 0, text = '';
  const decoder = new TextDecoder();
  try {
    while (true) {
      const part = await reader.read(); if (part.done) break;
      size += part.value.byteLength;
      if (size > 1024) {await reader.cancel(); return Response.json({error: 'Probe body exceeds bound'}, {status: 400});}
      text += decoder.decode(part.value, {stream: true});
    }
    let body;
    try {body = JSON.parse(text + decoder.decode());} catch {return Response.json({error: 'Fixed probe body required'}, {status: 400});}
    if (body?.probe !== 'fixed-synthetic-only') return Response.json({error: 'Fixed probe body required'}, {status: 400});
    const result = await probeOperation(env.PROBE_MODE, env.DB), headers = {'cache-control': 'no-store', 'x-probe-sequence': sequence, 'x-probe-mode': env.PROBE_MODE};
    if (result.metrics) {
      headers['x-probe-d1'] = JSON.stringify(result.metrics);
      console.log(JSON.stringify({event: 'gaintrace-probe-meta', sequence: Number(sequence), mode: env.PROBE_MODE, database: result.metrics}));
    }
    return Response.json({ok: result.checked}, {status: result.checked ? 200 : 503, headers});
  } catch {return Response.json({error: 'Synthetic probe failed'}, {status: 500});}
  finally {reader.releaseLock();}
}};
