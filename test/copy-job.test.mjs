import {startHostWorker} from './host-worker-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';

test('copying a file from elsewhere stages, checks its hash, publishes without replacing, and cancels', async t => {
  const mount = await fs.mkdtemp(path.join(os.tmpdir(),'rt2-copy-'));
  t.after(()=>fs.rm(mount,{recursive:true,force:true}));
  await fs.mkdir(path.join(mount,'Movies'));
  await startHostWorker(t,mount);
  const {Library} = await import('../server/library/scan.mjs');
  const {Store} = await import('../server/store.mjs');
  const {MediaStorage} = await import('../server/cache/media-storage.mjs');
  const {Nas} = await import('../server/storage/nas.mjs');
  const {rememberContent} = await import('../server/library/catalog.mjs');
  const {LibraryOperations} = await import('../server/jobs/kinds/library.mjs');
  const root = {id:'here',enabled:true,remote:{protocol:'host',folder:'/Movies',mount:'/'}};
  const store = new Store(mount);
  t.after(()=>store.close());
  store.config = () => ({roots:[root],storage:[]});
  const library = new Library(store);
  library.storage = new MediaStorage(store,mount);
  library.nas = new Nas(store,mount);
  await library.scan();

  // Cache copies served on loopback, as library.open returns them. "Stall"
  // sends the first block and then waits.
  const good = Buffer.alloc(4*1024*1024+700,0x41), bad = Buffer.alloc(900,0x42);
  const files = {good, bad, stall: good};
  let release, stalled;
  const server = http.createServer(async (req,res) => {
    const name = req.url.slice(1), body = files[name];
    res.writeHead(200,{'content-length':body.length});
    if (name !== 'stall') return res.end(body);
    res.write(body.subarray(0,4*1024*1024));
    stalled();
    await new Promise(r=>{ release = r; });
    res.end(body.subarray(4*1024*1024));
  });
  server.listen(0,'127.0.0.1');
  await new Promise(r=>server.once('listening',r));
  t.after(()=>server.close());
  const url = name => 'http://127.0.0.1:'+server.address().port+'/'+name;
  const hash = b => createHash('sha256').update(b).digest('hex');
  const cid = c => 'b'+c.repeat(40);
  const remote = [
    {name:'Away/Good.mp4',size:good.length,cid:cid('g'),file:'good'},
    {name:'Bad.mp4',size:bad.length,cid:cid('h'),file:'bad'},
    {name:'Stall.mp4',size:good.length,cid:cid('s'),file:'stall'},
  ];
  rememberContent(store.db,{cid:cid('g'),name:'Away/Good.mp4',size:good.length,hash:hash(good)});
  rememberContent(store.db,{cid:cid('h'),name:'Bad.mp4',size:bad.length,hash:hash(Buffer.alloc(900,0x43))});
  library.shared = () => remote.map(({name,size,cid})=>({name,size,cid}));
  library.network = {ensure: async (c) => ({path:url(remote.find(x=>x.cid===c).file),cid:c,release(){}})};
  const entry = name => {
    const x = remote.find(r=>r.name===name);
    return {kind:'entry',relative:x.name,size:x.size,cid:x.cid,prefer:'cid:'+x.cid};
  };
  const ops = new LibraryOperations(library);
  const done = id => ops.jobs.active.get(id)?.catch(()=>{});
  const pending = () => fs.readdir(path.join(mount,'Movies','.rovertheater2-pending')).catch(()=>[]);

  // A copy goes into a folder that does not exist here yet and keeps the CID.
  const copied = await ops.start({action:'copy',root:'here',entry:entry('Away/Good.mp4'),destination:'Away/Good.mp4'});
  assert.equal(copied.state,'copying');
  await done(copied.id);
  assert.equal(ops.jobs.get(copied.id).state,'done',ops.jobs.get(copied.id).error);
  assert.ok((await fs.readFile(path.join(mount,'Movies','Away','Good.mp4'))).equals(good));
  assert.equal(library.local().find(r=>r.relative==='Away/Good.mp4').cid,cid('g'));
  const view = ops.jobs.activity().items.find(x=>x.id===copied.id);
  assert.deepEqual([view.title,view.detail,view.bytes,view.size,view.actions],
    ['Copy Away/Good.mp4','to Away/Good.mp4',good.length,good.length,[]]);

  // Copying again never replaces the file now here.
  const again = await ops.start({action:'copy',root:'here',entry:entry('Away/Good.mp4'),destination:'Away/Good.mp4'});
  await done(again.id);
  assert.equal(ops.jobs.get(again.id).state,'failed');
  assert.ok((await fs.readFile(path.join(mount,'Movies','Away','Good.mp4'))).equals(good));

  // Bytes that do not match the known hash are not published; cancel removes the staged file.
  const wrong = await ops.start({action:'copy',root:'here',entry:entry('Bad.mp4'),destination:'Bad.mp4'});
  await done(wrong.id);
  assert.match(ops.jobs.get(wrong.id).error,/content ID/);
  await assert.rejects(fs.stat(path.join(mount,'Movies','Bad.mp4')),{code:'ENOENT'});
  assert.deepEqual(ops.jobs.activity().items.find(x=>x.id===wrong.id).actions,['retry','cancel']);
  await ops.jobs.act(wrong.id,'cancel');
  assert.equal(ops.jobs.get(wrong.id).state,'cancelled');

  // Cancel while running stops the read and removes what was staged.
  const blocked = new Promise(r=>{ stalled = r; });
  const slow = await ops.start({action:'copy',root:'here',entry:entry('Stall.mp4'),destination:'Stall.mp4'});
  await Promise.race([blocked, done(slow.id)]);
  while (!ops.jobs.get(slow.id).data.bytes && ops.jobs.active.has(slow.id)) await new Promise(r=>setTimeout(r,20));
  assert.equal(ops.jobs.get(slow.id).state,'running',ops.jobs.get(slow.id).error);
  assert.deepEqual(ops.jobs.activity().items.find(x=>x.id===slow.id).actions,['cancel']);
  await ops.jobs.act(slow.id,'cancel');
  release();
  assert.equal(ops.jobs.get(slow.id).state,'cancelled');
  await assert.rejects(fs.stat(path.join(mount,'Movies','Stall.mp4')),{code:'ENOENT'});
  assert.deepEqual((await pending()).filter(n=>n.includes(slow.id) || n.includes(wrong.id)),[]);

  await assert.rejects(ops.start({action:'copy',root:'here',entry:entry('Bad.mp4'),destination:'Bad.txt'}),/media filename/);
  // A library whose storage refused the test write is read-only.
  library.health.set('here',{...library.health.get('here'),writable:false});
  await assert.rejects(ops.start({action:'copy',root:'here',entry:entry('Bad.mp4'),destination:'Bad.mp4'}),/writable/);
});
