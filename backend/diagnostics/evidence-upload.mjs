import {validDate} from '../validation.mjs';
import {read, statement, all} from '../storage.mjs';

const kinds = ['sessions', 'prices', 'actionChecks', 'instruments'];
export const uploadBounds = Object.freeze({headerBytes: 4096, recordBytes: 4096, requestBytes: 8192, recordsPerKind: 50, assembledBytes: 30000});
const bytes = text => new TextEncoder().encode(text).byteLength;
const hash = async text => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))].map(value => value.toString(16).padStart(2, '0')).join('');
const chain = async (root, part) => hash(root + ':' + await hash(JSON.stringify([part.sequence, part.kind, part.ordinal, part.text])));
function parse(text, bound) {
  if (typeof text !== 'string' || bytes(text) > bound) throw Error('Diagnostic upload text exceeds bound');
  return JSON.parse(text);
}
function identity(account, version, clock) {
  if (!['fixture-alice', 'fixture-bob'].includes(account) || typeof version !== 'string' || !version || version.length > 200 || !Number.isFinite(clock)) throw Error('Synthetic account/version/clock required');
}
function recordValue(kind, text) {
  const record = parse(text, uploadBounds.recordBytes);
  if (kind === 'sessions' && ['priceDate', 'mkt', 'closeTime'].some(name => record?.[name] != null && typeof record[name] !== 'string')) throw Error('Unsupported diagnostic session key');
  return record;
}
function headerValue(text) {
  const value = parse(text, uploadBounds.headerBytes), metadata = value?.metadata, counts = value?.counts;
  if (!metadata || !validDate(metadata.date) || !Number.isFinite(metadata.now) || metadata.now < 0 || !metadata.approvedProviders || typeof metadata.approvedProviders !== 'object' || kinds.some(kind => Object.hasOwn(metadata, kind))) throw Error('Unsupported diagnostic metadata');
  if (!counts || kinds.some(kind => !Number.isInteger(counts[kind]) || counts[kind] < (kind === 'instruments' ? 1 : 0) || counts[kind] > uploadBounds.recordsPerKind) || !/^[a-f0-9]{64}$/.test(value.root)) throw Error('Unsupported diagnostic manifest');
  return value;
}

export async function packDiagnosticUpload(input) {
  const {sessions, prices, actionChecks, instruments, ...metadata} = input, records = {sessions, prices, actionChecks, instruments}, parts = [];
  const counts = Object.fromEntries(kinds.map(kind => [kind, records[kind]?.length]));
  headerValue(JSON.stringify({metadata, counts, root: '0'.repeat(64)}));
  let root = '';
  for (const kind of kinds) {
    if (!Array.isArray(records[kind])) throw Error('Unsupported diagnostic collection');
    for (const [ordinal, record] of records[kind].entries()) {
      const part = {sequence: parts.length, kind, ordinal, text: JSON.stringify(record)};
      recordValue(kind, part.text);
      root = await chain(root, part); parts.push(part);
    }
  }
  const header = JSON.stringify({metadata, counts, root});
  headerValue(header);
  return {header, parts};
}

async function current(db, account, id, clock) {
  if (!Number.isFinite(clock)) throw Error('Invalid diagnostic clock');
  const job = await read(db, 'SELECT j.*,u.header,u.accepted,u.root,u.expected_root,u.sessions,u.prices,u.actions,u.instruments,c.job active_job,c.version active_version FROM diag_jobs j JOIN diag_uploads u ON u.job=j.id LEFT JOIN diag_contexts c ON c.account=j.account AND c.date=j.date WHERE j.id=? AND j.account=?', id, account);
  if (!job) return {status: 'not-found'};
  if (job.active_job !== id || job.active_version !== job.version) return {status: 'revision-changed'};
  if (job.expires_at <= clock) return {status: 'expired'};
  return job;
}
const total = job => job.sessions + job.prices + job.actions + job.instruments;
function guard(db, job, token, clock, phase, cursor) {
  return statement(db, 'UPDATE diag_jobs SET phase=?,cursor=?,token=? WHERE id=? AND phase=? AND cursor=? AND expires_at>? AND EXISTS(SELECT 1 FROM diag_contexts WHERE account=diag_jobs.account AND date=diag_jobs.date AND job=diag_jobs.id AND version=diag_jobs.version)', phase, cursor, token, job.id, job.phase, job.cursor, clock);
}
const tokenGuard = 'EXISTS(SELECT 1 FROM diag_jobs WHERE id=? AND token=?)';

