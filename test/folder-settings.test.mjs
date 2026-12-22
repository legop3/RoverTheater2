import {startHostWorker} from './host-worker-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// Folder settings live in the folder (PLAN.md 1.4 Library item 8).
test('folder settings are saved in the folder, read by the scan, inherited and moved with it', async t => {
  const mount = await fs.mkdtemp(path.join(os.tmpdir(),'rt2-folder-settings-'));
  t.after(()=>fs.rm(mount,{recursive:true,force:true}));
  for (const folder of ['Movies/Inbox/Sub','Locked/Old']) await fs.mkdir(path.join(mount,folder),{recursive:true});
  await fs.writeFile(path.join(mount,'Movies','Inbox','Sub','a.mp4'),'a');
  // Storage that refuses writes; settings another installation left in it still count.
  await fs.writeFile(path.join(mount,'Locked','.rovertheater2-pending'),'');
  await fs.writeFile(path.join(mount,'Locked','Old','.rovertheater2-folder-1.json'),'{"publicList":true}');
  await fs.writeFile(path.join(mount,'Locked','Old','.rovertheater2-folder-2.json'),'{"publicList":false}');
  await startHostWorker(t,mount);
  const {Library} = await import('../server/library/scan.mjs');
  const {Store} = await import('../server/store.mjs');
  const {MediaStorage} = await import('../server/cache/media-storage.mjs');
  const {Nas} = await import('../server/storage/nas.mjs');
  const {LibraryFilesystem} = await import('../server/storage/library.mjs');
  const {LibraryOperations} = await import('../server/jobs/kinds/library.mjs');
  const {folderPolicy} = await import('../server/library/tree.mjs');
  const roots = [
    {id:'movies',enabled:true,mount:'Films',remote:{protocol:'host',folder:'/Movies',mount:'/'}},
    {id:'locked',enabled:true,mount:'Locked',remote:{protocol:'host',folder:'/Locked',mount:'/'}},
  ];
  const store = new Store(mount);
  t.after(()=>store.close());
  store.config = () => ({roots,storage:[]});
  const library = new Library(store);
  library.storage = new MediaStorage(store,mount);
  library.nas = new Nas(store,mount);
  await library.scan();
  const files = async (folder) => (await fs.readdir(path.join(mount,folder))).filter((n) => n.startsWith('.rovertheater2-folder-'));
  // The newest version counts; a read-only library has the settings it was given elsewhere.
  assert.deepEqual(library.folders(),{folders:[{path:'Locked/Old',publicList:false}],errors:[]});
  await assert.rejects(library.setFolder('Locked/Old',{publicList:true}),/No writable library has the folder Locked\/Old/);

  await library.setFolder('Films/Inbox',{publicList:true,contributions:'files',shared:true});
  const [first] = await files('Movies/Inbox');
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(mount,'Movies','Inbox',first))),{publicList:true,contributions:'files'});
  const saved = await library.setFolder('Films/Inbox',{publicList:false,contributions:'files'});
  const [second, ...rest] = await files('Movies/Inbox');
  assert.deepEqual(rest,[],'the older version is removed');
  assert.notEqual(second,first);
  assert.deepEqual(saved.folders.find((f) => f.path === 'Films/Inbox'),{path:'Films/Inbox',publicList:false,contributions:'files'});
  // The file manager never shows the settings file, and the catalog never indexes it.
  const page = await new LibraryFilesystem(roots[0],true).directory('Inbox',{});
  assert.deepEqual(page.items.map((x) => x.name),['Sub']);
  assert.deepEqual(library.local().map((x) => x.relative),['Inbox/Sub/a.mp4']);

  await library.setFolder('Films',{publicList:true});
  const policy = folderPolicy(library.folders().folders);
  assert.equal(policy.file('Films/a.mp4','publicList'),true);
  assert.equal(policy.file('Films/Inbox/Sub/a.mp4','publicList'),false);
  // One replay folder: choosing another clears the first.
  await library.setFolder('Films/Inbox',{contributions:'files',replays:true});
  await library.setFolder('Films',{publicList:true,replays:true});
  assert.deepEqual(library.folders().folders.filter((f) => f.replays).map((f) => f.path),['Films']);

  // Another installation on the same storage set a second replay folder: a
  // problem on Home, and the first by path wins.
  await fs.writeFile(path.join(mount,'Movies','Inbox','.rovertheater2-folder-99999999999999.json'),'{"replays":true}');
  await fs.writeFile(path.join(mount,'Movies','Inbox','Sub','.rovertheater2-folder-1.json'),'not json');
  await library.scan();
  const {folders,errors} = library.folders();
  assert.deepEqual(folders.filter((f) => f.replays).map((f) => f.path),['Films']);
  assert.match(errors.join('\n'),/The folder settings in Inbox\/Sub cannot be read/);
  assert.match(errors.join('\n'),/Replays are set to be saved in Films and in Films\/Inbox\. They go to Films\./);
  assert.deepEqual(library.status().errors,errors);
  await fs.rm(path.join(mount,'Movies','Inbox','Sub','.rovertheater2-folder-1.json'));

  // Moving a folder carries its settings, including a conflicting replay setting.
  await library.storage.listen(0);
  t.after(()=>library.storage.close());
  library.nas.storage = library.storage;
  const actions = new LibraryOperations(library);
  const fsys = new LibraryFilesystem(roots[0],true);
  await actions.start({root:'movies',source:'Inbox',destination:'Requests',action:'move',
    version:(await fsys.directory('',{})).version});
  await library.scan();
  assert.deepEqual(library.folders().folders.find((f) => f.path === 'Films/Requests'),{path:'Films/Requests'});
  assert.equal(library.folders().folders.some((f) => f.path === 'Films/Inbox'),false);
  assert.match(library.folders().errors.join('\n'),/saved in Films and in Films\/Requests/);
});
