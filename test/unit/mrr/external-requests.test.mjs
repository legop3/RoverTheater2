import test from 'node:test';
import assert from 'node:assert/strict';
import { electorate, ExternalRequests } from '../../../server/mrr/consent.mjs';

test('unknown roster is not empty; unknown spectators count; known bot sockets do not', () => {
  assert.equal(electorate({}), null);
  assert.equal(electorate({ users: [] }).size, 0);
  const users = [
    { socketId: 'a', role: 'spectator' },
    { socketId: 'b', role: 'spectator' },
    { socketId: 'c', role: 'user', userId: 'human' },
  ];
  assert.deepEqual(
    [...electorate({ users }, new Set(['b']))],
    [
      ['a', 'a'],
      ['c', 'human'],
    ],
  );
});
