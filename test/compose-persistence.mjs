// Executed inside the isolated exact Compose stack on CI, never a real
// operator installation. Exercise the public upload and private operator
// APIs, then verify persistent state after all containers are recreated.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {Store} from './server/store.mjs';

assert.equal(process.env.RT2_DISPOSABLE_COMPOSE_TEST,'1');
const mode=process.argv[2], marker='/data/phase7-compose-fixture.json';
const api='http://127.0.0.1:8080/api/';
async function request(url,options={}){
  const r=await fetch(url,{signal:AbortSignal.timeout(60000),...options});
  if(!r.ok)throw Error(r.status+' '+url+': '+await r.text());
  return r;
}
const json=async(name,options)=>(await request(api+name,options)).json();
const send=(method,value)=>({method,headers:{'content-type':'application/json'},body:JSON.stringify(value)});
function wav(sample){
  const b=Buffer.alloc(8044,sample);
  b.write('RIFF');b.writeUInt32LE(b.length-8,4);b.write('WAVEfmt ',8);
  b.writeUInt32LE(16,16);b.writeUInt16LE(1,20);b.writeUInt16LE(1,22);
  b.writeUInt32LE(8000,24);b.writeUInt32LE(8000,28);
  b.writeUInt16LE(1,32);b.writeUInt16LE(8,34);b.write('data',36);b.writeUInt32LE(b.length-44,40);
  return b;
}
const media=[{name:'phase7-approved.wav',bytes:wav(128)},{name:'phase7-pending.wav',bytes:wav(129)}];
const readFile=async id=>Buffer.from(await (await request(api+'contributions/file?id='+id)).arrayBuffer());
async function assertReadonly(){
  // The default Compose media mount must remain read-only even though
  // approved contribution publication supports explicitly writable roots.
  await assert.rejects(fs.writeFile('/media/.rovertheater2-phase7-probe','no write',{flag:'wx'}),e=>['EROFS','EACCES','EPERM'].includes(e.code));
}
await assertReadonly();
if(mode==='seed'){
  await assert.rejects(fs.stat(marker),{code:'ENOENT'});
  const c=await json('config');
  assert.equal(c.network.enabled,false);
  assert.equal(c.contributions.enabled,false);
  assert.equal(c.contributions.destinationRoot,'');
  assert.ok(c.theaters.every(t=>!t.enabled));
  assert.equal((await json('contributions')).items.length,0);
  assert.equal((await json('library?filter=stored')).total,0);
  c.theaters[0].name='Phase 7 retained theater';
  c.theaters[0].screenName='DP-fixture';
  c.theaters[0].audioDevice='pulse/fixture';
  c.theaters[0].volume=37;
  c.theaters[0].autoplay=false;
  c.theaters[0].requirePrefix=true;
  c.theaters[0].prefix='?';
  c.contributions.enabled=true;
  c.network.name='Phase 7 retained installation';
  const saved=await json('config',send('PUT',c));
  assert.deepEqual(saved,c);
  const ids=[];
  for(const item of media){
    const r=await request('http://127.0.0.1:8081/upload',{method:'POST',
      headers:{'content-type':'application/octet-stream','x-filename':item.name},body:item.bytes});
    assert.equal(r.status,201);
    ids.push((await r.json()).id);
  }
  await json('contributions/review',send('POST',{id:ids[0],action:'approve'}));
  for(let i=0;i<ids.length;i++)assert.deepEqual(await readFile(ids[i]),media[i].bytes);
  const state=new Store('/data');
  let queue,history;
  try{
    const tables=state.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(x=>x.name);
    for(const name of ['catalog_content','catalog_sources','catalog_copies','catalog_providers','contributions','requests','autoplay_history'])
      assert.ok(tables.includes(name),'Missing current schema table '+name);
    for(const name of ['net_items','net_sources','net_copies','net_remote','media'])
      assert.ok(!tables.includes(name),'Legacy storage table in clean deployment '+name);
    const id=saved.theaters[0].id;
    state.enqueueMedia(id,{kind:'local',path:'/media/phase7-queue.mp4',relative:'phase7-queue.mp4',size:128});
    history={cycle:7,played:['a'.repeat(64),'b'.repeat(64)],last:['b'.repeat(64)]};
    state.saveAutoplayHistory(id,history);
    queue=state.queue(id);
    assert.equal(queue.length,1);
  }finally{state.close();}
  await fs.writeFile(marker,JSON.stringify({config:saved,queue,history,ids}),{flag:'wx'});
  console.log('PASS clean Compose schema, read-only media mount and real contribution quarantine/approval');
}else if(mode==='verify'){
  const expected=JSON.parse(await fs.readFile(marker,'utf8'));
  assert.deepEqual(await json('config'),expected.config);
  const state=new Store('/data');
  try{
    const id=expected.config.theaters[0].id;
    // SQLite returns null-prototype rows; compare their persisted fields.
    assert.deepEqual(state.queue(id).map(row=>({...row})),expected.queue);
    assert.deepEqual(state.autoplayHistory(id),expected.history);
  }finally{state.close();}
  const rows=(await json('contributions')).items;
  assert.equal(rows.length,2);
  for(let i=0;i<expected.ids.length;i++){
    const id=expected.ids[i];
    assert.equal(rows.find(x=>x.id===id)?.state,i===0?'approved':'pending');
    assert.deepEqual(await readFile(id),media[i].bytes);
  }
  assert.equal((await json('library?filter=stored')).total,0);
  const status=await json('status');
  assert.equal(status.headless,true);
  assert.equal(status.network.enabled,false);
  assert.equal(status.contributions.pending,1);
  assert.equal(status.contributions.approved,1);
  console.log('PASS Compose recreation preserves settings, request queue, shuffle history, approved and pending bytes');
}else throw Error('Expected seed or verify mode');
