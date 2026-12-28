// Files shared over the network: listed where they are, played by CID or
// link, shared only with the network on, and cache copies under two names.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SharedLibrary } from '../../../server/network/shared-library.mjs';
import { elsewhere } from '../../../server/library/catalog/entries.mjs';
import { selectRequest } from '../../../server/chat/resolve.mjs';
import { prepareRequest } from '../../../server/theater/player/prepare.mjs';
import { streamFile } from '../../../server/library/stream.mjs';
import { defaultPlayback } from '../../../server/app/config.mjs';
import { Library } from '../../../server/library/library.mjs';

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
