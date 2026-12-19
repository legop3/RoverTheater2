// Unit coverage for the storage control plane: configuration defaults, peer-message validation, deterministic replica placement and independent transport reachability.

import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultConfig, validateConfig } from '../server/config.mjs';
import { parsePresence, PROTOCOL } from '../server/mrr/discovery.mjs';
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
  for(const p of ['rt2-storage/3','rt2-storage/5',undefined])
    assert.equal(parsePresence(JSON.stringify({...m,p})),null);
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

import { publicIPv4 } from '../server/mrr/discovery.mjs';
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

test('reclamation evicts verified idle copies regardless of origin and preserves active readers', async (t) => {
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'rt2-reclaim-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const st=await fs.stat(dir), removed=[];
  const item=letter=>({cid:'b'+letter.repeat(24),size:100,store_id:'repo',verified:1});
  const third=item('a'),first=item('b'),second=item('c'),active=item('d');
  let free=0;
  const repo={info:{},device:st.dev,url:cid=>'http://127.0.0.1/ipfs/'+cid,
    unpin:async cid=>removed.push(cid),collectGarbage:async()=>{free+=100;}};
  const network=Object.create(StorageNetwork.prototype);
  Object.assign(network,{
    store:{db:{prepare:()=>({run:()=>{}})},config:()=>({network:{enabled:true}})},
    repos:new Map([['repo',repo]]),localRows:()=>[first,second,active,third],
    pressure:{free:async()=>free,beginRemoval:key=>key===repo.url(active.cid)?null:()=>{}},
    recentlyReclaimed:new Map(),snapshot:async()=>{},
  });
  await network.reclaimPlaybackSpace(dir,300);
  assert.deepEqual(removed,[first.cid,second.cid,third.cid]);
  assert.ok(network.recentlyReclaimed.has(third.cid));
});

