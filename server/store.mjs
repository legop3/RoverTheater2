// SQLite persistence for settings, source index and theater request queues. Network inventories and contributions create their own tables in the same database.

import { rootKey } from './storage/library.mjs';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { defaultConfig, validateConfig } from './config.mjs';
import { initializeCatalog, replaceRoot, markRootOffline } from './library/catalog.mjs';
// Create tables. A table saved by an older version with another definition is
// dropped and created empty: old state is discarded, never migrated.
export function createTables(db, sql) {
  const flat = (x) => x.replace(/\s+/g, ' ').trim();
  for (const [statement, name] of sql.matchAll(
    /CREATE TABLE IF NOT EXISTS (\w+)\s*\([\s\S]*?\);/g,
  )) {
    const saved = db
      .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?")
      .get(name)?.sql;
    if (saved && flat(saved) !== flat(statement.replace('IF NOT EXISTS ', '').slice(0, -1)))
      db.exec('DROP TABLE ' + name);
  }
  db.exec(sql);
}

export class Store {
  // Create the current schema with WAL journaling.
  revision = 0;
  constructor(dir) {
    mkdirSync(dir, { recursive: true });
    this.db = new DatabaseSync(join(dir, 'state.sqlite'));
    this.db.exec('PRAGMA journal_mode=WAL');
    createTables(
      this.db,
      'CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY,value TEXT NOT NULL);',
    );
    initializeCatalog(this.db);
    if (!this.db.prepare("SELECT value FROM settings WHERE key='config'").get())
      this.saveConfig(defaultConfig());
  }
  config() {
    return validateConfig(
      JSON.parse(this.db.prepare("SELECT value FROM settings WHERE key='config'").get().value),
    );
  }
  // Normalize and validate before replacing the single configuration record.
  saveConfig(input) {
    const c = validateConfig(input);
    const saved = this.db.prepare("SELECT value FROM settings WHERE key='config'").get();
    const oldRoots = saved ? JSON.parse(saved.value).roots : [];
    const byId = new Map(c.roots.map((root) => [root.id, root]));
    // A reused root ID must not confer the old library's verified identities
    // on a new disk. Preserve inventory across outages and permission changes.
    const detached = oldRoots.filter((root) => {
      const next = byId.get(root.id);
      return !next || rootKey(root) !== rootKey(next);
    });
    this.db
      .prepare(
        "INSERT INTO settings VALUES('config',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      )
      .run(JSON.stringify(c));
    const forget = this.db.prepare('DELETE FROM catalog_sources WHERE root_id=?');
    for (const root of detached) forget.run(root.id);
    for (const root of c.roots) if (!root.enabled) markRootOffline(this.db, root.id);
    this.revision++;
    return c;
  }
  // Atomically replace one source index; a failed insert rolls the transaction back.
  replaceRoot(id, rows) {
    replaceRoot(this.db, id, rows);
  }
  rootOffline(id) {
    markRootOffline(this.db, id);
  }
  // Return indexed rows for selected roots in stable title order.
  files(ids) {
    if (!ids.length) return [];
    return this.db
      .prepare(
        "SELECT * FROM catalog_sources WHERE availability='online' AND root_id IN (" +
          ids.map(() => '?').join(',') +
          ') ORDER BY relative COLLATE NOCASE',
      )
      .all(...ids);
  }
  // Release the SQLite handle.
  close() {
    this.db.close();
  }
}
