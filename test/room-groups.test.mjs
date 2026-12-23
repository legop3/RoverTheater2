import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { RoomClock, RoomGroups, mediaFingerprint } from '../server/mrr/groups.mjs';
import { decode, encode } from '../server/mrr/envelope.mjs';
import { parseSeekTime } from '../server/chat/grammar.mjs';

test('room clock estimates a common server time despite differing local clocks', () => {
  let a = 10000,
    b = 70000;
  const x = new RoomClock(() => a),
    y = new RoomClock(() => b);
  x.observe('room', { ts: 5000 });
  y.observe('room', { ts: 5000 });
  a += 1000;
  b += 1000;
  assert.equal(x.time('room'), 6000);
  assert.equal(y.time('room'), 6000);
  assert.equal(x.time('unknown'), null);
});

test('seek parsing accepts conventional positions and rejects malformed inputs', () => {
  assert.equal(parseSeekTime('83'), 83);
  assert.equal(parseSeekTime('1:23'), 83);
  assert.equal(parseSeekTime('1:02:03'), 3723);
  for (const value of ['-1', '1:99', 'x', '1:2', '999999'])
    assert.throws(() => parseSeekTime(value));
});

test('fingerprints compare content identity: the CID played, or the one Kubo gives a file', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rt2-fingerprint-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'clip.mp4');
  await fs.writeFile(file, 'media');
  const cid = 'b' + 'a'.repeat(24);
  const expected = createHash('sha256')
    .update('cid:' + cid)
    .digest('hex');
  const asked = [];
  const library = {
    network: {
      identify: async (f) => {
        asked.push(f);
        return cid;
      },
    },
  };
  assert.equal(await mediaFingerprint({ kind: 'local' }, { path: file }, library), expected);
  assert.deepEqual(asked, [file]);
  assert.equal(
    await mediaFingerprint(
      { kind: 'shared', cid },
      { path: 'http://127.0.0.1:17777/media/' + cid, cid },
      library,
    ),
    expected,
  );
  assert.equal(asked.length, 1, 'a played CID is not identified again');
  await assert.rejects(
    mediaFingerprint({ kind: 'stream' }, { path: 'https://example.test' }, {}),
    /library file/,
  );
});

test('hidden reports do not create a group and require a known room socket', () => {
  const directory = {
    node: 'own',
    clock: () => 100,
    remote: new Map([
      [
        'peer',
        {
          seen: 100,
          sockets: new Map([['room', 'peer-socket']]),
        },
      ],
    ]),
  };
  const groups = new RoomGroups(directory);
  assert.equal(groups.sender('room', { id: 'mine' }, 'peer', { socketId: 'wrong' }), false);
  assert.equal(groups.sender('room', { id: 'mine' }, 'peer', { socketId: 'peer-socket' }), true);
  const message = {
    hidden: true,
    bot: true,
    socketId: 'peer-socket',
    text: encode('peer', 'group', { groups: [{ id: 'fake', members: '', round: 0, players: [] }] }),
  };
  groups.receive('room', { id: 'mine' }, decode(message), message);
  assert.equal(groups.groups.size, 0);
});

test('YouTube group search resolves one canonical ID and never passes raw options to yt-dlp', async () => {
  const { resolveGroupYoutube, youtubeVideoUrl, youtubeLink } =
    await import('../server/theater/youtube.mjs');
  const video = await resolveGroupYoutube(
    'ytdl://ytsearch1:audience pilot',
    undefined,
    async (bin, args) => {
      assert.equal(bin, 'yt-dlp');
      assert.deepEqual(args.slice(-2), ['--', 'ytsearch1:audience pilot']);
      assert.ok(args.includes('--flat-playlist'));
      assert.ok(args.includes('--skip-download'));
      return { stdout: JSON.stringify({ entries: [{ id: 'abcdefghijk', ie_key: 'Youtube' }] }) };
    },
  );
  assert.equal(youtubeVideoUrl(video.id), 'https://www.youtube.com/watch?v=abcdefghijk');
  await assert.rejects(
    resolveGroupYoutube('ytdl://ytsearch1:missing', undefined, async () => ({
      stdout: '{"entries":[]}',
    })),
    /did not return/,
  );
  const neverRun = async () => {
    throw Error('direct links must not invoke yt-dlp');
  };
  for (const url of [
    'https://www.youtube.com/watch?v=abcdefghijk&list=foo',
    'https://youtu.be/abcdefghijk',
    'https://youtube.com/shorts/abcdefghijk',
  ]) {
    assert.equal((await resolveGroupYoutube(url, undefined, neverRun)).id, 'abcdefghijk');
  }
  assert.equal(youtubeLink('https://youtube.com.evil.example/watch?v=abcdefghijk'), null);
  await assert.rejects(
    resolveGroupYoutube('https://youtube.com/playlist?list=foo', undefined, neverRun),
    /channel or playlist/,
  );
  assert.throws(() => youtubeVideoUrl('https://example.test'));
});

