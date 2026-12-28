// Diagnostics: this installation's published document, the other
// installations' documents, Kubo's state and what playback waited for.

import { CID } from './repository/shared.mjs';
import { hostState, processes } from '../diagnostics/host.mjs';

export class NetworkReports {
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
}
