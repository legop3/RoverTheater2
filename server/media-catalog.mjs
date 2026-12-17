// Authoritative local media inventory; peer claims are not verified local bytes.
import { createHash } from 'node:crypto';
export const CATALOG_VERSION = 4;
export const sourceVersion = row => createHash('sha256').update(JSON.stringify([row.path,row.size,row.mtime])).digest('hex');
export const sourceId = (node,row) => createHash('sha256').update(JSON.stringify([node,sourceVersion(row)])).digest('hex');
export function initializeCatalog(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS catalog_content (
      cid TEXT PRIMARY KEY, name TEXT NOT NULL, size INTEGER NOT NULL CHECK(size>0),
      hash TEXT NOT NULL, verified INTEGER NOT NULL DEFAULT 0,
      retention TEXT NOT NULL DEFAULT 'unknown' CHECK(retention IN ('unknown','library','contribution'))
    );
    CREATE UNIQUE INDEX IF NOT EXISTS catalog_verified_bytes ON catalog_content(hash,size) WHERE verified=1;
    CREATE TABLE IF NOT EXISTS catalog_sources (
      root_id TEXT NOT NULL, relative TEXT NOT NULL, path TEXT NOT NULL,
      size INTEGER NOT NULL, mtime INTEGER NOT NULL, version TEXT NOT NULL,
      cid TEXT, availability TEXT NOT NULL DEFAULT 'online',
      kind TEXT NOT NULL DEFAULT 'library', PRIMARY KEY(root_id,relative)
    );
    CREATE INDEX IF NOT EXISTS catalog_source_path ON catalog_sources(path);
    CREATE INDEX IF NOT EXISTS catalog_source_cid ON catalog_sources(cid);
    CREATE TABLE IF NOT EXISTS catalog_copies (
      cid TEXT NOT NULL, store_id TEXT NOT NULL, repository TEXT NOT NULL, verified_at INTEGER NOT NULL,
      PRIMARY KEY(cid,store_id,repository)
    );
    CREATE TABLE IF NOT EXISTS catalog_providers (
      peer TEXT NOT NULL,cid TEXT NOT NULL,seen INTEGER NOT NULL,
      retention TEXT NOT NULL CHECK(retention IN ('unknown','library','contribution')),PRIMARY KEY(peer,cid)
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
export function rememberContent(db,item,{verified=false,retention='unknown'}={}) {
  const old=db.prepare('SELECT * FROM catalog_content WHERE cid=?').get(item.cid);
  if(old && (old.size!==item.size || old.hash!==item.hash)) {
    if(!verified || old.verified) return false;
    db.prepare('DELETE FROM catalog_providers WHERE cid=?').run(item.cid);
    db.prepare('DELETE FROM catalog_aliases WHERE cid=?').run(item.cid);
    db.prepare('DELETE FROM catalog_content WHERE cid=?').run(item.cid);
  }
  db.prepare(`INSERT INTO catalog_content(cid,name,size,hash,verified,retention) VALUES(?,?,?,?,?,?)
    ON CONFLICT(cid) DO UPDATE SET verified=max(verified,excluded.verified),
    retention=CASE WHEN excluded.retention='contribution' OR retention='contribution' THEN 'contribution'
      WHEN excluded.verified=1 AND excluded.retention='library' THEN 'library' ELSE retention END`)
    .run(item.cid,item.name,item.size,item.hash,Number(verified),verified?retention:'unknown');
  db.prepare('INSERT OR IGNORE INTO catalog_aliases VALUES(?,?)').run(item.cid,item.name);
  return true;
}
export function linkSource(db,row,cid,kind='library') {
  const version=sourceVersion(row);
  if(kind==='contribution'&&row.kind!=='published-contribution') db.prepare(`INSERT INTO catalog_sources(root_id,relative,path,size,mtime,version,cid,kind)
    VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(root_id,relative) DO UPDATE SET path=excluded.path,size=excluded.size,
    mtime=excluded.mtime,version=excluded.version,cid=excluded.cid,kind=excluded.kind,availability='online'`)
    .run('contribution:'+row.path,row.relative,row.path,row.size,row.mtime,version,cid,kind);
  else db.prepare('UPDATE catalog_sources SET cid=? WHERE path=? AND version=?').run(cid,row.path,version);
  db.prepare('INSERT OR IGNORE INTO catalog_aliases VALUES(?,?)').run(cid,row.relative);
}
export function replaceRoot(db,id,rows) {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare("UPDATE catalog_sources SET availability='removed' WHERE root_id=?").run(id);
    const put=db.prepare(`INSERT INTO catalog_sources(root_id,relative,path,size,mtime,version,availability,kind,cid)
      VALUES(?,?,?,?,?,?,'online',?,?) ON CONFLICT(root_id,relative) DO UPDATE SET
      cid=CASE WHEN version=excluded.version THEN coalesce(excluded.cid,cid) ELSE excluded.cid END,
      path=excluded.path,size=excluded.size,mtime=excluded.mtime,version=excluded.version,availability='online',kind=excluded.kind`);
    for(const row of rows) put.run(id,row.relative,row.path,row.size,row.mtime,sourceVersion(row),row.kind||'library',row.kind==='published-contribution'?row.cid||null:null);
    db.prepare("DELETE FROM catalog_sources WHERE root_id=? AND availability='removed'").run(id);
    db.exec('COMMIT');
  } catch(e) {db.exec('ROLLBACK');throw e;}
}
export function markRootOffline(db,id) {
  db.prepare("UPDATE catalog_sources SET availability='offline' WHERE root_id=?").run(id);
}
export function catalogItems(db) {
  return db.prepare('SELECT c.cid,c.size,c.hash,c.verified,c.retention,a.name FROM catalog_content c JOIN catalog_aliases a ON a.cid=c.cid ORDER BY a.name COLLATE NOCASE').all();
}

/* A peer's claim is not verified local provenance. Only classify a newly
 * verified downloaded copy after checking explicit provenance for its CID.
 * Unknown or conflicting claims fail closed; contribution claims can only
 * make retention stricter. This cannot authorize deletion of any original. */
export function downloadedRetention(db,cid){
  const known=db.prepare('SELECT verified,retention FROM catalog_content WHERE cid=?').get(cid);
  const claims=db.prepare('SELECT retention FROM catalog_providers WHERE cid=?').all(cid);
  if(known?.retention==='contribution'||claims.some(x=>x.retention==='contribution'))return 'contribution';
  if(known?.verified)return known.retention;
  return claims.length&&claims.every(x=>x.retention==='library')?'library':'unknown';
}
