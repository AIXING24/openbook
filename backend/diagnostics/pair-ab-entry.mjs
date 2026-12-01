import {createCloudUploadRuntime} from './upload-cloud.mjs';
import {pairedUploadStep} from './assembly-pair.mjs';

const phases = ['uploading', 'assemble', 'closes', 'instruments', 'finalize', 'finished'];

export function countPairDatabase(database) {
  const originals = new WeakMap(), metrics = {sdkCalls: 0, sqlStatements: 0, phaseAtEntry: null};
  function inspect(result, first = false) {
    const row = first ? result : result?.results?.[0];
    if (metrics.phaseAtEntry === null && phases.includes(row?.phase)) metrics.phaseAtEntry = row.phase;
  }
  function wrap(raw) {
    const query = {
      bind(...values) {return wrap(raw.bind(...values));},
      async first(...values) {metrics.sdkCalls++; metrics.sqlStatements++; const result = await raw.first(...values); inspect(result, true); return result;},
      async all() {metrics.sdkCalls++; metrics.sqlStatements++; const result = await raw.all(); inspect(result); return result;},
      async run() {metrics.sdkCalls++; metrics.sqlStatements++; const result = await raw.run(); inspect(result); return result;}
    };
    originals.set(query, raw); return query;
  }
  return {metrics, database: {prepare(sql) {return wrap(database.prepare(sql));}, async batch(queries) {
    const bound = queries.map(query => originals.get(query));
    if (bound.some(query => !query)) throw Error('Comparison batch requires owned statements');
    metrics.sdkCalls++; metrics.sqlStatements += bound.length;
    const results = await database.batch(bound);
    for (const result of results) inspect(result);
    return results;
  }}};
}

export default {async fetch(request, env) {
  if (env.PAIR_AB_VALIDATION !== 'isolated-assembly-pair-only' || !['baseline', 'assembly-pair'].includes(env.PAIR_AB_MODE)) return Response.json({error: 'Isolated pair comparison required'}, {status: 404});
  const sequence = request.headers.get('x-validation-sequence');
  if (!/^[1-9][0-9]{0,3}$/.test(sequence ?? '') || Number(sequence) > 1200) return Response.json({error: 'Bounded pair sequence required'}, {status: 400});
  const counted = countPairDatabase(env.DB);
  const cloud = createCloudUploadRuntime(env.PAIR_AB_MODE === 'assembly-pair' ? {step: pairedUploadStep} : {});
  const response = await cloud.fetch(request, {...env, DB: counted.database});
  if (!response.headers.has('x-validation-db')) return response;
  const headers = new Headers(response.headers);
  headers.set('x-validation-sdk', JSON.stringify(counted.metrics));
  console.log(JSON.stringify({event: 'gaintrace-pair-io', sequence: Number(sequence), mode: env.PAIR_AB_MODE, ...counted.metrics}));
  return new Response(response.body, {status: response.status, headers});
}};
