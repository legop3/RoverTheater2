import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {Library,scanRoot} from '../server/library/scan.mjs';
import {DuplicateScan} from '../server/library/duplicates.mjs';

test('duplicate scan compares full bytes, skips stale files and drops orphaned matches', async t => {
  const dir = await mkdtemp(path.join(tmpdir(),'rt2-duplicates-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const root = {id:'one',path:dir,enabled:true};
  const library = new Library({revision:1,config:()=>({roots:[root]})});
  library.mount = dir;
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

test('review matches pending bytes and removes stale warnings after rejection', async () => {
  const items = ['a','b','c'].map(id=>({id,name:id+'.wav',size:4,state:'pending'}));
  const library = {local:()=>[],store:{revision:0},contributions:{
    list:()=>items,
    submissions:{preview:async (id,consume)=>consume([Buffer.from(id==='c'?'diff':'same')])},
  }};
  const scan = new DuplicateScan(library);
  scan.start(true);
  await scan.pending;
  assert.equal(scan.status.checked,3);
  assert.deepEqual(scan.reviewed(items).map(x=>x.duplicate),['Pending · b.wav','Pending · a.wav',undefined]);
  items[1].state='rejected';
  assert.deepEqual(scan.reviewed(items),items);
});
