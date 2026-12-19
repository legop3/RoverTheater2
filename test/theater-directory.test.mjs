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
import { Players } from '../server/player.mjs';
import { Rooms } from '../server/mrr/connection.mjs';
import { newTheater } from '../server/config.mjs';
import {
  TheaterDirectory,
  theaterAddress,
  theaterHandle,
  routeChat,
  parseAdvertisement,
  theaterHelp,
} from '../server/theater-directory.mjs';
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
    users = [];
  io.on('connection', (s) => {
    s.on('nickname:set', (_, ack) => ack({ success: true }));
    s.on('session:setRole', (_, ack) => ack({ success: true }));
    s.on('session:resync', () => s.emit('session:sync', { mode, users }, revision));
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
    chat: (text, socketId = 'viewer') => io.emit('chat:message', { text, id: randomUUID(), ts: Date.now(), socketId, nickname: 'Viewer', bot: false, hidden: false }),
    users: (next) => { users = next; io.emit('session:sync', { mode, users }, ++revision); },
    mode: (v) => {
      mode = v;
      io.emit('session:sync', { mode, users }, ++revision);
    },
    close: () => new Promise((r) => io.close(r)),
  };
}
// Check stable addressing and reject ambiguous shorthand.
test('stable addresses and explicit routing distinguish duplicates', () => {
  const room = 'https://one.example',
    other = 'https://two.example';
  const entries = [
    { name: 'Main', id: 'a', node: 'n1', prefix: '!', room },
    { name: 'Main', id: 'b', node: 'n2', prefix: '!', room: other },
  ].map((t) => ({
    ...t,
    address: theaterAddress(t.node, t.id),
    handle: theaterHandle(t.node, t.id, t.name),
  }));
  assert.equal(routeChat('!play clip', room, entries).target.id, 'a');
  assert.equal(routeChat('!queue @' + entries[1].address, room, entries).cmd, 'q');
  assert.equal(routeChat('!pause @' + entries[1].address, room, entries).cmd, 'pause');
  assert.equal(routeChat('!play @main clip', room, entries).target.id, 'a');
  assert.equal(routeChat('!play @two.example/main clip', room, entries).target.id, 'b');
  assert.deepEqual(routeChat('!play @all clip', room, entries).targets.map((t) => t.id), ['a']);
  assert.equal(routeChat('!play @' + entries[1].handle + ' clip', room, entries).target.id, 'b');
  assert.equal(routeChat('!play @' + entries[1].address + ' clip', room, entries).target.id, 'b');
  assert.equal(routeChat('play @' + entries[1].address + ' clip', room, entries).target.id, 'b');
  assert.equal(theaterAddress('n2', 'b'), entries[1].address);
  assert.equal(routeChat('!theaters all 2', room, entries).page, 2);
  assert.equal(routeChat('!help', room, entries).kind, 'help');
  assert.equal(routeChat('!list', room, entries).kind, 'list');
  assert.equal(routeChat('!now', room, entries).kind, 'now');
  const sameRoom = [...entries, { ...entries[1], room, name: 'Upstairs', handle: 'upstairs-123' }];
  assert.match(routeChat('!play wawa', room, sameRoom).message, /play wawa on Upstairs/);
  assert.equal(routeChat('!play @main,upstairs clip', room, sameRoom).kind, 'group');
  assert.equal(parseAdvertisement('{"p":"rt2-theaters/1","node":{}}'), null);
});
// Run multiple installations and theaters across rooms and verify independent queues and authorization.
test('mixed topology: two hosts in one room, multiple rooms and independent queues using real chat sockets', async () => {
  const rooms = [await fixture(), await fixture()],
    dirs = [],
    stores = [],
    players = [],
    folders = [];
  let clock = Date.now();
  const library = {
    local: () => [{ relative: 'clip.mp4', path: '/media/clip.mp4' }],
    shared: () => [],
    available: () => [],
  };
  try {
    const layouts = [
      [
        { name: 'Main', room: 0 },
        { name: 'Upstairs', room: 0 },
        { name: 'Other room', room: 1 },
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
      c.theaters = layout.map((x) => ({
        ...newTheater(),
        name: x.name,
        mrrUrl: rooms[x.room].url,
        enabled: true,
        autoplay: false,
        prefix: '!',
      }));
      store.saveConfig(c);
      const mrr = new Rooms({
        clock: () => clock,
        fetcher: async () => ({ ok: true, json: async () => rooms.map((r) => ({ url: r.url })) }),
      });
      const p = new Players(library, store, { headless: false, rooms: mrr });
      players.push(p);
      p.apply(c);
      const d = new TheaterDirectory('node' + i, p, store, {
        rooms: mrr,
      });
      dirs.push(d);
      await d.refresh();
    }
    await until(
      'all real spectator connections',
      () =>
        dirs.every((d) => d.readyRooms().length === 2) &&
        players.every((p) => [...p.items.values()].every((t) => t.allowed())),
    );
    await Promise.all(dirs.map((d) => d.publish()));
    await until('all five theaters discovered', () => dirs.every((d) => d.entries().length === 5));
    clock += 20000; // advance discovery grace without sleeping
    const first = dirs[0].entries().find((t) => t.node === 'node0' && t.name === 'Main');
    const second = dirs[0].entries().find((t) => t.node === 'node1' && t.name === 'Main');
    const upstairs = dirs[0].entries().find((t) => t.name === 'Upstairs');
    const cinema = dirs[0].entries().find((t) => t.name === 'Cinema');
    const other = dirs[0].entries().find((t) => t.name === 'Other room');
    const count = (t) => stores[Number(t.node.slice(4))].queue(t.id).length;
    const visible = (r) => r.messages.filter((m) => !m.hidden);
    let n = visible(rooms[0]).length;
    rooms[0].chat('!theaters');
    await until('single directory reply', () => visible(rooms[0]).length > n);
    await sleep(150);
    assert.equal(visible(rooms[0]).length, n + 1);
    assert.match(visible(rooms[0]).at(-1).text, /Upstairs/);
    assert.doesNotMatch(visible(rooms[0]).at(-1).text, /Cinema/);
    n = visible(rooms[0]).length;
    rooms[0].chat('!theaters all');
    await until('global listing', () => visible(rooms[0]).length > n);
    assert.match(visible(rooms[0]).at(-1).text, /Cinema/);
    n = visible(rooms[0]).length;
    rooms[0].chat('!help');
    await until('global help even with multiple theaters', () => visible(rooms[0]).length > n);
    assert.match(visible(rooms[0]).at(-1).text, /play movie on /);
    assert.ok(visible(rooms[0]).at(-1).text.length < 400);
    n = visible(rooms[0]).length;
    rooms[0].chat('!play wawa');
    await until('concrete playback choices', () => visible(rooms[0]).length > n);
    assert.match(visible(rooms[0]).at(-1).text, /play wawa on Upstairs/);
    // Duplicate prefixes and names must not trigger any queue mutations.
    n = visible(rooms[0]).length;
    rooms[0].chat('!q clip');
    await until('ambiguous shorthand', () => visible(rooms[0]).length > n);
    rooms[0].chat('!q @main clip');
    await sleep(150);
    assert.equal(
      [first, second, upstairs, cinema, other].reduce((sum, t) => sum + count(t), 0),
      0,
    );
    rooms[0].chat('!q @' + first.handle + ' clip');
    await until('first local theater', () => count(first) === 1);
    rooms[0].chat('queue clip on Upstairs');
    await until('second theater same host', () => count(upstairs) === 1);
    rooms[0].chat('!q @' + second.handle + ' clip');
    await until('same room different host', () => count(second) === 1);
    rooms[0].chat('queue clip on Cinema at ' + new URL(rooms[1].url).host);
    await until('different room different host', () => count(cinema) === 1);
    rooms[0].chat('!q @other-room clip');
    await until('different room same host', () => count(other) === 1);
    await sleep(150);
    for (const t of [first, second, upstairs, cinema, other]) assert.equal(count(t), 1);
    // Originating room and target room each enforce their own mode.
    rooms[1].mode('lockdown');
    await until('target mode restriction', () => !players[2].items.get(cinema.id).allowed());
    n = visible(rooms[0]).length;
    rooms[0].chat('!q @' + cinema.address + ' clip');
    await until('target rejection', () => visible(rooms[0]).length > n);
    assert.equal(count(cinema), 1);
    rooms[1].mode('open');
    rooms[0].mode('admin');
    await until(
      'origin mode restriction',
      () => dirs[2].rooms.get(rooms[0].url).session?.mode === 'admin',
    );
    n = visible(rooms[0]).length;
    rooms[0].chat('!q @' + cinema.address + ' clip');
    await until('origin rejection', () => visible(rooms[0]).length > n);
    assert.equal(count(cinema), 1);
    rooms[0].mode('open');
    await until(
      'origin restored',
      () => dirs[2].rooms.get(rooms[0].url).session?.mode === 'open',
    );
    rooms[0].chat('!q @' + cinema.address + ' clip');
    await until('cross-room recovery', () => count(cinema) === 2);
    // An occupied destination requires approval from its own viewers.
    rooms[1].users([{ socketId: 'viewer', userId: 'human', role: 'user' }]);
    await until('occupied roster', () => dirs[2].rooms.get(rooms[1].url).session?.users?.length === 1);
    rooms[0].chat('!q @' + cinema.address + ' clip');
    const pending = await until('external approval prompt', () => dirs[2].external.status()[0]);
    assert.equal(count(cinema), 2);
    rooms[0].chat('!yes ' + pending.id);
    await sleep(100);
    assert.equal(dirs[2].external.pending.get(pending.id).votes.size, 0);
    rooms[1].chat('yes ' + pending.id);
    await until('destination vote', () => dirs[2].external.pending.get(pending.id).votes.size === 1);
    clock += 31000;
    dirs[2].external.tick();
    assert.equal(count(cinema), 3);
    rooms[0].chat('!q @' + cinema.address + ' clip');
    const rejected = await until('second external prompt', () => dirs[2].external.status()[0]);
    rooms[1].chat('!no ' + rejected.id);
    await until('destination rejection', () => dirs[2].external.pending.get(rejected.id).votes.size === 1);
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
      dirs.every(d => d.entries().length === 5 &&
        d.entries().some(t => t.address === second.address && t.name === 'Renamed' && t.available) &&
        d.entries().filter(t => t.room === rooms[0].url).every(t => t.available)),
    );
    // Every directory sees room 0 chat, including node2 whose only player
    // is in room 1. It must observe the group without touching that player.
    const cinemaPlayer = players[2].items.get(cinema.id);
    const cinemaQueue = count(cinema);
    const otherPlayer = players[0].items.get(other.id);
    const otherQueue = count(other);
    rooms[0].chat('!play clip on all theaters');
    await until('group command observed through both room directories', () =>
      dirs.every((d) => d.groups.active(rooms[0].url).length === 1));
    const observer = dirs[2].groups.active(rooms[0].url)[0];
    assert.deepEqual(dirs[2].groups.owned(observer), []);
    assert.equal(observer.controller, null);
    assert.equal(observer.prepared, null);
    assert.ok(!cinemaPlayer.sync);
    assert.ok(!otherPlayer.sync);
    assert.equal(count(cinema), cinemaQueue);
    assert.equal(count(other), otherQueue);
    rooms[0].chat('!queue clip on all theaters');
    await until('observer tracks the group queue', () =>
      dirs.every((d) => d.groups.active(rooms[0].url)[0]?.playlist.length === 2));
    assert.equal(count(cinema), cinemaQueue);
    assert.equal(count(other), otherQueue);
    // Offline peers expire; no storage subsystem is needed for discovery.
    dirs[2].close();
    clock += 91000;
    assert.ok(!dirs[0].entries().some((t) => t.node === 'node2'));
  } finally {
    for (const d of dirs) { d.close(); d.rooms.close(); }
    for (const p of players) p.close();
    for (const s of stores) s.close();
    await Promise.all(rooms.map((r) => r.close()));
    await Promise.all(folders.map((d) => fs.rm(d, { recursive: true, force: true })));
  }
});

