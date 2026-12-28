// The catalog's records in the database: content IDs, sources and roots.

import { createHash } from 'node:crypto';
import { createTables } from '../../app/store.mjs';

// The persistent catalog: verified content, its sources and copies.
export const CATALOG_VERSION = 8;

export const sourceVersion = (row) =>
  createHash('sha256')
    .update(JSON.stringify([row.path, row.size, row.mtime]))
    .digest('hex');

export const sourceId = (node, row) =>
  createHash('sha256')
    .update(JSON.stringify([node, sourceVersion(row)]))
    .digest('hex');

export function initializeCatalog(db) {
  createTables(
    db,
    `
    CREATE TABLE IF NOT EXISTS catalog_content (
      cid TEXT PRIMARY KEY, name TEXT NOT NULL, size INTEGER NOT NULL CHECK(size>0)
    );
    CREATE TABLE IF NOT EXISTS catalog_sources (
      root_id TEXT NOT NULL, relative TEXT NOT NULL, path TEXT NOT NULL,
      size INTEGER NOT NULL, mtime INTEGER NOT NULL, version TEXT NOT NULL,
      cid TEXT, availability TEXT NOT NULL DEFAULT 'online',
      PRIMARY KEY(root_id,relative)
    );
    CREATE INDEX IF NOT EXISTS catalog_source_path ON catalog_sources(path);
    CREATE INDEX IF NOT EXISTS catalog_source_cid ON catalog_sources(cid);
    CREATE TABLE IF NOT EXISTS catalog_copies (
      cid TEXT PRIMARY KEY, verified_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS catalog_aliases (
      cid TEXT NOT NULL,name TEXT NOT NULL,PRIMARY KEY(cid,name)
    );
  `,
  );
}

// A cache copy here: its CID and size. A CID already known with another size is refused.
export function rememberContent(db, item) {
  const old = db.prepare('SELECT * FROM catalog_content WHERE cid=?').get(item.cid);
  if (old && old.size !== item.size) return false;
  db.prepare('INSERT OR IGNORE INTO catalog_content(cid,name,size) VALUES(?,?,?)').run(
    item.cid,
    item.name,
    item.size,
  );
  db.prepare('INSERT OR IGNORE INTO catalog_aliases VALUES(?,?)').run(item.cid, item.name);
  return true;
}

export function linkSource(db, row, cid) {
  const version = sourceVersion(row);
  db.prepare('UPDATE catalog_sources SET cid=? WHERE path=? AND version=?').run(
    cid,
    row.path,
    version,
  );
  // A local rename can point into a private library. Its new path belongs
  // only to the source index. SharedLibrary publishes eligible rows itself.
}

export function replaceRoot(db, id, rows) {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare("UPDATE catalog_sources SET availability='removed' WHERE root_id=?").run(id);
    const put =
      db.prepare(`INSERT INTO catalog_sources(root_id,relative,path,size,mtime,version,availability,cid)
      VALUES(?,?,?,?,?,?,'online',NULL) ON CONFLICT(root_id,relative) DO UPDATE SET
      cid=CASE WHEN version=excluded.version THEN cid ELSE NULL END,
      path=excluded.path,size=excluded.size,mtime=excluded.mtime,version=excluded.version,availability='online'`);
    for (const row of rows)
      put.run(id, row.relative, row.path, row.size, row.mtime, sourceVersion(row));
    db.prepare("DELETE FROM catalog_sources WHERE root_id=? AND availability='removed'").run(id);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

export function markRootOffline(db, id) {
  db.prepare("UPDATE catalog_sources SET availability='offline' WHERE root_id=?").run(id);
}
