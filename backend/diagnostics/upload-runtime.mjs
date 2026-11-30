import {beginDiagnosticUpload, appendDiagnosticUpload, sealDiagnosticUpload, diagnosticUploadState, uploadBounds} from './evidence-upload.mjs';
import {diagnosticEvidenceStep, diagnosticEvidenceResult, invalidateDiagnosticEvidence} from './evidence-shards.mjs';

async function boundedBody(request) {
  const reader = request.body?.getReader();
  if (!reader) throw Error('Missing request');
  const decoder = new TextDecoder('utf-8', {fatal: true});
  let size = 0, text = '';
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > uploadBounds.requestBytes) {await reader.cancel(); throw Error('Request exceeds bound');}
      text += decoder.decode(next.value, {stream: true});
    }
    return JSON.parse(text + decoder.decode());
  } finally {reader.releaseLock();}
}

export function createUploadRuntime({clock = () => 1000000, actions = null, onAction = () => {}, step = diagnosticEvidenceStep} = {}) {return {async fetch(request, env) {
  if (env.LOCAL_DIAGNOSTICS !== 'synthetic-upload-only' || new URL(request.url).pathname !== '/local-upload' || request.method !== 'POST') return Response.json({error: 'Local synthetic diagnostics only'}, {status: 404});
  try {
    const body = await boundedBody(request), account = body.account, now = clock();
    if (!['fixture-alice', 'fixture-bob'].includes(account)) return Response.json({error: 'Synthetic account required'}, {status: 400});
    if (actions && !actions.includes(body.action)) return Response.json({error: 'Disabled cloud diagnostic action'}, {status: 405});
    onAction(body.action);
    if (body.action === 'begin') return Response.json(await beginDiagnosticUpload(env.DB, account, body.key, body.header, body.version, now));
    if (body.action === 'append') return Response.json(await appendDiagnosticUpload(env.DB, account, body.id, body.part, now));
    if (body.action === 'seal') return Response.json(await sealDiagnosticUpload(env.DB, account, body.id, now));
    if (body.action === 'state') return Response.json(await diagnosticUploadState(env.DB, account, body.id, now));
    if (body.action === 'step') return Response.json(await step(env.DB, account, body.id, now));
    if (body.action === 'result') return Response.json({result: await diagnosticEvidenceResult(env.DB, account, body.id, now)});
    if (body.action === 'race') return Response.json(await appendDiagnosticUpload(env.DB, account, body.id, body.part, now, {beforeCommit: async () => {await appendDiagnosticUpload(env.DB, account, body.id, body.part, now);}}));
    if (body.action === 'failure') {
      const db = {prepare: env.DB.prepare.bind(env.DB), batch: statements => env.DB.batch([...statements, env.DB.prepare('INSERT INTO diag_absent VALUES(1)')])};
      try {await appendDiagnosticUpload(db, account, body.id, body.part, now);} catch {return Response.json({status: 'injected-failure'});}
      throw Error('Expected local failure');
    }
    if (body.action === 'invalidate') {await invalidateDiagnosticEvidence(env.DB, account, body.date, 'fixture-invalidated'); return Response.json({status: 'invalidated'});}
    return Response.json({error: 'Unknown local probe'}, {status: 404});
  } catch {return Response.json({error: 'Invalid local synthetic upload'}, {status: 400});}
}};}

export default createUploadRuntime();
