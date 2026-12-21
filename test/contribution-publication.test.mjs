import test from 'node:test';
import assert from 'node:assert/strict';
import {defaultConfig,validateConfig} from '../server/config.mjs';
import {safePublicationName} from '../server/storage/library.mjs';
import {MediaStorage} from '../server/cache/media-storage.mjs';

test('contribution folders are opt-in and need a library that supports safe writes',()=>{
  const c=defaultConfig();
  assert.deepEqual(validateConfig(c).folders,[]);
  c.roots=[{id:'dav',enabled:true,remote:{protocol:'webdav',url:'https://nas.example/',folder:'Movies'}}];
  c.folders=[{path:'',contributions:'files'}];
  assert.throws(()=>validateConfig(c),/No writable library/);
  c.roots=[];
  assert.throws(()=>validateConfig(c),/No writable library/,'a removed library never silently falls back');
});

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

test('a contribution folder resolves to exactly one writable library at the deepest mount', () => {
  const config = defaultConfig();
  const [root] = config.roots;
  root.path = '/media/a';
  assert.equal(validateConfig(config).roots[0].writable, false);
  config.folders = [{ path: 'Movies/Action', contributions: 'folders' }];
  assert.throws(() => validateConfig(config), /No writable library/);
  root.writable = true;
  assert.deepEqual(validateConfig(config).folders, [{ path: 'Movies/Action', contributions: 'folders' }]);
  config.roots.push({ id: 'second', path: '/media/b', mount: '', enabled: true, writable: true });
  assert.throws(() => validateConfig(config), /Several writable/);
  config.roots[1] = { id: 'movies', path: '/media/b', mount: 'Movies', enabled: true, writable: false };
  assert.throws(() => validateConfig(config), /No writable library is mounted at Movies\/Action/);
  root.writable = 'true';
  assert.throws(() => validateConfig(config), /Expected boolean/);
});
