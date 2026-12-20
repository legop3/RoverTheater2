import {startHostWorker} from './host-worker-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {once} from 'node:events';
import {createHash, randomBytes} from 'node:crypto';
import {submissionManifest} from '../server/public/manifest.mjs';

const config = {destinations:[{path:'Films',subfolders:true}], limitFileSize:true, maxFileMB:1,
  limitBatchSize:true, maxBatchMB:1};
test('manifest validates the complete tree, destination policy and aggregate size', () => {
  const manifest = (...paths) => ({destination:'Films', files:paths.map(path => ({path,size:600000}))});
  assert.equal(submissionManifest(manifest('Family/a.mp4'),config).total,600000);
  assert.throws(() => submissionManifest(manifest('Family/a.mp4','Family/b.mp4'),config), /Batch exceeds/);
  assert.throws(() => submissionManifest(manifest('Family/a.mp4','family/b.mp4'),config), /conflict/);
  assert.throws(() => submissionManifest(manifest('a.mp4','a.mp4/b.mp4'),config), /conflict/);
  assert.throws(() => submissionManifest(manifest('Family/a.mp4'),{...config,destinations:[{path:'Films',subfolders:false}]}), /disabled/);
  assert.throws(() => submissionManifest({...manifest('a.mp4'),destination:'Private'}, config), /destination/);
});

