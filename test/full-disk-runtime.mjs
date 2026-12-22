// Only the acceptance container mounts a fresh, strictly bounded tmpfs here.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {once} from 'node:events';
import {createHash,randomBytes} from 'node:crypto';
import {put} from './submit-fixture.mjs';
import {Store} from '../server/store.mjs';
import {MediaStorage} from '../server/cache/media-storage.mjs';
import {Contributions} from '../server/public/contributions.mjs';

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
config.roots=[{id:'films',enabled:true,path:root}];
store.saveConfig(config);
const storage=new MediaStorage(store,data);
// The library's last scan found its storage writable, and its folder settings.
const owner=new Contributions(store,data,{storage,library:{writable:()=>true,scan:async()=>{},waiting:new Map(),
  folders:()=>({folders:[{path:'',contributions:'folders'}],errors:[]})}});
const server=owner.listen(0);
await once(server,'listening');
const endpoint='http://127.0.0.1:'+server.address().port+'/files';
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
// Two library blocks: the first is written, then the disk fills. Uploads
// must be media, so this is an 8-bit mono WAV of random samples.
const body=randomBytes(4*1024*1024+512*1024);
body.write('RIFF');body.writeUInt32LE(body.length-8,4);body.write('WAVEfmt ',8);
body.writeUInt32LE(16,16);body.writeUInt16LE(1,20);body.writeUInt16LE(1,22);
body.writeUInt32LE(8000,24);body.writeUInt32LE(8000,28);body.writeUInt16LE(1,32);
body.writeUInt16LE(8,34);body.write('data',36);body.writeUInt32LE(body.length-44,40);
const pending=root+'/.rovertheater2-pending/';
try {
  // Another program fills the disk right after the second block was admitted.
  // Exhaust only the disposable filesystem. The library's worker refuses the
  // write before it starts (its own space check runs after admission).
  const reserve=storage.reservePublication.bind(storage);
  let blocks=0;
  storage.reservePublication=async(...args)=>{
    const reservation=await reserve(...args);
    if(++blocks===2){
      storage.reservePublication=reserve;
      const disk=await fs.statfs(root);
      await fs.writeFile('/media/pressure',Buffer.alloc(disk.bavail*disk.bsize-65536),{flag:'wx'});
    }
    return reservation;
  };
  await assert.rejects(put(endpoint,{path:'Incoming.wav'},body),{status:503});
  assert.equal(blocks,2);
  assert.match(owner.lastUploadError,/ENOSPC|No space left|Insufficient space/i);
  assert.deepEqual(await fs.readdir(pending),[]);
  assert.equal(storage.reservations.size,0);
  console.log('PASS disk filled during an upload: refused, nothing left behind');
  await fs.unlink('/media/pressure');
  await put(endpoint,{path:'Incoming.wav'},body);
  assert.equal(digest(await fs.readFile(root+'/Incoming.wav.rt2-pending')),digest(body));
  assert.deepEqual(await fs.readdir(pending),[]);
  assert.deepEqual(await fs.readFile(root+'/Original.wav'),original);
  assert.deepEqual((await fs.readdir(root)).sort(),['.rovertheater2-pending','Incoming.wav.rt2-pending','Original.wav']);
  console.log('PASS upload sent again after space returned, original unchanged, SHA-256',digest(body));
} finally {
  server.close();
  server.closeAllConnections();
  await owner.close();
  await storage.close();
  store.close();
}
