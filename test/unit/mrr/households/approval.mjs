// Room modes on both ends, and approval by an occupied room.
import assert from 'node:assert/strict';
import { sleep, until } from '../chat-room.mjs';

export async function approval(h) {
  const { rooms, dirs, players, visible, count, cinema } = h;
  let n;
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
  await until('destination vote', () => dirs[2].external.pending.get(pending.id).votes.size === 1);
  h.now += 31000;
  dirs[2].external.tick();
  assert.equal(count(cinema), 3);
  rooms[0].chat('queue clip on ' + cinema.address);
  const rejected = await until('second external prompt', () => dirs[2].external.status()[0]);
  rooms[1].chat('no ' + rejected.id);
  await until(
    'destination rejection',
    () => dirs[2].external.pending.get(rejected.id).votes.size === 1,
  );
  h.now += 31000;
  dirs[2].external.tick();
  assert.equal(count(cinema), 3);
}
