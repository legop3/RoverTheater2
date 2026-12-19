import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { MediaStorage } from '../server/media-storage.mjs';
import { defaultConfig, validateConfig } from '../server/config.mjs';

test('only replica writes consume the cache allocation',async(t)=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'rt2-storage-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const c=defaultConfig();
  c.storage[0].maxBytes=15e6;
  c.storage[0].minFreeBytes=2e6;
  assert.equal(validateConfig(c).storage[0].maxBytes,15e6);
  const storage=new MediaStorage({config:()=>c},dir,{
    measure:async(p)=>p.endsWith('storage')?6e6:p.endsWith('contributions')?3e6:1e6,
    statfs:async()=>({bavail:100e6,bsize:1,blocks:200e6}),
  });
  await storage.init(dir);
  assert.equal((await storage.inspectLocation(c.storage[0])).available,9e6);
  const a=await storage.allocate('replica',5e6);
  await assert.rejects(storage.allocate('replica',5e6),/No writable location/);
  a.release();
  await assert.rejects(storage.allocate('contributions',2e6),/Unknown storage role/);
  const b=await storage.allocate('replica',2e6);
  b.release();
});
test('configuration exposes no independent cache or contribution capacity limits',()=>{
  const c=validateConfig(defaultConfig());
  assert.equal(c.nasCacheGB,undefined);
  assert.equal(c.network.stores,undefined);
  assert.equal(c.contributions.capacityGB,undefined);
  assert.equal(c.storage.length,1);
});

test('the strictest reserve and simultaneous writes apply to every location sharing a physical device',async(t)=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'rt2-shared-volume-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const c=defaultConfig();
  const a=c.storage[0];a.maxBytes=100e6;a.minFreeBytes=10e6;
  const b={id:'host',slot:1,type:'remote',remote:{protocol:'host',folder:'/Storage',mount:'/'},enabled:true,maxBytes:100e6,minFreeBytes:40e6};
  c.storage.push(b);
  const manager=new MediaStorage({config:()=>c},dir,{measure:async()=>0,
    stat:async()=>({dev:123}),statfs:async()=>({bavail:100e6,bsize:1,blocks:200e6})});
  manager.remote={inspect:async()=>({device:123,free:100e6,capacity:200e6,used:0,cache:0,replica:0,contributions:0,other:0})};
  await manager.refreshLocations();
  assert.equal(manager.state(a).available,60e6);
  assert.equal(manager.state(b).available,60e6);
  const release=await manager.reserveLocation(a,50e6);
  assert.equal(manager.state(b).available,10e6);
  await assert.rejects(manager.reserveLocation(b,11e6),/Insufficient/);
  release();
  assert.equal(manager.state(b).available,60e6);
  b.enabled=false;
  assert.equal(manager.state(a).available,90e6);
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
  await storage.inspectLocation(c.storage[0]);
  assert.equal(await fs.readFile(part,'utf8'),'test');
  assert.equal(await fs.readFile(original,'utf8'),'test');
  assert.equal(await fs.readFile(unrelated,'utf8'),'test');
});

test('physical pressure can reclaim disposable media from a sibling location',async(t)=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'rt2-sibling-reclaim-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const c=defaultConfig(),a=c.storage[0];
  a.maxBytes=100e6;a.minFreeBytes=20e6;
  const b={id:'host',slot:1,type:'remote',enabled:true,remote:{protocol:'host',folder:'/disk',mount:'/'},maxBytes:100e6,minFreeBytes:20e6};
  c.storage.push(b);
  let free=25e6;
  const manager=new MediaStorage({config:()=>c},dir,{measure:async()=>0,
    stat:async()=>({dev:321}),statfs:async()=>({bavail:free,blocks:200e6,bsize:1})});
  manager.remote={inspect:async()=>({device:321,free,capacity:200e6,used:30e6,cache:0,replica:30e6,contributions:0})};
  const reclaimed=[];
  manager.reclaimReplicas=async(loc,_size,{enough})=>{
    reclaimed.push(loc.id);
    if(loc.id===b.id)free+=30e6;
    await enough();
  };
  await manager.refreshLocations();
  await manager.makeRoom(a,25e6);
  assert.deepEqual(reclaimed,[a.id,b.id]);
  assert.equal((await manager.inspectLocation(a)).available,35e6);
});

test('leases are reference counted and exclusion prevents readers racing removal',()=>{
 const manager=new MediaStorage({config:()=>({storage:[]})},'/tmp');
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
 const c=defaultConfig(),loc=c.storage[0];loc.maxBytes=15e6;loc.minFreeBytes=0;
 const manager=new MediaStorage({config:()=>c},dir,{
   measure:async p=>(await fs.stat(path.join(p,'blocks')).catch(()=>({size:0}))).size,
   statfs:async()=>({bavail:100e6,bsize:1,blocks:200e6}),
 });
 const a=await manager.allocate('replica',10e6);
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
 const c=defaultConfig(),loc=c.storage[0];loc.maxBytes=5e6;loc.minFreeBytes=0;
 const manager=new MediaStorage({config:()=>c},dir);
 const retired=path.join(dir,'nas-cache');
 await fs.mkdir(retired,{recursive:true});
 const file=path.join(retired,'a'.repeat(64)+'.mp4'),stage=path.join(retired,'b'.repeat(64)+'.mp4.part');
 await fs.writeFile(file,Buffer.alloc(3e6));await fs.writeFile(stage,'unrecognized');
 assert.equal(manager.paths(loc).cache,undefined);
 const a=await manager.allocate('replica',4e6);
 try{
   assert.equal((await fs.stat(file)).size,3e6);
   assert.equal(await fs.readFile(stage,'utf8'),'unrecognized');
 }finally{a.release();}
});

test('operator failure includes enabled but unavailable media repository, and clears on successful admission',async(t)=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'rt2-storage-diagnostics-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 const c=defaultConfig(),loc=c.storage[0];loc.maxBytes=10e6;loc.minFreeBytes=0;
 const manager=new MediaStorage({config:()=>c},dir,{measure:async()=>0,statfs:async()=>({bavail:100e6,bsize:1,blocks:200e6})});
 await assert.rejects(manager.allocate('replica',1e6,{eligible:new Set()}),/Media repository unavailable/);
 const failure=manager.operatorStatus().lastFailure;
 assert.equal(failure.requested,1e6);assert.equal(failure.locations[0].location,loc.id);
 assert.equal(failure.locations[0].reason,'Media repository unavailable');
 const allocation=await manager.allocate('replica',1e6);
 try{assert.equal(manager.operatorStatus().lastFailure,null);}
 finally{allocation.release();}
});
