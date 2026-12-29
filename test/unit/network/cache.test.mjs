// The cache: reclamation, room for a copy, library files added by reference,
// playing CIDs and whole writes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { StorageNetwork } from '../../../server/network/index.mjs';
import { Transfers } from '../../../server/network/transfers.mjs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

test('reclamation unpins idle copies least recently played first and preserves active readers', async () => {
  const removed = [];
  const item = (letter) => ({
    cid: 'b' + letter.repeat(24),
    size: 100,
    verified: 1,
  });
  const third = item('a'),
    first = item('b'),
    second = item('c'),
    active = item('d');
  let free = 0;
  const repo = {
    config: { id: 'repo' },
    info: {},
    url: (cid) => 'http://127.0.0.1/ipfs/' + cid,
    unpin: async (cid) => removed.push(cid),
    collectGarbage: async () => {
      free += 100;
    },
  };
  const network = Object.create(StorageNetwork.prototype);
  Object.assign(network, {
    store: {
      db: { prepare: () => ({ run: () => {} }) },
      config: () => ({ network: { enabled: true } }),
    },
    repo,
    localRows: () => [first, second, active, third],
    played: new Map([
      [repo.url(first.cid), 1],
      [repo.url(second.cid), 2],
      [repo.url(third.cid), 3],
    ]),
    playing: new Map([[repo.url(active.cid), 1]]),
    removing: new Set(),
    recentlyReclaimed: new Map(),
    snapshot: async () => {},
  });
  await network.reclaim(repo, async () => free >= 300);
  assert.deepEqual(removed, [first.cid, second.cid, third.cid]);
  assert.ok(network.recentlyReclaimed.has(third.cid));
});

test('a copy needs room in the cache: idle copies go first, then it is refused with the reason', async () => {
  const copy = { cid: 'b' + 'a'.repeat(24), size: 40e6 };
  let rows = [copy];
  const repo = {
    config: { id: 'cache', maxBytes: 100e6 },
    info: {},
    free: 0,
    url: (cid) => 'http://127.0.0.1/ipfs/' + cid,
    capacity: async function () {
      return (this.free = 100e6 - rows.reduce((n, x) => n + x.size, 0) - 50e6);
    },
    unpin: async () => {
      rows = [];
    },
    collectGarbage: async () => {},
  };
  const leases = new Map();
  const network = Object.assign(Object.create(StorageNetwork.prototype), {
    store: {
      db: { prepare: () => ({ run: () => {} }) },
      config: () => ({ network: { enabled: true } }),
    },
    ready: () => repo,
    localRows: () => rows,
    recentlyReclaimed: new Map(),
    snapshot: async () => {},
    playing: leases,
    played: new Map(),
    removing: new Set(),
  });
  leases.set(repo.url(copy.cid), 1);
  await assert.rejects(network.room(20e6), /The cache has no room for 20.0 MB/);
  assert.equal(rows.length, 1);
  leases.clear();
  assert.equal(await network.room(20e6), repo);
  assert.equal(rows.length, 0);
});

