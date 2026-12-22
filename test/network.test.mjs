// Unit coverage for the storage control plane: configuration defaults, peer-message validation, deterministic replica placement and independent transport reachability.

import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultConfig, validateConfig } from '../server/config.mjs';
import { decode, encode } from '../server/mrr/envelope.mjs';
// A storage peer as it arrives in another installation's presence, or null.
const parsePresence = (s) => decode({ hidden: true, bot: true,
  text: encode('test', 'presence', { name: 'Test', rooms: [], theaters: [], storage: s }) })?.storage ?? null;
import { rankTargets, StorageNetwork, localPeerAddresses, peerDialAddresses } from '../server/cache/network.mjs';
import { Transfers } from '../server/cache/transfers.mjs';
// Verify safe network defaults.
test('network defaults are safe', () => {
  const c = defaultConfig();
  assert.equal(c.network.enabled, false);
  const { network, ...old } = c;
  const filled = validateConfig(old).network;
  assert.match(filled.name, /^Installation [0-9A-F]{4}$/);
  assert.deepEqual({ ...filled, name: network.name }, network);
});
// Reject malformed and unsafe discovery data.
test('only well-formed bounded peer announcements accepted', () => {
  const peer = '12D3KooW' + 'a'.repeat(44),
    m = {
      peer,
      free: 1000,
      a: ['/ip4/1.2.3.4/tcp/4001/p2p/' + peer],
    };
  assert.equal(parsePresence(m).peer, peer);
  assert.equal(parsePresence({ ...m, peer: 'bad' }), null);
  assert.equal(parsePresence({ ...m, free: -1 }), null);
  assert.equal(parsePresence({ ...m, a: ['/unix/etc/passwd/p2p/' + peer] }).a.length, 0);
  // Any port the operator forwards; never a private address or a relay circuit.
  assert.deepEqual(parsePresence({ ...m, a: ['/ip4/1.2.3.4/udp/4100/quic-v1/p2p/' + peer, '/ip4/1.2.3.4/tcp/0/p2p/' + peer,
    '/ip4/192.168.1.2/tcp/4001/p2p/' + peer, '/ip4/1.2.3.4/tcp/4001/p2p/' + peer + '/p2p-circuit/p2p/' + peer] }).a,
    ['/ip4/1.2.3.4/udp/4100/quic-v1/p2p/' + peer]);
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

test('presence carries only the address the operator gave, on its port', () => {
  const network = Object.create(StorageNetwork.prototype), r = { info: { id: 'me', addresses: ['/ip4/8.8.8.8/tcp/4001'] }, free: 5 };
  assert.deepEqual(network.presence(r, { publicAddress: '' }), { peer: 'me', free: 5, a: [] });
  assert.deepEqual(network.presence(r, { publicAddress: '8.8.4.4' }).a, ['/ip4/8.8.4.4/tcp/4001/p2p/me', '/ip4/8.8.4.4/udp/4001/quic-v1/p2p/me']);
  assert.deepEqual(network.presence(r, { publicAddress: 'home.example:4100' }).a,
    ['/dns4/home.example/tcp/4100/p2p/me', '/dns4/home.example/udp/4100/quic-v1/p2p/me']);
});
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

test('reclamation unpins idle copies least recently played first and preserves active readers', async () => {
  const removed=[];
  const item=letter=>({cid:'b'+letter.repeat(24),size:100,store_id:'repo',verified:1});
  const third=item('a'),first=item('b'),second=item('c'),active=item('d');
  let free=0;
  const repo={config:{id:'repo'},info:{},url:cid=>'http://127.0.0.1/ipfs/'+cid,
    unpin:async cid=>removed.push(cid),collectGarbage:async()=>{free+=100;}};
  const network=Object.create(StorageNetwork.prototype);
  Object.assign(network,{
    store:{db:{prepare:()=>({run:()=>{}})},config:()=>({network:{enabled:true}})},
    repos:new Map([['repo',repo]]),localRows:()=>[first,second,active,third],
    pressure:{accessed:new Map([[repo.url(first.cid),1],[repo.url(second.cid),2],[repo.url(third.cid),3]]),
      beginRemoval:key=>key===repo.url(active.cid)?null:()=>{}},
    recentlyReclaimed:new Map(),snapshot:async()=>{},
  });
  await network.reclaim(repo,async()=>free>=300);
  assert.deepEqual(removed,[first.cid,second.cid,third.cid]);
  assert.ok(network.recentlyReclaimed.has(third.cid));
});

test('a copy needs room in the cache: idle copies go first, then it is refused with the reason',async()=>{
  const copy={cid:'b'+'a'.repeat(24),size:40e6,store_id:'cache'};
  let rows=[copy];
  const repo={config:{id:'cache',maxBytes:100e6},info:{},free:0,url:cid=>'http://127.0.0.1/ipfs/'+cid,
    capacity:async function(){return this.free=100e6-rows.reduce((n,x)=>n+x.size,0)-50e6;},
    unpin:async()=>{rows=[];},collectGarbage:async()=>{}};
  const leases=new Map();
  const network=Object.assign(Object.create(StorageNetwork.prototype),{
    store:{db:{prepare:()=>({run:()=>{}})},config:()=>({network:{enabled:true}})},
    activeRepos:()=>[repo],localRows:()=>rows,recentlyReclaimed:new Map(),snapshot:async()=>{},
    pressure:{leased:key=>leases.has(key),beginRemoval:()=>()=>{}},
  });
  leases.set(repo.url(copy.cid),1);
  await assert.rejects(network.room(20e6),/The cache has no room for 20.0 MB/);
  assert.equal(rows.length,1);
  assert.equal(network.lastFailure.requested,20e6);
  leases.clear();
  assert.equal(await network.room(20e6),repo);
  assert.equal(rows.length,0);
});

test('a failed copy keeps the error and leaves nothing behind',async()=>{
  const network=Object.create(StorageNetwork.prototype);
  const repo={config:{id:'cache',maxBytes:1e9},info:{},free:1e9,capacity:async()=>1e9,
    import:async()=>{throw Error('Drive offline');}};
  let repos=[repo];
  Object.assign(network,{shaped:true,cfg:()=>({enabled:true}),activeRepos:()=>repos,playable:()=>[],
    library:{sharedLibrary:{openSource:()=>null}}});
  await assert.rejects(network.acquire({kind:'download',item:{cid:'b'+'a'.repeat(24),size:100}},{report:()=>{}}),/Drive offline/);
  repos=[];
  await assert.rejects(network.acquire({kind:'download',item:{size:100}},{report:()=>{}}),/not running/);
});

test('an online installation that stays unconnected is a problem', () => {
  const network = Object.create(StorageNetwork.prototype), t = Date.now();
  const repo = { info: { connections: [{ Peer: 'a' }] } };
  Object.assign(network, { cfg: () => ({ enabled: true }), shaped: true, activeRepos: () => [repo], peers: new Map() });
  network.receive({ node: 'A', peer: 'a', name: 'A1', a: [] }, 'room');
  network.receive({ node: 'B', peer: 'b', name: 'B1', a: [] }, 'room');
  const connected = network.connectedPeers();
  assert.equal(network.unreachable(network.peers.get('b'), connected), false, 'not before it had time to connect');
  for (const p of network.peers.values()) p.since = t - 91000;
  assert.equal(network.unreachable(network.peers.get('a'), connected), false);
  assert.equal(network.unreachable(network.peers.get('b'), connected), true);
  network.peers.get('b').seen = t - 91000;
  assert.equal(network.unreachable(network.peers.get('b'), connected), false, 'offline is not unreachable');
  // A peer that comes back online gets the time to connect again.
  network.receive({ node: 'B', peer: 'b', name: 'B1', a: [] }, 'room');
  assert.equal(network.unreachable(network.peers.get('b'), connected), false);
});

test('local peer endpoints are fresh, bounded and separate from public presence', () => {
  const peer = '12D3KooW' + 'a'.repeat(44), stamp = 1000000;
  const snapshot = { updated: stamp, peers: [
    { peer, address: '192.168.1.10', port: 4001 },
    { peer, address: '192.168.1.10', port: 4001 },
    { peer, address: '100.64.2.10', port: 4001 },
    { peer, address: '100.64.2.11', port: 4002 },
    { peer, address: '127.0.0.1', port: 4001 },
    { peer, address: '8.8.8.8', port: 4001 },
    { peer, address: '192.168.1.10', port: 8080 },
    { peer: 'bad', address: '192.168.1.10', port: 4001 },
    null,
  ] };
  const expected = [
    '/ip4/192.168.1.10/tcp/4001/p2p/' + peer,
    '/ip4/100.64.2.10/tcp/4001/p2p/' + peer,
  ];
  assert.deepEqual(localPeerAddresses(snapshot, stamp).get(peer), expected);
  assert.equal(localPeerAddresses(snapshot, stamp + 46000).size, 0);
  assert.equal(localPeerAddresses(snapshot, stamp - 11000).size, 0);
  assert.equal(localPeerAddresses({...snapshot, error: 'helper unavailable'}, stamp).size, 0);
  assert.equal(localPeerAddresses({...snapshot, peers: Array(257).fill(snapshot.peers[0])}, stamp).size, 0);
  assert.deepEqual(parsePresence({ peer, free: 1, a: expected }).a, []);
});

test('LAN endpoints are dialed before the public address', async () => {
  const peer = '12D3KooW' + 'a'.repeat(44), local = '/ip4/10.0.0.2/tcp/4001/p2p/' + peer;
  const external = '/ip4/8.8.8.8/tcp/4100/p2p/' + peer, p = { peer, a: [external] };
  assert.deepEqual(peerDialAddresses(p, new Map([[peer, [local]]])), [local, external]);
  assert.deepEqual(peerDialAddresses(p), [external]);
  const calls = [];
  const r = { info: { connections: [] }, rpc: async (method, { address } = {}) => {
    if (method === 'status') return { connections: [] };
    calls.push(address);
    throw Error('refused');
  } };
  const network = Object.assign(Object.create(StorageNetwork.prototype), {
    cfg: () => ({ enabled: true }), shaped: true, onlinePeers: () => [p], activeRepos: () => [r],
    lanSnapshot: { updated: Date.now(), peers: [{ peer, address: '10.0.0.2', port: 4001 }] },
  });
  await network.connectPeers();
  assert.deepEqual(calls, [local, external]);
});

import { storageDialFilters } from '../server/cache/ipfs.mjs';

test('Kubo server-profile filters permit LAN IPv4 without clearing unrelated filters', () => {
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
  const { MediaStorage } = await import('../server/cache/media-storage.mjs');
  const { prepareRequest } = await import('../server/theater/player.mjs');
  const { Library } = await import('../server/library/scan.mjs');
  const storage = new MediaStorage({}, '/tmp');
  const cid = 'b' + 'a'.repeat(24);
  const path = 'http://127.0.0.1/ipfs/' + cid;
  const item = { kind:'entry', relative:'Movie.mp4', size:1, cid };
  const repo = { url:() => path };
  const network = Object.assign(Object.create(StorageNetwork.prototype), {
    pressure:storage, shaped:true, cfg:() => ({enabled:true}), playable:() => [{cid,path}],
  });
  const library = Object.assign(Object.create(Library.prototype), { storage, network,
    rows:[], shared:() => [{ name:'Movie.mp4', size:1, cid }], remoteOriginals:() => [] });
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
    shaped:true,cfg:()=>({enabled:true}),transfers:new Transfers(),
    library:{sharedLibrary:{async pull(r,p){
      visited.push(p.peer);
      peak=Math.max(peak,++active);
      if(p.peer==='0')await blocked;
      else await Promise.resolve();
      active--;
    }}},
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
  const pending=network.connectPeers();
  assert.equal(calls.length,3);
  gate.resolve();
  await pending;
  assert.equal(new Set(calls).size,8);
  assert.equal(repo.dialAttempts.has('gone'),false);
  await network.connectPeers();
  assert.equal(calls.length,8);
});
