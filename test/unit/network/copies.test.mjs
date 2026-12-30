// Background copies: unrecorded pins, pausing while a peer file plays, and
// seeding peers' originals.
import test from 'node:test';
import assert from 'node:assert/strict';
import { StorageNetwork } from '../../../server/network/index.mjs';
import { Transfers } from '../../../server/network/transfers.mjs';

test('a pin nothing records for ten minutes is unpinned, also while transfers run; a copy without its pin is forgotten', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { initializeCatalog } = await import('../../../server/library/catalog/records.mjs');
  const db = new DatabaseSync(':memory:');
  initializeCatalog(db);
  const copy = 'b' + 'a'.repeat(24),
    old = 'b' + 'c'.repeat(24);
  db.prepare('INSERT INTO catalog_copies VALUES(?,?)').run(copy, 1);
  let pins = [copy, old];
  const removed = [];
  let collected = 0;
  const repo = {
    info: {},
    config: { id: 'cache' },
    pins: async () => pins,
    unpin: async (cid) => {
      removed.push(cid);
      pins = pins.filter((x) => x !== cid);
    },
    collectGarbage: async () => {
      collected++;
    },
  };
  const network = Object.assign(Object.create(StorageNetwork.prototype), {
    store: { db },
    library: { rows: [] },
    transfers: { jobs: new Map([['add:x', {}]]) },
  });
  await network.prune(repo);
  assert.deepEqual(removed, [], 'not at first sight');
  network.unrecorded.set(old, Date.now() - 599000);
  await network.prune(repo);
  assert.deepEqual(removed, []);
  network.unrecorded.set(old, Date.now() - 600001);
  await network.prune(repo);
  assert.deepEqual(removed, [old]);
  assert.equal(collected, 1);
  assert.equal(network.unrecorded.size, 0);
  // Kubo not answering forgets nothing; a copy whose pin is gone is forgotten.
  repo.pins = async () => {
    throw Error('IPFS command timed out');
  };
  await assert.rejects(network.prune(repo), /timed out/);
  assert.equal(db.prepare('SELECT count(*) n FROM catalog_copies').get().n, 1);
  repo.pins = async () => [];
  await network.prune(repo);
  assert.equal(db.prepare('SELECT count(*) n FROM catalog_copies').get().n, 0);
});
test('a peer file starting stops background copies; they run while its buffer is healthy', async (t) => {
  const http = await import('node:http');
  const server = http.createServer((q, s) => s.writeHead(206).end('x'));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close() && server.closeAllConnections());
  const cid = 'b' + 'a'.repeat(24),
    copying = 'b' + 'c'.repeat(24);
  const repo = { url: (c) => 'http://127.0.0.1:' + server.address().port + '/media/' + c };
  const original = { cid, name: 'Far.mp4', size: 4, node: 'far', installation: 'Far' };
  const launched = [];
  const network = Object.assign(Object.create(StorageNetwork.prototype), {
    playing: new Map(),
    played: new Map(),
    removing: new Set(),
    streams: new Set(),
    bufferPauses: 0,
    shaped: true,
    transfers: new Transfers(),
    cfg: () => ({ enabled: true }),
    ready: () => repo,
    playable: () => [],
    availableItems: () => [],
    library: {
      sharedLibrary: {
        files: () => [original, { ...original, installation: 'Near', copy: true }, original],
      },
    },
    keepPlayed: async (item) => launched.push(item),
  });
  let stopped = null;
  const copy = network.transfers
    .submit(
      'ipfs:' + copying,
      ({ signal }) =>
        new Promise((_, no) => {
          signal.throwIfAborted();
          signal.addEventListener('abort', () => no(Error('killed')));
        }),
    )
    .catch((e) => (stopped = e));
  const played = await network.play(cid);
  await copy;
  assert.match(stopped.message, /Paused while a shared file plays/);
  // A pause is a cancellation, recorded as why it stopped, not as a problem.
  const [paused] = network.transfers.history;
  assert.deepEqual(
    [paused.outcome, paused.stopped, paused.error],
    ['cancelled', 'Paused while a shared file plays', undefined],
  );
  assert.equal(played.from, 'Streaming from Far, Near');
  // Starting, then short of a minute buffered: copies wait.
  assert.equal(network.buffering(), true);
  played.buffered({ seconds: 30, full: false, eof: false });
  assert.equal(network.buffering(), true);
  // A minute buffered, or a cache as full as mpv keeps it: copies run.
  played.buffered({ seconds: 60, full: false, eof: false });
  assert.equal(network.buffering(), false);
  played.buffered({ seconds: 30, full: false, eof: false });
  assert.equal(network.buffering(), false, 'between the marks nothing changes');
  // Below 20 s the running copy stops, and copies wait again.
  const second = network.transfers
    .submit(
      'ipfs:' + copying,
      ({ signal }) =>
        new Promise((_, no) => {
          signal.throwIfAborted();
          signal.addEventListener('abort', () => no(signal.reason));
        }),
    )
    .catch((e) => e);
  played.buffered({ seconds: 10, full: false, eof: false });
  assert.match((await second).message, /Paused while a shared file plays/);
  assert.deepEqual([network.buffering(), network.bufferPauses], [true, 1]);
  played.buffered({ seconds: 5, full: true, eof: false });
  assert.equal(network.buffering(), false);
  played.release();
  assert.equal(network.streams.size, 0);
  assert.deepEqual(launched, [original]);
  // A stream prepared early waits its turn while a copy runs; starting short
  // of LOW, it stops that copy.
  const next = await network.play(cid);
  const third = network.transfers
    .submit(
      'ipfs:' + copying,
      ({ signal }) =>
        new Promise((_, no) => {
          signal.throwIfAborted();
          signal.addEventListener('abort', () => no(signal.reason));
        }),
    )
    .catch((e) => e);
  next.buffered({ seconds: 0, full: false, eof: false });
  assert.match((await third).message, /Paused while a shared file plays/);
  next.buffered({ seconds: 5, full: false, eof: false });
  assert.equal(network.bufferPauses, 2, 'one pause while it stays short');
  next.release();
});
test("background copies seed peers' original files too, never this installation's own, and wait for its library to be added", () => {
  const theirs = { cid: 'bt', name: 'Theirs.mp4', size: 10, node: 'far' },
    mine = { cid: 'bm', name: 'Mine.mp4', size: 10, node: 'far' };
  const network = Object.assign(Object.create(StorageNetwork.prototype), {
    id: 'here',
    ready: () => ({}),
    failedAdds: new Map(),
    recentlyReclaimed: new Map(),
    availability: () => new Map(),
    localRows: () => [],
    roomFor: () => ({ free: 1e9 }),
    onlinePeers: () => [{ node: 'far', free: 0 }],
    library: {
      sharedLibrary: {
        eligible: () => [{ cid: 'bm' }],
        originals: () => [mine, theirs],
        copies: () => [],
      },
    },
  });
  assert.deepEqual(network.chooseCopy(), { kind: 'keep', item: theirs });
  // A library file not added yet could be the same content as a peer's.
  const unadded = { path: '/media/New.mp4', size: 10, mtime: 0, cid: null };
  network.library.sharedLibrary.eligible = () => [{ cid: 'bm' }, unadded];
  assert.equal(network.chooseCopy(), null);
});

test('a stream opened ahead of playback stops holding copies back after 30 s', () => {
  const network = Object.assign(Object.create(StorageNetwork.prototype), { streams: new Set() });
  const next = { opened: Date.now(), reported: false, healthy: false };
  network.streams.add(next);
  assert.equal(network.buffering(), true, 'starting');
  next.opened -= 31000;
  assert.equal(network.buffering(), false, 'prepared early, not playing yet');
  next.reported = true;
  assert.equal(network.buffering(), true, 'playing with a low buffer');
});
