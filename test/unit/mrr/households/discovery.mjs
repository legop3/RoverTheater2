// Discovery, unique installation names and an installation still settling.
import assert from 'node:assert/strict';
import { sleep, until } from '../chat-room.mjs';

export async function discovery(h) {
  const { rooms, dirs, stores, players } = h;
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
  h.now += 20000; // advance discovery grace without sleeping
  // An installation that has just joined answers for its own theater while
  // it waits, even though a settled installation leads the room.
  const joined = dirs[2].rooms.get(rooms[1].url),
    since = joined.since;
  joined.since = h.now;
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
}
