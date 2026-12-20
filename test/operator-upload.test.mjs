import {startHostWorker} from './host-worker-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {once} from 'node:events';
import {createHash, randomBytes} from 'node:crypto';
test('operator uploads go to any writable folder and publish without review', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'rt2-operator-upload-'));
  t.after(() => fs.rm(dir,{force:true,recursive:true}));
  const folder = path.join(dir,'Movies');
  await fs.mkdir(path.join(folder,'Shorts: 2026'),{recursive:true});
  await startHostWorker(t,dir);
  const http = await import('node:http');
  const {Store} = await import('../server/store.mjs');
  const {Contributions} = await import('../server/public/contributions.mjs');
  const {MediaStorage} = await import('../server/cache/media-storage.mjs');
  const data = path.join(dir,'app');
  const store = new Store(data);
  const c = store.config();
  c.roots = [{id:'movies',enabled:true,writable:true,mount:'Films',remote:{protocol:'host',mount:'/',folder:'/Movies'}}];
  c.folders = [];
  store.saveConfig(c);
  const owner = new Contributions(store,data);
  owner.storage = new MediaStorage(store,data);
  const server = http.createServer((req,res) => owner.upload(req,res,req.url,req.headers['x-operator'] === '1'));
  server.listen(0); await once(server,'listening');
  t.after(async () => { server.close(); server.closeAllConnections(); await owner.close(); store.close(); });
  const url = 'http://127.0.0.1:' + server.address().port + '/submission';
  const post = (body, operator) => fetch(url,{method:'POST',body:JSON.stringify(body),headers:{
    authorization:'Bearer '+randomBytes(32).toString('hex'),'content-type':'application/json',...(operator?{'x-operator':'1'}:{})}});
  // The public side cannot use a folder that does not accept contributions.
  assert.equal((await post({destination:'Films/Shorts: 2026',files:[{path:'a.mp4',size:3}]},false)).status,403);
  assert.equal((await post({destination:'Films/Shorts: 2026',files:[{path:'notes.txt',size:3}]},true)).status,400);
  const wav = Buffer.alloc(44+8000,128);
  wav.write('RIFF'); wav.writeUInt32LE(wav.length-8,4); wav.write('WAVEfmt ',8);
  wav.writeUInt32LE(16,16); wav.writeUInt16LE(1,20); wav.writeUInt16LE(1,22);
  wav.writeUInt32LE(8000,24); wav.writeUInt32LE(8000,28); wav.writeUInt16LE(1,32);
  wav.writeUInt16LE(8,34); wav.write('data',36); wav.writeUInt32LE(8000,40);
  const token = randomBytes(32).toString('hex');
  const headers = {authorization:'Bearer '+token,'x-operator':'1'};
  const created = await fetch(url,{method:'POST',headers:{...headers,'content-type':'application/json'},
    body:JSON.stringify({destination:'Films/Shorts: 2026',files:[{path:'clip.wav',size:wav.length}]})});
  assert.equal(created.status,200,await created.clone().text());
  const {files:[file]} = await created.json();
  const digest = createHash('sha256').update(wav).digest('hex');
  const put = await fetch(url+'/'+file.id,{method:'PUT',headers:{...headers,'upload-offset':'0',
    'upload-checksum':digest,'content-type':'application/octet-stream'},body:wav});
  assert.deepEqual(await put.json(),{received:wav.length,state:'pending'});
  const target = path.join(folder,'Shorts: 2026','clip.wav');
  const state = () => owner.list().find((r) => r.id === file.id).state;
  for (let i = 0; i < 200 && state() !== 'published'; i++) await new Promise(r => setTimeout(r,50));
  assert.deepEqual(await fs.readFile(target),wav);
  assert.equal(owner.list().find((r) => r.id === file.id).state,'published');
});
