import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { RemoteObjects } from '../server/cache/remote-objects.mjs';
import { cacheLocation } from '../server/config.mjs';

test('native object publication verifies full content and serves byte ranges without staging',async(t)=>{
  const db=new DatabaseSync(':memory:');
  db.exec('CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT)');
  const config={cache:{maxBytes:1e9,minFreeBytes:0,remote:{protocol:'webdav',url:'http://nas.example/'}}};
  const loc=cacheLocation(config);
  const objects=new Map();
  const runtime=new RemoteObjects({db,config:()=>config},{storage:()=>({
    mkdir:async()=>{},
    remove:async key=>{objects.delete(key);},
    stat:async key=>({IsDir:false,Size:objects.get(key)?.length}),
    about:async()=>({}),
    write:async(key,source)=>{const chunks=[];for await(const chunk of source)chunks.push(chunk);objects.set(key,Buffer.concat(chunks));},
    read:async(key,{offset=0,count=null}={})=>Readable.from([objects.get(key).subarray(offset,count===null?undefined:offset+count)]),
  })});
  t.after(()=>{runtime.close();db.close();});
  await runtime.listen(0);
  const content=Buffer.from('hello storage');
  const row=await runtime.put(loc,'replica','test',Readable.from([content]),content.length);
  const response=await fetch(runtime.url(row),{headers:{Range:'bytes=6-12'}});
  assert.equal(response.status,206);
  assert.equal(await response.text(),'storage');
  assert.equal((await runtime.find(loc,'replica','test',content.length)).id,row.id);
  await assert.rejects(runtime.put(loc,'replica','bad',Readable.from([content]),content.length,'a'.repeat(64)),/checksum/);
  assert.equal(runtime.row(runtime.id(loc,'replica','bad')),null);
});
