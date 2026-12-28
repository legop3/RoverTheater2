// The cache network (PLAN.md 1.4 Sharing): this installation's Kubo repository,
// the peers in MRR presence, library files added to Kubo and cache copies.

import fs from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { isIPv4 } from 'node:net';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { PRESENCE_TTL } from '../mrr/envelope.mjs';
import { Repository, CID, atomic, repoPath } from './repository/index.mjs';
import { rememberContent, linkSource, sourceVersion } from '../library/catalog.mjs';
import { Transfers } from './transfers.mjs';
import { storageLabel } from '../storage/remote.mjs';
import { cacheLocation } from '../app/config.mjs';
import { hostState, processes } from '../diagnostics/index.mjs';
const now = () => Date.now();
const run = promisify(execFile);
const score = (cid, id) =>
  createHash('sha256')
    .update(cid + ':' + id)
    .digest('hex');
// Why a background copy stopped: a peer's file is playing.
const PAUSED = Error('Paused while a shared file plays');
// An online peer still not connected after this long is a problem.
const UNREACHABLE_AFTER = 90000;
// How many installations hold each shared file: every one with room, in
// practice. A copy takes turns with playback and gives way to it.
const COPIES = 10;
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
  // QUIC first: its streams take turns, where TCP's one stream sends a
  // request behind every block queued on a busy upload.
  return [...new Set(hosts)]
    .filter((x) => /^[a-zA-Z0-9.-]+:\d+$/.test(x))
    .slice(0, 8)
    .flatMap((x) => {
      const [host, port] = x.split(':'),
        at = (isIPv4(host) ? '/ip4/' : '/dns4/') + host;
      return [at + '/udp/' + port + '/quic-v1/p2p/' + peer, at + '/tcp/' + port + '/p2p/' + peer];
    });
}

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
      streaming: 0,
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
  // The upload limit as installed: the bandwidth helper's class for
  // internet-bound traffic (shaper.sh), read with tc, which needs no privilege.
  async limiter() {
    const names = (await fs.readdir('/sys/class/net')).filter((x) => x !== 'lo');
    if (names.length !== 1) return null;
    const dev = names[0];
    const { stdout } = await run('tc', [
      '-j',
      '-s',
      'class',
      'show',
      'dev',
      dev,
      'classid',
      '1:20',
    ]);
    const [x] = JSON.parse(stdout || '[]');
    const rx = Number(await fs.readFile('/sys/class/net/' + dev + '/statistics/rx_bytes', 'utf8'));
    return x && { kbps: Math.round((x.rate * 8) / 1000), sent: x.stats.bytes, rx, at: now() };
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
  // Sharing stops when it is off or the upload limit is not installed.
  // Sending counts internet-bound bytes; receiving, everything received.
  async guard() {
    const c = this.cfg();
    await atomic(path.join(this.dir, 'bandwidth-request'), String(c.uploadKbps));
    const s = await this.limiter().catch(() => null),
      last = this.lastSample;
    this.shaped = s?.kbps === c.uploadKbps;
    const rate = (a, b) => Math.max(0, Math.round(((a - b) * 8) / (s.at - last.at)));
    this.bandwidthStats =
      s && last && s.at > last.at
        ? { uploadKbps: rate(s.sent, last.sent), downloadKbps: rate(s.rx, last.rx) }
        : null;
    this.lastSample = s;
    // The host's LAN addresses, from the host-network discovery container.
    try {
      const d = JSON.parse(await fs.readFile('/run/rt-discovery/servers.json', 'utf8'));
      this.lanAddresses =
        Date.now() - d.updated < 120000 && Array.isArray(d.addresses) ? d.addresses : [];
    } catch {
      this.lanAddresses = [];
    }
    if (!c.enabled || !this.shaped) {
      const drained = this.cancelTransfers('Shared storage paused');
      this.repo?.stop();
      await drained;
    }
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
    if (!this.background && !this.reclaiming && !this.streaming && now() - this.lastRepair > 4000) {
      this.lastRepair = now();
      const next = this.chooseCopy();
      if (next && !this.reclaiming) this.launch('background', next);
    }
    if (this.ready()) this.error = null;
  }
  // The repository's identity, free space and the addresses to dial it at.
  presence(r, c) {
    const a = dialAddresses(
      r.info.id,
      this.lanAddresses || [],
      this.store.config().mrrUrl,
      c.publicAddress,
    );
    const catalog = this.library.sharedLibrary?.catalog ?? null;
    return {
      peer: r.info.id,
      free: Math.floor(r.free),
      a,
      r: r.info.relays || [],
      catalog,
      d: this.report ?? null,
    };
  }
  // This installation's storage peer for its presence (directory.mjs), when sharing.
  storagePresence() {
    const c = this.cfg();
    const r = this.ready();
    return c.enabled && this.shaped && !this.closed && r ? this.presence(r, c) : null;
  }
  // Dial every online peer not yet connected, each at its addresses in order.
  async connectPeers() {
    const r = this.ready();
    if (!r) return;
    const connected = new Set(r.info.connections.map((x) => x.Peer));
    await Promise.all(
      this.onlinePeers()
        .filter((p) => !connected.has(p.peer))
        .map(async (p) => {
          // Its own addresses, then through an installation it holds a relay
          // slot on that this one is connected to.
          const relayed = (p.r || [])
            .filter((x) => connected.has(x))
            .map((x) => '/p2p/' + x + '/p2p-circuit/p2p/' + p.peer);
          for (const address of [...(p.a || []), ...relayed]) {
            try {
              await r.dial(address);
              break;
            } catch {}
          }
        }),
    );
    try {
      if (r.info) r.info = await r.peers();
    } catch {}
  }
  // Add this installation's diagnostics to IPFS, unpinned like the catalog,
  // for its presence; installations fetch it only when someone reads it.
  async publishDiagnostics(r) {
    if (!r) return;
    this.report = await r.call(['add', '--pin=false', '--cid-version=1', '-Q'], {
      input: JSON.stringify(await this.diagnostics()),
      timeout: 60000,
    });
  }
  // The latest diagnostics of every online installation that published one,
  // or why it could not be read. One whose document is the one seen (name →
  // CID, updated here) is only named, as unchanged.
  async peerDiagnostics(seen) {
    const r = this.ready(),
      latest = new Map();
    for (const p of this.onlinePeers()) if (CID.test(p.d || '')) latest.set(p.node, p);
    return Promise.all(
      [...latest.values()].map((p) =>
        seen?.get(p.name) === p.d
          ? { name: p.name, unchanged: true }
          : r
            ? r.rpc('cat', { arg: p.d }).then(
                (d) => (seen?.set(p.name, p.d), d),
                (e) => ({ name: p.name, error: e.message }),
              )
            : { name: p.name, error: 'The cache repository is not running' },
      ),
    );
  }
  // Kubo's view: each connection with its transport and round trip, the
  // bytes exchanged with each peer and Bitswap's totals.
  async kuboState() {
    const r = this.ready();
    if (!r) return null;
    const [{ Peers }, bitswap] = await Promise.all([
      r.rpc('swarm/peers', { latency: 'true' }),
      r.rpc('bitswap/stat'),
    ]);
    const peers = await Promise.all(
      (Peers || []).map(async (p) => {
        const l = await r.rpc('bitswap/ledger', { arg: p.Peer }).catch(() => ({}));
        return {
          peer: p.Peer,
          address: p.Addr,
          latency: p.Latency,
          sent: l.Sent,
          received: l.Recv,
        };
      }),
    );
    return {
      id: r.info.id,
      peers,
      bitswap: {
        sent: bitswap.DataSent,
        received: bitswap.DataReceived,
        blocksSent: bitswap.BlocksSent,
        blocksReceived: bitswap.BlocksReceived,
        wantlist: bitswap.Wantlist?.length ?? 0,
      },
    };
  }
  // The plugin's recent reads of media, or null when Kubo is not running.
  reads() {
    return (
      this.ready()
        ?.reads()
        .catch(() => null) ?? null
    );
  }
  // What this installation was doing when a theater stalled: the reads
  // waiting for blocks, Kubo's open requests, the rate from and to each
  // installation, its own upload, transfers running and the machine's load.
  async stallSnapshot() {
    const r = this.ready(),
      names = new Map(this.onlinePeers().map((p) => [p.node, p.name]));
    const [reads, bitswap] = await Promise.all([
      this.reads(),
      r?.rpc('bitswap/stat').catch(() => null),
    ]);
    const host = hostState();
    return {
      waiting: (reads || [])
        .filter((x) => x.waitingMs > 0)
        .map(({ cid, offset, waitingMs, served }) => ({ cid, offset, waitingMs, served })),
      wantlist: bitswap?.Wantlist?.length ?? null,
      links: (this.links || []).map((l) => ({
        name: names.get(l.node) ?? l.node,
        in: l.in,
        out: l.out,
      })),
      uploadKbps: this.bandwidthStats?.uploadKbps ?? null,
      transfers: this.transfers.status().map(({ name, kind, bytes }) => ({ name, kind, bytes })),
      load: host.load,
      memoryAvailable: host.memory.available,
      pressure: host.pressure,
      processes: processes(),
    };
  }
  // Add this installation's catalog to IPFS, for its presence.
  async snapshot() {
    const shared = this.library.sharedLibrary,
      r = this.ready();
    if (r && shared)
      await shared.snapshot(r).catch((e) => {
        shared.lastError = e.message;
      });
  }
  // Fetch the catalogs of connected peers that changed.
  async pullCatalogs() {
    const r = this.ready(),
      shared = this.library.sharedLibrary;
    if (!r || !shared) return;
    const connected = new Set(r.info.connections.map((x) => x.Peer));
    await Promise.all(
      this.onlinePeers()
        .filter((p) => connected.has(p.peer))
        .map((p) => shared.pull(r, p)),
    );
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
  // The cache location now, from Kubo's repository.
  cacheState() {
    const loc = cacheLocation(this.store.config()),
      r = this.repo;
    const base = {
      id: loc.id,
      path: storageLabel(loc),
      maxBytes: loc.maxBytes,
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
    };
  }
  // A cache copy of a peer's file, original or copy, that too few
  // installations hold.
  chooseCopy() {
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
    item.cid = cid;
    this.lastAnnounce = 0;
    return cid;
  }
  // Once per repository start: a library file Kubo reads from a path that is
  // gone loses its CID and is added again (ipfs.mjs addFile).
  async recheck(r) {
    for (const x of this.library.sharedLibrary?.eligible() ?? []) {
      if (this.closed || r !== this.repo) return;
      if (x.cid && (await r.stale(x.cid).catch(() => false))) {
        this.store.db.prepare('UPDATE catalog_sources SET cid=NULL WHERE path=?').run(x.path);
        x.cid = null;
      }
    }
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
  // Pinned cache copies here as loopback URLs usable by mpv.
  playable() {
    if (this.closed || !this.cfg().enabled || !this.shaped) return [];
    const r = this.ready();
    return this.localRows()
      .filter((x) => !this.removing.has(r.url(x.cid)))
      .map((x) => ({
        relative: x.name,
        path: r.url(x.cid),
        size: x.size,
        root_id: r.config.id,
        cid: x.cid,
      }));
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
    return (this.repo ?? this.identifier).identify(file, signal);
  }
  // Play a CID from Kubo: a copy here, or a peer's file, whose blocks the
  // plugin fetches in order as playback reads them. A playing copy is never
  // reclaimed. A background copy asks a peer for many blocks at once, and a
  // peer answers each installation's requests in order: while a peer's file
  // plays, background copies stop (they resume where they were) and a played
  // file is copied here once playback ends.
  async play(cid, { signal, progress = () => {} } = {}) {
    if (!CID.test(cid)) throw Error('Invalid media CID');
    signal?.throwIfAborted();
    if (this.closed || !this.cfg().enabled || !this.shaped)
      throw Error('Shared storage is unavailable');
    const r = this.ready();
    if (!r) throw Error('The cache repository is not running');
    const url = r.url(cid),
      here = this.playable().some((x) => x.cid === cid);
    let keep = null,
      from = null;
    if (!here) {
      // Every installation holding the file can send blocks of it.
      const holders = (this.library.sharedLibrary?.files() ?? []).filter((x) => x.cid === cid);
      const item = holders[0] ?? this.availableItems().find((x) => x.cid === cid);
      if (!item) throw Error('No online copy of this file');
      from = [...new Set(holders.map((x) => x.installation))].join(', ');
      progress({ stage: 'Fetching from ' + (from || 'the network') });
      this.streaming++;
      try {
        await this.transfers.cancelMatching((key) => key.startsWith('ipfs:'), PAUSED);
        // A slow uplink sends the first block in seconds; nothing at all for
        // a minute means no connected installation can send it.
        const response = await fetch(url, {
          headers: { Range: 'bytes=0-0' },
          signal: AbortSignal.any([AbortSignal.timeout(60000), ...(signal ? [signal] : [])]),
        }).catch((e) => {
          signal?.throwIfAborted();
          throw Error('No connected installation sent this file: ' + e.message);
        });
        await response.body?.cancel();
        if (response.status !== 206 && response.status !== 200)
          throw Error('The file could not be fetched (HTTP ' + response.status + ')');
      } catch (e) {
        this.streaming--;
        throw e;
      }
      keep = () => {
        this.streaming--;
        if (!this.closed && !this.streaming) this.launch('background', { kind: 'keep', item });
      };
    }
    progress({ stage: 'Playing from the cache' });
    if (this.removing.has(url)) throw Error('This cache copy is being removed. Try again.');
    this.playing.set(url, (this.playing.get(url) || 0) + 1);
    this.played.set(url, now());
    let released = false;
    return {
      path: url,
      cid,
      from: keep ? 'Streaming from ' + (from || 'another installation') : 'Cache copy here',
      release: () => {
        if (released) return;
        released = true;
        const left = this.playing.get(url) - 1;
        if (left) this.playing.set(url, left);
        else this.playing.delete(url);
        if (keep) keep();
      },
    };
  }
  // Bytes per second to and from each connected installation since the last
  // reading, from the bytes Bitswap's ledger counts per peer, for the status
  // page's network drawing.
  async measureLinks() {
    const connected = this.connectedPeers(),
      at = now(),
      totals = new Map(),
      links = [];
    const last = this.linkTotals,
      seconds = last ? (at - last.at) / 1000 : 0;
    for (const p of this.onlinePeers()) {
      if (!connected.has(p.peer) || totals.has(p.node)) continue;
      const ledger = await this.repo.rpc?.('bitswap/ledger', { arg: p.peer }).catch(() => null);
      if (!ledger) continue;
      const count = { in: ledger.Recv, out: ledger.Sent };
      totals.set(p.node, count);
      const before = last?.totals.get(p.node);
      const rate = (k) => Math.max(0, Math.round((count[k] - before[k]) / seconds));
      if (before && seconds > 0) links.push({ node: p.node, in: rate('in'), out: rate('out') });
    }
    this.linkTotals = { at, totals };
    this.links = links;
  }
  // Peers with an open connection now, not the last dial attempt.
  connectedPeers() {
    return new Set((this.ready()?.info.connections || []).map((x) => x.Peer));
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
      !!this.ready()
    );
  }
  status() {
    const c = this.cfg(),
      connected = this.connectedPeers();
    const online = this.onlinePeers();
    const connectivity = {
      connected: new Set(online.filter((p) => connected.has(p.peer)).map((p) => p.node)).size,
      unreachable: [
        ...new Set(online.filter((p) => this.unreachable(p, connected)).map((p) => p.node)),
      ],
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
        if (!this.repo) return null;
        const { free, used, maxBytes, ...connection } = this.repo.status();
        return connection;
      })(),
      links: this.links || [],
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