// Natural syntax uses the same routing and authorization as explicit addresses.
test('natural names, groups, remote qualifiers and titles containing on', () => {
  const room = 'https://one.example', other = 'https://two.example';
  const entries = [
    { name: 'Theater 1', id: 'a', node: 'n1', room },
    { name: 'Theater 2', id: 'b', node: 'n2', room },
    { name: 'Theater 1', id: 'c', node: 'n3', room: other },
  ].map((t) => ({ ...t, prefix: '!', address: theaterAddress(t.node, t.id),
    handle: theaterHandle(t.node, t.id, t.name) }));
  const route = (text, list = entries) => routeChat(text, room, list);
  for (const text of ['!play wall-e on theater 1', '!play wall-e ON THEATER 1',
    '!play wall-e on theater-1', '!play "wall-e" on Theater 1'])
    assert.equal(route(text).target.id, 'a');
  assert.equal(route('!play wall-e on theater 1').q, 'wall-e');
  assert.equal(route('!play 8mb on 1').target.id, 'a');
  assert.equal(route('!play 8mb on 1').q, '8mb');
  assert.equal(route('!queue Life on Mars on Theater 2').q, 'Life on Mars');
  assert.equal(route('!play Life on Mars', [entries[0]]).q, 'Life on Mars');
  assert.equal(route('!play "Life on Theater 1"', [entries[0]]).q, 'Life on Theater 1');
  assert.equal(route('!play movie on Theater 99').kind, 'error');
  assert.equal(route('!skip on Theater 99').kind, 'error');
  for (const cmd of ['skip', 'pause', 'resume', 'now', 'shuffle'])
    assert.equal(route('!' + cmd + ' Theater 2').target.id, 'b');
  assert.equal(route('!queue on Theater 1').q, '');
  assert.equal(route('!seek 1:23 on Theater 2').q, '1:23');
  for (const text of ['!play wall-e on all theaters', '!play wall-e on both',
    '!play wall-e on Theater 1 and Theater 2', '!shuffle all theaters'])
    assert.deepEqual(route(text).targets.map((t) => t.id), ['a', 'b']);
  assert.equal(route('!play wall-e on Theater 1 at two.example').target.id, 'c');
  assert.equal(route('!play wall-e on two.example/Theater 1').target.id, 'c');
  assert.equal(route('!play wall-e on Theater 1 at missing.example').kind, 'error');
  assert.equal(route('!play wall-e on Theater 1', [...entries, { ...entries[2], room }]).kind, 'error');
  assert.equal(route('!help groups').topic, 'groups');
  assert.ok(theaterHelp('', room, entries).length < 400);
  assert.match(theaterHelp('', room, entries), /play movie on Theater 1/);
  assert.doesNotMatch(theaterHelp('', room, [entries[0]]), /on Theater 1/);
  assert.match(theaterHelp('groups', room, entries), /shuffle on all theaters/);
  assert.match(theaterHelp('remote', room, entries), /at two.example/);
  assert.match(theaterHelp('play', room, entries), /play movie on Theater 1/);
  for (const topic of ['', 'playback', 'groups', 'remote', 'play'])
    assert.doesNotMatch(theaterHelp(topic, room, entries), /\u2014/);
});

