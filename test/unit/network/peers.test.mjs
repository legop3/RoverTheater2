// The storage network's peers: safe defaults, ranking, presence, dialing,
// Kubo's address filters and the diagnostics every installation publishes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultConfig, validateConfig } from '../../../server/app/config.mjs';
import { rankTargets } from '../../../server/network/copies.mjs';
import { StorageNetwork } from '../../../server/network/index.mjs';
import { storageDialFilters } from '../../../server/network/repository/start.mjs';

// Verify safe network defaults.
test('network defaults are safe', () => {
  const c = defaultConfig();
  assert.equal(c.network.enabled, false);
  const { network, ...old } = c;
  const filled = validateConfig(old).network;
  assert.match(filled.name, /^Installation [0-9A-F]{4}$/);
  assert.deepEqual({ ...filled, name: network.name }, network);
});
// Count distinct installations rather than individual repositories.
test('replication ranks distinct installations and respects available capacity', () => {
  const item = { cid: 'test', size: 1000 },
    nodes = [
      { id: 'owner', free: 0, has: true },
      { id: 'a', free: 1e9, has: false },
      { id: 'b', free: 1e9, has: false },
      { id: 'full', free: 0, has: false },
    ];
  const ranked = rankTargets(item, nodes, 2);
  assert.equal(ranked.length, 1);
  assert.ok(['a', 'b'].includes(ranked[0]));
  assert.deepEqual(rankTargets(item, [...nodes].reverse(), 2), ranked);
  assert.equal(rankTargets(item, nodes, 1).length, 0);
});

test('presence lists LAN addresses, then the home MRR host, then the address the operator gave', () => {
  const r = { info: { id: 'me', relays: ['relay'] }, free: 5 };
  const network = (lanAddresses, mrrUrl) =>
    Object.assign(Object.create(StorageNetwork.prototype), {
      lanAddresses,
      store: { config: () => ({ mrrUrl }) },
      library: { sharedLibrary: { catalog: 'bcatalog' } },
    });
  assert.deepEqual(network([], '').presence(r, { publicAddress: '' }), {
    peer: 'me',
    free: 5,
    a: [],
    r: ['relay'],
    catalog: 'bcatalog',
    d: null,
  });
  assert.deepEqual(
    network(['192.168.0.39', '10.0.0.5'], 'https://rover.example/room').presence(r, {
      publicAddress: 'home.example:4100',
    }).a,
    [
      '/ip4/192.168.0.39/udp/4001/quic-v1/p2p/me',
      '/ip4/192.168.0.39/tcp/4001/p2p/me',
      '/ip4/10.0.0.5/udp/4001/quic-v1/p2p/me',
      '/ip4/10.0.0.5/tcp/4001/p2p/me',
      '/dns4/rover.example/udp/4001/quic-v1/p2p/me',
      '/dns4/rover.example/tcp/4001/p2p/me',
      '/dns4/home.example/udp/4100/quic-v1/p2p/me',
      '/dns4/home.example/tcp/4100/p2p/me',
    ],
  );
  // The same host once; a bad MRR address is left out.
  assert.deepEqual(network([], 'not a url').presence(r, { publicAddress: '8.8.4.4' }).a, [
    '/ip4/8.8.4.4/udp/4001/quic-v1/p2p/me',
    '/ip4/8.8.4.4/tcp/4001/p2p/me',
  ]);
  assert.deepEqual(
    network([], 'http://8.8.4.4:8080/').presence(r, { publicAddress: '8.8.4.4' }).a,
    ['/ip4/8.8.4.4/udp/4001/quic-v1/p2p/me', '/ip4/8.8.4.4/tcp/4001/p2p/me'],
  );
});
test('an installation that cannot be dialed is dialed through one that relays for it', async () => {
  const dialed = [];
  const network = Object.assign(Object.create(StorageNetwork.prototype), {
    ready: () => repo,
    onlinePeers: () => [
      { peer: 'far', a: ['/ip4/203.0.113.9/tcp/4001/p2p/far'], r: ['near', 'stranger'] },
    ],
  });
  const repo = {
    info: { connections: [{ Peer: 'near' }] },
    dial: async (address) => {
      dialed.push(address);
      if (!address.includes('p2p-circuit')) throw Error('unreachable');
    },
    peers: async () => repo.info,
  };
  await network.connectPeers();
  // Only through a relay this installation is connected to.
  assert.deepEqual(dialed, ['/ip4/203.0.113.9/tcp/4001/p2p/far', '/p2p/near/p2p-circuit/p2p/far']);
});
test('an online installation that stays unconnected is a problem', () => {
  const network = Object.create(StorageNetwork.prototype),
    t = Date.now();
  const repo = { info: { connections: [{ Peer: 'a' }] } };
  Object.assign(network, {
    cfg: () => ({ enabled: true }),
    shaped: true,
    ready: () => repo,
    peers: new Map(),
  });
  network.receive({ node: 'A', peer: 'a', name: 'A1', a: [] }, 'room');
  network.receive({ node: 'B', peer: 'b', name: 'B1', a: [] }, 'room');
  const connected = network.connectedPeers();
  assert.equal(
    network.unreachable(network.peers.get('b'), connected),
    false,
    'not before it had time to connect',
  );
  for (const p of network.peers.values()) p.since = t - 91000;
  assert.equal(network.unreachable(network.peers.get('a'), connected), false);
  assert.equal(network.unreachable(network.peers.get('b'), connected), true);
  network.peers.get('b').seen = t - 91000;
  assert.equal(
    network.unreachable(network.peers.get('b'), connected),
    false,
    'offline is not unreachable',
  );
  // A peer that comes back online gets the time to connect again.
  network.receive({ node: 'B', peer: 'b', name: 'B1', a: [] }, 'room');
  assert.equal(network.unreachable(network.peers.get('b'), connected), false);
});

