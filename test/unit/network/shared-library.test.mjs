// The one peer catalog: validation, merging with the files here, and stream files shared as ordinary files.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { sourceId, SharedLibrary } from '../../../server/network/shared-library.mjs';
import { CATALOG_VERSION } from '../../../server/library/catalog/records.mjs';
import { mergeSources, elsewhere } from '../../../server/library/catalog/entries.mjs';
import { selectRequest } from '../../../server/chat/resolve.mjs';
import { prepareRequest } from '../../../server/theater/player/prepare.mjs';
import { streamFile } from '../../../server/library/stream.mjs';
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
        return { path: 'http://127.0.0.1:17777/media/' + c, cid: c, release() {} };
      },
    },
  });
  const item = selectRequest('A', lib, defaultPlayback());
  assert.equal(item.prefer, 'local:/media/r/A.mp4');
  const opened = await lib.open(item);
  assert.deepEqual(tried, ['kubo']);
  assert.equal(opened.url, 'http://127.0.0.1:17777/media/' + cid);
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
  const { initializeCatalog, rememberContent } = await import('../../../server/library/catalog/records.mjs');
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

test('the file manager lists files held elsewhere in their folders, with where they are', () => {
  const cid = 'b' + 'a'.repeat(40);
  const lib = {
    local: () => [
      {
        relative: 'Movies/Here.mp4',
        name: 'Movies/Here.mp4',
        path: '/media/Movies/Here.mp4',
        size: 3,
      },
    ],
    shared: () => [{ name: 'Movies/Cached.mp4', size: 5, cid }],
    remoteOriginals: () => [
      {
        id: '1',
        node: 'n1',
        name: 'Movies/Away.mp4',
        size: 4,
        installation: 'Bravo · mrr.example',
      },
      {
        id: '2',
        node: 'n1',
        name: 'Movies/Old/Deep.mp4',
        size: 6,
        installation: 'Bravo · mrr.example',
      },
      {
        id: '3',
        node: 'n1',
        name: 'Movies/Here.mp4',
        size: 3,
        installation: 'Bravo · mrr.example',
      },
    ],
  };
  const top = elsewhere(lib, '');
  assert.deepEqual(top, { folders: ['Movies'], items: [] });
  const movies = elsewhere(lib, 'movies');
  assert.deepEqual(movies.folders, ['Old']);
  assert.deepEqual(movies.items.map((x) => [x.name, x.where]).sort(), [
    ['Away.mp4', 'Bravo · mrr.example'],
    ['Cached.mp4', 'Network cache'],
  ]);
  assert.equal(movies.items.find((x) => x.name === 'Away.mp4').item.prefer, 'peer:n1/1');
  const shared = new SharedLibrary({}, {}, {});
  assert.equal(shared.label({ name: 'Den', household: null }), 'Den');
  assert.equal(shared.label({ name: 'Den', household: 'Far house' }), 'Den · Far house');
});

// A peer's added file plays from Kubo; a shared stream file plays its link.
test('request selection uses an online original by its CID; a stream file plays its link', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rt2-stream-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const radio = path.join(dir, 'Radio.m3u');
  await fs.writeFile(radio, streamFile('Radio', 'https://example.com/live'));
  const movie = 'b' + 'a'.repeat(40),
    station = 'b' + 'c'.repeat(40);
  const lib = Object.assign(Object.create(Library.prototype), {
    rows: [],
    shared: () => [],
    remoteOriginals: () => [
      { id: 'a'.repeat(64), node: 'owner', name: 'Movie.mp4', size: 5, cid: movie },
      { id: 'b'.repeat(64), node: 'owner', name: 'Radio.m3u', size: 60, cid: station },
    ],
    network: {
      play: async (cid) => ({
        path: cid === station ? radio : 'http://127.0.0.1:17777/media/' + cid,
        cid,
        release() {},
      }),
    },
  });
  const cfg = defaultPlayback(),
    item = selectRequest('Movie', lib, cfg);
  assert.deepEqual([item.kind, item.prefer], ['entry', 'peer:owner/' + 'a'.repeat(64)]);
  assert.equal((await prepareRequest(item, lib)).path, 'http://127.0.0.1:17777/media/' + movie);
  const stream = await prepareRequest(selectRequest('radio', lib, cfg), lib);
  assert.deepEqual(
    [stream.kind, stream.path, stream.resolvedTitle],
    ['stream', 'https://example.com/live', 'Radio'],
  );
  await fs.writeFile(radio, 'not a stream');
  await assert.rejects(prepareRequest(selectRequest('radio', lib, cfg), lib), /stream link/);
});

test('with the network on every local file is shared, with it off none is', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { browse } = await import('../../../server/library/catalog/browse.mjs');
  const { initializeCatalog } = await import('../../../server/library/catalog/records.mjs');
  const { defaultConfig } = await import('../../../server/app/config.mjs');
  const db = new DatabaseSync(':memory:');
  initializeCatalog(db);
  const config = defaultConfig();
  config.network.enabled = true;
  const rows = [
    {
      root_id: 'media',
      relative: 'Ocean.mp4',
      name: 'Ocean.mp4',
      path: '/media/Ocean.mp4',
      size: 4,
      mtime: 1,
    },
    {
      root_id: 'media',
      relative: 'Private/Home.mp4',
      name: 'Private/Home.mp4',
      path: '/media/Private/Home.mp4',
      size: 5,
      mtime: 1,
    },
  ];
  const net = {
    store: { config: () => config, db },
    network: {
      id: 'node',
      shaped: true,
      availability: () => new Map(),
      playable: () => [],
      ready: () => ({}),
      availableItems: () => [],
    },
    library: { local: () => rows },
    originals: () => [],
  };
  const view = browse(net, '', 0, 'here');
  assert.deepEqual(
    view.items.map((x) => [x.name, x.shared, x.state]),
    [
      ['Ocean.mp4', true, 'Sharing from source'],
      ['Private/Home.mp4', true, 'Sharing from source'],
    ],
  );
  assert.ok(view.items.every((x) => x.id.startsWith('local:')));
  config.network.enabled = false;
  assert.deepEqual(
    browse(net, '', 0, 'here').items.map((x) => [x.shared, x.state]),
    [
      [false, 'Local only'],
      [false, 'Local only'],
    ],
  );
});

test('a cache copy known by two names is two catalog entries with their own IDs', () => {
  const cid = 'b' + 'a'.repeat(40);
  const network = {
    id: 'node',
    copies: () => [
      { cid, size: 4, name: 'Clips/q.mp4' },
      { cid, size: 4, name: 'Clips/q-copy.mp4' },
    ],
    ready: () => ({ config: { id: 'cache' }, url: (c) => 'http://127.0.0.1:17777/media/' + c }),
  };
  const shared = new SharedLibrary(network, { rows: [] }, { config: () => ({ roots: [] }) });
  const files = shared.sources();
  assert.equal(files.length, 2);
  assert.notEqual(files[0].id, files[1].id);
});
