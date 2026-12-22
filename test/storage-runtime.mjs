// Real Kubo + SQLite + filesystem acceptance. Run ONLY in a disposable image
// container (lab/storage/run.py). No production mounts, ports or public peers.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { Store } from '../server/store.mjs';
import { MediaStorage } from '../server/cache/media-storage.mjs';
import { StorageNetwork } from '../server/cache/network.mjs';
import { Repository } from '../server/cache/ipfs.mjs';
import { SharedLibrary } from '../server/peer/library.mjs';
import { prepareRequest } from '../server/theater/player.mjs';
import { Library } from '../server/library/scan.mjs';
import { mediaFingerprint } from '../server/mrr/groups.mjs';
import { CATALOG_VERSION, browse } from '../server/library/catalog.mjs';
import { cacheLocation } from '../server/config.mjs';

const exec = promisify(execFile);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const item = (name, size) => ({id:digest(name),node:'fixture',name,relative:name,size});
const source = bytes => ({open:async()=>Readable.from([bytes])});
async function until(fn, label, timeout=15000) {
  const end=Date.now()+timeout;
  while(Date.now()<end) {
    const value=await fn();
    if(value)return value;
    await delay(100);
  }
  throw Error('Timed out: '+label);
}

// Hold a real cache writer after it has written its first chunk. Its source
// observes the transfer's actual abort signal, rather than a timer race.
function gatedSource(size, first=4_000_000) {
  let opened=0, release;
  const gate=new Promise(resolve=>{release=resolve;});
  const bytes=randomBytes(size);
  return {
    bytes, release, get opened(){return opened;},
    open:async signal=>{
      opened++;
      return Readable.from((async function*(){
        yield bytes.subarray(0,first);
        let abort;
        try {
          await Promise.race([gate,new Promise((_,reject)=>{
            abort=()=>reject(signal.reason);
            signal.addEventListener('abort',abort,{once:true});
            if(signal.aborted)abort();
          })]);
          signal.throwIfAborted();
          yield bytes.subarray(first);
        } finally {signal.removeEventListener('abort',abort);}
      })());
    }
  };
}

// Create valid PCM media with an exact size matching the scaled failure.
function wav(size) {
  const b=randomBytes(size);
  b.write('RIFF',0);b.writeUInt32LE(size-8,4);b.write('WAVEfmt ',8);
  b.writeUInt32LE(16,16);b.writeUInt16LE(1,20);b.writeUInt16LE(1,22);
  b.writeUInt32LE(48000,24);b.writeUInt32LE(96000,28);
  b.writeUInt16LE(2,32);b.writeUInt16LE(16,34);b.write('data',36);
  b.writeUInt32LE(size-44,40);
  return b;
}

