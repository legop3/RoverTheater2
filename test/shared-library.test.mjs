// The one peer catalog: validation, merging with the files here, and stream files shared as ordinary files.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { sourceId, validateCatalog, SharedLibrary } from '../server/peer/library.mjs';
import { CATALOG_VERSION, mergeSources, elsewhere } from '../server/library/catalog.mjs';
import { selectRequest } from '../server/chat/resolve.mjs';
import { prepareRequest } from '../server/theater/player.mjs';
import { streamFile } from '../server/library/stream.mjs';
import { defaultPlayback } from '../server/config.mjs';
import { Library } from '../server/library/scan.mjs';

// library.open finds the entry as the catalog is now and falls through its sources.
test('opening an entry tries its sources in order and falls through a failing one', async () => {
  const cid = 'b' + 'a'.repeat(40), tried = [];
  const lib = Object.assign(Object.create(Library.prototype), {
    rows: [{ relative: 'A.mp4', name: 'A.mp4', path: '/media/r/A.mp4', size: 4, cid }],
    local() { return this.rows; },
    shared: () => [{ name: 'A.mp4', size: 4, cid }],
    remoteOriginals: () => [{ id: 'o', node: 'peer', name: 'A.mp4', size: 4, cid }],
    storage: { acquireLease: () => { tried.push('local'); throw Error('Library file is being changed'); } },
    sharedLibrary: { ensure: async () => { tried.push('peer'); throw Error('peer gone'); } },
    network: { ensure: async (c) => { tried.push('cache'); return { path: 'http://127.0.0.1/ipfs/' + c, cid: c, release() {} }; } },
  });
  const item = selectRequest('A', lib, defaultPlayback());
  assert.equal(item.prefer, 'local:/media/r/A.mp4');
  const opened = await lib.open(item);
  assert.deepEqual(tried, ['local', 'peer', 'cache']);
  assert.equal(opened.url, 'http://127.0.0.1/ipfs/' + cid);
  tried.length = 0;
  await lib.open({ ...item, prefer: 'cid:' + cid });
  assert.deepEqual(tried, ['cache']);
  lib.network.ensure = async () => { tried.push('cache'); throw Error('no copy'); };
  await assert.rejects(lib.open(item), /no copy/);
  lib.rows = [];
  lib.shared = () => [];
  lib.remoteOriginals = () => [];
  await assert.rejects(lib.open(item), /Not available now/);
  // A different file with the same name is a different entry.
  lib.remoteOriginals = () => [{ id: 'o', node: 'peer', name: 'A.mp4', size: 5, cid: 'b' + 'c'.repeat(40) }];
  await assert.rejects(lib.open(item), /Not available now/);
});
// Source identities change when the source version changes; peer metadata is bounded.
test('catalog entries are opaque, versioned and bounded; a cache copy names its content', () => {
  const row = { path: '/media/private/a.mp4', size: 4, mtime: 1 };
  const id = sourceId('node', row);
  assert.match(id, /^[a-f0-9]{64}$/);
  assert.notEqual(id, sourceId('node', { ...row, mtime: 2 }));
  const version = CATALOG_VERSION, cid = 'b' + 'a'.repeat(40), hash = 'c'.repeat(64);
  const file = { id, name: 'Movies/a.mp4', size: 4, mtime: 1, cid: null, hash: null, copy: false };
  const ok = (files) => validateCatalog({ version, files });
  assert.deepEqual(ok([file]).files, [file]);
  assert.equal(ok([{ ...file, name: 'Radio.m3u', size: 60 }]).files[0].name, 'Radio.m3u');
  assert.equal(ok([{ ...file, copy: true, cid, hash }]).files[0].copy, true);
  for (const bad of [{ id: '../secret' }, { name: 'notes.txt' }, { mtime: -1 }, { cid: 'nope' }, { hash: 'x' },
    { copy: true, cid }, { copy: true, hash }, { copy: undefined }])
    assert.equal(ok([{ ...file, ...bad }]), null, JSON.stringify(bad));
  assert.equal(ok([file, file]), null);
  for (const old of [version - 1, version + 1, undefined])
    assert.equal(validateCatalog({ version: old, files: [file] }), null);
});

