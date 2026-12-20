// Checks the original-source catalog separately from IPFS replicas and ensures remote stream aliases require operator trust.

import test from 'node:test';
import assert from 'node:assert/strict';
import { sourceId, validateLibrary, SharedLibrary } from '../server/peer/library.mjs';
import { publicStream } from '../server/library/catalog.mjs';
import { selectRequest } from '../server/chat/resolve.mjs';
import { prepareRequest } from '../server/theater/player.mjs';
import { defaultPlayback } from '../server/config.mjs';
// Source identities change when the source version changes; peer metadata is bounded.
test('original source IDs are opaque, versioned and bounded', () => {
  const row = { path: '/media/private/a.mp4', size: 4, mtime: 1 };
  const id = sourceId('node', row);
  assert.match(id, /^[a-f0-9]{64}$/);
  assert.notEqual(id, sourceId('node', { ...row, mtime: 2 }));
  assert.equal(
    validateLibrary({ version: 5, sources: [{ id, name: 'a.mp4', size: 4, replica:false }], streams: [] })
      .sources[0].id,
    id,
  );
  assert.equal(
    validateLibrary({
      version: 5,
      sources: [{ id: '../secret', name: 'a.mp4', size: 4 }],
      streams: [],
    }),
    null,
  );
  for(const version of [4,6,undefined])
    assert.equal(validateLibrary({version,sources:[{id,name:'a.mp4',size:4,replica:false}],streams:[]}),null);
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

test('the operator browser lists local files with their sharing state', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { browse, initializeCatalog } = await import('../server/library/catalog.mjs');
  const { defaultConfig } = await import('../server/config.mjs');
  const db = new DatabaseSync(':memory:');
  initializeCatalog(db);
  const config = defaultConfig();
  config.network.enabled = true;
  config.folders = [{ path: 'Private', shared: false }];
  const rows = [
    { root_id: 'media', relative: 'Ocean.mp4', name: 'Ocean.mp4', path: '/media/Ocean.mp4', size: 4, mtime: 1 },
    { root_id: 'media', relative: 'Private/Home.mp4', name: 'Private/Home.mp4', path: '/media/Private/Home.mp4', size: 5, mtime: 1 },
  ];
  const net = {
    store: { config: () => config, db },
    network: { id: 'node', shaped: true, availability: () => new Map(), playable: () => [], activeRepos: () => [{}] },
    library: { local: () => rows },
    originals: () => [],
    streams: () => [],
  };
  const view = browse(net, '', 0, 'here');
  assert.deepEqual(view.items.map((x) => [x.name, x.shared, x.state]),
    [['Ocean.mp4', true, 'Sharing from source'], ['Private/Home.mp4', false, 'Local only']]);
  assert.ok(view.items.every((x) => x.id.startsWith('local:')));
});
