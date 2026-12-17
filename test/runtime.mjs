// Built-image integration test: exercises real ffmpeg, mpv, the separate upload HTTP service and a local MRR Socket.IO fixture. Does not require a physical screen or public service.

// Runs inside the built image, not the Node-only build stage.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Server } from 'socket.io';
import { Store } from '../server/store.mjs';
import { Contributions } from '../server/contributions.mjs';
import { MediaStorage } from '../server/media-storage.mjs';
import { Theater } from '../server/player.mjs';
const exec = promisify(execFile),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Wait for a real asynchronous condition with a bounded deadline.
async function until(label, test, timeout = 30000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const x = test();
    if (x) return x;
    await sleep(100);
  }
  throw Error('Timed out: ' + label);
}
// Isolate persistent state and ensure it can be cleaned up after the test.
const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rt2-runtime-'));
const store = new Store(dir);
let upload, io, server, theater, second;
try {
  const media = path.join(dir, 'generated.mp4');
  await exec(
    'ffmpeg',
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=160x120:rate=10',
      '-t',
      '8',
      '-c:v',
      'mpeg4',
      '-y',
      media,
    ],
    { timeout: 20000 },
  );
  await exec('yt-dlp', ['--version'], { timeout: 10000 });
  const c = store.config();
  c.contributions.enabled = true;
  c.playback.youtube = false;
  c.playback.prefetch = false;
  store.saveConfig(c);
  // Upload actual generated media and verify the approval boundary.
  const contributions = new Contributions(store, dir);
  const storage=new MediaStorage(store,dir);await storage.init(dir);
  contributions.storage=storage;
  upload = contributions.listen(0);
  await new Promise((r) => upload.once('listening', r));
  const u = 'http://127.0.0.1:' + upload.address().port;
  // Check the built public bundle and its asset routes without exposing management endpoints.
  const page = await fetch(u + '/');
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /Contribute media/);
  const asset = html.match(/src="(\/assets\/[^"]+\.js)"/)?.[1];
  assert.ok(asset, html);
  assert.equal((await fetch(u + asset)).status, 200);
  assert.equal((await fetch(u + '/api/config')).status, 404);
  const r = await fetch(u + '/upload', {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream', 'X-Filename': 'generated.mp4' },
    body: await fs.readFile(media),
  });
  assert.equal(r.status, 201);
  const { id } = await r.json();
  assert.equal(contributions.approvedRows().length, 0);
  await contributions.review(id, 'approve');
  assert.equal(contributions.approvedRows().length, 1);
  assert.equal((await fetch(u + '/api/config')).status, 404);
  console.log('PASS: real media upload, quarantine, format validation, approval, API isolation');
  // Explicitly writable /media folders use the same no-replace adapter
  // without granting additional permissions to the default Compose mount.
  const folder=await fs.mkdtemp('/media/rt2-contribution-');
  try{
    const next=store.config();next.roots=[{id:'mounted-destination',path:folder,enabled:true,shareOriginals:false}];
    next.contributions.destinationRoot='mounted-destination';
    const binding=await contributions.publications.validateConfig(next,store.config());
    store.saveConfig(next);contributions.publications.bind(binding);
    const response=await fetch(u+'/upload',{method:'POST',headers:{'Content-Type':'application/octet-stream','X-Filename':'mounted.mp4'},body:await fs.readFile(media)});
    assert.equal(response.status,201,await response.clone().text());
    const {id:publishedId}=await response.json();
    await contributions.review(publishedId,'approve');
    const j=contributions.publications.get(publishedId);
    assert.equal(contributions.get(publishedId).state,'published');
    assert.equal(j.cleanup_done,1);
    assert.deepEqual(await fs.readFile(path.join(folder,j.name)),await fs.readFile(media));
    assert.equal(contributions.approvedRows().length,1);
    await assert.rejects(fs.stat(contributions.file(publishedId)),{code:'ENOENT'});
    console.log('PASS: approved contribution written to explicit mounted media folder');
  }finally{await fs.rm(folder,{recursive:true,force:true});store.saveConfig(c);contributions.publications.bind(null);}
  server = http.createServer();
  io = new Server(server);
  let mode = 'open';
  const messages = [];
  io.on('connection', (s) => {
    s.on('nickname:set', (_, ack) => ack({ success: true }));
    s.on('session:setRole', (_, ack) => ack({ success: true }));
    s.on('session:resync', () => s.emit('session:sync', { mode }, 1));
    s.on('chat:send', (m, ack) => {
      messages.push(m.text);
      ack({ success: true });
    });
  });
  server.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const config = {
    ...c.theaters[0],
    enabled: true,
    autoplay: false,
    mrrUrl: 'http://127.0.0.1:' + server.address().port,
  };
  const library = {
    local: () => contributions.approvedRows(),
    shared: () => [],
    available: () => contributions.approvedRows(),
  };
  theater = new Theater(config, library, store, {
    headless: false,
    spawnProcess: (bin, args, opts) =>
      spawn(bin, [...args, '--vo=null', '--ao=null', '--force-window=no', '--hwdec=no'], opts),
  });
  await until('spectator handshake', () => theater.allowed());
  io.emit('chat:message', { text: '!q generated', bot: false, hidden: false });
  await until('persistent request queued', () => store.queue(config.id).length === 1);
  const timer = setInterval(() => theater.tick(), 100);
  try {
    await until('mpv playback', () => theater.state === 'playing', 30000);
    assert.equal(store.queue(config.id).length, 0);
    assert.ok(messages.some((x) => x.startsWith('Now playing:')));
    mode = 'lockdown';
    io.emit('session:sync', { mode }, 2);
    await until(
      'restricted playback stopped',
      () => !theater.current && theater.state === 'waiting for MRR',
    );
    mode = 'open';
    io.emit('session:sync', { mode }, 3);
    await until('mode recovery', () => theater.allowed() && theater.state === 'idle');
    io.emit('chat:message', { text: '!play generated' });
    await until('playback restarted', () => theater.state === 'playing');
    io.emit('chat:message', { text: '!skip' });
    await until('skip stops playback', () => !theater.current && theater.state === 'idle');
    console.log(
      'PASS: real mpv playback via MRR spectator chat, persistent queue, mode restriction/recovery, skip',
    );
    // The status screen is automatic, including with legacy disabled settings.
    await until('default idle status screen', () => theater.slate?.loaded);
    assert.equal(theater.status().statusScreen.state, 'Awaiting requests');
    const originalProcess = theater.proc;
    io.emit('chat:message', { text: '!play generated' });
    await until('explicit play leaves status screen', () => theater.state === 'playing' && !theater.slate);
    assert.equal(theater.proc, originalProcess);
    io.emit('chat:message', { text: '!q generated' });
    await until('queued for transition', () => store.queue(config.id).length === 1);
    await until('next media starts without artificial delay', () => theater.state === 'playing' && store.queue(config.id).length === 0, 15000);
    assert.equal(theater.proc, originalProcess);
    mode = 'lockdown';
    io.emit('session:sync', { mode }, 4);
    await until(
      'no slate in restricted mode',
      () => theater.state === 'waiting for MRR' && !theater.slate && !theater.current,
    );
    console.log(
      'PASS: automatic status screen, same mpv instance, queue transition and room restrictions',
    );
    // Real parallel mpv processes must both start automatically on mode recovery.
    theater.config.autoplay = true;
    second = new Theater({ ...config, id: 'second-player', name: 'Second', autoplay: true }, library, store, {
      headless: false,
      spawnProcess: (bin, args, opts) =>
        spawn(bin, [...args, '--vo=null', '--ao=null', '--force-window=no', '--hwdec=no'], opts),
    });
    await until('second spectator handshake', () => second.ready);
    const secondTimer = setInterval(() => second.tick(), 100);
    try {
      mode = 'open';
      io.emit('session:sync', { mode }, 5);
      await until('two concurrent autoplay players', () => theater.state === 'playing' && second.state === 'playing');
      assert.notEqual(theater.proc.pid, second.proc.pid);
      console.log('PASS: two independent real mpv players autoplay concurrently');
    } finally {
      clearInterval(secondTimer);
      second.close();
    }
  } finally {
    clearInterval(timer);
  }
} finally {
  theater?.close();
  second?.close();
  if (io) await new Promise((r) => io.close(r));
  if (upload) {
    upload.closeAllConnections();
    await new Promise((r) => upload.close(r));
  }
  store.close();
  await fs.rm(dir, { recursive: true, force: true });
}
