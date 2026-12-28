// Library changes, and questions answered by replying.
import assert from 'node:assert/strict';
import { sleep, until } from '../chat-room.mjs';
import { encode } from '../../../../server/mrr/envelope.mjs';

export async function questions(h) {
  const { rooms, dirs, changes, visible, queue, count, upstairs } = h;
  let n;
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
  const queued = () => visible(rooms[0]).filter((m) => m.text === 'Upstairs: Queued: clip').length,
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
}
