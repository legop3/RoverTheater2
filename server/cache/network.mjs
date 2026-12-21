// Coordinates the storage network, not the playback queue. Each enabled store owns a Kubo repository; installations have one persistent identity even when they run several repositories. Catalogs describe pinned copies; the original-source catalog is separate.

import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { lookup } from 'node:dns/promises';
import { isIPv4 } from 'node:net';
import { Discovery, PROTOCOL, validPeer, publicIPv4 } from '../mrr/discovery.mjs';
import { Rooms } from '../mrr/connection.mjs';
import { Repository, CID, atomic } from './ipfs.mjs';
import { NativeRepository } from './repositories.mjs';
import { remoteIdentity } from '../storage/remote.mjs';
import { rememberContent, linkSource, CATALOG_VERSION } from '../library/catalog.mjs';
import { priorityRank, TransferIntent } from './scheduler.mjs';
const now = () => Date.now();
const TTL = 240000;
const score = (cid, id) =>
  createHash('sha256')
    .update(cid + ':' + id)
    .digest('hex');
const gb = 1e9;
// A provisional source can only be deduplicated after deriving its CID.
// This internal result tells the admitted writer to discard its new staging
// and return an already verified copy in another writable location.
class ExistingCopy extends Error {
  constructor(cid,release){super('Content already stored');this.cid=cid;this.release=release;}
}
// Validate metadata received from another peer before accepting it into the local catalog.
function validItem(x) {
  return (
    x &&
    typeof x.cid === 'string' &&
    CID.test(x.cid) &&
    typeof x.name === 'string' &&
    x.name.length > 0 &&
    x.name.length <= 1000 &&
    Number.isSafeInteger(x.size) &&
    x.size > 0 &&
    x.size <= 1e13 &&
    typeof x.hash === 'string' &&
    /^[a-f0-9]{64}$/.test(x.hash)
  );
}
function publicAddress(a) {
  return typeof a === 'string' && a.startsWith('/ip4/') && publicIPv4(a.split('/')[2]);
}
// Local DNS-SD observations are not public presence messages. Consume only
// fresh, bounded IPv4 LAN endpoints on actual swarm ports, and only use them
// when a corresponding live MRR peer is known.
export function localPeerAddresses(snapshot, clock = Date.now()) {
  const result = new Map();
  if (!Number.isFinite(snapshot?.updated) || snapshot.updated > clock + 10000 ||
      clock - snapshot.updated > 45000 || !Array.isArray(snapshot.peers) ||
      snapshot.peers.length > 256 || snapshot.error) return result;
  for (const x of snapshot.peers) {
    if (!validPeer(x?.peer) || typeof x.address !== 'string' || !isIPv4(x.address) ||
        !Number.isInteger(x.port) || x.port < 4001 || x.port > 4008) continue;
    const [a, b] = x.address.split('.').map(Number);
    if (!(a === 10 || (a === 172 && b >= 16 && b <= 31) ||
          (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) ||
          (a === 169 && b === 254))) continue;
    const addrs = result.get(x.peer) || [];
    const address = '/ip4/' + x.address + '/tcp/' + x.port + '/p2p/' + x.peer;
    if (addrs.length < 4 && !addrs.includes(address)) addrs.push(address);
    result.set(x.peer, addrs);
  }
  return result;
}

// A public circuit route may name the WAN address of a relay on our own
// LAN. Its identity is unchanged when reached through a local endpoint.
// Keep both options, never rewrite or publish the peer's public presence.
export function peerDialAddresses(peer, lan = new Map()) {
  const direct = peer.a.filter(a => !a.includes('/p2p-circuit/'));
  const relayed = peer.a.filter(a => a.includes('/p2p-circuit/'));
  const localCircuits = relayed.flatMap(address => {
    const [prefix, destination] = address.split('/p2p-circuit/p2p/');
    const relay = prefix.split('/').at(-1);
    if (destination !== peer.peer || !validPeer(relay)) return [];
    return (lan.get(relay) || []).map(a => a + '/p2p-circuit/p2p/' + destination);
  });
  return [...new Set([...(lan.get(peer.peer) || []), ...direct, ...localCircuits, ...relayed])];
}

