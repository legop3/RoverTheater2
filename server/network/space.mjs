// The cache's space: what may be removed, and making room.

import { now } from './shared.mjs';

export class NetworkSpace {
  // Pins and records agree: a library file whose pin is gone (a new or reset
  // repository) is added again, a copy whose pin is gone is forgotten, and a
  // pin nothing has recorded for ten minutes (an interrupted add, a file
  // since changed or removed, a copy whose record was discarded) is unpinned
  // and Kubo collects its blocks. An add or a copy records its pin moments
  // after making it, so records are read before the pins. With no pin list
  // (Kubo busy or stopping) nothing changes.
  async prune(r) {
    if (!r.info) return;
    const db = this.store.db,
      sources = db.prepare('SELECT DISTINCT cid FROM catalog_sources WHERE cid IS NOT NULL').all(),
      copies = db.prepare('SELECT cid FROM catalog_copies').all(),
      pins = new Set(await r.pins());
    for (const { cid } of sources)
      if (!pins.has(cid)) {
        db.prepare('UPDATE catalog_sources SET cid=NULL WHERE cid=?').run(cid);
        for (const row of this.library.rows ?? []) if (row.cid === cid) row.cid = null;
      }
    for (const { cid } of copies)
      if (!pins.has(cid)) db.prepare('DELETE FROM catalog_copies WHERE cid=?').run(cid);
    const kept = new Set([
      ...db
        .prepare('SELECT cid FROM catalog_copies')
        .all()
        .map((x) => x.cid),
      ...db
        .prepare('SELECT cid FROM catalog_sources WHERE cid IS NOT NULL')
        .all()
        .map((x) => x.cid),
    ]);
    const seen = (this.unrecorded ??= new Map());
    for (const cid of seen.keys()) if (kept.has(cid) || !pins.has(cid)) seen.delete(cid);
    let removed = 0;
    for (const cid of pins) {
      if (kept.has(cid)) continue;
      if (!seen.has(cid)) {
        seen.set(cid, now());
        continue;
      }
      if (now() - seen.get(cid) < 600000) continue;
      await r.unpin(cid);
      seen.delete(cid);
      removed++;
    }
    if (removed)
      await r.collectGarbage().catch((e) => {
        r.error = e.message;
      });
  }
  // The online installations holding each CID.
  availability() {
    const locals = new Set(this.localRows().map((x) => x.cid));
    const map = new Map();
    for (const cid of locals) map.set(cid, new Set([this.id]));
    for (const x of this.library.sharedLibrary?.copies() ?? []) {
      if (!map.has(x.cid)) map.set(x.cid, new Set());
      map.get(x.cid).add(x.node);
    }
    return map;
  }
  // Room left for playback: a background copy leaves a tenth of the
  // allocation, at most 5 GB, free.
  playbackHeadroom(repo) {
    return Math.min(5e9, Math.floor(repo.config.maxBytes * 0.1));
  }
  // The running cache repository when it has room for a background copy.
  roomFor(size) {
    const r = this.ready(),
      needed = Math.ceil(size * 1.15 + 1048576);
    return r && r.free >= needed + this.playbackHeadroom(r) ? r : null;
  }
  copyBusy(x, r) {
    const url = r.url(x.cid);
    return this.playing.has(url) || this.removing.has(url);
  }
  // Bytes of recorded copies that are in use, and that reclaim could unpin.
  retention(r) {
    let kept = 0,
      reclaimable = 0;
    for (const x of this.localRows()) {
      if (this.cfg().enabled && this.shaped && !this.copyBusy(x, r)) reclaimable += x.size;
      else kept += x.size;
    }
    return { protectedBytes: kept, reclaimableBytes: reclaimable };
  }
  // Unpin idle copies, least recently played first, until enough() or none
  // is left, and let Kubo collect their blocks.
  async reclaim(r, enough) {
    if (this.reclaiming || this.closed) return;
    this.reclaiming = true;
    try {
      const candidates = this.localRows().sort(
        (a, b) =>
          (this.played.get(r.url(a.cid)) || 0) - (this.played.get(r.url(b.cid)) || 0) ||
          b.size - a.size,
      );
      for (const item of candidates) {
        if ((await enough()) || this.closed || !r.info) break;
        const url = r.url(item.cid);
        if (this.copyBusy(item, r)) continue;
        this.removing.add(url);
        try {
          await r.unpin(item.cid);
          this.store.db.prepare('DELETE FROM catalog_copies WHERE cid=?').run(item.cid);
          this.recentlyReclaimed.set(item.cid, now() + 30 * 60 * 1000);
          this.lastAnnounce = 0;
          await r.collectGarbage();
        } finally {
          this.removing.delete(url);
          this.played.delete(url);
        }
      }
      await this.snapshot();
    } finally {
      this.reclaiming = false;
    }
  }
  // The cache repository with room for size bytes, after reclaiming idle
  // copies when needed.
  async room(size) {
    const r = this.ready();
    if (!r) throw Error('The cache repository is not running');
    const enough = async () => (await r.capacity()) >= size;
    if (!(await enough())) await this.reclaim(r, enough);
    // Blocks an earlier failure unpinned without collecting.
    if (!(await enough())) await r.collectGarbage();
    if (!(await enough()))
      throw Error(
        'The cache has no room for ' +
          (size / 1e6).toFixed(1) +
          ' MB: ' +
          (r.free / 1e6).toFixed(1) +
          " MB of the allocation and the drive's free space is left after every idle copy",
      );
    return r;
  }
}