test('a library file is added by reference once, refused when it changes, and a failed version retried after an hour', async (t) => {
  const { DatabaseSync } = await import('node:sqlite');
  const { initializeCatalog, replaceRoot } =
    await import('../../../server/library/catalog/records.mjs');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rt2-add-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'A.mp4');
  await fs.writeFile(file, 'abcd');
  const s = await fs.stat(file);
  const row = {
    root_id: 'r',
    relative: 'A.mp4',
    path: file,
    size: 4,
    mtime: Math.trunc(s.mtimeMs),
    cid: null,
  };
  const db = new DatabaseSync(':memory:');
  initializeCatalog(db);
  replaceRoot(db, 'r', [row]);
  const cid = 'b' + 'a'.repeat(24);
  let added = [],
    fail = null;
  const repo = {
    addFile: async (f) => {
      if (fail) throw Error(fail);
      added.push(f);
      return cid;
    },
  };
  const network = Object.assign(Object.create(StorageNetwork.prototype), {
    store: { db },
    ready: () => repo,
    failedAdds: new Map(),
    transfers: new Transfers(),
    library: { sharedLibrary: { eligible: () => [row] } },
  });
  // The same content held as a cache copy until now.
  db.prepare('INSERT INTO catalog_copies (cid, verified_at) VALUES (?, 0)').run(cid);
  assert.equal(network.nextAdd(), row);
  assert.equal(await network.add(row), cid);
  assert.deepEqual(added, [file]);
  assert.equal(
    db.prepare('SELECT count(*) n FROM catalog_copies').get().n,
    0,
    'content that is a library file here is not a cache copy',
  );
  assert.equal(row.cid, cid);
  assert.equal(db.prepare('SELECT cid FROM catalog_sources').get().cid, cid);
  assert.equal(network.nextAdd(), null, 'an added file is not added again');
  row.cid = null;
  row.mtime -= 1000;
  await assert.rejects(network.add(row), /Source changed/);
  row.mtime += 1000;
  fail = 'Drive offline';
  await assert.rejects(
    network.launch('adding', { kind: 'add', item: row }).then(() => {
      if (network.error) throw Error(network.error);
    }),
    /Drive offline/,
  );
  assert.equal(network.nextAdd(), null, 'a failed add waits an hour');
  const rescanned = { ...row, mtime: row.mtime + 1 };
  network.library.sharedLibrary.eligible = () => [rescanned];
  assert.equal(network.nextAdd(), rescanned, 'a changed version is tried at once');
  network.library.sharedLibrary.eligible = () => [row];
  network.failedAdds.set([...network.failedAdds.keys()][0], Date.now() - 3600001);
  assert.equal(network.nextAdd(), row);
});

test('a playing CID is marked as playing until released; a CID nobody online has is refused', async () => {
  const held = 'b' + 'a'.repeat(24),
    gone = 'b' + 'c'.repeat(24);
  const url = (cid) => 'http://127.0.0.1:17777/media/' + cid;
  const repo = { url, config: { id: 'cache' } };
  const network = Object.assign(Object.create(StorageNetwork.prototype), {
    playing: new Map(),
    played: new Map(),
    removing: new Set(),
    shaped: true,
    cfg: () => ({ enabled: true }),
    ready: () => repo,
    repo,
    localRows: () => [{ cid: held, name: 'A.mp4', size: 4 }],
    copies: () => [],
    library: { sharedLibrary: { files: () => [], copies: () => [] } },
  });
  const played = await network.play(held);
  const again = await network.play(held);
  // Each play's reads carry their own number, which the plugin keys reads by.
  assert.match(played.path, new RegExp('^' + url(held) + '\\?play=\\d+$'));
  assert.notEqual(played.path, again.path);
  again.release();
  assert.equal(played.from, 'Cache copy here');
  assert.equal(network.playing.get(url(held)), 1);
  played.release();
  assert.equal(network.playing.has(url(held)), false);
  await assert.rejects(network.play(gone), /No online copy/);
  await assert.rejects(network.play('not-a-cid'), /Invalid media CID/);
  network.shaped = false;
  await assert.rejects(network.play(held), /unavailable/);
});

test('writes of one file at once each land whole and leave no temporary file', async (t) => {
  const { atomic } = await import('../../../server/network/repository/shared.mjs');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rt2-atomic-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'rt2-catalog.json');
  const bodies = Array.from({ length: 20 }, (_, n) =>
    JSON.stringify({ n, pad: 'x'.repeat(50000) }),
  );
  await Promise.all(bodies.map((body) => atomic(file, body)));
  assert.ok(bodies.includes(await fs.readFile(file, 'utf8')));
  assert.deepEqual(await fs.readdir(dir), ['rt2-catalog.json']);
});
