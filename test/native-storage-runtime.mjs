// Exercise actual file services, not mocked client commands.
// WebDAV runs in the production image. The NFSv3 fixture runs separately
// with UNFS3, sharing only the test network namespace.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import {spawn} from 'node:child_process';
import {Readable} from 'node:stream';
import {Store} from '../server/store.mjs';
import {RemoteObjects} from '../server/remote-objects.mjs';
import {Nas} from '../server/nas.mjs';
import {MediaStorage} from '../server/media-storage.mjs';
import {NativeRepository} from '../server/native-repository.mjs';
import {createHash} from 'node:crypto';
const base=await fs.mkdtemp(path.join(os.tmpdir(),'rt2-native-test-'));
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
  for(const [protocol,port] of [['webdav',18881],['nfs',18882]]){
    let child;
    if(protocol==='webdav'){
      const fixture=path.join(base,protocol);
      await fs.mkdir(path.join(fixture,'Movies'),{recursive:true});
      await fs.writeFile(path.join(fixture,'Movies','test.mp4'),'test-media-bytes');
      child=spawn('rclone',['serve','webdav',fixture,'--addr','127.0.0.1:'+port],{stdio:['ignore','inherit','inherit']});
      children.push(child);
    }
    // An unavailable external NFS fixture is a hard acceptance failure.
    await ready(port,child);
    const remote=protocol==='nfs'?{protocol,host:'127.0.0.1',export:'/tmp/fixture',version:3,port,mountPort:port,folder:''}:{protocol,url:'http://127.0.0.1:'+port+'/',folder:'',user:'',password:''};
    const loc={id:protocol,slot:0,type:'remote',remote,enabled:true,maxBytes:100e6,minFreeBytes:0};
    const dir=path.join(base,'data-'+protocol);await fs.mkdir(dir);
    const store=new Store(dir);
    const config=store.config();config.storage=[loc];store.saveConfig(config);
    const nas=new Nas(store,dir);
    const objects=new RemoteObjects(store);
    let repo;
    try{
      const dirs=await nas.browse(remote);assert(dirs.some(x=>x.name==='Movies'),JSON.stringify(dirs));
      const scan=await nas.scan({id:'movies',type:'remote',remote:{...remote,folder:'Movies'}});
      assert.equal(scan.rows.length,1);assert.equal(scan.rows[0].size,Buffer.byteLength('test-media-bytes'));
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
      const root={id:'movies',type:'remote',enabled:true,remote:{...remote,folder:'Movies'}};
      const current=store.config();current.roots=[root];store.saveConfig(current);
      nas.storage={remote:objects};
      const original=await nas.ensure({...scan.rows[0],root_id:root.id});
      assert.equal(await (await fetch(original)).text(),'test-media-bytes');
      const storage=new MediaStorage(store,dir);storage.remote=objects;await storage.init(dir);
      repo=new NativeRepository(loc,current.network,storage);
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
      assert.equal((await objects.inspect(loc)).cache,0);
      await repo.unpin(cid);
      console.log(protocol+' real native source, canonical CID acquisition, range read and removal passed');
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
