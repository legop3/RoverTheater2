import test from 'node:test';
import { newTheater } from '../../../server/app/config.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { folderPlaylist } from '../../../server/library/catalog/folders.mjs';
import { selectRequest } from '../../../server/chat/resolve.mjs';
import { Store } from '../../../server/app/store.mjs';
import { Theater } from '../../../server/theater/player/theater.mjs';

const library = {
  local: () => [
    { path: '/a', relative: 'Movies/Ocean.mp4', cid: 'a' },
    { path: '/b', relative: 'Movies/Family/Wall-E.mp4', cid: 'b' },
  ],
  remoteOriginals: () => [
    { node: 'peer', id: 'x', name: 'Replays/Ocean.mp4', cid: 'x' },
    { node: 'other', id: 'y', name: 'Replays/Other.mp4', cid: 'y' },
  ],
  shared: () => [{ name: 'Movies/Ocean.mp4', cid: 'a' }],
};
// The source a request plays first: local, peer or cid (a cache copy).
const first = (item) => item.prefer.split(':')[0];
const discovery = {
  node: 'me',
  entries: () => [{ room: 'https://rover.catboy.city', node: 'peer' }],
};

test('folder resolution scopes instances, includes descendants and deduplicates overlapping content', () => {
  const select = (q) => folderPlaylist(q, library, discovery, () => 0).map((x) => x.cid);
  assert.deepEqual(select('folder catboy/replays'), ['x']);
  assert.deepEqual(select('folders movies and family and catboy/replays'), ['b', 'x', 'a']);
  assert.throws(() => select('folders movies and missing'), /No playable/);
  assert.throws(() => select('folder ../Movies'), /folder name/);
  assert.throws(
    () =>
      folderPlaylist('folder catboy/replays', library, {
        entries: () => [...discovery.entries(), { room: 'https://catboy.example', node: 'other' }],
      }),
    /Which instance/,
  );
  assert.throws(
    () =>
      folderPlaylist('folder movies', {
        ...library,
        local: () => [{ relative: 'Archive/Movies/A.mp4', path: '/a' }],
      }),
    /Which folder/,
  );
});

test('several matching titles play the best one, and a typed path picks its file', () => {
  const config = { streams: [] };
  assert.ok(selectRequest('ocean', library, config));
  assert.equal(selectRequest('Replays/Ocean', library, config).cid, 'x');
  assert.equal(first(selectRequest('Movies/Ocean', library, config)), 'local');
});

test('folder chat, a refused playlist and skip keep queue order', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rt-folders-'));
  const store = new Store(dir);
  const config = newTheater();
  const theater = new Theater(config, library, store, { headless: false });
  try {
    theater.run('q', 'Wall-E', () => {});
    theater.run('play', 'folders replays and movies', () => {});
    const before = theater.queue;
    assert.equal(before.length, 5);
    assert.throws(() => theater.enqueue(Array(200).fill({}), true), /Queue is full/);
    assert.equal(theater.queue, before);
    theater.run('skip', '', () => {});
    assert.deepEqual(theater.queue, before.slice(1));
  } finally {
    theater.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('shuffle in a room mode without autoplay says so and keeps the queue', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rt-shuffle-'));
  const store = new Store(dir);
  const config = { ...newTheater(), requestModes: ['open', 'turns', 'restricted'] };
  const theater = new Theater(config, library, store, { headless: false });
  const room = { ready: true, session: { mode: 'restricted' } };
  Object.defineProperties(theater, { home: { value: 'https://room' }, room: { value: room } });
  try {
    theater.run('q', 'Wall-E', () => {});
    let said;
    theater.run('shuffle', '', (text) => (said = text));
    assert.equal(said, 'Autoplay is off in restricted mode.');
    assert.equal(theater.queue.length, 1);
    room.session.mode = 'open';
    theater.run('shuffle', '', (text) => (said = text));
    assert.equal(said, 'Independent autoplay.');
  } finally {
    theater.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('identical relative paths play one of them without asking', () => {
  const rows = ['private-a', 'private-b'].map((dir) => ({
    relative: 'Movie.mp4',
    path: '/' + dir + '/Movie.mp4',
    size: 2,
    mtime: 10,
  }));
  assert.ok(
    rows.some(
      (r) =>
        'local:' + r.path ===
        selectRequest('Movie', { local: () => rows, shared: () => [] }, { streams: [] }).prefer,
    ),
  );
});

test('a cache advertisement before origin import does not add a second request choice', () => {
  const source = { name: 'Films/Contribution.mp4', size: 2530259, node: 'home-d', id: 'published' };
  const replica = { name: source.name, size: source.size, cid: 'verified' };
  const originals = [source];
  const lib = { local: () => [], shared: () => [replica], remoteOriginals: () => originals };
  const pick = () => selectRequest('Contribution', lib, { streams: [] });
  assert.equal(first(pick()), 'peer');
  assert.equal(pick().cid, 'verified');
  assert.deepEqual(folderPlaylist('folder Films', lib).map(first), ['peer']);
  originals.push({ ...source, id: 'another' });
  assert.equal(first(pick()), 'peer');
  originals.pop();
  source.cid = replica.cid;
  assert.equal(pick().cid, replica.cid);
  originals.pop();
  assert.equal(first(pick()), 'cid');
});