test('a peer catalog gives its files and copies while the peer is online; contradicting copies are ignored', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { initializeCatalog, rememberContent } = await import('../server/library/catalog.mjs');
  const db = new DatabaseSync(':memory:');
  initializeCatalog(db);
  const cid = 'b' + 'a'.repeat(40), other = 'b' + 'c'.repeat(40);
  rememberContent(db, { cid: other, name: 'Mine.mp4', size: 9, hash: 'd'.repeat(64) });
  const online = [{ peer: 'p1', node: 'n1', name: 'Bravo' }];
  const shared = new SharedLibrary({ cfg: () => ({ enabled: true }), shaped: true, onlinePeers: () => online },
    { rows: [] }, { db, config: () => ({ roots: [] }) });
  const entry = (n, x) => ({ id: String(n).repeat(64), mtime: 0, cid: null, hash: null, copy: false, ...x });
  const catalog = { version: CATALOG_VERSION, files: [entry(1, { name: 'Movies/A.mp4', size: 4 }),
    entry(2, { name: 'Old/A.mp4', size: 4, cid, hash: 'e'.repeat(64), copy: true }),
    entry(3, { name: 'Fake.mp4', size: 4, cid: other, hash: 'f'.repeat(64), copy: true })] };
  await shared.pull({ rpc: async () => catalog }, online[0]);
  assert.equal(online[0].error, null);
  assert.deepEqual(shared.originals().map((x) => [x.name, x.installation]), [['Movies/A.mp4', 'Bravo']]);
  assert.deepEqual(shared.copies().map((x) => x.name), ['Old/A.mp4']);
  await shared.pull({ rpc: async () => ({ version: CATALOG_VERSION - 1, files: [] }) }, online[0]);
  assert.match(online[0].error, /Invalid catalog/);
  assert.deepEqual(shared.originals(), []);
  await shared.pull({ rpc: async () => catalog }, online[0]);
  online.length = 0;
  assert.deepEqual([shared.originals(), shared.copies()], [[], []]);
});

test('merging: a shared NAS file is one entry, the same CID is one entry, different content stays apart', () => {
  const cid = 'b' + 'a'.repeat(40);
  const local = { kind: 'local', relative: 'Movies/A.mp4', path: '/media/Movies/A.mp4', size: 4, cid: null };
  const nas = { kind: 'original', relative: 'Movies/A.mp4', id: '1', node: 'n1', size: 4, cid: null, installation: 'Bravo' };
  assert.deepEqual(mergeSources([local, nas]).map((e) => e.sources.map((s) => s.kind)), [['local', 'original']]);
  const one = mergeSources([{ ...nas, cid }, { ...nas, id: '2', node: 'n2', cid, installation: 'Charlie' },
    { kind: 'shared', relative: 'Movies/A.mp4', size: 4, cid }]);
  assert.equal(one.length, 1);
  assert.equal(one[0].sources.length, 3);
  const apart = mergeSources([{ ...nas, cid }, { ...nas, id: '2', node: 'n2', size: 5, cid: 'b' + 'd'.repeat(40), installation: 'Charlie' }]);
  assert.deepEqual(apart.map((e) => e.sources[0].installation), ['Bravo', 'Charlie']);
});

test('the file manager lists files held elsewhere in their folders, with where they are', () => {
  const cid = 'b' + 'a'.repeat(40);
  const lib = {
    local: () => [{ relative: 'Movies/Here.mp4', name: 'Movies/Here.mp4', path: '/media/Movies/Here.mp4', size: 3 }],
    shared: () => [{ name: 'Movies/Cached.mp4', size: 5, cid }],
    remoteOriginals: () => [
      { id: '1', node: 'n1', name: 'Movies/Away.mp4', size: 4, installation: 'Bravo · mrr.example' },
      { id: '2', node: 'n1', name: 'Movies/Old/Deep.mp4', size: 6, installation: 'Bravo · mrr.example' },
      { id: '3', node: 'n1', name: 'Movies/Here.mp4', size: 3, installation: 'Bravo · mrr.example' }],
  };
  const top = elsewhere(lib, '');
  assert.deepEqual(top, { folders: ['Movies'], items: [] });
  const movies = elsewhere(lib, 'movies');
  assert.deepEqual(movies.folders, ['Old']);
  assert.deepEqual(movies.items.map((x) => [x.name, x.where]).sort(),
    [['Away.mp4', 'Bravo · mrr.example'], ['Cached.mp4', 'Network cache']]);
  assert.equal(movies.items.find((x) => x.name === 'Away.mp4').item.prefer, 'peer:n1/1');
  const shared = new SharedLibrary({}, {}, {});
  assert.equal(shared.label({ name: 'Den', household: null }), 'Den');
  assert.equal(shared.label({ name: 'Den', household: 'Far house' }), 'Den · Far house');
});