test('peers are dialed at their addresses in order until one connects', async () => {
  const peer = '12D3KooW' + 'a'.repeat(44),
    local = '/ip4/10.0.0.2/tcp/4001/p2p/' + peer;
  const mrr = '/dns4/rover.example/tcp/4001/p2p/' + peer,
    external = '/ip4/8.8.8.8/tcp/4100/p2p/' + peer;
  const calls = [];
  const r = {
    info: { connections: [] },
    peers: async () => ({ connections: [] }),
    dial: async (address) => {
      calls.push(address);
      if (address !== mrr) throw Error('refused');
    },
  };
  const network = Object.assign(Object.create(StorageNetwork.prototype), {
    cfg: () => ({ enabled: true }),
    shaped: true,
    onlinePeers: () => [{ peer, a: [local, mrr, external] }],
    ready: () => r,
  });
  await network.connectPeers();
  assert.deepEqual(calls, [local, mrr]);
});

test('Kubo server-profile filters permit LAN IPv4 without clearing unrelated filters', () => {
  const lan = [
    '/ip4/10.0.0.0/ipcidr/8',
    '/ip4/100.64.0.0/ipcidr/10',
    '/ip4/169.254.0.0/ipcidr/16',
    '/ip4/172.16.0.0/ipcidr/12',
    '/ip4/192.168.0.0/ipcidr/16',
  ];
  const retained = [
    '/ip4/192.0.0.0/ipcidr/24',
    '/ip4/192.0.2.0/ipcidr/24',
    '/ip4/198.18.0.0/ipcidr/15',
    '/ip4/198.51.100.0/ipcidr/24',
    '/ip4/203.0.113.0/ipcidr/24',
    '/ip4/240.0.0.0/ipcidr/4',
    '/ip6/100::/ipcidr/64',
    '/ip6/2001:2::/ipcidr/48',
    '/ip6/2001:db8::/ipcidr/32',
    '/ip6/fc00::/ipcidr/7',
    '/ip6/fe80::/ipcidr/10',
    '/ip4/10.1.2.0/ipcidr/24',
  ];
  const existing = [...lan, ...retained];
  assert.deepEqual(storageDialFilters(existing), retained);
  assert.deepEqual(existing, [...lan, ...retained]);
  assert.deepEqual(storageDialFilters(retained), retained);
  assert.deepEqual(storageDialFilters(null), []);
});
test("every online installation's diagnostics are read by the CID in its presence", async () => {
  const doc = 'b' + 'd'.repeat(24);
  const network = Object.assign(Object.create(StorageNetwork.prototype), {
    ready: () => ({
      rpc: async (action, { arg }) => {
        assert.equal(action, 'cat');
        if (arg !== doc) throw Error('not found');
        return { name: 'Far', at: 1 };
      },
    }),
    onlinePeers: () => [
      { node: 'far', name: 'Far', d: doc },
      { node: 'gone', name: 'Gone', d: 'b' + 'e'.repeat(24) },
      { node: 'old', name: 'Old' },
    ],
  });
  assert.deepEqual(await network.peerDiagnostics(), [
    { name: 'Far', at: 1 },
    { name: 'Gone', error: 'not found' },
  ]);
});
