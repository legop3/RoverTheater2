import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createTables } from '../../../server/app/store.mjs';

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS things (
    id TEXT PRIMARY KEY, folder TEXT NOT NULL,
    UNIQUE(id, folder)
  );
  CREATE INDEX IF NOT EXISTS things_folder ON things(folder);
  CREATE TABLE IF NOT EXISTS names (id TEXT PRIMARY KEY, name TEXT NOT NULL);
`;

test('a table saved with an older definition is replaced, a current one keeps its rows', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(
    'CREATE TABLE things (id TEXT PRIMARY KEY, manifest_hash TEXT); CREATE TABLE names (id TEXT PRIMARY KEY, name TEXT NOT NULL);',
  );
  db.exec("INSERT INTO things VALUES ('old', 'x'); INSERT INTO names VALUES ('a', 'kept');");
  createTables(db, SCHEMA);
  assert.deepEqual(db.prepare('SELECT * FROM things').all(), []);
  db.exec("INSERT INTO things VALUES ('new', 'Movies')");
  createTables(db, SCHEMA);
  assert.equal(db.prepare('SELECT folder FROM things').get().folder, 'Movies');
  assert.equal(db.prepare('SELECT name FROM names').get().name, 'kept');
});