// An advertised original can be played before it has a CID; a shared stream file plays its link.
test('request selection uses online original even without imported CID; a stream file plays its link', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rt2-stream-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const radio = path.join(dir, 'Radio.m3u');
  await fs.writeFile(radio, streamFile('Radio', 'https://example.com/live'));
  const lib = Object.assign(Object.create(Library.prototype), {
    rows: [],
    shared: () => [],
    remoteOriginals: () => [{ id: 'a'.repeat(64), node: 'owner', name: 'Movie.mp4', size: 5 },
      { id: 'b'.repeat(64), node: 'owner', name: 'Radio.m3u', size: 60 }],
    sharedLibrary: { ensure: async (item) => item.relative === 'Radio.m3u' ? { path: radio } : { path: 'http://127.0.0.1:18081/ipfs/test', cid: 'test' } },
  });
  const cfg = defaultPlayback(),
    item = selectRequest('Movie', lib, cfg);
  assert.deepEqual([item.kind, item.prefer], ['entry', 'peer:owner/' + 'a'.repeat(64)]);
  assert.equal((await prepareRequest(item, lib)).path, 'http://127.0.0.1:18081/ipfs/test');
  const stream = await prepareRequest(selectRequest('radio', lib, cfg), lib);
  assert.deepEqual([stream.kind, stream.path, stream.resolvedTitle], ['stream', 'https://example.com/live', 'Radio']);
  await fs.writeFile(radio, 'not a stream');
  await assert.rejects(prepareRequest(selectRequest('radio', lib, cfg), lib), /stream link/);
});

test('interrupted CID reads resume on another provider and never append to an unverified original', async t => {
  const item={id:'file',node:'origin',cid:'b'+'a'.repeat(32),size:6};
  const calls=[];
  const library={
    resolvedSources:()=>['first','second'].map(peer=>({...item,peer})),
    network:{activeRepos:()=>[{control:1,info:{connections:[{Peer:'first'},{Peer:'second'}]}}]}
  };
  t.mock.method(globalThis,'fetch',async url=>{
    const query=new URL(url).searchParams;
    const offset=Number(query.get('offset'));
    calls.push([query.get('peer'),offset]);
    return {ok:true,headers:new Headers({'content-length':String(6-offset)}),
      body:(async function*(){
        if(offset===0){yield Buffer.from('abc');throw Error('disconnect');}
        yield Buffer.from('def');
      })()};
  });
  const read=async byCid=>{
    const stream=await SharedLibrary.prototype.openSource.call(library,item,{byCid});
    return (await stream.toArray()).map(chunk=>chunk.toString()).join('');
  };
  assert.equal(await read(true),'abcdef');
  assert.deepEqual(calls,[['first',0],['second',3]]);
  assert.equal(library.lastInterruption.offset,3);
  calls.length=0;
  await assert.rejects(read(false),/disconnect/);
  assert.deepEqual(calls,[['first',0]]);
});

test('with the network on every local file is shared, with it off none is', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { browse, initializeCatalog } = await import('../server/library/catalog.mjs');
  const { defaultConfig } = await import('../server/config.mjs');
  const db = new DatabaseSync(':memory:');
  initializeCatalog(db);
  const config = defaultConfig();
  config.network.enabled = true;
  const rows = [
    { root_id: 'media', relative: 'Ocean.mp4', name: 'Ocean.mp4', path: '/media/Ocean.mp4', size: 4, mtime: 1 },
    { root_id: 'media', relative: 'Private/Home.mp4', name: 'Private/Home.mp4', path: '/media/Private/Home.mp4', size: 5, mtime: 1 },
  ];
  const net = {
    store: { config: () => config, db },
    network: { id: 'node', shaped: true, availability: () => new Map(), playable: () => [], activeRepos: () => [{}], availableItems: () => [] },
    library: { local: () => rows },
    originals: () => [],
  };
  const view = browse(net, '', 0, 'here');
  assert.deepEqual(view.items.map((x) => [x.name, x.shared, x.state]),
    [['Ocean.mp4', true, 'Sharing from source'], ['Private/Home.mp4', true, 'Sharing from source']]);
  assert.ok(view.items.every((x) => x.id.startsWith('local:')));
  config.network.enabled = false;
  assert.deepEqual(browse(net, '', 0, 'here').items.map((x) => [x.shared, x.state]),
    [[false, 'Local only'], [false, 'Local only']]);
});
