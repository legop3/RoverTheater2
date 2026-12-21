// Upload generated media over tus, the protocol the browser uses.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';

const tusHeaders={'tus-resumable':'1.0.0'};
export const tusMetadata=(fields)=>Object.entries(fields).map(([k,v])=>k+' '+Buffer.from(v).toString('base64')).join(',');

// Create one file in the batch named by token; returns its upload URL.
export async function tusCreate(endpoint,token,{path,destination='',by},size){
  const response=await fetch(endpoint,{method:'POST',headers:{...tusHeaders,authorization:'Bearer '+token,
    'upload-length':String(size),'upload-metadata':tusMetadata({path,destination,...(by?{by}:{})})}});
  if(response.status!==201)throw Object.assign(Error(await response.text()),{status:response.status});
  return new URL(response.headers.get('location'),endpoint).href;
}
// Append bytes at offset; returns the new offset.
export async function tusPatch(url,token,offset,bytes){
  const response=await fetch(url,{method:'PATCH',headers:{...tusHeaders,authorization:'Bearer '+token,
    'content-type':'application/offset+octet-stream','upload-offset':String(offset)},body:bytes});
  if(response.status!==204)throw Object.assign(Error(await response.text()),{status:response.status});
  return Number(response.headers.get('upload-offset'));
}
export async function tusOffset(url,token){
  const response=await fetch(url,{method:'HEAD',headers:{...tusHeaders,authorization:'Bearer '+token}});
  if(response.status!==200)throw Object.assign(Error('HEAD '+response.status),{status:response.status});
  return Number(response.headers.get('upload-offset'));
}

// origin is the server; the public endpoint is /files, the operator's /api/files.
export async function submitFixture(origin,path,bytes,destination='',endpoint='/files'){
  const token=randomBytes(32).toString('hex');
  const url=await tusCreate(origin+endpoint,token,{path,destination},bytes.length);
  assert.equal(await tusPatch(url,token,0,bytes),bytes.length);
  return url.split('/').pop();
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
  const {LibraryOperations}=await import('../server/jobs/kinds/library.mjs');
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
