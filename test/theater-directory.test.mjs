// Cross-room theater-discovery and routing tests using local Socket.IO fixtures and independent stores.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { Server } from 'socket.io';
import { Store } from '../server/store.mjs';
import { Players } from '../server/theater/player.mjs';
import { Rooms } from '../server/mrr/connection.mjs';
import { newTheater } from '../server/config.mjs';
import {
  TheaterDirectory,
  theaterAddress,
  theaterHandle,
  displayName,
} from '../server/mrr/directory.mjs';
import { decode, encode } from '../server/mrr/envelope.mjs';
import { resolveTheaters } from '../server/chat/resolve.mjs';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Wait for asynchronous room and directory convergence.
async function until(label, fn, timeout = 10000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = fn();
    if (value) return value;
    await sleep(50);
  }
  throw Error('Timed out: ' + label);
}
// Provide the minimal MRR spectator/chat transport for an isolated room.
async function fixture() {
  const server = http.createServer(),
    io = new Server(server),
    messages = [];
  let mode = 'open',
    revision = 1,
    users = [],
    // MRR's inter-instance session data: the other instances this one knows.
    interInstances = { profile: { name: 'Fixture' }, instances: [] };
  const session = () => ({ mode, users, interInstances });
  io.on('connection', (s) => {
    s.on('nickname:set', (_, ack) => ack({ success: true }));
    s.on('session:setRole', (_, ack) => ack({ success: true }));
    s.on('session:resync', () => s.emit('session:sync', session(), revision));
    s.on('chat:send', (m, ack) => {
      const event = { ...m, id: randomUUID(), ts: Date.now(), socketId: s.id, role: 'spectator' };
      messages.push(event);
      io.emit('chat:message', event);
      ack({ success: true });
    });
  });
  server.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  return {
    url: 'http://127.0.0.1:' + server.address().port,
    messages,
    chat: (text, socketId = 'viewer') =>
      io.emit('chat:message', {
        text,
        id: randomUUID(),
        ts: Date.now(),
        socketId,
        nickname: 'Viewer',
        bot: false,
        hidden: false,
      }),
    users: (next) => {
      users = next;
      io.emit('session:sync', session(), ++revision);
    },
    mode: (v) => {
      mode = v;
      io.emit('session:sync', session(), ++revision);
    },
    knows: (urls) => {
      interInstances = {
        ...interInstances,
        instances: urls.map((url) => ({
          url,
          online: true,
          instance: { publicUrl: url, name: url },
        })),
      };
      io.emit('session:sync', session(), ++revision);
    },
    close: () => new Promise((r) => io.close(r)),
  };
}
// Run multiple installations and theaters across rooms and verify independent queues and authorization.
test('two installations in one household, a second household and independent queues using real chat sockets', async () => {
  const rooms = [await fixture(), await fixture()],
    dirs = [],
    stores = [],
    players = [],
    folders = [];
  let clock = Date.now();
  const library = {
    local: () => [
      { relative: 'clip.mp4', path: '/media/clip.mp4' },
      { relative: 'A/Live/one.mp4', path: '/media/A/Live/one.mp4' },
      { relative: 'B/Live/two.mp4', path: '/media/B/Live/two.mp4' },
    ],
    shared: () => [],
    available: () => [],
    peerChanged: (locations) => changes.push(locations),
  };
  const changes = [];
  try {
    rooms[0].knows([rooms[1].url]);
    rooms[1].knows([rooms[0].url]);
    const layouts = [
      [
        { name: 'Main', room: 0 },
        { name: 'Upstairs', room: 0 },
      ],
      [{ name: 'Main', room: 0 }],
      [{ name: 'Cinema', room: 1 }],
    ];
    for (const [i, layout] of layouts.entries()) {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rt2-multi-'));
      folders.push(dir);
      const store = new Store(dir);
      stores.push(store);
      const c = store.config();
      c.network.name = 'Host ' + i;
      c.network.enabled = false;
      c.mrrUrl = rooms[layout[0].room].url;
      c.theaters = layout.map((x) => ({
        ...newTheater(),
        name: x.name,
        enabled: true,
        autoplay: false,
      }));
      store.saveConfig(c);
      const mrr = new Rooms({ clock: () => clock, home: () => store.config().mrrUrl });
      const p = new Players(library, store, { headless: false, rooms: mrr });
      players.push(p);
      p.apply(c);
      const d = new TheaterDirectory('node' + i, p, store, {
        rooms: mrr,
      });
      dirs.push(d);
    }
    // The other instance is learned from the home instance's session.
    await until('home sessions', () => dirs.every((d) => d.rooms.others().length === 1));
    await Promise.all(dirs.map((d) => d.refresh()));
    await until(
      'all real spectator connections',
      () =>
        dirs.every((d) => d.readyRooms().length === 2) &&
        players.every((p) => [...p.items.values()].every((t) => t.allowed())),
    );
    await Promise.all(dirs.map((d) => d.publish()));
    await until('all four theaters discovered', () => dirs.every((d) => d.entries().length === 4));
    // Installation names are unique in a household; another household may reuse one.
    assert.equal(dirs[0].status().error, null);
    for (const i of [1, 2]) {
      const c = stores[i].config();
      c.network.name = 'Host 0';
      stores[i].saveConfig(c);
    }
    await Promise.all([dirs[1].publish(), dirs[2].publish()]);
    await until('duplicate name in the household', () =>
      /also named Host 0/.test(dirs[0].status().error),
    );
    assert.equal(dirs[2].status().error, null);
    for (const i of [1, 2]) {
      const c = stores[i].config();
      c.network.name = 'Host ' + i;
      stores[i].saveConfig(c);
    }
    await Promise.all([dirs[1].publish(), dirs[2].publish()]);
    await until('names unique again', () => dirs[0].status().error === null);
    clock += 20000; // advance discovery grace without sleeping
    // An installation that has just joined answers for its own theater while
    // it waits, even though a settled installation leads the room.
    const joined = dirs[2].rooms.get(rooms[1].url),
      since = joined.since;
    joined.since = clock;
    let m = rooms[1].messages.filter((x) => !x.hidden).length;
    rooms[1].chat('play clip on cinema');
    await until(
      'owner answers while settling',
      () => rooms[1].messages.filter((x) => !x.hidden).length > m,
    );
    await sleep(150);
    assert.deepEqual(
      rooms[1].messages
        .filter((x) => !x.hidden)
        .slice(m)
        .map((x) => x.text),
      ['Cinema: Theater discovery is starting. Try again shortly.'],
    );
    joined.since = since;
    const first = dirs[0].entries().find((t) => t.node === 'node0' && t.name === 'Main');
    const second = dirs[0].entries().find((t) => t.node === 'node1' && t.name === 'Main');
    const upstairs = dirs[0].entries().find((t) => t.name === 'Upstairs');
    const cinema = dirs[0].entries().find((t) => t.name === 'Cinema');
    const queue = (t) => players[Number(t.node.slice(4))].items.get(t.id).queue,
      count = (t) => queue(t).length;
    const visible = (r) => r.messages.filter((m) => !m.hidden);
    let n = visible(rooms[0]).length;
    rooms[0].chat('theaters');
    await until('single directory reply', () => visible(rooms[0]).length > n);
    await sleep(150);
    assert.equal(visible(rooms[0]).length, n + 1);
    assert.match(visible(rooms[0]).at(-1).text, /Upstairs/);
    assert.doesNotMatch(visible(rooms[0]).at(-1).text, /Cinema/);
    // In the other household's room only its own installation answers,
    // although both installations of this household watch that room.
    let k = visible(rooms[1]).length;
    rooms[1].chat('theaters');
    await until('other household answers', () => visible(rooms[1]).length > k);
    await sleep(150);
    assert.deepEqual(
      visible(rooms[1])
        .slice(k)
        .map((m) => m.socketId),
      [dirs[2].rooms.get(rooms[1].url).id],
    );
    n = visible(rooms[0]).length;
    rooms[0].chat('theaters all');
    await until('global listing', () => visible(rooms[0]).length > n);
    assert.match(visible(rooms[0]).at(-1).text, /Cinema/);
    n = visible(rooms[0]).length;
    rooms[0].chat('help');
    await until('global help even with multiple theaters', () => visible(rooms[0]).length > n);
    assert.match(visible(rooms[0]).at(-1).text, /One theater: .+ skip/);
    assert.ok(visible(rooms[0]).at(-1).text.length < 2000);
    n = visible(rooms[0]).length;
    rooms[0].chat('should we play wawa');
    await sleep(150);
    assert.equal(visible(rooms[0]).length, n, 'chat that is not a confident command is ignored');
    // With no library match, play falls back to YouTube, so it asks which theater.
    rooms[0].chat('play wawa');
    await until('which theater for a YouTube fallback', () => visible(rooms[0]).length > n);
    assert.match(visible(rooms[0]).at(-1).text, /^Which theater\? .+ or all$/);
    n = visible(rooms[0]).length;
    rooms[0].chat('play clip');
    await until('concrete playback choices', () => visible(rooms[0]).length > n);
    assert.match(visible(rooms[0]).at(-1).text, /Upstairs/);
    // Duplicate names must not trigger any queue mutations.
    n = visible(rooms[0]).length;
    rooms[0].chat('queue clip on main');
    await until('ambiguous name', () => visible(rooms[0]).length > n);
    assert.match(visible(rooms[0]).at(-1).text, new RegExp(first.handle));
    await sleep(150);
    assert.equal(
      [first, second, upstairs, cinema].reduce((sum, t) => sum + count(t), 0),
      0,
    );
    rooms[0].chat('queue clip on ' + first.handle);
    await until('first local theater', () => count(first) === 1);
    rooms[0].chat('queue clip on Upstairs');
    await until('second theater same host', () => count(upstairs) === 1);
    rooms[0].chat('q clip on ' + second.handle);
    await until('same room different host', () => count(second) === 1);
    rooms[0].chat('queue clip on Cinema at ' + new URL(rooms[1].url).host);
    await until('different room different host', () => count(cinema) === 1);
    await sleep(150);
    for (const t of [first, second, upstairs, cinema]) assert.equal(count(t), 1);
    // A changed network library reaches the other installations in its rooms, not itself.
    const location = 'a'.repeat(64);
    await dirs[0].libraryChanged([location]);
    // The sender says it in its home instance; only its household acts on it,
    // not the other household watching the same room.
    await until('library change received', () => changes.length === 1);
    await sleep(150);
    assert.deepEqual(changes, [[location]]);
    rooms[0].chat(encode('node1', 'library-change', { locations: ['not a hash'] }), 'viewer');
    await sleep(150);
    assert.equal(changes.length, 1);
    // A question is answered by replying with just the theater.
    n = visible(rooms[0]).length;
    rooms[0].chat('queue clip');
    await until('which theater to queue on', () => visible(rooms[0]).length > n);
    rooms[0].chat('lol', 'someone else');
    rooms[0].chat('upstairs', 'someone else');
    await sleep(150);
    assert.equal(count(upstairs), 1, 'only the person asked can answer');
    const queued = () =>
        visible(rooms[0]).filter((m) => m.text === 'Upstairs: Queued: clip').length,
      before = queued();
    rooms[0].chat('upstairs');
    await until('the answer completes the command', () => count(upstairs) === 2);
    // Its reply goes out through the outbox; wait for it before counting new messages.
    await until('the queued reply', () => queued() > before);
    rooms[0].chat('upstairs');
    await sleep(150);
    assert.equal(count(upstairs), 2, 'an answered question is closed');
    // A started command without its argument says what it needs.
    n = visible(rooms[0]).length;
    rooms[0].chat('upstairs seek');
    await until('usage', () => visible(rooms[0]).length > n);
    assert.equal(visible(rooms[0]).at(-1).text, 'seek needs a time: upstairs seek 1:30');
    // A title that only resembles one is suggested; yes plays it.
    n = visible(rooms[0]).length;
    rooms[0].chat('queue cliip on upstairs');
    await until('close match', () => visible(rooms[0]).length > n);
    assert.equal(
      visible(rooms[0]).at(-1).text,
      'Upstairs: Not found: cliip. Closest: clip. Play it?',
    );
    assert.equal(count(upstairs), 2);
    rooms[0].chat('yes');
    await until('yes queues the closest title', () => count(upstairs) === 3);
    // Replies go through the send limit; wait for this one before the next question.
    await until('queued reply', () => visible(rooms[0]).at(-1).text === 'Upstairs: Queued: clip');
    // Several folders with the name: answer with one of them.
    n = visible(rooms[0]).length;
    rooms[0].chat('qf live on upstairs');
    await until('which folder', () => visible(rooms[0]).length > n);
    assert.equal(visible(rooms[0]).at(-1).text, 'Upstairs: Which folder? A/Live, B/Live');
    rooms[0].chat('b/live');
    await until('the folder answer queues it', () => count(upstairs) === 4);
    assert.equal(queue(upstairs).at(-1).item.relative, 'B/Live/two.mp4');
    // Originating room and target room each enforce their own mode.
    rooms[1].mode('lockdown');
    await until('target mode restriction', () => !players[2].items.get(cinema.id).allowed());
    n = visible(rooms[0]).length;
    rooms[0].chat('queue clip on ' + cinema.address);
    await until('target rejection', () => visible(rooms[0]).length > n);
    assert.equal(count(cinema), 1);
    rooms[1].mode('open');
    rooms[0].mode('admin');
    await until(
      'origin mode restriction',
      () => dirs[2].rooms.get(rooms[0].url).session?.mode === 'admin',
    );
    n = visible(rooms[0]).length;
    rooms[0].chat('queue clip on ' + cinema.address);
    await until('origin rejection', () => visible(rooms[0]).length > n);
    assert.equal(count(cinema), 1);
    rooms[0].mode('open');
    await until('origin restored', () => dirs[2].rooms.get(rooms[0].url).session?.mode === 'open');
    rooms[0].chat('queue clip on ' + cinema.address);
    await until('cross-room recovery', () => count(cinema) === 2);
    // An occupied destination requires approval from its own viewers.
    rooms[1].users([{ socketId: 'viewer', userId: 'human', role: 'user' }]);
    await until(
      'occupied roster',
      () => dirs[2].rooms.get(rooms[1].url).session?.users?.length === 1,
    );
    rooms[0].chat('queue clip on ' + cinema.address);
    const pending = await until('external approval prompt', () => dirs[2].external.status()[0]);
    assert.equal(count(cinema), 2);
    rooms[0].chat('yes ' + pending.id);
    await sleep(100);
    assert.equal(dirs[2].external.pending.get(pending.id).votes.size, 0);
    rooms[1].chat('yes ' + pending.id);
    await until(
      'destination vote',
      () => dirs[2].external.pending.get(pending.id).votes.size === 1,
    );
    clock += 31000;
    dirs[2].external.tick();
    assert.equal(count(cinema), 3);
    rooms[0].chat('queue clip on ' + cinema.address);
    const rejected = await until('second external prompt', () => dirs[2].external.status()[0]);
    rooms[1].chat('no ' + rejected.id);
    await until(
      'destination rejection',
      () => dirs[2].external.pending.get(rejected.id).votes.size === 1,
    );
    clock += 31000;
    dirs[2].external.tick();
    assert.equal(count(cinema), 3);
    // Local names can change without changing the persistent address.
    const c = stores[1].config();
    c.theaters[0].name = 'Renamed';
    stores[1].saveConfig(c);
    players[1].apply(c);
    // Applying a changed theater config replaces its player on the same room connection.
    // The fake clock has also advanced through two vote windows without the
    // normal periodic directory heartbeat, so refresh every owner here.
    await until('renamed theater reconnected', () => players[1].items.get(second.id)?.allowed());
    await Promise.all(dirs.map((d) => d.publish()));
    await until('rename and current group readiness propagated', () =>
      dirs.every(
        (d) =>
          d.entries().length === 4 &&
          d
            .entries()
            .some((t) => t.address === second.address && t.name === 'Renamed' && t.available) &&
          d
            .entries()
            .filter((t) => t.room === rooms[0].url)
            .every((t) => t.available),
      ),
    );
    // Every directory sees room 0 chat, including node2 whose only player
    // is in room 1. It must observe the group without touching that player.
    const cinemaPlayer = players[2].items.get(cinema.id);
    const cinemaQueue = count(cinema);
    rooms[0].chat('all play clip');
    await until('group command observed through both room directories', () =>
      dirs.every((d) => d.groups.active(rooms[0].url).length === 1),
    );
    const observer = dirs[2].groups.active(rooms[0].url)[0];
    assert.deepEqual(dirs[2].groups.owned(observer), []);
    assert.equal(observer.controller, null);
    assert.equal(observer.prepared, null);
    assert.ok(!cinemaPlayer.sync);
    assert.equal(count(cinema), cinemaQueue);
    rooms[0].chat('queue clip on all');
    await until('observer tracks the group queue', () =>
      dirs.every((d) => d.groups.active(rooms[0].url)[0]?.playlist.length === 2),
    );
    assert.equal(count(cinema), cinemaQueue);
    // Offline peers expire; no storage subsystem is needed for discovery.
    dirs[2].close();
    clock += 91000;
    assert.ok(!dirs[0].entries().some((t) => t.node === 'node2'));
  } finally {
    for (const d of dirs) {
      d.close();
      d.rooms.close();
    }
    for (const p of players) p.close();
    for (const s of stores) s.close();
    await Promise.all(rooms.map((r) => r.close()));
    await Promise.all(folders.map((d) => fs.rm(d, { recursive: true, force: true })));
  }
});

