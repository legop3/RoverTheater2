import test from 'node:test';
import assert from 'node:assert/strict';
import {defaultConfig,validateConfig} from '../server/config.mjs';
import {safePublicationName} from '../server/library-filesystem.mjs';
import {MediaStorage} from '../server/media-storage.mjs';

test('contribution destination is opt-in and unsupported native roots are rejected',()=>{
  const c=defaultConfig();
  assert.equal(validateConfig(c).contributions.destinationRoot,'');
  c.roots=[{id:'dav',type:'remote',enabled:true,remote:{protocol:'webdav',url:'https://nas.example/',folder:'Movies'}}];
  c.contributions.destinationRoot='dav';
  assert.throws(()=>validateConfig(c),/safe contribution publication/);
  c.roots=[];
  assert.equal(validateConfig(c).contributions.destinationRoot,'dav','removed destination never silently falls back');
});

test('published filename is bounded and preserves extension and collision identity',()=>{
  const name=safePublicationName('a'.repeat(200)+'😀'.repeat(20)+'.mp4','abcdef123456-aaaa-bbbb-cccc-dddddddddddd',true);
  assert.ok(Buffer.byteLength(name)<=240);
  assert.ok(name.endsWith(' [abcdef123456].mp4'));
  assert.equal(safePublicationName('CON.mp4','x'),'_CON.mp4');
});

test('destination reservation is physical-only and shares the strictest reserve',async()=>{
  const c=defaultConfig(),loc=c.storage[0];loc.minFreeBytes=20e6;
  const manager=new MediaStorage({config:()=>c},'/tmp');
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

test('attached libraries require explicit write permission before publication', () => {
  const config = defaultConfig();
  const [root] = config.roots;
  assert.equal(validateConfig(config).roots[0].writable, false);
  config.contributions.destinationRoot = root.id;
  assert.throws(() => validateConfig(config), /writable contribution library/);
  root.writable = true;
  assert.equal(validateConfig(config).contributions.destinationRoot, root.id);
  root.writable = 'true';
  assert.throws(() => validateConfig(config), /Expected boolean/);
});
