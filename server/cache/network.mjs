// Coordinates the storage network, not the playback queue. Each enabled store owns a Kubo repository; installations have one persistent identity even when they run several repositories. Each installation offers one catalog (peer/library.mjs) of its files and cache copies.

import fs from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { isIPv4 } from 'node:net';
import { validPeer, PRESENCE_TTL } from '../mrr/envelope.mjs';
import { Repository, CID, atomic, repoPath } from './ipfs.mjs';
import { rememberContent, linkSource, sourceVersion } from '../library/catalog.mjs';
import { Transfers } from './transfers.mjs';
import { storageLabel } from '../storage/remote.mjs';
import { cacheLocation } from '../config.mjs';
const now = () => Date.now();
const score = (cid, id) =>
  createHash('sha256')
    .update(cid + ':' + id)
    .digest('hex');
const gb = 1e9;
// An online peer still not connected after this long is a problem.
const UNREACHABLE_AFTER = 90000;
// The addresses other installations dial, in order (PLAN.md 1.4 Sharing item
// 4): this host's LAN addresses, the home MRR server's host, then the address
// the operator entered, each on the swarm port unless it names its own.
export function dialAddresses(peer, lan, mrrUrl, publicAddress) {
  let mrr = '';
  try {
    mrr = mrrUrl ? new URL(mrrUrl).hostname : '';
  } catch {}
  const hosts = [...lan, mrr, publicAddress]
    .filter(Boolean)
    .map((x) => (x.includes(':') ? x : x + ':4001'));
  return [...new Set(hosts)]
    .filter((x) => /^[a-zA-Z0-9.-]+:\d+$/.test(x))
    .slice(0, 8)
    .map((x) => {
      const [host, port] = x.split(':');
      return (isIPv4(host) ? '/ip4/' : '/dns4/') + host + '/tcp/' + port + '/p2p/' + peer;
    });
}