test('public batch writes verified chunks only inside the selected host library and resumes after restart', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'rt2-submission-'));
  t.after(() => fs.rm(dir,{force:true,recursive:true}));
  const folder = path.join(dir,'Movies');
  await fs.mkdir(folder);
  await startHostWorker(t,dir);
  const {Store} = await import('../server/store.mjs');
  const {Contributions} = await import('../server/public/contributions.mjs');
  const {MediaStorage} = await import('../server/cache/media-storage.mjs');
  const data = path.join(dir,'app');
  let store,owner,server,url;
  async function start() {
    store = new Store(data);
    const c=store.config();
    c.roots=[{id:'movies',enabled:true,writable:true,remote:{protocol:'host',mount:'/',folder:'/Movies'}}];
    c.folders=[{path:'',contributions:'folders'}];
    store.saveConfig(c);
    owner=new Contributions(store,data);
    owner.storage=new MediaStorage(store,data);
    server=owner.listen(0);
    await once(server,'listening');
    url='http://127.0.0.1:'+server.address().port+'/submission';
  }
  async function stop() {
    if (!server) return;
    const closed=once(server,'close');
    server.close();server.closeAllConnections();await closed;
    await owner.close();store.close();server=null;
  }
  t.after(stop);
  await start();
  const headers={authorization:'Bearer '+randomBytes(32).toString('hex')};
  const manifest={destination:'',files:[{path:'Nested/movie.mp4',size:6}]};
  const send=()=>fetch(url,{method:'POST',headers:{...headers,'content-type':'application/json'},body:JSON.stringify(manifest)});
  const response=await send();
  assert.equal(response.status,200,await response.clone().text());
  const {files:[file]}=await response.json();
  assert.equal((await (await send()).json()).files[0].id,file.id);
  async function chunk(offset,data) {
    const digest=createHash('sha256').update(data).digest('hex');
    const r=await fetch(url+'/'+file.id,{method:'PUT',headers:{...headers,'upload-offset':String(offset),
      'upload-checksum':digest,'content-type':'application/octet-stream'},body:data});
    assert.equal(r.status,200,await r.clone().text());
    return r.json();
  }
  assert.deepEqual(await chunk(0,'one'),{received:3,state:'uploading'});
  assert.equal((await fs.readdir(folder)).join(),'.rovertheater2-pending');
  await stop();await start();
  const resumed=(await (await fetch(url,{headers})).json()).files[0];
  assert.equal(resumed.received,3);
  const checksum=createHash('sha256').update('one').digest('hex');
  assert.equal(resumed.prefix,createHash('sha256').update(checksum).digest('hex'));
  assert.deepEqual(await chunk(0,'one'),{received:3,state:'uploading'});
  assert.deepEqual(await chunk(3,'two'),{received:6,state:'pending'});
  const pending=path.join(folder,'.rovertheater2-pending');
  const entries=await fs.readdir(pending);
  assert.equal(entries.length,1);
  assert.equal(await fs.readFile(path.join(pending,entries[0]),'utf8'),'onetwo');
  await assert.rejects(owner.review(file.id,'approve'),/supported media/);
  await owner.review(file.id,'reject');
  assert.equal(owner.list().find(row=>row.id===file.id).state,'rejected');
  assert.deepEqual(await fs.readdir(pending),[]);
  const wav=Buffer.alloc(44+8000,128);
  wav.write('RIFF'); wav.writeUInt32LE(wav.length-8,4); wav.write('WAVEfmt ',8);
  wav.writeUInt32LE(16,16); wav.writeUInt16LE(1,20); wav.writeUInt16LE(1,22);
  wav.writeUInt32LE(8000,24); wav.writeUInt32LE(8000,28); wav.writeUInt16LE(1,32);
  wav.writeUInt16LE(8,34); wav.write('data',36); wav.writeUInt32LE(8000,40);
  const nextHeaders={authorization:'Bearer '+randomBytes(32).toString('hex')};
  const batchResponse=await fetch(url,{method:'POST',headers:{...nextHeaders,'content-type':'application/json'},
    body:JSON.stringify({destination:'',files:[{path:'Albums/song.wav',size:wav.length}]})});
  const {files:[song]}=await batchResponse.json();
  const upload=await fetch(url+'/'+song.id,{method:'PUT',headers:{...nextHeaders,
    'upload-offset':'0','upload-checksum':createHash('sha256').update(wav).digest('hex'),
    'content-type':'application/octet-stream'},body:wav});
  assert.equal(upload.status,200,await upload.clone().text());
  const preview=[];
  await owner.submissions.preview(song.id,async stream=>{for await(const chunk of stream)preview.push(chunk);});
  assert.deepEqual(Buffer.concat(preview),wav);
  const sample = [];
  await owner.submissions.preview(song.id, async stream => {
    for await (const chunk of stream) sample.push(chunk);
  }, undefined, {start: 7, length: 11});
  assert.deepEqual(Buffer.concat(sample), wav.subarray(7,18));
  await fs.mkdir(path.join(folder,'Albums'));
  await fs.writeFile(path.join(folder,'Albums/song.wav'),'original');
  await assert.rejects(owner.review(song.id,'approve'));
  assert.equal(await fs.readFile(path.join(folder,'Albums/song.wav'),'utf8'),'original');
  assert.equal(owner.list().find(r=>r.id===song.id).state,'pending');
  const results = await owner.reviewBatch([{id:song.id,path:'Albums/Live/reviewed.wav'}, {id:'missing'}], 'rename');
  assert.equal(results[0].ok,true);
  assert.match(results[1].error,/Unknown/);
  assert.equal(owner.list().find(r=>r.id===song.id).name,'Albums/Live/reviewed.wav');
  assert.equal(owner.submissions.protectsPath('movies','Albums/Live'),true);
  assert.equal(owner.submissions.protectsPath('movies','Albums/Liv'),false);
  assert.equal(owner.submissions.protectsPath('other','Albums'),false);
  await owner.review(song.id,'approve');
  assert.equal(owner.submissions.protectsPath('movies','Albums'),false);
  assert.deepEqual(await fs.readFile(path.join(folder,'Albums/Live/reviewed.wav')),wav);
  assert.deepEqual(await fs.readdir(pending),[]);
  assert.equal(owner.list().find(r=>r.id===song.id).state,'published');
  const other=await fetch(url,{headers:{authorization:'Bearer '+randomBytes(32).toString('hex')}});
  assert.equal(other.status,404);
});

test('review pages stay bounded and opening a batch includes all of its files',async t=>{
  const {DatabaseSync}=await import('node:sqlite');
  const {Submissions}=await import('../server/public/submissions.mjs');
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const submissions=new Submissions({store:{db,config:()=>({roots:[]})}});
  const file=db.prepare('INSERT INTO submission_files(id,submission,relative,size,token) VALUES(?,?,?,?,?)');
  for(const batch of ['a'.repeat(64),'b'.repeat(64)]){
    db.prepare('INSERT INTO submissions(id,manifest_hash,root_id,root_key,root_identity,destination,created) VALUES(?,?,?,?,?,?,?)').run(batch,'hash','root','key','identity','',1);
    for(let i=0;i<130;i++)file.run(batch+i,batch,i+'.wav',1,batch+i);
  }
  const page=query=>submissions.operatorPage(new URLSearchParams(query));
  assert.equal(page('').total,260);
  assert.equal(page('').items.length,100);
  assert.equal(page('offset=200').items.length,60);
  assert.equal(page('batch='+'a'.repeat(64)).items.length,130);
  assert.equal(page('offset=130').items[0].batch,'a'.repeat(64));
  assert.throws(()=>page('offset=-1'),/Invalid/);
});
