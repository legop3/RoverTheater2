// What the status pages and the directory show of the network and cache.

import { PRESENCE_TTL } from '../mrr/envelope.mjs';
import { storageLabel } from '../storage/remote.mjs';
import { cacheLocation } from '../app/config.mjs';
import { now } from './shared.mjs';

export class NetworkState {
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
      // Background copies wait while a stream needs the link; how often a
      // stream's low buffer stopped them.
      copiesWait: this.buffering(),
      bufferPauses: this.bufferPauses,
    };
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
}