export async function beginDiagnosticUpload(db, account, uploadKey, header, version, clock) {
  identity(account, version, clock);
  if (typeof uploadKey !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(uploadKey)) throw Error('Invalid diagnostic upload key');
  const value = headerValue(header), key = JSON.stringify([account, value.metadata.date, version, uploadKey]);
  async function retry(existing) {
    if (existing.header !== header) return {status: 'content-conflict'};
    const job = await current(db, account, existing.job, clock);
    return job.status ? job : {status: 'resumed', id: job.id, phase: job.phase, accepted: job.accepted, root: job.root};
  }
  const previous = await read(db, 'SELECT job,header FROM diag_uploads WHERE upload_key=?', key);
  if (previous) return retry(previous);
  const id = crypto.randomUUID(), metadata = {...value.metadata, targetAt: Date.parse(value.metadata.date + 'T23:00:00Z')};
  try {
    await db.batch([
      statement(db, "INSERT INTO diag_jobs(id,account,date,version,metadata,expected,expires_at,phase) VALUES(?,?,?,?,?,?,?,'uploading')", id, account, metadata.date, version, JSON.stringify(metadata), value.counts.instruments, clock + 600000),
      statement(db, 'INSERT INTO diag_uploads(job,upload_key,header,sessions,prices,actions,instruments,expected_root) VALUES(?,?,?,?,?,?,?,?)', id, key, header, value.counts.sessions, value.counts.prices, value.counts.actionChecks, value.counts.instruments, value.root),
      statement(db, 'INSERT INTO diag_contexts(account,date,version,job) VALUES(?,?,?,?) ON CONFLICT(account,date) DO UPDATE SET version=excluded.version,job=excluded.job', account, metadata.date, version, id)
    ]);
  } catch (error) {
    const concurrent = await read(db, 'SELECT job,header FROM diag_uploads WHERE upload_key=?', key);
    if (concurrent) return retry(concurrent);
    throw error;
  }
  return {status: 'started', id, phase: 'uploading', accepted: 0, root: ''};
}

export async function diagnosticUploadState(db, account, id, clock) {
  const job = await current(db, account, id, clock);
  return job.status ? job : {status: 'progress', phase: job.phase, cursor: job.cursor, accepted: job.accepted, expected: total(job), root: job.root};
}

export async function appendDiagnosticUpload(db, account, id, part, clock, {beforeCommit = async () => {}} = {}) {
  const record = recordValue(part?.kind, part?.text);
  if (!Number.isInteger(part.sequence) || part.sequence < 0 || !Number.isInteger(part.ordinal) || part.ordinal < 0 || !kinds.includes(part.kind)) throw Error('Invalid diagnostic part');
  const job = await current(db, account, id, clock);
  if (job.status) return job;
  if (part.sequence < job.accepted) {
    const old = await read(db, 'SELECT kind,ordinal,payload FROM diag_records WHERE job=? AND sequence=?', id, part.sequence);
    return {status: old && old.kind === part.kind && old.ordinal === part.ordinal && old.payload === part.text ? 'duplicate' : 'content-conflict'};
  }
  if (job.phase !== 'uploading' || part.sequence !== job.accepted || job.accepted >= total(job)) return {status: 'out-of-order'};
  const counts = [job.sessions, job.prices, job.actions, job.instruments];
  let offset = 0, expectedKind, expectedOrdinal;
  for (const [index, count] of counts.entries()) {
    if (job.accepted < offset + count) {expectedKind = kinds[index]; expectedOrdinal = job.accepted - offset; break;}
    offset += count;
  }
  if (part.kind !== expectedKind || part.ordinal !== expectedOrdinal) return {status: 'out-of-order'};
  const root = await chain(job.root, part), token = crypto.randomUUID();
  const textField = name => typeof record?.[name] === 'string' ? record[name] : null;
  const statements = [guard(db, job, token, clock, 'uploading', job.cursor + 1),
    statement(db, `INSERT INTO diag_records(job,sequence,kind,ordinal,payload,tc,market,date,generic) SELECT ?,?,?,?,?,?,?,?,? WHERE ${tokenGuard}`, id, part.sequence, part.kind, part.ordinal, part.text, textField('tc'), textField('mkt'), textField('date'), record?.tc ? 0 : 1, id, token),
    statement(db, `UPDATE diag_uploads SET accepted=accepted+1,root=? WHERE job=? AND ${tokenGuard}`, root, id, id, token)];
  if (part.kind === 'sessions') {
    const date = record?.priceDate ?? null, market = record?.mkt ?? null, time = record?.closeTime ?? null, key = JSON.stringify([date, market, time]);
    statements.push(statement(db, `INSERT INTO diag_closes(job,ordinal,close_key,date,market,time) SELECT ?,(SELECT count(*) FROM diag_closes WHERE job=?),?,?,?,? WHERE ${tokenGuard} AND NOT EXISTS(SELECT 1 FROM diag_closes WHERE job=? AND close_key=?)`, id, id, key, date, market, time, id, token, id, key));
  }
  await beforeCommit();
  const results = await db.batch(statements);
  return {status: results[0].meta.changes ? 'accepted' : 'conflict'};
}

