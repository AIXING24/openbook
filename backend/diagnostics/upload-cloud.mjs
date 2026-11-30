import {createUploadRuntime} from './upload-runtime.mjs';

export function meteredDatabase(database) {
  const metrics = {queries: 0, rowsRead: 0, rowsWritten: 0, sqlDurationMs: 0, complete: true}, originals = new WeakMap();
  function record(result) {
    metrics.queries++;
    const meta = result?.meta;
    if (!meta || !Number.isSafeInteger(meta.rows_read) || meta.rows_read < 0 || !Number.isSafeInteger(meta.rows_written) || meta.rows_written < 0) metrics.complete = false;
    else {metrics.rowsRead += meta.rows_read; metrics.rowsWritten += meta.rows_written;}
    const duration = meta?.timings?.sql_duration_ms ?? meta?.duration;
    if (Number.isFinite(duration) && duration >= 0) metrics.sqlDurationMs += duration;
  }
  function wrap(raw) {
    const query = {bind(...values) {return wrap(raw.bind(...values));}, async first() {const result = await raw.all(); record(result); return result.results?.[0] ?? null;}, async all() {const result = await raw.all(); record(result); return result;}, async run() {const result = await raw.run(); record(result); return result;}};
    originals.set(query, raw); return query;
  }
  return {metrics, database: {prepare(sql) {return wrap(database.prepare(sql));}, async batch(queries) {const result = await database.batch(queries.map(query => originals.get(query))); result.forEach(record); return result;}}};
}

export function createCloudUploadRuntime({step} = {}) {return {async fetch(request, env) {
  const now = Date.now(), start = Date.parse(env.VALIDATION_STARTED_AT), expiry = Date.parse(env.VALIDATION_EXPIRES_AT);
  if (env.VALIDATION_MODE !== 'isolated-upload-only' || !Number.isFinite(start) || !Number.isFinite(expiry) || expiry <= start || expiry - start > 3600000 || now < start || now >= expiry || !/^[a-f0-9]{64}$/.test(env.VALIDATION_TOKEN ?? '') || request.headers.get('authorization') !== 'Bearer ' + env.VALIDATION_TOKEN) return Response.json({error: 'Isolated upload authorization required'}, {status: 401});
  const sequence = request.headers.get('x-validation-sequence');
  if (!/^[1-9][0-9]{0,3}$/.test(sequence ?? '') || Number(sequence) > 2000 || new URL(request.url).pathname !== '/local-upload' || request.method !== 'POST') return Response.json({error: 'Bounded cloud upload request required'}, {status: 400});
  const metered = meteredDatabase(env.DB);
  let action = 'unparsed';
  const runtime = createUploadRuntime({clock: () => now, actions: ['begin', 'append', 'seal', 'state', 'step', 'result'], onAction: value => {action = value;}, step});
  const response = await runtime.fetch(request, {DB: metered.database, LOCAL_DIAGNOSTICS: 'synthetic-upload-only'}), headers = new Headers(response.headers);
  headers.set('cache-control', 'no-store');
  headers.set('x-validation-sequence', sequence);
  headers.set('x-validation-db', JSON.stringify(metered.metrics));
  console.log(JSON.stringify({event: 'gaintrace-upload-step', sequence: Number(sequence), action, status: response.status, database: metered.metrics}));
  return new Response(response.body, {status: response.status, headers});
}};}

export default createCloudUploadRuntime();
