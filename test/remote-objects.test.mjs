import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { RemoteObjects } from '../server/remote-objects.mjs';

test('native object publication verifies full content and serves byte ranges without staging',async(t)=>{
  const db=new DatabaseSync(':memory:');
  db.exec('CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT)');
  const loc={id:'nas',type:'remote',enabled:true,maxBytes:1e9,minFreeBytes:0,
    remote:{protocol:'webdav',url:'http://nas.example/'}};
  const objects=new Map();
  const relative=x=>x.replace(/^rt2:/,'');
  const runtime=new RemoteObjects({db,config:()=>({storage:[loc]})},{
    runner:async(_bin,args)=>{
      const command=args.find(x=>['mkdir','moveto','deletefile','lsjson','about'].includes(x));
      if(command==='moveto'){const from=relative(args.at(-2)),to=relative(args.at(-1));objects.set(to,objects.get(from));objects.delete(from);}
      if(command==='deletefile')objects.delete(relative(args.at(-1)));
      if(command==='lsjson'&&args.includes('--stat'))return {stdout:JSON.stringify({IsDir:false,Size:objects.get(relative(args.at(-1)))?.length})};
      return {stdout:'{}'};
    },
    writer:async(_s,key,source)=>{const chunks=[];for await(const chunk of source)chunks.push(chunk);objects.set(key,Buffer.concat(chunks));},
    reader:async(_s,key,{offset=0,count=null}={})=>Readable.from([objects.get(key).subarray(offset,count===null?undefined:offset+count)]),
  });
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
