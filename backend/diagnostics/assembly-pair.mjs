import {read, all, statement} from '../storage.mjs';
import {uploadBounds} from './evidence-upload.mjs';
import {diagnosticEvidenceStep} from './evidence-shards.mjs';

export async function assemblePairedUpload(db, job, token, stepGuard) {
  const row = await read(db, "SELECT payload FROM diag_records WHERE job=? AND kind='instruments' AND ordinal=?", job.id, job.cursor);
  if (!row) {
    const count = await read(db, 'SELECT count(*) count FROM diag_inputs WHERE job=?', job.id);
    if (job.cursor !== job.expected || count.count !== job.expected) return {response: {status: 'pending', reason: 'missing-upload-input'}};
    return {statements: [stepGuard('closes', 0)], response: {status: 'progress', phase: 'assemble', processed: 0, closeConversions: 0}};
  }
  const instrument = JSON.parse(row.payload), tc = instrument?.tc;
  let sessions = [], prices = [], actionChecks = [];
  if (typeof tc === 'string') {
    const market = typeof instrument.mkt === 'string' ? instrument.mkt : null;
    const matching = (kind, predicate, values) => statement(db, `SELECT payload FROM diag_records WHERE job=? AND kind=? AND ${predicate} ORDER BY ordinal LIMIT 2`, job.id, kind, ...values);
    const specific = await matching('sessions', 'tc=? AND market=? AND date=?', [tc, market, job.date]).all();
    sessions = specific.results.map(entry => JSON.parse(entry.payload));
    if (!sessions.length) {
      const rows = await all(db, 'SELECT payload FROM diag_records WHERE job=? AND kind=? AND generic=1 AND market=? AND date=? ORDER BY ordinal LIMIT 2', job.id, 'sessions', market, job.date);
      sessions = rows.map(entry => JSON.parse(entry.payload));
    }
    const results = await db.batch([matching('prices', 'tc=?', [tc]), matching('actionChecks', 'tc=?', [tc])]);
    if (!Array.isArray(results) || results.length !== 2 || results.some(result => result?.success === false || !Array.isArray(result?.results))) throw Error('Incomplete diagnostic read pair');
    prices = results[0].results.map(entry => JSON.parse(entry.payload));
    actionChecks = results[1].results.map(entry => JSON.parse(entry.payload));
  }
  const payload = JSON.stringify({instrument, sessions, prices, actionChecks});
  if (new TextEncoder().encode(payload).byteLength > uploadBounds.assembledBytes) throw Error('Assembled diagnostic record exceeds bound');
  return {statements: [stepGuard('assemble', job.cursor + 1), statement(db, 'INSERT INTO diag_inputs(job,ordinal,payload) SELECT ?,?,? WHERE EXISTS(SELECT 1 FROM diag_jobs WHERE id=? AND token=?)', job.id, job.cursor, payload, job.id, token)], response: {status: 'progress', phase: 'assemble', processed: 1, closeConversions: 0}};
}

export function pairedUploadStep(db, account, id, clock, options = {}) {
  return diagnosticEvidenceStep(db, account, id, clock, {...options, assemble: assemblePairedUpload});
}
