// The one peer catalog: opening an entry through its sources, catalog IDs,
// peer catalogs and merging them with the files here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { sourceId, SharedLibrary } from '../../../server/network/shared-library.mjs';
import { CATALOG_VERSION } from '../../../server/library/catalog/records.mjs';
import { mergeSources } from '../../../server/library/catalog/entries.mjs';
import { selectRequest } from '../../../server/chat/resolve.mjs';
import { defaultPlayback } from '../../../server/app/config.mjs';
import { Library } from '../../../server/library/library.mjs';

// library.open finds the entry as the catalog is now and falls through its sources.
test('opening an entry tries its sources in order and falls through a failing one', async () => {
  const cid = 'b' + 'a'.repeat(40),
    tried = [];
  const lib = Object.assign(Object.create(Library.prototype), {
    // Listed by the last scan, but no longer in the index when opened: the local source fails.
    listed: [{ relative: 'A.mp4', name: 'A.mp4', path: '/media/r/A.mp4', size: 4, cid }],
    rows: [],
    local() {
      return this.listed;
    },
    shared: () => [{ name: 'A.mp4', size: 4, cid }],
    remoteOriginals: () => [{ id: 'o', node: 'peer', name: 'A.mp4', size: 4, cid }],
    network: {
      play: async (c) => {
        tried.push('kubo');
        return { path: 'http://127.0.0.1:17777/media/' + c, cid: c, release() {}, buffered };
      },
    },
  });
  const item = selectRequest('A', lib, defaultPlayback());
  // The player's buffer reports reach the network's play.
  function buffered() {}
  assert.equal(item.prefer, 'local:/media/r/A.mp4');
  const opened = await lib.open(item);
  assert.deepEqual(tried, ['kubo']);
  assert.equal(opened.url, 'http://127.0.0.1:17777/media/' + cid);
  assert.equal(opened.buffered, buffered);
  tried.length = 0;
  lib.network.play = async () => {
    tried.push('kubo');
    throw Error('no copy');
  };
  await assert.rejects(lib.open(item), /no copy/);
  assert.deepEqual(tried, ['kubo', 'kubo']);
  lib.listed = [];
  lib.shared = () => [];
  lib.remoteOriginals = () => [];
  await assert.rejects(lib.open(item), /Not available now/);
  // A different file with the same name is a different entry.
  lib.remoteOriginals = () => [
    { id: 'o', node: 'peer', name: 'A.mp4', size: 5, cid: 'b' + 'c'.repeat(40) },
  ];
  await assert.rejects(lib.open(item), /Not available now/);
});
test('a catalog ID changes with the file version', () => {
  const row = { path: '/media/private/a.mp4', size: 4, mtime: 1 };
  const id = sourceId('node', row);
  assert.match(id, /^[a-f0-9]{64}$/);
  assert.notEqual(id, sourceId('node', { ...row, mtime: 2 }));
});

test('a peer catalog gives its added files and copies while the peer is online; contradicting copies are ignored', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { initializeCatalog, rememberContent } =
    await import('../../../server/library/catalog/records.mjs');
  const db = new DatabaseSync(':memory:');
  initializeCatalog(db);
  const cid = 'b' + 'a'.repeat(40),
    other = 'b' + 'c'.repeat(40);
  rememberContent(db, { cid: other, name: 'Mine.mp4', size: 9 });
  const online = [{ peer: 'p1', node: 'n1', name: 'Bravo' }];
  const shared = new SharedLibrary(
    { cfg: () => ({ enabled: true }), shaped: true, onlinePeers: () => online },
    { rows: [] },
    { db, config: () => ({ roots: [] }) },
  );
  const entry = (n, x) => ({ id: String(n).repeat(64), mtime: 0, cid: null, copy: false, ...x });
  const catalog = {
    version: CATALOG_VERSION,
    files: [
      entry(1, { name: 'Movies/A.mp4', size: 4, cid }),
      entry(4, { name: 'Movies/NotYetAdded.mp4', size: 4 }),
      entry(2, { name: 'Old/A.mp4', size: 4, cid, copy: true }),
      entry(3, { name: 'Fake.mp4', size: 4, cid: other, copy: true }),
    ],
  };
  online[0].catalog = 'c1';
  await shared.pull({ rpc: async () => catalog }, online[0]);
  assert.equal(online[0].error, null);
  assert.deepEqual(
    shared.originals().map((x) => [x.name, x.installation]),
    [['Movies/A.mp4', 'Bravo']],
  );
  assert.deepEqual(
    shared.copies().map((x) => x.name),
    ['Old/A.mp4'],
  );
  online[0].catalog = 'c2';
  await shared.pull({ rpc: async () => ({ version: CATALOG_VERSION - 1, files: [] }) }, online[0]);
  assert.match(online[0].error, /another version/);
  assert.deepEqual(shared.originals(), []);
  online[0].catalog = 'c3';
  await shared.pull({ rpc: async () => catalog }, online[0]);
  assert.equal(shared.originals().length, 1);
  online.length = 0;
  assert.deepEqual([shared.originals(), shared.copies()], [[], []]);
});

test('merging: a shared NAS file is one entry, the same CID is one entry, different content stays apart', () => {
  const cid = 'b' + 'a'.repeat(40);
  const local = {
    kind: 'local',
    relative: 'Movies/A.mp4',
    path: '/media/Movies/A.mp4',
    size: 4,
    cid: null,
  };
  const nas = {
    kind: 'original',
    relative: 'Movies/A.mp4',
    id: '1',
    node: 'n1',
    size: 4,
    cid: null,
    installation: 'Bravo',
  };
  assert.deepEqual(
    mergeSources([local, nas]).map((e) => e.sources.map((s) => s.kind)),
    [['local', 'original']],
  );
  const one = mergeSources([
    { ...nas, cid },
    { ...nas, id: '2', node: 'n2', cid, installation: 'Charlie' },
    { kind: 'shared', relative: 'Movies/A.mp4', size: 4, cid },
  ]);
  assert.equal(one.length, 1);
  assert.equal(one[0].sources.length, 3);
  const apart = mergeSources([
    { ...nas, cid },
    { ...nas, id: '2', node: 'n2', size: 5, cid: 'b' + 'd'.repeat(40), installation: 'Charlie' },
  ]);
  assert.deepEqual(
    apart.map((e) => e.sources[0].installation),
    ['Bravo', 'Charlie'],
  );
});
