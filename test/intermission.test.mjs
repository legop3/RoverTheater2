import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultConfig, validateConfig } from '../server/config.mjs';
import { slateOverlay, clearSlate, isSlateCommand, SLATE_PATH, SLATE_OPTIONS } from '../server/intermission.mjs';
test('legacy status screen options are discarded without affecting theater settings',()=>{
 const c=defaultConfig();c.theaters[0].intermission={enabled:true,style:'countdown',seconds:60};
 const result=validateConfig(c).theaters[0];assert.equal(result.intermission,undefined);assert.equal(result.id,c.theaters[0].id);
});
test('operational screen reports measured progress and actual readiness, not fake percentages',()=>{
 const cmd=slateOverlay({name:'Front',title:'folder/movie.mp4',state:'Downloading media',progress:{bytes:2000000,total:4000000},group:{ready:1,total:3,pending:['Side','Back']},elapsed:5});
 assert.ok(isSlateCommand(cmd));assert.match(cmd[3],/movie/);assert.match(cmd[3],/50%/);assert.match(cmd[3],/1 \/ 3 theaters ready/);assert.match(cmd[3],/Side, Back/);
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
