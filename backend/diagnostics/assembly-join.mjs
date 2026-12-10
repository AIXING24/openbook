import {assembleDiagnosticUpload} from './evidence-upload.mjs';
import {diagnosticEvidenceStep} from './evidence-shards.mjs';

export const assemblyJobQuery = 'SELECT j.*,c.version active_version,c.job active_job FROM diag_jobs j LEFT JOIN diag_contexts c ON c.account=j.account AND c.date=j.date WHERE j.id=? AND j.account=?';
export const joinedAssemblyJobQuery = "SELECT j.*,c.version active_version,c.job active_job,r.payload assembly_payload FROM diag_jobs j LEFT JOIN diag_contexts c ON c.account=j.account AND c.date=j.date LEFT JOIN diag_records r ON r.job=j.id AND r.kind='instruments' AND r.ordinal=j.cursor AND j.phase='assemble' WHERE j.id=? AND j.account=?";
const instrumentQuery = "SELECT payload FROM diag_records WHERE job=? AND kind='instruments' AND ordinal=?";

export function joinedAssemblyStep(database, account, id, clock, options = {}) {
  const cached = new WeakMap();
  const joined = {prepare(sql) {
    if (sql !== assemblyJobQuery) return database.prepare(sql);
    return {
      bind(...values) {
        return {
          async first() {
            const row = await database.prepare(joinedAssemblyJobQuery).bind(...values).first();
            if (!row) return null;
            const {assembly_payload: payload, ...job} = row;
            if (job.phase === 'assemble') {
              if (payload !== null && typeof payload !== 'string') throw Error('Joined instrument row unavailable');
              cached.set(job, payload === null ? null : {payload});
            }
            return job;
          }
        };
      }
    };
  }, batch: queries => database.batch(queries)};
  const assemble = (db, job, token, guard) => {
    if (!cached.has(job)) throw Error('Joined assembly context unavailable');
    let consumed = false;
    const reuse = {prepare(sql) {
      if (sql !== instrumentQuery) return db.prepare(sql);
      return {
        bind(selectedId, ordinal) {
          return {
            async first() {
              if (selectedId !== job.id || ordinal !== job.cursor || consumed) throw Error('Joined instrument scope mismatch');
              consumed = true;
              const row = cached.get(job); cached.delete(job); return row;
            }
          };
        }
      };
    }, batch: queries => db.batch(queries)};
    return assembleDiagnosticUpload(reuse, job, token, guard);
  };
  return diagnosticEvidenceStep(joined, account, id, clock, {...options, assemble});
}
