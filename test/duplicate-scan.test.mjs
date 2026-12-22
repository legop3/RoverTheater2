import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm,readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {Library,scanRoot} from '../server/library/scan.mjs';
import {DuplicateScan} from '../server/library/duplicates.mjs';

// Stands in for Kubo: same bytes, same identity.
const network = {identify: async file => createHash('sha256').update(await readFile(file)).digest('hex')};

test('duplicate scan groups files by content identity, skips stale files and drops orphaned matches', async t => {
  const dir = await mkdtemp(path.join(tmpdir(),'rt2-duplicates-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const root = {id:'one',path:dir,enabled:true};
  const library = new Library({revision:1,config:()=>({roots:[root]})});
  library.mount = dir;
  library.network = network;
  for (const [name,bytes] of Object.entries({a:'same',b:'same',c:'diff',d:'gone',e:'short'}))
    await writeFile(path.join(dir,name+'.mp4'),bytes);
  library.rows = (await scanRoot(root,dir)).rows.map(row=>({...row,root_id:root.id}));
  await rm(path.join(dir,'d.mp4'));
  const scan = new DuplicateScan(library);
  scan.start();
  assert.throws(()=>scan.start(),/already running/);
  await scan.pending;
  assert.equal(scan.status.checked,4);
  assert.equal(scan.status.skipped,1);
  assert.deepEqual([...scan.matches(library.rows).keys()].sort(),['a','b'].map(n=>path.join(dir,n+'.mp4')));
  assert.equal(scan.matches(library.rows.filter(r=>r.relative!=='a.mp4')).size,0);
  library.store.revision++;
  assert.equal(scan.matches(library.rows).size,0);
  scan.start();
  await scan.close();
  assert.equal(scan.status.state,'cancelled');
});

test('review matches waiting uploads by bytes and drops warnings once one is gone', async t => {
  const dir = await mkdtemp(path.join(tmpdir(),'rt2-duplicates-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const root = {id:'one',path:dir,enabled:true};
  const library = new Library({revision:1,config:()=>({roots:[root]})});
  library.mount = dir;
  library.network = network;
  for (const [name,bytes] of Object.entries({'a.wav':'same','b.wav.rt2-pending':'same','c.wav.rt2-pending':'diff'}))
    await writeFile(path.join(dir,name),bytes);
  const scanned = await scanRoot(root,dir);
  library.rows = scanned.rows.map(row=>({...row,root_id:root.id}));
  library.waiting.set(root.id,scanned.pending.map(row=>({...row,root_id:root.id,name:row.relative})));
  library.contributions = {pending:()=>[...library.waiting.values()].flat()};
  const scan = new DuplicateScan(library);
  scan.start(true);
  await scan.pending;
  assert.equal(scan.status.checked,3);
  const items = library.contributions.pending();
  assert.deepEqual(scan.reviewed(items).map(x=>x.duplicate),['a.wav',undefined]);
  library.rows = [];
  assert.deepEqual(scan.reviewed(items),items);
});
