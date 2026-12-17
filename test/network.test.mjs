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
  c.storage.push({ ...c.storage[0], id: 'other', path: '/media/second' });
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


import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { StorageNetwork } from '../server/network.mjs';

test('reclaiming replica storage requires an unchanged, readable original and protects in-use copies', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rt2-reclaim-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const original = path.join(dir, 'original.mp4');
  const payload = Buffer.from('verified original');
  await fs.writeFile(original, payload);
  const st = await fs.stat(original);
  const row = { path: original, size: st.size, mtime: Math.trunc(st.mtimeMs) };
  const hash = createHash('sha256').update(payload).digest('hex');
  const item = { cid: 'b' + 'a'.repeat(24), size: row.size, hash, store_id: 'repo' };
  const remoteOnly = { ...item, cid: 'b' + 'b'.repeat(24), size: item.size + 10 };
  const protectedItem = { ...item, cid: 'b' + 'c'.repeat(24) };
  const removed = [];
  let free = 0;
  const repo = {
    info: {}, device: st.dev, url: (cid) => 'http://127.0.0.1/ipfs/' + cid,
    unpin: async (cid) => { removed.push(cid); },
    collectGarbage: async () => { free = 2e9; },
  };
  const db = { prepare(sql) {
    if (sql.startsWith('SELECT')) return {
      all: (cid) => cid === remoteOnly.cid ? [] : [{ ...row, cid }],
    };
    return { run: (cid) => { assert.equal(cid, item.cid); } };
  } };
  const network = Object.create(StorageNetwork.prototype);
  Object.assign(network, {
    store: { db, config: () => ({ network: { enabled: true } }) },
    library: { local: () => [row] },
    repos: new Map([['repo', repo]]),
    localRows: () => [remoteOnly, protectedItem, item],
    pressure: { free: async () => free },
    liveProtection: () => new Set([repo.url(protectedItem.cid)]),
    recentlyOpened: new Map(), recentlyReclaimed: new Map(),
    snapshot: async () => {},
  });
  assert.equal(await network.backedByOriginal(item), true);
  assert.equal(await network.backedByOriginal(remoteOnly), false);
  await network.reclaimPlaybackSpace(dir, 1e9);
  assert.deepEqual(removed, [item.cid]);
  assert.ok(network.recentlyReclaimed.has(item.cid));
  await fs.writeFile(original, 'changed original!');
  assert.equal(await network.backedByOriginal(item), false);
});

test('failed destination is skipped for the same shared transfer',async()=>{
  const network=Object.create(StorageNetwork.prototype);
  const one={config:{id:'one',maxBytes:1e9},info:{},free:1e9,capacity:async()=>1e9};
  const two={config:{id:'two',maxBytes:1e9},info:{},free:1e9,capacity:async()=>1e9};
  const tried=[];
  Object.assign(network,{shaped:true,cfg:()=>({enabled:true}),repos:new Map([['one',one],['two',two]]),
    perform:async({repo})=>{tried.push(repo.config.id);if(repo===one)throw Error('Drive offline');return 'verified';}});
  assert.equal(await network.performWithFallback({kind:'download',item:{size:100},repo:one}),'verified');
  assert.deepEqual(tried,['one','two']);
});

test('peer routes reflect current connections, prefer direct and disappear on disconnect', () => {
  const network = Object.create(StorageNetwork.prototype);
  const a = { info: { connections: [
    { Peer: 'one', Remote: '/ip4/1.2.3.4/p2p/relay/p2p-circuit' },
    { Peer: 'two', Remote: '/ip4/1.2.3.4/p2p/relay/p2p-circuit' },
  ] } };
  const b = { info: { connections: [{ Peer: 'one', Remote: '/ip4/1.2.3.4/tcp/4001' }] } };
  network.repos = new Map([['a', a], ['b', b]]);
  assert.equal(network.peerRoutes().get('one'), 'Direct');
  assert.equal(network.peerRoutes().get('two'), 'Relayed');
  assert.equal(network.peerRoutes().get('discovered') ?? null, null);
  b.info = null;
  assert.equal(network.peerRoutes().get('one'), 'Relayed');
  a.info.connections = [];
  assert.equal(network.peerRoutes().size, 0);
});
