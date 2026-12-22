import {startHostWorker} from './host-worker-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { Server } from 'socket.io';
import { setTimeout as sleep } from 'node:timers/promises';
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';

test('capture a hosted MRR video through the native worker, restart after outage and preserve collisions', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rt2-replays-'));
  t.after(() => fs.rm(dir, { recursive:true, force:true }));
  const folder = path.join(dir,'Movies');
  await fs.mkdir(folder);
  await startHostWorker(t,dir);
  const { ReplayCapture, replaySource } = await import('../server/jobs/kinds/replay.mjs');
  const { Store } = await import('../server/store.mjs');
  const { MediaStorage } = await import('../server/cache/media-storage.mjs');
  const { bindLibrary } = await import('../server/jobs/primitives.mjs');
  const { newTheater } = await import('../server/config.mjs');
  const film = path.join(dir,'fixture.mp4');
  execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','color=s=128x72:d=1','-c:v','mpeg4',film]);
  const bytes = await fs.readFile(film);
  let calls = 0, interrupt = false;
  const server = createServer((req,res) => {
    calls++;
    res.writeHead(200,{'Content-Length':bytes.length,'Content-Type':'video/mp4'});
    if (interrupt) {
      res.write(bytes.subarray(0, 100));
      setTimeout(() => res.destroy(), 10);
    } else res.end(bytes);
  });
  const io = new Server(server);
  io.on('connection', socket => {
    socket.on('nickname:set', (_, ack) => ack({ success:true }));
    socket.on('session:setRole', (_, ack) => ack({ success:true }));
    socket.on('session:resync', () => socket.emit('session:sync', { mode:'open', users:[] }, 1));
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(() => io.close());
  const room = 'http://127.0.0.1:' + server.address().port;
  const event = { jobId:'test-1', status:'ready', title:'Drive', ts:1750000000000,
    size:bytes.length, url:'/media/replays/Drive%201750000000000.mp4' };
  for (const url of ['http://other.example/media/replays/Drive%201750000000000.mp4',
    '/admin', '/media/replays/a%2Fb%201750000000000.mp4', 'https://cdn.discordapp.com.attacker.example/attachments/1/2/a.mp4'])
    assert.equal(replaySource(room, {...event,url}), null);
  assert.ok(replaySource(room, {...event,url:'https://cdn.discordapp.com/attachments/1/2/a.mp4?ex=value'}));

  const data = path.join(dir,'app');
  let store = new Store(data);
  const config = store.config();
  config.roots = [{id:'movies', enabled:true, remote:{protocol:'host',mount:'/',folder:'/Movies'}}];
  config.theaters.push(newTheater());
  config.mrrUrl = room;
  store.saveConfig(config);
  let scans = 0, folders = [];
  const start = () => new ReplayCapture(store, { scan:async () => scans++, writable:() => true,
    folders:() => ({ folders, errors:[] }) }, new MediaStorage(store,data));
  let capture = start();
  t.after(async () => { await capture.jobs.close(); store.close(); });
  await capture.receive(room,event);
  assert.equal(calls,0);
  folders = [{path:'Replays',replays:true}];
  // Bound while the library is online; the next replay finds it gone.
  capture.bind(await bindLibrary(config.roots[0]));
  await capture.receive('https://unconfigured.example',event);
  assert.equal(capture.status().pending,0);
  await fs.rename(folder,folder+'-offline');
  await capture.receive(room,event);
  assert.equal(capture.status().pending,1);
  assert.equal(capture.protectsPath('movies','Replays/'+replaySource(room,event).folder),true);
  assert.equal(capture.protectsPath('movies','Replay'),false);
  assert.equal(capture.protectsPath('other','Replays'),false);
  assert.ok(capture.status().failure);
  await capture.jobs.close();
  store.close();
  await fs.mkdir(folder);
  store = new Store(data);
  store.db.exec("UPDATE jobs SET retry_at=1 WHERE kind='replay' AND state='failed'");
  capture = start();
  await capture.jobs.recover('replay');
  assert.equal(capture.status().pending,1);
  assert.deepEqual(await fs.readdir(folder), []);
  await capture.jobs.close();
  store.close();
  await fs.rmdir(folder);
  await fs.rename(folder+'-offline', folder);
  const job = replaySource(room,event);
  const target = path.join(folder, 'Replays', job.folder);
  await fs.mkdir(target,{recursive:true});
  await fs.writeFile(path.join(target,job.name),'original');
  store = new Store(data);
  store.db.exec("UPDATE jobs SET retry_at=1 WHERE kind='replay' AND state='failed'");
  capture = start();
  await capture.jobs.recover('replay');
  assert.deepEqual(capture.status(), { saved:1,pending:0,failure:null });
  assert.equal(capture.protectsPath('movies','Replays'),false);
  await capture.receive(room,event);
  assert.equal(calls,1);
  assert.equal(scans,1);
  assert.equal(await fs.readFile(path.join(target,job.name),'utf8'),'original');
  const files = await fs.readdir(target);
  assert.equal(files.length,2);
  assert.deepEqual(await fs.readFile(path.join(target,files.find(n=>n!==job.name))),bytes);
  assert.deepEqual(await fs.readdir(path.join(folder,'.rovertheater2-pending')),[]);

  // A real spectator socket delivers duplicate ready events during a truncated response.
  const { Rooms } = await import('../server/mrr/connection.mjs');
  const rooms = new Rooms();
  rooms.on('replay', (r, ready) => capture.receive(r.url, ready));
  try {
    rooms.want('test', [room]);
    for (let i=0; !rooms.get(room)?.ready; i++) {
      assert.ok(i<200, 'spectator handshake');
      await sleep(20);
    }
    interrupt = true;
    const next = { ...event, jobId:'test-2', title:'Race' };
    io.emit('replay:ready', next);
    io.emit('replay:ready', next);
    for (let i=0; !capture.status().failure; i++) {
      assert.ok(i<200, 'interrupted capture was journaled');
      await sleep(20);
    }
    assert.equal(calls,2);
    assert.equal(capture.status().pending,1);
    assert.equal((await fs.readdir(target)).length,2);
    assert.equal((await fs.readdir(path.join(folder,'.rovertheater2-pending'))).length,1);
    await capture.jobs.close();
    store.close();
    store = new Store(data);
    store.db.exec("UPDATE jobs SET retry_at=1 WHERE kind='replay' AND state='failed'");
    capture = start();
    interrupt = false;
    await capture.jobs.recover('replay');
    assert.deepEqual(capture.status(), { saved:2,pending:0,failure:null });
    assert.deepEqual(await fs.readFile(path.join(target,replaySource(room,next).name)),bytes);
    assert.deepEqual(await fs.readdir(path.join(folder,'.rovertheater2-pending')),[]);
  } finally { rooms.close(); }
});

test('a replay announced under the public URL downloads over the LAN address', async () => {
  const { replaySource } = await import('../server/jobs/kinds/replay.mjs');
  const event = { status: 'ready', jobId: 'j1', ts: 1766000000000, size: 10, title: 'Run',
    url: 'https://rover.example/media/replays/Run 1766000000000.mp4' };
  const job = replaySource('http://192.168.0.86:8080', event, 'https://rover.example');
  assert.equal(job.url, 'http://192.168.0.86:8080/media/replays/Run%201766000000000.mp4');
  assert.equal(job.folder, 'Other');
  assert.equal(replaySource('http://192.168.0.86:8080', event), null);
});

test('replays go in a folder per rover or camera, named by local time and the requester title', async () => {
  const { replayFolderName, replayFileName } = await import('../server/jobs/kinds/replay.mjs');
  const rover = (label) => ({ type: 'rover', id: label.toLowerCase(), label });
  assert.equal(replayFolderName([rover('Cozmo')]), 'Cozmo');
  assert.equal(replayFolderName([rover('Cozmo'), rover('WALL-E'), rover('Cozmo')]), 'Cozmo + WALL-E');
  assert.equal(replayFolderName([1, 2, 3, 4, 5].map((n) => rover('R' + n))), 'R1 + R2 + R3 + 2 more');
  assert.equal(replayFolderName([{ type: 'room', id: 'cam', label: 'Room: Cams/Main' }]), 'Room Cams Main');
  assert.equal(replayFolderName(undefined), 'Other');
  const ts = new Date(2026, 11, 20, 19, 17, 36).getTime();
  assert.equal(replayFileName({ ts, title: 'Replay: Cozmo' }), '2026-12-20 19-17-36.mp4');
  assert.equal(replayFileName({ ts, title: 'wut' }), '2026-12-20 19-17-36 wut.mp4');
  assert.equal(replayFileName({ ts }), '2026-12-20 19-17-36.mp4');
});
