// Duplicates are files with the same CID (PLAN.md 1.4 Library item 6). A
// library file has its CID once added to Kubo. One without (a pending upload,
// or any file while the storage network is off) is identified in the
// background when it shares its size with another file, and only once per
// version.
import { sourceVersion } from './catalog/records.mjs';

export class Duplicates {
  constructor(library) {
    Object.assign(this, {
      library,
      cids: new Map(),
      running: null,
      controller: new AbortController(),
    });
  }
  // Every file here and every pending upload, each with its CID if known.
  files() {
    const rows = [...this.library.local(), ...(this.library.contributions?.pending() ?? [])];
    const sizes = new Map(),
      current = new Set(rows.map(sourceVersion));
    for (const key of this.cids.keys()) if (!current.has(key)) this.cids.delete(key);
    for (const { size } of rows) sizes.set(size, (sizes.get(size) ?? 0) + 1);
    const missing = rows.filter(
      (x) => !x.cid && sizes.get(x.size) > 1 && !this.cids.has(sourceVersion(x)),
    );
    if (missing.length && !this.running) {
      const { signal } = this.controller;
      this.running = (async () => {
        for (const x of missing) {
          if (signal.aborted) return;
          this.cids.set(
            sourceVersion(x),
            await this.library.network.identify(x.path, signal).catch(() => null),
          );
        }
      })().finally(() => {
        this.running = null;
      });
    }
    return {
      rows: rows.map((x) => ({
        key: sourceVersion(x),
        row: x,
        cid: x.cid || this.cids.get(sourceVersion(x)),
      })),
      checking: missing.length,
    };
  }
  // CID by path, for each library file whose CID another one here shares.
  matches() {
    const groups = new Map(),
      matches = new Map();
    for (const { row, cid } of this.files().rows)
      if (cid && !row.relative.endsWith('.rt2-pending'))
        groups.set(cid, (groups.get(cid) ?? new Set()).add(row.path));
    for (const [cid, paths] of groups)
      if (paths.size > 1) for (const path of paths) matches.set(path, cid);
    return matches;
  }
  get checking() {
    return this.files().checking;
  }
  // Each pending item, marked with another file of the same bytes.
  reviewed(items) {
    const { rows } = this.files(),
      groups = new Map(),
      byKey = new Map(rows.map((x) => [x.key, x]));
    for (const { key, row, cid } of rows) {
      const label = row.relative.endsWith('.rt2-pending')
        ? 'Pending · ' + row.name
        : (row.name ?? row.relative);
      if (cid) groups.set(cid, [...(groups.get(cid) ?? []), { key, label }]);
    }
    return items.map((x) => {
      const key = sourceVersion(x),
        others = (groups.get(byKey.get(key)?.cid) ?? []).filter((e) => e.key !== key);
      return others.length ? { ...x, duplicate: others[0].label, otherCopies: others.length } : x;
    });
  }
  close() {
    this.controller.abort();
    return this.running;
  }
}
