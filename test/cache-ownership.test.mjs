// A reused configuration ID is not proof of ownership of another repository's data.
import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {initializeCatalog} from '../server/media-catalog.mjs';
import {StorageNetwork} from '../server/network.mjs';

test('verified copy ownership is bound to repository identity, not a reusable location ID',t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  initializeCatalog(db);
  const n=Object.create(StorageNetwork.prototype);
  n.store={db};
  const original={config:{id:'store'},info:{id:'peer-original'},dir:'/cache/original'};
  const replacement={config:{id:'store'},info:{id:'peer-replacement'},dir:'/cache/replacement'};
  n.repos=new Map([['store',original]]);
  const item={cid:'b'+'a'.repeat(30),name:'Original.mp4',size:123,hash:'a'.repeat(64)};
  n.copy(item,original,'library');
  assert.equal(n.localRows().length,1);
  n.repos.set('store',replacement);
  assert.equal(n.localRows().length,0);
  n.copy(item,replacement,'library');
  assert.equal(n.localRows().length,1);
  assert.equal(n.localRows()[0].repository,n.repositoryIdentity(replacement));
  n.repos.set('store',original);
  assert.equal(n.localRows().length,1);
  assert.equal(n.localRows()[0].repository,n.repositoryIdentity(original));
  assert.equal(db.prepare('SELECT count(*) n FROM catalog_copies').get().n,2);
});

test('unverified metadata does not establish local cache ownership',t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  initializeCatalog(db);
  const n=Object.create(StorageNetwork.prototype);
  n.store={db};
  const r={config:{id:'store'},info:{id:'peer'},dir:'/cache'};
  n.repos=new Map([['store',r]]);
  const item={cid:'b'+'a'.repeat(30),name:'Unverified.mp4',size:123,hash:'a'.repeat(64)};
  n.remember(item);
  db.prepare('INSERT INTO catalog_copies VALUES(?,?,?,?)').run(item.cid,'store',n.repositoryIdentity(r),1);
  assert.deepEqual(n.localRows(),[]);
});
