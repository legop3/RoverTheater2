import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { MediaStorage } from '../server/cache/media-storage.mjs';
import { defaultConfig, validateConfig, cacheLocation } from '../server/config.mjs';

test('configuration has one cache and no other capacity limits',()=>{
  const c=validateConfig(defaultConfig());
  assert.equal(c.nasCacheGB,undefined);
  assert.equal(c.storage,undefined);
  assert.equal(c.contributions.capacityGB,undefined);
  assert.deepEqual(cacheLocation(c),{id:'cache',enabled:true,path:'/data/storage',maxBytes:45e9,minFreeBytes:1e9});
});

test('application writes on the cache drive keep its free-space reserve',async(t)=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'rt2-reserve-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const c=defaultConfig();
  c.cache.minFreeBytes=40e6;
  let device=123;
  const manager=new MediaStorage({config:()=>c},dir,{stat:async()=>({dev:device}),
    statfs:async()=>({bavail:100e6,bsize:1,blocks:200e6})});
  await manager.init(dir);
  const release=await manager.reserve(path.join(dir,'updates'),50e6);
  await assert.rejects(manager.reserve(path.join(dir,'updates'),11e6),/Insufficient disk space/);
  release();
  await assert.rejects(manager.reserve('/elsewhere',1),/Invalid application storage reservation/);
  // The cache on another drive leaves this one alone.
  device=7;
  (await manager.reserve(path.join(dir,"updates"),90e6))();
});

test('a library write on the cache drive reclaims idle copies before refusing',async()=>{
  const c=defaultConfig();c.cache.minFreeBytes=20e6;
  const manager=new MediaStorage({config:()=>c},'/tmp',{stat:async()=>({dev:123})});
  let free=30e6;
  const calls=[];
  manager.reclaim=async(enough)=>{calls.push(free);free+=20e6;await enough();};
  const a=await manager.reservePublication(async()=>({device:123,free}),15e6);
  assert.deepEqual(calls,[30e6]);
  assert.equal(a.minimum,20e6);
  // Another drive is not the cache's: no reserve and nothing reclaimed.
  const b=await manager.reservePublication(async()=>({device:9,free:20e6}),10e6);
  assert.equal(b.minimum,0);
  assert.equal(calls.length,1);
  b.release();
  manager.reclaim=async()=>{};
  await assert.rejects(manager.reservePublication(async()=>({device:123,free}),60e6),/Insufficient free space/);
  a.release();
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
