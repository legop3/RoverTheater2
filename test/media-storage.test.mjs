import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { MediaStorage } from '../server/cache/media-storage.mjs';
import { defaultConfig, validateConfig, cacheLocation } from '../server/config.mjs';

test('admission: copies fit inside the cache allocation',async(t)=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'rt2-storage-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const c=defaultConfig();
  c.cache.maxBytes=15e6;
  c.cache.minFreeBytes=2e6;
  assert.equal(validateConfig(c).cache.maxBytes,15e6);
  const storage=new MediaStorage({config:()=>c},dir,{
    measure:async()=>6e6,
    statfs:async()=>({bavail:100e6,bsize:1,blocks:200e6}),
  });
  await storage.init(dir);
  assert.equal((await storage.inspectLocation(storage.location())).available,9e6);
  const a=await storage.allocate(5e6);
  await assert.rejects(storage.allocate(5e6),/The cache has no room for 5.0 MB/);
  a.release();
  const b=await storage.allocate(2e6);
  b.release();
});
test('configuration has one cache and no other capacity limits',()=>{
  const c=validateConfig(defaultConfig());
  assert.equal(c.nasCacheGB,undefined);
  assert.equal(c.storage,undefined);
  assert.equal(c.contributions.capacityGB,undefined);
  assert.deepEqual(cacheLocation(c),{id:'cache',enabled:true,path:'/data/storage',maxBytes:45e9,minFreeBytes:1e9});
});

test('reserve: the free-space reserve and other writes on the disk limit the cache',async(t)=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'rt2-reserve-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const c=defaultConfig();
  c.cache.maxBytes=100e6;c.cache.minFreeBytes=40e6;
  const manager=new MediaStorage({config:()=>c},dir,{measure:async()=>0,
    stat:async()=>({dev:123}),statfs:async()=>({bavail:100e6,bsize:1,blocks:200e6})});
  await manager.refreshLocations();
  const loc=manager.location();
  assert.equal(manager.state(loc).available,60e6);
  // An application write on the same disk takes from the same free space.
  const release=await manager.reserve(path.join(dir,'updates'),50e6);
  assert.equal(manager.state(loc).available,10e6);
  await assert.rejects(manager.allocate(11e6),/physical reserve/);
  release();
  assert.equal(manager.state(loc).available,60e6);
  // The allocation is the other limit.
  c.cache.minFreeBytes=0;c.cache.maxBytes=30e6;
  assert.equal(manager.state(manager.location()).available,30e6);
});

test('first cache use leaves unknown files outside its namespace untouched',async(t)=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'rt2-storage-recovery-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const c=defaultConfig(),store={config:()=>c};
  const storage=new MediaStorage(store,dir);
  const unowned=path.join(dir,'contributions');
  await fs.mkdir(unowned,{recursive:true});
  const part=path.join(unowned,'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.part');
  const original=path.join(unowned,'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.media');
  const unrelated=path.join(unowned,'unrelated.part');
  for(const file of [part,original,unrelated])await fs.writeFile(file,'test');
  await storage.inspectLocation(storage.location());
  assert.equal(await fs.readFile(part,'utf8'),'test');
  assert.equal(await fs.readFile(original,'utf8'),'test');
  assert.equal(await fs.readFile(unrelated,'utf8'),'test');
});

test('reclaim: a full cache frees idle copies before refusing a copy',async(t)=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'rt2-reclaim-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const c=defaultConfig();
  c.cache.maxBytes=100e6;c.cache.minFreeBytes=20e6;
  let free=25e6,used=30e6;
  const manager=new MediaStorage({config:()=>c},dir,{measure:async()=>used,
    stat:async()=>({dev:321}),statfs:async()=>({bavail:free,blocks:200e6,bsize:1})});
  const calls=[];
  manager.reclaimReplicas=async(loc,size,{enough,foreground})=>{
    calls.push({id:loc.id,size,foreground});
    free+=used;used=0;
    await enough();
  };
  const a=await manager.allocate(25e6);
  assert.deepEqual(calls,[{id:'cache',size:25e6,foreground:true}]);
  assert.equal(manager.state(manager.location()).available,10e6);
  a.release();
  // Nothing left to free: the copy is refused and the failure is recorded.
  await assert.rejects(manager.allocate(60e6),/The cache has no room for 60.0 MB/);
  assert.equal(calls.length,2);
  assert.equal(manager.operatorStatus().lastFailure.requested,60e6);
  // Background work reclaims as background.
  (await manager.allocate(1e6,{priority:'replication'})).release();
  assert.equal(manager.operatorStatus().lastFailure,null);
});

