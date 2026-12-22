// Exercise the real filesystem worker and normal production storage adapters.
// No host root is needed: the isolated fixture exposes a disposable directory.
import { submitFixture } from './submit-fixture.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {Readable} from 'node:stream';
const base=await fs.mkdtemp(path.join(os.tmpdir(),'rt2-host-test-'));
const root=path.join(base,'host'),dir=path.join(base,'data');
await fs.mkdir(root);await fs.mkdir(dir);
await fs.mkdir(path.join(root,'Movies'));
await fs.mkdir(path.join(root,'Storage'));
await fs.mkdir(path.join(root,'etc'));
await fs.mkdir(path.join(root,'Movies','.hidden'));
await fs.writeFile(path.join(root,'Movies','test.mp4'),'test-media-bytes');
await fs.writeFile(path.join(root,'Movies','notes.txt'),'not media');
await fs.writeFile(path.join(root,'Movies','.hidden','private.mp4'),'secret');
await fs.writeFile(path.join(root,'etc','private.mp4'),'secret');
await fs.symlink('../etc',path.join(root,'Movies','escape'));
await fs.symlink('../etc/private.mp4',path.join(root,'Movies','escape.mp4'));
const socket=path.join(base,'storage.sock');
process.env.RT2_HOST_SOCKET=socket;
const worker=spawn('python3',[new URL('../server/host-storage.py',import.meta.url).pathname],{env:{...process.env,RT2_HOST_ROOT:root},stdio:['ignore','inherit','inherit']});
let store,storage;
try{
  const {hostBrowse}=await import('../server/storage/adapters/host.mjs');
  const {remoteStorage}=await import('../server/storage/remote.mjs');
  const {Store}=await import('../server/store.mjs');
  const {Nas}=await import('../server/storage/nas.mjs');
  const {Library}=await import('../server/library/scan.mjs');
  const {MediaStorage}=await import('../server/cache/media-storage.mjs');
  const {cacheLocation}=await import('../server/config.mjs');
  for(let i=0;i<80;i++){
    if(worker.exitCode!==null)throw Error('Filesystem worker exited');
    try{await hostBrowse('/');break;}catch(e){if(i===79)throw e;await new Promise(r=>setTimeout(r,100));}
  }
  for(let i=0;i<2;i++){
    const listing=await hostBrowse('/');
    assert.deepEqual(listing.entries.map(x=>x.name),['Movies','Storage']);
    assert.equal(listing.selectable,false);
  }
  const listing=await hostBrowse('/Movies');
  assert.equal(listing.mount,'/');
  assert.equal(listing.writable,true);
  await assert.rejects(hostBrowse('/etc'),/non-system/);
  await assert.rejects(hostBrowse('/Movies/escape'));
  await assert.rejects(hostBrowse('/Movies/../Storage'),/Invalid/);
  const source={protocol:'host',folder:'/Movies',mount:'/'};
  const remote={protocol:'host',folder:'/Storage',mount:'/'};
  const csource={id:'movies',enabled:true,remote:source};
  const {storageContract}=await import('./storage-contract.mjs');
  await storageContract(remote,{dir:'.rovertheater2-00000000-0000-4000-8000-000000000000/cache-0123456789abcdef/replica',file:'contract.blob'});
  store=new Store(dir);
  const config=store.config();config.roots=[csource];config.cache={remote,maxBytes:100e6,minFreeBytes:0};store.saveConfig(config);
  const loc=cacheLocation(store.config());
  storage=new MediaStorage(store,dir);await storage.init(dir);await storage.listen(0);
  const nas=new Nas(store,dir);nas.storage=storage;
  // A folder whose storage refuses the scan's test write is read-only, with the reason.
  const blocker=path.join(root,'Movies','.rovertheater2-pending');
  await fs.writeFile(blocker,'');
  const library=new Library(store);library.nas=nas;library.storage=storage;await library.scan();
  assert.match(library.health.get('movies').readOnly,/refused a test write/);
  assert.deepEqual(library.rows.map(x=>x.relative),['test.mp4'],JSON.stringify(library.status()));
  const firstPage=await library.directory('movies','',{limit:1});
  assert.deepEqual(firstPage.items.map(({name,directory,size})=>({name,directory,size})),[{name:'notes.txt',directory:false,size:9}]);
  assert.ok(Date.parse(firstPage.items[0].modified)>0);
  await assert.rejects(library.createFolder('movies','','Denied',firstPage.version),/read-only/);
  const secondPage=await library.directory('movies','',{limit:1,after:firstPage.next,version:firstPage.version});
  assert.deepEqual(secondPage.items.map(({name,directory,size})=>({name,directory,size})),[{name:'test.mp4',directory:false,size:16}]);
  assert.equal(secondPage.next,null);
  await assert.rejects(library.directory('movies','escape',{limit:1}));
  const item=library.rows[0],url=await nas.ensure(item);
  assert.equal(await (await fetch(url)).text(),'test-media-bytes');
  const identity=await storage.statPrepared(url);assert(Number.isInteger(identity.ino));assert(Number.isInteger(identity.dev));
  const range=await fetch(url,{headers:{Range:'bytes=5-9'}});
  assert.equal(range.status,206);assert.equal(await range.text(),'media');
  await assert.rejects(fs.readdir(path.join(dir,'nas-cache')),{code:'ENOENT'});
  await assert.rejects(storage.remote.remove(storage.remote.fromUrl(url)),/cannot be deleted/);
  await assert.rejects(remoteStorage(source).read('notes.txt'),/Only media/);
  await assert.rejects(remoteStorage(source).read('escape.mp4'));
  await assert.rejects(remoteStorage(source).remove('test.mp4'),/application-owned/);
  await assert.rejects(remoteStorage(source).write('test.mp4',Readable.from(['bad']),3),/application-owned/);
  assert.equal(await fs.readFile(path.join(root,'Movies','test.mp4'),'utf8'),'test-media-bytes');
  await fs.rm(blocker);
  await library.scan();
  assert.equal(library.writable(csource),true,'writable once the storage accepts writes; there is no switch');
  // Real approval to an attached host folder. Use a valid short WAV,
  // preserving the existing movie with an identical requested filename.
  const {Contributions}=await import('../server/public/contributions.mjs');
  const {hostPublication}=await import('../server/storage/adapters/host.mjs');
  const {LibraryOperations}=await import('../server/jobs/kinds/library.mjs');
  const contributions=new Contributions(store,dir,{library,storage,operations:new LibraryOperations(library)});
  library.contributions=contributions;
  const wav=Buffer.alloc(8044);wav.write('RIFF');wav.writeUInt32LE(wav.length-8,4);wav.write('WAVEfmt ',8);
  wav.writeUInt32LE(16,16);wav.writeUInt16LE(1,20);wav.writeUInt16LE(1,22);wav.writeUInt32LE(8000,24);
  wav.writeUInt32LE(8000,28);wav.writeUInt16LE(1,32);wav.writeUInt16LE(8,34);wav.write('data',36);wav.writeUInt32LE(wav.length-44,40);wav.fill(128,44);
  const upload=contributions.listen(0);await new Promise(r=>upload.once('listening',r));
  const endpoint='http://127.0.0.1:'+upload.address().port;
  const submit=name=>submitFixture(endpoint,name,wav);
  const review=(name,action)=>contributions.review([{root:'movies',path:name+'.rt2-pending'}],action).then(([r])=>r);
  const waiting=name=>fs.readFile(path.join(root,'Movies',name+'.rt2-pending'));
  try{
    // The setting is saved in the folder; the first upload binds the library.
    await library.setFolder('',{contributions:'folders'});
    assert.equal((await fs.readdir(path.join(root,'Movies'))).filter(n=>n.startsWith('.rovertheater2-folder-')).length,1);
    const albumListing=await library.directory('movies','',{limit:5});
    await library.createFolder('movies','','Family',albumListing.version);
    assert.ok((await fs.stat(path.join(root,'Movies','Family'))).isDirectory());
    await assert.rejects(library.createFolder('movies','','Second',albumListing.version),/changed/);
    const updated=await library.directory('movies','',{limit:5});
    await assert.rejects(library.createFolder('movies','','family',updated.version),/already/);
    await fs.rmdir(path.join(root,'Movies','Family'));
    // Approval never replaces a file; rejection moves the upload to the trash.
    await submit('test.mp4');
    assert.deepEqual(await waiting('test.mp4'),wav);
    assert.match((await review('test.mp4','approve')).error,/already/);
    assert.equal(await fs.readFile(path.join(root,'Movies','test.mp4'),'utf8'),'test-media-bytes');
    assert.ok((await review('test.mp4','reject')).ok);
    await assert.rejects(waiting('test.mp4'),{code:'ENOENT'});
    await submit('reviewed.wav');
    await library.scan();
    assert.ok(!library.rows.some(x=>x.relative.startsWith('reviewed.wav')));
    assert.deepEqual(contributions.pending().map(x=>x.name),['reviewed.wav']);
    assert.ok((await review('reviewed.wav','approve')).ok);
    assert.deepEqual(await fs.readFile(path.join(root,'Movies','reviewed.wav')),wav);
    assert.equal(library.rows.filter(x=>x.relative==='reviewed.wav'&&x.root_id==='movies').length,1);
    assert.equal(contributions.stats().bytes,0);
    // Any file is accepted and waits for review; the host worker lists it.
    await submitFixture(endpoint,'readme.txt',Buffer.from('any file'));
    await library.scan();
    assert.ok(contributions.pending().some(x=>x.name==='readme.txt'));
    assert.ok((await review('readme.txt','reject')).ok);
    // A detached library refuses approval and keeps the upload.
    await submit('offline.wav');
    await fs.rename(path.join(root,'Movies'),path.join(root,'Detached'));
    assert.ok((await review('offline.wav','approve')).error);
    await fs.rename(path.join(root,'Detached'),path.join(root,'Movies'));
    assert.deepEqual(await waiting('offline.wav'),wav);
    await assert.rejects(hostPublication(source,'pub-info',{identity:'0:0'}),/changed/);
    await fs.unlink(path.join(root,'Movies','offline.wav.rt2-pending'));
    const before=structuredClone(store.config()),full=store.config();full.cache.minFreeBytes=Number.MAX_SAFE_INTEGER;
    store.saveConfig(full);
    await assert.rejects(submit('full.wav'));
    assert.equal(await fs.stat(path.join(root,'Movies','full.wav.rt2-pending')).catch(e=>e.code),'ENOENT');
    store.saveConfig(before);
    await fs.unlink(path.join(root,'Movies','reviewed.wav'));
    assert.deepEqual(await fs.readdir(path.join(root,'Movies','.rovertheater2-pending')),[]);
    console.log('PASS: host uploads under the marker, no-replace approval, rejection to trash, missing folder and physical reserve');
  }finally{upload.closeAllConnections();upload.close();await contributions.close();}
  // NTFS/exFAT mounts can expose fixed permissive directory modes even
  // when mkdir requests 0700. Existing managed directories must work
  // without changing permissions on the selected filesystem.
  const managed=path.join(root,'Storage',storage.remote.namespace(loc));
  for(const folder of [path.dirname(managed),managed,path.join(managed,'replica')]){
    await fs.mkdir(folder,{recursive:true});
    await fs.chmod(folder,0o777);
  }
  await fs.chmod(path.dirname(path.dirname(managed)),0o777);
  const probe=await storage.remote.probe(loc);assert(probe.writable);
  const data=Buffer.from('verified-data');
  const a=await storage.allocate(data.length);
  // Actual worker no longer supports rename. The normal replica publication
  // path must complete using only exclusive creation, fsync and verification.
  const row=await storage.remote.put(a.loc,'replica','test',Readable.from([data]),data.length);
  a.release();
  assert.match(row.physical_key,/^[a-f0-9-]{36}$/);
  const objectPath=storage.remote.objectPath(loc,row);
  assert.equal(await fs.readFile(path.join(root,'Storage',objectPath),'utf8'),'verified-data');
  await assert.rejects(remoteStorage(remote).write(objectPath,Readable.from(['overwrite']),9));
  assert.equal(await (await fetch(storage.remote.url(row))).text(),'verified-data');
  // A checksum failure must not register or leave its file behind.
  const beforeFailure=await fs.readdir(path.join(managed,'replica'));
  const failedId=storage.remote.id(loc,'replica','bad-checksum');
  await assert.rejects(storage.remote.put(loc,'replica','bad-checksum',Readable.from([data]),data.length,'a'.repeat(64)),/checksum/);
  assert.equal(storage.remote.row(failedId),null);
  assert.equal((await fetch(storage.remote.url({id:failedId}))).status,404);
  assert.deepEqual(await fs.readdir(path.join(managed,'replica')),beforeFailure);
  // Reproduce a crash after a managed write but before database publication.
  const interrupted='aabbccdd-1111-2222-3333-444455556666';
  const abandoned=storage.remote.relative(loc,'replica',interrupted);
  await remoteStorage(remote).write(abandoned,Readable.from([data]),data.length);
  store.db.prepare('INSERT INTO storage_pending VALUES(?,?,?,?,?)').run(interrupted,loc.id,storage.remote.connection(loc),'replica',Date.now()-180000);
  const unknown=storage.remote.relative(loc,'replica','unknown');
  await remoteStorage(remote).write(unknown,Readable.from([data]),data.length);
  await storage.inspectLocation(loc);
  await assert.rejects(fs.stat(path.join(root,'Storage',abandoned)),{code:'ENOENT'});
  assert.equal(store.db.prepare('SELECT * FROM storage_pending WHERE physical_key=?').get(interrupted),undefined);
  // Unknown completed contributions are never automatically removed.
  assert.deepEqual(await fs.readFile(path.join(root,'Storage',unknown)),data);
  await remoteStorage(remote).remove(unknown);
  const info=await storage.inspectLocation(loc);assert(info.replica>=data.length);assert(Number.isInteger(info.device));
  const same=await storage.remote.find(loc,'replica','test',data.length);assert.equal(same.id,row.id);
  await storage.remote.remove(row);
  assert.equal(await storage.remote.find(loc,'replica','test',data.length),null);
  assert.equal((await fs.stat(managed)).mode & 0o777,0o777);
  // Relaxing the directory mode rule must not allow symlink traversal.
  const cache=path.join(managed,'replica');
  await fs.rmdir(cache);
  await fs.symlink(path.join(root,'Movies'),cache);
  const target=storage.remote.namespace(loc)+'/replica/escape.blob.12345678-1234-1234-1234-123456789abc.part';
  await assert.rejects(remoteStorage(remote).write(target,Readable.from(['bad']),3));
  assert.equal(await fs.readFile(path.join(root,'Movies','test.mp4'),'utf8'),'test-media-bytes');
  // Besides the folder's own settings, nothing else was written.
  assert.deepEqual((await fs.readdir(path.join(root,'Movies'))).filter(n=>!n.startsWith('.rovertheater2-folder-')).sort(),['.hidden','.rovertheater2-pending','.rovertheater2-trash','escape','escape.mp4','notes.txt','test.mp4']);
  // A mount path that has disappeared must not fall back to the root device.
  await assert.rejects(remoteStorage({...remote,mount:'/Storage'}).about(),/not mounted/);
  await fs.writeFile(path.join(root,'Movies','test.mp4'),'changed media');
  assert.equal((await fetch(url)).status,503);
  console.log('PASS: isolated host browse, direct range playback, managed write/reclaim, and denied unsafe access');
}finally{
  storage?.close();store?.close();
  if(worker.exitCode===null&&worker.signalCode===null){worker.kill('SIGTERM');await new Promise(r=>worker.once('close',r));}
  await fs.rm(base,{recursive:true,force:true});
}
