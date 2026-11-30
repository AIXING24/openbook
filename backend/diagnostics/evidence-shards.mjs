import {marketCloseAt} from '../market-evidence.mjs';
import {validDate} from '../validation.mjs';
import {read, statement} from '../storage.mjs';
import {preparedEvidenceGate} from './prepared-evidence.mjs';
import {assembleDiagnosticUpload} from './evidence-upload.mjs';

const prefixReasons = ['daily-window-not-ready', 'legacy-trade-date-basis-unverified'];
const fxReasons = ['fx-date-unverified', 'fx-provider-not-approved', 'fx-reference-invalid'];
const closeKey = (date, market, time) => JSON.stringify([date, market, time]);
const encode = (value, limit) => {
  const text = JSON.stringify(value);
  if (new TextEncoder().encode(text).byteLength > limit) throw Error('Local prototype evidence exceeds bound');
  return text;
};

export async function stageDiagnosticEvidence(db, account, input, version, clock) {
  if (!['fixture-alice', 'fixture-bob'].includes(account) || typeof version !== 'string' || !version || version.length > 200 || !Number.isFinite(clock)) throw Error('Synthetic account/version required');
  if (!validDate(input.date) || !Number.isFinite(input.now) || input.now < 0 || !Array.isArray(input.instruments) || !input.instruments.length || input.instruments.length > 50 || !input.approvedProviders || typeof input.approvedProviders !== 'object') throw Error('Unsupported local evidence shape');
  for (const name of ['sessions', 'prices', 'actionChecks']) if (!Array.isArray(input[name]) || input[name].length > 50) throw Error('Unsupported local evidence shape');
  const id = crypto.randomUUID(), {instruments, prices, actionChecks, ...metadata} = input;
  metadata.targetAt = Date.parse(input.date + 'T23:00:00Z');
  const metadataText = encode(metadata, 24000), keys = new Map();
  for (const session of input.sessions) {
    const date = session?.priceDate ?? null, market = session?.mkt ?? null, time = session?.closeTime ?? null;
    keys.set(closeKey(date, market, time), {date, market, time});
  }
  const statements = [statement(db, 'INSERT INTO diag_jobs(id,account,date,version,metadata,expected,expires_at) VALUES(?,?,?,?,?,?,?)', id, account, input.date, version, metadataText, instruments.length, clock + 600000)];
  for (const [ordinal, [key, entry]] of [...keys.entries()].entries()) statements.push(statement(db, 'INSERT INTO diag_closes(job,ordinal,close_key,date,market,time) VALUES(?,?,?,?,?,?)', id, ordinal, key, entry.date, entry.market, entry.time));
  for (const [ordinal, instrument] of instruments.entries()) {
    const payload = encode({instrument, prices: prices.filter(price => price?.tc === instrument?.tc), actionChecks: actionChecks.filter(check => check?.tc === instrument?.tc)}, 12000);
    statements.push(statement(db, 'INSERT INTO diag_inputs(job,ordinal,payload) VALUES(?,?,?)', id, ordinal, payload));
  }
  statements.push(statement(db, 'INSERT INTO diag_contexts(account,date,version,job) VALUES(?,?,?,?) ON CONFLICT(account,date) DO UPDATE SET version=excluded.version,job=excluded.job', account, input.date, version, id));
  await db.batch(statements);
  return id;
}

export async function invalidateDiagnosticEvidence(db, account, date, version) {
  await statement(db, 'UPDATE diag_contexts SET version=? WHERE account=? AND date=?', version, account, date).run();
}

export async function diagnosticEvidenceResult(db, account, id, clock) {
  const row = await read(db, 'SELECT j.result FROM diag_jobs j JOIN diag_contexts c ON c.account=j.account AND c.date=j.date AND c.job=j.id AND c.version=j.version WHERE j.id=? AND j.account=? AND j.phase=\'finished\' AND j.expires_at>?', id, account, clock);
  return row?.result ? JSON.parse(row.result) : null;
}

