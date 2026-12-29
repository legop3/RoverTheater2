// Other installations: this one's presence, dialing them, their catalogs
// and the rate to and from each.

import { isIPv4 } from 'node:net';
import { PRESENCE_TTL } from '../mrr/envelope.mjs';
import { now, UNREACHABLE_AFTER } from './shared.mjs';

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

export class NetworkPeers {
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
  // This installation's storage peer for its presence (mrr/directory), when sharing.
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
}