export async function sealDiagnosticUpload(db, account, id, clock, {beforeCommit = async () => {}} = {}) {
  const job = await current(db, account, id, clock);
  if (job.status) return job;
  if (job.phase !== 'uploading') return {status: 'already-sealed'};
  if (job.accepted !== total(job)) return {status: 'upload-incomplete'};
  if (job.root !== job.expected_root) return {status: 'hash-mismatch'};
  const token = crypto.randomUUID();
  await beforeCommit();
  const result = await statement(db, "UPDATE diag_jobs SET phase='assemble',cursor=0,token=? WHERE id=? AND phase='uploading' AND cursor=? AND expires_at>? AND EXISTS(SELECT 1 FROM diag_contexts WHERE account=diag_jobs.account AND date=diag_jobs.date AND job=diag_jobs.id AND version=diag_jobs.version) AND EXISTS(SELECT 1 FROM diag_uploads WHERE job=diag_jobs.id AND accepted=? AND root=expected_root) AND ?=(SELECT count(*) FROM diag_records WHERE job=diag_jobs.id)", token, id, job.cursor, clock, total(job), total(job)).run();
  return {status: result.meta.changes ? 'sealed' : 'conflict'};
}

export async function assembleDiagnosticUpload(db, job, token, stepGuard) {
  const row = await read(db, "SELECT payload FROM diag_records WHERE job=? AND kind='instruments' AND ordinal=?", job.id, job.cursor);
  if (!row) {
    const count = await read(db, 'SELECT count(*) count FROM diag_inputs WHERE job=?', job.id);
    if (job.cursor !== job.expected || count.count !== job.expected) return {response: {status: 'pending', reason: 'missing-upload-input'}};
    return {statements: [stepGuard('closes', 0)], response: {status: 'progress', phase: 'assemble', processed: 0, closeConversions: 0}};
  }
  const instrument = JSON.parse(row.payload), tc = instrument?.tc;
  async function matching(kind, predicate, values) {
    const rows = await all(db, `SELECT payload FROM diag_records WHERE job=? AND kind=? AND ${predicate} ORDER BY ordinal LIMIT 2`, job.id, kind, ...values);
    return rows.map(entry => JSON.parse(entry.payload));
  }
  let sessions = [], prices = [], actionChecks = [];
  if (typeof tc === 'string') {
    const market = typeof instrument.mkt === 'string' ? instrument.mkt : null;
    sessions = await matching('sessions', 'tc=? AND market=? AND date=?', [tc, market, job.date]);
    if (!sessions.length) sessions = await matching('sessions', 'generic=1 AND market=? AND date=?', [market, job.date]);
    prices = await matching('prices', 'tc=?', [tc]);
    actionChecks = await matching('actionChecks', 'tc=?', [tc]);
  }
  const payload = JSON.stringify({instrument, sessions, prices, actionChecks});
  if (bytes(payload) > uploadBounds.assembledBytes) throw Error('Assembled diagnostic record exceeds bound');
  return {statements: [stepGuard('assemble', job.cursor + 1), statement(db, `INSERT INTO diag_inputs(job,ordinal,payload) SELECT ?,?,? WHERE ${tokenGuard}`, job.id, job.cursor, payload, job.id, token)], response: {status: 'progress', phase: 'assemble', processed: 1, closeConversions: 0}};
}