test('Real Kubo cache, leases, protected data and unified source acquisition',{timeout:300000},async t=>{
  // Fail closed if someone tries running this directly on an existing instance.
  assert.equal(process.env.RT2_DISPOSABLE_STORAGE_TEST,'1','Use lab/storage/run.py');
  assert.deepEqual(await fs.readdir('/data'),[],'Expected empty disposable /data');
  const store=new Store('/data');
  let cfg=store.config();
  cfg.network.enabled=true;
  cfg.cache.maxBytes=100e6;cfg.cache.minFreeBytes=0;
  cfg.roots=[{id:'media',path:'/media/library',enabled:true}];
  cfg=store.saveConfig(cfg);
  let loc=cacheLocation(cfg);
  const pressure=new MediaStorage(store,'/data');
  await pressure.init('/data');
  // The real library.open over this test's sources.
  const library=Object.assign(Object.create(Library.prototype),{local:()=>[],
    shared:()=>network.availableItems(),remoteOriginals:()=>library.sharedLibrary?.originals?.()||[]});
  const network=new StorageNetwork(store,library,'/data');
  Object.assign(library,{network,storage:pressure});
  network.pressure=pressure;network.shaped=true;
  const sources=new Map();
  library.sharedLibrary={openSource:async(item,{signal})=>sources.get(item.id).open(signal),copies:()=>[],originals:()=>[]};
  const acquire=(item,fetcher,signal,progress)=>{
    sources.set(item.id,fetcher);
    return network.ensureOriginal(item,signal,progress);
  };
  const read=async media=>Buffer.from(await (await fetch(media.path)).arrayBuffer());
  const repo=new Repository(loc);
  network.repos.set(loc.id,repo);
  pressure.reclaim=enough=>network.reclaim(repo,enough);
  t.after(async()=>{
    const child=repo.proc;
    await network.close();
    if(child&&child.exitCode===null) {
      await Promise.race([new Promise(r=>child.once('close',r)),delay(5000)]);
      if(child.exitCode===null)child.kill('SIGKILL');
    }
    store.close();
  });
  await repo.start();
  assert.ok(repo.info,repo.error||'Kubo unavailable');

  async function seed(name,size) {
    const bytes=randomBytes(size), hash=digest(bytes);
    const cid=await repo.import(()=>Readable.from([bytes]),{size,hash});
    const media={cid,name,size,hash};
    // Record it exactly as a verified peer download.
    network.copy(media,repo);
    assert.equal(await repo.has(cid),true);
    return media;
  }
  // An import whose publication fails leaves no pin.
  const failedBytes=randomBytes(1_000_000),failedHash=digest(failedBytes);
  let failedCid;
  await assert.rejects(repo.import(()=>Readable.from([failedBytes]),{size:failedBytes.length,hash:failedHash,
    publish:cid=>{failedCid=cid;throw Error('catalog commit failed');}}),/catalog commit failed/);
  assert.ok(failedCid);
  assert.equal(await repo.has(failedCid),false);
  await repo.collectGarbage();
  // A stream that does not match its checksum is refused and unpinned.
  await assert.rejects(repo.import(()=>Readable.from([failedBytes]),{size:failedBytes.length,hash:digest(Buffer.from('other'))}),/mismatch/);
  assert.equal(await repo.has(failedCid),false);
  console.log('PASS failed publication and checksum mismatch leave no pin');
  const ordinary=await seed('offline.wav',19_410_000);
  const unknown=await seed('unknown.wav',2_000_000);
  const contribution=await seed('contribution.wav',2_000_000);
  const kept=path.join('/media','original-fixture.wav');
  const original=wav(60_000);
  await fs.writeFile(kept,original,{flag:'wx'});
  const quota=bytes=>{
    cfg=store.config();cfg.cache.maxBytes=bytes;
    cfg=store.saveConfig(cfg);loc=cacheLocation(cfg);repo.config=loc;
  };
  quota(45_000_000);
  const request=item('requested.wav',29_667_700), movie=wav(request.size);
  const needed=Math.ceil(request.size*1.15+1048576);
  await repo.capacity();
  const before={used:repo.used,available:repo.free};
  assert.ok(before.used>=ordinary.size+unknown.size+contribution.size,JSON.stringify(before));
  assert.ok(before.available<needed,JSON.stringify(before));
  assert.ok(before.available+ordinary.size+unknown.size+contribution.size>needed,JSON.stringify(before));
  console.log('Measured cache before request:',JSON.stringify(before));
  const initial=network.storageStatus();
  assert.equal(initial.cache.used,before.used);
  assert.equal(initial.cache.available,before.available);
  assert.equal(initial.cache.reclaimableBytes,ordinary.size+unknown.size+contribution.size);
  assert.equal(initial.cache.protectedBytes,0);

  // Two independent prepared consumers must both release before a pin
  // can disappear. Test real request preparation, not only lease counters.
  const descriptor={kind:'entry',cid:ordinary.cid,relative:ordinary.name,size:ordinary.size};
  const [a,b]=await Promise.all([prepareRequest(descriptor,library),prepareRequest(descriptor,library)]);
  try {
    const leased=network.storageStatus();
    assert.equal(leased.cache.reclaimableBytes,unknown.size+contribution.size);
    assert.equal(leased.cache.protectedBytes,ordinary.size);
    await assert.rejects(acquire(request,source(movie)),/The cache has no room/);
    a.release();
    await assert.rejects(acquire(request,source(movie)),/The cache has no room/);
    assert.equal(await repo.has(ordinary.cid),true);
    assert.equal(network.storageStatus().lastFailure.requested,needed);
  } finally {a.release();b.release();}
  console.log('PASS two independent preparation leases protect the real pin');

  // A garbage collection failure refuses the copy with its error.
  const collect=repo.collectGarbage;
  repo.collectGarbage=async()=>{throw Error('injected GC failure');};
  try {
    await assert.rejects(acquire(request,source(movie)),/injected GC failure/);
    assert.equal(network.transfers.jobs.size,0);
  } finally {repo.collectGarbage=collect;}
  console.log('PASS GC failure refuses the copy');

  // The next request collects what the failed one unpinned.
  const cache=await acquire(request,source(movie));
  assert.equal(digest(await read(cache)),digest(movie));
  assert.equal(await repo.has(cache.cid),true);
  assert.equal((await acquire(request,{open:()=>{throw Error('source should not be reopened');}})).cid,cache.cid);
  for(const retained of [ordinary,unknown,contribution]) {
    assert.equal(await repo.has(retained.cid),false);
    assert.ok(!network.localRows().some(x=>x.cid===retained.cid));
  }
  assert.deepEqual(await fs.readFile(kept),original);
  await repo.capacity();
  assert.ok(repo.used<=loc.maxBytes,String(repo.used));
  const measured=network.storageStatus();
  assert.equal(measured.cache.used,repo.used);
  assert.equal(measured.lastFailure,null);
  // Decode the acquired media in actual mpv without any display or speakers.
  await exec('mpv',['--no-config','--vo=null','--ao=null','--length=1','--really-quiet',cache.path],{timeout:30000});
  console.log('PASS idle copies reclaimed, requested media decoded and original intact',JSON.stringify(measured.cache));

  // Transfers run side by side: one waiting on its source does not hold up another.
  quota(120_000_000);
  const slow=gatedSource(10_000_000),slowItem=item('slow.wav',slow.bytes.length);
  const slowFile=acquire(slowItem,slow);
  await until(()=>slow.opened===1,'slow writer opened');
  const urgent=wav(1_000_000), urgentItem=item('urgent.wav',urgent.length);
  const urgentFile=await acquire(urgentItem,source(urgent));
  assert.equal(digest(await read(urgentFile)),digest(urgent));
  const writing=network.storageStatus();
  assert.deepEqual(writing.jobs.map(j=>j.name),[slowItem.name]);
  assert.ok(writing.jobs[0].bytes>=4_000_000,JSON.stringify(writing.jobs));
  slow.release();
  assert.equal(digest(await read(await slowFile)),digest(slow.bytes));
  assert.equal(network.transfers.jobs.size,0);
  console.log('PASS transfers run side by side '+JSON.stringify({jobs:writing.jobs,recent:network.storageStatus().recentTransfers.slice(0,2)}));

  // The same source is one transfer; cancelling one consumer leaves the other.
  const same=gatedSource(8_000_000),sameItem=item('same.wav',same.bytes.length);
  const controller=new AbortController();
  const first=acquire(sameItem,same,controller.signal);
  const rejected=assert.rejects(first,/first waiter cancelled/);
  await until(()=>same.opened===1,'shared writer opened');
  const second=acquire(sameItem,same);
  controller.abort(Error('first waiter cancelled'));
  await rejected;
  same.release();
  const sameFile=await second;
  assert.equal(same.opened,1);
  assert.equal(digest(await read(sameFile)),digest(same.bytes));
  console.log('PASS same-source transfer shared and independent consumer cancellation');

  const abandoned=gatedSource(9_000_000),abandonedItem=item('abandoned.wav',abandoned.bytes.length);
  const last=new AbortController();
  const pending=acquire(abandonedItem,abandoned,last.signal);
  const cancelled=assert.rejects(pending,/last waiter cancelled/);
  await until(()=>abandoned.opened===1,'abandoned writer opened');
  const completion=[...network.transfers.jobs.values()][0].done;
  last.abort(Error('last waiter cancelled'));
  await cancelled;await completion;
  assert.equal(network.transfers.jobs.size,0);
  const pins=new Set(await repo.pins());
  assert.deepEqual(pins,new Set(network.localRows().map(x=>x.cid)));
  assert.equal(network.storageStatus().recentTransfers[0].outcome,'cancelled');
  console.log('PASS final consumer cancellation stops the real writer and leaves no pin');
  // A pin left by an import that never recorded its copy goes, and only it.
  const interrupted=wav(500_000);
  const orphan=await repo.import(()=>Readable.from([interrupted]),{size:interrupted.length,hash:digest(interrupted)});
  assert.equal(await repo.has(orphan),true);
  await network.prune(repo);
  assert.equal(await repo.has(orphan),false);
  assert.ok(!network.localRows().some(x=>x.cid===orphan));
  assert.equal(await repo.has(cache.cid),true);
  console.log('PASS interrupted pin pruned without touching recorded copies');

  // Real libp2p ingress from an owner that has never imported the original.
  // Two Kubo peers share a disposable namespace here; the integrated lab
  // runs the household network with production daemons.
  const provider=new Repository({...loc,id:'fixture-provider'});
  Object.assign(provider,{port:4002,api:15002,gateway:18082,control:17778});
  provider.dir='/data/fixture-provider-ipfs';
  const file='/media/library/phase3-original.wav',peerBytes=wav(1_200_000);
  await fs.mkdir('/media/library',{recursive:true});
  await fs.writeFile(file,peerBytes);
  const stat=await fs.stat(file);
  const providerLibrary={store,storage:pressure,rows:[{root_id:cfg.roots[0].id,relative:'phase3-original.wav',name:'phase3-original.wav',
    path:file,size:stat.size,mtime:Math.trunc(stat.mtimeMs)}]};
  const providerNetwork={id:'fixture-provider',cfg:()=>({enabled:true}),shaped:true,
    localRows:()=>[],copies:()=>[],repos:new Map()};
  const providerShared=new SharedLibrary(providerNetwork,providerLibrary,store);
  try{
    await provider.start();assert.ok(provider.info,provider.error);
    await providerShared.listen();await providerShared.snapshot(provider);
    await repo.rpc('dial',{address:'/ip4/127.0.0.1/tcp/'+provider.port+'/p2p/'+provider.info.id});
    repo.info=await repo.rpc('status',{},'GET');
    const peer={node:providerNetwork.id,peer:provider.info.id,name:'Original owner',seen:Date.now()};
    network.peers.set(peer.peer,peer);
    library.rows=[];
    const receiver=new SharedLibrary(network,library,store);
    library.sharedLibrary=receiver;
    // Exercise the real versioned libp2p RPC, not only a parser mock.
    // Simulate stale metadata from a peer that changes its catalog version
    // after a compatible exchange. Previously verified local pins stay.
    const vbytes=wav(320_000),vhash=digest(vbytes);
    const vcid=await provider.import(()=>Readable.from([vbytes]),{size:vbytes.length,hash:vhash});
    const vitem={cid:vcid,name:'phase7-version-fixture.wav',size:vbytes.length,hash:vhash};
    // One catalog: the provider's original plus a cache copy it holds.
    const catalogFile=path.join(provider.dir,'rt2-catalog.json');
    const good=JSON.parse(await fs.readFile(catalogFile,'utf8'));
    good.files.push({id:digest(Buffer.from('copy')),name:vitem.name,size:vitem.size,mtime:0,cid:vcid,hash:vhash,copy:true});
    const snapshots=async version=>{
      await fs.writeFile(catalogFile,JSON.stringify({...good,version}));
      await network.pullCatalogs();
    };
    await snapshots(CATALOG_VERSION);
    assert.ok(network.availability().get(vcid)?.has(peer.node));
    assert.ok(receiver.originals().some(x=>x.name==='phase3-original.wav'));
    for(const version of [CATALOG_VERSION-1,CATALOG_VERSION+1]){
      await snapshots(version);
      assert.match(peer.error,/Invalid catalog/);
      assert.ok(!network.availability().get(vcid)?.has(peer.node));
      assert.equal(receiver.originals().length,0);
      assert.ok(await repo.has(cache.cid),'Local verified copy must survive incompatible peer metadata');
      await snapshots(CATALOG_VERSION);
      assert.ok(network.availability().get(vcid)?.has(peer.node));
      assert.equal(peer.error,null);
    }
    console.log('PASS real incompatible catalog versions revoke obsolete availability without touching local pins');
    const original=receiver.originals().find(x=>x.name==='phase3-original.wav');
    assert.ok(original,receiver.lastError);
    assert.equal(original.cid,null);
    // The private source transport uses explicit offsets for recovery. An
    // arbitrary HTTP Range header cannot initiate progressive playback.
    const sourceUrl='http://127.0.0.1:'+repo.control+'/source?'+new URLSearchParams({peer:peer.peer,id:original.id});
    const attemptedRange=await fetch(sourceUrl,{headers:{Range:'bytes=0-65535'},signal:AbortSignal.timeout(10000)});
    assert.equal(attemptedRange.status,200);
    assert.equal(Number(attemptedRange.headers.get('content-length')),peerBytes.length);
    assert.equal(digest(Buffer.from(await attemptedRange.arrayBuffer())),digest(peerBytes));
    const suffix=await fetch(sourceUrl+'&offset=65536',{signal:AbortSignal.timeout(10000)});
    assert.equal(suffix.status,200);
    assert.equal(digest(Buffer.from(await suffix.arrayBuffer())),digest(peerBytes.subarray(65536)));
    const invalid=await fetch(sourceUrl+'&offset='+peerBytes.length,{signal:AbortSignal.timeout(10000)});
    assert.equal(invalid.status,502);
    await invalid.body.cancel();
    console.log('PHASE5_SOURCE '+JSON.stringify({type:'provisional peer original',requestedRangeBytes:65536,responseStatus:200,transferredBytes:peerBytes.length,verifiedUnixFSBlocks:false}));
    const prepared=await prepareRequest({kind:'entry',relative:original.name,size:original.size,cid:null,
      prefer:'peer:'+original.node+'/'+original.id},library);
    try{
      assert.equal(digest(await read(prepared)),digest(peerBytes));
      assert.equal(await mediaFingerprint({kind:'original',size:peerBytes.length},prepared,library),digest(peerBytes));
      assert.equal(await repo.has(prepared.cid),true);
      assert.equal(await provider.has(prepared.cid),false);
      const records=browse(receiver,'phase3-original').items;
      assert.equal(records.length,1);
      assert.equal(records[0].state,'Stored here');
      assert.deepEqual(await fs.readFile(file),peerBytes);
      // Force a source reset after a real libp2p transfer has begun. The
      // receiving Kubo process must still compute the original file CID.
      good.files.find(x=>x.id===original.id).cid=prepared.cid;
      await snapshots(CATALOG_VERSION);
      const ranges=[];
      const serve=providerShared.serve.bind(providerShared);
      providerShared.serve=async(req,res)=>{
        ranges.push(req.headers.range);
        if(ranges.length===1){
          const write=res.write.bind(res);
          let sent=0;
          res.write=(chunk,...args)=>{
            if(sent>=131072){
              setTimeout(()=>res.destroy(),200);
              return false;
            }
            sent+=chunk.length;
            return write(chunk,...args);
          };
        }
        return serve(req,res);
      };
      const item={...original,cid:prepared.cid};
      const resumed=await receiver.openSource(item,{byCid:true,signal:AbortSignal.timeout(30000)});
      const cid=await repo.import(()=>resumed,{size:peerBytes.length,
        expectedCid:prepared.cid,hash:digest(peerBytes),kept:()=>true});
      assert.equal(cid,prepared.cid);
      assert.ok(receiver.lastInterruption.offset>0);
      assert.deepEqual(ranges,[undefined,'bytes='+receiver.lastInterruption.offset+'-']);
      console.log('PASS interrupted peer recovery at byte',receiver.lastInterruption.offset,'verified CID',cid);
    }finally{prepared.release();}
    console.log('PASS real peer original-before-import becomes a reusable verified pin without a file cache');
  }finally{
    providerShared.close();
    const child=provider.proc;
    provider.stop();
    if(child&&child.exitCode===null){
      await Promise.race([new Promise(r=>child.once('close',r)),delay(5000)]);
      if(child.exitCode===null)child.kill('SIGKILL');
    }
    await fs.unlink(file);
  }
});
