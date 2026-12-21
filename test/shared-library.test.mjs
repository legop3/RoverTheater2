// Checks the original-source catalog separately from IPFS replicas, and stream files shared as ordinary originals.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { sourceId, validateLibrary, SharedLibrary } from '../server/peer/library.mjs';
import { CATALOG_VERSION } from '../server/library/catalog.mjs';
import { selectRequest } from '../server/chat/resolve.mjs';
import { prepareRequest } from '../server/theater/player.mjs';
import { streamFile } from '../server/library/stream.mjs';
import { defaultPlayback } from '../server/config.mjs';
// Source identities change when the source version changes; peer metadata is bounded.
test('original source IDs are opaque, versioned and bounded', () => {
  const row = { path: '/media/private/a.mp4', size: 4, mtime: 1 };
  const id = sourceId('node', row);
  assert.match(id, /^[a-f0-9]{64}$/);
  assert.notEqual(id, sourceId('node', { ...row, mtime: 2 }));
  const version = CATALOG_VERSION;
  assert.equal(validateLibrary({ version, sources: [{ id, name: 'a.mp4', size: 4, replica:false }] }).sources[0].id, id);
  assert.equal(validateLibrary({ version, sources: [{ id, name: 'Radio.m3u', size: 60, replica:false }] }).sources[0].name, 'Radio.m3u');
  assert.equal(validateLibrary({ version, sources: [{ id: '../secret', name: 'a.mp4', size: 4 }] }), null);
  assert.equal(validateLibrary({ version, sources: [{ id, name: 'notes.txt', size: 4, replica:false }] }), null);
  for (const old of [version - 1, version + 1, undefined])
    assert.equal(validateLibrary({ version: old, sources: [{ id, name: 'a.mp4', size: 4, replica:false }] }), null);
});
// An advertised original can be played before it has a CID; a shared stream file plays its link.
test('request selection uses online original even without imported CID; a stream file plays its link', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rt2-stream-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const radio = path.join(dir, 'Radio.m3u');
  await fs.writeFile(radio, streamFile('Radio', 'https://example.com/live'));
  const lib = {
    local: () => [],
    shared: () => [],
    remoteOriginals: () => [{ id: 'a'.repeat(64), node: 'owner', name: 'Movie.mp4', size: 5 },
      { id: 'b'.repeat(64), node: 'owner', name: 'Radio.m3u', size: 60 }],
    sharedLibrary: { ensure: async (item) => item.relative === 'Radio.m3u' ? { path: radio } : { path: 'http://127.0.0.1:18081/ipfs/test', cid: 'test' } },
  };
  const cfg = defaultPlayback(),
    item = selectRequest('Movie', lib, cfg);
  assert.equal(item.kind, 'original');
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
    network: { id: 'node', shaped: true, availability: () => new Map(), playable: () => [], activeRepos: () => [{}] },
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