// Deterministically choose enough distinct installations with capacity for missing copies. The CID and installation ID give every observer the same ordering when their view agrees.
export function rankTargets(item, nodes, desired) {
  const present = new Set(nodes.filter((n) => n.has).map((n) => n.id));
  return nodes
    .filter((n) => !present.has(n.id) && n.free >= item.size * 1.15 + 1048576)
    .sort((a, b) => score(item.cid, a.id).localeCompare(score(item.cid, b.id)))
    .slice(0, Math.max(0, desired - present.size))
    .map((n) => n.id);
}
export class StorageNetwork {
  // Initialize durable catalog tables and a persistent installation ID; peer presence itself is temporary.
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
      repos: new Map(),
      lastTick: 0,
      lastAnnounce: 0,
      lastCatalog: 0,
      lastRefresh: 0,
      lastRepair: 0,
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
  // Update live presence without trusting our own announcements or allowing unbounded peer growth.
  receive(p) {
    if (this.closed || p.node === this.id) return;
    if (this.peers.size >= 256 && !this.peers.has(p.peer)) return;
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
  activeRepos() {
    return [...this.repos.values()].filter((r) => r.info && !r.recovering);
  }
  // Join the durable copy inventory with currently running repositories. A row alone does not prove a repository is online.
  localRows() {
    return this.store.db
      .prepare(
        'SELECT i.*,c.store_id,c.repository FROM catalog_content i JOIN catalog_copies c ON c.cid=i.cid',
      )
      .all()
      .filter((x) => {
        const r = this.repos.get(x.store_id);
        return r?.info && !r.recovering && x.repository === this.repositoryIdentity(r);
      });
  }
  // Cache copies held here, one row per name the content is known by.
  copies() {
    const names = this.store.db.prepare('SELECT name FROM catalog_aliases WHERE cid=?');
    return this.localRows().flatMap((x) => names.all(x.cid).map((a) => ({ ...x, name: a.name })));
  }
  // Record a pinned cache copy in the repository that owns it.
  copy(x, r) {
    const db = this.store.db,
      repository = this.repositoryIdentity(r);
    db.exec('BEGIN IMMEDIATE');
    try {
      if (!rememberContent(db, x)) throw Error('Conflicting content identity');
      db.prepare(
        'INSERT INTO catalog_copies VALUES(?,?,?,?) ON CONFLICT(cid,store_id,repository) DO UPDATE SET verified_at=excluded.verified_at',
      ).run(x.cid, r.config.id, repository, now());
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }
  repositoryIdentity(r) {
    if (!r.info?.id || !r.dir) throw Error('Cannot establish cache repository identity');
    return createHash('sha256')
      .update(
        JSON.stringify([
          r.info.id,
          r.dir,
          r.config.remote ? { ...r.config.remote, password: undefined } : null,
        ]),
      )
      .digest('hex');
  }
  // Pins and records agree: a library file whose pin is gone (a new or reset
  // repository) is added again, and a pin nothing has recorded for ten
  // minutes (an interrupted add, a file since changed or removed, a copy
  // whose record was discarded) is unpinned and Kubo collects its blocks.
  // An add or a copy records its pin moments after making it.
  async prune(r) {
    if (!r.info) return;
    const db = this.store.db,
      pins = new Set(await r.pins());
    for (const { cid } of db
      .prepare('SELECT DISTINCT cid FROM catalog_sources WHERE cid IS NOT NULL')
      .all())
      if (!pins.has(cid)) {
        db.prepare('UPDATE catalog_sources SET cid=NULL WHERE cid=?').run(cid);
        for (const row of this.library.rows ?? []) if (row.cid === cid) row.cid = null;
      }
    const kept = new Set([
      ...this.localRows()
        .filter((x) => x.store_id === r.config.id)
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
  // The peers the plugin lets connect: installations in MRR presence.
  async admit(r) {
    const ids = JSON.stringify(
      this.onlinePeers()
        .map((p) => p.peer)
        .sort(),
    );
    if (r.admitted === ids) return;
    await atomic(path.join(r.dir, 'rt2-peers.json'), ids);
    r.admitted = ids;
  }
  // Ask the shaping sidecar for the desired rate; a stale acknowledgement is treated as unsafe.
  async bandwidth(c) {
    await atomic(path.join(this.dir, 'bandwidth-request'), String(c.uploadKbps));
    const raw = await fs.readFile(path.join(this.dir, 'bandwidth-applied'), 'utf8').catch(() => '');
    const [rate, stamp] = raw.trim().split(/\s+/).map(Number);
    return rate === c.uploadKbps && Math.abs(now() / 1000 - stamp) < 10;
  }
  // Schedule non-overlapping asynchronous work. The independent guard can stop repositories even if a network operation is slow.
  tick() {
    if (this.closed) return;
    if (!this.guardPending) {
      this.guardPending = this.guard()
        .catch((e) => {
          this.shaped = false;
          this.error = e.message;
          for (const r of this.repos.values()) r.stop();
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
  // Sending counts only internet-bound bytes, as the shaper reports them;
  // receiving counts everything the interface received.
  async sampleBandwidth() {
    try {
      const names = (await fs.readdir('/sys/class/net')).filter((x) => x !== 'lo');
      const raw = await fs
        .readFile(path.join(this.dir, 'bandwidth-applied'), 'utf8')
        .catch(() => '');
      const [, stamp, sent] = raw.trim().split(/\s+/).map(Number);
      if (names.length !== 1 || !Number.isFinite(sent)) {
        this.bandwidthStats = null;
        return;
      }
      const rx = Number(
        await fs.readFile('/sys/class/net/' + names[0] + '/statistics/rx_bytes', 'utf8'),
      );
      // The shaper writes its count every 2 s; a rate needs a newer count.
      const t = now(),
        down = this.lastRx,
        up = this.lastSent;
      if (!up || stamp > up.stamp)
        this.lastSent = {
          stamp,
          sent,
          kbps:
            up && sent >= up.sent
              ? Math.round(((sent - up.sent) * 8) / ((stamp - up.stamp) * 1000))
              : null,
        };
      this.lastRx = { t, rx };
      this.bandwidthStats =
        down && t > down.t && rx >= down.rx && this.lastSent.kbps != null
          ? {
              interface: names[0],
              uploadKbps: this.lastSent.kbps,
              downloadKbps: Math.round(((rx - down.rx) * 8) / (t - down.t)),
              txBytes: sent,
              rxBytes: rx,
            }
          : this.bandwidthStats;
    } catch {
      this.bandwidthStats = null;
    }
  }
  // Refresh measured bandwidth and router state; stop networking if disabled or if the limiter is not confirmed.
  cancelTransfers(reason) {
    return this.transfers.cancelMatching(() => true, Error(reason));
  }
  async guard() {
    await this.sampleBandwidth();
    // The host's LAN addresses, from the host-network discovery container.
    try {
      const d = JSON.parse(await fs.readFile('/run/rt-discovery/servers.json', 'utf8'));
      this.lanAddresses =
        Date.now() - d.updated < 120000 && Array.isArray(d.addresses)
          ? d.addresses.filter(isIPv4).slice(0, 4)
          : [];
    } catch {
      this.lanAddresses = [];
    }
    const c = this.cfg();
    this.shaped = await this.bandwidth(c);
    if (!c.enabled || !this.shaped) {
      const drained = this.cancelTransfers('Shared storage paused');
      for (const r of this.repos.values()) r.stop();
      await drained;
    }
  }
  // Reconcile repository configuration, refresh live pins, announce presence, connect to peers, pull catalogs and schedule background repair.
  async cycle() {
    const c = this.cfg();
    if (!c.enabled || !this.shaped) {
      for (const r of this.repos.values()) r.stop();
      this.error = c.enabled ? 'Bandwidth controller not ready; networking paused' : null;
      return;
    }
    // Restart the repository only when its storage configuration changed.
    const signature = JSON.stringify(c.store);
    if (this.dirty || this.signature !== signature) {
      await this.cancelTransfers('Storage configuration changed');
      this.dirty = false;
      this.signature = signature;
      const desired = new Map([[c.store.id, c.store]]);
      for (const [id, r] of this.repos)
        if (!desired.has(id) || JSON.stringify(r.config) !== JSON.stringify(desired.get(id))) {
          r.stop();
          this.repos.delete(id);
        }
      for (const [id, s] of desired)
        if (!this.repos.has(id)) {
          const repo = new this.repository(s);
          this.repos.set(id, repo);
        }
      this.lastRefresh = 0;
      this.lastAnnounce = 0;
    }
    // Validate pinned inventory against the actual IPFS repositories rather than advertising missing data.
    if (now() - this.lastRefresh > 15000) {
      this.lastRefresh = now();
      for (const r of this.repos.values()) {
        if (!this.shaped || !this.cfg().enabled || this.closed) return;
        if (!r.info) r.recovering = true;
        try {
          await r.refresh();
          await this.prune(r);
        } finally {
          r.recovering = false;
        }
      }
      // Never advertise a stale copy from a missing or changed repo.
      for (const x of this.localRows())
        if (!(await this.repos.get(x.store_id).has(x.cid)))
          this.store.db
            .prepare('DELETE FROM catalog_copies WHERE cid=? AND store_id=? AND repository=?')
            .run(x.cid, x.store_id, x.repository);
    }
    if (this.closed || !this.cfg().enabled) return;
    for (const r of this.activeRepos()) await this.admit(r);
    if (now() - this.lastAnnounce > 20000) {
      this.lastAnnounce = now();
      await this.snapshot();
    }
    // Dialing unreachable peers must not starve outgoing advertisements.
    if (!this.connectPending && now() - (this.lastConnect || 0) > 20000) {
      this.lastConnect = now();
      this.connectPending = this.connectPeers()
        .catch((e) => {
          this.error = e.message;
        })
        .finally(() => {
          this.connectPending = null;
        });
    }
    // A congested catalog stream can outlive the presence interval.
    // Never hold up advertisements or the repair scheduler waiting for it.
    if (!this.catalogPending && now() - this.lastCatalog > 30000) {
      this.lastCatalog = now();
      this.catalogPending = this.pullCatalogs()
        .catch((error) => {
          this.error = error.message;
        })
        .finally(() => {
          this.catalogPending = null;
        });
    }
    if (!this.adding) {
      const next = this.nextAdd();
      if (next) this.launch('adding', { kind: 'add', item: next });
    }
    if (!this.background && !this.reclaiming && now() - this.lastRepair > 4000) {
      this.lastRepair = now();
      const next = this.chooseCopy(c);
      if (next && !this.reclaiming) this.launch('background', next);
    }
    if (this.activeRepos().length) this.error = null;
  }
  // The repository's identity, free space and the addresses to dial it at.
  presence(r, c) {
    const a = dialAddresses(
      r.info.id,
      this.lanAddresses || [],
      this.store.config().mrrUrl,
      c.publicAddress,
    );
    return { peer: r.info.id, free: Math.floor(r.free), a };
  }
  // This installation's storage peer for its presence (directory.mjs), when sharing.
  storagePresence() {
    const c = this.cfg();
    const r = this.activeRepos()[0];
    return c.enabled && this.shaped && !this.closed && r ? this.presence(r, c) : null;
  }
  // Dial every online peer not yet connected, at its addresses in order.
  async connectPeers() {
    const peers = this.onlinePeers().sort((a, b) => a.peer.localeCompare(b.peer));
    const live = new Set(peers.map((p) => p.peer));
    const r = this.activeRepos()[0];
    if (r) {
      // One unreachable peer must not hold up every other household; bound concurrent RPCs.
      const queue = peers.slice(0, 64);
      const active = () => !this.closed && this.cfg().enabled && this.shaped && r.info;
      r.dialAttempts ??= new Map();
      for (const id of r.dialAttempts.keys()) if (!live.has(id)) r.dialAttempts.delete(id);
      const dial = async () => {
        while (queue.length && active()) {
          const p = queue.shift();
          if (r.info.connections.some((x) => x.Peer === p.peer)) continue;
          if (now() - (r.dialAttempts.get(p.peer) || 0) < 30000) continue;
          const addresses = p.a;
          if (!addresses.length) continue;
          r.dialAttempts.set(p.peer, now());
          for (const address of addresses) {
            if (!active()) return;
            try {
              await r.dial(address);
              break;
            } catch {}
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(3, queue.length) }, dial));
      try {
        if (r.info && this.cfg().enabled && this.shaped && !this.closed) r.info = await r.peers();
      } catch {}
    }
  }
  // Write the catalog for the Go libp2p plugin to serve to connected peers.
  async snapshot() {
    const shared = this.library.sharedLibrary;
    for (const r of this.activeRepos())
      try {
        await shared?.snapshot(r);
      } catch (e) {
        if (shared) shared.lastError = e.message;
      }
  }
  // Pull every online peer's catalog, least recently pulled first.
  async pullCatalogs() {
    const repos = this.activeRepos(),
      shared = this.library.sharedLibrary;
    if (!repos.length || !shared) return;
    const queue = this.onlinePeers().sort((a, b) => (a.catalogAt || 0) - (b.catalogAt || 0));
    const worker = async () => {
      while (queue.length && !this.closed && this.shaped && this.cfg().enabled) {
        const peer = queue.shift();
        const repo = repos.find((r) => r.info?.connections.some((x) => x.Peer === peer.peer));
        if (repo) await shared.pull(repo, peer);
      }
    };
    // A catalog can be 16 MiB. Bound simultaneous reads.
    await Promise.all(Array.from({ length: Math.min(3, queue.length) }, worker));
  }
  // Map each CID to distinct online installations with a known copy. Local pin locations do not multiply the replica count.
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
    const r = this.activeRepos()[0],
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
    for (const x of this.localRows().filter((x) => x.store_id === r.config.id)) {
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
      const candidates = this.localRows()
        .filter((x) => x.store_id === r.config.id)
        .sort(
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
          this.store.db
            .prepare('DELETE FROM catalog_copies WHERE cid=? AND store_id=? AND repository=?')
            .run(item.cid, item.store_id, item.repository);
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
    const r = this.activeRepos()[0];
    if (!r) throw Error('The cache repository is not running');
    const enough = async () => (await r.capacity()) >= size;
    if (!(await enough())) await this.reclaim(r, enough);
    // Blocks an earlier failure unpinned without collecting.
    if (!(await enough())) await r.collectGarbage();
    if (!(await enough())) {
      this.lastFailure = {
        at: now(),
        requested: size,
        message:
          'The cache has no room for ' +
          (size / 1e6).toFixed(1) +
          ' MB: ' +
          (r.free / 1e6).toFixed(1) +
          " MB of the allocation and the drive's free space is left after every idle copy",
      };
      throw Error(this.lastFailure.message);
    }
    this.lastFailure = null;
    return r;
  }
  // The cache location now, from Kubo's repository.
  cacheState() {
    const loc = cacheLocation(this.store.config()),
      r = [...this.repos.values()][0];
    const base = {
      id: loc.id,
      path: storageLabel(loc),
      maxBytes: loc.maxBytes,
      minFreeBytes: loc.minFreeBytes,
    };
    if (!r?.info)
      return {
        ...base,
        online: false,
        error: !this.cfg().enabled
          ? 'Shared storage is off'
          : r?.error || 'Starting the cache repository',
      };
    return {
      ...base,
      online: true,
      used: r.used,
      free: r.physicalFree,
      available: r.free,
      ...this.retention(r),
    };
  }
  storageStatus() {
    return {
      cache: this.cacheState(),
      jobs: this.transfers.status(),
      recentTransfers: this.transfers.history,
      lastFailure: this.lastFailure || null,
    };
  }
  // A cache copy for content too few installations hold. Deterministic
  // ranking avoids every peer downloading the same file.
  chooseCopy(c) {
    const avail = this.availability(),
      local = new Set(this.localRows().map((x) => x.cid));
    for (const [cid, until] of this.recentlyReclaimed)
      if (until <= now()) this.recentlyReclaimed.delete(cid);
    const items = [
      ...new Map((this.library.sharedLibrary?.copies() ?? []).map((x) => [x.cid, x])).values(),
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
      if (rankTargets(x, [...nodes.values()], c.replicas).includes(this.id))
        return { kind: 'keep', item: x };
    }
    return null;
  }
  // The next library file to add to Kubo: one whose current version has no
  // CID. A version that failed waits an hour; a rescan that finds the file
  // changed (one still being written, say) is a new version.
  nextAdd() {
    if (!this.activeRepos().length) return null;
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
    const r = this.activeRepos()[0];
    if (!r) throw Error('The cache repository is not running');
    const before = await fs.stat(item.path);
    if (before.size !== item.size || Math.trunc(before.mtimeMs) !== item.mtime)
      throw Error('Source changed');
    const cid = await r.addFile(item.path, signal);
    const after = await fs.stat(item.path);
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs)
      throw Error('Source changed while it was added');
    linkSource(this.store.db, item, cid);
    item.cid = cid;
    this.lastAnnounce = 0;
    return cid;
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
      this.copy({ cid: item.cid, name: item.name, size: item.size }, r);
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
  // Pinned cache copies here as loopback URLs usable by mpv.
  playable() {
    if (this.closed || !this.cfg().enabled || !this.shaped) return [];
    const unique = new Map();
    for (const x of this.localRows()) {
      const r = this.repos.get(x.store_id);
      if (!r || this.removing.has(r.url(x.cid))) continue;
      unique.set(x.cid, {
        relative: x.name,
        path: r.url(x.cid),
        size: x.size,
        root_id: r.config.id,
        cid: x.cid,
      });
    }
    return [...unique.values()];
  }
  // Cache copies reachable now, here or on an online peer, once per CID and name.
  availableItems() {
    if (this.closed || !this.cfg().enabled || !this.shaped) return [];
    const all = [...this.copies(), ...(this.library.sharedLibrary?.copies() ?? [])].map(
      ({ cid, size, name }) => ({ cid, size, name }),
    );
    return [...new Map(all.map((x) => [x.cid + '\n' + x.name, x])).values()];
  }
  // The CID of a library file, also when sharing is off.
  identify(file, signal) {
    const loc = cacheLocation(this.store.config());
    if (this.identifier?.dir !== repoPath(loc)) this.identifier = new this.repository(loc);
    return ([...this.repos.values()][0] ?? this.identifier).identify(file, signal);
  }
  // Play a CID from Kubo: a copy here, or a peer's file, whose blocks the
  // plugin fetches in order as playback reads them (PLAN.md 1.4 Sharing
  // item 1a). The first bytes must arrive before it counts as playable. The
  // playing count keeps the copy from being reclaimed while it plays. A peer's file
  // is copied to the cache, when there is room, once playback lets go: a copy
  // fetches every block at once and would starve playback on a slow uplink,
  // and afterwards it fetches only the blocks playback did not.
  async play(cid, { signal, progress = () => {} } = {}) {
    if (!CID.test(cid)) throw Error('Invalid media CID');
    signal?.throwIfAborted();
    if (this.closed || !this.cfg().enabled || !this.shaped)
      throw Error('Shared storage is unavailable');
    const r = this.activeRepos()[0];
    if (!r) throw Error('The cache repository is not running');
    const url = r.url(cid),
      here = this.playable().some((x) => x.cid === cid);
    let keep = null;
    if (!here) {
      const item = [
        ...this.availableItems(),
        ...(this.library.sharedLibrary?.originals() ?? []),
      ].find((x) => x.cid === cid);
      if (!item) throw Error('No online copy of this file');
      progress({ stage: 'Fetching from ' + (item.installation || 'the network') });
      const response = await fetch(url, {
        headers: { Range: 'bytes=0-0' },
        signal: AbortSignal.any([AbortSignal.timeout(30000), ...(signal ? [signal] : [])]),
      }).catch((e) => {
        signal?.throwIfAborted();
        throw Error('No connected installation sent this file: ' + e.message);
      });
      await response.body?.cancel();
      if (response.status !== 206 && response.status !== 200)
        throw Error('The file could not be fetched (HTTP ' + response.status + ')');
      keep = () =>
        this.transfers
          .submit('ipfs:' + cid, (ctx) => this.runJob({ kind: 'keep', item }, ctx), {
            media: { name: item.name, size: item.size, kind: 'keep' },
          })
          .catch(() => {});
    }
    progress({ stage: 'Playing from the cache' });
    if (this.removing.has(url)) throw Error('This cache copy is being removed. Try again.');
    this.playing.set(url, (this.playing.get(url) || 0) + 1);
    this.played.set(url, now());
    let released = false;
    return {
      path: url,
      cid,
      release: () => {
        if (released) return;
        released = true;
        const left = this.playing.get(url) - 1;
        if (left) this.playing.set(url, left);
        else this.playing.delete(url);
        if (keep && !this.closed) keep();
      },
    };
  }
  // Peers with an open connection now, not the last dial attempt.
  connectedPeers() {
    return new Set(
      this.activeRepos().flatMap((r) => (r.info.connections || []).map((x) => x.Peer)),
    );
  }
  // An online installation this one has had time to connect to and has not
  // (PLAN.md 1.4 Sharing item 4): a problem on Home and the status page.
  unreachable(p, connected) {
    return (
      now() - p.seen < PRESENCE_TTL &&
      !connected.has(p.peer) &&
      now() - p.since > UNREACHABLE_AFTER &&
      this.cfg().enabled &&
      this.shaped &&
      this.activeRepos().length > 0
    );
  }
  status() {
    const c = this.cfg(),
      connected = this.connectedPeers();
    const online = this.onlinePeers();
    const connectivity = {
      connected: new Set(online.filter((p) => connected.has(p.peer)).map((p) => p.node)).size,
      unreachable: new Set(online.filter((p) => this.unreachable(p, connected)).map((p) => p.node))
        .size,
      discovered: new Set(online.map((p) => p.node)).size,
      address: c.publicAddress || null,
      lanAddress: this.lanAddresses?.[0] || null,
    };
    return {
      enabled: c.enabled,
      shaped: this.shaped,
      connectivity,
      uploadKbps: c.uploadKbps,
      bandwidth: this.bandwidthStats || null,
      error: this.error,
      catalogCount: this.store.db.prepare('SELECT count(*) n FROM catalog_content').get().n,
      localCount: new Set(this.localRows().map((x) => x.cid)).size,
      peerCount: new Set(this.onlinePeers().map((x) => x.node)).size,
      repository: (() => {
        const r = [...this.repos.values()][0];
        if (!r) return null;
        const { free, used, maxBytes, ...connection } = r.status();
        return connection;
      })(),
      peers: [...this.peers.values()].map((p) => ({
        peer: p.peer,
        name: p.name,
        free: p.free,
        online: now() - p.seen < PRESENCE_TTL,
        connected: connected.has(p.peer),
        error: this.unreachable(p, connected)
          ? 'Cannot connect to ' +
            p.name +
            '. Put both installations on one LAN, or forward a port to one of them and enter it as its public address.'
          : p.error || null,
      })),
    };
  }
  // Stop every owned Kubo process.
  close() {
    this.closed = true;
    for (const r of this.repos.values()) r.stop();
    return Promise.allSettled([
      this.pending,
      this.guardPending,
      this.connectPending,
      this.catalogPending,
      this.transfers.close(),
    ]);
  }
}
