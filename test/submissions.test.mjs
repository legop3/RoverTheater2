import {startHostWorker} from './host-worker-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {once} from 'node:events';
import {randomBytes} from 'node:crypto';
import http from 'node:http';
import {tusCreate,tusPatch,tusOffset} from './submit-fixture.mjs';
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

test('public uploads write only inside the selected host library, resume after restart and keep a batch in one folder', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'rt2-submission-'));
  t.after(() => fs.rm(dir,{force:true,recursive:true}));
  const folder = path.join(dir,'Movies');
  await fs.mkdir(folder);
  await startHostWorker(t,dir);
  const {Store} = await import('../server/store.mjs');
  const {Contributions} = await import('../server/public/contributions.mjs');
  const {MediaStorage} = await import('../server/cache/media-storage.mjs');
  const data = path.join(dir,'app');
  let store,owner,server,endpoint;
  async function start() {
    store = new Store(data);
    const c=store.config();
    c.roots=[{id:'movies',enabled:true,writable:true,remote:{protocol:'host',mount:'/',folder:'/Movies'}}];
    c.folders=[{path:'',contributions:'folders'}];
    c.contributions={...c.contributions,limitBatchSize:true,maxBatchMB:1};
    store.saveConfig(c);
    owner=new Contributions(store,data);
    owner.storage=new MediaStorage(store,data);
    server=owner.listen(0);
    await once(server,'listening');
    endpoint='http://127.0.0.1:'+server.address().port+'/files';
  }
  async function stop() {
    if (!server) return;
    const closed=once(server,'close');
    server.close();server.closeAllConnections();await closed;
    await owner.close();store.close();server=null;
  }
  t.after(stop);
  await start();
  const token=randomBytes(32).toString('hex');
  const url=await tusCreate(endpoint,token,{path:'Nested/movie.mp4'},6);
  const id=url.split('/').pop();
  assert.equal(await tusPatch(url,token,0,Buffer.from('one')),3);
  assert.equal((await fs.readdir(folder)).join(),'.rovertheater2-pending');
  await stop();await start();
  const again=endpoint+'/'+id;
  assert.equal(await tusOffset(again,token),3);
  await assert.rejects(tusPatch(again,token,0,Buffer.from('one')),{status:409});
  await assert.rejects(tusOffset(again,randomBytes(32).toString('hex')),{status:404},'another batch cannot see it');
  // A connection that drops part way keeps the bytes that arrived.
  const cut=await new Promise((resolve,reject)=>{
    const req=http.request(again,{method:'PATCH',headers:{'tus-resumable':'1.0.0',authorization:'Bearer '+token,
      'content-type':'application/offset+octet-stream','upload-offset':'3','content-length':'3'}});
    req.on('error',()=>{});req.on('close',resolve);req.on('response',reject);
    req.write('t',()=>setTimeout(()=>{req.destroy();},300));
  });
  for (let i=0;i<50 && await tusOffset(again,token)!==4;i++) await new Promise(r=>setTimeout(r,20));
  assert.equal(await tusOffset(again,token),4);
  assert.equal(await tusPatch(again,token,4,Buffer.from('wo')),6);
  const pending=path.join(folder,'.rovertheater2-pending');
  const entries=await fs.readdir(pending);
  assert.equal(entries.length,1);
  assert.equal(await fs.readFile(path.join(pending,entries[0]),'utf8'),'onetwo');
  assert.equal(owner.list().find(row=>row.id===id).state,'pending');
  await assert.rejects(owner.review(id,'approve'),/supported media/);
  await owner.review(id,'reject');
  assert.equal(owner.list().find(row=>row.id===id).state,'rejected');
  assert.deepEqual(await fs.readdir(pending),[]);
  // One batch: one folder, and its total within the limit.
  await fs.mkdir(path.join(folder,'Other'));
  await assert.rejects(tusCreate(endpoint,token,{path:'b.mp4',destination:'Other'},3),{status:409});
  await assert.rejects(tusCreate(endpoint,token,{path:'big.mp4'},999995),/Batch exceeds/);
  const wav=Buffer.alloc(44+8000,128);
  wav.write('RIFF'); wav.writeUInt32LE(wav.length-8,4); wav.write('WAVEfmt ',8);
  wav.writeUInt32LE(16,16); wav.writeUInt16LE(1,20); wav.writeUInt16LE(1,22);
  wav.writeUInt32LE(8000,24); wav.writeUInt32LE(8000,28); wav.writeUInt16LE(1,32);
  wav.writeUInt16LE(8,34); wav.write('data',36); wav.writeUInt32LE(8000,40);
  const next=randomBytes(32).toString('hex');
  const songUrl=await tusCreate(endpoint,next,{path:'Albums/song.wav'},wav.length);
  assert.equal(await tusPatch(songUrl,next,0,wav),wav.length);
  const song={id:songUrl.split('/').pop()};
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
});

test('review pages stay bounded and opening a batch includes all of its files',async t=>{
  const {DatabaseSync}=await import('node:sqlite');
  const {Submissions}=await import('../server/public/submissions.mjs');
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const submissions=new Submissions({store:{db,config:()=>({roots:[]})}});
  const file=db.prepare('INSERT INTO submission_files(id,submission,relative,size,token) VALUES(?,?,?,?,?)');
  for(const batch of ['a'.repeat(64),'b'.repeat(64)]){
    db.prepare('INSERT INTO submissions(id,folder,root_id,root_key,root_identity,destination,created) VALUES(?,?,?,?,?,?,?)').run(batch,'hash','root','key','identity','',1);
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
