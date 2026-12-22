// Duplicates are files with the same CID (PLAN.md 1.4 Library item 6). A
// library file has its CID once added to Kubo. A pending contribution's is
// computed once, in the background, when review first lists it.
import { sourceVersion } from './catalog.mjs';

export class PendingDuplicates {
  constructor(library) {
    Object.assign(this, { library, cids: new Map(), running: null, controller: new AbortController() });
  }
  identify(items) {
    const missing = items.filter((x) => !this.cids.has(sourceVersion(x)));
    if (!missing.length || this.running) return;
    const { signal } = this.controller;
    this.running = (async () => {
      for (const x of missing) {
        if (signal.aborted) return;
        this.cids.set(sourceVersion(x), await this.library.network.identify(x.path, signal).catch(() => null));
      }
    })().finally(() => { this.running = null; });
  }
  // Each pending item, marked with another file of the same bytes.
  reviewed(items) {
    const pending = this.library.contributions.pending();
    const current = new Set(pending.map(sourceVersion));
    for (const key of this.cids.keys()) if (!current.has(key)) this.cids.delete(key);
    this.identify(items);
    const groups = new Map();
    const add = (cid, key, label) => { if (cid) groups.set(cid, [...groups.get(cid) ?? [], { key, label }]); };
    for (const row of this.library.local()) add(row.cid, sourceVersion(row), row.name ?? row.relative);
    for (const x of pending) add(this.cids.get(sourceVersion(x)), sourceVersion(x), 'Pending · ' + x.name);
    return items.map((x) => {
      const key = sourceVersion(x), others = (groups.get(this.cids.get(key)) ?? []).filter((e) => e.key !== key);
      return others.length ? { ...x, duplicate: others[0].label, otherCopies: others.length } : x;
    });
  }
  close() {
    this.controller.abort();
    return this.running;
  }
}