test('group YouTube selection is made once by the leader and shared with followers', async () => {
  const room = 'https://room.example';
  const members = [
    { address: 'a'.repeat(16), node: 'a', id: 'first', room, available: true },
    { address: 'b'.repeat(16), node: 'b', id: 'second', room, available: true },
  ];
  let lookups = 0;
  const make = (node) => {
    const own = members.find((t) => t.node === node);
    const player = {
      library: { local: () => [], shared: () => [] },
      allowed: () => true,
      headless: false,
      joinSync(id, round) {
        this.sync = { id, round };
      },
      stageSync(item, hash) {
        this.item = item;
        this.hash = hash;
      },
      leaveSync() {
        this.sync = null;
      },
      syncStatus() {
        return {
          phase: 'preparing',
          hash: null,
          position: null,
          duration: null,
          paused: false,
          buffering: false,
          seekable: false,
        };
      },
    };
    const socket = {
      ready: true,
      session: { mode: 'open' },
      id: node + '-socket',
      send: async () => true,
    };
    const directory = {
      node,
      players: { items: new Map([[own.id, player]]) },
      store: { config: () => ({ playback: { youtube: true, streams: [] } }) },
      rooms: new Map([[room, socket]]),
      remote: new Map(),
      clock: Date.now,
      leader: () => node === 'a',
    };
    const group = new RoomGroups(directory, {
      resolveYoutube: async () => {
        lookups++;
        return { id: 'abcdefghijk', title: 'Actual video title', live: false };
      },
    });
    group.observeClock(room, { ts: Date.now() });
    return { group, player, socket, directory };
  };
  const a = make('a'),
    b = make('b');
  const msg = { id: 'viewer-event', ts: Date.now() };
  const route = { cmd: 'youtube', q: 'audience pilot', targets: members };
  try {
    a.group.command(room, a.socket, route, msg, () => {});
    b.group.command(room, b.socket, route, msg, () => {});
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(lookups, 1);
    const leader = a.group.active(room)[0],
      follower = b.group.active(room)[0];
    assert.equal(leader.youtubeId, 'abcdefghijk');
    assert.equal(follower.youtubeId, null);
    b.directory.remote.set('a', { seen: Date.now(), sockets: new Map([[room, 'a-socket']]) });
    const report = {
      hidden: true,
      bot: true,
      socketId: 'a-socket',
      ts: Date.now(),
      text: encode('a', 'group', {
        groups: [
          {
            id: leader.id,
            members: members.map((m) => m.address).join(','),
            round: 0,
            youtubeId: leader.youtubeId,
            youtubeTitle: leader.youtubeTitle,
            players: [],
          },
        ],
      }),
    };
    b.group.receive(room, b.socket, decode(report), report);
    for (let i = 0; i < 20 && !b.player.item; i++)
      await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(a.player.item.path, 'https://www.youtube.com/watch?v=abcdefghijk');
    assert.equal(b.player.item.path, a.player.item.path);
    assert.equal(a.player.item.resolvedTitle, 'Actual video title');
    assert.equal(b.player.item.resolvedTitle, a.player.item.resolvedTitle);
    assert.equal(b.player.hash, a.player.hash);
    assert.equal(lookups, 1);
  } finally {
    a.group.close();
    b.group.close();
  }
});

