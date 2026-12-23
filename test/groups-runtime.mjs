// Exercise the room protocol with independent SQLite stores and real mpv
// processes. No physical display or public MRR service is needed.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Server } from 'socket.io';
import { Store } from '../server/store.mjs';
import { Players } from '../server/theater/player.mjs';
import { Library } from '../server/library/scan.mjs';
import { Repository } from '../server/cache/ipfs.mjs';
import { newTheater } from '../server/config.mjs';
import { TheaterDirectory } from '../server/mrr/directory.mjs';
import { Rooms } from '../server/mrr/connection.mjs';
import { streamFile } from '../server/library/stream.mjs';

const exec = promisify(execFile);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(label, predicate, timeout = 30000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (predicate()) return;
    await sleep(80);
  }
  throw Error('Timed out: ' + label);
}

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rt2-group-runtime-'));
const stores = [],
  owners = [],
  directories = [],
  messages = [];
const server = http.createServer();
const io = new Server(server);
let timer,
  mode = 'open',
  revision = 1,
  clock = Date.now();

function event(text, extra = {}) {
  return {
    text,
    id: randomUUID(),
    ts: Date.now(),
    socketId: 'viewer',
    nickname: 'Viewer',
    bot: false,
    hidden: false,
    ...extra,
  };
}
function chat(text) {
  io.emit('chat:message', event(text));
}
io.on('connection', (s) => {
  s.on('nickname:set', (_, ack) => ack({ success: true }));
  s.on('session:setRole', (_, ack) => ack({ success: true }));
  s.on('session:resync', () => s.emit('session:sync', { mode, users: [] }, revision));
  s.on('chat:send', (m, ack) => {
    const msg = event(m.text, { ...m, socketId: s.id, role: 'spectator' });
    messages.push(msg);
    io.emit('chat:message', msg);
    ack({ success: true });
  });
});