// Test the same name resolution with unrelated naming schemes, not special
// cases for the names used by a particular installation.
test('theater search accepts unique fragments and minor spelling errors without guessing', () => {
  const room = 'https://venue.example', other = 'https://elsewhere.example';
  const entries = [
    { name: 'Main Auditorium', id: 'a', room },
    { name: 'Rooftop Cinema', id: 'b', room },
    { name: 'Basement Cinema', id: 'c', room },
    { name: 'Blue Lounge', id: 'd', room },
    { name: 'Annex 12', id: 'e', room },
    { name: 'Studio 2', id: 'f', room },
    { name: 'Studio 3', id: 'g', room },
    { name: 'Rooftop Cinema', id: 'h', room: other },
    { name: 'Café', id: 'i', room },
  ].map((t) => ({ ...t, node: 'owner', prefix: '!', address: theaterAddress('owner', t.id),
    handle: theaterHandle('owner', t.id, t.name) }));
  const route = (text) => routeChat(text, room, entries);
  for (const [name, id] of [['auditorium', 'a'], ['main aud', 'a'], ['rooftp', 'b'],
    ['rooftop', 'b'], ['blue louge', 'd'], ['12', 'e'], ['2', 'f'], ['cafe', 'i']]) {
    const r = route('!play movie on ' + name);
    assert.equal(r.kind, 'target', name);
    assert.equal(r.target.id, id, name);
    assert.equal(r.q, 'movie', name);
  }
  assert.equal(route('!play movie on cinema').kind, 'error');
  assert.equal(route('!play movie on studio').kind, 'error');
  assert.equal(route('!play movie on 9').kind, 'error');
  assert.equal(route('!play movie on Studio 9').kind, 'error');
  assert.equal(route('!skip rooftop').target.id, 'b');
  assert.equal(route('!queue on auditorium').q, '');
  assert.equal(route('!play movie on rooftp at elsewhere.example').target.id, 'h');
  assert.deepEqual(route('!play movie on rooftop and lounge').targets.map((t) => t.id), ['b', 'd']);
  assert.equal(route('!play @rooftp movie').target.id, 'b');
  assert.equal(route('!play @2 movie').target.id, 'f');
  assert.equal(route('!play @cinema movie').kind, 'error');
  assert.equal(route('!play "Life on Mars"').kind, 'error'); // several screens, title intact
  assert.match(route('!play "Life on Mars"').message, /Life on Mars/);
  assert.equal(routeChat('!play Life on Mars', room, [entries[0]]).q, 'Life on Mars');
  assert.equal(route('!play movie on 2 and 3').kind, 'group');
});

