// Exercise the real filesystem worker and normal production storage adapters.
// No host root is needed: the isolated fixture exposes a disposable directory.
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
const worker=spawn('python3',['/app/server/host-storage.py'],{env:{...process.env,RT2_HOST_ROOT:root},stdio:['ignore','inherit','inherit']});
let store,storage;
try{
  const {hostBrowse}=await import('../server/host-storage.mjs');
  const {runRemote,readRemote,writeRemote,remoteName}=await import('../server/remote-storage.mjs');
  const {Store}=await import('../server/store.mjs');
  const {Nas}=await import('../server/nas.mjs');
  const {Library}=await import('../server/library.mjs');
  const {MediaStorage}=await import('../server/media-storage.mjs');
  const {promisify}=await import('node:util');
  const {execFile}=await import('node:child_process');
  const runner=promisify(execFile);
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
  const csource={id:'movies',type:'remote',enabled:true,shareOriginals:false,remote:source};
  const loc={id:'local-disk',slot:0,type:'remote',remote,enabled:true,maxBytes:100e6,minFreeBytes:0};
  store=new Store(dir);
  const config=store.config();config.roots=[csource];config.storage=[loc];store.saveConfig(config);
  storage=new MediaStorage(store,dir);await storage.init(dir);await storage.listen(0);
  const nas=new Nas(store,dir);nas.storage=storage;
  const library=new Library(store);library.nas=nas;library.storage=storage;await library.scan();
  assert.deepEqual(library.rows.map(x=>x.relative),['test.mp4'],JSON.stringify(library.status()));
  const item=library.rows[0],url=await nas.ensure(item);
  assert.equal(await (await fetch(url)).text(),'test-media-bytes');
  const identity=await storage.statPrepared(url);assert(Number.isInteger(identity.ino));assert(Number.isInteger(identity.dev));
  const range=await fetch(url,{headers:{Range:'bytes=5-9'}});
  assert.equal(range.status,206);assert.equal(await range.text(),'media');
  await assert.rejects(fs.readdir(path.join(dir,'nas-cache')),{code:'ENOENT'});
  await assert.rejects(storage.remote.remove(storage.remote.fromUrl(url)),/cannot be deleted/);
  await assert.rejects(readRemote(source,'notes.txt'),/Only media/);
  await assert.rejects(readRemote(source,'escape.mp4'));
  await assert.rejects(runRemote(source,['deletefile',remoteName(source,'test.mp4')],runner),/application-owned/);
  await assert.rejects(writeRemote(source,'test.mp4',Readable.from(['bad']),3),/application-owned/);
  assert.equal(await fs.readFile(path.join(root,'Movies','test.mp4'),'utf8'),'test-media-bytes');
  // Real approval to an attached host folder. Use a valid short WAV,
  // preserving the existing movie with an identical requested filename.
  const {Contributions}=await import('../server/contributions.mjs');
  const {hostPublication}=await import('../server/host-storage.mjs');
  const contributions=new Contributions(store,dir);
  contributions.storage=storage;contributions.library=library;library.contributions=contributions;
  const wav=Buffer.alloc(8044);wav.write('RIFF');wav.writeUInt32LE(wav.length-8,4);wav.write('WAVEfmt ',8);
  wav.writeUInt32LE(16,16);wav.writeUInt16LE(1,20);wav.writeUInt16LE(1,22);wav.writeUInt32LE(8000,24);
  wav.writeUInt32LE(8000,28);wav.writeUInt16LE(1,32);wav.writeUInt16LE(8,34);wav.write('data',36);wav.writeUInt32LE(wav.length-44,40);wav.fill(128,44);
  const upload=contributions.listen(0);await new Promise(r=>upload.once('listening',r));
  const endpoint='http://127.0.0.1:'+upload.address().port+'/upload';
  async function submit(name){
    const r=await fetch(endpoint,{method:'POST',headers:{'content-type':'application/octet-stream','x-filename':encodeURIComponent(name)},body:wav});
    assert.equal(r.status,201,await r.clone().text());return (await r.json()).id;
  }
  try{
    const before=store.config(),next=structuredClone(before);
    next.contributions.enabled=true;next.contributions.destinationRoot='movies';
    const binding=await contributions.publications.validateConfig(next,before);
    store.saveConfig(next);contributions.publications.bind(binding);
    const collision=await submit('test.mp4');
    assert.equal(contributions.get(collision).state,'pending');
    assert.equal(contributions.approvedRows().length,0);
    await contributions.review(collision,'approve');
    const published=contributions.publications.get(collision);
    assert.equal(contributions.get(collision).state,'published');
    assert.equal(published.cleanup_done,1,JSON.stringify(contributions.get(collision)));
    assert.notEqual(published.name,'test.mp4');
    assert.equal(await fs.readFile(path.join(root,'Movies','test.mp4'),'utf8'),'test-media-bytes');
    assert.deepEqual(await fs.readFile(path.join(root,'Movies',published.name)),wav);
    assert.equal(library.rows.filter(x=>x.relative===published.name&&x.kind==='published-contribution').length,1);
    assert.equal(contributions.approvedRows().length,0);
    assert.equal(contributions.stats().bytes,0);
    assert.equal(await contributions.publications.verifiedPermanent({hash:published.hash,size:wav.length}),true);
    const removed=await submit('offline.wav');
    const disabled=store.config();disabled.roots=[];store.saveConfig(disabled);
    await assert.rejects(contributions.review(removed,'approve'),/removed|disabled|changed/);
    assert.equal(contributions.get(removed).state,'pending');
    assert.ok(storage.remote.fromUrl(contributions.file(removed)));
    store.saveConfig(next);
    // Reproduce the crash window after the atomic filesystem publication
    // but before the SQLite approval transaction.
    const crash=await submit('recover.wav'),commit=contributions.publications.commit;
    contributions.publications.commit=()=>{throw Error('injected interruption before approval commit');};
    await assert.rejects(contributions.review(crash,'approve'),/injected interruption/);
    contributions.publications.commit=commit;
    assert.equal(contributions.get(crash).state,'pending');
    assert.deepEqual(await fs.readFile(path.join(root,'Movies','recover.wav')),wav);
    const restarted=new Contributions(store,dir);restarted.storage=storage;restarted.library=library;
    library.contributions=restarted;
    await restarted.recover();
    assert.equal(restarted.get(crash).state,'published');
    assert.equal(restarted.publications.get(crash).cleanup_done,1);
    assert.equal((await fs.readdir(path.join(root,'Movies'))).filter(n=>n==='recover.wav').length,1);
    assert.equal((await fs.readdir(path.join(root,'Movies'))).filter(n=>n.startsWith('.rovertheater2-publication-')).length,0);
    // An existing journal may not be redirected onto a replacement directory.
    const info=await hostPublication(source,'pub-info');
    await assert.rejects(hostPublication(source,'pub-stat',{identity:'0:0',token:crash}),/changed/);
    assert.ok(info.identity);
    await restarted.review(removed,'reject');
    assert.equal(restarted.get(removed),undefined);
    // Physical destination reserve is shared with quarantine and replicas.
    const pending=await submit('full.wav'),full=store.config();
    full.storage[0].minFreeBytes=Number.MAX_SAFE_INTEGER;store.saveConfig(full);
    await assert.rejects(contributions.review(pending,'approve'),/Insufficient free space/);
    assert.equal(contributions.get(pending).state,'pending');
    assert.equal(await fs.stat(path.join(root,'Movies','full.wav')).catch(e=>e.code),'ENOENT');
    store.saveConfig(next);
    await contributions.review(pending,'reject');
    // Loss of a confirmed permanent original must restore protection.
    await fs.rename(path.join(root,'Movies',published.name),path.join(root,'Movies',published.name+'.offline'));
    await fs.rename(path.join(root,'Movies','recover.wav'),path.join(root,'Movies','recover.wav.offline'));
    assert.equal(await contributions.publications.verifiedPermanent({hash:published.hash,size:wav.length}),false);
    await fs.rename(path.join(root,'Movies','recover.wav.offline'),path.join(root,'Movies','recover.wav'));
    await fs.rename(path.join(root,'Movies',published.name+'.offline'),path.join(root,'Movies',published.name));
    // Leave the original host fixture unchanged for the existing checks.
    await fs.unlink(path.join(root,'Movies',published.name));await fs.unlink(path.join(root,'Movies','recover.wav'));
    await restarted.close();
    console.log('PASS: host contribution destination, collision, approval crash recovery, missing folder, physical reserve and protected quarantine');
  }finally{upload.closeAllConnections();upload.close();await contributions.close();}
  // NTFS/exFAT mounts can expose fixed permissive directory modes even
  // when mkdir requests 0700. Existing managed directories must work
  // without changing permissions on the selected filesystem.
  const managed=path.join(root,'Storage',storage.remote.namespace(loc));
  for(const folder of [path.dirname(managed),managed,path.join(managed,'replica'),path.join(managed,'contributions')]){
    await fs.mkdir(folder,{recursive:true});
    await fs.chmod(folder,0o777);
  }
  await fs.chmod(path.dirname(path.dirname(managed)),0o777);
  const probe=await storage.remote.probe(loc);assert(probe.writable);
  const data=Buffer.from('verified-data');
  const a=await storage.allocate('replica',data.length);
  // Actual worker no longer supports rename. The normal replica publication
  // path must complete using only exclusive creation, fsync and verification.
  const row=await storage.remote.put(a.loc,'replica','test',Readable.from([data]),data.length);
  a.release();
  assert.match(row.physical_key,/^[a-f0-9-]{36}$/);
  const objectPath=storage.remote.objectPath(loc,row);
  assert.equal(await fs.readFile(path.join(root,'Storage',objectPath),'utf8'),'verified-data');
  await assert.rejects(writeRemote(remote,objectPath,Readable.from(['overwrite']),9));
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
  await writeRemote(remote,abandoned,Readable.from([data]),data.length);
  store.db.prepare('INSERT INTO storage_pending VALUES(?,?,?,?,?)').run(interrupted,loc.id,storage.remote.connection(loc),'replica',Date.now()-180000);
  const unknown=storage.remote.relative(loc,'contributions','unknown');
  await writeRemote(remote,unknown,Readable.from([data]),data.length);
  await storage.inspectLocation(loc);
  await assert.rejects(fs.stat(path.join(root,'Storage',abandoned)),{code:'ENOENT'});
  assert.equal(store.db.prepare('SELECT * FROM storage_pending WHERE physical_key=?').get(interrupted),undefined);
  // Unknown completed contributions are never automatically removed.
  assert.deepEqual(await fs.readFile(path.join(root,'Storage',unknown)),data);
  await runRemote(remote,['deletefile',remoteName(remote,unknown)],runner);
  // Previously registered objects keep their original filenames.
  const legacy=storage.remote.relative(loc,'replica','old');
  await fs.writeFile(path.join(root,'Storage',legacy),data);
  const legacyId=storage.remote.id(loc,'replica','old');
  store.db.prepare('INSERT INTO storage_objects(id,location,connection,role,key,size,hash,touched) VALUES(?,?,?,?,?,?,?,?)').run(legacyId,loc.id,storage.remote.connection(loc),'replica','old',data.length,row.hash,Date.now());
  const old=storage.remote.row(legacyId);
  assert.equal(await (await fetch(storage.remote.url(old))).text(),'verified-data');
  await storage.remote.remove(old);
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
  await assert.rejects(writeRemote(remote,target,Readable.from(['bad']),3));
  assert.equal(await fs.readFile(path.join(root,'Movies','test.mp4'),'utf8'),'test-media-bytes');
  assert.deepEqual((await fs.readdir(path.join(root,'Movies'))).sort(),['.hidden','escape','escape.mp4','notes.txt','test.mp4']);
  // A mount path that has disappeared must not fall back to the root device.
  await assert.rejects(runRemote({...remote,mount:'/Storage'},['about','--json','rt2:'],runner),/not mounted/);
  await fs.writeFile(path.join(root,'Movies','test.mp4'),'changed media');
  assert.equal((await fetch(url)).status,503);
  console.log('PASS: isolated host browse, direct range playback, managed write/reclaim, and denied unsafe access');
}finally{
  storage?.close();store?.close();
  if(worker.exitCode===null&&worker.signalCode===null){worker.kill('SIGTERM');await new Promise(r=>worker.once('close',r));}
  await fs.rm(base,{recursive:true,force:true});
}
