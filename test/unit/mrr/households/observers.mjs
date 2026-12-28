// Renames, groups observed from another room, and expiry.
import assert from 'node:assert/strict';
import { until } from '../chat-room.mjs';

export async function observers(h) {
  const { rooms, dirs, stores, players, count, second, cinema } = h;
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
  h.now += 91000;
  assert.ok(!dirs[0].entries().some((t) => t.node === 'node2'));
}