test('prefix-free playback is opt-out, while generic conversation is ignored', () => {
  const room = 'https://venue.example', other = 'https://other.example';
  const entries = [
    { name: 'Rooftop Cinema', id: 'a', room, requirePrefix: false },
    { name: 'Blue Lounge', id: 'b', room, requirePrefix: false },
    { name: 'Main Auditorium', id: 'c', room: other, requirePrefix: false },
  ].map((t) => ({ ...t, node: 'owner', prefix: '!', address: theaterAddress('owner', t.id),
    handle: theaterHandle('owner', t.id, t.name) }));
  const route = (text, list = entries) => routeChat(text, room, list);
  for (const text of ['play wall-e on rooftop', 'PLAY wall-e on rooftp', 'queue wall-e on rooftop'])
    assert.equal(route(text).target.id, 'a');
  assert.equal(route('play wall-e on rooftop').q, 'wall-e');
  assert.equal(route('youtube audience pilot on all').cmd, 'youtube');
  assert.equal(route('youtube audience pilot on all').q, 'audience pilot');
  assert.equal(route('youtube audience pilot on all').targets.length, 2);
  assert.equal(route('!youtube audience pilot on rooftop and lounge').kind, 'group');
  assert.equal(route('play wall-e', [entries[0]]).target.id, 'a');
  assert.equal(route('play wall-e').kind, 'error');
  assert.equal(route('skip rooftop').target.id, 'a');
  assert.equal(route('seek 1:23 on lounge').q, '1:23');
  assert.deepEqual(route('play movie on all theaters').targets.map((t) => t.id), ['a', 'b']);
  assert.equal(route('shuffle all theaters').kind, 'group');
  assert.equal(route('play movie on auditorium at other.example').target.id, 'c');
  for (const text of ['help', 'help me', 'now', 'now rooftop', 'list', 'theaters',
    'find movie', 'info rooftop', 'streams', 'contribute', 'yes 12345678', 'no 12345678',
    'play', 'queue', 'queue on rooftop', 'pause', 'pause for a minute', 'skip',
    'resume', 'shuffle', 'seek 1:23', 'p movie', 'please play movie on rooftop'])
    assert.equal(route(text), null, text);
  assert.equal(route('theater help').kind, 'help');
  assert.equal(route('show theaters').kind, 'list');
  assert.equal(route('now playing').kind, 'now');
  assert.equal(route('show queue on rooftop').target.id, 'a');
  assert.equal(route('find title Garden').q, 'Garden');
  assert.equal(route('!help').kind, 'help');
  assert.equal(route('!now').kind, 'now');
  assert.equal(route('!queue on rooftop').target.id, 'a');

  const mixed = entries.map((t) => ({ ...t, requirePrefix: t.id === 'b' || t.id === 'c' }));
  assert.equal(route('play movie on rooftop', mixed).target.id, 'a');
  assert.equal(route('play movie on lounge', mixed), null);
  assert.equal(route('play movie on all theaters', mixed), null);
  assert.equal(route('play movie on rooftop and lounge', mixed), null);
  assert.equal(route('play movie', mixed), null);
  assert.equal(route('play movie on auditorium at other.example', mixed), null);
  assert.equal(route('!play movie on lounge', mixed).target.id, 'b');
  assert.equal(route('!play movie on all theaters', mixed).targets.length, 2);
});

