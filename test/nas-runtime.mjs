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
import { cacheLocation } from '../server/config.mjs';
import { storageContract } from './storage-contract.mjs';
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
      shares = (await nas.browse(smb)).items;
      break;
    } catch (e) {
      if (i === 19) throw e;
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  assert.ok(shares.some((x) => x.name === 'Media'));
  assert.ok((await nas.browse({ ...smb, share: 'Media' })).items.some((x) => x.name === 'Movies'));
  await storageContract({ ...smb, share: 'Writable' });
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
  // A read-only share lists and plays; it is read-only because Samba refuses the test write.
  assert.equal(library.writable(c.roots[0]), false);
  assert.match(library.health.get('nas').readOnly, /refused a test write/);
  const item = library.rows[0];
  assert.equal(item.relative, 'test.mp4');
  const file = await nas.ensure(item);
  assert.equal(await (await fetch(file)).text(), 'test-media-bytes');
  assert.equal(await nas.ensure(item), file);
  console.log('PASS: native SMB read-only source discovery and byte integrity');
  c.cache={remote:{...smb,share:'Writable'},maxBytes:100e6,minFreeBytes:0};
  c.roots.push({id:'uploads', remote:{...smb,share:'Submissions'}, enabled:true});
  store.saveConfig(c);
  const loc=cacheLocation(store.config());
  const probe=await storage.remote.probe(loc);assert.ok(probe.writable);
  const cached=await nas.ensure(item);
  assert.match(cached,/^http:\/\/127\.0\.0\.1:/);
  assert.equal(await (await fetch(cached)).text(),'test-media-bytes');
  const range=await fetch(cached,{headers:{Range:'bytes=5-9'}});
  assert.equal(range.status,206);assert.equal(await range.text(),'media');
  const media=dir+'/clip.mp4';
  await promisify(execFile)('ffmpeg',['-v','error','-f','lavfi','-i','color=c=blue:s=64x64:d=1','-c:v','libx264','-pix_fmt','yuv420p','-y',media]);
  const {LibraryOperations} = await import('../server/jobs/kinds/library.mjs');
  const ops = new LibraryOperations(library);
  const payload=await fs.readFile(media),contributions=new Contributions(store,dir,{storage,library,operations:ops});
  Object.assign(library,{storage,contributions});
  // The writable share joins at the top folder beside the read-only one; the scan's
  // test write picks it as the destination for new files.
  await library.scan();
  assert.equal(library.writable(c.roots[1]), true);
  // Folder settings are saved in the writable share; the read-only one gets none.
  await library.setFolder('',{contributions:'folders'});
  assert.deepEqual(library.folders(),{folders:[{path:'',contributions:'folders'}],errors:[]});
  upload=contributions.listen(0);
  await new Promise(resolve=>upload.once('listening',resolve));
  await nativeFolders(library,'uploads');
  const send = () => submitFixture('http://127.0.0.1:'+upload.address().port,'Incoming/clip.mp4',payload)
    .catch(error => { throw Error(contributions.lastUploadError || error.message); });
  const review=(name,action)=>contributions.review([{root:'uploads',path:'Incoming/'+name+'.rt2-pending'}],action).then(([r])=>r);
  const waiting=()=>contributions.pending().find(x=>x.root_id==='uploads'&&x.relative==='Incoming/clip.mp4.rt2-pending');
  await send();
  await library.scan();
  // The waiting upload is readable for preview before approval.
  assert.deepEqual(Buffer.from(await (await fetch(await nas.ensure(waiting()))).arrayBuffer()),payload);
  assert.ok((await review('clip.mp4','approve')).ok);
  const approved=library.rows.find(x => x.root_id==='uploads' && x.relative==='Incoming/clip.mp4');
  assert.equal(approved.size,payload.length);
  const downloaded=Buffer.from(await (await fetch(await nas.ensure(approved))).arrayBuffer());
  assert.deepEqual(downloaded,payload);
  await send();
  await library.scan();
  assert.match((await review('clip.mp4','approve')).error,/already/);
  assert.ok(waiting());
  assert.ok((await review('clip.mp4','reject')).ok);
  assert.ok(!waiting());
  assert.deepEqual(Buffer.from(await (await fetch(await nas.ensure(approved))).arrayBuffer()),payload);
  // Contributions are not inspected: a stream file and any other file publish on SMB.
  const origin='http://127.0.0.1:'+upload.address().port;
  await submitFixture(origin,'Incoming/Radio.m3u',streamFile('Radio','https://example.com/live'));
  assert.ok((await review('Radio.m3u','approve')).ok);
  assert.ok(library.rows.some(x=>x.root_id==='uploads'&&x.relative==='Incoming/Radio.m3u'));
  await submitFixture(origin,'Incoming/notes.txt',Buffer.from('any file'));
  assert.ok((await review('notes.txt','approve')).ok);
  assert.equal((await storage.inspectLocation(loc)).replica,0);
  const act = async (source,destination) => ops.start({root:'uploads',source,destination,
    action:destination?'move':'trash',confirmation:source,
    version:(await library.directory('uploads',source.split('/').slice(0,-1).join('/'),{})).version});
  await act('Incoming/clip.mp4','Café/clip.mp4');
  // A folder's settings move and rename with it; a new version replaces the old one.
  await library.setFolder('Café',{publicList:true});
  await library.setFolder('Café',{publicList:false});
  await act('Café','Renamed');
  assert.deepEqual(library.folders().folders.find(f=>f.path==='Renamed'),{path:'Renamed',publicList:false});
  const {remoteStorage}=await import('../server/storage/remote.mjs');
  const versions=(await remoteStorage(c.roots[1].remote).list('Renamed')).filter(x=>x.Name.startsWith('.rovertheater2-folder-'));
  assert.equal(versions.length,1,JSON.stringify(versions));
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