// Theater names said in chat: names, fragments, spelling, lists, other rooms.
test('theater names resolve without guessing', () => {
  const room = 'https://venue.example',
    other = 'https://elsewhere.example';
  const entries = [
    { name: 'Main Auditorium', id: 'a', room },
    { name: 'Rooftop Cinema', id: 'b', room },
    { name: 'Basement Cinema', id: 'c', room },
    { name: 'Blue Lounge', id: 'd', room },
    { name: 'Studio 2', id: 'f', room },
    { name: 'Studio 3', id: 'g', room },
    { name: 'Rooftop Cinema', id: 'h', room: other },
    { name: 'Café', id: 'i', room },
    { name: 'Main', id: 'j', node: 'other', room },
    { name: 'Main', id: 'k', node: 'third', room },
  ].map((t) => ({
    node: 'owner',
    ...t,
    address: theaterAddress(t.node || 'owner', t.id),
    handle: theaterHandle(t.node || 'owner', t.id, t.name),
  }));
  const ids = (name, spelling = true) =>
    resolveTheaters(name, room, entries, { spelling }).map((t) => t.id);
  for (const [name, id] of [
    ['auditorium', 'a'],
    ['main aud', 'a'],
    ['rooftop', 'b'],
    ['rooftp', 'b'],
    ['blue louge', 'd'],
    ['2', 'f'],
    ['cafe', 'i'],
    ['rooftop at elsewhere.example', 'h'],
    ['elsewhere.example/rooftop', 'h'],
    [entries[6].address, 'h'],
    [entries[9].handle, 'k'],
  ])
    assert.deepEqual(ids(name), [id], name);
  assert.deepEqual(ids('rooftp', false), [], 'spelling correction only where asked');
  assert.deepEqual(ids('rooftop and lounge'), ['b', 'd']);
  assert.deepEqual(ids('2, 3'), ['f', 'g']);
  // Theaters of several households can be named together.
  assert.deepEqual(ids('lounge and rooftop at elsewhere.example'), ['d', 'h']);
  assert.equal(ids('all and rooftop at elsewhere.example').length, 10);
  assert.deepEqual(ids('lounge and cinema'), [], 'an ambiguous part names nothing');
  assert.equal(ids('all').length, 9);
  assert.ok(resolveTheaters('cinema', room, entries).ambiguous);
  assert.ok(resolveTheaters('main', room, entries).ambiguous);
  for (const name of ['9', 'studio 9', 'rooftop at missing.example', 'nothing'])
    assert.deepEqual(ids(name), [], name);
  assert.equal(displayName(entries[1], entries, room), 'Rooftop Cinema');
  assert.equal(displayName(entries[6], entries, room), 'Rooftop Cinema at elsewhere.example');
  assert.equal(displayName(entries[8], entries, room), entries[8].handle);
  // Another version or a malformed node is ignored.
  for (const text of [
    'not json',
    '{"p":"rt2/5","node":"x","kind":"presence"}',
    '{"p":"rt2/6","node":{},"kind":"presence"}',
  ])
    assert.equal(decode({ hidden: true, bot: true, text }), null);
});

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