test('failed destination is skipped for the same shared transfer',async()=>{
  const network=Object.create(StorageNetwork.prototype);
  const one={config:{id:'one',maxBytes:1e9},info:{},free:1e9,capacity:async()=>1e9};
  const two={config:{id:'two',maxBytes:1e9},info:{},free:1e9,capacity:async()=>1e9};
  const tried=[],released=[],destinations=[];
  one.native=two.native=true;
  Object.assign(network,{shaped:true,cfg:()=>({enabled:true}),repos:new Map([['one',one],['two',two]]),
    pressure:{label:loc=>loc.id,backgroundHeadroom:()=>0,allocate:async(role,size,{eligible,exclude})=>{
      const id=[...eligible].find(id=>!exclude.has(id));
      if(!id)throw Error('No destination');
      return {loc:network.repos.get(id).config,release:()=>released.push(id)};
    }},
    perform:async({repo})=>{tried.push(repo.config.id);if(repo===one)throw Error('Drive offline');}});
  await network.performWithFallback({kind:'download',item:{size:100}},{priority:'playback',report:value=>{if(value.location)destinations.push(value.location);}});
  assert.deepEqual(tried,['one','two']);
  assert.deepEqual(released,['one','two']);
  assert.deepEqual(destinations,['one','two']);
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


import { localPeerAddresses, peerDialAddresses } from '../server/network.mjs';

test('local peer endpoints are fresh, bounded and separate from public presence', () => {
  const peer = '12D3KooW' + 'a'.repeat(44), stamp = 1000000;
  const snapshot = { updated: stamp, peers: [
    { peer, address: '192.168.1.10', port: 4001 },
    { peer, address: '192.168.1.10', port: 4001 },
    { peer, address: '100.64.2.10', port: 4002 },
    { peer, address: '127.0.0.1', port: 4001 },
    { peer, address: '8.8.8.8', port: 4001 },
    { peer, address: '192.168.1.10', port: 8080 },
    { peer: 'bad', address: '192.168.1.10', port: 4001 },
    null,
  ] };
  const expected = [
    '/ip4/192.168.1.10/tcp/4001/p2p/' + peer,
    '/ip4/100.64.2.10/tcp/4002/p2p/' + peer,
  ];
  assert.deepEqual(localPeerAddresses(snapshot, stamp).get(peer), expected);
  assert.equal(localPeerAddresses(snapshot, stamp + 46000).size, 0);
  assert.equal(localPeerAddresses(snapshot, stamp - 11000).size, 0);
  assert.equal(localPeerAddresses({...snapshot, error: 'helper unavailable'}, stamp).size, 0);
  assert.equal(localPeerAddresses({...snapshot, peers: Array(257).fill(snapshot.peers[0])}, stamp).size, 0);
  const msg = { p: PROTOCOL, node: 'test', peer, name: 'Test', free: 1, a: expected };
  assert.deepEqual(parsePresence(JSON.stringify(msg)).a, []);
});

test('local relay endpoint is used without changing publicly advertised circuit route', async () => {
  const relay = '12D3KooW' + 'a'.repeat(44), remote = '12D3KooW' + 'b'.repeat(44);
  const local = '/ip4/10.0.0.2/tcp/4001/p2p/' + relay;
  const external = '/ip4/8.8.8.8/tcp/4001/p2p/' + relay;
  const circuit = external + '/p2p-circuit/p2p/' + remote;
  const privateCircuit = local + '/p2p-circuit/p2p/' + remote;
  const p = { peer: relay, a: [external], relay: true };
  const q = { peer: remote, a: [circuit], relay: false };
  const lan = new Map([[relay, [local]]]);
  assert.deepEqual(peerDialAddresses(p, lan), [local, external]);
  assert.deepEqual(peerDialAddresses(q, lan), [privateCircuit, circuit]);
  assert.deepEqual(q.a, [circuit]);
  assert.deepEqual(peerDialAddresses(q), [circuit]);

  const calls = [], expiration = new Date(Date.now() + 600000).toISOString();
  const r = { info: { connections: [] }, reservations: new Map(), rpc: async (method, {address}) => {
    calls.push({method,address});
    if (method === 'reserve') return { expiration, sessions:['initial'] };
    if (method === 'status') return { connections: [] };
    return { connected: true };
  } };
  const network = Object.assign(Object.create(StorageNetwork.prototype), {
    cfg: () => ({enabled: true}), shaped: true, onlinePeers: () => [p, q],
    activeRepos: () => [r],
    lanSnapshot: {updated: Date.now(), peers: [{peer: relay, address: '10.0.0.2', port: 4001}]},
  });
  await network.connectPeers(network.cfg());
  assert.deepEqual(calls.find(x => x.method === 'reserve'), {method: 'reserve', address: local});
  assert.equal(r.reservations.get(relay).address, external);
  r.info.connections = [{Peer:relay,ID:'initial'}];
  assert.equal(network.liveReservation(r,relay),true);
  await network.connectPeers(network.cfg());
  assert.equal(calls.filter(x=>x.method==='reserve').length,1);
  r.info.connections = [{Peer:relay,ID:'reconnected'}];
  assert.equal(network.liveReservation(r,relay),false);
  await network.connectPeers(network.cfg());
  assert.equal(calls.filter(x=>x.method==='reserve').length,2);
  assert.ok(calls.some(x => x.method === 'dial' && x.address === privateCircuit));
  assert.ok(!calls.some(x => x.address === external));
});


import { storageDialFilters } from '../server/ipfs.mjs';

test('Kubo server-profile migration permits LAN IPv4 without clearing unrelated filters', () => {
  const lan = [
    '/ip4/10.0.0.0/ipcidr/8', '/ip4/100.64.0.0/ipcidr/10',
    '/ip4/169.254.0.0/ipcidr/16', '/ip4/172.16.0.0/ipcidr/12',
    '/ip4/192.168.0.0/ipcidr/16',
  ];
  const retained = [
    '/ip4/192.0.0.0/ipcidr/24', '/ip4/192.0.2.0/ipcidr/24',
    '/ip4/198.18.0.0/ipcidr/15', '/ip4/198.51.100.0/ipcidr/24',
    '/ip4/203.0.113.0/ipcidr/24', '/ip4/240.0.0.0/ipcidr/4',
    '/ip6/100::/ipcidr/64', '/ip6/2001:2::/ipcidr/48',
    '/ip6/2001:db8::/ipcidr/32', '/ip6/fc00::/ipcidr/7',
    '/ip6/fe80::/ipcidr/10', '/ip4/10.1.2.0/ipcidr/24',
  ];
  const existing = [...lan, ...retained];
  assert.deepEqual(storageDialFilters(existing), retained);
  assert.deepEqual(existing, [...lan, ...retained]);
  assert.deepEqual(storageDialFilters(retained), retained);
  assert.deepEqual(storageDialFilters(null), []);
});

test('verified cache handoff leases each consumer before returning and releases cancelled waiters', async () => {
  const { MediaStorage } = await import('../server/media-storage.mjs');
  const { prepareRequest } = await import('../server/theater/player.mjs');
  const storage = new MediaStorage({}, '/tmp');
  const cid = 'b' + 'a'.repeat(24);
  const path = 'http://127.0.0.1/ipfs/' + cid;
  const item = { kind:'shared', relative:'Movie.mp4', cid };
  const repo = { url:() => path };
  const network = Object.assign(Object.create(StorageNetwork.prototype), {
    pressure:storage, shaped:true, cfg:() => ({enabled:true}), playable:() => [{cid,path}],
  });
  const library = { storage, network };
  const first = prepareRequest(item, library);
  assert.equal(storage.leased(path), true);
  const second = prepareRequest(item, library);
  assert.equal(storage.leases.get(path), 2);
  assert.equal(storage.beginRemoval(path), null);
  const [a,b] = await Promise.all([first,second]);
  a.release();
  a.release();
  assert.equal(storage.leases.get(path), 1);
  assert.ok(network.copyBusy(item,repo));
  b.release();
  assert.equal(network.copyBusy(item,repo), false);
  const controller = new AbortController();
  const abandoned = prepareRequest(item, library, controller.signal);
  controller.abort();
  await assert.rejects(abandoned, /abort/i);
  assert.equal(storage.leased(path), false);
  const finish = storage.beginRemoval(path);
  assert.ok(finish);
  await assert.rejects(prepareRequest(item, library), /being reclaimed/);
  finish();
  assert.equal(network.copyBusy(item,repo), false);
});

test('catalog reads stay bounded while a slow peer stalls, and shutdown drains readers', async () => {
  const peers = Array.from({length:20},(_,n)=>({peer:String(n)}));
  let active=0,peak=0,release;
  const blocked=new Promise(resolve=>{release=resolve;});
  const visited=[];
  const repo={info:{connections:peers.map(p=>({Peer:p.peer}))},stop(){this.info=null;}};
  const network=Object.assign(Object.create(StorageNetwork.prototype),{
    activeRepos:()=>[repo],repos:new Map([['store',repo]]),onlinePeers:()=>peers,
    discovery:{close(){}},shaped:true,cfg:()=>({enabled:true}),
    async pullPeerCatalog(r,p){
      visited.push(p.peer);
      peak=Math.max(peak,++active);
      if(p.peer==='0')await blocked;
      else await Promise.resolve();
      active--;
    },
  });
  network.catalogPending=network.pullCatalogs();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(peak,3);
  assert.equal(new Set(visited).size,20);
  assert.equal(active,1);
  let closed=false;
  const shutdown=network.close().then(()=>{closed=true;});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(closed,false);
  release();
  await shutdown;
  assert.equal(active,0);
});

test('slow peers allow concurrent dials with bounded work and stale attempts expire', async () => {
  const peers=Array.from({length:8},(_,i)=>({peer:String(i),a:['address-'+i]}));
  const gate=Promise.withResolvers();
  const calls=[];
  const repo={info:{connections:[]},dialAttempts:new Map([['gone',Date.now()]]),
    async rpc(method,{address}){
      if(method==='status')return this.info;
      calls.push(address);
      await gate.promise;
    }};
  const network=Object.assign(Object.create(StorageNetwork.prototype),{
    cfg:()=>({enabled:true}),shaped:true,activeRepos:()=>[repo],onlinePeers:()=>peers
  });
  const pending=network.connectPeers(network.cfg());
  assert.equal(calls.length,3);
  gate.resolve();
  await pending;
  assert.equal(new Set(calls).size,8);
  assert.equal(repo.dialAttempts.has('gone'),false);
  await network.connectPeers(network.cfg());
  assert.equal(calls.length,8);
});
