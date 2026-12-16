// Unit coverage for the storage control plane: configuration defaults, peer-message validation, deterministic replica placement and independent transport reachability.

import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultConfig, validateConfig } from '../server/config.mjs';
import { parsePresence, PROTOCOL } from '../server/discovery.mjs';
import { rankTargets } from '../server/network.mjs';
// Verify safe defaults for new and migrated configuration.
test('network defaults and migration are safe', () => {
  const c = defaultConfig();
  assert.equal(c.network.enabled, false);
  const { network, ...old } = c;
  assert.deepEqual(validateConfig(old).network, network);
  c.network.stores.push({ ...c.network.stores[0], id: 'other', path: '/media/second' });
  assert.throws(() => validateConfig(c), /Duplicate storage slot/);
});
// Reject malformed and unsafe discovery data.
test('only well-formed bounded peer announcements accepted', () => {
  const peer = '12D3KooW' + 'a'.repeat(44),
    m = {
      p: PROTOCOL,
      node: 'test',
      peer,
      name: 'Test',
      free: 1000,
      relay: true,
      a: ['/ip4/1.2.3.4/tcp/4001/p2p/' + peer],
    };
  assert.equal(parsePresence(JSON.stringify(m)).peer, peer);
  assert.equal(parsePresence(JSON.stringify({ ...m, free: -1 })), null);
  assert.equal(
    parsePresence(JSON.stringify({ ...m, a: ['/unix/etc/passwd/p2p/' + peer] })).a.length,
    0,
  );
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

import { publicIPv4 } from '../server/discovery.mjs';
import { mappingAddresses, reachability } from '../server/network.mjs';
// Check lease freshness and public endpoint constraints.
test('automatic router endpoints are public, scoped and expire', () => {
  const stamp = 1000000,
    peer = '12D3KooW' + 'a'.repeat(44),
    m = { address: '8.8.8.8', ports: [4001], updated: stamp, expires: stamp + 180000 };
  assert.deepEqual(mappingAddresses(m, 4001, peer, stamp), ['/ip4/8.8.8.8/tcp/4001/p2p/' + peer]);
  assert.deepEqual(mappingAddresses(m, 4002, peer, stamp), []);
  assert.deepEqual(mappingAddresses(m, 4001, peer, stamp + 180000), []);
  assert.deepEqual(mappingAddresses({ ...m, updated: undefined }, 4001, peer, stamp), []);
  for (const ip of [
    '100.64.1.2',
    '192.168.1.1',
    '10.1.1.1',
    '127.0.0.1',
    '169.254.1.1',
    '203.0.113.1',
    '224.0.0.1',
  ])
    assert.equal(publicIPv4(ip), false);
  assert.equal(publicIPv4('11.77.0.10'), true);
});

// Verify that a successful mapping for one transport does not imply the other.
test('TCP and QUIC mappings are advertised independently', () => {
  const stamp = 1000000,
    peer = '12D3KooW' + 'a'.repeat(44),
    m = {
      address: '8.8.8.8',
      tcpPorts: [4001],
      udpPorts: [4002],
      updated: stamp,
      expires: stamp + 180000,
    };
  assert.deepEqual(mappingAddresses(m, 4001, peer, stamp), ['/ip4/8.8.8.8/tcp/4001/p2p/' + peer]);
  assert.deepEqual(mappingAddresses(m, 4002, peer, stamp), [
    '/ip4/8.8.8.8/udp/4002/quic-v1/p2p/' + peer,
  ]);
});
// Require fresh external observations for the specific public endpoint.
test('reachability needs fresh independent public inbound probes for each transport and port', () => {
  const stamp = 1000000,
    observation = { Source: '9.9.9.9', Target: '8.8.8.8', At: stamp };
  const repo = { port: 4001, info: { reachability: { TCP: observation } } };
  assert.equal(reachability([repo], ['8.8.8.8'], stamp).reachability, 'partial');
  repo.info.reachability.UDP = observation;
  assert.equal(reachability([repo], ['8.8.8.8'], stamp).reachability, 'verified');
  assert.equal(
    reachability([repo, { port: 4002, info: {} }], ['8.8.8.8'], stamp).reachability,
    'partial',
  );
  assert.equal(reachability([repo], ['8.8.4.4'], stamp).reachability, 'unverified');
  assert.equal(reachability([repo], ['8.8.8.8'], stamp + 300001).reachability, 'unverified');
  repo.info.reachability.TCP = { ...observation, Source: '192.168.1.1' };
  repo.info.reachability.UDP = { ...observation, Source: '8.8.8.8' };
  assert.equal(reachability([repo], ['8.8.8.8'], stamp).reachability, 'unverified');
});
