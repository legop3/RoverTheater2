import test from 'node:test';
import assert from 'node:assert/strict';
import {defaultConfig,validateConfig} from '../server/config.mjs';
import {assertConfiguredStorageBoundaries,assertMountedSeparation,mountBoundaries} from '../server/storage-boundaries.mjs';

const cache=(remote)=>({id:'cache',type:'remote',remote,slot:0,enabled:true,maxBytes:1e9,minFreeBytes:0});
const library=(remote)=>({id:'library',type:'remote',remote,enabled:true});

test('config rejects nested local cache and attached libraries, not similar siblings',()=>{
  const c=defaultConfig();
  c.roots=[{id:'lib',path:'/media/Films',enabled:true}];
  c.storage=[{...c.storage[0],path:'/media/Films/cache'}];
  assert.throws(()=>validateConfig(c),/must not overlap/);
  c.storage[0].path='/media/Films-cache';
  assert.doesNotThrow(()=>validateConfig(c));
});

test('SMB aliases across credentials and connection descriptor forms are the same namespace',()=>{
  const c=defaultConfig(),smb={host:'NAS',share:'Videos',folder:'Films',user:'viewer'};
  c.roots=[{id:'lib',type:'smb',smb,enabled:true}];
  c.storage=[cache({protocol:'smb',host:'nas.',share:'VIDEOS',folder:'films/Cache',user:'writer'})];
  assert.throws(()=>validateConfig(c),/must not overlap/);
  c.storage[0].remote.folder='Cache';
  assert.doesNotThrow(()=>validateConfig(c));
});

test('NFS export-relative aliases, host mount choices and WebDAV endpoint-relative folders',()=>{
  for(const [a,b] of [
    [{protocol:'nfs',host:'nas',export:'/srv/media',folder:'films'},{protocol:'nfs',host:'NAS',export:'/srv/media/films',folder:'cache'}],
    [{protocol:'host',folder:'/mnt/media',mount:'/'},{protocol:'host',folder:'/mnt/media/cache',mount:'/mnt/media'}],
    [{protocol:'webdav',url:'https://nas/dav/',folder:'films'},{protocol:'webdav',url:'https://nas/dav/films/',folder:'cache'}],
  ]) {
    assert.throws(()=>assertConfiguredStorageBoundaries([library(a)],[cache(b)]),/must not overlap/);
    assert.throws(()=>assertConfiguredStorageBoundaries([],[cache(a),cache(b)]),/must not overlap/);
  }
});

test('mounted alias and mounted subtree are rejected even with disjoint visible names',()=>{
  const mounts=mountBoundaries([
    '1 0 0:1 / / rw - overlay overlay rw',
    '2 1 8:3 /Collection /media/films rw - ext4 /dev/sda3 rw',
    '3 1 8:3 /Collection/cache /data rw - ext4 /dev/sda3 rw',
    '4 1 8:3 /Other /media/separate rw - ext4 /dev/sda3 rw',
    '5 1 8:3 /Collection/cache /media/separate/nested\\040alias rw - ext4 /dev/sda3 rw',
  ].join('\n'));
  assert.throws(()=>assertMountedSeparation('/media/films','/data',mounts),/mount alias/);
  assert.throws(()=>assertMountedSeparation('/media/separate','/data',mounts),/mount alias/);
  assert.doesNotThrow(()=>assertMountedSeparation('/media/separate/unrelated','/data',mounts));
});

test('public listing cannot include a nested private root or an SMB alias', () => {
  const c = defaultConfig();
  c.roots = [
    {id:'public',path:'/media/Films',enabled:true,publicCatalog:true},
    {id:'private',path:'/media/Films/Private',enabled:false},
  ];
  assert.throws(() => validateConfig(c), /Public and private/);
  c.roots[1].path = '/media/Films-private';
  assert.doesNotThrow(() => validateConfig(c));
  const smb = {host:'NAS',share:'Movies',folder:'Live',user:'viewer'};
  c.roots = [
    {id:'public',type:'smb',smb,enabled:true,publicCatalog:true},
    {id:'private',type:'smb',smb:{...smb,host:'nas.',folder:'live',user:'other'},enabled:true},
  ];
  assert.throws(() => validateConfig(c), /Public and private/);
});
