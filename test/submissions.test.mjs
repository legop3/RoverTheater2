import {startHostWorker} from './host-worker-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {once} from 'node:events';
import http from 'node:http';
import {put} from './submit-fixture.mjs';

const config = {destinations:[{path:'Films',subfolders:true}], limitFileSize:true, maxFileMB:1};
test('an upload is checked against its folder, subfolder policy, media type and file size', async () => {
  const {checkUpload} = await import('../server/public/manifest.mjs');
  assert.equal(checkUpload({folder:'Films',path:'Family/a.mp4',size:600000},config),'Family/a.mp4');
  assert.throws(() => checkUpload({folder:'Films',path:'a.mp4',size:1000001},config), /exceeds/);
  assert.equal(checkUpload({folder:'Films',path:'a.mp4',size:1000001},{...config,limitFileSize:false}),'a.mp4');
  assert.throws(() => checkUpload({folder:'Films',path:'a.txt',size:1},config), /supported/);
  assert.throws(() => checkUpload({folder:'Films',path:'../a.mp4',size:1},config));
  assert.throws(() => checkUpload({folder:'Films',path:'Family/a.mp4',size:1},{...config,destinations:[{path:'Films',subfolders:false}]}), /disabled/);
  assert.throws(() => checkUpload({folder:'Private',path:'a.mp4',size:1},config), /destination/);
});

test('public uploads write only inside the selected host library, survive a restart and leave nothing when cut', async t => {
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
    c.contributions={...c.contributions,limitFileSize:true,maxFileMB:1};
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
  const id=await put(endpoint,{path:'Nested/movie.mp4'},Buffer.from('onetwo'));
  const pending=path.join(folder,'.rovertheater2-pending');
  assert.deepEqual(await fs.readdir(folder),['.rovertheater2-pending']);
  const entries=await fs.readdir(pending);
  assert.equal(entries.length,1);
  assert.equal(await fs.readFile(path.join(pending,entries[0]),'utf8'),'onetwo');
  await stop();await start();
  assert.equal(owner.list().find(row=>row.id===id).state,'pending');
  await assert.rejects(owner.review(id,'approve'),/supported media/);
  await owner.review(id,'reject');
  assert.equal(owner.list().find(row=>row.id===id).state,'rejected');
  assert.deepEqual(await fs.readdir(pending),[]);
  // A connection that drops part way leaves no file and no row.
  await new Promise((resolve)=>{
    const req=http.request(endpoint+'?path=cut.mp4',{method:'PUT',headers:{'content-length':'6'}});
    req.on('error',()=>{});req.on('close',resolve);
    req.write('one',()=>setTimeout(()=>req.destroy(),300));
  });
  for (let i=0;i<100 && owner.list().length!==1;i++) await new Promise(r=>setTimeout(r,20));
  assert.equal(owner.list().length,1);
  assert.deepEqual(await fs.readdir(pending),[]);
  // Refusals: a folder that takes no uploads, a file over the limit, a body shorter than its length.
  await fs.mkdir(path.join(folder,'Other'));
  await assert.rejects(put(endpoint,{path:'b.mp4',folder:'Other'},Buffer.from('b')),{status:400});
  await assert.rejects(put(endpoint,{path:'big.mp4'},Buffer.alloc(1000001)),/exceeds/);
  const lengthless=await fetch(endpoint+'?path=a.mp4',{method:'POST',body:'x'});
  assert.equal(lengthless.status,405);
  const wav=Buffer.alloc(44+8000,128);
  wav.write('RIFF'); wav.writeUInt32LE(wav.length-8,4); wav.write('WAVEfmt ',8);
  wav.writeUInt32LE(16,16); wav.writeUInt16LE(1,20); wav.writeUInt16LE(1,22);
  wav.writeUInt32LE(8000,24); wav.writeUInt32LE(8000,28); wav.writeUInt16LE(1,32);
  wav.writeUInt16LE(8,34); wav.write('data',36); wav.writeUInt32LE(8000,40);
  const song={id:await put(endpoint,{path:'Albums/song.wav'},wav)};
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

test('review pages stay bounded',async t=>{
  const {DatabaseSync}=await import('node:sqlite');
  const {Submissions}=await import('../server/public/submissions.mjs');
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const submissions=new Submissions({store:{db,config:()=>({roots:[]})}});
  const file=db.prepare(`INSERT INTO submission_files(id,folder,root_id,root_key,root_identity,destination,relative,size,token,created)
    VALUES(?,'','root','key','identity','',?,1,?,?)`);
  for(let i=0;i<260;i++)file.run('f'+i,i+'.wav','t'+i,i);
  const page=query=>submissions.operatorPage(new URLSearchParams(query));
  assert.equal(page('').total,260);
  assert.equal(page('').items.length,100);
  assert.equal(page('offset=200').items.length,60);
  assert.equal(page('').items[0].name,'259.wav');
  assert.throws(()=>page('offset=-1'),/Invalid/);
});
