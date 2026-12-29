// The cache network (PLAN.md 1.4 Sharing): this installation's Kubo repository,
// the peers in MRR presence, library files added to Kubo and cache copies.

import { randomUUID } from 'node:crypto';
import { PRESENCE_TTL } from '../mrr/envelope.mjs';
import { Repository } from './repository/index.mjs';
import { rememberContent } from '../library/catalog/records.mjs';
import { Transfers } from './transfers.mjs';
import { cacheLocation } from '../app/config.mjs';
import { now } from './shared.mjs';
import { mix } from '../app/mix.mjs';
import { NetworkBandwidth } from './bandwidth.mjs';
import { NetworkPeers } from './peers.mjs';
import { NetworkReports } from './reports.mjs';
import { NetworkSpace } from './space.mjs';
import { NetworkCopies } from './copies.mjs';
import { NetworkPlay } from './play.mjs';
import { NetworkState } from './state.mjs';

export class StorageNetwork {
  constructor(store, library, dir, { repository = Repository } = {}) {
    Object.assign(this, {
      store,
      library,
      dir,
      repository,
      // Cache copies playing now (URL → readers), when each last played, and
      // those being unpinned; reclaim skips the first and the last.
      playing: new Map(),
      played: new Map(),
      removing: new Set(),
      peers: new Map(),
      repo: null,
      lastTick: 0,
      lastAnnounce: 0,
      lastReport: 0,
      lastPeering: 0,
      lastRefresh: 0,
      lastRepair: 0,
      streams: new Set(),
      bufferPauses: 0,
      pending: null,
      error: null,
      shaped: false,
      closed: false,
      dirty: true,
      reclaiming: false,
      recentlyReclaimed: new Map(),
      transfers: new Transfers(),
      failedAdds: new Map(),
    });
    const db = store.db;
    let id = db.prepare("SELECT value FROM settings WHERE key='network-id'").get()?.value;
    if (!id) {
      id = randomUUID();
      db.prepare("INSERT INTO settings VALUES('network-id',?)").run(id);
    }
    this.id = id;
  }
  changed() {
    this.dirty = true;
    this.lastTick = 0;
  }
  receive(p) {
    if (this.closed || p.node === this.id) return;
    const old = this.peers.get(p.peer);
    // Online since: how long it has had to connect before it is a problem.
    const since = old && now() - old.seen < PRESENCE_TTL ? old.since : now();
    this.peers.set(p.peer, { ...old, ...p, since, seen: now() });
  }
  cfg() {
    const c = this.store.config();
    return { ...c.network, store: cacheLocation(c) };
  }
  onlinePeers() {
    return [...this.peers.values()].filter((p) => now() - p.seen < PRESENCE_TTL);
  }
  // The cache repository, once Kubo runs and its pins are checked.
  ready() {
    const r = this.repo;
    return r?.info && !r.recovering ? r : null;
  }
  // Recorded copies in the running repository.
  localRows() {
    if (!this.ready()) return [];
    return this.store.db
      .prepare('SELECT i.* FROM catalog_content i JOIN catalog_copies c ON c.cid=i.cid')
      .all();
  }
  // Cache copies held here, one row per name the content is known by.
  copies() {
    const names = this.store.db.prepare('SELECT name FROM catalog_aliases WHERE cid=?');
    return this.localRows().flatMap((x) => names.all(x.cid).map((a) => ({ ...x, name: a.name })));
  }
  // Record a pinned cache copy. A copy whose pin is gone (a new cache
  // location, a reset repository) is forgotten by the next pin check.
  copy(x) {
    const db = this.store.db;
    db.exec('BEGIN IMMEDIATE');
    try {
      if (!rememberContent(db, x)) throw Error('Conflicting content identity');
      db.prepare('INSERT OR REPLACE INTO catalog_copies VALUES(?,?)').run(x.cid, now());
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }
  // The guard runs apart from the cycle, so it can stop Kubo while a cycle is slow.
  tick() {
    if (this.closed) return;
    if (!this.guardPending) {
      this.guardPending = this.guard()
        .catch((e) => {
          this.shaped = false;
          this.error = e.message;
          this.repo?.stop();
        })
        .finally(() => {
          this.guardPending = null;
        });
    }
    if (this.pending || now() - this.lastTick < 4000) return;
    this.lastTick = now();
    this.pending = this.cycle()
      .catch((e) => {
        this.error = e.message;
      })
      .finally(() => {
        this.pending = null;
      });
  }
  cancelTransfers(reason) {
    return this.transfers.cancelMatching(() => true, Error(reason));
  }
  // Start Kubo, check pins, connect to peers, pull catalogs and make copies.
  async cycle() {
    const c = this.cfg();
    if (!c.enabled || !this.shaped) {
      this.repo?.stop();
      this.error = c.enabled ? 'Bandwidth controller not ready; networking paused' : null;
      return;
    }
    // Restart the repository only when its storage configuration changed.
    const signature = JSON.stringify(c.store);
    if (this.dirty || this.signature !== signature) {
      await this.cancelTransfers('Storage configuration changed');
      this.dirty = false;
      this.signature = signature;
      if (JSON.stringify(this.repo?.config) !== signature) {
        this.repo?.stop();
        this.repo = new this.repository(c.store);
      }
      this.lastRefresh = 0;
      this.lastAnnounce = 0;
    }
    // Check the recorded copies against the repository.
    if (now() - this.lastRefresh > 15000) {
      this.lastRefresh = now();
      const r = this.repo;
      if (!this.shaped || !this.cfg().enabled || this.closed) return;
      if (!r.info) r.recovering = true;
      try {
        await r.refresh();
        await this.prune(r);
      } finally {
        r.recovering = false;
      }
      for (const x of this.localRows())
        if (!(await r.has(x.cid)))
          this.store.db.prepare('DELETE FROM catalog_copies WHERE cid=?').run(x.cid);
    }
    if (this.closed || !this.cfg().enabled) return;
    const r = this.ready();
    if (r && !r.checked && this.library.lastScan) {
      r.checked = true;
      this.recheck(r).catch(() => {});
    }
    if (now() - this.lastAnnounce > 20000) {
      this.lastAnnounce = now();
      await this.snapshot();
    }
    await this.measureLinks();
    if (this.diagnostics && now() - this.lastReport > 60000) {
      this.lastReport = now();
      await this.publishDiagnostics(r).catch((e) => {
        this.error = e.message;
      });
    }
    // Dialing and catalog pulls run apart from the cycle.
    if (!this.peering && now() - this.lastPeering > 20000) {
      this.lastPeering = now();
      this.peering = this.connectPeers()
        .then(() => this.pullCatalogs())
        .catch((e) => {
          this.error = e.message;
        })
        .finally(() => {
          this.peering = null;
        });
    }
    if (!this.adding) {
      const next = this.nextAdd();
      if (next) this.launch('adding', { kind: 'add', item: next });
    }
    if (
      !this.background &&
      !this.reclaiming &&
      !this.buffering() &&
      now() - this.lastRepair > 4000
    ) {
      this.lastRepair = now();
      const next = this.chooseCopy();
      if (next && !this.reclaiming) this.launch('background', next);
    }
    if (this.ready()) this.error = null;
  }
  close() {
    this.closed = true;
    this.repo?.stop();
    return Promise.allSettled([
      this.pending,
      this.guardPending,
      this.peering,
      this.transfers.close(),
    ]);
  }
}
mix(
  StorageNetwork,
  NetworkBandwidth,
  NetworkPeers,
  NetworkReports,
  NetworkSpace,
  NetworkCopies,
  NetworkPlay,
  NetworkState,
);