// Translate a recent router mapping into the exact TCP and QUIC multiaddresses we can advertise.
export function mappingAddresses(mapping, port, peer, clock = Date.now()) {
  if (
    !mapping ||
    !publicIPv4(mapping.address) ||
    !Number.isFinite(mapping.expires) ||
    !Number.isFinite(mapping.updated) ||
    mapping.expires <= clock ||
    mapping.updated > clock + 10000 ||
    clock - mapping.updated > 120000
  )
    return [];
  const a = [],
    prefix = '/ip4/' + mapping.address;
  if ((mapping.tcpPorts || mapping.ports || []).includes(port))
    a.push(prefix + '/tcp/' + port + '/p2p/' + peer);
  if ((mapping.udpPorts || []).includes(port))
    a.push(prefix + '/udp/' + port + '/quic-v1/p2p/' + peer);
  return a;
}
// Only a fresh independent remote probe of our currently advertised public address counts as verified inbound connectivity.
export function reachability(repos, addresses, clock = Date.now()) {
  const verified = [],
    active = [];
  for (const r of repos) {
    active.push(r.port);
    for (const protocol of ['TCP', 'UDP']) {
      const observation = r.info?.reachability?.[protocol];
      if (
        observation &&
        publicIPv4(observation.Source) &&
        observation.Source !== observation.Target &&
        addresses.includes(observation.Target) &&
        Number.isFinite(observation.At) &&
        observation.At <= clock + 10000 &&
        clock - observation.At < 300000
      )
        verified.push({ port: r.port, protocol });
    }
  }
  return {
    activePorts: active.sort((a, b) => a - b),
    verified,
    reachability: !active.length
      ? 'starting'
      : verified.length === active.length * 2
        ? 'verified'
        : verified.length
          ? 'partial'
          : 'unverified',
  };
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
  constructor(store, library, dir, { pressure, rooms = new Rooms(), repository = Repository, discovery = Discovery } = {}) {
    Object.assign(this, {
      store,
      library,
      dir,
      pressure, repository,
      peers: new Map(),
      repos: new Map(),
      lastTick: 0,
      lastAnnounce: 0,
      lastCatalog: 0,
      lastRefresh: 0,
      lastRepair: 0,
      pending: null,
      transfer: null,
       error: null,
      shaped: false,
      closed: false,
      dirty: true,
      reclaiming: false,
      recentlyReclaimed: new Map(),
    });
    const db = store.db;
    let id = db.prepare("SELECT value FROM settings WHERE key='network-id'").get()?.value;
    if (!id) {
      id = randomUUID();
      db.prepare("INSERT INTO settings VALUES('network-id',?)").run(id);
    }
    this.id = id;
    this.discovery = new discovery((p, url) => this.receive(p, url), { rooms });
  }
  changed() {
    this.dirty = true;
    this.lastTick = 0;
  }
  // Update live presence without trusting our own announcements or allowing unbounded peer growth.
  receive(p, url) {
    if (this.closed || p.node === this.id) return;
    if (this.peers.size >= 256 && !this.peers.has(p.peer)) return;
    const old = this.peers.get(p.peer);
    this.peers.set(p.peer, { ...old, ...p, url, seen: now() });
  }
  cfg() {
    const c = this.store.config();
    return { ...c.network, stores: c.storage };
  }
  onlinePeers() {
    return [...this.peers.values()].filter((p) => now() - p.seen < TTL);
  }
  activeRepos() {
    return [...this.repos.values()].filter((r) => r.info&&!r.recovering);
  }
  // Join the durable copy inventory with currently running repositories. A row alone does not prove a repository is online.
  localRows() {
    return this.store.db
      .prepare('SELECT i.*,c.store_id,c.repository FROM catalog_content i JOIN catalog_copies c ON c.cid=i.cid WHERE i.verified=1')
      .all()
      .filter((x) => {
        const r=this.repos.get(x.store_id);
        return r?.info&&!r.recovering&&x.repository===this.repositoryIdentity(r);
      });
  }
  // Retain the first known metadata for a CID; remote claims cannot overwrite an existing content record.
  remember(x) {
    return rememberContent(this.store.db,x);
  }
  // Record a verified pin in the repository that actually owns it.
  copy(x, r, source=null, remoteSource=null) {
    const db=this.store.db, repository=this.repositoryIdentity(r);
    db.exec('BEGIN IMMEDIATE');
    try {
      if(!rememberContent(db,x,{verified:true})) throw Error('Conflicting verified content identity');
      db.prepare('INSERT INTO catalog_copies VALUES(?,?,?,?) ON CONFLICT(cid,store_id,repository) DO UPDATE SET verified_at=excluded.verified_at').run(x.cid,r.config.id,repository,now());
      if(source) linkSource(db,source,x.cid);
      if(remoteSource)db.prepare('INSERT INTO catalog_acquired_sources VALUES(?,?,?) ON CONFLICT(node,source_id) DO UPDATE SET cid=excluded.cid').run(remoteSource.node,remoteSource.id,x.cid);
      db.prepare('DELETE FROM catalog_pending_pins WHERE store_id=? AND cid=? AND repository=?').run(r.config.id,x.cid,this.repositoryIdentity(r));
      db.exec('COMMIT');
    } catch(e) {db.exec('ROLLBACK');throw e;}
  }
  repositoryIdentity(r){
    if(!r.info?.id||!r.dir)throw Error('Cannot establish cache repository identity');
    return createHash('sha256').update(JSON.stringify([r.info.id,r.dir,r.config.remote?remoteIdentity(r.config.remote):null])).digest('hex');
  }
  publication(r,fn){
    const db=this.store.db,identity=this.repositoryIdentity(r);
    fn.begin=cid=>db.prepare('INSERT OR REPLACE INTO catalog_pending_pins VALUES(?,?,?)').run(r.config.id,cid,identity);
    fn.rollback=cid=>db.prepare('DELETE FROM catalog_pending_pins WHERE store_id=? AND cid=? AND repository=?').run(r.config.id,cid,identity);
    return fn;
  }
  // Only interrupted pins/objects journaled by this installation may be
  // removed after restart. Unrecognized existing pins are not disposable.
  async recoverPublications(r){
    return this.pressure.serializeAdmission(async()=>{
      if(!r.info||this.pressure.mutatingRepos.has(r.config.id))return;
      const db=this.store.db;
      const pending=db.prepare('SELECT cid FROM catalog_pending_pins WHERE store_id=? AND repository=?').all(r.config.id,this.repositoryIdentity(r));
      if(!pending.length)return;
      r.recovering=true;
      try{
        for(const {cid} of pending){
          const committed=db.prepare('SELECT 1 FROM catalog_copies WHERE cid=? AND store_id=? AND repository=?').get(cid,r.config.id,this.repositoryIdentity(r));
          if(!committed){
            if(r.discardPending)await r.discardPending(cid);
            else if(await r.has(cid,true))await r.unpin(cid);
          }
          db.prepare('DELETE FROM catalog_pending_pins WHERE store_id=? AND cid=? AND repository=?').run(r.config.id,cid,this.repositoryIdentity(r));
        }
        if(!r.native)await r.cleanupUnpinned();
      }finally{r.recovering=false;}
    });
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
      const raw = await fs.readFile(path.join(this.dir, 'bandwidth-applied'), 'utf8').catch(() => '');
      const [, stamp, sent] = raw.trim().split(/\s+/).map(Number);
      if (names.length !== 1 || !Number.isFinite(sent)) {
        this.bandwidthStats = null;
        return;
      }
      const rx = Number(await fs.readFile('/sys/class/net/' + names[0] + '/statistics/rx_bytes', 'utf8'));
      // The shaper writes its count every 2 s; a rate needs a newer count.
      const t = now(), down = this.lastRx, up = this.lastSent;
      if (!up || stamp > up.stamp)
        this.lastSent = { stamp, sent, kbps: up && sent >= up.sent ? Math.round(((sent - up.sent) * 8) / ((stamp - up.stamp) * 1000)) : null };
      this.lastRx = { t, rx };
      this.bandwidthStats = down && t > down.t && rx >= down.rx && this.lastSent.kbps != null ? {
        interface: names[0],
        uploadKbps: this.lastSent.kbps,
        downloadKbps: Math.round(((rx - down.rx) * 8) / (t - down.t)),
        txBytes: sent,
        rxBytes: rx,
      } : this.bandwidthStats;
    } catch {
      this.bandwidthStats = null;
    }
  }
  // Refresh measured bandwidth and router state; stop networking if disabled or if the limiter is not confirmed.
  cancelTransfers(reason){
    return this.pressure.scheduler.cancelMatching(key=>key.startsWith('ipfs:')||key.startsWith('import:')||key.startsWith('source:'),Error(reason));
  }
  async guard() {
    await this.sampleBandwidth();
    try {
      this.mapping = JSON.parse(await fs.readFile('/run/rt-discovery/connectivity.json', 'utf8'));
    } catch {
      this.mapping = null;
    }
    try {
      this.lanSnapshot = JSON.parse(await fs.readFile('/run/rt-discovery/theater-peers.json', 'utf8'));
    } catch {
      this.lanSnapshot = null;
    }
    const c = this.cfg();
    this.shaped = await this.bandwidth(c);
    if (!c.enabled || !this.shaped) {
      const drained=this.cancelTransfers('Shared storage paused');
      for (const r of this.repos.values()) r.stop();
      await drained;
    }
    if (
      c.enabled &&
      (c.publicHost !== this.resolvedHost || now() - (this.resolvedAt || 0) > 60000)
    ) {
      this.resolvedHost = c.publicHost;
      this.resolvedAt = now();
      this.manualIPs = [];
      if (c.publicHost) {
        if (publicIPv4(c.publicHost)) this.manualIPs = [c.publicHost];
        else
          this.manualIPs = (await lookup(c.publicHost, { family: 4, all: true }).catch(() => []))
            .map((x) => x.address)
            .filter(publicIPv4)
            .slice(0, 4);
      }
    }
  }
  // Reconcile repository configuration, refresh live pins, announce presence, connect to peers, pull catalogs and schedule background repair.
  async cycle() {
    const c = this.cfg();
    if (!c.enabled || !this.shaped) {
      for (const r of this.repos.values()) r.stop();
      this.discovery.close();
      this.error = c.enabled ? 'Bandwidth controller not ready; networking paused' : null;
      return;
    }
    // Restart only repositories whose storage or relay configuration changed.
    const signature = JSON.stringify({ stores: c.stores, relay: c.relay });
    if (this.dirty || this.signature !== signature) {
      await this.cancelTransfers('Storage configuration changed');
      this.dirty = false;
      this.signature = signature;
      const desired = new Map(c.stores.filter((s) => s.enabled).map((s) => [s.id, s]));
      for (const [id, r] of this.repos)
        if (
          !desired.has(id) ||
          JSON.stringify(r.config) !== JSON.stringify(desired.get(id)) ||
          r.network.relay !== c.relay
        ) {
          r.stop();
          this.repos.delete(id);
        }
      for (const [id, s] of desired)
        if (!this.repos.has(id)) {
          const repo = s.remote?new NativeRepository(s,c,this.pressure):new this.repository(s, c);
          repo.storage = this.pressure;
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
        if(!r.info)r.recovering=true;
        try{
          await r.refresh();
          await this.recoverPublications(r);
        }finally{r.recovering=false;}
      }
      // Never advertise a stale copy from a missing or changed repo.
      for (const x of this.localRows())
        if (!(await this.repos.get(x.store_id).has(x.cid)))
          this.store.db
            .prepare('DELETE FROM catalog_copies WHERE cid=? AND store_id=? AND repository=?')
            .run(x.cid, x.store_id, x.repository);
    }
    if (this.closed || !this.cfg().enabled) return;
    await this.discovery.refresh(
      this.store
        .config()
        .theaters.map((t) => t.mrrUrl)
        .filter(Boolean),
    );
    if (now() - this.lastAnnounce > 20000) {
      this.lastAnnounce = now();
      await this.snapshot();
      await this.discovery.publish(this.activeRepos().map((r) => this.presence(r, c)));
    }
    // Dialing unreachable peers must not starve outgoing advertisements.
    if (!this.connectPending && now() - (this.lastConnect || 0) > 20000) {
      this.lastConnect = now();
      this.connectPending = this.connectPeers(c)
        .catch((e) => {
          this.error = e.message;
        })
        .finally(() => {
          this.connectPending = null;
        });
    }
    if (!this.probePending && now() - (this.lastProbe || 0) > 10000) {
      this.lastProbe = now();
      this.probePending = this.probePeers()
        .catch(() => {})
        .finally(() => {
          this.probePending = null;
        });
    }
    // A congested catalog stream can outlive the presence interval.
    // Never hold up advertisements or the repair scheduler waiting for it.
    if (!this.catalogPending && now() - this.lastCatalog > 30000) {
      this.lastCatalog = now();
      this.catalogPending = this.pullCatalogs()
        .catch(error => { this.error = error.message; })
        .finally(() => { this.catalogPending = null; });
    }
    if (!this.background && !this.foreground && !this.reclaiming && now() - this.lastRepair > 4000) {
      this.lastRepair = now();
      const next = await this.chooseWork(c);
      if (next && !this.reclaiming && !this.foreground) this.launch(next);
    }
    if (!this.transfer && this.activeRepos().length) this.error = null;
  }
  // Describe a single repository's reachable addresses and free capacity. Multiple repositories share the same installation ID.
  liveReservation(repo, peer, margin=0) {
    const reservation = repo.reservations.get(peer);
    return reservation?.expires > now()+margin && repo.info.connections.some(conn =>
      conn.Peer === peer && reservation.sessions.includes(conn.ID));
  }
  presence(r, c) {
    const own = r.info.id;
    const a = [];
    if (c.autoMapping && !c.publicHost) {
      a.push(...mappingAddresses(this.mapping, r.port, own));
      // A known public address is also a candidate for existing manual forwarding.
      if (
        publicIPv4(this.mapping?.address) &&
        this.mapping.expires > now() &&
        this.mapping.updated <= now() + 10000 &&
        now() - this.mapping.updated < 120000
      ) {
        a.push(
          '/ip4/' + this.mapping.address + '/tcp/' + r.port + '/p2p/' + own,
          '/ip4/' + this.mapping.address + '/udp/' + r.port + '/quic-v1/p2p/' + own,
        );
      }
    }
    if (c.publicHost) {
      const ip = this.manualIPs?.[0] || (publicIPv4(c.publicHost) ? c.publicHost : null);
      if (ip)
        a.push(
          '/ip4/' + ip + '/tcp/' + r.port + '/p2p/' + own,
          '/ip4/' + ip + '/udp/' + r.port + '/quic-v1/p2p/' + own,
        );
      else a.push('/dns4/' + c.publicHost + '/tcp/' + r.port + '/p2p/' + own);
    }
    for (const addr of r.info.addresses || [])
      if (
        publicAddress(addr) &&
        (/\/tcp\/400[1-8]$/.test(addr) || /\/udp\/400[1-8]\/quic-v1$/.test(addr))
      )
        a.push(addr + '/p2p/' + own);
    // Reservations are obtained explicitly and shared through MRR; no
    // dependence on Kubo's automatic address advertisement.
    for (const [relay, res] of r.reservations)
      if (this.liveReservation(r,relay)) a.push(res.address + '/p2p-circuit/p2p/' + own);
    return {
      p: PROTOCOL,
      node: this.id,
      peer: own,
      name: c.name,
      free: Math.floor(r.free),
      relay: !!r.info.relay,
      a: [...new Set(a)].slice(0, 4),
    };
  }
  // Perform independent inbound-reachability checks on advertised public addresses; never infer it from an existing connection.
  async probePeers() {
    // Fresh independent libp2p dials, never an existing connection or relay.
    // One bounded attempt per interval, round-robin by oldest attempt.
    const r = this.activeRepos()[0];
    if (!r || !this.shaped || !this.cfg().enabled || this.closed) return;
    const addresses = [
      ...new Set(
        this.onlinePeers().flatMap((p) =>
          p.a.filter((a) => publicAddress(a) && !a.includes('/p2p-circuit/')),
        ),
      ),
    ];
    this.probeAttempts ??= new Map();
    for (const a of this.probeAttempts.keys())
      if (!addresses.includes(a)) this.probeAttempts.delete(a);
    addresses.sort((a, b) => (this.probeAttempts.get(a) || 0) - (this.probeAttempts.get(b) || 0));
    const a = addresses.find((a) => now() - (this.probeAttempts.get(a) || 0) > 90000);
    if (a) {
      this.probeAttempts.set(a, now());
      await r.rpc('probe', { address: a }).catch(() => {});
    }
  }
  // Reserve relay slots before dialing advertised peers; direct addresses are attempted before relay paths.
  async connectPeers(c) {
    const peers = this.onlinePeers().sort((a, b) => a.peer.localeCompare(b.peer));
    const lan = localPeerAddresses(this.lanSnapshot);
    // Ignore local service announcements that do not correspond to a live
    // MRR presence; a DNS-SD record alone does not join the storage network.
    const live = new Set(peers.map(p => p.peer));
    for (const peer of lan.keys()) if (!live.has(peer)) lan.delete(peer);
    for (const r of this.activeRepos()) {
      // Same installation repositories communicate over loopback.
      for (const other of this.activeRepos())
        if (other !== r && !r.info.connections.some((x) => x.Peer === other.info.id)) {
          await r
            .rpc('dial', { address: '/ip4/127.0.0.1/tcp/' + other.port + '/p2p/' + other.info.id })
            .catch(() => {});
        }
      const candidates = peers
        .filter((p) => p.relay && p.a.some((a) => !a.includes('/p2p-circuit/')))
        .slice(0, 3);
      for (const p of candidates) {
        if (this.closed || !this.cfg().enabled || !this.shaped || !r.info) return;
        const existing = r.reservations.get(p.peer);
        // The relay loses its reservations on restart even when the peer
        // ID and public address stay the same. A replacement connection
        // needs a new reservation before we advertise its circuit.
        if (this.liveReservation(r,p.peer,120000) && p.a.includes(existing.address)) continue;
        const publicAddresses = p.a.filter(a => !a.includes('/p2p-circuit/'));
        // The reservation is tied to the authenticated relay peer, not its
        // dial address. Reserve over LAN if possible, but advertise only a
        // public circuit address to other households.
        const publicAddress = publicAddresses[0];
        for (const address of [...new Set([...(lan.get(p.peer) || []), ...publicAddresses])]) {
          if (this.closed || !this.cfg().enabled || !this.shaped || !r.info) return;
          try {
            const v = await r.rpc('reserve', { address });
            r.reservations.set(p.peer, { address: publicAddress, expires: Date.parse(v.expiration),
              sessions: v.sessions || [] });
            this.lastAnnounce = 0;
            p.error = null;
            break;
          } catch (e) {
            p.error = e.message;
            r.reservations.delete(p.peer);
          }
        }
      }
      // One unreachable peer must not hold up every other household.
      // Reserve before dialing, prefer local endpoints, and bound concurrent RPCs.
      const queue = peers.slice(0,64).sort((a,b)=>Number(lan.has(b.peer))-Number(lan.has(a.peer)));
      const active = () => !this.closed && this.cfg().enabled && this.shaped && r.info;
      r.dialAttempts ??= new Map();
      for (const id of r.dialAttempts.keys()) if (!live.has(id)) r.dialAttempts.delete(id);
      const dial = async () => {
        while (queue.length && active()) {
          const p = queue.shift();
          if (r.info.connections.some(x => x.Peer === p.peer)) continue;
          if (now() - (r.dialAttempts.get(p.peer) || 0) < 30000) continue;
          const addresses = peerDialAddresses(p, lan);
          if (!addresses.length) continue;
          r.dialAttempts.set(p.peer, now());
          for (const address of addresses) {
            if (!active()) return;
            try {
              await r.rpc('dial', {address});
              p.error = null;
              break;
            } catch (e) {
              p.error = e.message;
            }
          }
        }
      };
      await Promise.all(Array.from({length:Math.min(3,queue.length)},dial));
      try {
        if (r.info && this.cfg().enabled && this.shaped && !this.closed)
          r.info = await r.rpc('status', {}, 'GET');
      } catch {}
    }
  }
  // Write bounded, atomic catalog snapshots for the Go libp2p plugin to serve to connected peers.
  async snapshot() {
    for (const r of this.activeRepos()) {
      const rows = this.localRows()
        .filter((x) => x.store_id === r.config.id)
        .flatMap(({cid,size,hash}) => this.store.db.prepare('SELECT name FROM catalog_aliases WHERE cid=?').all(cid).map(a=>({cid,name:a.name,size,hash})));
      const data = JSON.stringify({version:CATALOG_VERSION,items:rows});
      if (Buffer.byteLength(data) > 16 * 1024 * 1024) {
        this.error = 'Local catalog exceeds 16 MiB snapshot limit';
        continue;
      }
      await atomic(path.join(r.dir, 'rt2-catalog.json'), data);
      try {
        await this.library.sharedLibrary?.snapshot(r);
      } catch (e) {
        if (this.library.sharedLibrary) this.library.sharedLibrary.lastError = e.message;
      }
    }
  }
  // Read both remote-original and pinned-copy catalogs; replace each peer's previous inventory transactionally.
  async pullCatalogs() {
    const repos = this.activeRepos();
    if (!repos.length) return;
    const queue = this.onlinePeers().sort((a,b)=>(a.catalogAt||0)-(b.catalogAt||0));
    const worker = async () => {
      while (queue.length && !this.closed && this.shaped && this.cfg().enabled) {
        const peer = queue.shift();
        const repo = repos.find(r => r.info?.connections.some(x => x.Peer === peer.peer));
        if (repo) await this.pullPeerCatalog(repo,peer);
      }
    };
    // Each peer can send two 16 MiB catalogs. Bound simultaneous reads.
    await Promise.all(Array.from({length:Math.min(3,queue.length)},worker));
  }
  async pullPeerCatalog(r,p) {
    await this.library.sharedLibrary?.pull(r, p);
    if (this.closed || !r.info || !this.shaped || !this.cfg().enabled) return;
    try {
      const snapshot = await r.rpc('catalog', { peer: p.peer }, 'GET');
      if(snapshot?.version!==CATALOG_VERSION){
        // Keep historical content and our verified pins, but revoke this
        // peer's obsolete availability claims on a version mismatch.
        this.store.db.prepare('DELETE FROM catalog_providers WHERE peer=?').run(p.peer);
        p.catalogAt=null;
        throw Error('Incompatible replica catalog protocol; expected version '+CATALOG_VERSION);
      }
      const list = snapshot.items;
      if (!Array.isArray(list) || list.length > 100000 || !list.every(validItem))
        throw Error('Invalid catalog');
      const db = this.store.db;
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare('DELETE FROM catalog_providers WHERE peer=?').run(p.peer);
        const put = db.prepare('INSERT OR IGNORE INTO catalog_providers VALUES(?,?,?)');
        for (const x of list) {
          if(!this.remember(x))continue;
          const existing = db.prepare('SELECT size,hash FROM catalog_content WHERE cid=?').get(x.cid);
          if (existing.size === x.size && existing.hash === x.hash) {
            put.run(p.peer, x.cid, now());
          }
        }
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
      p.catalogAt = now();
      p.error = null;
    } catch (e) {
      p.error = e.message;
    }
  }
  // Map each CID to distinct online installations with a known copy. Local pin locations do not multiply the replica count.
  availability() {
    const locals = new Set(this.localRows().map((x) => x.cid)),
      peers = this.onlinePeers(),
      byPeer = new Map(peers.map((p) => [p.peer, p]));
    const map = new Map();
    for (const cid of locals) map.set(cid, new Set([this.id]));
    for (const x of this.store.db
      .prepare('SELECT * FROM catalog_providers WHERE seen>?')
      .all(now() - TTL)) {
      const p = byPeer.get(x.peer);
      if (!p) continue;
      if (!map.has(x.cid)) map.set(x.cid, new Set());
      map.get(x.cid).add(p.node);
    }
    return map;
  }
  // Choose the repository with the most headroom, allowing overhead for IPFS blocks and metadata.
  // Leave a small share of each location's unified allowance for foreground playback.
  playbackHeadroom(repo) {
    return this.pressure.backgroundHeadroom(repo.config);
  }
  pickStore(size, background = false, exclude = new Set()) {
    return this.activeRepos()
      .filter((r) => {
        const needed = Math.ceil(size * 1.15 + 1048576);
        return !exclude.has(r.config.id) && r.free >= needed && (!background ||
          r.free >= needed + this.playbackHeadroom(r));
      })
      .sort((a, b) => b.free - a.free)[0];
  }

  copyBusy(x,r){
    const url=r.url(x.cid);
    return !!(this.pressure?.mutatingRepos?.has(x.store_id)||this.pressure?.leased?.(url)||
      this.pressure?.removing?.has(url)||
      (r.native&&this.pressure?.remote?.active?.has(url.slice(url.lastIndexOf('/')+1))));
  }
  storageEstimates(){
    const estimates=new Map(),enabled=this.cfg().enabled&&this.shaped;
    for(const x of this.localRows()){
      const r=this.repos.get(x.store_id);
      if(!r?.info||r.recovering)continue;
      const e=estimates.get(x.store_id)||{protected:0,reclaimable:0,readers:0};
      const busy=this.copyBusy(x,r);
      if(enabled&&!busy&&x.verified===1)e.reclaimable+=x.size;
      else e.protected+=x.size;
      e.readers+=this.pressure?.leases?.get(r.url(x.cid))||0;
      estimates.set(x.store_id,e);
    }
    return estimates;
  }
  async reclaimPlaybackSpace(dir, required, { repo = null, foreground = false, enough:targetEnough = null } = {}) {
    if (this.reclaiming || (!foreground && this.foreground) || this.closed) return;
    this.reclaiming = true;
    try {
      const device = repo?.device ?? (await fs.stat(dir)).dev;
      const candidates = this.localRows().filter((x) => {
        const r = this.repos.get(x.store_id);
        return x.verified===1&&r?.info && !r.recovering && r.device === device && (!repo || r === repo)&&!this.pressure?.mutatingRepos?.has(x.store_id);
      }).sort((a,b)=>{
        const key=x=>this.repos.get(x.store_id).url(x.cid);
        return (this.pressure?.accessed?.get(key(a))||0)-(this.pressure?.accessed?.get(key(b))||0)||b.size-a.size;
      });
      const enough = targetEnough || (async () => repo
        ? (await repo.capacity()) >= required
        : (this.pressure ? await this.pressure.free(dir) : (await fs.statfs(dir)).bavail * (await fs.statfs(dir)).bsize) >= required);
      // The coordinator is idle; clear blocks left by abandoned or failed
      // ingests before discarding committed copies. Native stores recover
      // identifiable staging in their own physical adapter.
      for(const r of this.activeRepos?.()||[]){
        if(await enough())break;
        if(!r.native&&r.device===device&&(!repo||r===repo)&&r.cleanupUnpinned&&!this.pressure?.mutatingRepos?.has(r.config.id))
          await r.cleanupUnpinned();
      }
      for (const item of candidates) {
        if (await enough() || this.closed || !this.cfg().enabled) break;
        const r = this.repos.get(item.store_id);
        if(!r?.info||r.recovering)continue;
        const url = r.url(item.cid);
        if (!r.info || this.repos.get(item.store_id) !== r || this.copyBusy(item,r)) continue;
        const release=this.pressure?.beginRemoval?this.pressure.beginRemoval(url):()=>{};
        if(!release)continue;
        try {
          // Recheck verified repository ownership after asynchronous capacity sampling.
          const current=this.localRows().find(x=>x.cid===item.cid&&x.store_id===item.store_id&&x.repository===item.repository);
          if(current?.verified!==1)continue;
          await r.unpin(item.cid);
          this.store.db.prepare('DELETE FROM catalog_copies WHERE cid=? AND store_id=? AND repository=?').run(item.cid,item.store_id,item.repository);
          this.recentlyReclaimed.set(item.cid, now() + 30 * 60 * 1000);
          this.lastAnnounce = 0;
          try { await r.collectGarbage(); }
          finally { await this.snapshot(); }
        } finally { release(); }
      }
    } finally { this.reclaiming = false; }
  }
  // Prioritize vulnerable remote content, then import local originals when capacity permits. No global scheduler or central database exists.
  async chooseWork(c) {
    const db = this.store.db,
      avail = this.availability(),
      local = new Set(this.localRows().map((x) => x.cid));
    for (const [cid, until] of this.recentlyReclaimed) if (until <= now()) this.recentlyReclaimed.delete(cid);
    // First make a remote copy of vulnerable content, before filling local
    // disk with more imports. Deterministic ranking avoids every peer
    // independently downloading the same under-replicated file.
    const items = db
      .prepare('SELECT * FROM catalog_content ORDER BY size ASC')
      .all()
      .filter((x) => !local.has(x.cid) && !this.recentlyReclaimed.has(x.cid) && avail.get(x.cid)?.size);
    items.sort((a, b) => avail.get(a.cid).size - avail.get(b.cid).size || a.size - b.size);
    for (const x of items) {
      const r = this.pickStore(x.size, true);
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
        return { kind: 'replicate', item: x, repo: r };
    }
    for (const x of this.library.sharedLibrary?.eligible() ?? []) {
      const old = db.prepare('SELECT * FROM catalog_sources WHERE path=?').get(x.path);
      if (old?.size === x.size && old?.mtime === x.mtime &&
          (local.has(old.cid) || this.recentlyReclaimed.has(old.cid))) continue;
      const r = this.pickStore(x.size, true);
      if (r) return { kind: 'import', item: x, repo: r };
    }
    return null;
  }
  // Background and foreground consumers join the same installation scheduler.
  // There is no independent Kubo queue. The scheduler retains its writer slot
  // through cancellation, adapter termination and reservation cleanup.
  jobKey(job){
    return job.kind==='import'?'import:'+JSON.stringify([job.item.path,job.item.size,job.item.mtime]):job.kind==='original'&&!job.item.cid?'source:'+JSON.stringify([job.item.node,job.item.id]):'ipfs:'+job.item.cid;
  }
  launch(job) {
    if(this.background)return this.background;
    this.background=this.pressure.scheduler.submit(this.jobKey(job),'background',ctx=>this.runJob(job,ctx),{media:{name:job.item.name||job.item.relative,size:job.item.size,kind:job.kind}})
      .catch(e=>{this.error=e.message;this.lastRepair=now()+15000;})
      .finally(()=>{this.background=null;});
    return this.background;
  }
  async runJob(job,context){
    const progress={bytes:0,total:job.item.size,started:now(),stage:'Checking storage capacity'};
    const report=value=>{Object.assign(progress,value);context.report({...progress});};
    report({});
    const work=this.performWithFallback(job,{...context,get priority(){return context.priority;},report});
    this.transfer=work;
    try{return await work;}
    catch(e){this.error=e.message;throw e;}
    finally{this.transfer=null;}
  }
  async refreshCapacity(){
    await this.pressure.refreshLocations();
    await Promise.all(this.activeRepos().map(async r=>{
      try{await r.capacity();}catch(e){r.free=0;r.error=e.message;}
    }));
  }
  async performWithFallback(job,context){
    const {signal}=context;
    const tried=new Set();
    let source,sourceRelease,lastError;
    try {
      signal?.throwIfAborted();
      // A higher-priority acquisition may have completed while this job
      // was waiting. Do not reserve space or download the same CID again.
      if(job.item.cid){
        const existing=this.playable().find(x=>x.cid===job.item.cid);
        if(existing)return existing.cid;
      }
      if(job.kind==='import'){
        const item=job.item;
        let file=item.path;
        if(file.startsWith('nas:')){
          context.report({stage:'Preparing source'});
          file=await this.library.nas.ensure(item,signal,context.report);
        }
        sourceRelease=this.pressure.acquireLease(file);
        const managed=this.pressure.remote?.fromUrl(file);
        const open=managed?()=>this.pressure.remote.open(managed,{signal}):()=>createReadStream(file,{signal});
        const stat=()=>managed?this.pressure.statPrepared(file):fs.stat(file);
        const before=await stat();
        if(before.size!==item.size)throw Error('Source changed');
        source={file,open,stat,before};
      }else if(job.kind==='original'){
        source={open:()=>this.library.sharedLibrary.openSource(job.item,{signal})};
      }
      while(true){
        signal?.throwIfAborted();
        const eligible=new Set(this.activeRepos().map(r=>r.config.id));
        let allocation;
        try{
          allocation=await this.pressure.allocate('replica',Math.ceil(job.item.size*1.15+1048576),{
            eligible,exclude:tried,priority:context.priority,signal,
            extra:loc=>priorityRank[context.priority]<=priorityRank.prefetch?this.pressure.backgroundHeadroom(loc):0
          });
        }catch(e){throw lastError||e;}
        const r=this.repos.get(allocation.loc.id);
        context.report({stage:'Acquiring and verifying media',location:this.pressure.label(allocation.loc),bytes:0});
        tried.add(allocation.loc.id);
        try{
          signal?.throwIfAborted();
          return await this.perform({...job,repo:r,source,reservation:allocation.release},context);
        }catch(e){
          if(e instanceof ExistingCopy){
            try{
              if(r?.info&&!r.native)await r.cleanupUnpinned();
              this.lastAnnounce=0;
              await this.snapshot();
            }finally{e.release();}
            return e.cid;
          }
          lastError=e;
          if(r)r.error=e.message;
          // Staged, unpinned blocks are owned by this operation. No other
          // writer can enter this repository while its reservation is held.
          if(r?.info&&!r.native)await r.cleanupUnpinned().catch(err=>{r.error='GC failed: '+err.message;});
          signal?.throwIfAborted();
          if(this.closed||!this.shaped||!this.cfg().enabled)throw e;
        }finally{allocation.release();}
      }
    }finally{sourceRelease?.();}
  }
  async perform({kind,item,repo:r,source,reservation},context){
    const {signal}=context;
    if(!this.shaped||!this.cfg().enabled||!r?.info)throw Error('Storage networking is paused');
    signal?.throwIfAborted();
    let cid=item.cid;
    const progress=n=>{reservation.trackProgress?.(n);context.report({stage:'Acquiring and verifying media',bytes:n});};
    if(kind==='import'||kind==='original'){
      const remote=kind==='original';
      const publish=this.publication(r,(cid,hash)=>{
        if(!CID.test(cid)||!/^[a-f0-9]{64}$/.test(hash))throw Error('Invalid verified content identity');
        if(!remote&&this.library.sharedLibrary?.eligible&&!this.library.sharedLibrary.eligible().some(x=>x.path===item.path&&x.mtime===item.mtime&&x.size===item.size))
          throw Error('Source sharing changed before publication');
        this.copy({cid,name:item.name||item.relative,size:item.size,hash},r,remote?null:item,remote?item:null);
      });
      cid=await r.import(source.file,{size:item.size,expectedCid:remote?item.cid:null,open:source.open,signal,reservation,progress,publish,
        beforePin:async(cid,hash)=>{
          if(!remote){
            const after=await source.stat();
            if(source.before.size!==after.size||source.before.mtimeMs!==after.mtimeMs)
              throw Error('Source changed during import');
            if(this.library.sharedLibrary?.eligible&&!this.library.sharedLibrary.eligible().some(x=>x.path===item.path&&x.mtime===item.mtime&&x.size===item.size))
              throw Error('Source sharing changed during import');
          }
          const existing=this.localRows().find(x=>x.cid===cid&&x.verified===1&&x.hash===hash&&x.size===item.size&&x.store_id!==r.config.id);
          if(existing){
            const owner=this.repos.get(existing.store_id),url=owner.url(cid);
            if(this.pressure.removing.has(url))return;
            const release=this.pressure.acquireLease(url);
            try{
              this.copy({cid,name:item.name||item.relative,size:item.size,hash},owner,remote?null:item,remote?item:null);
            }catch(e){release();throw e;}
            throw new ExistingCopy(cid,release);
          }
        }});
    }else{
      // Whole-file retrieval holds an explicit lease on the provider's
      // committed IPFS DAG or native object throughout the transfer.
      // Do not fall back to unleased Bitswap reads.
      const publish=this.publication(r,()=>this.copy(item,r));
      await r.retrieveFrom(item,()=>this.library.sharedLibrary.openSource(item,{byCid:true,signal}),progress,signal,reservation,publish);
    }
    this.lastAnnounce=0;
    await r.capacity().catch(e=>{r.free=0;r.error=e.message;});
    await this.snapshot().catch(e=>{this.error=e.message;});
    return cid;
  }
  // Return pinned local media as loopback gateway URLs usable by mpv.
  playable() {
    if (this.closed || !this.cfg().enabled || !this.shaped) return [];
    const unique = new Map();
    for (const x of this.localRows()) {
      const r = this.repos.get(x.store_id);
      if(!r||this.pressure?.removing?.has(r.url(x.cid)))continue;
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
  // Return metadata for CIDs that have an online provider, even if this installation has not downloaded them.
  availableItems() {
    if (this.closed || !this.cfg().enabled || !this.shaped) return [];
    const available = this.availability();
    return this.store.db
      .prepare('SELECT c.cid,c.size,c.hash,a.name FROM catalog_content c JOIN catalog_aliases a ON a.cid=c.cid')
      .all()
      .filter((x) => available.get(x.cid)?.size);
  }
  // Transfer ownership before returning to an asynchronous caller. Each
  // waiting player gets its own release function, even for a shared job.
  preparedCopy(copy, lease) {
    return lease ? { ...copy, release: this.pressure.acquireLease(copy.path) } : copy;
  }
  // Identical CID consumers share one transfer, and a foreground join
  // promotes queued or active replication without restarting it.
  async ensure(cid,signal,progress=()=>{},intent='playback',lease=false){
    if(!CID.test(cid))throw Error('Invalid media CID');
    const demand=intent instanceof TransferIntent?intent:new TransferIntent(intent);
    this.foreground=(this.foreground||0)+1;
    try{
      signal?.throwIfAborted();
      if(this.closed||!this.cfg().enabled||!this.shaped)throw Error('Shared storage is unavailable');
      let existing=this.playable().find(x=>x.cid===cid);
      if(!existing){
        const item=this.availableItems().find(x=>x.cid===cid);
        if(!item)throw Error('No online copy of this file');
        progress({stage:'Waiting for storage transfer'});
        await this.pressure.scheduler.submit('ipfs:'+cid,demand,
          ctx=>this.runJob({kind:'download',item},ctx),{signal,progress,media:{name:item.name,size:item.size,kind:'download'}});
        signal?.throwIfAborted();
        existing=this.playable().find(x=>x.cid===cid);
      }
      if(!existing)throw Error('Verified copy unavailable after preparation');
      progress({stage:'Verified copy available'});
      return this.preparedCopy(existing, lease);
    }finally{this.foreground--;}
  }
  // A provisional source identity becomes a verified CID only after
  // acquisition; repeat requests for that version reuse its managed copy.
  async ensureOriginal(item,signal,progress=()=>{},intent='playback',lease=false){
    signal?.throwIfAborted();
    if(this.closed||!this.cfg().enabled||!this.shaped)throw Error('Shared storage is unavailable');
    const known=this.store.db.prepare('SELECT cid FROM catalog_acquired_sources WHERE node=? AND source_id=?').get(item.node,item.id);
    const existing=this.playable().find(x=>x.cid===(item.cid||known?.cid));
    if(existing)return this.preparedCopy(existing, lease);
    if(item.cid&&this.availableItems().some(x=>x.cid===item.cid))
      return this.ensure(item.cid,signal,progress,intent,lease);
    this.foreground=(this.foreground||0)+1;
    try{
      const job={kind:'original',item:{...item,cid:item.cid||known?.cid||null}};
      const cid=await this.pressure.scheduler.submit(this.jobKey(job),intent,ctx=>this.runJob(job,ctx),{signal,progress,media:{name:item.name||item.relative,size:item.size,kind:'original'}});
      signal?.throwIfAborted();
      const resolved=this.playable().find(x=>x.cid===cid);
      if(!resolved)throw Error('Verified copy unavailable after preparation');
      return this.preparedCopy(resolved, lease);
    }finally{this.foreground--;}
  }
  // Use actual observed connections rather than the last attempted dial address.
  // A discovered peer may not yet be connected; prefer direct if both routes exist.
  peerRoutes() {
    const routes = new Map();
    for (const r of this.activeRepos()) {
      for (const x of r.info.connections || []) {
        const route = x.Remote.includes('/p2p-circuit') ? 'Relayed' : 'Direct';
        if (route === 'Direct' || !routes.has(x.Peer)) routes.set(x.Peer, route);
      }
    }
    return routes;
  }
  // Expose distinct discovered, connected, direct, relayed and verified-inbound counts for the UI.
  status() {
    const c = this.cfg(),
      connected = new Map(), routes = this.peerRoutes();
    for (const [peer, route] of routes) {
      const p = this.peers.get(peer);
      if (!p || now() - p.seen > TTL) continue;
      connected.set(p.node, !!connected.get(p.node) || route === 'Direct');
    }
    const mapping =
      c.autoMapping &&
      !c.publicHost &&
      this.mapping?.expires > now() &&
      Number.isFinite(this.mapping.updated) &&
      this.mapping.updated <= now() + 10000 &&
      now() - this.mapping.updated < 120000
        ? this.mapping
        : null;
    const ownAddresses = c.publicHost
      ? this.manualIPs || []
      : [
          ...(mapping?.address ? [mapping.address] : []),
          ...this.activeRepos().flatMap((r) =>
            (r.info.addresses || []).filter(publicAddress).map((a) => a.split('/')[2]),
          ),
        ];
    const inbound = reachability(c.enabled && this.shaped ? this.activeRepos() : [], ownAddresses);
    const connectivity = {
      ...inbound,
      tcpPorts: mapping?.tcpPorts || mapping?.ports || [],
      udpPorts: mapping?.udpPorts || [],
      lanAddress: mapping?.lanAddress || null,
      connected: connected.size,
      direct: [...connected.values()].filter(Boolean).length,
      relayed: [...connected.values()].filter((x) => !x).length,
      discovered: new Set(this.onlinePeers().map((p) => p.node)).size,
      method: c.publicHost ? 'Manual address' : mapping?.method || null,
      address: c.publicHost || mapping?.address || null,
      mappedPorts: mapping?.ports || [],
      error: mapping?.error || null,
      privateWAN: !!mapping?.privateWAN,
      automatic: c.autoMapping,
      helperSeen: !!mapping,
      lanDiscovery: {
        peers: [...localPeerAddresses(this.lanSnapshot).keys()]
          .filter(id => this.onlinePeers().some(p => p.peer === id)).length,
        updated: this.lanSnapshot?.updated || null,
        error: this.lanSnapshot?.error || null,
      },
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
      stores: [...this.repos.values()].map(r=>{
        const {free,used,maxBytes,...connection}=r.status();
        return connection;
      }),
      peers: [...this.peers.values()].map((p) => ({
        peer: p.peer,
        name: p.name,
        free: p.free,
        online: now() - p.seen < TTL,
        route: routes.get(p.peer) ?? null,
        error: p.error,
      })),
      discovery: this.discovery.status(),
    };
  }
  // Stop discovery and every owned Kubo process.
  close() {
    this.closed = true;
    this.discovery.close();
    for (const r of this.repos.values()) r.stop();
    return Promise.allSettled([this.pending,this.guardPending,this.connectPending,this.probePending,this.catalogPending]);
  }
}
