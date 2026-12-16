import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { MediaStorage } from '../server/media-storage.mjs';
import { defaultConfig, validateConfig } from '../server/config.mjs';

test('one byte budget covers all media roles and concurrent reservations',async(t)=>{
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
  assert.equal((await storage.inspectLocation(c.storage[0])).available,5e6);
  const a=await storage.allocate('cache',4e6);
  await assert.rejects(storage.allocate('contributions',2e6),/No writable location/);
  a.release();
  const b=await storage.allocate('contributions',2e6);
  b.release();
});
test('configuration exposes no independent cache or contribution capacity limits',()=>{
  const c=validateConfig(defaultConfig());
  assert.equal(c.nasCacheGB,undefined);
  assert.equal(c.network.stores,undefined);
  assert.equal(c.contributions.capacityGB,undefined);
  assert.equal(c.storage.length,1);
});