test('the outbox keeps the send limit, sends the most urgent first and counts what it drops', async () => {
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
              done(null, {});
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
  // A full queue drops the least urgent message and says so.
  const flood = Array.from({ length: 40 }, (_, i) => room.send('presence ' + i, { hidden: true }));
  const dropped = (await Promise.all(flood)).filter((ok) => !ok).length;
  assert.ok(dropped > 0);
  assert.equal(rooms.status().rooms[0].dropped, dropped);
  assert.match(rooms.status().rooms[0].error, /send limit/);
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

test('the status page sees remote playback progress, advanced to now', () => {
  let clock = 1000;
  const store = { config: () => ({ network: { name: 'here' }, theaters: [] }) };
  const rooms = new Rooms({ clock: () => clock });
  const d = new TheaterDirectory('local', { items: new Map() }, store, {
    rooms,
    clock: () => clock,
  });
  const theater = {
    id: 'wren',
    name: 'Wren',
    room: 'https://room.example',
    state: 'playing',
    ready: true,
    available: true,
    current: 'Harbor',
    position: 10,
    duration: 12,
    progress: null,
  };
  const advert = (t) => ({
    hidden: true,
    bot: true,
    text: encode('laptop', 'presence', {
      name: 'field-laptop',
      rooms: ['https://room.example'],
      theaters: [t],
    }),
  });
  const hear = (t) => {
    const m = advert(t);
    d.receive(decode(m), m, 'https://room.example');
  };
  for (const bad of [{ position: -1 }, { duration: 'long' }, { progress: 101 }, { progress: 4.5 }])
    assert.equal(decode(advert({ ...theater, ...bad })), null, JSON.stringify(bad));
  hear(theater);
  clock += 1500;
  let s = d.status();
  assert.equal(s.entries[0].position, 11.5);
  assert.deepEqual(
    s.installations.map((x) => [x.name, x.age]),
    [
      ['here', 0],
      ['field-laptop', 1500],
    ],
  );
  clock += 5000;
  assert.equal(d.status().entries[0].position, 12, 'never past the end');
  hear({ ...theater, state: 'paused' });
  clock += 5000;
  assert.equal(d.status().entries[0].position, 10, 'paused theaters stay put');
  d.close();
});

test('each installation advertises its part in the cache network', () => {
  const store = { config: () => ({ network: { name: 'here' }, theaters: [] }) };
  const d = new TheaterDirectory('local', { items: new Map() }, store, { rooms: new Rooms() });
  const mine = {
    shared: true,
    titles: 912,
    used: 67e9,
    allocation: 1e11,
    peers: 1,
    unreachable: 0,
    up: 1989,
    down: 10877,
    transfers: 1,
  };
  d.cache = () => mine;
  assert.deepEqual(decode({ hidden: true, bot: true, text: d.snapshot() }).cache, mine);
  const theater = {
    id: 'wren',
    name: 'Wren',
    room: 'https://room.example',
    state: 'idle',
    ready: true,
    available: true,
    current: null,
    position: null,
    duration: null,
    progress: null,
  };
  const advert = (cache) => ({
    hidden: true,
    bot: true,
    text: encode('laptop', 'presence', {
      name: 'field-laptop',
      rooms: ['https://room.example'],
      theaters: [theater],
      cache,
    }),
  });
  for (const bad of [
    { ...mine, used: -1 },
    { ...mine, peers: 1.5 },
    { ...mine, up: '9' },
    { ...mine, shared: 1 },
    'big',
  ])
    assert.equal(decode(advert(bad)), null, JSON.stringify(bad));
  assert.equal(decode(advert(null)).cache, null);
  assert.deepEqual(
    decode(advert({ ...mine, extra: 'x' })).cache,
    mine,
    'unknown fields are dropped',
  );
  const m = advert({ ...mine, titles: 3 });
  d.receive(decode(m), m, 'https://room.example');
  assert.deepEqual(
    d.status().installations.map((x) => [x.name, x.cache?.titles]),
    [
      ['here', 912],
      ['field-laptop', 3],
    ],
  );
  d.close();
});

test('one presence carries the storage peer; an installation without theaters never answers chat', () => {
  const room = 'https://room.example',
    peer = '12D3KooW' + 'a'.repeat(44);
  const store = { config: () => ({ mrrUrl: room, network: { name: 'nas box' }, theaters: [] }) };
  const d = new TheaterDirectory('nas', { items: new Map() }, store, { rooms: new Rooms() });
  d.storage = () => ({ peer, free: 5e9, a: [] });
  const mine = decode({ hidden: true, bot: true, text: d.snapshot() });
  assert.deepEqual(
    [mine.kind, mine.theaters, mine.storage],
    ['presence', [], { peer, free: 5e9, a: [] }],
  );
  const heard = [];
  d.onStorage = (p) => heard.push([p.node, p.name, p.peer, p.household]);
  // The same presence with its JSON edited.
  const edit = (json, ...pairs) => {
    for (let i = 0; i < pairs.length; i += 2) json = json.replace(pairs[i], pairs[i + 1]);
    return json;
  };
  const m = {
    hidden: true,
    bot: true,
    socketId: 's',
    text: edit(d.snapshot(), '"node":"nas"', '"node":"other"'),
  };
  d.receive(decode(m), m, room);
  // Another household's storage peer is named by its instance; this household's is not.
  const far = {
    ...m,
    text: edit(
      m.text,
      '"node":"other"',
      '"node":"far"',
      '"home":"' + room + '"',
      '"home":"https://far.example"',
    ),
  };
  d.receive(decode(far), far, room);
  assert.deepEqual(heard, [
    ['other', 'nas box', peer, null],
    ['far', 'nas box', peer, 'far.example'],
  ]);
  assert.equal(d.leader(room), false, 'no theaters here, so no replies here');
  d.close();
});
