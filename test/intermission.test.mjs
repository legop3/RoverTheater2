import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultConfig, validateConfig } from '../server/config.mjs';
import { slateOverlay, clearSlate, isSlateCommand, SLATE_PATH, SLATE_OPTIONS } from '../server/theater/screen.mjs';
test('legacy status screen options are discarded without affecting theater settings',()=>{
 const c=defaultConfig();c.theaters[0].intermission={enabled:true,style:'countdown',seconds:60};
 const result=validateConfig(c).theaters[0];assert.equal(result.intermission,undefined);assert.equal(result.id,c.theaters[0].id);
});
test('operational screen reports measured progress and actual readiness, not fake percentages',()=>{
 const cmd=slateOverlay({name:'Front',title:'folder/movie.mp4',state:'Downloading media',progress:{bytes:2000000,total:4000000},group:{ready:1,total:3,pending:['Side','Back']},elapsed:5});
 assert.ok(isSlateCommand(cmd));assert.match(cmd[3],/movie/);assert.match(cmd[3],/50%/);assert.match(cmd[3],/1 \/ 3 theaters ready/);assert.match(cmd[3],/Side/);assert.match(cmd[3],/Back/);
 const unknown=slateOverlay({name:'Front',title:'movie',state:'Searching YouTube'});
 assert.doesNotMatch(unknown[3],/\d+%/);assert.match(unknown[3],/Searching YouTube/);
});
test('status overlay sanitizes untrusted text and restricts desktop commands',()=>{
 const cmd=slateOverlay({name:'A\nB',title:'movie {\\p1}',state:'Opening media'});
 assert.ok(isSlateCommand(cmd));assert.ok(!cmd[3].includes('movie {\\p1}'));
 assert.ok(isSlateCommand(clearSlate()));assert.ok(isSlateCommand(['loadfile',SLATE_PATH,'replace',-1,SLATE_OPTIONS]));
 assert.equal(isSlateCommand(['loadfile','/etc/passwd','replace',-1,SLATE_OPTIONS]),false);
 assert.equal(isSlateCommand(['osd-overlay',710,'ass-events','x'.repeat(12001),1280,720,0]),false);
});

test('graph and pipeline show measured data, with bounded overlay size',()=>{
 const now=Date.now();
 const samples=Array.from({length:61},(_,i)=>({at:now-60000+i*1000,stage:'download',rate:1000+i*1000,buffer:null}));
 const cmd=slateOverlay({name:'Front',title:'Movie',source:'shared',state:'Downloading media',progress:{bytes:200,total:400},samples,events:[{at:now-5000,stage:'resolve',state:'Resolving media'},{at:now,stage:'download',state:'Downloading media'}],group:{ready:1,total:2,members:[{name:'Front',phase:'preparing',telemetry:{stage:'download',percent:50}},{name:'Side',phase:'ready'}]},queue:['Next movie'],next:'Next movie'});
 assert.ok(isSlateCommand(cmd));assert.match(cmd[3],/Download speed/);assert.match(cmd[3],/61 kB\/s/);assert.match(cmd[3],/50%/);assert.match(cmd[3],/Ready/);assert.match(cmd[3],/1 queued/);
 const stream=slateOverlay({name:'Front',title:'Video',source:'youtube',state:'Waiting for other theaters',cacheSeconds:8.4,speed:1280000,group:{ready:1,total:2,members:[{name:'Front',phase:'ready'},{name:'Side',phase:'opening',telemetry:{stage:'buffer',buffer:2.1}}]},samples:samples.map(s=>({...s,stage:'buffer',buffer:4}))});
 assert.ok(isSlateCommand(stream));assert.match(stream[3],/8.4 s/);assert.match(stream[3],/Input rate/);assert.match(stream[3],/Buffer/);
});
