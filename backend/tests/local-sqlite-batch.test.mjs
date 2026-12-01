import test from 'node:test';
import assert from 'node:assert/strict';
import {localDiagnosticDatabase} from '../diagnostics/local-sqlite.mjs';

test('SQLite diagnostic batch model returns SELECT rows in statement order without counting writes', () => {
  const database = localDiagnosticDatabase();
  try {
    database.exec('CREATE TABLE diag_fixture(value TEXT)');
    const results = database.batch([database.prepare('SELECT ? value').bind('汉'), database.prepare('SELECT ? value').bind('second')]);
    assert.equal(results[0].results[0].value, '汉');
    assert.equal(results[1].results[0].value, 'second');
    assert.deepEqual(database.metrics, {reads: 2, writes: 0, changedRows: 0});
    assert.throws(() => database.batch([database.prepare('INSERT INTO diag_fixture VALUES(?)').bind('rollback'), database.prepare('SELECT * FROM diag_absent')]));
    assert.equal(database.prepare('SELECT count(*) count FROM diag_fixture').first().count, 0);
  } finally {database.close();}
});