try {
  const files = ['first.mp4', 'second.mp4', 'third.mp4'];
  for (const [i, name] of files.entries()) {
    await exec(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        'testsrc2=size=160x120:rate=20',
        '-t',
        '40',
        '-c:v',
        'mpeg4',
        '-q:v',
        String(4 + i),
        '-threads',
        '1',
        '-y',
        path.join(root, name),
      ],
      { timeout: 20000 },
    );
  }
  // The real library.open over these files.
  // Sync groups compare CIDs, which Kubo computes here.
  const kubo = new Repository({ id: 'groups', path: root, maxBytes: 1e9, minFreeBytes: 0 });
  const library = Object.create(Library.prototype, {
    rows: { get: () => files.map((relative) => ({ relative, path: path.join(root, relative) })) },
    network: { value: { identify: (file, signal) => kubo.identify(file, signal) } },
    shared: { value: () => [] },
    remoteOriginals: { value: () => [] },
  });
  server.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const room = 'http://127.0.0.1:' + server.address().port;
  // Serve an ordinary seekable HTTP media source (including range requests)
  // to the real mpv players, independently of the local-file source path.
  const mediaServer = http.createServer(async (req, res) => {
    const data = await fs.readFile(path.join(root, 'first.mp4'));
    const match = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
    const start = match ? Number(match[1]) : 0;
    const end = match && match[2] ? Math.min(Number(match[2]), data.length - 1) : data.length - 1;
    if (start >= data.length || end < start) return res.writeHead(416).end();
    res.writeHead(match ? 206 : 200, {
      'Content-Type': 'video/mp4',
      'Accept-Ranges': 'bytes',
      'Content-Length': end - start + 1,
      ...(match ? { 'Content-Range': `bytes ${start}-${end}/${data.length}` } : {}),
    });
    res.end(req.method === 'HEAD' ? undefined : data.subarray(start, end + 1));
  });
  mediaServer.listen(0, '127.0.0.1');
  await new Promise((resolve) => mediaServer.once('listening', resolve));
  mediaServer.unref();
  const mediaUrl = 'http://127.0.0.1:' + mediaServer.address().port + '/video.mp4';
  // A stream file in the library names the HTTP source.
  await fs.writeFile(path.join(root, 'HTTP feature.m3u'), streamFile('HTTP feature', mediaUrl));
  files.push('HTTP feature.m3u');
  for (const [i, names] of [['Front', 'Side'], ['Balcony']].entries()) {
    const store = new Store(path.join(root, 'owner-' + i));
    stores.push(store);
    const c = store.config();
    c.playback.prefetch = false;
    c.theaters = names.map((name) => ({
      ...newTheater(),
      name,
      autoplay: false,
    }));
    c.mrrUrl = room;
    store.saveConfig(c);
    const rooms = new Rooms({ clock: () => clock, home: () => store.config().mrrUrl });
    const players = new Players(library, store, {
      rooms,
      headless: false,
      spawnProcess: (bin, args, opts) =>
        spawn(
          bin,
          [...args, '--no-config', '--vo=null', '--ao=null', '--force-window=no', '--hwdec=no'],
          opts,
        ),
    });
    owners.push(players);
    players.apply(c);
    const directory = new TheaterDirectory('owner-' + i, players, store, { rooms });
    directories.push(directory);
    await directory.refresh();
  }
  const players = owners.flatMap((o) => [...o.items.values()]);
  await until(
    'all spectators and directory sockets ready',
    () =>
      directories.every((d) => d.readyRooms().includes(room)) && players.every((p) => p.allowed()),
  );
  await Promise.all(directories.map((d) => d.publish()));
  await until('shared theater membership and observed sender IDs', () =>
    directories.every(
      (d) => d.entries().length === 3 && [...d.remote.values()].every((r) => r.sockets.get(room)),
    ),
  );
  clock += 20000;
  timer = setInterval(() => {
    for (const o of owners) o.tick();
    for (const d of directories) d.groups.tick();
  }, 100);
  // Several theaters and none named: the bot asks, and the answer starts the group.
  chat('play first');
  await until('which theater', () =>
    messages.some((m) => /^Which theater\? .+ or all$/.test(m.text)),
  );
  chat('all');
  await until('three real paused and seekable files', () =>
    players.every((p) => p.syncStatus()?.phase === 'ready' && p.syncStatus()?.paused),
  );
  assert.equal(new Set(players.map((p) => p.sync.hash)).size, 1);
  assert.ok(players.every((p) => p.status().state === 'Waiting for other theaters'));
  await until('all ready screens show status artwork', () =>
    players.every(
      (p) =>
        p.status().statusScreen?.state === 'Waiting for other theaters' &&
        p.status().statusScreen.group?.total === 3 &&
        p.status().statusScreen.group.members.length === 3 &&
        p.status().statusScreen.group.members.every((m) => m.phase === 'ready'),
    ),
  );
  await until('all started after common barrier', () =>
    players.every(
      (p) =>
        p.syncStatus()?.phase === 'playing' &&
        !p.props.pause &&
        Number.isFinite(p.props['time-pos']),
    ),
  );
  assert.ok(players.every((p) => !p.status().statusScreen));
  await until(
    'one actual now playing announcement',
    () =>
      messages.filter((m) => m.text.endsWith(': Now playing: first')).length === 1 &&
      messages.some((m) => m.text.endsWith(': Preparing: first')),
  );
  const spread = () => {
    const values = players.map((p) => p.props['time-pos']);
    return values.every(Number.isFinite) ? Math.max(...values) - Math.min(...values) : Infinity;
  };
  await until('initial positions aligned within 500 ms', () => spread() < 0.5, 8000);
  const leader = directories[0].groups.active(room)[0].members[0];
  const follower = players.find((p) => p.config.id !== leader.id);
  assert.ok(follower.syncSeek(follower.props['time-pos'] + 3));
  await until('deliberate drift observed', () => spread() > 1.5, 5000);
  await until('drift corrected within 500 ms', () => spread() < 0.5, 15000);
  chat('pause on all theaters');
  await until('all paused', () => players.every((p) => p.props.pause === true));
  const before = players.map((p) => p.props['time-pos']);
  await sleep(400);
  assert.ok(players.every((p, i) => Math.abs(p.props['time-pos'] - before[i]) < 0.2));
  chat('seek 10 on all');
  await until(
    'paused coordinated seek',
    () => players.every((p) => Math.abs(p.props['time-pos'] - 10) < 0.25),
    8000,
  );
  chat('queue second on all theaters');
  await until('same group queue on both owners', () =>
    directories.every((d) => d.groups.status()[0]?.queue.includes('second')),
  );
  assert.ok(players.every((p) => p.status().queue[0] === 'second'));
  chat('queue on Side');
  await until('member queue uses the shared playlist', () =>
    messages.some((m) => m.text === '1. second'),
  );
  chat('skip all');
  await until('next round paused and loaded', () =>
    players.every((p) => p.sync?.round === 1 && p.syncStatus()?.phase === 'ready'),
  );
  await until('second round started in paused state', () =>
    players.every((p) => p.syncStatus()?.phase === 'playing' && p.props.pause === true),
  );
  chat('all resume');
  await until('all resume', () =>
    players.every((p) => p.syncStatus()?.phase === 'playing' && p.props.pause === false),
  );
  chat('play third on Side');
  const side = players.find((p) => p.config.name === 'Side');
  await until(
    'single screen split without interrupting the remaining group',
    () =>
      !side.sync &&
      side.current?.relative === 'third.mp4' &&
      players.filter((p) => p !== side).every((p) => p.syncStatus()?.phase === 'playing'),
  );
  chat('play HTTP feature on all theaters');
  await until(
    'HTTP source loaded and synchronized across owners',
    () =>
      players.every(
        (p) =>
          p.current?.path === mediaUrl &&
          p.syncStatus()?.phase === 'playing' &&
          p.syncStatus()?.seekable,
      ),
    60000,
  );
  await until('HTTP source positions aligned', () => spread() < 0.5, 10000);
  await fs.mkdir(path.join(root, 'Replays'));
  for (const [index, name] of ['a.mp4', 'b.mp4'].entries()) {
    const relative = 'Replays/' + name;
    await fs.link(path.join(root, files[index]), path.join(root, relative));
    files.push(relative);
  }
  const folderStart = messages.length;
  chat('play folder Replays on all theaters');
  await until(
    'synchronized shuffled folder playback',
    () =>
      players.every(
        (p) => p.current?.relative?.startsWith('Replays/') && p.syncStatus()?.phase === 'playing',
      ),
    60000,
  );
  assert.equal(new Set(players.map((p) => p.current.relative)).size, 1);
  const next = players[0].queueTitles()[0];
  assert.ok(players.every((p) => p.queueTitles()[0] === next));
  assert.ok(next.startsWith('Replays/') && next !== players[0].current.relative);
  chat('all skip');
  await until(
    'same next folder item on all screens',
    () => players.every((p) => p.current?.relative === next && p.syncStatus()?.phase === 'playing'),
    60000,
  );
  await sleep(1000);
  const folderSays = messages
    .slice(folderStart)
    .map((m) => m.text)
    .filter((t) => /Preparing|Now playing/.test(t));
  assert.equal(folderSays.length, 1, 'a folder is announced once: ' + JSON.stringify(folderSays));
  assert.match(folderSays[0], /Preparing: \d+ shuffled files$/);
  chat('shuffle on all');
  await until('all return to independent autoplay', () =>
    players.every((p) => !p.sync && p.autoplayOverride && p.current),
  );
  mode = 'lockdown';
  io.emit('session:sync', { mode, users: [] }, ++revision);
  await until('restricted mode stops all playback', () =>
    players.every((p) => !p.current && p.state === 'waiting for MRR'),
  );
  mediaServer.close();
  console.log(
    'PASS: synchronized readiness, identical media, common start, measured drift correction, coordinated seek/pause, queue advancement, split and independent shuffle',
  );
} catch (e) {
  console.error(
    JSON.stringify(
      {
        groups: directories.map((d) => d.groups.status()),
        players: owners.map((o) => o.status()),
        messages: messages.slice(-12),
      },
      null,
      2,
    ),
  );
  throw e;
} finally {
  clearInterval(timer);
  for (const d of directories) {
    d.close();
    d.rooms.close();
  }
  for (const o of owners) o.close();
  for (const s of stores) s.close();
  await new Promise((resolve) => io.close(resolve));
  await fs.rm(root, { recursive: true, force: true });
}
