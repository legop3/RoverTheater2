// Checks the original-source catalog separately from IPFS replicas and ensures remote stream aliases require operator trust.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  sourceId,
  validateLibrary,
  publicStream,
  SharedLibrary,
} from '../server/shared-library.mjs';
import { selectRequest, prepareRequest } from '../server/requests.mjs';
import { defaultPlayback } from '../server/config.mjs';
// Source identities change when the source version changes; peer metadata is bounded.
test('original source IDs are opaque, versioned and bounded', () => {
  const row = { path: '/media/private/a.mp4', size: 4, mtime: 1 };
  const id = sourceId('node', row);
  assert.match(id, /^[a-f0-9]{64}$/);
  assert.notEqual(id, sourceId('node', { ...row, mtime: 2 }));
  assert.equal(
    validateLibrary({ version: 4, sources: [{ id, name: 'a.mp4', size: 4, retention:'library',replica:false }], streams: [] })
      .sources[0].id,
    id,
  );
  assert.equal(
    validateLibrary({
      version: 4,
      sources: [{ id: '../secret', name: 'a.mp4', size: 4 }],
      streams: [],
    }),
    null,
  );
  for(const version of [3,5,undefined])
    assert.equal(validateLibrary({version,sources:[{id,name:'a.mp4',size:4,retention:'library',replica:false}],streams:[]}),null);
  assert.equal(publicStream({ name: 'private', url: 'http://192.168.0.100/video' }), null);
  assert.equal(
    publicStream({ name: 'token', url: 'https://example.com/stream?token=secret' }),
    null,
  );
  assert.equal(
    publicStream({ name: 'channel', url: 'https://example.com/live.m3u8' }).name,
    'channel',
  );
});
// An advertised original can be played before it has a CID; remote URLs remain opt-in.
test('request selection uses online original even without imported CID; remote aliases require trust', async () => {
  const lib = {
    local: () => [],
    shared: () => [],
    remoteOriginals: () => [{ id: 'a'.repeat(64), node: 'owner', name: 'Movie.mp4', size: 5 }],
    streams: () => [
      { name: 'Peer channel', url: 'https://example.com/live', local: false, usable: false },
    ],
    sharedLibrary: { ensure: async () => ({path:'http://127.0.0.1:18081/ipfs/test',cid:'test'}) },
  };
  const cfg = defaultPlayback(),
    item = selectRequest('Movie', lib, cfg);
  assert.equal(item.kind, 'original');
  assert.equal((await prepareRequest(item, lib)).path, 'http://127.0.0.1:18081/ipfs/test');
  assert.throws(() => selectRequest('Peer channel', lib, cfg), /approval/);
  lib.streams = () => [
    { name: 'Peer channel', url: 'https://example.com/live', local: false, usable: true },
  ];
  const stream = selectRequest('Peer channel', lib, cfg);
  assert.equal(stream.kind, 'stream');
  assert.equal(stream.peerStream, true);
  assert.equal((await prepareRequest(stream, lib)).path, 'https://example.com/live');
});
