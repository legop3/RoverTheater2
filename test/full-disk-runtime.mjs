// Only the acceptance container mounts a fresh, strictly bounded tmpfs here.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import {once} from 'node:events';
import {createHash,randomBytes} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {Store} from '../server/store.mjs';
import {MediaStorage} from '../server/media-storage.mjs';
import {Contributions} from '../server/contributions.mjs';

assert.equal(process.env.RT2_DISPOSABLE_FULL_DISK,'1');
const mount=await fs.statfs('/media');
assert.equal(mount.type,0x01021994,'requires a tmpfs');
assert.equal(mount.blocks*mount.bsize,8*1024*1024);
assert.deepEqual(await fs.readdir('/media'),[]);
const root='/media/Movies';
await fs.mkdir(root);
const original=randomBytes(4096);
await fs.writeFile(root+'/Original.wav',original,{flag:'wx'});
const data=await fs.mkdtemp('/tmp/rt2-pressure-');
const store=new Store(data);
const config=store.config();
config.roots=[{id:'films',enabled:true,writable:true,path:root}];
Object.assign(config.contributions,{enabled:true,destinationRoot:'films'});
store.saveConfig(config);
const storage=new MediaStorage(store,data);
const owner=new Contributions(store,data,{storage});
const server=owner.listen(0);
await once(server,'listening');
const url='http://127.0.0.1:'+server.address().port+'/submission';
const headers={authorization:'Bearer '+randomBytes(32).toString('hex')};
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const prefix=randomBytes(65536), block=256*1024, tail=randomBytes(2*block);
const body=Buffer.concat([prefix,tail]);
const chunkHeaders=(offset,bytes)=>({...headers,'content-type':'application/octet-stream',
  'content-length':String(bytes.length),'upload-offset':String(offset),'upload-checksum':digest(bytes)});
try {
  const created=await fetch(url,{method:'POST',headers:{...headers,'content-type':'application/json'},
    body:JSON.stringify({destination:'',files:[{path:'Incoming.wav',size:body.length}]})});
  assert.equal(created.status,200,await created.clone().text());
  const {files:[file]}=await created.json();
  const endpoint=url+'/'+file.id;
  const put=async(offset,bytes)=>{
    const response=await fetch(endpoint,{method:'PUT',headers:chunkHeaders(offset,bytes),body:bytes});
    assert.equal(response.status,200,await response.clone().text());
    return response.json();
  };
  assert.equal((await put(0,prefix)).received,prefix.length);
  const pending=root+'/.rovertheater2-pending/';
  const names=await fs.readdir(pending);
  assert.equal(names.length,1);
  const stage=pending+names[0];
  const request=http.request(endpoint,{method:'PUT',headers:chunkHeaders(prefix.length,tail)});
  const response=once(request,'response',{signal:AbortSignal.timeout(30000)});
  response.catch(()=>{});
  try {
    request.write(tail.subarray(0,block));
    // Wait until the real worker has admitted the write and persisted part
    // of this unacknowledged chunk. Exhaust only the disposable filesystem.
    const deadline=Date.now()+15000;
    while ((await fs.stat(stage)).size!==prefix.length+block) {
      if(Date.now()>deadline)throw Error('Worker did not start the second chunk');
      await delay(25);
    }
    const disk=await fs.statfs(root);
    await fs.writeFile('/media/pressure',Buffer.alloc(disk.bavail*disk.bsize),{flag:'wx'});
    assert.equal((await fs.statfs(root)).bavail,0);
    request.end(tail.subarray(block));
    const [failed]=await response;
    failed.resume();
    assert.equal(failed.statusCode,503);
    assert.match(owner.lastUploadError,/ENOSPC|No space left/i);
    const state=await (await fetch(url,{headers})).json();
    assert.equal(state.files[0].received,prefix.length);
    assert.equal(state.files[0].state,'uploading');
    assert.deepEqual(await fs.readFile(stage),prefix);
    assert.equal(storage.reservations.size,0);
    console.log('PASS real ENOSPC after partial write, stage and journal rolled back to',prefix.length);
  } finally {
    request.destroy();
  }
  await fs.unlink('/media/pressure');
  assert.equal((await put(prefix.length,tail)).state,'pending');
  assert.equal(digest(await fs.readFile(stage)),digest(body));
  assert.deepEqual(await fs.readFile(root+'/Original.wav'),original);
  assert.deepEqual((await fs.readdir(root)).sort(),['.rovertheater2-pending','Original.wav']);
  console.log('PASS resumed verified upload, original unchanged, SHA-256',digest(body));
} finally {
  server.close();
  server.closeAllConnections();
  await owner.close();
  await storage.close();
  store.close();
}
