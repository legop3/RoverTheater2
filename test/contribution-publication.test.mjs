import test from 'node:test';
import assert from 'node:assert/strict';
import {defaultConfig,validateConfig} from '../server/config.mjs';
import {safePublicationName} from '../server/storage/library.mjs';
import {MediaStorage} from '../server/cache/media-storage.mjs';

test('published filename is bounded and preserves extension and collision identity',()=>{
  const name=safePublicationName('a'.repeat(200)+'😀'.repeat(20)+'.mp4','abcdef123456-aaaa-bbbb-cccc-dddddddddddd',true);
  assert.ok(Buffer.byteLength(name)<=240);
  assert.ok(name.endsWith(' [abcdef123456].mp4'));
  assert.equal(safePublicationName('CON.mp4','x'),'_CON.mp4');
});

test('destination reservation is physical-only and keeps the cache disk reserve',async()=>{
  const c=defaultConfig();c.cache.minFreeBytes=20e6;
  const manager=new MediaStorage({config:()=>c},'/tmp');
  const loc=manager.location();
  manager.measureOne=async l=>manager.observations.set(l.id,{online:true,identity:manager.identity(l),device:123,free:50e6,capacity:100e6,used:0,replica:0,cache:0,contributions:0,other:0});
  const a=await manager.reservePublication(async()=>({device:123,free:50e6}),10e6);
  try{
    assert.equal(manager.state(loc).reserved,0);
    assert.equal(manager.state(loc).diskReserved,10e6+4096);
    assert.equal(a.minimum,20e6);
    await assert.rejects(manager.reservePublication(async()=>({device:123,free:50e6}),25e6),/Insufficient free space/);
  }finally{a.release();}
  assert.equal(manager.state(loc).diskReserved,0);
});

test('a library has no write switch', () => {
  const config = defaultConfig();
  config.roots = [{ id: 'films', path: '/media/films', mount: '', enabled: true, writable: false }];
  assert.equal('writable' in validateConfig(config).roots[0], false, 'a writable setting is not kept');
});

test('a file kept beside the cache takes room without blocking the cache writer',async()=>{
  const c=defaultConfig();c.cache.minFreeBytes=0;
  const manager=new MediaStorage({config:()=>c},'/tmp');
  manager.measureOne=async l=>manager.observations.set(l.id,{online:true,identity:manager.identity(l),device:123,free:50e6,capacity:100e6,used:0,replica:0,cache:0,contributions:0,other:0});
  // A file playing while it downloads, then the verified copy of it.
  const partial=await manager.allocate(10e6,{priority:'playback',mutation:false});
  const copy=await manager.allocate(10e6,{priority:'background'});
  await assert.rejects(manager.allocate(1e6,{priority:'background'}),/active writer/);
  copy.release();partial.release();
});
