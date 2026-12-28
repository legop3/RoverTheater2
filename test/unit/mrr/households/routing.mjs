// Listings, help, choices and commands routed to each theater.
import assert from 'node:assert/strict';
import { sleep, until } from '../chat-room.mjs';

export async function routing(h) {
  const { rooms, dirs, visible, count } = h;
  const first = dirs[0].entries().find((t) => t.node === 'node0' && t.name === 'Main');
  const second = dirs[0].entries().find((t) => t.node === 'node1' && t.name === 'Main');
  const upstairs = dirs[0].entries().find((t) => t.name === 'Upstairs');
  const cinema = dirs[0].entries().find((t) => t.name === 'Cinema');
  Object.assign(h, { first, second, upstairs, cinema });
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
}
