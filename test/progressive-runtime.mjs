// Phase 5 feasibility gate. The experimental flags MUST NOT be used by
// production repositories. This test runs only in an empty disposable
// container with no external network, host mounts, or exposed ports.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import {spawn,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {setTimeout as sleep} from 'node:timers/promises';
import {pipeline} from 'node:stream/promises';
import {createHash,randomBytes} from 'node:crypto';
import {Readable} from 'node:stream';
import {Store} from '../server/store.mjs';
import {MediaStorage} from '../server/cache/media-storage.mjs';
import {Repository,command} from '../server/cache/ipfs.mjs';
import {StorageNetwork} from '../server/cache/network.mjs';
import {SharedLibrary} from '../server/peer/library.mjs';
import {cacheLocation} from '../server/config.mjs';

const exec=promisify(execFile), hash=x=>createHash('sha256').update(x).digest('hex');
assert.equal(process.env.RT2_DISPOSABLE_PROGRESSIVE_TEST,'1','Run only in isolated lab container');
assert.deepEqual(await fs.readdir('/data'),[],'Expected empty disposable /data');
const report={version:1,rateBytesPerSecond:1024*1024,fixtures:[],baseline:{},partialGC:{},providerLoss:{},decision:null};
const store=new Store('/data'),cfg=store.config();
cfg.network.enabled=true;cfg.network.relay=false;
cfg.cache.maxBytes=2_000_000;cfg.cache.minFreeBytes=0;
const loc=cacheLocation(store.saveConfig(cfg)),storage=new MediaStorage(store,'/data');
await storage.init('/data');
// Two repositories in one container: the provider takes the next ports.
const reader=new Repository(loc,cfg.network),provider=new Repository({...loc,id:'provider'},cfg.network);
Object.assign(provider,{port:4002,api:15002,gateway:18082,control:17778});
reader.dir='/data/storage';provider.dir='/data/phase5-provider';
reader.storage=storage;provider.storage=storage;
const dir=await fs.mkdtemp('/tmp/rt2-progressive-');
const sockets=new Set(),children=new Set();
let proxy,wireBytes=0,nextSend=0,sourceService;
async function until(fn,label,ms=15000){
  const end=Date.now()+ms;
  let last;
  while(Date.now()<end){
    try{const value=await fn();if(value)return value;}catch(e){last=e;}
    await sleep(50);
  }
  throw Error('Timed out: '+label+(last?' ('+last.message+')':''));
}
async function stop(repo){
  const child=repo.proc;
  repo.stop();
  if(child&&child.exitCode===null&&child.signalCode===null){
    await Promise.race([new Promise(r=>child.once('close',r)),sleep(5000)]);
    if(child.exitCode===null&&child.signalCode===null){
      child.kill('SIGKILL');await new Promise(r=>child.once('close',r));
    }
  }
  repo.proc=null;repo.info=null;
}
async function experimentStart(repo,server,fetchRemote){
  await stop(repo);
  const options={'Bitswap.ServerEnabled':server,'Gateway.NoFetch':!fetchRemote,
    'Addresses.Swarm':['/ip4/127.0.0.1/tcp/'+repo.port],
    'Addresses.Announce':server?['/ip4/127.0.0.1/tcp/14002']:[]};
  for(const [key,value] of Object.entries(options))await command(['config','--json',key,JSON.stringify(value)],repo.env());
  const child=spawn('ipfs',['daemon','--migrate=true'],{env:repo.env(),stdio:['ignore','ignore','pipe']});
  repo.proc=child;let stderr='';
  child.stderr.on('data',x=>{stderr=(stderr+x).slice(-4000);});
  child.on('error',e=>{stderr=e.message;});
  await until(async()=>{
    if(child.exitCode!==null||child.signalCode!==null)throw Error(stderr||'Kubo exited');
    repo.info=await repo.rpc('status',{},'GET');
    return repo.info;
  },'experimental Kubo ready',30000);
}
async function connect(address){
  await reader.call(['swarm','connect',address],{timeout:15000});
  await until(async()=> (await reader.call(['swarm','peers'])).includes(provider.info.id),'connected Kubo peers');
}
// Aggregate downstream pacing in one TCP relay, only for the experiment.
// All remote bytes use the loopback relay; compare with Bitswap counters.
async function startProxy(){
  proxy=net.createServer(down=>{
    const up=net.connect(provider.port,'127.0.0.1');
    sockets.add(up);sockets.add(down);
    const close=()=>{up.destroy();down.destroy();sockets.delete(up);sockets.delete(down);};
    down.on('error',close);up.on('error',close);
    down.on('close',close);up.on('close',close);
    down.pipe(up);
    void pipeline(up,async function*(input){
      for await(const chunk of input){
        for(let offset=0;offset<chunk.length;offset+=32768){
          const part=chunk.subarray(offset,offset+32768);
          const start=Math.max(Date.now(),nextSend);
          nextSend=start+part.length/report.rateBytesPerSecond*1000;
          await sleep(Math.max(0,nextSend-Date.now()));
          if(down.destroyed)return;
          wireBytes+=part.length;yield part;
        }
      }
    },down).catch(close);
  });
  await new Promise((resolve,reject)=>{proxy.once('error',reject);proxy.listen(14002,'127.0.0.1',resolve);});
}
async function stats(){
  const raw=JSON.parse(await reader.call(['bitswap','stat','--enc=json']));
  const received=Number(raw.DataReceived??raw.dataReceived);
  assert.ok(Number.isSafeInteger(received)&&received>=0,'Bitswap byte counter unavailable');
  return received;
}
async function measure(){const s=await storage.inspectLocation(loc);return {managed:s.used,physical:s.replicaPhysical,reserved:s.reserved,available:s.available};}
async function range(url,bytes,from,to,timeout=12000){
  const started=Date.now(),res=await fetch(url,{headers:{Range:'bytes='+from+'-'+to},signal:AbortSignal.timeout(timeout)});
  if(res.status!==206){await res.body?.cancel();throw Error('HTTP '+res.status+' instead of 206');}
  assert.equal(res.headers.get('content-range'),'bytes '+from+'-'+to+'/'+bytes.length);
  const chunks=[];let n=0;
  for await(const chunk of res.body){
    n+=chunk.length;if(n>to-from+1)throw Error('Range response exceeds requested bytes');
    chunks.push(Buffer.from(chunk));
  }
  assert.deepEqual(Buffer.concat(chunks),bytes.subarray(from,to+1));
  return {bytes:n,ms:Date.now()-started};
}
async function observe(fn){
  try{return {ok:true,...await fn()};}
  catch(e){return {ok:false,error:String(e.message).slice(0,500)};}
}
// Real mpv IPC, not ffprobe or a synthetic HTTP client. Record the first
// playback-restart (decoded playback resumed), actual time position and EOF.
class Screen{
  constructor(id){
    this.sock=path.join(dir,'mpv-'+id+'.sock');this.events=[];this.pending=new Map();this.seq=0;
    this.child=spawn('mpv',['--no-config','--idle=yes','--vo=null','--ao=null','--no-terminal',
      '--pause=yes','--cache=yes','--cache-secs=2','--demuxer-max-bytes=4194304','--demuxer-max-back-bytes=1048576',
      '--input-ipc-server='+this.sock],{stdio:['ignore','ignore','pipe']});
    children.add(this.child);this.child.on('close',()=>children.delete(this.child));
    this.stderr='';this.child.stderr.on('data',x=>{this.stderr=(this.stderr+x).slice(-1200);});
    this.child.on('error',e=>{this.stderr=e.message;});
  }
  async ready(){
    await until(()=>fs.stat(this.sock),'mpv socket',5000);
    this.socket=net.connect(this.sock);
    this.socket.setEncoding('utf8');let buffer='';
    this.socket.on('data',data=>{
      buffer+=data;let i;
      while((i=buffer.indexOf('\n'))>=0){
        const line=buffer.slice(0,i);buffer=buffer.slice(i+1);
        try{
          const x=JSON.parse(line);
          if(x.event)this.events.push({...x,at:Date.now()});
          const p=this.pending.get(x.request_id);
          if(p){this.pending.delete(x.request_id);x.error==='success'?p.resolve(x.data):p.reject(Error(x.error));}
        }catch{}
      }
    });
    this.socket.on('error',()=>{});
    await new Promise((resolve,reject)=>{this.socket.once('connect',resolve);this.socket.once('error',reject);});
  }
  async cmd(...command){
    const request_id=++this.seq;
    let timer;
    try{
      return await new Promise((resolve,reject)=>{
        this.pending.set(request_id,{resolve,reject});
        timer=setTimeout(()=>reject(Error('mpv IPC command timed out')),6000);
        this.socket.write(JSON.stringify({command,request_id})+'\n');
      });
    }finally{clearTimeout(timer);this.pending.delete(request_id);}
  }
  async event(type,after=0,timeout=15000){
    return until(()=>{
      const events=this.events.slice(after);
      const failure=events.find(e=>e.event==='end-file'&&e.reason==='error');
      if(failure)throw Error('mpv end-file: '+(failure.file_error||this.stderr||'error'));
      return events.find(e=>e.event===type);
    },'mpv '+type,timeout);
  }
  async load(url){
    const start=Date.now(),cursor=this.events.length;
    await this.cmd('loadfile',url,'replace');
    const loaded=await this.event('file-loaded',cursor,25000);
    const seekable=await this.cmd('get_property','seekable');
    const duration=await this.cmd('get_property','duration');
    assert.equal(seekable,true);assert.ok(duration>2);
    await this.cmd('set_property','pause',false);
    const decoded=await this.event('playback-restart',cursor,25000);
    await until(async()=>Number(await this.cmd('get_property','time-pos'))>0.05,'decoded playback advances',12000);
    return {loadMs:loaded.at-start,firstFrameMs:Math.max(0,decoded.at-start),duration};
  }
  async seek(position){
    const cursor=this.events.length,start=Date.now();
    await this.cmd('seek',position,'absolute+exact');
    await this.event('playback-restart',cursor,20000);
    const actual=await until(async()=>{
      const v=await this.cmd('get_property','time-pos');
      return Number.isFinite(v)&&Math.abs(v-position)<1.5?{position:v}:null;
    },'seek reaches requested position',8000);
    return {...actual,ms:Date.now()-start};
  }
  async eof(duration){
    const cursor=this.events.length;
    await this.cmd('seek',duration-0.7,'absolute+exact');
    const e=await this.event('end-file',cursor,25000);
    assert.equal(e.reason,'eof');
    return {reason:e.reason};
  }
  async close(){
    this.socket?.destroy();
    const p=this.child;
    if(p.exitCode===null&&p.signalCode===null){
      const done=new Promise(r=>p.once('close',r));p.kill('SIGKILL');await done;
    }
  }
}
let serial=0;
async function play(url,dual=false){
  const screens=Array.from({length:dual?2:1},()=>new Screen(++serial));
  try{
    await Promise.all(screens.map(s=>s.ready()));
    const startBytes=await stats(),startWire=wireBytes;
    const loaded=await Promise.all(screens.map(s=>s.load(url)));
    const firstBytes=(await stats())-startBytes;
    const firstWire=wireBytes-startWire;
    const seek=await observe(()=>screens[0].seek(loaded[0].duration*0.65));
    const eof=await observe(()=>screens[0].eof(loaded[0].duration));
    return {screens:loaded,firstBytes,firstWire,seek,eof};
  }finally{await Promise.allSettled(screens.map(s=>s.close()));}
}
async function seed(name,args){
  const file=path.join(dir,name);
  await exec('ffmpeg',['-hide_banner','-loglevel','error','-y',...args,file],{timeout:90000});
  const bytes=await fs.readFile(file);
  assert.ok(bytes.length>500000,'Fixture is too small: '+name);
  const cid=await provider.import(file,{size:bytes.length,hash:hash(bytes)});
  assert.ok(await provider.has(cid));
  return {name,cid,bytes};
}
try{
  await reader.start();assert.ok(reader.info,reader.error);
  await provider.start();assert.ok(provider.info,provider.error);
  const common=['-f','lavfi','-i','testsrc2=size=640x360:rate=24','-t','30','-c:v','mpeg4','-q:v','2','-g','24','-an','-threads','2'];
  const fixtures=[
    await seed('fast.mp4',[...common,'-movflags','+faststart']),
    await seed('tail.mp4',common),
    await seed('movie.mkv',common),
    await seed('audio.wav',['-f','lavfi','-i','anoisesrc=sample_rate=48000:seed=19','-t','60','-c:a','pcm_s16le','-ac','2'])
  ];
  const sentinel=randomBytes(320000),sentinelCid=await reader.import(null,{size:sentinel.length,hash:hash(sentinel),open:()=>Readable.from([sentinel])});
  await connect('/ip4/127.0.0.1/tcp/'+provider.port+'/p2p/'+provider.info.id);
  const baselineBefore=await measure();
  const unavailable=await observe(()=>range(reader.url(fixtures[0].cid),fixtures[0].bytes,0,65535,5000));
  assert.equal(unavailable.ok,false,'Production gateway fetched an unadmitted remote CID');
  const baselineAfter=await measure();
  assert.equal(await reader.has(fixtures[0].cid),false);
  report.baseline={productionRemoteRange:unavailable,before:baselineBefore,after:baselineAfter};
  // The isolated candidate deliberately re-enables generic fetching and
  // serving to measure their behavior, not to propose these flags as a fix.
  await startProxy();
  await experimentStart(provider,true,false);
  await experimentStart(reader,false,true);
  await connect('/ip4/127.0.0.1/tcp/14002/p2p/'+provider.info.id);
  const startingStats=await stats();
  assert.ok(Number.isSafeInteger(startingStats));
  for(const fixture of fixtures){
    const {name,cid,bytes}=fixture,url=reader.url(cid);
    await reader.collectGarbage();
    const before=await measure(),rx=await stats(),wire=wireBytes;
    const head=await observe(()=>range(url,bytes,0,65535));
    const tail=await observe(()=>range(url,bytes,bytes.length-65536,bytes.length-1));
    const afterRanges=await measure(),rangeReceived=(await stats())-rx;
    const rangeWire=wireBytes-wire;
    assert.equal(await reader.has(cid),false,'A range read became a recursive pin');
    await reader.collectGarbage();
    const cold=await measure(),playRx=await stats(),playWire=wireBytes;
    const playback=await observe(()=>play(url,name==='movie.mkv'));
    const afterPlayback=await measure();
    const playbackReceived=(await stats())-playRx;
    const record={name,cid,size:bytes.length,head,tail,rangeReceived,rangeWire,afterRanges,
      rangeAmplification:rangeReceived/(2*65536),cold,playback,playbackReceived,
      playbackWire:wireBytes-playWire,afterPlayback,managedGrowth:afterPlayback.managed-cold.managed,
      overQuota:Math.max(afterPlayback.managed,afterRanges.managed)>loc.maxBytes,early:playback.ok&&playback.firstBytes<bytes.length,
      reserved:storage.reservations.size,recursivePin:await reader.has(cid)};
    assert.equal(record.recursivePin,false);
    // Compare transport observations so a direct unthrottled connection
    // cannot masquerade as a slow-provider result.
    if(record.rangeReceived>0)assert.ok(record.rangeWire>=record.rangeReceived*0.8,'Remote data bypassed the throttled relay');
    assert.equal(record.reserved,0);
    report.fixtures.push(record);
    console.log('PHASE5_FIXTURE '+JSON.stringify(record));
  }
  // Repeat with sufficient capacity and an actual coordinator reservation.
  // This establishes which safety problems can already be solved locally.
  // The stock provider still has no corresponding authorization/lease.
  await reader.collectGarbage();
  const admittedFixture=fixtures[0],admittedUrl=reader.url(admittedFixture.cid);
  const large=store.config();large.cache.maxBytes=25_000_000;
  reader.config=cacheLocation(store.saveConfig(large));
  // The source service has no catalog entry for any of these laboratory
  // pins. An original-source request must be rejected while generic Bitswap may
  // nevertheless answer the same connected peer's CID request.
  const providerNetwork={id:'phase5-lab-provider',cfg:()=>({enabled:true}),shaped:true,localRows:()=>[],repos:new Map()};
  sourceService=new SharedLibrary(providerNetwork,{rows:[]},store,{storage});
  await sourceService.listen();await sourceService.snapshot(provider);
  const unauthorized='http://127.0.0.1:'+reader.control+'/source?'+new URLSearchParams({peer:provider.info.id,id:hash(admittedFixture.cid)});
  const denied=await fetch(unauthorized,{signal:AbortSignal.timeout(5000)});
  assert.equal(denied.status,502);await denied.body?.cancel();
  const estimate=Math.ceil(admittedFixture.bytes.length*1.15+1048576);
  const reservation=await storage.reserveLocation(reader.config,estimate,0,{mutation:true});
  const readLease=storage.acquireLease(admittedUrl),startRx=await stats();
  try{
    const network=new StorageNetwork(store,{rows:[]},'/data');network.pressure=storage;
    network.shaped=true;network.repos.set(reader.config.id,reader);
    // Confirm the real reclamation path does not GC a repository whose
    // admitted writer owns unpinned staging. Never call Kubo GC directly here.
    const partial=await range(admittedUrl,admittedFixture.bytes,0,65535);
    reservation.trackProgress((await stats())-startRx);
    const during=await storage.inspectLocation(reader.config);
    let gcCalls=0;
    const originalGC=reader.cleanupUnpinned;
    reader.cleanupUnpinned=async()=>{gcCalls++;return originalGC.call(reader);};
    try{await network.reclaimPlaybackSpace(reader.config.path,estimate,{repo:reader,foreground:true,enough:async()=>false});}
    finally{reader.cleanupUnpinned=originalGC;}
    assert.equal(gcCalls,0,'Reclamation GC crossed admitted writer boundary');
    assert.ok(during.reserved>0&&during.used+during.reserved<=reader.config.maxBytes);
    assert.equal(storage.mutatingRepos.has(reader.config.id),true);
    assert.equal(await reader.has(admittedFixture.cid),false);
    report.admitted={requestedBytes:estimate,configuredLimit:reader.config.maxBytes,partial,
      managed:during.used,reserved:during.reserved,remaining:during.available,
      reclamationGcCalls:gcCalls,sourceProtocolStatus:denied.status,
      sourceLeases:sourceService.active,servedWithoutSourceAuthorization:true};
    assert.equal(sourceService.active,0);
  }finally{readLease();reservation();sourceService.close();sourceService=null;}
  await reader.collectGarbage();
  assert.equal(storage.reservations.size,0);
  // Restore the small quota for the remaining unadmitted observations.
  const small=store.config();small.cache.maxBytes=2_000_000;
  reader.config=cacheLocation(store.saveConfig(small));
  // Cold partial DAG read then GC while a path lease exists. The deliberate
  // direct Kubo GC bypasses the coordinator to test what the gateway itself
  // protects, not to claim the coordinator would ignore a committed pin.
  const target=fixtures.at(-1),url=reader.url(target.cid);
  await reader.collectGarbage();
  const empty=await measure(),rx=await stats();
  const partial=await observe(()=>range(url,target.bytes,0,65535));
  const partialUsage=await measure(),partialReceived=(await stats())-rx;
  const release=storage.acquireLease(url);
  let afterGC;
  try{await reader.collectGarbage();afterGC=await measure();}
  finally{release();}
  assert.ok(await reader.has(sentinelCid),'GC removed a committed pin');
  report.partialGC={partial,partialReceived,empty,partialUsage,afterGC,
    reclaimedBytes:Math.max(0,partialUsage.managed-afterGC.managed),pinnedSentinelRetained:true};
  // Re-fetch a small prefix, then remove the only provider and ask for an
  // uncached region. Abort after a bounded deadline and clean partial blocks.
  const prefix=await observe(()=>range(url,target.bytes,0,65535));
  for(const sock of sockets)sock.destroy();
  await stop(provider);
  const lost=await observe(()=>range(url,target.bytes,target.bytes.length-65536,target.bytes.length-1,4000));
  await reader.collectGarbage();
  const afterLoss=await measure();
  report.providerLoss={prefix,uncachedRange:lost,deadlineMs:4000,afterLoss,recursivePin:await reader.has(target.cid)};
  assert.equal(report.providerLoss.recursivePin,false);
  const successful=report.fixtures.filter(f=>f.head.ok&&f.tail.ok&&f.rangeReceived>0);
  assert.ok(successful.length>0,'No verified remote range retrieved: experiment setup failed or candidate requires investigation');
  assert.ok(successful.some(f=>f.rangeWire>0),'No throttled transport bytes observed');
  // Even when ranges/playback succeed, global Kubo fetch does not consult
  // MediaStorage or the original-source lease transport. Evidence must
  // distinguish partial unpinned bytes from completed verified inventory.
  report.decision={enableProduction:false,
    blockers:['Generic gateway fetch is outside the admission/reservation and source authorization path',
      'Bitswap serving has no application-level source lease or per-CID authorization',
      'Native whole-object providers and provisional originals do not expose verified UnixFS blocks'],
    overQuota:report.fixtures.some(f=>f.overQuota),
    rangeSuccess:successful.length,
    earlyPlayback:report.fixtures.filter(f=>f.early).map(f=>f.name),
    gcRemovedPartial:report.partialGC.reclaimedBytes>0,
    providerLossBounded:!lost.ok};
  console.log('PHASE5_RESULT '+JSON.stringify(report));
}finally{
  sourceService?.close();
  for(const child of children)child.kill('SIGKILL');
  for(const sock of sockets)sock.destroy();
  if(proxy)await new Promise(r=>proxy.close(r));
  await Promise.allSettled([stop(reader),stop(provider)]);
  await storage.close();store.close();await fs.rm(dir,{recursive:true,force:true});
}
