import test from 'node:test';
import assert from 'node:assert/strict';
import { randomPick } from '../server/theater/autoplay.mjs';
import { sourceKey } from '../server/library/catalog.mjs';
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

// Immediate persisted requests must outrank ordinary queue preparation.
test('immediate playback receives foreground priority',async()=>{
 const t=Object.create(Theater.prototype);
 t.library={local:()=>[],storage:null};
 const candidate={item:{kind:'local',relative:'movie.mp4',path:'/media/movie.mp4'},row:{immediate:1}};
 const immediate=t.prepare(candidate),queued=t.prepare({...candidate,row:{immediate:0}});
 assert.equal(immediate.intent.priority,'playback');assert.equal(queued.intent.priority,'queued');
 await Promise.all([immediate.promise,queued.promise]);
});
