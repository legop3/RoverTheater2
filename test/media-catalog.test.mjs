import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { initializeCatalog, replaceRoot, markRootOffline, rememberContent, linkSource, catalogItems, downloadedRetention } from '../server/media-catalog.mjs';
import { searchMedia } from '../server/requests.mjs';
import { defaultPlayback } from '../server/config.mjs';
test('catalog preserves aliases and source versions; only verified bytes establish retention',()=>{
 const db=new DatabaseSync(':memory:');initializeCatalog(db);
 const a={root_id:'a',relative:'Movie.mp4',path:'/a/Movie.mp4',size:4,mtime:1};
 const b={...a,root_id:'b',relative:'Alias.mp4',path:'/b/Alias.mp4'};
 const x={cid:'b'+'a'.repeat(24),name:a.relative,size:4,hash:'a'.repeat(64)};
 replaceRoot(db,'a',[a]);replaceRoot(db,'b',[b]);
 assert.equal(rememberContent(db,x),true);
 assert.equal(db.prepare('SELECT verified FROM catalog_content').get().verified,0);
 assert.equal(rememberContent(db,x,{verified:true,retention:'library'}),true);
 linkSource(db,a,x.cid);linkSource(db,b,x.cid);
 assert.equal(catalogItems(db).length,2);
 markRootOffline(db,'a');
 assert.equal(db.prepare("SELECT availability FROM catalog_sources WHERE root_id='a'").get().availability,'offline');
 replaceRoot(db,'a',[{...a,mtime:2}]);
 assert.equal(db.prepare("SELECT cid FROM catalog_sources WHERE root_id='a'").get().cid,null);
 rememberContent(db,x,{verified:true,retention:'contribution'});
 rememberContent(db,x,{verified:true,retention:'library'});
 assert.equal(db.prepare('SELECT retention FROM catalog_content').get().retention,'contribution');
 assert.equal(rememberContent(db,{...x,hash:'b'.repeat(64)}),false);
 db.close();
});
test('same name and size do not hide distinct provisional sources',()=>{
 const lib={local:()=>[{relative:'Movie.mp4',path:'/a/Movie.mp4',size:4},{relative:'Movie.mp4',path:'/b/Movie.mp4',size:4}],shared:()=>[],remoteOriginals:()=>[]};
 assert.equal(searchMedia('Movie',lib,defaultPlayback()).length,2);
});

test('remote ordinary provenance is separate from verified local retention and conflicting claims protect copies',()=>{
 const db=new DatabaseSync(':memory:');initializeCatalog(db);
 const x={cid:'b'+'a'.repeat(24),name:'Movie.mp4',size:4,hash:'a'.repeat(64)};
 rememberContent(db,x);
 const put=db.prepare('INSERT INTO catalog_providers VALUES(?,?,?,?)');
 assert.equal(downloadedRetention(db,x.cid),'unknown');
 put.run('one',x.cid,1,'library');
 assert.equal(db.prepare('SELECT retention FROM catalog_content').get().retention,'unknown');
 assert.equal(downloadedRetention(db,x.cid),'library');
 put.run('two',x.cid,1,'unknown');
 assert.equal(downloadedRetention(db,x.cid),'unknown');
 put.run('three',x.cid,1,'contribution');
 assert.equal(downloadedRetention(db,x.cid),'contribution');
 db.close();
});
