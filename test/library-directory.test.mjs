import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { listMountedDirectory, createMountedFolder } from '../server/storage/local.mjs';
import { LibraryFilesystem } from '../server/storage/library.mjs';

test('mounted directory pages stay inside the library and detect external changes', async t => {
  const mount = await fs.mkdtemp(path.join(os.tmpdir(), 'rt2-directory-'));
  t.after(() => fs.rm(mount, { recursive: true, force: true }));
  const root = { path: path.join(mount, 'Films') };
  const nested = path.join(root.path, 'Family');
  await fs.mkdir(nested, { recursive: true });
  for (const name of ['c', 'a', 'b', 'd', '.ROVERTHEATER2-pending']) {
    await fs.writeFile(path.join(nested, name), name);
  }
  await fs.symlink(mount, path.join(nested, 'alias'));
  const list = options => listMountedDirectory(root, 'Family', options, mount);
  const first = await list({ limit: 2 });
  assert.deepEqual(first.items.map(x => x.name), ['a', 'b']);
  const page = { limit: 2, after: first.next, version: first.version };
  const second = await list(page);
  assert.deepEqual(second.items.map(x => x.name), ['c', 'd']);
  assert.equal(second.next, null);
  await fs.writeFile(path.join(nested, 'e'), 'e');
  await assert.rejects(list(page), /Folder changed/);
  for (const rel of ['Family/alias', 'Family/.ROVERTHEATER2-pending', '../Films']) {
    await assert.rejects(listMountedDirectory(root, rel, {}, mount));
  }
});

test('folder creation needs a writable library and the listed parent revision', async t => {
  const mount = await fs.mkdtemp(path.join(os.tmpdir(), 'rt2-folder-'));
  t.after(() => fs.rm(mount, { recursive: true, force: true }));
  const root = { path: mount };
  const current = () => listMountedDirectory(root, '', {}, mount);
  const version = (await current()).version;
  assert.throws(() => new LibraryFilesystem({ path: '/media/x', enabled: true }, false).createFolder('', 'Films', version), /read-only/);
  await createMountedFolder(root, '', 'Café', version, mount);
  await assert.rejects(createMountedFolder(root, '', 'Films', version, mount), /changed/);
  const next = (await current()).version;
  await assert.rejects(createMountedFolder(root, '', 'CAFE\u0301', next, mount), /already/);
  for (const name of ['../escape', 'a/b', '.rovertheater2-pending']) {
    await assert.rejects(createMountedFolder(root, '', name, next, mount));
  }
  assert.deepEqual(await fs.readdir(mount), ['Café']);
});

import {MediaStorage} from '../server/cache/media-storage.mjs';

test('library mutations exclude concurrent local and native readers through rescan', () => {
  const storage = new MediaStorage({},'/tmp');
  const root = {id:'films',path:'/media/movies'};
  const release = storage.acquireLease('/media/movies/A/1.mp4');
  assert.throws(()=>storage.beginLibraryChange(root,'A'),/in use/);
  release();
  const done = storage.beginLibraryChange(root,'A');
  assert.throws(()=>storage.acquireLease('/media/movies/A/1.mp4'),/being changed/);
  storage.acquireLease('/media/movies/AA/1.mp4')();
  done();
  storage.acquireLease('/media/movies/A/1.mp4')();
  const remote = {id:'remote'};
  const row = {role:'original',location:remote.id,key:'A/2.mp4'};
  storage.remote = {fromUrl:()=>row};
  const end = storage.acquireLease('reader');
  storage.remote.fromUrl = () => null;
  assert.throws(()=>storage.beginLibraryChange(remote,'A/2.mp4'),/in use/);
  end();
  const unlock = storage.beginLibraryChange(remote,'A');
  storage.remote.fromUrl = () => row;
  assert.throws(()=>storage.acquireLease('new-reader'),/being changed/);
  unlock();
  storage.acquireLease('new-reader')();
});

test('changing roots while a scan is in flight drains it and indexes only the final selection',async()=>{
  const {Library}=await import('../server/library/scan.mjs');
  const gate=Promise.withResolvers();
  const scans=[],indexed=[];
  let id='old';
  const store={
    config:()=>({roots:[{id,enabled:true,remote:{protocol:'webdav'}}]}),
    replaceRoot:key=>indexed.push(key),
    files:keys=>keys.map(root_id=>({root_id,relative:'a.mp4'})),
  };
  const library=new Library(store,{nas:{async scan(root){
    scans.push(root.id);
    if(root.id==='old')await gate.promise;
    return {rows:[{size:1}]};
  }}});
  const pending=library.scan();
  for(id of ['intermediate','current']){
    library.invalidate();
    assert.equal(library.scan(),pending);
  }
  assert.deepEqual(scans,['old']);
  gate.resolve();
  await pending;
  assert.deepEqual(scans,['old','current']);
  assert.deepEqual(indexed,['current']);
  assert.deepEqual(library.local(),[{root_id:'current',relative:'a.mp4',name:'a.mp4'}]);
  assert.equal(library.pending,null);
});
