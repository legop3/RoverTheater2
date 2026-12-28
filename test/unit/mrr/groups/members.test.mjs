// Sync groups: YouTube choices shared by the leader, and spectators that only observe.
import test from 'node:test';
import assert from 'node:assert/strict';
import { RoomGroups } from '../../../../server/mrr/groups/index.mjs';
import { decode, encode } from '../../../../server/mrr/envelope.mjs';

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
    b.directory.remote.set('a', { seen: Date.now() });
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
