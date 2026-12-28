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
import { submitFixture } from '../fixtures/submit-fixture.mjs';
import { streamFile } from '../../server/library/stream.mjs';
import { newTheater } from '../../server/app/config.mjs';
import { Library } from '../../server/library/library.mjs';
import { Store } from '../../server/app/store.mjs';
import { Contributions } from '../../server/public/contributions.mjs';
import { Theater } from '../../server/theater/player/theater.mjs';
import { Players } from '../../server/theater/player/players.mjs';
import { Rooms } from '../../server/mrr/connection/rooms.mjs';
import { TheaterDirectory } from '../../server/mrr/directory/index.mjs';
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
const folder = await fs.mkdtemp('/media/rt2-contribution-');
let upload, io, server, theater, second, rooms, directory;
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
  c.roots = [{ id: 'mounted', path: folder, enabled: true }];
  c.playback.youtube = false;
  store.saveConfig(c);
  // Upload actual generated media and verify the approval boundary.
  const contributions = new Contributions(store, dir);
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
  const library = new Library(store);
  library.contributions = contributions;
  contributions.library = library;
  // The first scan finds the folder writable; uploads need that.
  await library.scan();
  const payload = await fs.readFile(media);
  await submitFixture(u, 'generated.mp4', payload);
  await library.scan();
  assert.deepEqual(library.local(), []);
  assert.deepEqual(
    contributions.pending().map((x) => x.name),
    ['generated.mp4'],
  );
  assert.deepEqual(
    await contributions.review([{ root: 'mounted', path: 'generated.mp4.rt2-pending' }], 'approve'),
    [{ id: 'mounted:generated.mp4.rt2-pending', ok: true }],
  );
  assert.deepEqual(await fs.readFile(path.join(folder, 'generated.mp4')), payload);
  assert.deepEqual(
    library.local().map((row) => row.relative),
    ['generated.mp4'],
  );
  assert.deepEqual(contributions.pending(), []);
  assert.deepEqual(
    (await fs.readdir(folder, { recursive: true })).filter((n) => n.endsWith('.part')),
    [],
  );
  console.log('PASS: mounted library upload, marker in its folder, approval in place');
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
    ...newTheater(),
    autoplay: false,
  };
  // Chat reaches theaters through the shared room connection and the directory.
  let skew = 0;
  rooms = new Rooms({ clock: () => Date.now() + skew, home: () => store.config().mrrUrl });
  const spawnProcess = (bin, args, opts) =>
    spawn(bin, [...args, '--vo=null', '--ao=null', '--force-window=no', '--hwdec=no'], opts);
  const saved = store.config();
  saved.theaters = [config];
  saved.mrrUrl = 'http://127.0.0.1:' + server.address().port;
  store.saveConfig(saved);
  const players = new Players(library, store, { headless: false, rooms, spawnProcess });
  players.apply(store.config());
  theater = players.items.get(config.id);
  directory = new TheaterDirectory('runtime', players, store, { rooms });
  await directory.refresh();
  await until('spectator handshake', () => theater.allowed());
  skew = 20000; // past the discovery settle time
  io.emit('chat:message', { text: 'q generated', bot: false, hidden: false });
  await until('request queued', () => theater.queue.length === 1);
  const timer = setInterval(() => theater.tick(), 100);
  try {
    await until('mpv playback', () => theater.state === 'playing', 30000);
    assert.equal(theater.queue.length, 0);
    // The announcement reaches the room over the socket after playback starts.
    await until('now playing announced', () => messages.some((x) => / Now playing: /.test(x)));
    mode = 'lockdown';
    io.emit('session:sync', { mode }, 2);
    await until(
      'restricted playback stopped',
      () => !theater.current && theater.state === 'waiting for MRR',
    );
    mode = 'open';
    io.emit('session:sync', { mode }, 3);
    await until('mode recovery', () => theater.allowed() && theater.state === 'idle');
    io.emit('chat:message', { text: 'play generated' });
    await until('playback restarted', () => theater.state === 'playing');
    io.emit('chat:message', { text: 'skip' });
    await until('skip stops playback', () => !theater.current && theater.state === 'idle');
    console.log(
      'PASS: real mpv playback via MRR spectator chat, queue, mode restriction/recovery, skip',
    );
    // The status screen is automatic.
    await until('default idle status screen', () => theater.slate?.loaded);
    assert.equal(theater.status().view.title, null);
    assert.equal(theater.status().view.line, null);
    const originalProcess = theater.proc;
    io.emit('chat:message', { text: 'play generated' });
    await until(
      'explicit play leaves status screen',
      () => theater.state === 'playing' && !theater.slate,
    );
    assert.equal(theater.proc, originalProcess);
    io.emit('chat:message', { text: 'q generated' });
    await until('queued for transition', () => theater.queue.length === 1);
    await until(
      'next media starts without artificial delay',
      () => theater.state === 'playing' && theater.queue.length === 0,
      15000,
    );
    assert.equal(theater.proc, originalProcess);
    // Any http(s) link plays as given; with YouTube off, a missing title stays silent.
    const bytes = await fs.readFile(media);
    // mpv seeks with Range requests to reach the MP4 index.
    const linkServer = http
      .createServer((req, res) => {
        const [, from, to] = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '') || [];
        if (from === undefined)
          return res
            .writeHead(200, {
              'content-type': 'video/mp4',
              'accept-ranges': 'bytes',
              'content-length': bytes.length,
            })
            .end(bytes);
        const end = to ? Math.min(+to, bytes.length - 1) : bytes.length - 1;
        res
          .writeHead(206, {
            'content-type': 'video/mp4',
            'accept-ranges': 'bytes',
            'content-length': end - +from + 1,
            'content-range': 'bytes ' + from + '-' + end + '/' + bytes.length,
          })
          .end(bytes.subarray(+from, end + 1));
      })
      .listen(0, '127.0.0.1');
    await new Promise((r) => linkServer.once('listening', r));
    try {
      const link = 'http://127.0.0.1:' + linkServer.address().port + '/clip.mp4';
      const before = messages.length;
      io.emit('chat:message', { text: 'play nothing called this' });
      io.emit('chat:message', { text: 'play ' + link });
      await until(
        'link playback',
        () =>
          theater.state === 'playing' &&
          theater.current?.kind === 'url' &&
          theater.current.path === link,
        30000,
      ).catch((e) => {
        console.log(
          theater.state,
          theater.error,
          JSON.stringify(theater.current),
          messages.slice(before),
        );
        throw e;
      });
      assert.ok(
        !messages.slice(before).some((x) => /No library match/.test(x)),
        messages.slice(before).join('\n'),
      );
      io.emit('chat:message', { text: 'skip' });
      await until('link skipped', () => theater.current?.kind !== 'url');
      // An operator stream: checked once, written as a library file, played by name.
      await library.addStream('mounted', '', 'Clip stream', link);
      assert.equal(
        await fs.readFile(path.join(folder, 'Clip stream.m3u'), 'utf8'),
        '#EXTM3U\n#EXTINF:-1,Clip stream\n' + link + '\n',
      );
      await assert.rejects(
        library.addStream('mounted', '', 'Dead', 'http://127.0.0.1:1/none.mp4'),
        /did not open/,
      );
      io.emit('chat:message', { text: 'play clip stream' });
      await until(
        'stream file playback',
        () =>
          theater.state === 'playing' &&
          theater.current?.kind === 'stream' &&
          theater.current.path === link,
        30000,
      );
      io.emit('chat:message', { text: 'skip' });
      await until('stream skipped', () => theater.current?.kind !== 'stream');
      // Contributions are not inspected: a stream file and any other file wait for review.
      await submitFixture(u, 'Radio.m3u', streamFile('Radio', link));
      await submitFixture(u, 'notes.txt', bytes);
      await contributions.review([{ root: 'mounted', path: 'Radio.m3u.rt2-pending' }], 'approve');
      assert.ok(library.local().some((r) => r.relative === 'Radio.m3u'));
      assert.ok(contributions.pending().some((x) => x.name === 'notes.txt'));
    } finally {
      linkServer.close();
    }
    console.log(
      'PASS: play accepts an http link; an operator stream file plays its link in real mpv; contributed files of any kind wait for review',
    );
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
    second = new Theater(
      { ...config, id: 'second-player', name: 'Second', autoplay: true },
      library,
      store,
      {
        headless: false,
        rooms,
        spawnProcess,
      },
    );
    await until('second spectator handshake', () => second.ready);
    const secondTimer = setInterval(() => second.tick(), 100);
    try {
      mode = 'open';
      io.emit('session:sync', { mode }, 5);
      await until(
        'two concurrent autoplay players',
        () => theater.state === 'playing' && second.state === 'playing',
      );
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
  directory?.close();
  rooms?.close();
  if (io) await new Promise((r) => io.close(r));
  if (upload) {
    upload.closeAllConnections();
    await new Promise((r) => upload.close(r));
  }
  store.close();
  await fs.rm(folder, { recursive: true, force: true });
  await fs.rm(dir, { recursive: true, force: true });
}
