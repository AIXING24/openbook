import {read, all, statement} from '../storage.mjs';
import {uploadBounds} from './evidence-upload.mjs';
import {diagnosticEvidenceStep} from './evidence-shards.mjs';

const wideCurrent = 'SELECT j.*,u.header,u.accepted,u.root,u.expected_root,u.sessions,u.prices,u.actions,u.instruments,c.job active_job,c.version active_version FROM diag_jobs j JOIN diag_uploads u ON u.job=j.id LEFT JOIN diag_contexts c ON c.account=j.account AND c.date=j.date WHERE j.id=? AND j.account=?';
const narrowCurrent = 'SELECT j.id,j.version,j.expires_at,j.phase,j.cursor,u.accepted,u.root,u.expected_root,u.sessions,u.prices,u.actions,u.instruments,c.job active_job,c.version active_version FROM diag_jobs j JOIN diag_uploads u ON u.job=j.id LEFT JOIN diag_contexts c ON c.account=j.account AND c.date=j.date WHERE j.id=? AND j.account=?';

export function projectUploadStateDatabase(database) {
  return {prepare(sql) {return database.prepare(sql === wideCurrent ? narrowCurrent : sql);}, batch: database.batch.bind(database)};
}

export async function assembleCombinedUpload(db, job, token, stepGuard) {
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
    const rows = await all(db, `SELECT bucket,payload,ordinal FROM (
      SELECT 0 bucket,payload,ordinal FROM (SELECT payload,ordinal FROM diag_records WHERE job=? AND kind='sessions' AND tc=? AND market=? AND date=? ORDER BY ordinal LIMIT 2)
      UNION ALL SELECT 1 bucket,payload,ordinal FROM (SELECT payload,ordinal FROM diag_records WHERE job=? AND kind='sessions' AND generic=1 AND market=? AND date=? AND NOT EXISTS(SELECT 1 FROM diag_records WHERE job=? AND kind='sessions' AND tc=? AND market=? AND date=?) ORDER BY ordinal LIMIT 2)
      UNION ALL SELECT 2 bucket,payload,ordinal FROM (SELECT payload,ordinal FROM diag_records WHERE job=? AND kind='prices' AND tc=? ORDER BY ordinal LIMIT 2)
      UNION ALL SELECT 3 bucket,payload,ordinal FROM (SELECT payload,ordinal FROM diag_records WHERE job=? AND kind='actionChecks' AND tc=? ORDER BY ordinal LIMIT 2)
    ) ORDER BY bucket,ordinal`, job.id, tc, market, job.date, job.id, market, job.date, job.id, tc, market, job.date, job.id, tc, job.id, tc);
    sessions = rows.filter(entry => entry.bucket < 2).map(entry => JSON.parse(entry.payload));
    prices = rows.filter(entry => entry.bucket === 2).map(entry => JSON.parse(entry.payload));
    actionChecks = rows.filter(entry => entry.bucket === 3).map(entry => JSON.parse(entry.payload));
  }
  const payload = JSON.stringify({instrument, sessions, prices, actionChecks});
  if (new TextEncoder().encode(payload).byteLength > uploadBounds.assembledBytes) throw Error('Assembled diagnostic record exceeds bound');
  return {statements: [stepGuard('assemble', job.cursor + 1), statement(db, 'INSERT INTO diag_inputs(job,ordinal,payload) SELECT ?,?,? WHERE EXISTS(SELECT 1 FROM diag_jobs WHERE id=? AND token=?)', job.id, job.cursor, payload, job.id, token)], response: {status: 'progress', phase: 'assemble', processed: 1, closeConversions: 0}};
}

export function combinedUploadStep(db, account, id, clock, options = {}) {
  return diagnosticEvidenceStep(db, account, id, clock, {...options, assemble: assembleCombinedUpload});
}
