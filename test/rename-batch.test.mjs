import {startHostWorker} from './host-worker-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

test('batch rename preserves collisions, continues independent changes and rejects stale plans', async t => {
  const mount = await fs.mkdtemp(path.join(os.tmpdir(),'rt2-batch-'));
  t.after(()=>fs.rm(mount,{recursive:true,force:true}));
  await fs.mkdir(path.join(mount,'Movies'));
  await startHostWorker(t,mount);
  const {LibraryFilesystem} = await import('../server/storage/library.mjs');
  const root = {id:'test',enabled:true,writable:true,remote:{protocol:'host',folder:'/Movies',mount:'/'}};
  const adapter = new LibraryFilesystem(root);
  const file = name => path.join(mount,'Movies',name);
  for (const name of ['a','b','c','taken']) await fs.writeFile(file(name),name);
  const {version} = await adapter.directory('',{});
  const result = await adapter.renameBatch('',[
    {name:'a',newName:'first'}, {name:'b',newName:'taken'}, {name:'c',newName:'last'},
  ],version);
  assert.deepEqual(result.results.map(r=>r.ok),[true,false,true]);
  const stale = await adapter.renameBatch('',[{name:'b',newName:'second'}],version);
  assert.match(stale.results[0].error,/changed/);
  for (const [name,data] of Object.entries({first:'a',b:'b',taken:'taken',last:'c'}))
    assert.equal(await fs.readFile(file(name),'utf8'),data);

  const {Library} = await import('../server/library/scan.mjs');
  const {Store} = await import('../server/store.mjs');
  const {Nas} = await import('../server/storage/nas.mjs');
  const {MediaStorage} = await import('../server/cache/media-storage.mjs');
  const {rememberContent,linkSource} = await import('../server/library/catalog.mjs');
  const {createHash} = await import('node:crypto');
  const store = new Store(mount);
  t.after(()=>store.close());
  store.config = () => ({roots:[root],storage:[]});
  const library = new Library(store);
  library.storage = new MediaStorage(store,mount);
  library.nas = new Nas(store,mount);
  await fs.writeFile(file('verified.mp4'),'sample');
  await library.scan();
  const row = library.local()[0];
  assert.ok(row, library.health.get('test').error);
  const content = {cid:'b'+'a'.repeat(24),name:row.relative,size:row.size,
    hash:createHash('sha256').update('sample').digest('hex')};
  rememberContent(store.db,content,{verified:true});
  linkSource(store.db,row,content.cid);
  const page = await adapter.directory('',{});
  await library.renameFile('test','','verified.mp4','renamed.mp4',page.version);
  assert.equal(library.local()[0].relative,'renamed.mp4');
  assert.equal(store.files(['test'])[0].cid,content.cid);
  assert.equal(await fs.readFile(file('renamed.mp4'),'utf8'),'sample');

  const {LibraryOperations} = await import('../server/jobs/kinds/library.mjs');
  await library.storage.listen(0);
  t.after(()=>library.storage.close());
  library.nas.storage = library.storage;
  const actions = new LibraryOperations(library);
  const activity = () => actions.jobs.activity().items;
  await fs.mkdir(file('Nested'));
  const move = async (source,destination) => actions.start({root:'test',source,destination,
    version:(await adapter.directory('',{})).version,action:'move'});
  const oldReader = await library.nas.ensure(library.local()[0]);
  await move('renamed.mp4','Nested/sample.mp4');
  assert.equal(library.storage.remote.fromUrl(oldReader),null);
  assert.equal(store.files([root.id])[0].cid,content.cid);
  assert.equal(library.local()[0].relative,'Nested/sample.mp4');
  await move('Nested','Renamed');
  assert.equal(library.local()[0].relative,'Renamed/sample.mp4');
  assert.equal(library.local()[0].cid,content.cid);
  const trash = {root:'test',source:'Renamed',version:(await adapter.directory('',{})).version,action:'trash'};
  assert.throws(()=>actions.start(trash),/Confirm/);
  const {id} = await actions.start({...trash,confirmation:'Renamed'});
  assert.equal(library.local().length,0);
  assert.equal(actions.jobs.get(id).data.outcome,'trashed');
  assert.deepEqual(activity().find(x=>x.id===id).actions,['restore']);
  await fs.mkdir(file('Renamed'));
  await assert.rejects(actions.resume(id,true),/already/);
  await fs.rmdir(file('Renamed'));
  await actions.resume(id);
  assert.equal(await fs.readFile(file('Renamed/sample.mp4'),'utf8'),'sample');
  assert.equal(library.local().length,1);
  // Simulate a process exit immediately after rename, before the journal commit.
  const recovered = await move('Renamed','Recovered');
  store.db.prepare("UPDATE jobs SET state='running' WHERE id=?").run(recovered.id);
  await new LibraryOperations(library).jobs.recover('library');
  assert.equal(actions.jobs.get(recovered.id).data.outcome,'complete');
  assert.equal(await fs.readFile(file('Recovered/sample.mp4'),'utf8'),'sample');

  const target = {...root,id:'second',remote:{...root.remote,folder:'/Other'}};
  await fs.mkdir(path.join(mount,'Other'));
  store.config = () => ({roots:[root,target],storage:[]});
  const destination = path.join(mount,'Other','target.mp4');
  await fs.writeFile(destination,'keep me');
  const request = {root:root.id,source:'Recovered/sample.mp4',action:'move',
    targetRoot:target.id,destination:'target.mp4',version:(await adapter.directory('Recovered',{})).version};
  await assert.rejects(actions.start(request),/exist|collision/i);
  assert.equal(await fs.readFile(destination,'utf8'),'keep me');
  assert.equal(await fs.readFile(file(request.source),'utf8'),'sample');
  await fs.rm(destination);
  const failed = activity().find(x=>x.state==='failed');
  assert.equal(actions.jobs.get(failed.id).data.phase,'publishing');
  const sourceRow = library.local().find(r=>r.relative===request.source);
  const release = library.storage.acquireLease(await library.nas.ensure(sourceRow));
  await assert.rejects(new LibraryOperations(library).resume(failed.id),/in use/);
  assert.equal(await fs.readFile(file(request.source),'utf8'),'sample');
  assert.equal(await fs.readFile(destination,'utf8'),'sample');
  release();
  await new LibraryOperations(library).resume(failed.id);
  assert.equal(await fs.readFile(destination,'utf8'),'sample');
  assert.equal(store.files([target.id])[0].cid,content.cid);
  await assert.rejects(fs.stat(file(request.source)),{code:'ENOENT'});
  await actions.resume(failed.id,true);
  assert.equal(await fs.readFile(file(request.source),'utf8'),'sample');
  assert.deepEqual(await fs.readdir(path.join(mount,'Other','.rovertheater2-pending')),[]);

  // Abandon a failed transfer without modifying the original, the existing
  // destination or a replacement file occupying the journal's private path.
  await assert.rejects(actions.start({...request,version:(await adapter.directory('Recovered',{})).version}),
    /exist|collision/i);
  const collision=activity().find(x=>x.actions.includes('discard'));
  assert.ok(collision);
  assert.throws(()=>actions.discard(collision.id,'wrong path'),/Confirm/);
  const staged=path.join(mount,'Other','.rovertheater2-pending',collision.id);
  await fs.rename(staged,staged+'.saved');
  await fs.writeFile(staged,'replacement');
  await assert.rejects(actions.discard(collision.id,request.source),/identity/i);
  assert.equal(await fs.readFile(staged,'utf8'),'replacement');
  await fs.unlink(staged);
  await fs.rename(staged+'.saved',staged);
  const restarted=new LibraryOperations(library);
  await restarted.resume(collision.id);
  assert.equal(restarted.jobs.get(collision.id).state,'cancelled');
  await assert.rejects(fs.stat(staged),{code:'ENOENT'});
  assert.equal(await fs.readFile(file(request.source),'utf8'),'sample');
  assert.equal(await fs.readFile(destination,'utf8'),'sample');
  assert.throws(()=>restarted.resume(collision.id),/unavailable/);

  const large=Buffer.alloc(4*1024*1024+500,0x4a);
  await fs.writeFile(file('Resume.wav'),large);
  await library.scan();
  const originalFs=library.filesystem.bind(library);
  const offsets=[];
  library.filesystem=async id=>{
    const fs=await originalFs(id);
    if(id!==target.id)return fs;
    const call=fs.call.bind(fs);
    fs.call=async(op,params,options)=>{
      if(op==='pending-append'){
        offsets.push(params.offset);
        if(offsets.length===2)throw Error('Injected interruption');
      }
      return call(op,params,options);
    };
    return fs;
  };
  await assert.rejects(actions.start({...request,source:'Resume.wav',destination:'Resume.wav',
    version:(await adapter.directory('',{})).version}),/Injected interruption/);
  const interrupted=activity().find(x=>x.title==='Transfer Resume.wav');
  assert.equal(interrupted.bytes,4*1024*1024);
  assert.deepEqual(await fs.readFile(file('Resume.wav')),large);
  await new LibraryOperations(library).resume(interrupted.id);
  assert.deepEqual(offsets,[0,4*1024*1024,4*1024*1024]);
  assert.deepEqual(await fs.readFile(path.join(mount,'Other','Resume.wav')),large);
});
