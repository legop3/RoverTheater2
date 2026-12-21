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
// observes the scheduler's actual abort signal, rather than a timer race.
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

test('Real Kubo pressure, leases, protected data and unified source acquisition',{timeout:300000},async t=>{
  // Fail closed if someone tries running this directly on an existing instance.
  assert.equal(process.env.RT2_DISPOSABLE_STORAGE_TEST,'1','Use lab/storage/run.py');
  assert.deepEqual(await fs.readdir('/data'),[],'Expected empty disposable /data');
  const store=new Store('/data');
  let cfg=store.config();
  cfg.network.enabled=true;cfg.network.relay=false;
  cfg.cache.maxBytes=100e6;cfg.cache.minFreeBytes=0;
  cfg=store.saveConfig(cfg);
  let loc=cacheLocation(cfg);
  const pressure=new MediaStorage(store,'/data');
  await pressure.init('/data');
  const library={local:()=>[]};
  const network=new StorageNetwork(store,library,'/data');
  Object.assign(library,{network,storage:pressure});
  network.pressure=pressure;network.shaped=true;
  const sources=new Map();
  library.sharedLibrary={openSource:async(item,{signal})=>sources.get(item.id).open(signal)};
  const acquire=(item,fetcher,signal,progress,intent)=>{
    sources.set(item.id,fetcher);
    return network.ensureOriginal(item,signal,progress,intent);
  };
  const read=async media=>Buffer.from(await (await fetch(media.path)).arrayBuffer());
  const repo=new Repository(loc,cfg.network);
  repo.storage=pressure;network.repos.set(loc.id,repo);
  pressure.reclaimReplicas=(l,n,o)=>network.reclaimPlaybackSpace(l.path,n,{repo,...o});
  t.after(async()=>{
    await pressure.close();
    const child=repo.proc;
    network.close();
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
    const a=await pressure.allocate('replica',Math.ceil(size*1.15+1048576));
    let cid;
    try {
      cid=await repo.import(null,{size,hash,open:()=>Readable.from([bytes]),
        progress:a.release.trackProgress});
      const media={cid,name,size,hash};
      // Record provenance exactly as for a verified peer download. Remove
      // its advertisement afterwards: there is no local original or live peer.
      network.remember(media);
      store.db.prepare('INSERT INTO catalog_providers VALUES(?,?,?)')
        .run('offline-fixture',cid,Date.now());
      network.copy(media,repo);
      store.db.prepare('DELETE FROM catalog_providers WHERE cid=?').run(cid);
      assert.equal(await repo.has(cid),true);
      return media;
    } finally {a.release();}
  }
  // The same real adapter must not leave a recursive pin if publication fails.
  const failedBytes=randomBytes(1_000_000),failedHash=digest(failedBytes);
  let failedCid;
  const failedAllocation=await pressure.allocate('replica',3_000_000);
  try{
    await assert.rejects(repo.import(null,{size:failedBytes.length,hash:failedHash,
      open:()=>Readable.from([failedBytes]),publish:cid=>{failedCid=cid;throw Error('catalog commit failed');}}),/catalog commit failed/);
    assert.ok(failedCid);
    assert.equal(await repo.has(failedCid),false);
    await repo.cleanupUnpinned();
  }finally{failedAllocation.release();}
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
  const before=await pressure.inspectLocation(loc);
  assert.ok(before.available<request.size,JSON.stringify(before));
  assert.ok(before.available+ordinary.size>request.size,JSON.stringify(before));
  console.log('Measured pressure before request:',JSON.stringify(before));
  const initial=pressure.operatorStatus(network.storageEstimates());
  assert.equal(initial.summary.used,before.used);
  assert.equal(initial.summary.available,before.available);
  assert.equal(initial.summary.reclaimableBytes,ordinary.size+unknown.size+contribution.size);
  assert.equal(initial.summary.protectedBytes,0);
  assert.equal(initial.summary.protectedBytes+initial.summary.reclaimableBytes+initial.summary.unclassifiedBytes,before.used);

  // Two independent prepared consumers must both release before a pin
  // can disappear. Test real request preparation, not only lease counters.
  const descriptor={kind:'shared',cid:ordinary.cid,relative:ordinary.name,size:ordinary.size};
  const [a,b]=await Promise.all([prepareRequest(descriptor,library),prepareRequest(descriptor,library)]);
  try {
    await delay(5100); // allow the existing short recent-use grace to expire
    const leased=pressure.operatorStatus(network.storageEstimates());
    assert.equal(leased.summary.reclaimableBytes,unknown.size+contribution.size);
    assert.equal(leased.locations[0].activeReaders,2);
    await assert.rejects(acquire(request,source(movie)),/retained\/protected bytes/);
    a.release();
    await assert.rejects(acquire(request,source(movie)),/retained\/protected bytes/);
    assert.equal(await repo.has(ordinary.cid),true);
  } finally {a.release();b.release();}
  console.log('PASS two independent preparation leases protect the real pin');

  // Inject failure before mutation. Admission must not report free space
  // that Kubo has not actually reclaimed.
  const cleanup=repo.cleanupUnpinned;
  repo.cleanupUnpinned=async()=>{throw Error('injected GC failure');};
  try {
    await assert.rejects(acquire(request,source(movie)),/injected GC failure/);
    assert.equal(await repo.has(ordinary.cid),true);
    assert.equal(pressure.reservations.size,0);
  } finally {repo.cleanupUnpinned=cleanup;}
  console.log('PASS GC failure prevents admission and leaves the pin intact');

  const cache=await acquire(request,source(movie));
  assert.equal(digest(await read(cache)),digest(movie));
  assert.equal(await repo.has(cache.cid),true);
  assert.equal((await acquire(request,{open:()=>{throw Error('source should not be reopened');}})).cid,cache.cid);
  assert.equal(await repo.has(ordinary.cid),false);
  assert.ok(!network.localRows().some(x=>x.cid===ordinary.cid));
  for(const retained of [unknown,contribution]) {
    assert.equal(await repo.has(retained.cid),false);
    assert.ok(!network.localRows().some(x=>x.cid===retained.cid));
  }
  assert.deepEqual(await fs.readFile(kept),original);
  const after=await pressure.inspectLocation(loc);
  assert.ok(after.used<=loc.maxBytes,JSON.stringify(after));
  assert.equal(after.reserved,0);
  const measured=pressure.operatorStatus(network.storageEstimates());
  assert.equal(measured.summary.used,after.used);
  assert.equal(measured.summary.available,after.available);
  assert.equal(measured.summary.reserved,0);
  assert.equal(measured.lastFailure,null);
  // Decode the acquired media in actual mpv without any display or speakers.
  await exec('mpv',['--no-config','--vo=null','--ao=null','--length=1','--really-quiet',cache.path],{timeout:30000});
  console.log('PASS offline replica reclaimed, requested media decoded, idle copies reclaimed and original intact',JSON.stringify(after));

  quota(120_000_000);
  const slow=gatedSource(10_000_000),slowItem=item('speculative.wav',slow.bytes.length);
  const baseline=await pressure.inspectLocation(loc);
  const speculative=acquire(slowItem,slow,undefined,()=>{},'prefetch');
  const preempted=assert.rejects(speculative,/preempted/);
  const progress=await until(async()=>{
    const s=await pressure.inspectLocation(loc);
    return s.replica>baseline.replica+1_000_000&&s.reserved<12_548_576?s:null;
  },'four MB of real staging writes');
  // Kubo may write metadata and flush blocks asynchronously; the measured
  // reservation must credit some bytes but retain the unreceived tail.
  assert.ok(progress.reserved>=8_548_576,JSON.stringify(progress));
  assert.ok(progress.reserved<12_548_576,JSON.stringify(progress));
  const writing=pressure.operatorStatus(network.storageEstimates());
  assert.equal(writing.jobs[0].name,slowItem.name);
  assert.equal(writing.jobs[0].priority,'prefetch');
  assert.equal(writing.summary.reserved,progress.reserved);
  assert.equal(writing.summary.reclaimableBytes,0,'repository mutation excludes reclamation');
  console.log('PHASE6_STATUS '+JSON.stringify({before:initial.summary,leased:initial.locations[0].activeReaders,after:measured.summary,writing:writing.summary,jobs:writing.jobs}));
  const urgent=wav(1_000_000), urgentItem=item('urgent.wav',urgent.length);
  const urgentFile=await acquire(urgentItem,source(urgent));
  await preempted;
  assert.equal(digest(await read(urgentFile)),digest(urgent));
  assert.equal(pressure.reservations.size,0);
  assert.equal((await pressure.inspectLocation(loc)).cache,undefined);
  console.log('PASS real partial writes counted once; foreground preemption cleaned staging and reservation');

  // Coalesce the same physical transfer, promote it, then cancel only one
  // consumer. The other must receive the original acquisition.
  const same=gatedSource(8_000_000),sameItem=item('same.wav',same.bytes.length);
  const controller=new AbortController();
  const first=acquire(sameItem,same,controller.signal,()=>{},'prefetch');
  const rejected=assert.rejects(first,/first waiter cancelled/);
  await until(()=>same.opened===1,'shared writer opened');
  const second=acquire(sameItem,same,undefined,()=>{},'playback');
  assert.equal(pressure.scheduler.priority(pressure.scheduler.active),4);
  controller.abort(Error('first waiter cancelled'));
  await rejected;
  same.release();
  const sameFile=await second;
  assert.equal(same.opened,1);
  assert.equal(digest(await read(sameFile)),digest(same.bytes));
  console.log('PASS same-source transfer promotion and independent consumer cancellation');

  const abandoned=gatedSource(9_000_000),abandonedItem=item('abandoned.wav',abandoned.bytes.length);
  const last=new AbortController();
  const pending=acquire(abandonedItem,abandoned,last.signal);
  const cancelled=assert.rejects(pending,/last waiter cancelled/);
  await until(()=>abandoned.opened===1,'abandoned writer opened');
  const completion=pressure.scheduler.active.completion;
  last.abort(Error('last waiter cancelled'));
  await cancelled;await completion;
  assert.equal(pressure.scheduler.jobs.size,0);
  assert.equal(pressure.reservations.size,0);
  assert.equal(network.transfer,null);
  assert.equal((await pressure.inspectLocation(loc)).cache,undefined);
  console.log('PASS final consumer cancellation drains the real writer and removes partial blocks');
  // Simulate termination after pin creation and before catalog publication.
  const interrupted=wav(500_000);
  const orphan=await repo.import(null,{size:interrupted.length,hash:digest(interrupted),open:()=>Readable.from([interrupted])});
  network.publication(repo,()=>{}).begin(orphan);
  await network.recoverPublications(repo);
  assert.equal(await repo.has(orphan),false);
  assert.equal(store.db.prepare('SELECT count(*) n FROM catalog_pending_pins').get().n,0);
  assert.ok(!network.localRows().some(x=>x.cid===orphan));
  assert.equal(await repo.has(cache.cid),true);
  console.log('PASS journaled interrupted pin recovered without touching committed copies');

  // Real libp2p ingress from an owner that has never imported the original.
  // Two Kubo peers share a disposable namespace here; the integrated lab
  // independently exercises the NAT/relay topology and production daemons.
  const provider=new Repository({...loc,id:'fixture-provider'},cfg.network);
  Object.assign(provider,{port:4002,api:15002,gateway:18082,control:17778});
  provider.dir='/data/fixture-provider-ipfs';provider.storage=pressure;
  const file='/media/phase3-original.wav',peerBytes=wav(1_200_000);
  await fs.writeFile(file,peerBytes);
  const stat=await fs.stat(file);
  const providerLibrary={store,storage:pressure,rows:[{root_id:cfg.roots[0].id,relative:'phase3-original.wav',name:'phase3-original.wav',
    path:file,size:stat.size,mtime:Math.trunc(stat.mtimeMs)}]};
  const providerNetwork={id:'fixture-provider',cfg:()=>({enabled:true}),shaped:true,
    localRows:()=>[],repos:new Map()};
  const providerShared=new SharedLibrary(providerNetwork,providerLibrary,store,{storage:pressure});
  try{
    await provider.start();assert.ok(provider.info,provider.error);
    await providerShared.listen();await providerShared.snapshot(provider);
    await repo.rpc('dial',{address:'/ip4/127.0.0.1/tcp/'+provider.port+'/p2p/'+provider.info.id});
    repo.info=await repo.rpc('status',{},'GET');
    const peer={node:providerNetwork.id,peer:provider.info.id,name:'Original owner',seen:Date.now()};
    network.peers.set(peer.peer,peer);
    library.rows=[];
    const receiver=new SharedLibrary(network,library,store,{storage:pressure});
    library.sharedLibrary=receiver;
    // Exercise the real versioned libp2p RPC, not only a parser mock.
    // Simulate stale metadata from a peer that changes its catalog version
    // after a compatible exchange. Previously verified local pins stay.
    const vbytes=wav(320_000),vhash=digest(vbytes);
    const vcid=await provider.import(null,{size:vbytes.length,hash:vhash,open:()=>Readable.from([vbytes])});
    const vitem={cid:vcid,name:'phase7-version-fixture.wav',size:vbytes.length,hash:vhash};
    const catalogFile=path.join(provider.dir,'rt2-catalog.json');
    const libraryFile=path.join(provider.dir,'rt2-library.json');
    const goodLibrary=JSON.parse(await fs.readFile(libraryFile,'utf8'));
    const snapshots=async version=>{
      await fs.writeFile(catalogFile,JSON.stringify({version,items:[vitem]}));
      await fs.writeFile(libraryFile,JSON.stringify({...goodLibrary,version}));
      await network.pullCatalogs();
    };
    await snapshots(CATALOG_VERSION);
    assert.ok(network.availability().get(vcid)?.has(peer.node));
    assert.ok(receiver.originals().some(x=>x.name==='phase3-original.wav'));
    for(const version of [CATALOG_VERSION-1,CATALOG_VERSION+1]){
      await snapshots(version);
      assert.match(peer.error,/Incompatible replica catalog protocol/);
      assert.match(receiver.lastError,/Incompatible shared library protocol/);
      assert.ok(!network.availability().get(vcid)?.has(peer.node));
      assert.equal(receiver.originals().length,0);
      assert.ok(await repo.has(cache.cid),'Local verified copy must survive incompatible peer metadata');
      await snapshots(CATALOG_VERSION);
      assert.ok(network.availability().get(vcid)?.has(peer.node));
      assert.equal(peer.error,null);
      assert.equal(receiver.lastError,null);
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
    assert.equal((await pressure.inspectLocation(loc)).cache,undefined);
    console.log('PHASE5_SOURCE '+JSON.stringify({type:'provisional peer original',requestedRangeBytes:65536,responseStatus:200,transferredBytes:peerBytes.length,verifiedUnixFSBlocks:false}));
    const prepared=await prepareRequest({...original,kind:'original',relative:original.name},library);
    try{
      assert.equal(digest(await read(prepared)),digest(peerBytes));
      assert.equal(await mediaFingerprint({kind:'original',size:peerBytes.length},prepared,library),digest(peerBytes));
      assert.equal(await repo.has(prepared.cid),true);
      assert.equal(await provider.has(prepared.cid),false);
      assert.equal((await pressure.inspectLocation(loc)).cache,undefined);
      const records=browse(receiver,'phase3-original').items;
      assert.equal(records.length,1);
      assert.equal(records[0].state,'Stored here');
      assert.deepEqual(await fs.readFile(file),peerBytes);
      // Force a source reset after a real libp2p transfer has begun. The
      // receiving Kubo process must still compute the original file CID.
      goodLibrary.sources.find(x=>x.id===original.id).cid=prepared.cid;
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
      const cid=await repo.addStream(resumed,{onlyHash:true,size:peerBytes.length,
        expectedCid:prepared.cid,hash:digest(peerBytes)});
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
