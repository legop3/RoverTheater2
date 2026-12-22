import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { folderPlaylist } from '../server/library/catalog.mjs';
import { selectRequest } from '../server/chat/resolve.mjs';
import { Store } from '../server/store.mjs';
import { Theater } from '../server/theater/player.mjs';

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
const discovery = { node: 'me', entries: () => [{ room: 'https://rover.catboy.city', node: 'peer' }] };

test('folder resolution scopes instances, includes descendants and deduplicates overlapping content', () => {
  const select = (q) => folderPlaylist(q, library, discovery, () => 0).map((x) => x.cid);
  assert.deepEqual(select('folder catboy/replays'), ['x']);
  assert.deepEqual(select('folders movies and family and catboy/replays'), ['b', 'x', 'a']);
  assert.throws(() => select('folders movies and missing'), /No playable/);
  assert.throws(() => select('folder ../Movies'), /folder name/);
  assert.throws(() => folderPlaylist('folder catboy/replays', library, {
    entries: () => [...discovery.entries(), { room: 'https://catboy.example', node: 'other' }],
  }), /Which instance/);
  assert.throws(() => folderPlaylist('folder movies', {
    ...library, local: () => [{ relative: 'Archive/Movies/A.mp4', path: '/a' }],
  }), /Which folder/);
});

test('several matching titles play the best one, and a typed path picks its file', () => {
  const config = { streams: [] };
  assert.ok(selectRequest('ocean', library, config));
  assert.equal(selectRequest('Replays/Ocean', library, config).cid, 'x');
  assert.equal(first(selectRequest('Movies/Ocean', library, config)), 'local');
});

test('folder chat, transactional replacement, skip and restart preserve queue order', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rt-folders-'));
  let store = new Store(dir);
  const config = store.config().theaters[0];
  const theater = new Theater(config, library, store, { headless: false });
  try {
    theater.run('q', 'Wall-E', () => {});
    theater.run('play', 'folders replays and movies', () => {});
    const before = store.queue(config.id);
    assert.equal(before.length, 5);
    assert.throws(() => store.enqueuePlaylist(config.id, Array(200).fill({}), true), /Queue is full/);
    assert.deepEqual(store.queue(config.id), before);
    theater.run('skip', '', () => {});
    store.close();
    store = new Store(dir);
    assert.deepEqual(store.queue(config.id), before.slice(1));
  } finally {
    theater.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('identical relative paths play one of them without asking', () => {
  const rows = ['private-a','private-b'].map(dir => ({relative:'Movie.mp4',path:'/'+dir+'/Movie.mp4',size:2,mtime:10}));
  assert.ok(rows.some((r) => 'local:' + r.path === selectRequest('Movie', {local:()=>rows,shared:()=>[]}, {streams:[]}).prefer));
});

test('a cache advertisement before origin import does not add a second request choice', () => {
  const source = {name:'Films/Contribution.mp4',size:2530259,node:'home-d',id:'published'};
  const replica = {name:source.name,size:source.size,cid:'verified'};
  const originals = [source];
  const lib = {local:()=>[],shared:()=>[replica],remoteOriginals:()=>originals};
  const pick = () => selectRequest('Contribution',lib,{streams:[]});
  assert.equal(first(pick()),'peer');
  assert.equal(pick().cid,'verified');
  assert.deepEqual(folderPlaylist('folder Films',lib).map(first),['peer']);
  originals.push({...source,id:'another'});
  assert.equal(first(pick()),'peer');
  originals.pop();
  source.cid=replica.cid;
  assert.equal(pick().cid,replica.cid);
  originals.pop();
  assert.equal(first(pick()),'cid');
});