export async function diagnosticEvidenceStep(db, account, id, clock, {beforeCommit = async () => {}, assemble = assembleDiagnosticUpload} = {}) {
  if (!Number.isFinite(clock)) throw Error('Invalid diagnostic clock');
  const job = await read(db, 'SELECT j.*,c.version active_version,c.job active_job FROM diag_jobs j LEFT JOIN diag_contexts c ON c.account=j.account AND c.date=j.date WHERE j.id=? AND j.account=?', id, account);
  if (!job) return {status: 'not-found'};
  if (job.active_job !== id || job.active_version !== job.version) return {status: 'revision-changed'};
  if (job.expires_at <= clock) return {status: 'expired'};
  if (job.phase === 'finished') return {status: 'already-finished'};
  if (job.phase === 'uploading') return {status: 'upload-incomplete'};
  const token = crypto.randomUUID();
  const guard = (phase, cursor) => statement(db, "UPDATE diag_jobs SET phase=?,cursor=?,token=? WHERE id=? AND account=? AND phase=? AND cursor=? AND EXISTS(SELECT 1 FROM diag_contexts WHERE account=diag_jobs.account AND date=diag_jobs.date AND job=diag_jobs.id AND version=diag_jobs.version) AND (phase<>'finalize' OR (cursor=expected AND expected=(SELECT count(*) FROM diag_inputs WHERE job=diag_jobs.id) AND NOT EXISTS(SELECT 1 FROM diag_inputs WHERE job=diag_jobs.id AND result IS NULL)))", phase, cursor, token, id, account, job.phase, job.cursor);
  let statements, response;
  if (job.phase === 'assemble') {
    const assembled = await assemble(db, job, token, guard);
    if (!assembled.statements) return assembled.response;
    statements = assembled.statements; response = assembled.response;
  } else if (job.phase === 'closes') {
    const entry = await read(db, 'SELECT * FROM diag_closes WHERE job=? AND ordinal=?', id, job.cursor);
    if (!entry) {statements = [guard('instruments', 0)]; response = {status: 'progress', phase: 'closes', processed: 0, closeConversions: 0};}
    else {
      let timestamp = null;
      try {timestamp = marketCloseAt(entry.date, entry.market, entry.time);} catch {}
      statements = [guard('closes', job.cursor + 1), statement(db, 'UPDATE diag_closes SET state=?,timestamp=? WHERE job=? AND ordinal=? AND EXISTS(SELECT 1 FROM diag_jobs WHERE id=? AND token=?)', timestamp === null ? 'invalid' : 'resolved', timestamp, id, job.cursor, id, token)];
      response = {status: 'progress', phase: 'closes', processed: 1, closeConversions: 1};
    }
  } else if (job.phase === 'instruments') {
    const row = await read(db, 'SELECT payload FROM diag_inputs WHERE job=? AND ordinal=?', id, job.cursor);
    if (!row && job.cursor !== job.expected) return {status: 'pending', reason: 'missing-input'};
    if (!row) {statements = [guard('finalize', job.cursor)]; response = {status: 'progress', phase: 'instruments', processed: 0, closeConversions: 0};}
    else {
      const piece = JSON.parse(row.payload), metadata = JSON.parse(job.metadata), tc = piece.instrument?.tc, market = piece.instrument?.mkt;
      metadata.sessions = piece.sessions ?? metadata.sessions;
      const seenBefore = typeof tc === 'string' ? await read(db, 'SELECT 1 found FROM diag_inputs WHERE job=? AND seen_tc=? AND ordinal<? LIMIT 1', id, tc, job.cursor) : null;
      const specific = typeof tc === 'string' ? metadata.sessions.filter(session => session?.tc === tc && session.mkt === market && session.date === metadata.date) : [];
      const matching = typeof tc === 'string' ? specific.length ? specific : metadata.sessions.filter(session => session?.mkt === market && session.date === metadata.date && !session.tc) : [];
      const session = matching.length === 1 ? matching[0] : null;
      const key = closeKey(session?.priceDate, market, session?.closeTime);
      const proof = session ? await read(db, 'SELECT state,timestamp,close_key FROM diag_closes WHERE job=? AND close_key=?', id, key) : null;
      const resolve = (date, mkt, time) => {
        if (!proof || proof.state !== 'resolved' || proof.close_key !== closeKey(date, mkt, time) || !Number.isFinite(proof.timestamp)) throw Error('Close proof unavailable');
        return proof.timestamp;
      };
      const seen = new Set(seenBefore ? [tc] : []), result = preparedEvidenceGate(resolve, seen)({...metadata, instruments: [piece.instrument], prices: piece.prices, actionChecks: piece.actionChecks});
      statements = [guard('instruments', job.cursor + 1), statement(db, 'UPDATE diag_inputs SET result=?,seen_tc=? WHERE job=? AND ordinal=? AND EXISTS(SELECT 1 FROM diag_jobs WHERE id=? AND token=?)', JSON.stringify(result), typeof tc === 'string' && seen.has(tc) ? tc : null, id, job.cursor, id, token)];
      response = {status: 'progress', phase: 'instruments', processed: 1, closeConversions: 0};
    }
  } else if (job.phase === 'finalize') {
    const common = [...prefixReasons, ...fxReasons].map(reason => "'" + reason + "'").join(','), prefixes = prefixReasons.map(reason => "'" + reason + "'").join(','), suffixes = fxReasons.map(reason => "'" + reason + "'").join(',');
    const issues = `(WITH entries AS (SELECT i.ordinal,e.key slot,e.value issue,json_extract(e.value,'$.reason') reason FROM diag_inputs i,json_each(i.result,'$.issues') e WHERE i.job=j.id), ranked AS (SELECT *,row_number() OVER(PARTITION BY CASE WHEN reason IN (${common}) THEN reason ELSE ordinal||':'||slot END ORDER BY ordinal,slot) rank FROM entries) SELECT COALESCE(json_group_array(json(issue)),'[]') FROM (SELECT issue FROM ranked WHERE rank=1 ORDER BY CASE WHEN reason IN (${prefixes}) THEN 0 WHEN reason IN (${suffixes}) THEN 2 ELSE 1 END,ordinal,slot))`;
    const payload = `CASE WHEN EXISTS(SELECT 1 FROM diag_inputs WHERE job=j.id AND json_extract(result,'$.status')<>'verified-candidate') THEN json_object('status','pending','date',j.date,'targetAt',json_extract(j.metadata,'$.targetAt'),'issues',json(${issues})) ELSE json_object('status','verified-candidate','date',j.date,'targetAt',json_extract(j.metadata,'$.targetAt'),'prices',json((SELECT json_group_array(json_extract(result,'$.prices[0]')) FROM (SELECT result FROM diag_inputs WHERE job=j.id ORDER BY ordinal))),'fx',json(json_set(json_extract(j.metadata,'$.fx'),'$.carriedFromPreviousReferenceDate',json(CASE WHEN json_extract(j.metadata,'$.fxDate')<j.date THEN 'true' ELSE 'false' END))),'notes',json(?)) END`;
    statements = [guard('finished', job.cursor), statement(db, `UPDATE diag_jobs AS j SET result=${payload} WHERE j.id=? AND j.token=? AND j.cursor=j.expected AND NOT EXISTS(SELECT 1 FROM diag_inputs WHERE job=j.id AND result IS NULL)`, JSON.stringify(['Candidate evidence only; no database write or production activation.', 'FX uses an informational reference rate, not an execution or exact market-close rate.']), id, token)];
    response = {status: 'finished', phase: 'finalize', processed: 0, closeConversions: 0};
  } else throw Error('Unknown diagnostic phase');
  await beforeCommit();
  const results = await db.batch(statements);
  if (!results[0].meta.changes) return {status: 'conflict'};
  if (job.phase === 'finalize' && !results[1].meta.changes) return {status: 'pending', reason: 'incomplete'};
  return response;
}
