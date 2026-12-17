// Indexes source media without moving or changing it. The Library facade unifies local/NAS rows with the storage and original-peer subsystems.

import fs from 'node:fs/promises';
import path from 'node:path';
import { within } from './config.mjs';
import { remoteLabel } from './remote-storage.mjs';
const ext = new Set(
  'mp4 mkv webm avi mov m4v mpg mpeg ts flv wmv ogv mp3 flac wav ogg opus m4a aac'.split(' '),
);
// Recursively index supported local files inside the real mount boundary, without following symlinks.
export async function scanRoot(root, base = '/media') {
  const actual = await fs.realpath(root.path),
    boundary = await fs.realpath(base);
  if (!within(boundary, actual)) throw Error('Root escapes media mount');
  const rows = [];
  // Skip IPFS block directories and symbolic links; store relative title plus trusted absolute path.
  async function visit(dir) {
    for (const e of await fs.readdir(dir, { withFileTypes: true })) {
      if (e.isSymbolicLink() || e.name.startsWith('.rovertheater2-')) continue;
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
  constructor(store) {
    this.store = store;
    this.health = new Map();
    this.pending = null;
    this.lastScan = 0;
    this.rows = [];
    this.generation = 0;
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
          const s = ['smb', 'remote'].includes(r.type) ? await this.nas.scan(r) : await scanRoot(r);
          if (g !== this.generation) return;
          // Replace this root's index transactionally only after a successful scan.
          const rows=this.contributions?.publications?this.contributions.publications.indexRows(r,s.rows):s.rows;
          this.store.replaceRoot(r.id, rows);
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
        this.rows = this.store.files(
          roots.filter((r) => this.health.get(r.id)?.online).map((r) => r.id),
        );
        this.lastScan = Date.now();
      }
    })().finally(() => {
      this.pending = null;
    });
    return this.pending;
  }
  // Attached native sources are directly streamable via their private range reader.
  isDirectLocal(item){
    if(!item?.path?.startsWith('nas:'))return item?.kind==='local';
    const row=this.rows.find(r=>r.path===item.path);
    return !!row&&this.store.config().roots.some(r=>r.id===row.root_id&&r.enabled&&['smb','remote'].includes(r.type));
  }
  // Include approved uploads alongside currently available original files.
  local() {
    return [...this.rows, ...(this.contributions?.approvedRows() || [])];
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
  // Legacy view of directly playable original files and pinned gateway URLs.
  available() {
    return [...this.local(), ...(this.network?.playable() || [])];
  }
  find(q) {
    q = q.trim().toLowerCase();
    return q
      ? this.rows
          .filter((r) => r.relative.toLowerCase().includes(q))
          .sort(
            (a, b) =>
              Number(b.relative.toLowerCase() === q) - Number(a.relative.toLowerCase() === q),
          )
      : [];
  }
  async resolve(q) {
    const local = this.find(q)[0];
    return local || (await this.network?.resolve(q));
  }
  // Expose per-source health without including SMB credentials.
  status() {
    return {
      scanning: !!this.pending,
      lastScan: this.lastScan,
      available: this.rows.length,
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