test('nonmember spectators observe group metadata without preparing or controlling media', () => {
  const room = 'https://room.example',
    other = 'https://other.example';
  const members = [
    { address: 'a'.repeat(16), node: 'a', id: 'first', room, available: true },
    { address: 'b'.repeat(16), node: 'b', id: 'second', room, available: true },
  ];
  let now = 10000;
  const replies = [],
    packets = [];
  const socket = {
    ready: true,
    session: { mode: 'open' },
    id: 'observer',
    send: async (...args) => {
      packets.push(args);
      return true;
    },
  };
  const otherSocket = { ...socket, id: 'other' };
  const directory = {
    node: 'observer',
    clock: () => now,
    remote: new Map(),
    // Any attempt to access a player or resolve a request here is a bug.
    players: {
      items: {
        get() {
          assert.fail('nonmember accessed local player');
        },
      },
    },
    store: {
      config() {
        assert.fail('nonmember attempted preparation');
      },
    },
    leader: () => true,
    rooms: new Map([
      [room, socket],
      [other, otherSocket],
    ]),
  };
  const groups = new RoomGroups(directory, { now: () => now });
  const command = (cmd, q, id, targets = members, origin = room) => {
    groups.observeClock(origin, { ts: now });
    groups.command(
      origin,
      directory.rooms.get(origin),
      { cmd, q, targets },
      { id, ts: now },
      (text) => replies.push(text),
    );
  };
  try {
    command('play', 'first', '1');
    const g = groups.active(room)[0];
    assert.ok(g);
    assert.equal(g.controller, null);
    assert.equal(g.prepared, null);
    assert.deepEqual(groups.localReports(g), []);
    assert.equal(g.selectedItem, null);
    groups.tick();
    assert.deepEqual(packets, []);
    command('q', 'second', '2');
    command('q', 'second', '2'); // duplicate in this room
    assert.deepEqual(groups.status()[0].queue, ['second']);
    command('q', '', '3');
    assert.equal(replies.at(-1), '1. second');
    command('skip', '', '4');
    assert.equal(g.round, 1);
    assert.equal(g.controller, null);
    command('pause', '', '5');
    assert.equal(g.paused, true);
    command('resume', '', '6');
    assert.equal(g.paused, false);
    // A separate MRR server may issue the same event ID. Its state is independent.
    const otherMembers = members.map((m, i) => ({
      ...m,
      room: other,
      address: String(i + 1).repeat(16),
    }));
    command('play', 'other clip', '1', otherMembers, other);
    assert.equal(groups.active(other).length, 1);
    command('shuffle', '', '7');
    assert.equal(groups.active(room).length, 0);
    assert.equal(groups.active(other).length, 1);
    command('play', 'empty', '8', []);
    assert.equal(groups.active(room).length, 0);
    assert.equal(replies.at(-1), 'No theaters selected in this room.');
  } finally {
    groups.close();
  }
});

test('synchronized folder order and manifest agree across installation paths and scan orders', () => {
  const rows = Array.from({ length: 12 }, (_, i) => ({
    relative: 'Movies/' + i + '.mp4',
    size: i + 1,
  }));
  function playlist(node, files, event = 'event') {
    const library = {
      local: () => files.map((row) => ({ ...row, path: '/' + node + '/' + row.relative })),
      shared: () => [],
    };
    const group = new RoomGroups({ node, players: { library }, entries: () => [] });
    return group.playlist('play', 'folder Movies', event);
  }
  const a = playlist('a', rows),
    b = playlist('b', [...rows].reverse());
  assert.deepEqual(
    a.map((x) => x.q),
    b.map((x) => x.q),
  );
  assert.equal(a[0].manifest, b[0].manifest);
  assert.notEqual(a[0].item.prefer, b[0].item.prefer);
  assert.notEqual(a[0].manifest, playlist('b', rows.slice(1))[0].manifest);
  assert.notDeepEqual(
    a.map((x) => x.q),
    playlist('a', rows, 'another').map((x) => x.q),
  );
});

test('transport commands on independent theaters reach each player and reply', () => {
  const room = 'https://room.example';
  const members = [
    { address: 'a'.repeat(16), node: 'n', id: 'first', room, available: true },
    { address: 'b'.repeat(16), node: 'n', id: 'second', room, available: true },
  ];
  const calls = [],
    replies = [];
  const player = (id) => ({
    allowed: () => true,
    headless: false,
    run: (cmd, q, reply) => {
      calls.push([id, cmd, q]);
      reply('ok');
    },
  });
  const directory = {
    node: 'n',
    clock: Date.now,
    remote: new Map(),
    leader: () => true,
    players: { items: new Map(members.map((m) => [m.id, player(m.id)])) },
    rooms: new Map([
      [room, { ready: true, session: { mode: 'open' }, id: 's', send: async () => true }],
    ]),
  };
  const groups = new RoomGroups(directory);
  try {
    groups.observeClock(room, { ts: Date.now() });
    groups.command(
      room,
      directory.rooms.get(room),
      { cmd: 'skip', q: '', targets: members },
      { id: 'e1', ts: Date.now() },
      (t) => replies.push(t),
    );
    assert.deepEqual(calls, [
      ['first', 'skip', ''],
      ['second', 'skip', ''],
    ]);
    assert.deepEqual(replies, ['Skipping selected theaters.']);
  } finally {
    groups.close();
  }
});

