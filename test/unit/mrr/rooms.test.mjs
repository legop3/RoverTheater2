// Room connections: reconnects, the outbox, handshakes and one server reached
// at two URLs.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Server } from 'socket.io';
import { Rooms } from '../../../server/mrr/connection/rooms.mjs';
import { sleep, until } from './chat-room.mjs';

test('a reconnect keeps the room settled; only the first connect waits for membership', async () => {
  let clock = 1000,
    socket;
  const rooms = new Rooms({
    clock: () => clock,
    connect: () =>
      (socket = {
        handlers: {},
        connected: true,
        on(event, fn) {
          this.handlers[event] = fn;
        },
        timeout() {
          return { emit: (event, data, done) => done(null, {}) };
        },
        emit() {},
        disconnect() {},
      }),
  });
  rooms.want('test', ['http://room.example']);
  const room = rooms.get('http://room.example');
  await socket.handlers.connect();
  assert.deepEqual([room.ready, room.since], [true, 1000]);
  clock = 60000;
  socket.handlers.disconnect();
  assert.equal(room.ready, false);
  await socket.handlers.connect();
  assert.deepEqual([room.ready, room.since], [true, 1000]);
  rooms.close();
});

test('the outbox keeps the send limit and sends the most urgent first', async () => {
  let socket;
  const sent = [];
  const rooms = new Rooms({
    limit: { count: 2, window: 150 },
    connect: () =>
      (socket = {
        handlers: {},
        connected: true,
        on(event, fn) {
          this.handlers[event] = fn;
        },
        timeout() {
          return {
            emit: (event, data, done) => {
              if (event === 'chat:send') sent.push(data.text);
              done(null, data.text === 'hell' ? { error: 'Message blocked' } : {});
            },
          };
        },
        emit() {},
        disconnect() {},
      }),
  });
  rooms.want('test', ['http://room.example']);
  const room = rooms.get('http://room.example');
  await socket.handlers.connect();
  // A refused message is the room's error until a later one goes through.
  assert.equal(await room.send('hell'), false);
  assert.equal(room.error, 'Message blocked');
  assert.equal(await room.send('fine'), true);
  assert.equal(room.error, null);
  sent.length = 0;
  await new Promise((r) => setTimeout(r, 200));
  const results = [
    room.send('presence 1', { hidden: true, key: 'presence' }),
    room.send('presence 2', { hidden: true, key: 'presence' }),
    room.send('presence 3', { hidden: true, key: 'presence' }),
    room.send('reply'),
    room.send('timing', { hidden: true, priority: 'group' }),
  ];
  // The first two go at once; then timing, then the reply, then presence.
  assert.deepEqual(sent, ['presence 1', 'presence 2']);
  assert.equal(rooms.status().rooms[0].queued, 3);
  assert.deepEqual(await Promise.all(results), [true, true, true, true, true]);
  assert.deepEqual(sent, ['presence 1', 'presence 2', 'timing', 'reply', 'presence 3']);
  // A newer presence replaces one still waiting.
  const [a, b, c, d] = ['x', 'y', 'old', 'new'].map((t) =>
    room.send(t, { hidden: true, key: t.length === 3 ? 'p' : t }),
  );
  assert.deepEqual(await Promise.all([a, b, c, d]), [true, true, false, true]);
  assert.ok(!sent.includes('old') && sent.includes('new'));
  rooms.close();
});

test('a failed room handshake reconnects instead of leaving the room silent', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let fail = true,
    socket,
    reconnects = 0;
  const rooms = new Rooms({
    connect: () =>
      (socket = {
        handlers: {},
        connected: true,
        on(event, fn) {
          this.handlers[event] = fn;
        },
        timeout() {
          return {
            emit: (event, data, done) => done(fail ? Error('operation has timed out') : null, {}),
          };
        },
        emit() {},
        disconnect() {
          this.handlers.disconnect();
        },
        connect() {
          reconnects++;
          return this.handlers.connect();
        },
      }),
  });
  rooms.want('test', ['http://room.example']);
  const room = rooms.get('http://room.example');
  await socket.handlers.connect();
  assert.equal(room.ready, false);
  assert.match(room.error, /handshake/);
  fail = false;
  t.mock.timers.tick(5000);
  await new Promise(setImmediate);
  assert.deepEqual([reconnects, room.ready], [1, true]);
  rooms.close();
});

test('one server reached at its LAN and public URLs is joined once and named by its public URL', async (t) => {
  // The session lists every connected socket, as MRR does.
  const server = http.createServer(),
    io = new Server(server);
  const sync = () =>
    io.emit(
      'session:sync',
      { mode: 'open', users: [...io.sockets.sockets.keys()].map((socketId) => ({ socketId })) },
      1,
    );
  io.on('connection', (s) => {
    s.on('nickname:set', (_, ack) => ack({ success: true }));
    s.on('session:setRole', (_, ack) => ack({ success: true }));
    s.on('session:resync', sync);
    s.on('disconnect', sync);
  });
  server.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const port = server.address().port,
    lan = 'http://127.0.0.1:' + port,
    pub = 'http://localhost:' + port;
  const rooms = new Rooms();
  rooms.instances = [pub];
  t.after(async () => {
    rooms.close();
    await new Promise((r) => io.close(r));
  });
  const chats = [];
  rooms.on('chat', (room, m) => chats.push([room.name, room.url, m.text]));
  rooms.want('theaters', [lan]);
  rooms.want('directory', [lan, pub]);
  await until('duplicate dropped', () => rooms.rooms.size === 1 && rooms.alias.size === 1);
  assert.equal(rooms.get(pub), rooms.get(lan));
  assert.deepEqual([rooms.get(lan).url, rooms.get(lan).name, rooms.identity(lan)], [lan, pub, pub]);
  // Asking again for the public URL does not dial it.
  rooms.want('directory', [lan, pub]);
  assert.equal(rooms.rooms.size, 1);
  await until('one connection left on the server', () => io.sockets.sockets.size === 1);
  io.emit('chat:message', { text: 'help' });
  await until('chat', () => chats.length);
  await sleep(100);
  assert.deepEqual(chats, [[pub, lan, 'help']]);
});
