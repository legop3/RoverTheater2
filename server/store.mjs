// SQLite persistence for settings, source index and theater request queues. Network inventories and contributions create their own tables in the same database.

import { rootKey } from './library-filesystem.mjs';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { defaultConfig, validateConfig } from './config.mjs';
import { initializeCatalog, replaceRoot, markRootOffline } from './media-catalog.mjs';
export class Store {
  // Create the current schema with WAL journaling.
  revision = 0;
  constructor(dir) {
    mkdirSync(dir, { recursive: true });
    this.db = new DatabaseSync(join(dir, 'state.sqlite'));
    this.db.exec(
      'PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY,value TEXT NOT NULL); CREATE TABLE IF NOT EXISTS requests (id INTEGER PRIMARY KEY AUTOINCREMENT,theater_id TEXT NOT NULL,descriptor TEXT NOT NULL,immediate INTEGER NOT NULL DEFAULT 0);',
    );
    initializeCatalog(this.db);
    this.db.exec('CREATE TABLE IF NOT EXISTS autoplay_history (theater_id TEXT PRIMARY KEY, value TEXT NOT NULL)');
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
    const byId = new Map(c.roots.map(root=>[root.id,root]));
    // A reused root ID must not confer the old library's verified identities
    // on a new disk. Preserve inventory across outages and permission changes.
    const detached = oldRoots.filter(root=>{
      const next=byId.get(root.id);
      return !next || rootKey(root)!==rootKey(next);
    });
    this.db
      .prepare(
        "INSERT INTO settings VALUES('config',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      )
      .run(JSON.stringify(c));
    const forget = this.db.prepare('DELETE FROM catalog_sources WHERE root_id=?');
    for (const root of detached) forget.run(root.id);
    for (const root of c.roots) if (!root.enabled) markRootOffline(this.db,root.id);
    this.revision++;
    const ids=new Set(c.theaters.map(t=>t.id));
    for(const row of this.db.prepare('SELECT theater_id FROM autoplay_history').all())
      if(!ids.has(row.theater_id))this.db.prepare('DELETE FROM autoplay_history WHERE theater_id=?').run(row.theater_id);
    return c;
  }
  // Atomically replace one source index; a failed insert rolls the transaction back.
  replaceRoot(id, rows) {
    replaceRoot(this.db,id,rows);
  }
  rootOffline(id) { markRootOffline(this.db,id); }
  // Return indexed rows for selected roots in stable title order.
  files(ids) {
    if (!ids.length) return [];
    return this.db
      .prepare(
        'SELECT * FROM catalog_sources WHERE availability=\'online\' AND root_id IN (' +
          ids.map(() => '?').join(',') +
          ') ORDER BY relative COLLATE NOCASE',
      )
      .all(...ids);
  }
  // Immediate requests are prioritized; ordinary requests retain FIFO order.
  queue(id) {
    return this.db
      .prepare('SELECT * FROM requests WHERE theater_id=? ORDER BY immediate DESC,id')
      .all(id);
  }
  // Persist a source descriptor, replacing only previous immediate requests when asked.
  enqueueMedia(id, item, immediate = false) {
    return this.enqueuePlaylist(id, [item], immediate);
  }
  enqueuePlaylist(id, items, immediate = false) {
    if (!items.length) throw Error('Empty playlist');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (immediate)
        this.db.prepare('DELETE FROM requests WHERE theater_id=? AND immediate=1').run(id);
      const count = this.db.prepare('SELECT count(*) AS n FROM requests WHERE theater_id=?').get(id).n;
      if (count + items.length > 200) throw Error('Queue is full. Up to ' + (200 - count) + ' items fit.');
      const insert = this.db.prepare('INSERT INTO requests(theater_id,descriptor,immediate) VALUES(?,?,?)');
      let first;
      for (const item of items) {
        const result = insert.run(id, JSON.stringify(item), Number(immediate));
        first ??= Number(result.lastInsertRowid);
      }
      this.db.exec('COMMIT');
      return first;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
  // Delete the completed or abandoned queue row by its database ID.
  removeRequest(id) {
    this.db.prepare('DELETE FROM requests WHERE id=?').run(id);
  }
  autoplayHistory(id) {
    const row=this.db.prepare('SELECT value FROM autoplay_history WHERE theater_id=?').get(id);
    return row ? JSON.parse(row.value) : null;
  }
  saveAutoplayHistory(id, history) {
    this.db.prepare('INSERT INTO autoplay_history VALUES(?,?) ON CONFLICT(theater_id) DO UPDATE SET value=excluded.value').run(id, JSON.stringify(history));
  }
  // Release the SQLite handle.
  close() {
    this.db.close();
  }
}
