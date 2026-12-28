// Real mpv playback driven by chat in a local room: queue, Restricted mode, recovery and skip.
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { Server } from 'socket.io';
import { newTheater } from '../../../server/app/config.mjs';
import { Players } from '../../../server/theater/player/players.mjs';
import { Rooms } from '../../../server/mrr/connection/rooms.mjs';
import { TheaterDirectory } from '../../../server/mrr/directory/index.mjs';
import { until } from './setup.mjs';

export async function playback(run) {
  const { store, library } = run;
  const server = http.createServer();
  const io = (run.io = new Server(server));
  run.mode = 'open';
  const messages = [];
  io.on('connection', (s) => {
    s.on('nickname:set', (_, ack) => ack({ success: true }));
    s.on('session:setRole', (_, ack) => ack({ success: true }));
    s.on('session:resync', () => s.emit('session:sync', { mode: run.mode }, 1));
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
  const rooms = (run.rooms = new Rooms({
    clock: () => Date.now() + skew,
    home: () => store.config().mrrUrl,
  }));
  const spawnProcess = (bin, args, opts) =>
    spawn(bin, [...args, '--vo=null', '--ao=null', '--force-window=no', '--hwdec=no'], opts);
  const saved = store.config();
  saved.theaters = [config];
  saved.mrrUrl = 'http://127.0.0.1:' + server.address().port;
  store.saveConfig(saved);
  const players = new Players(library, store, { headless: false, rooms, spawnProcess });
  players.apply(store.config());
  const theater = (run.theater = players.items.get(config.id));
  const directory = (run.directory = new TheaterDirectory('runtime', players, store, { rooms }));
  await directory.refresh();
  await until('spectator handshake', () => theater.allowed());
  skew = 20000; // past the discovery settle time
  io.emit('chat:message', { text: 'q generated', bot: false, hidden: false });
  await until('request queued', () => theater.queue.length === 1);
  run.timer = setInterval(() => theater.tick(), 100);
  await until('mpv playback', () => theater.state === 'playing', 30000);
  assert.equal(theater.queue.length, 0);
  // The announcement reaches the room over the socket after playback starts.
  await until('now playing announced', () => messages.some((x) => / Now playing: /.test(x)));
  run.mode = 'lockdown';
  io.emit('session:sync', { mode: run.mode }, 2);
  await until(
    'restricted playback stopped',
    () => !theater.current && theater.state === 'waiting for MRR',
  );
  run.mode = 'open';
  io.emit('session:sync', { mode: run.mode }, 3);
  await until('mode recovery', () => theater.allowed() && theater.state === 'idle');
  io.emit('chat:message', { text: 'play generated' });
  await until('playback restarted', () => theater.state === 'playing');
  io.emit('chat:message', { text: 'skip' });
  await until('skip stops playback', () => !theater.current && theater.state === 'idle');
  console.log(
    'PASS: real mpv playback via MRR spectator chat, queue, mode restriction/recovery, skip',
  );
  Object.assign(run, { messages, config, spawnProcess });
}
