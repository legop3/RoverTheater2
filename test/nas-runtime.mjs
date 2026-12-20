import {submitFixture,nativeFolders,nativeTransfer} from './submit-fixture.mjs';
import {streamFile} from '../server/library/stream.mjs';
// Runs inside the built image against the isolated real Samba fixture. Verifies native SMB enumeration and byte-for-byte direct source retrieval without a kernel mount.

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { Store } from '../server/store.mjs';
import { Nas } from '../server/storage/nas.mjs';
import { Library } from '../server/library/scan.mjs';
import { MediaStorage } from '../server/cache/media-storage.mjs';
import { Contributions } from '../server/public/contributions.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const dir = '/tmp/rt2-smb-runtime',
  store = new Store(dir),
  nas = new Nas(store, dir),
  library = new Library(store);
library.nas = nas;
let storage,upload;
try {
  const c = store.config(),
    smb = { protocol: 'smb', host: 'nas-fixture', share: '', folder: '', user: 'guest', domain: '', password: '' };
  let shares;
  for (let i = 0; i < 20; i++) {
    try {
      shares = await nas.browse(smb);
      break;
    } catch (e) {
      if (i === 19) throw e;
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  assert.ok(shares.some((x) => x.name === 'Media'));
  assert.ok((await nas.browse({ ...smb, share: 'Media' })).some((x) => x.name === 'Movies'));
  c.roots = [
    {
      id: 'nas',
      enabled: true,
      remote: { ...smb, share: 'Media', folder: 'Movies' },
    },
  ];
  store.saveConfig(c);
  storage=new MediaStorage(store,dir);await storage.init(dir);await storage.listen(0);
  nas.storage=storage;
  await library.scan();
  assert.equal(library.rows.length, 1, JSON.stringify(library.status()));
  const item = library.rows[0];
  assert.equal(item.relative, 'test.mp4');
  const file = await nas.ensure(item);
  assert.equal(await (await fetch(file)).text(), 'test-media-bytes');
  assert.equal(await nas.ensure(item), file);
  console.log('PASS: native SMB read-only source discovery and byte integrity');
  c.storage=[{id:'native',slot:0,remote:{...smb,share:'Writable'},enabled:true,maxBytes:100e6,minFreeBytes:0}];
  c.roots.push({id:'uploads', remote:{...smb,share:'Submissions'}, enabled:true, writable:true});
  c.folders=[{path:'',contributions:'folders'}];
  store.saveConfig(c);
  const loc=store.config().storage[0];
  const probe=await storage.remote.probe(loc);assert.ok(probe.writable);
  const cached=await nas.ensure(item);
  assert.match(cached,/^http:\/\/127\.0\.0\.1:/);
  assert.equal(await (await fetch(cached)).text(),'test-media-bytes');
  const range=await fetch(cached,{headers:{Range:'bytes=5-9'}});
  assert.equal(range.status,206);assert.equal(await range.text(),'media');
  const media=dir+'/clip.mp4';
  await promisify(execFile)('ffmpeg',['-v','error','-f','lavfi','-i','color=c=blue:s=64x64:d=1','-c:v','libx264','-pix_fmt','yuv420p','-y',media]);
  const payload=await fs.readFile(media),contributions=new Contributions(store,dir);
  Object.assign(contributions,{storage,library});
  Object.assign(library,{storage,contributions});
  upload=contributions.listen(0);
  await new Promise(resolve=>upload.once('listening',resolve));
  await nativeFolders(library,'uploads');
  const send = () => submitFixture('http://127.0.0.1:'+upload.address().port,'Incoming/clip.mp4',payload)
    .catch(error => { throw Error(contributions.lastUploadError || error.message); });
  const id=await send();
  const preview=[];
  await contributions.submissions.preview(id,async stream=>{
    for await(const chunk of stream) preview.push(chunk);
  },undefined,{start:10,length:50});
  assert.deepEqual(Buffer.concat(preview),payload.subarray(10,60));
  await contributions.review(id,'approve');
  const approved=library.rows.find(x => x.root_id==='uploads' && x.relative==='Incoming/clip.mp4');
  assert.equal(approved.size,payload.length);
  const downloaded=Buffer.from(await (await fetch(await nas.ensure(approved))).arrayBuffer());
  assert.deepEqual(downloaded,payload);
  const duplicate=await send();
  await assert.rejects(contributions.review(duplicate,'approve'),/already exists/);
  assert.equal(contributions.list().find(x=>x.id===duplicate).state,'pending');
  await contributions.review(duplicate,'reject');
  assert.equal(contributions.list().find(x=>x.id===duplicate).state,'rejected');
  assert.deepEqual(Buffer.from(await (await fetch(await nas.ensure(approved))).arrayBuffer()),payload);
  // A contributed stream file passes review on SMB only if it is one.
  const origin='http://127.0.0.1:'+upload.address().port;
  const radio=await submitFixture(origin,'Incoming/Radio.m3u',streamFile('Radio','https://example.com/live'));
  await contributions.review(radio,'approve');
  assert.ok(library.rows.some(x=>x.root_id==='uploads'&&x.relative==='Incoming/Radio.m3u'));
  const fake=await submitFixture(origin,'Incoming/Fake.m3u',payload);
  await assert.rejects(contributions.review(fake,'approve'),/stream file/);
  await contributions.review(fake,'reject');
  assert.equal((await storage.inspectLocation(loc)).replica,0);
  const {LibraryOperations} = await import('../server/jobs/kinds/library.mjs');
  const ops = new LibraryOperations(library);
  const act = async (source,destination) => ops.start({root:'uploads',source,destination,
    action:destination?'move':'trash',confirmation:source,
    version:(await library.directory('uploads',source.split('/').slice(0,-1).join('/'),{})).version});
  await act('Incoming/clip.mp4','Café/clip.mp4');
  await act('Café','Renamed');
  const renamed = async (name,newName) => library.renameFile('uploads','Renamed',name,newName,
    (await library.directory('uploads','Renamed',{})).version);
  await renamed('clip.mp4','Clip.mp4');
  await renamed('Clip.mp4','clip.mp4');
  await assert.rejects(act('Renamed/clip.mp4','Incoming/Radio.m3u'),/exists|already/);
  const removed = await act('Renamed/clip.mp4');
  assert.ok(!library.rows.some(x=>x.relative==='Renamed/clip.mp4'));
  await ops.resume(removed.id,true);
  const restored = library.rows.find(x=>x.relative==='Renamed/clip.mp4');
  assert.deepEqual(Buffer.from(await (await fetch(await nas.ensure(restored))).arrayBuffer()),payload);
  console.log('PASS native SMB move, folder rename, private trash and restore');
  await nativeTransfer(library,'uploads','transfer.mp4',payload,true);
  await contributions.close();
  console.log('PASS: real writable SMB, direct attached original, byte ranges and remote contribution approval');
} finally {
  upload?.closeAllConnections();upload?.close();storage?.close();
  store.close();
  await fs.rm(dir, { recursive: true, force: true });
}
