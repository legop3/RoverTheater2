import { useMedia } from '../../fixtures/media-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { Server } from 'socket.io';
import { setTimeout as sleep } from 'node:timers/promises';
import { createServer } from 'node:http';

test('save a hosted MRR video into the replay folder, ignore duplicates and keep taken names', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rt2-replays-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const folder = path.join(dir, 'Movies');
  await fs.mkdir(folder);
  useMedia(dir);
  const { ReplayCapture, replaySource } = await import('../../../server/mrr/replays.mjs');
  const { Store } = await import('../../../server/app/store.mjs');
  const { newTheater } = await import('../../../server/app/config.mjs');
  const bytes = Buffer.from('replay video bytes');
  let calls = 0,
    mode = 'ok';
  const server = createServer((req, res) => {
    calls++;
    if (mode === 'missing') {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    res.writeHead(200, { 'Content-Length': bytes.length, 'Content-Type': 'video/mp4' });
    if (mode === 'cut') {
      res.write(bytes.subarray(0, 4));
      setTimeout(() => res.destroy(), 10);
    } else res.end(bytes);
  });
  const io = new Server(server);
  io.on('connection', (socket) => {
    socket.on('nickname:set', (_, ack) => ack({ success: true }));
    socket.on('session:setRole', (_, ack) => ack({ success: true }));
    socket.on('session:resync', () => socket.emit('session:sync', { mode: 'open', users: [] }, 1));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => io.close());
  const room = 'http://127.0.0.1:' + server.address().port;
  const event = {
    jobId: 'test-1',
    status: 'ready',
    title: 'Drive',
    ts: 1750000000000,
    url: '/media/replays/Drive%201750000000000.mp4',
  };
  for (const url of [
    'http://other.example/media/replays/Drive%201750000000000.mp4',
    '/admin',
    '/media/replays/a%2Fb%201750000000000.mp4',
    'https://cdn.discordapp.com.attacker.example/attachments/1/2/a.mp4',
  ])
    assert.equal(replaySource(room, { ...event, url }), null);
  assert.ok(
    replaySource(room, {
      ...event,
      url: 'https://cdn.discordapp.com/attachments/1/2/a.mp4?ex=value',
    }),
  );

  const store = new Store(path.join(dir, 'app'));
  t.after(() => store.close());
  const config = store.config();
  config.roots = [{ id: 'movies', enabled: true, path: folder }];
  config.theaters.push(newTheater());
  config.mrrUrl = room;
  store.saveConfig(config);
  let scans = 0;
  const capture = new ReplayCapture(
    store,
    { scan: async () => scans++, writable: () => true },
    { retryMs: 1 },
  );
  // No replay folder: nothing is fetched.
  await capture.receive(room, event);
  assert.equal(calls, 0);
  store.saveConfig({ ...store.config(), replayFolder: 'Replays' });
  await capture.receive('https://unconfigured.example', event);
  assert.equal(calls, 0);

  const replay = replaySource(room, event),
    target = path.join(folder, 'Replays', replay.folder);
  await fs.mkdir(target, { recursive: true });
  await fs.writeFile(path.join(target, replay.name), 'original');
  await capture.receive(room, event);
  await capture.receive(room, event);
  assert.equal(calls, 1);
  assert.equal(scans, 1);
  assert.deepEqual(capture.status(), { saved: 1, pending: 0, error: null });
  assert.equal(await fs.readFile(path.join(target, replay.name), 'utf8'), 'original');
  assert.deepEqual(
    await fs.readFile(path.join(target, replay.name.replace('.mp4', ' (2).mp4'))),
    bytes,
  );

  // A cut download or an error answer leaves no file and is reported after three tries.
  for (const [n, kind] of [
    [2, 'cut'],
    [3, 'missing'],
  ]) {
    mode = kind;
    const before = calls;
    await capture.receive(room, { ...event, jobId: 'test-' + n });
    assert.equal(calls - before, 3);
    assert.match(
      capture.status().error,
      RegExp(
        '^Replay ' +
          replaySource(room, { ...event, jobId: 'test-' + n }).name.replace(/[.()]/g, '\\$&'),
      ),
    );
    assert.deepEqual(
      (await fs.readdir(target)).sort(),
      [replay.name, replay.name.replace('.mp4', ' (2).mp4')].sort(),
    );
  }

  // A real spectator socket delivers the ready event.
  mode = 'ok';
  const { Rooms } = await import('../../../server/mrr/connection/rooms.mjs');
  const rooms = new Rooms();
  rooms.on('replay', (r, ready) => capture.receive(r.url, ready));
  try {
    rooms.want('test', [room]);
    for (let i = 0; !rooms.get(room)?.ready; i++) {
      assert.ok(i < 200, 'spectator handshake');
      await sleep(20);
    }
    const next = { ...event, jobId: 'test-4', title: 'Race' };
    io.emit('replay:ready', next);
    for (let i = 0; capture.status().saved < 2; i++) {
      assert.ok(i < 200, 'replay saved');
      await sleep(20);
    }
    assert.deepEqual(await fs.readFile(path.join(target, replaySource(room, next).name)), bytes);
  } finally {
    rooms.close();
  }
});

test('a replay announced under the public URL downloads over the LAN address', async () => {
  const { replaySource } = await import('../../../server/mrr/replays.mjs');
  const event = {
    status: 'ready',
    jobId: 'j1',
    ts: 1766000000000,
    size: 10,
    title: 'Run',
    url: 'https://rover.example/media/replays/Run 1766000000000.mp4',
  };
  const job = replaySource('http://192.168.0.86:8080', event, 'https://rover.example');
  assert.equal(job.url, 'http://192.168.0.86:8080/media/replays/Run%201766000000000.mp4');
  assert.equal(job.folder, 'Other');
  assert.equal(replaySource('http://192.168.0.86:8080', event), null);
});

test('replays go in a folder per rover or camera, named by local time and the requester title', async () => {
  const { replayFolderName, replayFileName } = await import('../../../server/mrr/replays.mjs');
  const rover = (label) => ({ type: 'rover', id: label.toLowerCase(), label });
  assert.equal(replayFolderName([rover('Cozmo')]), 'Cozmo');
  assert.equal(
    replayFolderName([rover('Cozmo'), rover('WALL-E'), rover('Cozmo')]),
    'Cozmo + WALL-E',
  );
  assert.equal(
    replayFolderName([1, 2, 3, 4, 5].map((n) => rover('R' + n))),
    'R1 + R2 + R3 + 2 more',
  );
  assert.equal(
    replayFolderName([{ type: 'room', id: 'cam', label: 'Room: Cams/Main' }]),
    'Room Cams Main',
  );
  assert.equal(replayFolderName(undefined), 'Other');
  const ts = new Date(2026, 11, 20, 19, 17, 36).getTime();
  assert.equal(replayFileName({ ts, title: 'Replay: Cozmo' }), '2026-12-20 19-17-36.mp4');
  assert.equal(replayFileName({ ts, title: 'wut' }), '2026-12-20 19-17-36 wut.mp4');
  assert.equal(replayFileName({ ts }), '2026-12-20 19-17-36.mp4');
});