test('help teaches natural syntax and respects mixed prefix policies', () => {
  const room = 'https://venue.example';
  const entries = [
    { name: 'Rooftop Cinema', id: 'a', room, requirePrefix: false },
    { name: 'Blue Lounge', id: 'b', room, requirePrefix: false },
  ].map((t) => ({ ...t, node: 'owner', prefix: '!', address: theaterAddress('owner', t.id),
    handle: theaterHandle('owner', t.id, t.name) }));
  assert.equal(theaterHelp('', room, entries), [
    'RoverTheater',
    'play movie on Rooftop Cinema',
    'play movie on all theaters',
    'queue movie on Blue Lounge',
    'find title movie | now playing | show theaters',
    'theater help playback | theater help groups | theater help remote',
  ].join('\n'));
  assert.match(theaterHelp('playback', room, entries), /\npause on Rooftop Cinema\n/);
  assert.match(theaterHelp('groups', room, entries), /\nshuffle on all theaters/);
  assert.match(theaterHelp('queue', room, entries), /show queue on Rooftop Cinema \(view queue\)/);
  const mixed = [entries[0], { ...entries[1], requirePrefix: true }];
  const help = theaterHelp('', room, mixed);
  assert.match(help, /\nplay movie on Rooftop Cinema\n/);
  assert.match(help, /\n!play movie on all theaters\n/);
  assert.match(help, /\n!queue movie on Blue Lounge\n/);
  const strict = entries.map((t) => ({ ...t, requirePrefix: true }));
  assert.match(theaterHelp('', room, strict), /\n!play movie on Rooftop Cinema\n/);
  const single = theaterHelp('', room, [entries[0]]);
  assert.match(single, /\nplay movie\nqueue movie\n/);
  assert.doesNotMatch(single, /all theaters|Rooftop Cinema/);
  assert.match(theaterHelp('', room, []), /!theaters all/);
  for (const list of [entries, mixed, strict]) {
    for (const line of theaterHelp('', room, list).split('\n').slice(1, 4))
      assert.ok(['target', 'group'].includes(routeChat(line, room, list)?.kind), line);
  }
});
