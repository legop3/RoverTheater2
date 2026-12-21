// Only the acceptance container mounts a fresh, strictly bounded tmpfs here.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {once} from 'node:events';
import {createHash,randomBytes} from 'node:crypto';
import {tusCreate,tusPatch,tusOffset} from './submit-fixture.mjs';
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
config.roots=[{id:'films',enabled:true,writable:true,path:root}];
config.folders=[{path:'',contributions:'folders'}];
store.saveConfig(config);
const storage=new MediaStorage(store,data);
const owner=new Contributions(store,data,{storage});
const server=owner.listen(0);
await once(server,'listening');
const endpoint='http://127.0.0.1:'+server.address().port+'/files';
const token=randomBytes(32).toString('hex');
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const prefix=randomBytes(65536), tail=randomBytes(512*1024);
const body=Buffer.concat([prefix,tail]);
try {
  const url=await tusCreate(endpoint,token,{path:'Incoming.wav'},body.length);
  assert.equal(await tusPatch(url,token,0,prefix),prefix.length);
  const pending=root+'/.rovertheater2-pending/';
  const names=await fs.readdir(pending);
  assert.equal(names.length,1);
  const stage=pending+names[0];
  // Another program fills the disk right after the write was admitted.
  // Exhaust only the disposable filesystem. The library's worker refuses the
  // write before it starts (its own space check runs after admission).
  const reserve=storage.reservePublication.bind(storage);
  storage.reservePublication=async(...args)=>{
    const reservation=await reserve(...args);
    storage.reservePublication=reserve;
    const disk=await fs.statfs(root);
    await fs.writeFile('/media/pressure',Buffer.alloc(disk.bavail*disk.bsize-65536),{flag:'wx'});
    return reservation;
  };
  await assert.rejects(tusPatch(url,token,prefix.length,tail),{status:503});
  assert.match(owner.lastUploadError,/ENOSPC|No space left|Insufficient space/i);
  assert.equal(await tusOffset(url,token),prefix.length);
  assert.equal(owner.list()[0].state,'uploading');
  assert.deepEqual(await fs.readFile(stage),prefix);
  assert.equal(storage.reservations.size,0);
  console.log('PASS disk filled after admission: write refused, stage and offset still at',prefix.length);
  await fs.unlink('/media/pressure');
  assert.equal(await tusPatch(url,token,prefix.length,tail),body.length);
  assert.equal(owner.list()[0].state,'pending');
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