test('leases are reference counted and exclusion prevents readers racing removal',()=>{
 const manager=new MediaStorage({config:()=>defaultConfig()},'/tmp');
 const first=manager.acquireLease('copy'),second=manager.acquireLease('copy');
 assert.equal(manager.beginRemoval('copy'),null);
 first();first();
 assert.equal(manager.leased('copy'),true);
 assert.equal(manager.beginRemoval('copy'),null);
 second();
 const finish=manager.beginRemoval('copy');
 assert.equal(typeof finish,'function');
 assert.throws(()=>manager.acquireLease('copy'),/being reclaimed/);
 finish();
 const release=manager.acquireLease('copy');release();
});
test('observed staging progress is not charged a second time against the quota',async(t)=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'rt2-reservation-progress-'));
 t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 const c=defaultConfig();c.cache.maxBytes=15e6;c.cache.minFreeBytes=0;
 const manager=new MediaStorage({config:()=>c},dir,{
   measure:async p=>(await fs.stat(path.join(p,'blocks')).catch(()=>({size:0}))).size,
   statfs:async()=>({bavail:100e6,bsize:1,blocks:200e6}),
 });
 const loc=manager.location();
 const a=await manager.allocate(10e6);
 const repo=manager.paths(loc).replica;
 await fs.mkdir(repo,{recursive:true});
 await fs.writeFile(path.join(repo,'blocks'),Buffer.alloc(4e6));
 a.release.trackProgress(4e6);
 await manager.refreshLocations();
 assert.equal(manager.state(loc).used,4e6);
 assert.equal(manager.state(loc).reserved,6e6);
 assert.equal(manager.state(loc).quotaHeadroom,5e6);
 a.release();
});

test('retired cache paths are not accessed, indexed, allocated or reclaimed',async(t)=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'rt2-retired-cache-'));
 t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 const c=defaultConfig();c.cache.maxBytes=5e6;c.cache.minFreeBytes=0;
 const manager=new MediaStorage({config:()=>c},dir);
 const loc=manager.location();
 const retired=path.join(dir,'nas-cache');
 await fs.mkdir(retired,{recursive:true});
 const file=path.join(retired,'a'.repeat(64)+'.mp4'),stage=path.join(retired,'b'.repeat(64)+'.mp4.part');
 await fs.writeFile(file,Buffer.alloc(3e6));await fs.writeFile(stage,'unrecognized');
 assert.equal(manager.paths(loc).cache,undefined);
 const a=await manager.allocate(4e6);
 try{
   assert.equal((await fs.stat(file)).size,3e6);
   assert.equal(await fs.readFile(stage,'utf8'),'unrecognized');
 }finally{a.release();}
});

test('an offline cache refuses copies with its error, and the failure clears on success',async(t)=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'rt2-storage-diagnostics-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 const c=defaultConfig();c.cache.maxBytes=10e6;c.cache.minFreeBytes=0;
 let offline=true;
 const manager=new MediaStorage({config:()=>c},dir,{measure:async()=>0,
   statfs:async()=>{if(offline)throw Error('Drive missing');return {bavail:100e6,bsize:1,blocks:200e6};}});
 await assert.rejects(manager.allocate(1e6),/offline location/);
 const failure=manager.operatorStatus().lastFailure;
 assert.equal(failure.requested,1e6);assert.equal(failure.details.location,'cache');
 assert.match(manager.operatorStatus().cache.error,/Drive missing/);
 offline=false;
 const allocation=await manager.allocate(1e6);
 try{assert.equal(manager.operatorStatus().lastFailure,null);}
 finally{allocation.release();}
});
