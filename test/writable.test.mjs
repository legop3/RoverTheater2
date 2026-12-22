import {startHostWorker} from './host-worker-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

test('a library is writable when its storage accepts the scan\'s test write; otherwise it says why', async t => {
  const mount = await fs.mkdtemp(path.join(os.tmpdir(),'rt2-writable-'));
  t.after(()=>fs.rm(mount,{recursive:true,force:true}));
  for (const folder of ['Movies','Locked']) await fs.mkdir(path.join(mount,folder));
  await fs.writeFile(path.join(mount,'Movies','a.mp4'),'a');
  // A file where the reserved pending folder goes: every staged write there fails.
  await fs.writeFile(path.join(mount,'Locked','.rovertheater2-pending'),'');
  await startHostWorker(t,mount);
  const {Library} = await import('../server/library/scan.mjs');
  const {Store} = await import('../server/store.mjs');
  const {MediaStorage} = await import('../server/cache/media-storage.mjs');
  const {Nas} = await import('../server/storage/nas.mjs');
  const roots = [
    {id:'open',enabled:true,mount:'',remote:{protocol:'host',folder:'/Movies',mount:'/'}},
    {id:'locked',enabled:true,mount:'Locked',remote:{protocol:'host',folder:'/Locked',mount:'/'}},
  ];
  const store = new Store(mount);
  t.after(()=>store.close());
  store.config = () => ({roots,storage:[]});
  const library = new Library(store);
  library.storage = new MediaStorage(store,mount);
  library.nas = new Nas(store,mount);
  assert.equal(library.writable(roots[0]),false,'not writable before a scan has checked');
  await library.scan();
  assert.equal(library.writable(roots[0]),true);
  assert.equal(library.health.get('open').readOnly,null);
  assert.deepEqual(await fs.readdir(path.join(mount,'Movies','.rovertheater2-pending')),[],'the test write leaves nothing');
  assert.equal(library.writable(roots[1]),false);
  assert.match(library.health.get('locked').readOnly,/^The storage refused a test write: /);
  assert.equal(library.health.get('locked').online,true,'a read-only library still lists');
  assert.equal((await library.filesystem('locked')).writable,false);
  const dav = {id:'dav',enabled:true,remote:{protocol:'webdav',url:'https://nas.example/',folder:'Movies'}};
  assert.deepEqual(await library.checkWrites(dav),{writable:false,readOnly:'This kind of storage is read-only'});
});
