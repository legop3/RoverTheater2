// Indexes source media without moving or changing it. The Library facade unifies local/NAS rows with the storage and original-peer subsystems.

import fs from 'node:fs/promises';
import {linkSource} from './media-catalog.mjs';
import {LibraryFilesystem} from './library-filesystem.mjs';
import path from 'node:path';
import { within } from './config.mjs';
import { remoteLabel } from './remote-storage.mjs';
import { assertLibraryRoot, assertLibraryPath, reservedLibraryPath } from './library-paths.mjs';
import { assertLocalStorageBoundaries, assertPublicSeparation } from './storage-boundaries.mjs';
import { nameRows } from './library/tree.mjs';
const ext = new Set(
  'mp4 mkv webm avi mov m4v mpg mpeg ts flv wmv ogv mp3 flac wav ogg opus m4a aac'.split(' '),
);
// Recursively index supported local files inside the real mount boundary, without following symlinks.
export async function scanRoot(root, base = '/media') {
  assertLibraryRoot(root);
  const actual = await fs.realpath(root.path),
    boundary = await fs.realpath(base);
  if (!within(boundary, actual)) throw Error('Root escapes media mount');
  assertLibraryPath(actual);
  const rows = [];
  // Skip IPFS block directories and symbolic links; store relative title plus trusted absolute path.
  async function visit(dir) {
    for (const e of await fs.readdir(dir, { withFileTypes: true })) {
      if (e.isSymbolicLink() || reservedLibraryPath(e.name)) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) await visit(full);
      else if (e.isFile() && ext.has(path.extname(e.name).slice(1).toLowerCase())) {
        const s = await fs.stat(full);
        if (s.size > 0)
          rows.push({
            relative: path.relative(actual, full),
            path: full,
            size: s.size,
            mtime: Math.trunc(s.mtimeMs),
          });
      }
    }
  }
  await visit(actual);
  const d = await fs.statfs(actual).catch(() => null);
  return { rows, capacity: d ? d.blocks * d.bsize : null, free: d ? d.bavail * d.bsize : null };
}
export class Library {
  // Health is live state; SQLite retains the last indexed rows and configuration.
  constructor(store, {storage,nas} = {}) {
    Object.assign(this,{storage,nas});
    this.store = store;
    this.health = new Map();
    this.pending = null;
    this.lastScan = 0;
    this.rows = [];
    this.generation = 0;
  }
  async filesystem(id) {
    const config = this.store.config();
    const root = config.roots.find(r => r.id === id && r.enabled);
    if (!root) throw Error('Library unavailable');
    if (root.path) await assertLocalStorageBoundaries([root], config.storage, this.storage.data);
    return new LibraryFilesystem(root);
  }
  async directory(id, relative, page) {
    return (await this.filesystem(id)).directory(relative, page);
  }
  checkPendingPath(id,relative) {
    if (this.replays?.protectsPath(id,relative))
      throw Error('Wait for the pending replay to finish before changing this path');
    if (this.contributions?.submissions.protectsPath(id,relative))
      throw Error('Review the pending submission for this path first');
  }
  get mutating() { return !!this.mutation; }
  mutate(id, operation, changing = [], reconcile) {
    if (this.mutation) return Promise.reject(Error('Another library operation is in progress'));
    this.mutation = this.applyMutation(id,operation,changing).then(async result => {
      await reconcile?.(result);
      return result;
    }).finally(() => { this.mutation = null; });
    return this.mutation;
  }
  async applyMutation(id, operation, changing) {
    const release = [];
    try {
      const filesystem = await this.filesystem(id);
      if (this.contributions?.reviewing.size) throw Error('Wait for submission review to finish');
      for (const relative of changing) {
        this.checkPendingPath(id,relative);
        release.push(this.storage.beginLibraryChange(filesystem.root, relative));
      }
      const result = await operation(filesystem);
      await this.pending;
      await this.scan();
      return result;
    } finally {
      for (const done of release) done();
    }
  }
  createFolder(id, relative, name, version) {
    return this.mutate(id, fs => fs.createFolder(relative, name, version));
  }
  renameBatch(id, folder, entries, version) {
    if (!Array.isArray(entries) || entries.length < 1 || entries.length > 100 ||
        entries.some(entry => typeof entry?.name !== 'string' || typeof entry.newName !== 'string'))
      throw Error('Select 1–100 files to rename');
    const folded = name => name.normalize('NFC').toLowerCase();
    const sources = new Set(entries.map(entry => folded(entry.name)));
    const targets = new Set(entries.map(entry => folded(entry.newName)));
    if (sources.size !== entries.length || targets.size !== entries.length ||
        entries.some(({name,newName}) => folded(name) !== folded(newName) && sources.has(folded(newName))))
      throw Error('Each file needs a distinct destination outside the other selected names');
    const changing = entries.flatMap(({name,newName}) => [name,newName])
      .map(n => folder ? folder + '/' + n : n);
    const relative = name => folder ? folder + '/' + name : name;
    const db = this.store.db;
    const verified = db.prepare(`SELECT s.cid,c.hash FROM catalog_sources s
      JOIN catalog_content c ON c.cid=s.cid WHERE s.root_id=? AND s.relative=?
      AND s.availability='online' AND c.verified=1`);
    const plan = entries.map(({name,newName}) => {
      const known = verified.get(id,relative(name));
      return {name,newName,cid:known?.cid,digest:known?.hash};
    });
    return this.mutate(id, fs => fs.renameBatch(folder,plan,version), changing).then(batch => {
      const indexed = new Map(this.rows.filter(row => row.root_id === id).map(row => [row.relative,row]));
      batch.results.forEach((result,i) => {
        const row = indexed.get(relative(result.newName));
        if (result.ok && plan[i].cid && row && row.size === result.size && row.mtime === result.mtime) {
          linkSource(db,row,plan[i].cid);
          row.cid = plan[i].cid;
        }
      });
      return batch;
    });
  }
  async renameFile(id, folder, name, newName, version) {
    const {results} = await this.renameBatch(id,folder,[{name,newName}],version);
    if (!results[0].ok) throw Error(results[0].error);
    return results[0];
  }
  // Discard obsolete in-memory state and invalidate a scan started with previous configuration.
  invalidate() {
    this.generation++;
    this.lastScan = 0;
    this.rows = [];
    this.health.clear();
  }
  // Run at most one scan at a time. A generation check prevents stale results from replacing newly configured sources.
  scan() {
    if (this.pending) return this.pending;
    const g = this.generation,
      roots = this.store.config().roots.filter((r) => r.enabled);
    this.pending = (async () => {
      for (const r of roots) {
        if (g !== this.generation) return;
        try {
          this.health.set(r.id, { ...this.health.get(r.id), scanning: true });
          if (r.publicCatalog) await assertPublicSeparation(r, this.store.config().roots);
          if (r.path && this.storage) await assertLocalStorageBoundaries([r],this.store.config().storage,this.storage.data);
          const s = ['smb', 'remote'].includes(r.type) ? await this.nas.scan(r) : await scanRoot(r);
          if (g !== this.generation) return;
          // Replace this root's index transactionally only after a successful scan.
          const rows=this.contributions?.publications?this.contributions.publications.indexRows(r,s.rows):s.rows;
          this.store.replaceRoot(r.id, rows);
          this.storage?.remote?.reconcileOriginals?.(r.id);
          this.health.set(r.id, {
            online: true,
            scanning: false,
            count: s.rows.length,
            bytes: s.rows.reduce((n, x) => n + x.size, 0),
            capacity: s.capacity,
            free: s.free,
          });
        } catch (e) {
          if (g !== this.generation) return;
          this.store.rootOffline?.(r.id);
          this.health.set(r.id, {
            ...this.health.get(r.id),
            online: false,
            scanning: false,
            error: e.message,
          });
        }
      }
      if (g === this.generation) {
        this.rows = nameRows(this.store.files(
          roots.filter((r) => this.health.get(r.id)?.online).map((r) => r.id),
        ), roots);
        this.lastScan = Date.now();
      }
    })().finally(() => {
      this.pending = null;
      // A configuration change may have requested another scan while this
      // one was busy. Drain the obsolete read before opening the new roots.
      if (g !== this.generation) return this.scan();
    });
    return this.pending;
  }
  // Attached native sources are directly streamable via their private range reader.
  isDirectLocal(item){
    if(!item?.path?.startsWith('nas:'))return item?.kind==='local';
    const row=this.rows.find(r=>r.path===item.path);
    return !!row&&this.store.config().roots.some(r=>r.id===row.root_id&&r.enabled&&['smb','remote'].includes(r.type));
  }
  // Published uploads are indexed under their attached library.
  local() {
    return this.rows.slice();
  }
  // List CIDs with an online provider, whether or not the local node has a pin.
  shared() {
    return this.network?.availableItems() || [];
  }
  // Include originals that peers advertise directly, independently of IPFS replicas.
  remoteOriginals() {
    return this.sharedLibrary?.originals() || [];
  }
  // Get the merged stream catalog or fall back to local configured aliases.
  streams() {
    return (
      this.sharedLibrary?.streams() ||
      this.store.config().playback.streams.map((s) => ({ ...s, usable: true, local: true }))
    );
  }
  // Expose per-source health without including SMB credentials.
  status() {
    return {
      scanning: !!this.pending,
      lastScan: this.lastScan,
      available: this.local().length,
      roots: this.store
        .config()
        .roots.map((r) => ({
          id: r.id,
          enabled: r.enabled,
          path:
            r.type === 'smb'
              ? 'smb://' + r.smb.host + '/' + r.smb.share + '/' + r.smb.folder
              : r.type === 'remote' ? remoteLabel(r.remote) : r.path,
          type: r.type || 'local',
          ...this.health.get(r.id),
        })),
    };
  }
}
