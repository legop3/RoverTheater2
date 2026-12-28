// Sync groups: folder order, transport commands and another household joining.
import test from 'node:test';
import assert from 'node:assert/strict';
import { RoomGroups } from '../../../../server/mrr/groups/index.mjs';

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
