// SQLite persistence for settings, source index and theater request queues. Network inventories and contributions create their own tables in the same database.

import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { defaultConfig, validateConfig } from './config.mjs';
export class Store {
  // Create the database with WAL journaling and migrate older queue schemas without discarding requests.
  constructor(dir) {
    mkdirSync(dir, { recursive: true });
    this.db = new DatabaseSync(join(dir, 'state.sqlite'));
    this.db.exec(
      'PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY,value TEXT NOT NULL); CREATE TABLE IF NOT EXISTS media (root_id TEXT,relative TEXT,path TEXT,size INTEGER,mtime INTEGER,PRIMARY KEY(root_id,relative)); CREATE TABLE IF NOT EXISTS requests (id INTEGER PRIMARY KEY AUTOINCREMENT,theater_id TEXT,path TEXT);',
    );
    this.db.exec('CREATE TABLE IF NOT EXISTS autoplay_history (theater_id TEXT PRIMARY KEY, value TEXT NOT NULL)');
    const columns = new Set(
      this.db
        .prepare('PRAGMA table_info(requests)')
        .all()
        .map((x) => x.name),
    );
    if (!columns.has('descriptor')) this.db.exec('ALTER TABLE requests ADD COLUMN descriptor TEXT');
    if (!columns.has('immediate'))
      this.db.exec('ALTER TABLE requests ADD COLUMN immediate INTEGER NOT NULL DEFAULT 0');
    if (!this.db.prepare("SELECT value FROM settings WHERE key='config'").get())
      this.saveConfig(defaultConfig());
  }
  // Validate on read to apply defaults to legacy databases.
  config() {
    return validateConfig(
      JSON.parse(this.db.prepare("SELECT value FROM settings WHERE key='config'").get().value),
    );
  }
  // Normalize and validate before replacing the single configuration record.
  saveConfig(input) {
    const c = validateConfig(input);
    this.db
      .prepare(
        "INSERT INTO settings VALUES('config',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      )
      .run(JSON.stringify(c));
    const ids=new Set(c.theaters.map(t=>t.id));
    for(const row of this.db.prepare('SELECT theater_id FROM autoplay_history').all())
      if(!ids.has(row.theater_id))this.db.prepare('DELETE FROM autoplay_history WHERE theater_id=?').run(row.theater_id);
    return c;
  }
  // Atomically replace one source index; a failed insert rolls the transaction back.
  replaceRoot(id, rows) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM media WHERE root_id=?').run(id);
      const put = this.db.prepare('INSERT INTO media VALUES(?,?,?,?,?)');
      for (const r of rows) put.run(id, r.relative, r.path, r.size, r.mtime);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
  // Return indexed rows for selected roots in stable title order.
  files(ids) {
    if (!ids.length) return [];
    return this.db
      .prepare(
        'SELECT * FROM media WHERE root_id IN (' +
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
  // Legacy path-only enqueue helper retained for migration/tests.
  enqueue(id, p) {
    this.db.prepare('INSERT INTO requests(theater_id,path) VALUES(?,?)').run(id, p);
  }
  // Persist a source descriptor, replacing only previous immediate requests when asked.
  enqueueMedia(id, item, immediate = false) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (immediate)
        this.db.prepare('DELETE FROM requests WHERE theater_id=? AND immediate=1').run(id);
      const result = this.db
        .prepare('INSERT INTO requests(theater_id,path,descriptor,immediate) VALUES(?,?,?,?)')
        .run(id, item.path || item.relative, JSON.stringify(item), Number(immediate));
      this.db.exec('COMMIT');
      return Number(result.lastInsertRowid);
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
  // Remove pending immediate requests for this theater, not its normal queue.
  removeImmediate(id) {
    this.db.prepare('DELETE FROM requests WHERE theater_id=? AND immediate=1').run(id);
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
