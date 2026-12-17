// Runs inside the built image against the isolated real Samba fixture. Verifies native SMB enumeration and byte-for-byte cache retrieval without a kernel mount.

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { Store } from '../server/store.mjs';
import { Nas } from '../server/nas.mjs';
import { Library } from '../server/library.mjs';
import { MediaStorage } from '../server/media-storage.mjs';
import { Contributions } from '../server/contributions.mjs';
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
    smb = { host: 'nas-fixture', share: '', folder: '', user: 'guest', domain: '', password: '' };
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
      type: 'smb',
      enabled: true,
      smb: { ...smb, share: 'Media', folder: 'Movies' },
      shareOriginals: true,
    },
  ];
  store.saveConfig(c);
  await nas.init();
  storage=new MediaStorage(store,dir);await storage.init(dir);await storage.listen(0);
  nas.storage=storage;storage.reclaimCache=(loc,bytes)=>nas.evict(loc,bytes);
  await library.scan();
  assert.equal(library.rows.length, 1, JSON.stringify(library.status()));
  const item = library.rows[0];
  assert.equal(item.relative, 'test.mp4');
  const file = await nas.ensure(item);
  assert.equal(await fs.readFile(file, 'utf8'), 'test-media-bytes');
  assert.equal(await nas.ensure(item), file);
  console.log('PASS: native SMB read-only source discovery and byte integrity');
  c.storage=[{id:'native',slot:0,type:'remote',remote:{protocol:'smb',...smb,share:'Writable'},enabled:true,maxBytes:100e6,minFreeBytes:0}];
  c.contributions.enabled=true;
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
  contributions.storage=storage;upload=contributions.listen(0);
  await new Promise(resolve=>upload.once('listening',resolve));
  const response=await fetch('http://127.0.0.1:'+upload.address().port+'/upload',{method:'POST',headers:{'content-type':'application/octet-stream','x-filename':'clip.mp4'},body:payload});
  assert.equal(response.status,201,await response.clone().text());
  const {id}=await response.json();
  await contributions.review(id,'approve');
  const approved=contributions.approvedRows()[0];
  assert.equal(approved.size,payload.length);
  const downloaded=Buffer.from(await (await fetch(approved.path)).arrayBuffer());
  assert.deepEqual(downloaded,payload);
  const usage=await storage.inspectLocation(loc);assert.ok(usage.contributions>=payload.length);assert.ok(usage.cache>=item.size);
  console.log('PASS: real writable SMB, verified remote cache, byte ranges and remote contribution approval');
} finally {
  upload?.closeAllConnections();upload?.close();storage?.close();
  store.close();
  await fs.rm(dir, { recursive: true, force: true });
}
