// Submit generated media through the same bounded HTTP protocol as the browser.
import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';

export async function submitFixture(origin, path, bytes, destination='') {
  const headers={authorization:'Bearer '+randomBytes(32).toString('hex')};
  const response=await fetch(origin+'/submission',{method:'POST',
    headers:{...headers,'content-type':'application/json'},
    body:JSON.stringify({destination,files:[{path,size:bytes.length}]})});
  assert.equal(response.status,200,await response.clone().text());
  const {chunkLimit,files:[file]}=await response.json();
  for(let offset=0;offset<bytes.length;offset+=chunkLimit){
    const chunk=bytes.subarray(offset,offset+chunkLimit);
    const uploaded=await fetch(origin+'/submission/'+file.id,{method:'PUT',headers:{...headers,
      'content-type':'application/octet-stream','upload-offset':String(offset),
      'upload-checksum':createHash('sha256').update(chunk).digest('hex')},body:chunk});
    assert.equal(uploaded.status,200,await uploaded.clone().text());
    assert.equal((await uploaded.json()).received,offset+chunk.length);
  }
  return file.id;
}

export async function nativeFolders(library,id) {
  const page = await library.directory(id,'',{});
  await library.createFolder(id,'','Café',page.version);
  await assert.rejects(library.createFolder(id,'','Stale',page.version),/changed/);
  const fresh = await library.directory(id,'',{});
  assert.ok(fresh.items.some(row=>row.name==='Café' && row.directory));
  await assert.rejects(library.createFolder(id,'','CAFE\u0301',fresh.version),/already/);
  const nested = await library.directory(id,'Café',{});
  await library.createFolder(id,'Café','Nested',nested.version);
  assert.ok((await library.directory(id,'Café',{})).items.some(row=>row.name==='Nested'));
  console.log('PASS native folder creation, stale listing and Unicode collision checks');
}

// Exercise the same journal and re-read verification as an operator move.
export async function nativeTransfer(library, targetRoot, name, bytes, reverse=false) {
  const fs=await import('node:fs/promises');
  const {LibraryOperations}=await import('../server/library-operations.mjs');
  const store=library.store;
  const previous=store.config();
  const dir=await fs.mkdtemp('/media/transfer-');
  const root='local-transfer';
  try {
    const config=store.config();
    config.roots.push({id:root,path:dir,mount:'Transfer',enabled:true,writable:true});
    store.saveConfig(config);
    await fs.writeFile(dir+'/'+name,bytes);
    await library.scan();
    const operations=new LibraryOperations(library);
    const move=async(from,to,source,destination)=>operations.start({
      root:from,targetRoot:to,source,destination,action:'move',
      version:(await library.directory(from,'',{})).version,
    });
    const forward=await move(root,targetRoot,name,name);
    await assert.rejects(fs.stat(dir+'/'+name),{code:'ENOENT'});
    const verify=async()=>{
      const row=library.rows.find(x=>x.root_id===targetRoot&&x.relative===name);
      assert.ok(row,'Published native file was not indexed');
      const response=await fetch(await library.nas.ensure(row));
      assert.deepEqual(Buffer.from(await response.arrayBuffer()),bytes);
    };
    await verify();
    await operations.resume(forward.id,true);
    assert.deepEqual(await fs.readFile(dir+'/'+name),bytes);
    if(reverse) {
      const back=await move(targetRoot,root,name,'returned-'+name);
      assert.deepEqual(await fs.readFile(dir+'/returned-'+name),bytes);
      assert.ok(!library.rows.some(x=>x.root_id===targetRoot&&x.relative===name));
      await operations.resume(back.id,true);
      await verify();
    }
    console.log('PASS verified native transfer and source restoration',targetRoot,{reverse});
  } finally {
    store.saveConfig(previous);
    await fs.rm(dir,{recursive:true,force:true});
    await library.scan();
  }
}
