// Authoritative local media inventory; peer claims are not verified local bytes.
import { createHash } from 'node:crypto';
export const CATALOG_VERSION = 5;
export const sourceVersion = row => createHash('sha256').update(JSON.stringify([row.path,row.size,row.mtime])).digest('hex');
export const sourceId = (node,row) => createHash('sha256').update(JSON.stringify([node,sourceVersion(row)])).digest('hex');
export function initializeCatalog(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS catalog_content (
      cid TEXT PRIMARY KEY, name TEXT NOT NULL, size INTEGER NOT NULL CHECK(size>0),
      hash TEXT NOT NULL, verified INTEGER NOT NULL DEFAULT 0
    );
    CREATE UNIQUE INDEX IF NOT EXISTS catalog_verified_bytes ON catalog_content(hash,size) WHERE verified=1;
    CREATE TABLE IF NOT EXISTS catalog_sources (
      root_id TEXT NOT NULL, relative TEXT NOT NULL, path TEXT NOT NULL,
      size INTEGER NOT NULL, mtime INTEGER NOT NULL, version TEXT NOT NULL,
      cid TEXT, availability TEXT NOT NULL DEFAULT 'online',
      PRIMARY KEY(root_id,relative)
    );
    CREATE INDEX IF NOT EXISTS catalog_source_path ON catalog_sources(path);
    CREATE INDEX IF NOT EXISTS catalog_source_cid ON catalog_sources(cid);
    CREATE TABLE IF NOT EXISTS catalog_copies (
      cid TEXT NOT NULL, store_id TEXT NOT NULL, repository TEXT NOT NULL, verified_at INTEGER NOT NULL,
      PRIMARY KEY(cid,store_id,repository)
    );
    CREATE TABLE IF NOT EXISTS catalog_providers (
      peer TEXT NOT NULL,cid TEXT NOT NULL,seen INTEGER NOT NULL,
      PRIMARY KEY(peer,cid)
    );
    CREATE TABLE IF NOT EXISTS catalog_acquired_sources (
      node TEXT NOT NULL, source_id TEXT NOT NULL, cid TEXT NOT NULL,
      PRIMARY KEY(node,source_id)
    );
    CREATE TABLE IF NOT EXISTS catalog_pending_pins (
      store_id TEXT NOT NULL, cid TEXT NOT NULL, repository TEXT NOT NULL,
      PRIMARY KEY(store_id,cid,repository)
    );
    CREATE TABLE IF NOT EXISTS catalog_aliases (
      cid TEXT NOT NULL,name TEXT NOT NULL,PRIMARY KEY(cid,name)
    );
  `);
}
export function rememberContent(db,item,{verified=false}={}) {
  const old=db.prepare('SELECT * FROM catalog_content WHERE cid=?').get(item.cid);
  if(old && (old.size!==item.size || old.hash!==item.hash)) {
    if(!verified || old.verified) return false;
    db.prepare('DELETE FROM catalog_providers WHERE cid=?').run(item.cid);
    db.prepare('DELETE FROM catalog_aliases WHERE cid=?').run(item.cid);
    db.prepare('DELETE FROM catalog_content WHERE cid=?').run(item.cid);
  }
  db.prepare(`INSERT INTO catalog_content(cid,name,size,hash,verified) VALUES(?,?,?,?,?)
    ON CONFLICT(cid) DO UPDATE SET verified=max(verified,excluded.verified)`)
    .run(item.cid,item.name,item.size,item.hash,Number(verified));
  db.prepare('INSERT OR IGNORE INTO catalog_aliases VALUES(?,?)').run(item.cid,item.name);
  return true;
}
export function linkSource(db,row,cid) {
  const version=sourceVersion(row);
  db.prepare('UPDATE catalog_sources SET cid=? WHERE path=? AND version=?').run(cid,row.path,version);
  // A local rename can point into a private library. Its new path belongs
  // only to the source index. SharedLibrary publishes eligible rows itself.
}
export function replaceRoot(db,id,rows) {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare("UPDATE catalog_sources SET availability='removed' WHERE root_id=?").run(id);
    const put=db.prepare(`INSERT INTO catalog_sources(root_id,relative,path,size,mtime,version,availability,cid)
      VALUES(?,?,?,?,?,?,'online',NULL) ON CONFLICT(root_id,relative) DO UPDATE SET
      cid=CASE WHEN version=excluded.version THEN cid ELSE NULL END,
      path=excluded.path,size=excluded.size,mtime=excluded.mtime,version=excluded.version,availability='online'`);
    for(const row of rows) put.run(id,row.relative,row.path,row.size,row.mtime,sourceVersion(row));
    db.prepare("DELETE FROM catalog_sources WHERE root_id=? AND availability='removed'").run(id);
    db.exec('COMMIT');
  } catch(e) {db.exec('ROLLBACK');throw e;}
}
export function markRootOffline(db,id) {
  db.prepare("UPDATE catalog_sources SET availability='offline' WHERE root_id=?").run(id);
}
export function catalogItems(db,{cacheOnly=false}={}) {
  const names = cacheOnly ? 'catalog_aliases' : `(SELECT cid,name FROM catalog_aliases
    UNION SELECT cid,relative FROM catalog_sources WHERE availability='online' AND cid IS NOT NULL)`;
  return db.prepare(`SELECT c.cid,c.size,c.hash,c.verified,a.name FROM catalog_content c
    JOIN ${names} a ON a.cid=c.cid ORDER BY a.name COLLATE NOCASE`).all();
}

// Another household can cache a newly published original before its owner
// advertises a CID. Prefer the attached path for title selection in that gap.
// Never infer a CID from a path or size, or merge two attached originals.
export function preferAttachedTitles(items, kind = item => item.kind) {
  const key = x => JSON.stringify([x.relative ?? x.name, x.size]);
  const pending = new Set();
  const cached = new Map();
  for (const item of items) {
    if (!Number.isSafeInteger(item.size) || item.size <= 0) continue;
    if (kind(item) === 'shared') {
      const id = key(item);
      cached.set(id,(cached.get(id)||0)+1);
    } else if (!item.cid && (kind(item) === 'local' || kind(item) === 'original')) {
      pending.add(key(item));
    }
  }
  return items.filter(x => kind(x) !== 'shared' || !pending.has(key(x)) || cached.get(key(x)) !== 1);
}
