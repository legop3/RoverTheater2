// The Library: scans attached libraries into the index without changing
// them, and makes library changes through plain file calls.

import { createHash } from 'node:crypto';
import { findEntry, catalogEntries, sourceKey } from './catalog/entries.mjs';
import { storageLabel, canWrite } from '../storage/remote.mjs';
import { treePath, nameRows } from './tree.mjs';
import { sameStorage, locationHashes, scanRoot } from './scan-root.mjs';
import { mix } from '../app/mix.mjs';
import { LibraryFiles } from './library-files.mjs';

export class Library {
  // Health is live state; SQLite retains the last indexed rows and configuration.
  constructor(store, { mounts } = {}) {
    Object.assign(this, { mounts });
    this.store = store;
    this.health = new Map();
    this.pending = null;
    this.lastScan = 0;
    this.rows = [];
    // Uploads waiting for approval, by library, from the last scan.
    this.waiting = new Map();
    this.generation = 0;
    // Index fingerprints by root, to tell other installations what changed.
    this.fingerprints = new Map();
  }
  // Another installation changed storage that a library here also attaches.
  peerChanged(sent) {
    if (
      this.store
        .config()
        .roots.some((r) => r.enabled && r.remote && sameStorage(locationHashes(r.remote), sent))
    )
      this.dirty = true;
  }
  invalidate() {
    this.generation++;
    this.lastScan = 0;
    this.rows = [];
    this.waiting.clear();
    this.health.clear();
  }
  // One scan at a time; a scan started before a settings change is discarded.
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
          // A network library or host folder is scanned once the mount helper has mounted it.
          await this.mounts?.ready(r);
          const s = await scanRoot(r);
          if (g !== this.generation) return;
          this.store.replaceRoot(r.id, s.rows);
          this.waiting.set(
            r.id,
            (s.pending ?? []).map((x) => ({
              ...x,
              root_id: r.id,
              name: treePath(r.mount || '', x.relative),
            })),
          );
          const print = createHash('sha256');
          for (const x of s.rows) print.update(x.relative + '\0' + x.size + '\0' + x.mtime + '\n');
          const before = this.fingerprints.get(r.id),
            after = print.digest('hex');
          this.fingerprints.set(r.id, after);
          if (r.remote && before && before !== after) changed.push(locationHashes(r.remote));
          this.health.set(r.id, {
            online: true,
            scanning: false,
            ...(await this.checkWrites(r)),
            count: s.rows.length,
            bytes: s.rows.reduce((n, x) => n + x.size, 0),
            capacity: s.capacity,
            free: s.free,
          });
        } catch (e) {
          if (g !== this.generation) return;
          this.store.rootOffline?.(r.id);
          this.waiting.delete(r.id);
          this.health.set(r.id, {
            ...this.health.get(r.id),
            online: false,
            scanning: false,
            error: e.killed ? 'Listing the library took too long and was stopped' : e.message,
          });
        }
      }
      if (g === this.generation) {
        this.rows = nameRows(
          this.store.files(roots.filter((r) => this.health.get(r.id)?.online).map((r) => r.id)),
          roots,
        );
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
  // buffered, cid, sourcePath, from}; release keeps the opened file from being
  // evicted, buffered takes the player's buffer reports, from says where it
  // plays from.
  async open(item, { signal, progress = () => {} } = {}) {
    signal?.throwIfAborted();
    const entry = findEntry(catalogEntries(this), item);
    if (!entry) throw Error('Not available now: ' + item.relative);
    const sources = [...entry.sources].sort(
      (a, b) => (sourceKey(b) === item.prefer) - (sourceKey(a) === item.prefer),
    );
    let error;
    for (const source of sources) {
      try {
        return await this.openSource(source, { signal, progress });
      } catch (e) {
        signal?.throwIfAborted();
        error = e;
      }
    }
    throw error;
  }
  async openSource(source, { signal, progress }) {
    if (source.kind === 'local') {
      progress({ stage: 'Checking local media' });
      const row = this.rows.find((x) => x.path === source.path);
      if (!row) throw Error('Local source is offline');
      const url = row.path;
      return { url, cid: row.cid || null, sourcePath: row.path, from: 'Attached library' };
    }
    // A peer's file or a cache copy plays from Kubo by CID.
    const copy = await this.network.play(source.cid, { signal, progress });
    return {
      url: copy.path,
      release: copy.release,
      buffered: copy.buffered,
      cid: copy.cid,
      sourcePath: source.kind === 'original' ? 'peer:' + source.node + '/' + source.id : undefined,
      from: copy.from,
    };
  }
  // Published uploads are indexed under their attached library.
  local() {
    return this.rows.slice();
  }
  // List CIDs with an online provider, whether or not the local node has a pin.
  shared() {
    return this.network?.availableItems() || [];
  }
  remoteOriginals() {
    return this.sharedLibrary?.originals() || [];
  }
  // Expose per-source health without including SMB credentials.
  status() {
    return {
      scanning: !!this.pending,
      lastScan: this.lastScan,
      available: this.local().length,
      roots: this.store.config().roots.map((r) => ({
        id: r.id,
        enabled: r.enabled,
        path: storageLabel(r),
        canWrite: canWrite(r),
        ...this.health.get(r.id),
      })),
    };
  }
}
mix(Library, LibraryFiles);
