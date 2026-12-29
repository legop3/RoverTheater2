// Library files added to Kubo and background copies of other installations' files.

import fs from 'node:fs/promises';
import { sourceVersion, linkSource } from '../library/catalog/records.mjs';
import { score, now, COPIES, PAUSED } from './shared.mjs';

// The installations that should copy an item, in an order every observer
// computes the same.
export function rankTargets(item, nodes, desired) {
  const present = new Set(nodes.filter((n) => n.has).map((n) => n.id));
  return nodes
    .filter((n) => !present.has(n.id) && n.free >= item.size * 1.15 + 1048576)
    .sort((a, b) => score(item.cid, a.id).localeCompare(score(item.cid, b.id)))
    .slice(0, Math.max(0, desired - present.size))
    .map((n) => n.id);
}

export class NetworkCopies {
  // A cache copy of a peer's file, original or copy, that too few
  // installations hold. None while library files here wait to be added: one
  // could be the same content.
  chooseCopy() {
    if (this.nextAdd()) return null;
    const shared = this.library.sharedLibrary,
      avail = this.availability(),
      local = new Set([
        ...this.localRows().map((x) => x.cid),
        ...(shared?.eligible() ?? []).map((x) => x.cid),
      ]);
    for (const x of shared?.originals() ?? []) {
      if (!avail.has(x.cid)) avail.set(x.cid, new Set());
      avail.get(x.cid).add(x.node);
    }
    for (const [cid, until] of this.recentlyReclaimed)
      if (until <= now()) this.recentlyReclaimed.delete(cid);
    const items = [
      ...new Map(
        [...(shared?.originals() ?? []), ...(shared?.copies() ?? [])].map((x) => [x.cid, x]),
      ).values(),
    ].filter((x) => !local.has(x.cid) && !this.recentlyReclaimed.has(x.cid));
    items.sort((a, b) => avail.get(a.cid).size - avail.get(b.cid).size || a.size - b.size);
    for (const x of items) {
      const r = this.roomFor(x.size);
      if (!r) continue;
      const nodes = new Map([[this.id, { id: this.id, free: r.free, has: false }]]);
      for (const p of this.onlinePeers()) {
        const old = nodes.get(p.node);
        nodes.set(p.node, {
          id: p.node,
          free: Math.max(old?.free || 0, p.free),
          has: avail.get(x.cid).has(p.node),
        });
      }
      if (rankTargets(x, [...nodes.values()], COPIES).includes(this.id))
        return { kind: 'keep', item: x };
    }
    return null;
  }
  // The next library file to add to Kubo: one whose current version has no
  // CID. A version that failed waits an hour; a rescan that finds the file
  // changed (one still being written, say) is a new version.
  nextAdd() {
    if (!this.ready()) return null;
    return (
      (this.library.sharedLibrary?.eligible() ?? []).find(
        (x) => !x.cid && !(now() - (this.failedAdds.get(sourceVersion(x)) || 0) < 3600000),
      ) || null
    );
  }
  jobKey(job) {
    return job.kind === 'add' ? 'add:' + job.item.path : 'ipfs:' + job.item.cid;
  }
  // One add and one background copy at a time, beside whatever plays.
  launch(lane, job) {
    if (this[lane]) return this[lane];
    this[lane] = this.transfers
      .submit(this.jobKey(job), (ctx) => this.runJob(job, ctx), {
        media: { name: job.item.name || job.item.relative, size: job.item.size, kind: job.kind },
      })
      .catch((e) => {
        if (e === PAUSED) return;
        this.error = e.message;
        if (job.kind === 'add') this.failedAdds.set(sourceVersion(job.item), now());
        else this.lastRepair = now() + 15000;
      })
      .finally(() => {
        this[lane] = null;
      });
    return this[lane];
  }
  async runJob(job, context) {
    const progress = {
      bytes: 0,
      total: job.item.size,
      started: now(),
      stage: job.kind === 'add' ? 'Adding to the library index' : 'Checking cache room',
    };
    const report = (value) => {
      Object.assign(progress, value);
      context.report({ ...progress });
    };
    report({});
    return job.kind === 'add'
      ? this.add(job.item, context.signal)
      : this.keep(job.item, { ...context, report });
  }
  // Add a library file by reference. It must not change while Kubo reads it.
  async add(item, signal) {
    const r = this.ready();
    if (!r) throw Error('The cache repository is not running');
    const before = await fs.stat(item.path);
    if (before.size !== item.size || Math.trunc(before.mtimeMs) !== item.mtime)
      throw Error('Source changed');
    const cid = await r.addFile(item.path, signal);
    const after = await fs.stat(item.path);
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs)
      throw Error('Source changed while it was added');
    linkSource(this.store.db, item, cid);
    // Content that is a library file here is no longer a cache copy.
    this.store.db.prepare('DELETE FROM catalog_copies WHERE cid=?').run(cid);
    item.cid = cid;
    this.lastAnnounce = 0;
    return cid;
  }
  // Once per repository start: a library file Kubo reads from a path that is
  // gone loses its CID and is added again (repository addFile).
  async recheck(r) {
    for (const x of this.library.sharedLibrary?.eligible() ?? []) {
      if (this.closed || r !== this.repo) return;
      if (x.cid && !(await r.referenced(x.cid).catch(() => true))) {
        this.store.db.prepare('UPDATE catalog_sources SET cid=NULL WHERE path=?').run(x.path);
        x.cid = null;
      }
    }
  }
  // A peer's file played to the end has every block here: pinning it needs
  // no download and no room. One played in part (seeked past, stopped, or
  // collected while it played) is left to background copies.
  async keepPlayed(item) {
    const r = this.ready();
    if (!r || this.playable().some((x) => x.cid === item.cid)) return;
    if (!(await r.pinHeld(item.cid))) return;
    this.copy({ cid: item.cid, name: item.name, size: item.size });
    this.lastAnnounce = 0;
  }
  // Fetch every block of a peer's file and pin it: a cache copy here.
  async keep(item, { signal, report }) {
    if (this.playable().some((x) => x.cid === item.cid)) return item.cid;
    const r = await this.room(Math.ceil(item.size * 1.15 + 1048576));
    if (!this.shaped || !this.cfg().enabled) throw Error('Storage networking is paused');
    report({ stage: 'Copying to the cache', bytes: 0 });
    await r.keep(item.cid, {
      signal,
      progress: (blocks) => report({ bytes: Math.min(item.size, blocks * 262144) }),
    });
    try {
      this.copy({ cid: item.cid, name: item.name, size: item.size });
    } catch (e) {
      if (!this.transfers.jobs.size || !this.localRows().some((x) => x.cid === item.cid))
        await r.unpin(item.cid).catch(() => {});
      throw e;
    }
    this.lastAnnounce = 0;
    await r.capacity().catch((e) => {
      r.error = e.message;
    });
    await this.snapshot().catch((e) => {
      this.error = e.message;
    });
    return item.cid;
  }
}
