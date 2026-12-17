import test from 'node:test';
import assert from 'node:assert/strict';
import { catalog, chooseAutoplay, emptyHistory, recordAutoplay, sourceKey } from '../server/autoplay.mjs';
import { Store } from '../server/store.mjs';
import { Theater } from '../server/player.mjs';
import { newTheater } from '../server/config.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const media = name => ({relative:name+'.mp4',path:'/media/'+name+'.mp4',size:100});
const fixture = rows => ({local:()=>rows,shared:()=>[],remoteOriginals:()=>[]});
const groups = lib => catalog(lib,false,()=>false);
const pick = (g,h,failed=new Map(),reserved=new Set(),random=()=>0) => chooseAutoplay(g,h,failed,reserved,random);

test('each theater traverses the whole catalog before repeating, including new items',()=>{
  const rows=['a','b','c','d'].map(media), lib=fixture(rows);
  let h=emptyHistory(), played=[];
  for(let i=0;i<4;i++){
    const choice=pick(groups(lib),h);
    played.push(choice.item.relative);h=recordAutoplay(h,choice.autoplay);
  }
  assert.equal(new Set(played).size,4);
  rows.push(media('e'));
  let choice=pick(groups(lib),h);
  assert.equal(choice.item.relative,'e.mp4');assert.equal(choice.autoplay.reset,false);
  h=recordAutoplay(h,choice.autoplay);
  choice=pick(groups(lib),h);
  assert.equal(choice.autoplay.reset,true);assert.notEqual(choice.item.relative,'e.mp4');
});
test('copies count once and failure falls back to another source',()=>{
  const lib=fixture([media('a'),media('b')]);
  lib.shared=()=>[{name:'folder/a.mp4',size:100,cid:'cid-a'},{name:'alternate.mp4',size:100,cid:'cid-a'}];
  const g=groups(lib);assert.equal(g.length,2);
  const failed=new Map([[sourceKey({...media('a'),kind:'local'}),1]]);
  const choice=pick(g,emptyHistory(),failed);
  assert.equal(choice.item.kind,'shared');
});
test('reserved titles are avoided without permanent partitions; cooldown does not reset history',()=>{
  const g=groups(fixture([media('a'),media('b')]));
  let h=emptyHistory();
  const b=pick(g,h,new Map(),new Set(['a.mp4']));
  assert.equal(b.item.relative,'b.mp4');
  h=recordAutoplay(h,b.autoplay);
  const failed=new Map([[sourceKey(media('a')),1]]);
  const repeat=pick(g,h,failed);
  assert.equal(repeat.item.relative,'b.mp4');assert.equal(repeat.autoplay.reset,false);
  assert.equal(pick(g,h).item.relative,'a.mp4');
});
test('history persists across player and store restart; speculative choices do not consume it',()=>{
  const dir=mkdtempSync(join(tmpdir(),'rt2-shuffle-'));
  let store;
  try{
    store=new Store(dir);
    const config={...store.config().theaters[0],autoplay:true};
    const lib=fixture([media('a'),media('b')]);
    let t=new Theater(config,lib,store,{headless:true});
    const first=t.choose();
    assert.equal(t.autoplayHistory.played.length,0);
    t.current={...first.item,autoplay:first.autoplay};
    t.event({event:'playback-restart'});
    const saved=store.autoplayHistory(config.id);
    assert.ok(saved.played.length);
    t.event({event:'playback-restart'});
    assert.deepEqual(store.autoplayHistory(config.id),saved);
    t.close();store.close();
    store=new Store(dir);t=new Theater(config,lib,store,{headless:true});
    assert.notEqual(t.choose().item.relative,first.item.relative);
    const manual=media('manual');
    store.enqueueMedia(config.id,{...manual,kind:'local'});
    assert.equal(t.choose().item.relative,manual.relative);
    t.close();
  }finally{store?.close();rmSync(dir,{recursive:true,force:true});}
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
