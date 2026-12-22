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
  const manager=new MediaStorage({config:()=>c},'/tmp',{stat:async()=>({dev:123})});
  const a=await manager.reservePublication(async()=>({device:123,free:50e6}),10e6);
  try{
    assert.equal(a.minimum,20e6);
    await assert.rejects(manager.reservePublication(async()=>({device:123,free:50e6}),25e6),/Insufficient free space/);
  }finally{a.release();}
  (await manager.reservePublication(async()=>({device:123,free:50e6}),25e6)).release();
});

test('a library has no write switch', () => {
  const config = defaultConfig();
  config.roots = [{ id: 'films', path: '/media/films', mount: '', enabled: true, writable: false }];
  assert.equal('writable' in validateConfig(config).roots[0], false, 'a writable setting is not kept');
});
