import { submitFixture, nativeFolders, nativeTransfer } from './submit-fixture.mjs';
// Exercise actual file services, not mocked client commands.
// WebDAV and SFTP run in the production image. The NFSv3 (UNFS3) and FTP
// (pyftpdlib) fixtures run separately, sharing only the test network namespace.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import {spawn,execFile} from 'node:child_process';
import {promisify} from 'node:util';
const exec=promisify(execFile);
import {Readable} from 'node:stream';
import {Store} from '../server/store.mjs';
import {RemoteObjects} from '../server/cache/remote-objects.mjs';
import {Nas} from '../server/storage/nas.mjs';
import {MediaStorage} from '../server/cache/media-storage.mjs';
import {NativeRepository} from '../server/cache/repositories.mjs';
import {createHash,generateKeyPairSync} from 'node:crypto';
import { cacheLocation } from '../server/config.mjs';
import { storageContract } from './storage-contract.mjs';
import { remoteStorage } from '../server/storage/remote.mjs';
const base=await fs.mkdtemp(path.join(os.tmpdir(),'rt2-native-test-'));
const audio=Buffer.alloc(48000*2*6+44);
audio.write('RIFF');audio.writeUInt32LE(audio.length-8,4);audio.write('WAVEfmt ',8);
audio.writeUInt32LE(16,16);audio.writeUInt16LE(1,20);audio.writeUInt16LE(1,22);
audio.writeUInt32LE(48000,24);audio.writeUInt32LE(96000,28);audio.writeUInt16LE(2,32);
audio.writeUInt16LE(16,34);audio.write('data',36);audio.writeUInt32LE(audio.length-44,40);
for(let i=44;i<audio.length;i+=2)audio.writeInt16LE(Math.round(1200*Math.sin((i-44)*Math.PI*440/48000)),i);
const children=[];
const wait=ms=>new Promise(r=>setTimeout(r,ms));
async function ready(port,child){
  for(let i=0;i<80;i++){
    if(child && (child.exitCode!==null || child.signalCode!==null))throw Error('Fixture server exited');
    const ok=await new Promise(r=>{const s=net.connect(port,'127.0.0.1');s.once('connect',()=>{s.destroy();r(true)});s.once('error',()=>r(false));});
    if(ok)return;await wait(100);
  }
  throw Error('Fixture server unavailable');
}
try {
  // SFTP and FTP: the storage contract and a read-only library scan. A
  // generated host key is the trusted known_hosts line.
  const key=generateKeyPairSync('ed25519'),keyFile=path.join(base,'host_key');
  await fs.writeFile(keyFile,key.privateKey.export({type:'pkcs8',format:'pem'}),{mode:0o600});
  const field=b=>{const n=Buffer.alloc(4);n.writeUInt32BE(b.length);return Buffer.concat([n,b]);};
  const known=k=>'[127.0.0.1]:18883 ssh-ed25519 '+Buffer.concat([field(Buffer.from('ssh-ed25519')),
    field(k.publicKey.export({type:'spki',format:'der'}).subarray(-32))]).toString('base64');
  const hostKey=known(key);
  for(const [protocol,port,args,remote] of [
    ['sftp',18883,['--key',keyFile],{protocol:'sftp',host:'127.0.0.1',port:18883,user:'test',password:'secret',folder:'',hostKey}],
    ['ftp',18884,null,{protocol:'ftp',host:'127.0.0.1',port:18884,user:'test',password:'secret',folder:''}]]){
    let child;
    if(args){
      const fixture=path.join(base,protocol);
      await fs.mkdir(path.join(fixture,'Movies'),{recursive:true});
      await fs.writeFile(path.join(fixture,'Movies','test.mp4'),'test-media-bytes');
      child=spawn('rclone',['serve',protocol,fixture,'--addr','127.0.0.1:'+port,'--user','test','--pass','secret',...args],{stdio:['ignore','inherit','inherit']});
      children.push(child);
    }
    await ready(port,child);
    await storageContract(remote);
    if(protocol==='sftp')await assert.rejects(remoteStorage({...remote,hostKey:known(generateKeyPairSync('ed25519'))}).list(''),/key mismatch|knownhosts/i);
    const dir=path.join(base,'data-'+protocol);await fs.mkdir(dir);
    const store=new Store(dir);
    try{
      const scan=await new Nas(store,dir).scan({id:'movies',remote:{...remote,folder:'Movies'}});
      assert.deepEqual(scan.rows.map(x=>[x.relative,x.size]),[['test.mp4',16]]);
      const {Library}=await import('../server/library/scan.mjs');
      assert.deepEqual(await new Library(store).checkWrites({id:'movies',enabled:true,remote:{...remote,folder:'Movies'}}),
        {writable:false,readOnly:'This kind of storage is read-only'});
    }finally{store.close();}
    console.log('PASS '+protocol+' storage contract and read-only library scan');
  }
  for(const [protocol,port] of [['webdav',18881],['nfs',18882]]){
    let child;
    if(protocol==='webdav'){
      const fixture=path.join(base,protocol);
      await fs.mkdir(path.join(fixture,'Movies'),{recursive:true});
      await fs.mkdir(path.join(fixture,'Cache'));
      await fs.writeFile(path.join(fixture,'Movies','test.mp4'),'test-media-bytes');
      // Populate before rclone starts, so its directory cache sees the file.
      await fs.writeFile(path.join(fixture,'Movies','range.wav'),audio);
      child=spawn('rclone',['serve','webdav',fixture,'--addr','127.0.0.1:'+port],{stdio:['ignore','inherit','inherit']});
      children.push(child);
    }
    // An unavailable external NFS fixture is a hard acceptance failure.
    await ready(port,child);
    const remote=protocol==='nfs'?{protocol,host:'127.0.0.1',export:'/tmp/fixture',version:3,port,mountPort:port,folder:''}:{protocol,url:'http://127.0.0.1:'+port+'/',folder:'',user:'',password:''};

    const dir=path.join(base,'data-'+protocol);await fs.mkdir(dir);
    const store=new Store(dir);
    const config=store.config();config.cache={remote:{...remote,folder:'Cache'},maxBytes:100e6,minFreeBytes:0};store.saveConfig(config);
    const loc=cacheLocation(store.config());
    const nas=new Nas(store,dir);
    const objects=new RemoteObjects(store);
    let repo;
    try{
      await storageContract(remote);
      const dirs=(await nas.browse(remote)).items;assert(dirs.some(x=>x.name==='Movies'),JSON.stringify(dirs));
      const scan=await nas.scan({id:'movies',remote:{...remote,folder:'Movies'}});
      assert.equal(scan.rows.length,protocol==='webdav'?2:1);
      const sourceRow=scan.rows.find(x=>x.relative==='test.mp4');
      assert.equal(sourceRow?.size,Buffer.byteLength('test-media-bytes'));
      await objects.probe(loc);await objects.listen(0);
      const payload=Buffer.from('verified-remote-bytes');
      const row=await objects.put(loc,'replica','test',Readable.from([payload]),payload.length);
      const actual=await fetch(objects.url(row),{headers:{Range:'bytes=0-7'}});
      assert.equal(actual.status,206);assert.equal(await actual.text(),'verified');
      assert((await objects.inspect(loc)).replica>=payload.length);
      await objects.remove(row);
      assert.equal(await objects.find(loc,'replica','test',payload.length),null);
      // Acquire an attached original directly and publish a canonical CID
      // on the native writable destination without opening its source twice.
      const root={id:'movies',enabled:true,remote:{...remote,folder:'Movies'}};
      const current=store.config();current.roots=[root];store.saveConfig(current);
      nas.storage={remote:objects};
      const original=await nas.ensure({...sourceRow,root_id:root.id});
      assert.equal(await (await fetch(original)).text(),'test-media-bytes');
      const storage=new MediaStorage(store,dir);storage.remote=objects;await storage.init(dir);
      repo=new NativeRepository(loc,storage);
      await repo.start();assert.ok(repo.info,repo.error);
      let opens=0,verified;
      const bytes=Buffer.from('test-media-bytes');
      const cid=await repo.import(null,{size:bytes.length,open:async()=>{
        opens++;const r=await fetch(original);return Readable.fromWeb(r.body);
      },publish:(cid,hash)=>{verified={cid,hash};}});
      assert.equal(opens,1);
      assert.equal(verified.hash,createHash('sha256').update(bytes).digest('hex'));
      assert.equal(cid,await repo.addStream(Readable.from([bytes]),{size:bytes.length,hash:verified.hash,onlyHash:true}));
      assert.equal(await repo.has(cid),true);
      assert.equal(await (await fetch(repo.url(cid))).text(),'test-media-bytes');
      assert.equal((await objects.inspect(loc)).cache,undefined);
      await repo.unpin(cid);
      console.log(protocol+' real native source, canonical CID acquisition, range read and removal passed');
      // A native repository is a whole-object provider, not a Bitswap
      // block store. Its existing private reader is independently seekable.
      const audioCid=await repo.import(null,{size:audio.length,open:()=>Readable.from([audio])});
      const range=await fetch(repo.url(audioCid),{headers:{Range:'bytes=200000-200127'}});
      assert.equal(range.status,206);
      assert.deepEqual(Buffer.from(await range.arrayBuffer()),audio.subarray(200000,200128));
      const started=Date.now();
      await exec('mpv',['--no-config','--vo=null','--ao=null','--start=3','--length=0.5','--really-quiet',repo.url(audioCid)],{timeout:20000});
      const ms=Date.now()-started;
      // Native import derives the CID with --only-hash; this control repo
      // cannot supply the object's UnixFS blocks to a remote gateway.
      await assert.rejects(repo.call(['pin','ls','--type=recursive',audioCid]),/not pinned/);
      const gatewayResponse=await fetch('http://127.0.0.1:'+repo.gateway+'/ipfs/'+audioCid,{headers:{Range:'bytes=0-127'},signal:AbortSignal.timeout(5000)});
      assert.notEqual(gatewayResponse.status,206);
      await gatewayResponse.body?.cancel();
      await repo.unpin(audioCid);
      console.log('PHASE5_SOURCE '+JSON.stringify({type:protocol+' native replica',size:audio.length,rangeBytes:128,seekAndDecodeMs:ms,verifiedUnixFSBlocks:false}));
      if(protocol==='webdav'){
        // The fixture is a real filesystem served by rclone WebDAV.
        const row=scan.rows.find(x=>x.relative==='range.wav');
        assert.equal(row?.size,audio.length,JSON.stringify(scan.rows));
        const url=await nas.ensure({...row,root_id:root.id});
        const response=await fetch(url,{headers:{Range:'bytes=200000-200127'}});
        assert.equal(response.status,206);assert.deepEqual(Buffer.from(await response.arrayBuffer()),audio.subarray(200000,200128));
        await exec('mpv',['--no-config','--vo=null','--ao=null','--start=3','--length=0.5','--really-quiet',url],{timeout:20000});
        console.log('PHASE5_SOURCE '+JSON.stringify({type:'attached WebDAV original',rangeBytes:128,seekAndDecode:true}));
      }
      if(protocol==='nfs'){
        const {Contributions}=await import('../server/public/contributions.mjs');
        const {Library}=await import('../server/library/scan.mjs');
        const {LibraryOperations}=await import('../server/jobs/kinds/library.mjs');
        const library=new Library(store),ops=new LibraryOperations(library);
        const contributions=new Contributions(store,dir,{storage,library,operations:ops});
        Object.assign(library,{nas,storage,contributions});
        await library.scan();
        assert.equal(library.writable(root),true,'NFS accepted the test write');
        // Folder settings are saved in the export, through the staged writes.
        await library.setFolder('',{contributions:'folders'});
        assert.deepEqual(library.folders(),{folders:[{path:'',contributions:'folders'}],errors:[]});
        const wav=audio;
        const upload=contributions.listen(0);await new Promise(r=>upload.once('listening',r));
        try{
          await nativeFolders(library,root.id);
          const origin='http://127.0.0.1:'+upload.address().port;
          const review=(file,action)=>contributions.review([{root:root.id,path:file+'.rt2-pending'}],action).then(([r])=>r);
          await submitFixture(origin,'test.mp4',wav);
          await library.scan();
          const waiting=contributions.pending().find(x=>x.relative==='test.mp4.rt2-pending');
          const preview=await fetch(await nas.ensure(waiting),{headers:{Range:'bytes=200000-200127'}});
          assert.deepEqual(Buffer.from(await preview.arrayBuffer()),wav.subarray(200000,200128));
          assert.match((await review('test.mp4','approve')).error,/already/);
          assert.ok((await review('test.mp4','reject')).ok);
          // Any file is accepted and waits for review.
          await submitFixture(origin,'readme.txt',Buffer.from('any file'));
          assert.ok((await review('readme.txt','reject')).ok);
          const name='Approved/Concert.wav';
          await submitFixture(origin,name,wav);
          assert.ok((await review(name,'approve')).ok);
          assert.equal(await (await fetch(original)).text(),'test-media-bytes');
          const published=await nas.ensure(library.rows.find(row=>row.relative===name));
          assert.deepEqual(Buffer.from(await (await fetch(published)).arrayBuffer()),wav);
          const responseRange=await fetch(published,{headers:{Range:'bytes=200000-200127'}});
          assert.equal(responseRange.status,206);
          assert.deepEqual(Buffer.from(await responseRange.arrayBuffer()),wav.subarray(200000,200128));
          await exec('mpv',['--no-config','--vo=null','--ao=null','--start=3','--length=0.5','--really-quiet',published],{timeout:20000});
          console.log('PHASE5_SOURCE '+JSON.stringify({type:'attached NFS original',rangeBytes:128,seekAndDecode:true}));
          assert.equal(library.rows.filter(x=>x.relative===name&&x.root_id===root.id).length,1);
          assert.equal((await objects.inspect(loc)).contributions,undefined);
          console.log('PASS: native NFS upload under the marker, no-replace approval and rejection');
          await nativeTransfer(library,root.id,'transfer.wav',wav,true);
          const version=async folder=>(await library.directory(root.id,folder,{})).version;
          const act=async(source,destination)=>ops.start({root:root.id,source,destination,
            action:destination?'move':'trash',confirmation:source,version:await version(source.split('/').slice(0,-1).join('/'))});
          await act(name,'Concert.wav');
          // A folder's settings move and rename with it; a new version replaces the old one.
          await library.setFolder('Approved',{publicList:true});
          await library.setFolder('Approved',{publicList:false});
          await act('Approved','Renamed');
          assert.deepEqual(library.folders().folders.find(f=>f.path==='Renamed'),{path:'Renamed',publicList:false});
          const versions=(await remoteStorage(root.remote).list('Renamed')).filter(x=>x.Name.startsWith('.rovertheater2-folder-'));
          assert.equal(versions.length,1,JSON.stringify(versions));
          await act('Concert.wav','Renamed/Concert.wav');
          await library.renameFile(root.id,'Renamed','Concert.wav','live.WAV',await version('Renamed'));
          // Neither a rename nor a move may replace an existing file.
          await assert.rejects(library.renameFile(root.id,'','transfer.wav','test.mp4',await version('')),/exists|already/);
          await assert.rejects(act('transfer.wav','test.mp4'),/exists|already/);
          assert.equal(await (await fetch(await nas.ensure(library.rows.find(x=>x.relative==='test.mp4')))).text(),'test-media-bytes');
          const removed=await act('Renamed/live.WAV');
          assert.ok(!library.rows.some(x=>x.relative==='Renamed/live.WAV'));
          await ops.resume(removed.id,true);
          const back=library.rows.find(x=>x.relative==='Renamed/live.WAV');
          assert.deepEqual(Buffer.from(await (await fetch(await nas.ensure(back))).arrayBuffer()),wav);
          console.log('PASS native NFS move, folder rename, file rename without replacement, private trash and restore');
        }finally{upload.closeAllConnections();upload.close();await contributions.close();}
      }else{
        // WebDAV is read-only here: never a destination for new files.
        const {Library}=await import('../server/library/scan.mjs');
        const {backingRoot}=await import('../server/library/tree.mjs');
        const library=Object.assign(new Library(store),{nas,storage});
        await library.scan();
        assert.throws(()=>backingRoot([root],'',r=>library.writable(r)),/No writable library/);
      }
    }finally{
      const child=repo?.proc;repo?.stop();
      if(child&&child.exitCode===null)await new Promise(r=>child.once('close',r));
      objects.close();store.close();
    }
  }
}finally{
  for(const child of children)if(child.exitCode===null)child.kill('SIGTERM');
  await Promise.all(children.map(c=>c.exitCode!==null?null:new Promise(r=>c.once('close',r))));
  await fs.rm(base,{recursive:true,force:true});
}
