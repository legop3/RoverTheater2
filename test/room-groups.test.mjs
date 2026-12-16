import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { RoomClock, RoomGroups, mediaFingerprint } from '../server/room-groups.mjs';
import { parseSeekTime } from '../server/requests.mjs';

test('room clock estimates a common server time despite differing local clocks', () => {
  let a = 10000, b = 70000;
  const x = new RoomClock(() => a), y = new RoomClock(() => b);
  x.observe('room', { ts: 5000 });
  y.observe('room', { ts: 5000 });
  a += 1000; b += 1000;
  assert.equal(x.time('room'), 6000);
  assert.equal(y.time('room'), 6000);
  assert.equal(x.time('unknown'), null);
});

test('seek parsing accepts conventional positions and rejects malformed inputs', () => {
  assert.equal(parseSeekTime('83'), 83);
  assert.equal(parseSeekTime('1:23'), 83);
  assert.equal(parseSeekTime('1:02:03'), 3723);
  for (const value of ['-1', '1:99', 'x', '1:2', '999999']) assert.throws(() => parseSeekTime(value));
});

test('fingerprints compare actual file bytes or verified CID catalog hashes', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rt2-fingerprint-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'clip.mp4');
  await fs.writeFile(file, 'media');
  const expected = createHash('sha256').update('media').digest('hex');
  assert.equal(await mediaFingerprint({ kind: 'local' }, { path: file }, {}), expected);
  assert.equal(await mediaFingerprint({ kind: 'shared', cid: 'test' },
    { path: 'http://127.0.0.1/ipfs/test' }, { shared: () => [{ cid: 'test', hash: expected }] }), expected);
  assert.equal(await mediaFingerprint({ kind: 'shared', cid: 'test' },
    { path: file }, { shared: () => [{ cid: 'test', hash: '0'.repeat(64) }] }), expected);
  const library = { shared: () => [{ cid: 'test', hash: expected }] };
  for (const url of ['http://127.0.0.1:80/ipfs/test', 'http://127.0.0.1:18081/ipfs/test'])
    assert.equal(await mediaFingerprint({ kind: 'shared', cid: 'test' }, { path: url }, library), expected);
  for (const url of ['http://example.test/ipfs/test', 'http://127.0.0.1/ipfs/other',
    'http://127.0.0.1/ipfs/test?redirect=1', 'http://user@127.0.0.1/ipfs/test'])
    await assert.rejects(mediaFingerprint({ kind: 'shared', cid: 'test' }, { path: url }, library));
  await assert.rejects(mediaFingerprint({ kind: 'stream' }, { path: 'https://example.test' }, {}));
});

test('hidden reports do not create a group and require a known room socket', () => {
  const directory = { node: 'own', clock: () => 100, remote: new Map([['peer', {
    seen: 100, sockets: new Map([['room', 'peer-socket']])
  }]]) };
  const groups = new RoomGroups(directory);
  assert.equal(groups.sender('room', { id: 'mine' }, 'peer', { socketId: 'wrong' }), false);
  assert.equal(groups.sender('room', { id: 'mine' }, 'peer', { socketId: 'peer-socket' }), true);
  const message = { hidden: true, bot: true, socketId: 'peer-socket', text: JSON.stringify({
    p: 'rt2-room-groups/1', node: 'peer', groups: [{ id: 'fake', members: '', round: 0, players: [] }]
  }) };
  assert.equal(groups.receive('room', { id: 'mine' }, message), true);
  assert.equal(groups.groups.size, 0);
});
