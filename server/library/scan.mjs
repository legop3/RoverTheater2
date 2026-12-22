// Indexes source media without moving or changing it. The Library facade unifies local/NAS rows with the storage and original-peer subsystems.

import fs from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { linkSource, catalogEntries, findEntry, sourceKey } from './catalog.mjs';
import {LibraryFilesystem} from '../storage/library.mjs';
import path from 'node:path';
import { within, cacheLocation } from '../config.mjs';
import { assertLibraryRoot, storageLabel, storageLocation, canWrite } from '../storage/remote.mjs';
import { assertLibraryPath, reservedLibraryPath, isMediaName, isPendingName, settingsVersion, settingsName, SETTINGS_LIMIT } from '../storage/paths.mjs';
import { assertLocalStorageBoundaries, assertRootSeparation } from '../storage/boundaries.mjs';
import { nameRows, treePath, folderSettings, mergeFolders, mountPath } from './tree.mjs';
import { checkStream, streamFile } from './stream.mjs';
import { contributionFilename } from '../public/manifest.mjs';
import { stagedFile, appendBlock, publishStaged, sha256 } from '../jobs/primitives.mjs';
import { priorityRank } from '../cache/scheduler.mjs';
// Recursively index supported local files inside the real mount boundary, without following symlinks.
export async function scanRoot(root, base = '/media') {
  assertLibraryRoot(root);
  const actual = await fs.realpath(root.path),
    boundary = await fs.realpath(base);
  if (!within(boundary, actual)) throw Error('Root escapes media mount');
  assertLibraryPath(actual);
  const rows = [], pending = [], found = [];
  // Skip IPFS block directories and symbolic links; store relative title plus trusted absolute path.
  // Uploads waiting for approval are listed apart, and so are folder settings.
  async function visit(dir) {
    for (const e of await fs.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name), version = e.isFile() && settingsVersion(e.name);
      if (version) found.push({ folder: path.relative(actual, dir), version, path: full });
      if (e.isSymbolicLink() || reservedLibraryPath(e.name)) continue;
      if (e.isDirectory()) await visit(full);
      else if (e.isFile() && (isMediaName(e.name) || isPendingName(e.name))) {
        const s = await fs.stat(full);
        if (s.size > 0)
          (isPendingName(e.name) ? pending : rows).push({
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
  const settings = await readSettings(found, async (f) => {
    const h = await fs.open(f.path);
    try {
      const { buffer, bytesRead } = await h.read(Buffer.alloc(SETTINGS_LIMIT + 1), 0, SETTINGS_LIMIT + 1, 0);
      return buffer.subarray(0, bytesRead);
    } finally { await h.close(); }
  });
  return { rows, pending, settings, capacity: d ? d.blocks * d.bsize : null, free: d ? d.bavail * d.bsize : null };
}
// The newest settings file of each folder, [{folder, version}] as found by a
// scan, read and checked. One that cannot be read is reported, not used.
export async function readSettings(found, read) {
  const newest = new Map();
  for (const f of found) if ((newest.get(f.folder)?.version ?? 0) < f.version) newest.set(f.folder, f);
  const settings = [];
  for (const f of newest.values()) {
    try {
      const bytes = Buffer.from(await read(f));
      if (bytes.length > SETTINGS_LIMIT) throw Error('the file is too large');
      settings.push({ relative: f.folder, version: f.version, settings: folderSettings(JSON.parse(bytes.toString('utf8'))) });
    } catch (e) {
      settings.push({ relative: f.folder, version: f.version, error: 'The folder settings in ' + (f.folder || 'the top folder') + ' cannot be read: ' + e.message });
    }
  }
  return settings;
}
// Where a network library lives, as hashes of its location and of each folder
// enclosing it (its own first), so two installations can tell that they attach
// the same storage without saying where it is. Host folders never match.
export function locationHashes(remote) {
  const label = storageLocation(remote);
  if (!label) return [];
  const at = label.indexOf('://') + 3;
  const parts = label.slice(at).split('/').filter(Boolean);
  return parts.slice(1).map((_, i) => createHash('sha256').update(label.slice(0, at) + parts.slice(0, i + 2).join('/')).digest('hex'))
    .reverse();
}
// A sender's hashes reach this library when one location encloses the other.
export const sameStorage = (own, sent) => own.length > 0 && sent.length > 0 && (sent.includes(own[0]) || own.includes(sent[0]));

export class Library {
  // Health is live state; SQLite retains the last indexed rows and configuration.
  constructor(store, {storage,nas} = {}) {
    Object.assign(this,{storage,nas});
    this.store = store;
    this.health = new Map();
    this.pending = null;
    this.lastScan = 0;
    this.rows = [];
    // Uploads waiting for approval, by library, from the last scan.
    this.waiting = new Map();
    // Folder settings, by library, from the last scan: [{relative, version, settings | error}].
    this.settings = new Map();
    this.generation = 0;
    // Index fingerprints by root, to tell other installations what changed.
    this.fingerprints = new Map();
  }
  // Another installation changed storage that a library here also attaches.
  peerChanged(sent) {
    if (this.store.config().roots.some((r) => r.enabled && r.remote && sameStorage(locationHashes(r.remote), sent)))
      this.dirty = true;
  }
  async filesystem(id) {
    const config = this.store.config();
    const root = config.roots.find(r => r.id === id && r.enabled);
    if (!root) throw Error('Library unavailable');
    if (root.path) await assertLocalStorageBoundaries([root], cacheLocation(config), this.storage.data);
    return new LibraryFilesystem(root, this.writable(root));
  }
  // Writable when its kind of storage can write and the storage accepted the
  // last scan's test write (PLAN.md 1.4 Library item 1a). There is no switch.
  writable(root) {
    return canWrite(root) && this.health.get(root.id)?.writable === true;
  }
  // The test write: create and remove a staged file in the library's reserved
  // pending area. Media is never touched.
  async checkWrites(root) {
    if (!canWrite(root)) return { writable: false, readOnly: 'This kind of storage is read-only' };
    try {
      const fs = new LibraryFilesystem(root), stage = { identity: (await fs.info()).identity, token: randomUUID() };
      const call = stagedFile(fs, stage);
      stage.fileIdentity = (await call('pending-create')).identity;
      await call('pending-clean');
      return { writable: true, readOnly: null };
    } catch (e) {
      return { writable: false, readOnly: 'The storage refused a test write: ' + e.message };
    }
  }
  // Every folder's settings, by tree path, from the libraries online now, and
  // the problems with them (PLAN.md 1.4 Library item 8).
  folders() {
    const found = [], errors = [];
    for (const r of this.store.config().roots) {
      if (!r.enabled) continue;
      for (const f of this.settings.get(r.id) ?? []) {
        if (f.error) errors.push(f.error);
        else found.push({ path: treePath(r.mount || '', f.relative), ...f.settings });
      }
    }
    const merged = mergeFolders(found);
    return { folders: merged.folders, errors: [...errors, ...merged.errors] };
  }
  // Save one folder's settings as a new version of its settings file in each
  // writable library behind the folder. Saving a replay folder clears the
  // setting from the one before.
  async setFolder(folder, settings) {
    folder = mountPath(folder);
    const clean = folderSettings(settings), bytes = Buffer.from(JSON.stringify(clean));
    const fold = (x) => x.normalize('NFC').toLowerCase();
    const roots = this.store.config().roots.filter((r) => r.enabled && this.writable(r) &&
      (!r.mount || fold(folder) === fold(r.mount) || fold(folder).startsWith(fold(r.mount) + '/')));
    if (!roots.length) throw Error('No writable library has the folder ' + (folder || 'Library'));
    let saved = 0, error;
    for (const root of roots) {
      const relative = folder.slice((root.mount || '').length).replace(/^\//, '');
      const before = (this.settings.get(root.id) ?? []).find((f) => f.relative === relative)?.version ?? 0;
      const name = settingsName(Math.max(before + 1, Date.now()));
      try {
        await this.mutate(root.id, async (target) => {
          const stage = { identity: (await target.info()).identity, token: randomUUID() };
          const call = stagedFile(target, stage);
          stage.fileIdentity = (await call('pending-create')).identity;
          try {
            await appendBlock(call, bytes, 0, bytes.length, 0);
            const parent = await call('pending-folder', { folder: relative, createFrom: relative ? relative.split('/').length : 0 });
            await publishStaged(call, { name, folder: relative, parent: parent.identity, digest: sha256(bytes), size: bytes.length });
          } finally {
            await call('pending-clean').catch(() => {});
          }
        });
        saved++;
      } catch (e) { error = e; }
    }
    if (!saved) throw error;
    if (clean.replays) for (const { path: other, replays, ...rest } of this.folders().folders)
      if (replays && fold(other) !== fold(folder)) await this.setFolder(other, rest).catch(() => {});
    return this.folders();
  }
  async directory(id, relative, page) {
    return (await this.filesystem(id)).directory(relative, page);
  }
  checkPendingPath(id,relative) {
    if (this.replays?.protectsPath(id,relative))
      throw Error('Wait for the pending replay to finish before changing this path');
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
  // Check a stream link once, then write it as <name>.m3u into a folder.
  async addStream(id, folder, name, url) {
    const checked = await checkStream(url);
    const file = contributionFilename(String(name || checked.title || '').trim().replace(/\.m3u$/i, '') + '.m3u');
    const bytes = streamFile(file.slice(0, -4), checked.url);
    return this.mutate(id, async (target) => {
      const stage = { identity: (await target.info()).identity, token: randomUUID() };
      const call = stagedFile(target, stage);
      stage.fileIdentity = (await call('pending-create')).identity;
      try {
        await appendBlock(call, bytes, 0, bytes.length, 0);
        const parent = await call('pending-folder', { folder, createFrom: folder ? folder.split('/').length : 0 });
        await publishStaged(call, { name: file, folder, parent: parent.identity, digest: sha256(bytes), size: bytes.length });
      } catch (e) {
        await call('pending-clean').catch(() => {});
        throw e;
      }
      return { name: file };
    }, [folder ? folder + '/' + file : file]);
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
      AND s.availability='online'`);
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
    this.waiting.clear();
    this.settings.clear();
    this.health.clear();
  }
  // Run at most one scan at a time. A generation check prevents stale results from replacing newly configured sources.
  scan() {
    if (this.pending) return this.pending;
    const g = this.generation,
      roots = this.store.config().roots.filter((r) => r.enabled),
      changed = [];
    this.dirty = false;
    this.pending = (async () => {
      for (const r of roots) {
        if (g !== this.generation) return;
        try {
          this.health.set(r.id, { ...this.health.get(r.id), scanning: true });
          if (r.path) await assertRootSeparation(r, this.store.config().roots);
          if (r.path && this.storage) await assertLocalStorageBoundaries([r],cacheLocation(this.store.config()),this.storage.data);
          const s = r.remote ? await this.nas.scan(r) : await scanRoot(r);
          if (g !== this.generation) return;
          // Replace this root's index transactionally only after a successful scan.
          this.store.replaceRoot(r.id, s.rows);
          this.waiting.set(r.id, (s.pending ?? []).map((x) => ({ ...x, root_id: r.id, name: treePath(r.mount || '', x.relative) })));
          this.settings.set(r.id, s.settings ?? []);
          const print = createHash('sha256');
          for (const x of s.rows) print.update(x.relative + '\0' + x.size + '\0' + x.mtime + '\n');
          for (const x of s.settings ?? []) print.update(x.relative + '\0' + x.version + '\n');
          const before = this.fingerprints.get(r.id), after = print.digest('hex');
          this.fingerprints.set(r.id, after);
          if (r.remote && before && before !== after) changed.push(locationHashes(r.remote));
          this.storage?.remote?.reconcileOriginals?.(r.id);
          this.health.set(r.id, {
            online: true,
            scanning: false,
            ...await this.checkWrites(r),
            count: s.rows.length,
            bytes: s.rows.reduce((n, x) => n + x.size, 0),
            capacity: s.capacity,
            free: s.free,
          });
        } catch (e) {
          if (g !== this.generation) return;
          this.store.rootOffline?.(r.id);
          this.waiting.delete(r.id);
          this.settings.delete(r.id);
          this.health.set(r.id, {
            ...this.health.get(r.id),
            online: false,
            scanning: false,
            error: e.killed ? 'Listing the library took too long and was stopped' : e.message,
          });
        }
      }
      if (g === this.generation) {
        this.rows = nameRows(this.store.files(
          roots.filter((r) => this.health.get(r.id)?.online).map((r) => r.id),
        ), roots);
        this.lastScan = Date.now();
        for (const hashes of changed) if (hashes.length) this.onChange?.(hashes);
      }
    })().finally(() => {
      this.pending = null;
      // A configuration change may have requested another scan while this
      // one was busy. Drain the obsolete read before opening the new roots.
      if (g !== this.generation) return this.scan();
    });
    return this.pending;
  }
  // Open a library entry for playback: find it in the catalog as it is now and
  // try its sources in order (a file attached here, a peer's file, a cache
  // copy), falling through to the next when one fails. Returns {url, release,
  // cid, sourcePath}; release keeps the opened file from being evicted.
  async open(item, { signal, progress = () => {}, intent = 'playback' } = {}) {
    signal?.throwIfAborted();
    const entry = findEntry(catalogEntries(this), item);
    if (!entry) throw Error('Not available now: ' + item.relative);
    const sources = [...entry.sources].sort((a, b) => (sourceKey(b) === item.prefer) - (sourceKey(a) === item.prefer));
    let error;
    for (const source of sources) {
      try { return await this.openSource(source, { signal, progress, intent }); }
      catch (e) { signal?.throwIfAborted(); error = e; }
    }
    throw error;
  }
  async openSource(source, { signal, progress, intent }) {
    if (source.kind === 'local') {
      progress({ stage: 'Checking local media' });
      const row = this.rows.find((x) => x.path === source.path);
      if (!row) throw Error('Local source is offline');
      const url = row.path.startsWith('nas:') ? await this.nas.ensure(row, signal, progress, intent) : row.path;
      return { url, release: this.storage?.acquireLease(url), cid: row.cid || null, sourcePath: row.path };
    }
    // A peer's file or cache copy plays while it arrives (PLAN.md 1.4 Sharing item 1a); a prefetch,
    // or one going to a cache that is not a local folder, arrives whole through the storage scheduler.
    const now = priorityRank[intent?.priority ?? intent] >= priorityRank.autoplay;
    const copy = (now && this.progressive ? await this.progressive.open(source, signal) : null)
      ?? (source.kind === 'shared' ? await this.network.ensure(source.cid, signal, progress, intent, true)
        : await this.sharedLibrary.ensure(source, signal, progress, intent, true));
    return { url: copy.path, release: copy.release, cid: copy.cid || source.cid || null,
      sourcePath: source.kind === 'original' ? 'peer:' + source.node + '/' + source.id : undefined };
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
  // Expose per-source health without including SMB credentials.
  status() {
    return {
      scanning: !!this.pending,
      lastScan: this.lastScan,
      available: this.local().length,
      ...this.folders(),
      roots: this.store
        .config()
        .roots.map((r) => ({
          id: r.id,
          enabled: r.enabled,
          path: storageLabel(r),
          canWrite: canWrite(r),
          ...this.health.get(r.id),
        })),
    };
  }
}
