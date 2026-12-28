// Two installations with three theaters in one room served by a local chat
// server, real mpv processes playing generated files, and an HTTP source.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Server } from 'socket.io';
import { Store } from '../../../server/app/store.mjs';
import { Players } from '../../../server/theater/player/players.mjs';
import { Library } from '../../../server/library/library.mjs';
import { Repository } from '../../../server/network/repository/index.mjs';
import { newTheater } from '../../../server/app/config.mjs';
import { TheaterDirectory } from '../../../server/mrr/directory/index.mjs';
import { Rooms } from '../../../server/mrr/connection/rooms.mjs';
import { streamFile } from '../../../server/library/stream.mjs';

const exec = promisify(execFile);
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export async function until(label, predicate, timeout = 30000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (predicate()) return;
    await sleep(80);
  }
  throw Error('Timed out: ' + label);
}

// The chat room and the state every step reads.
export async function createGroups() {
  const g = {
    root: await fs.mkdtemp(path.join(os.tmpdir(), 'rt2-group-runtime-')),
    stores: [],
    owners: [],
    directories: [],
    messages: [],
    server: http.createServer(),
    mode: 'open',
    revision: 1,
    now: Date.now(),
    timer: null,
  };
  g.io = new Server(g.server);
  const event = (text, extra = {}) => ({
    text,
    id: randomUUID(),
    ts: Date.now(),
    socketId: 'viewer',
    nickname: 'Viewer',
    bot: false,
    hidden: false,
    ...extra,
  });
  g.chat = (text) => g.io.emit('chat:message', event(text));
  g.io.on('connection', (s) => {
    s.on('nickname:set', (_, ack) => ack({ success: true }));
    s.on('session:setRole', (_, ack) => ack({ success: true }));
    s.on('session:resync', () => s.emit('session:sync', { mode: g.mode, users: [] }, g.revision));
    s.on('chat:send', (m, ack) => {
      const msg = event(m.text, { ...m, socketId: s.id, role: 'spectator' });
      g.messages.push(msg);
      g.io.emit('chat:message', msg);
      ack({ success: true });
    });
  });
  // How far apart the players' positions are.
  g.spread = () => {
    const values = g.players.map((p) => p.props['time-pos']);
    return values.every(Number.isFinite) ? Math.max(...values) - Math.min(...values) : Infinity;
  };
  g.report = () =>
    console.error(
      JSON.stringify(
        {
          groups: g.directories.map((d) => d.groups.status()),
          players: g.owners.map((o) => o.status()),
          messages: g.messages.slice(-12),
        },
        null,
        2,
      ),
    );
  g.close = async () => {
    clearInterval(g.timer);
    for (const d of g.directories) {
      d.close();
      d.rooms.close();
    }
    for (const o of g.owners) o.close();
    for (const s of g.stores) s.close();
    await new Promise((resolve) => g.io.close(resolve));
    await fs.rm(g.root, { recursive: true, force: true });
  };
  return g;
}

// Generated files, an HTTP source, and the two installations ready in the room.
export async function startGroups(g) {
  const { root, stores, owners, directories, server } = g;
  const files = ['first.mp4', 'second.mp4', 'third.mp4'];
  g.files = files;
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
  const kubo = new Repository({ id: 'groups', path: root, maxBytes: 1e9 });
  const library = Object.create(Library.prototype, {
    rows: { get: () => files.map((relative) => ({ relative, path: path.join(root, relative) })) },
    network: { value: { identify: (file, signal) => kubo.identify(file, signal) } },
    shared: { value: () => [] },
    remoteOriginals: { value: () => [] },
  });
  server.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const room = 'http://127.0.0.1:' + server.address().port;
  g.room = room;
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
  g.mediaServer = mediaServer;
  g.mediaUrl = 'http://127.0.0.1:' + mediaServer.address().port + '/video.mp4';
  // A stream file in the library names the HTTP source.
  await fs.writeFile(path.join(root, 'HTTP feature.m3u'), streamFile('HTTP feature', g.mediaUrl));
  files.push('HTTP feature.m3u');
  for (const [i, names] of [['Front', 'Side'], ['Balcony']].entries()) {
    const store = new Store(path.join(root, 'owner-' + i));
    stores.push(store);
    const c = store.config();
    c.theaters = names.map((name) => ({
      ...newTheater(),
      name,
      autoplay: false,
    }));
    c.mrrUrl = room;
    store.saveConfig(c);
    const rooms = new Rooms({ clock: () => g.now, home: () => store.config().mrrUrl });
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
  g.players = players;
  await until(
    'all spectators and directory sockets ready',
    () =>
      directories.every((d) => d.readyRooms().includes(room)) && players.every((p) => p.allowed()),
  );
  await Promise.all(directories.map((d) => d.publish()));
  await until('shared theater membership', () =>
    directories.every((d) => d.entries().length === 3),
  );
  g.now += 20000;
  g.timer = setInterval(() => {
    for (const o of owners) o.tick();
    for (const d of directories) d.groups.tick();
  }, 100);
}
