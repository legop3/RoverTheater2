import {startHostWorker} from './host-worker-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {once} from 'node:events';
import {createHash, randomBytes} from 'node:crypto';
import {announcementLines, Announcements} from '../server/mrr/announcements.mjs';

test('contribution announcements group by contributor and folder', () => {
  assert.deepEqual(announcementLines([
    {kind:'arrived',who:'Bweeble',folder:'Clips',name:'a.mp4'},
    {kind:'arrived',who:'Bweeble',folder:'Clips',name:'b.mkv'},
    {kind:'arrived',who:'',folder:'Music/New',name:'song.mp3'},
    {kind:'approved',folder:'Clips',name:'a.mp4'},
  ]), ['Bweeble contributed to Clips: a, b', 'Someone contributed to Music/New: song', 'Approved in Clips: a']);
  const many = Array.from({length:5}, (_, i) => ({kind:'approved', folder:'', name:'t' + i + '.mp4'}));
  assert.deepEqual(announcementLines(many), ['Approved in the library: t0, t1, t2 +2 more']);
  const folders = Array.from({length:6}, (_, i) => ({kind:'approved', folder:'F' + i, name:'x.mp4'}));
  assert.deepEqual(announcementLines(folders).slice(-1), ['3 more contribution updates']);
});

test('announcements wait for the batch and keep a minute apart', () => {
  let now = 0, timers = [];
  const sent = [];
  const a = new Announcements((lines) => sent.push(lines), {clock:() => now, schedule:(f, ms) => { timers.push({f, at:now + ms}); return {}; }, cancel() {}});
  const run = () => { const t = timers.shift(); now = t.at; t.f(); };
  a.arrived('Bo', 'Clips', 'a.mp4');
  a.arrived('Bo', 'Clips', 'b.mp4');
  assert.equal(timers.length, 1);
  assert.equal(timers[0].at, 10000);
  run();
  assert.deepEqual(sent, [['Bo contributed to Clips: a, b']]);
  a.approved('Clips', 'a.mp4');
  assert.equal(timers[0].at, 70000, 'the next message waits a minute after the last');
  run();
  assert.deepEqual(sent.at(-1), ['Approved in Clips: a']);
});

test('a public contribution is announced with its contributor, then on approval', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'rt2-announce-'));
  t.after(() => fs.rm(dir,{force:true,recursive:true}));
  await fs.mkdir(path.join(dir,'Movies','Inbox'),{recursive:true});
  await startHostWorker(t,dir);
  const http = await import('node:http');
  const {Store} = await import('../server/store.mjs');
  const {Contributions} = await import('../server/public/contributions.mjs');
  const {MediaStorage} = await import('../server/cache/media-storage.mjs');
  const data = path.join(dir,'app');
  const store = new Store(data);
  const c = store.config();
  c.roots = [{id:'movies',enabled:true,writable:true,mount:'Films',remote:{protocol:'host',mount:'/',folder:'/Movies'}}];
  c.folders = [{path:'Films/Inbox',contributions:'files'}];
  store.saveConfig(c);
  const owner = new Contributions(store,data);
  owner.storage = new MediaStorage(store,data);
  const events = [];
  owner.announcements = {arrived:(...x) => events.push(['arrived',...x]), approved:(...x) => events.push(['approved',...x])};
  const server = http.createServer((req,res) => owner.upload(req,res,req.url));
  server.listen(0); await once(server,'listening');
  t.after(async () => { server.close(); server.closeAllConnections(); await owner.close(); store.close(); });
  const url = 'http://127.0.0.1:' + server.address().port + '/submission';
  const wav = Buffer.alloc(44+8000,128);
  wav.write('RIFF'); wav.writeUInt32LE(wav.length-8,4); wav.write('WAVEfmt ',8);
  wav.writeUInt32LE(16,16); wav.writeUInt16LE(1,20); wav.writeUInt16LE(1,22);
  wav.writeUInt32LE(8000,24); wav.writeUInt32LE(8000,28); wav.writeUInt16LE(1,32);
  wav.writeUInt16LE(8,34); wav.write('data',36); wav.writeUInt32LE(8000,40);
  const headers = {authorization:'Bearer '+randomBytes(32).toString('hex')};
  const created = await fetch(url,{method:'POST',headers:{...headers,'content-type':'application/json'},
    body:JSON.stringify({destination:'Films/Inbox',name:' Bweeble\n',files:[{path:'clip.wav',size:wav.length}]})});
  assert.equal(created.status,200,await created.clone().text());
  const {files:[file]} = await created.json();
  const put = await fetch(url+'/'+file.id,{method:'PUT',headers:{...headers,'upload-offset':'0',
    'upload-checksum':createHash('sha256').update(wav).digest('hex'),'content-type':'application/octet-stream'},body:wav});
  assert.equal((await put.json()).state,'pending');
  assert.deepEqual(events,[['arrived','Bweeble','Films/Inbox','clip.wav']]);
  owner.submissions.approve(file.id);
  for (let i = 0; i < 200 && events.length < 2; i++) await new Promise(r => setTimeout(r,50));
  assert.deepEqual(events[1],['approved','Films/Inbox','clip.wav']);
});
