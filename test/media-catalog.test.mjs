import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { initializeCatalog, replaceRoot, markRootOffline, rememberContent, linkSource, catalogItems, searchCatalog } from '../server/library/catalog.mjs';
test('catalog preserves aliases and source versions; peer claims cannot replace verified bytes',()=>{
 const db=new DatabaseSync(':memory:');initializeCatalog(db);
 const a={root_id:'a',relative:'Movie.mp4',path:'/a/Movie.mp4',size:4,mtime:1};
 const b={...a,root_id:'b',relative:'Alias.mp4',path:'/b/Alias.mp4'};
 const x={cid:'b'+'a'.repeat(24),name:a.relative,size:4,hash:'a'.repeat(64)};
 replaceRoot(db,'a',[a]);replaceRoot(db,'b',[b]);
 assert.equal(rememberContent(db,x),true);
 assert.equal(db.prepare('SELECT verified FROM catalog_content').get().verified,0);
 assert.equal(rememberContent(db,x,{verified:true}),true);
 linkSource(db,a,x.cid);linkSource(db,b,x.cid);
 assert.equal(catalogItems(db).length,2);
 assert.deepEqual(catalogItems(db,{cacheOnly:true}).map(x=>x.name),['Movie.mp4']);
 replaceRoot(db,'b',[]);
 assert.equal(catalogItems(db).length,1);
 markRootOffline(db,'a');
 assert.equal(db.prepare("SELECT availability FROM catalog_sources WHERE root_id='a'").get().availability,'offline');
 replaceRoot(db,'a',[{...a,mtime:2}]);
 assert.equal(db.prepare("SELECT cid FROM catalog_sources WHERE root_id='a'").get().cid,null);
 assert.equal(rememberContent(db,{...x,hash:'b'.repeat(64)}),false);
 db.close();
});
test('same name and size do not hide distinct provisional sources',()=>{
 const lib={local:()=>[{relative:'Movie.mp4',path:'/a/Movie.mp4',size:4},{relative:'Movie.mp4',path:'/b/Movie.mp4',size:4}],shared:()=>[],remoteOriginals:()=>[]};
 assert.equal(searchCatalog(lib,'Movie').length,2);
});

test('detaching or retargeting a library invalidates its source rows without touching cache records',async t=>{
  const {Store}=await import('../server/store.mjs');
  const {mkdtemp,rm}=await import('node:fs/promises');
  const {tmpdir}=await import('node:os');
  const {join}=await import('node:path');
  const dir=await mkdtemp(join(tmpdir(),'rt2-detached-'));
  const store=new Store(dir);
  t.after(async()=>{store.close();await rm(dir,{recursive:true,force:true});});
  const config=store.config(), root=config.roots[0];
  const row={root_id:root.id,relative:'A.mp4',path:'/media/A.mp4',size:5,mtime:42};
  const item={cid:'b'+'a'.repeat(24),name:'A.mp4',size:5,hash:'a'.repeat(64)};
  rememberContent(store.db,item,{verified:true});
  store.replaceRoot(root.id,[row]);
  linkSource(store.db,row,item.cid);
  root.enabled=false;
  store.saveConfig(config);
  assert.deepEqual(store.files([root.id]),[]);
  root.enabled=true;
  store.saveConfig(config);
  store.replaceRoot(root.id,[row]);
  assert.equal(store.files([root.id])[0].cid,item.cid);
  root.path='/media/other';
  store.saveConfig(config);
  assert.deepEqual(store.files([root.id]),[]);
  assert.equal(catalogItems(store.db,{cacheOnly:true})[0].cid,item.cid);
  store.replaceRoot(root.id,[{...row,path:'/media/other/A.mp4'}]);
  config.roots=[];
  store.saveConfig(config);
  assert.deepEqual(store.files([root.id]),[]);
});

test('a peer original of a file on a share attached here plays from here',()=>{
 const name='Movies/Hello,Dolly.mkv';
 const lib=(localCid,peerCid,size=9)=>({local:()=>[{relative:name,path:'nas:r/s/'+name,size:9,cid:localCid}],shared:()=>[],
   remoteOriginals:()=>[{name,id:'o',node:'peer',size,cid:peerCid,installation:'Other'}]});
 for(const [l,p] of [[null,null],[null,'bafyA'],['bafyA','bafyA']]){
   const found=searchCatalog(lib(l,p),'hello dolly');
   assert.equal(found.length,1);assert.equal(found[0].kind,'local');
 }
 assert.equal(searchCatalog(lib('bafyA','bafyB'),'hello dolly').length,2);
 assert.equal(searchCatalog(lib(null,null,8),'hello dolly').length,2);
});

test('a cache copy under a moved file old name is not a second title', () => {
  const lib = { local: () => [{ relative: 'Clips/Airstrike.mp4', path: '/m/Clips/Airstrike.mp4', size: 5, cid: 'bafyA' }],
    shared: () => [{ name: 'Airstrike.mp4', cid: 'bafyA', size: 5 }, { name: 'Gone.mp4', cid: 'bafyB', size: 5 }], remoteOriginals: () => [] };
  assert.deepEqual(searchCatalog(lib, 'airstrike').map((x) => x.relative), ['Clips/Airstrike.mp4']);
  assert.equal(searchCatalog(lib, 'gone').length, 1, 'a cache copy with no live source stays playable');
});