test('another household joins a group only after its vote, and its own room can take its theater back', () => {
  const home = 'https://a.example',
    away = 'https://b.example';
  const members = [
    { address: 'a'.repeat(16), node: 'a', id: 'here', name: 'Here', room: home, available: true },
    { address: 'b'.repeat(16), node: 'b', id: 'there', name: 'There', room: away, available: true },
  ];
  const joined = [],
    requests = [],
    replies = [];
  const player = {
    library: { local: () => [], shared: () => [] },
    allowed: () => true,
    headless: false,
    joinSync(id) {
      this.sync = { id, round: 0 };
      joined.push(id);
    },
    leaveSync() {
      this.sync = null;
    },
    syncStatus: () => ({
      phase: 'preparing',
      hash: null,
      position: null,
      duration: null,
      paused: false,
      buffering: false,
      seekable: false,
    }),
  };
  const socket = { ready: true, session: { mode: 'open' }, id: 'b-socket', send: async () => true };
  const directory = {
    node: 'b',
    clock: Date.now,
    remote: new Map(),
    leader: () => false,
    players: { items: new Map([['there', player]]) },
    store: { config: () => ({ playback: { youtube: true, streams: [] } }) },
    rooms: Object.assign(
      new Map([
        [home, socket],
        [away, { ...socket, id: 'b-home' }],
      ]),
      { household: () => 'a.example' },
    ),
    external: {
      request: (origin, route, message, execute, respond, decline) =>
        requests.push({ origin, route, execute, decline }),
    },
  };
  const groups = new RoomGroups(directory, {
    resolveYoutube: async () => ({ id: 'abcdefghijk', title: 't', live: false }),
  });
  const run = (room, route, id) => {
    groups.observeClock(room, { ts: Date.now() });
    groups.command(room, directory.rooms.get(room), route, { id, ts: Date.now() }, (t) =>
      replies.push(t),
    );
  };
  try {
    run(home, { cmd: 'youtube', q: 'clip', targets: members }, 'e1');
    const g = groups.active(home)[0];
    assert.ok(g);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].origin, home);
    assert.equal(requests[0].route.target.id, 'there');
    assert.deepEqual(joined, []);
    assert.equal(groups.localReports(g)[0].phase, 'preparing');
    requests[0].execute();
    assert.deepEqual(joined, [g.id]);
    // In its own household's room, the member is controlled from the group's room.
    const route = { cmd: 'pause', q: '', target: members[1] };
    assert.equal(
      groups.targetCommand(away, socket, route, { id: 'e2' }, (t) => replies.push(t)),
      true,
    );
    assert.match(replies.at(-1), /There: in sync from a\.example/);
    assert.equal(
      groups.targetCommand(away, socket, { ...route, cmd: 'play' }, { id: 'e3' }, () => {}),
      false,
    );
    assert.equal(g.done, true);
    assert.equal(player.sync, null);

    // A declined vote cancels the group everywhere through the failed report.
    run(home, { cmd: 'youtube', q: 'other', targets: members }, 'e4');
    const h = groups.active(home)[0];
    requests[1].decline('Request x declined: vote did not pass');
    groups.tick();
    assert.equal(h.done, true);
    assert.match(h.reason, /declined/);
    // A mode that refuses requests to other rooms refuses the group too.
    const closed = { ...socket, session: { mode: 'admin' } };
    groups.observeClock(home, { ts: Date.now() });
    directory.leader = () => true;
    groups.command(
      home,
      closed,
      { cmd: 'youtube', q: 'x', targets: members },
      { id: 'e5', ts: Date.now() },
      (t) => replies.push(t),
    );
    assert.match(replies.at(-1), /other households are unavailable/);
    assert.equal(groups.active(home).length, 0);
  } finally {
    groups.close();
  }
});
