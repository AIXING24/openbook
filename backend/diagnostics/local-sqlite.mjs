import {DatabaseSync} from 'node:sqlite';

export function localDiagnosticDatabase(filename = ':memory:') {
  const database = new DatabaseSync(filename);
  const metrics = {reads: 0, writes: 0, changedRows: 0};
  function prepare(sql, values = []) {
    return {bind(...bound) {return prepare(sql, bound);}, first() {metrics.reads++; return database.prepare(sql).get(...values) ?? null;}, all() {metrics.reads++; return {results: database.prepare(sql).all(...values)};}, run() {
      if (/^SELECT\b/i.test(sql)) {metrics.reads++; return {results: database.prepare(sql).all(...values), meta: {changes: 0}};}
      const result = database.prepare(sql).run(...values); metrics.writes++; metrics.changedRows += result.changes; return {meta: {changes: result.changes}};
    }};
  }
  return {prepare, metrics, exec(sql) {database.exec(sql);}, batch(statements) {
    database.exec('BEGIN IMMEDIATE');
    try {const results = statements.map(query => query.run()); database.exec('COMMIT'); return results;}
    catch (error) {database.exec('ROLLBACK'); throw error;}
  }, close() {database.close();}};
}
