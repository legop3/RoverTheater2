import test from 'node:test';
import assert from 'node:assert/strict';
import { randomPick } from '../server/theater/autoplay.mjs';
import { sourceKey, folderPlaylist, searchCatalog } from '../server/library/catalog.mjs';
import { streamFile, readStreamFile } from '../server/library/stream.mjs';
import { isMediaName, isStreamName } from '../server/storage/paths.mjs';
import { Theater } from '../server/theater/player.mjs';

const media = name => ({relative:name+'.mp4',path:'/media/'+name+'.mp4',size:100});
const fixture = rows => ({local:()=>rows,shared:()=>[],remoteOriginals:()=>[]});

test('autoplay picks uniformly from the whole catalog, repeats allowed',()=>{
  const lib=fixture(['a','b','c','d'].map(media));
  const picked=[0,0.25,0.5,0.75,0.99,0].map(r=>randomPick(lib,{random:()=>r}).relative);
  assert.deepEqual(picked,['a.mp4','b.mp4','c.mp4','d.mp4','d.mp4','a.mp4']);
  assert.equal(randomPick(fixture([])),null);
});

test('copies of one file count once and a failed source falls back to another',()=>{
  const lib=fixture([media('a'),media('b')]);
  lib.shared=()=>[{name:'a.mp4',size:100,cid:'cid-a'}];
  lib.local=()=>[{...media('a'),cid:'cid-a'},media('b')];
  const seen=new Set([0,0.5,0.99].map(r=>randomPick(lib,{random:()=>r}).relative));
  assert.deepEqual([...seen].sort(),['a.mp4','b.mp4']);
  const failed=new Map([[sourceKey({...media('a'),kind:'local'}),1]]);
  assert.equal(randomPick(lib,{failed,random:()=>0}).kind,'shared');
});

test('unreachable files are skipped and audio is excluded only when asked',()=>{
  const lib=fixture([media('a'),{relative:'song.mp3',path:'/media/song.mp3',size:5}]);
  const failed=new Map([[sourceKey({...media('a'),kind:'local'}),1]]);
  assert.equal(randomPick(lib,{failed}).relative,'song.mp3');
  assert.equal(randomPick(lib,{failed,audio:false}),null);
});

test('autoplay never picks a stream file; folders and search still include it',()=>{
  const radio={relative:'Radio/Jazz.m3u',path:'/media/Radio/Jazz.m3u',size:60};
  const lib=fixture([radio,media('Radio/a')]);
  for (const r of [0,0.5,0.99]) assert.equal(randomPick(lib,{random:()=>r}).relative,'Radio/a.mp4');
  assert.equal(randomPick(fixture([radio])),null);
  assert.deepEqual(folderPlaylist('folder radio',lib,null).map(x=>x.relative).sort(),['Radio/Jazz.m3u','Radio/a.mp4']);
  assert.equal(searchCatalog(lib,'jazz')[0].relative,'Radio/Jazz.m3u');
});

test('a stream file names exactly one http(s) link',()=>{
  const file=streamFile('Jazz\nRadio','https://example.com/live.m3u8');
  assert.equal(file.toString(),'#EXTM3U\n#EXTINF:-1,Jazz Radio\nhttps://example.com/live.m3u8\n');
  assert.equal(readStreamFile(file),'https://example.com/live.m3u8');
  assert.equal(readStreamFile(Buffer.from('http://192.168.0.5:8000/stream\r\n')),'http://192.168.0.5:8000/stream');
  for (const bad of ['', '#EXTM3U\n', 'a.mp3\n', 'https://a.example/1\nhttps://a.example/2', 'file:///etc/passwd', 'https://u:p@a.example/'])
    assert.throws(()=>readStreamFile(Buffer.from(bad)),bad);
  assert.throws(()=>readStreamFile(Buffer.alloc(5000,'#')),/too large/);
  assert.throws(()=>readStreamFile(Buffer.from([0xff,0xfe])));
  assert.ok(isMediaName('a/Jazz.M3U') && isStreamName('Jazz.m3u') && !isMediaName('notes.txt') && !isMediaName('m3u'));
});

// Immediate persisted requests must outrank ordinary queue preparation.
test('immediate playback receives foreground priority',async()=>{
 const t=Object.create(Theater.prototype);
 t.library={local:()=>[],storage:null};
 const candidate={item:{kind:'local',relative:'movie.mp4',path:'/media/movie.mp4'},row:{immediate:1}};
 const immediate=t.prepare(candidate),queued=t.prepare({...candidate,row:{immediate:0}});
 assert.equal(immediate.intent.priority,'playback');assert.equal(queued.intent.priority,'queued');
 await Promise.all([immediate.promise,queued.promise]);
});
