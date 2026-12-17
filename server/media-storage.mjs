// A location budget covers all managed media. The physical-device reservation
// also protects other locations sharing a filesystem.
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { promisify } from 'node:util';
import { StoragePressure } from './storage-pressure.mjs';
import { storageOverview } from './storage-status.mjs';
import { assertLocalStorageBoundaries } from './storage-boundaries.mjs';
import { StorageScheduler,priorityRank } from './storage-scheduler.mjs';
import { RemoteObjects,isNative,nativeLabel,volumeKey } from './remote-objects.mjs';
const exec = promisify(execFile);
const within = (a,b) => a === b || b.startsWith(a + '/');

async function directoryBytes(dir,physical=false) {
  const st = await fs.lstat(dir).catch(e => { if (e.code === 'ENOENT') return null; throw e; });
  if (!st) return 0;
  if (!st.isDirectory() || st.isSymbolicLink()) throw Error('Invalid managed directory');
  const { stdout } = await exec('du', [...(physical?['-s','-B1']:['-sb']), '--', dir], {timeout:30000,maxBuffer:65536});
  const n = Number(stdout.split(/\s+/)[0]);
  if (!Number.isSafeInteger(n) || n < 0) throw Error('Cannot measure storage usage');
  return n;
}
export class MediaStorage extends StoragePressure {
  constructor(store,data,options={}) {
    super(options);
    Object.assign(this,{store,data:path.resolve(data),measure:options.measure || directoryBytes,
      mounts:options.mounts || (()=>fs.readFile('/proc/self/mountinfo','utf8')),
      measurePhysical:options.measurePhysical||(options.measure?options.measure:(dir=>directoryBytes(dir,true))),
      observations:new Map(),identities:new Map(),localRecovery:new Map(),lastSample:0,
      leases:new Map(),removing:new Set(),accessed:new Map(),scheduler:new StorageScheduler(),mutatingRepos:new Set()});
  }
  // Lease and removal transitions are synchronous: no await may intervene
  // between deciding that a copy is idle and excluding new readers.
  acquireLease(key) {
    if(this.removing.has(key))throw Error('Media is being reclaimed; retry preparation');
    this.leases.set(key,(this.leases.get(key)||0)+1);
    this.accessed.set(key,Date.now());
    let released=false;
    return ()=>{
      if(released)return;
      released=true;
      const count=this.leases.get(key)-1;
      if(count)this.leases.set(key,count);else this.leases.delete(key);
    };
  }
  leased(key){return this.leases.has(key);}
  beginRemoval(key){
    if(this.leased(key)||this.removing.has(key))return null;
    this.removing.add(key);
    return ()=>{this.removing.delete(key);this.accessed.delete(key);};
  }
  // The allocation lock covers admission/reclamation, never the transfer.
  serializeAdmission(fn){
    const job=this.tail.then(fn);
    this.tail=job.catch(()=>{});
    return job;
  }
  locations() { return this.store.config().storage; }
  backgroundHeadroom(loc){return Math.min(5e9,Math.floor(loc.maxBytes*0.1));}
  native(loc){return isNative(loc);}
  label(loc){return isNative(loc)?nativeLabel(loc):loc.path;}
  async listen(port){this.remote=new RemoteObjects(this.store);await this.remote.listen(port);}
  close(){const drained=this.scheduler.close();this.remote?.close();return drained;}
  async openPrepared(file,options={}){const row=this.remote?.fromUrl(file);return row?this.remote.open(row,options):createReadStream(file,options);}
  async statPrepared(file){
    const row=this.remote?.fromUrl(file);
    if(row?.role==='original'){
      const root=this.remote.location(row);
      if(!root)throw Error('Original media folder is disabled');
      return this.remote.originalStat(root,row);
    }
    return row?{size:row.size,mtimeMs:0}:fs.stat(file);
  }
  paths(loc) {
    const builtin=loc.path==='/data/storage', base=builtin?this.data:loc.path;
    return {base,replica:builtin?path.join(base,'storage'):path.join(base,'.rovertheater2-ipfs'),
      cache:builtin?path.join(base,'nas-cache'):path.join(base,'.rovertheater2-cache'),
      contributions:builtin?path.join(base,'contributions'):path.join(base,'.rovertheater2-contributions')};
  }
  async check(loc) {
    if (!loc?.enabled) throw Error('Writable location is disabled');
    if(isNative(loc))throw Error('Native storage uses objects rather than local paths');
    const p=this.paths(loc), st=await fs.lstat(p.base);
    await assertLocalStorageBoundaries(this.store.config().roots||[],[loc],this.data);
    if (!st.isDirectory() || st.isSymbolicLink() || await fs.realpath(p.base)!==p.base)
      throw Error('Writable location is not a real directory');
    if (loc.path!=='/data/storage') {
      const mounts=await this.mounts();
      if (!mounts.split('\n').some(line=>line.split(' ')[4]?.replace(/\\040/g,' ')===p.base))
        throw Error('Writable location must be explicitly mounted');
    }
    const identity=st.dev+':'+st.ino;
    if(this.identities.has(loc.id) && this.identities.get(loc.id)!==identity)
      throw Error('Writable location mount changed');
    this.identities.set(loc.id,identity);
    await fs.access(p.base,2);
    return p;
  }
  async folder(loc,role) {
    if(role!=='contributions') throw Error('Unknown staging role');
    const p=await this.check(loc), dir=p[role];
    await fs.mkdir(dir,{recursive:true,mode:0o700});
    const st=await fs.lstat(dir);
    if (!st.isDirectory() || st.isSymbolicLink() || await fs.realpath(dir)!==dir)
      throw Error('Invalid managed folder');
    return dir;
  }
  locationFor(dir) { return this.locations().find(l=>!isNative(l)&&within(this.paths(l).base,dir)); }
  // Clean only recognizable interrupted staging files, once per mounted
  // location before its first admission. Complete files and originals are
  // deliberately not inferred to be disposable from missing metadata.
  async recoverLocal(loc,p){
    const key=loc.id+':'+this.identities.get(loc.id)+':'+p.base;
    if(this.localRecovery.has(key))return this.localRecovery.get(key);
    const task=(async()=>{
      for(const [dir,pattern] of [[p.cache,/^[a-f0-9]{64}\.[a-z0-9]+(?:\.[a-f0-9-]{36})?\.part$/],
        [p.contributions,/^[a-f0-9-]{36}\.part$/]]){
        const st=await fs.lstat(dir).catch(e=>{if(e.code==='ENOENT')return null;throw e;});
        if(!st)continue;
        if(!st.isDirectory()||st.isSymbolicLink()||await fs.realpath(dir)!==dir)throw Error('Invalid managed directory');
        for(const name of await fs.readdir(dir)){
          if(!pattern.test(name))continue;
          const file=path.join(dir,name),s=await fs.lstat(file).catch(e=>{if(e.code==='ENOENT')return null;throw e;});
          if(s?.isFile()&&!s.isSymbolicLink())await fs.unlink(file);
        }
      }
    })();
    this.localRecovery.set(key,task);
    try{await task;}catch(e){this.localRecovery.delete(key);throw e;}
  }
  // Capture physical capacity and logical media usage separately. Every
  // caller (admission, reclamation, status, peer advertising) uses the same
  // volume grouping and shared reserve policy.
  async measureLocation(loc) {
    if(!loc.enabled)throw Error('Writable location is disabled');
    if(isNative(loc)) {
      if(!this.remote)throw Error('Native storage is not initialized');
      const tracked=new Set([...this.reservations.values()].filter(r=>r.location===loc.id&&r.remoteFile).map(r=>r.remoteFile));
      const usage=await this.remote.inspect(loc,tracked);
      return {...usage,device:usage.device??volumeKey(loc)};
    }
    const p=await this.check(loc);
    await this.recoverLocal(loc,p);
    const [st,d,replica,cache,contributions,replicaPhysical]=await Promise.all([
      this.stat(p.base),this.statfs(p.base),...([p.replica,p.cache,p.contributions].map(x=>this.measure(x))),this.measurePhysical(p.replica)
    ]);
    return {device:st.dev,capacity:d.blocks*d.bsize,free:d.bavail*d.bsize,
      replica,replicaPhysical,cache,contributions,other:0,used:replica+cache+contributions};
  }
  // Recalculate reservations and effective limits at read time, rather than
  // presenting cached headroom from before another transfer was admitted.
  state(loc) {
    const base={id:loc.id,path:this.label(loc),enabled:loc.enabled,maxBytes:loc.maxBytes,minFreeBytes:loc.minFreeBytes};
    if(!loc.enabled)return {...base,online:false,error:'Disabled'};
    const raw=this.observations.get(loc.id);
    if(!raw||raw.identity!==this.identity(loc))return {...base,online:false,error:'Checking location'};
    if(!raw.online)return {...base,online:false,error:raw.error};
    const peers=this.locations().filter(l=>l.enabled).map(l=>({loc:l,raw:this.observations.get(l.id)}))
      .filter(x=>x.raw?.online&&x.raw.identity===this.identity(x.loc)&&x.raw.device===raw.device);
    const diskReserve=Math.max(loc.minFreeBytes,...peers.map(x=>x.loc.minFreeBytes));
    const physicalFree=Math.min(...peers.map(x=>x.raw.free).filter(Number.isFinite));
    const reservations=[...this.reservations.values()];
    const reserved=reservations.filter(r=>r.location===loc.id).reduce((n,r)=>n+r.bytes-(r.measuredLogical||0),0);
    const diskReserved=reservations.filter(r=>r.device===raw.device).reduce((n,r)=>n+r.bytes-(r.measuredPhysical||0),0);
    const physicalHeadroom=physicalFree-diskReserved-diskReserve;
    const quotaHeadroom=loc.maxBytes-raw.used-reserved;
    const headroom=Math.min(quotaHeadroom,physicalHeadroom);
    const {identity,writeObservations,...usage}=raw;
    return {...usage,...base,free:Number.isFinite(physicalFree)?physicalFree:null,diskReserve,diskReserved,reserved,
      quotaHeadroom,physicalHeadroom:Number.isFinite(physicalHeadroom)?physicalHeadroom:null,
      headroom,available:Math.max(0,headroom)};
  }
  identity(loc){return JSON.stringify([loc.path,loc.remote]);}
  async measureOne(loc){
    if(!loc.enabled)return;
    const identity=this.identity(loc);
    try{
      // Credit only staging bytes already observed on disk before sampling
      // usage/free space. Bytes merely received by a stream are not evidence
      // of allocated disk blocks. Unobservable backends remain conservative.
      const writes=[...this.reservations.values()].filter(r=>r.location===loc.id);
      const processed=writes.map(r=>r.processed||0);
      const progress=await Promise.all(writes.map(async r=>{
        if(!r.file)return [0,0];
        const st=await fs.lstat(r.file).catch(()=>null);
        if(!st?.isFile()||st.isSymbolicLink())return [0,0];
        return [Math.min(r.bytes,st.size),Math.min(r.bytes,st.size,(st.blocks||0)*512)];
      }));
      const usage=await this.measureLocation(loc);
      writes.forEach((r,i)=>{
        let [logical,physical]=progress[i];
        if(r.remoteFile){
          const observed=usage.writeObservations?.get(r.remoteFile);
          logical=observed?.logical||0;physical=observed?.physical||0;
        }else if(r.replicaBaseline!==undefined){
          // A single admitted Kubo writer owns this repository; do not credit
          // more than both processed media and observed repository growth.
          logical=Math.min(processed[i],Math.max(0,usage.replica-r.replicaBaseline));
          physical=Math.min(processed[i],Math.max(0,usage.replicaPhysical-r.replicaPhysicalBaseline));
        }
        r.measuredLogical=Math.min(r.bytes,logical);
        r.measuredPhysical=Math.min(r.bytes,physical);
      });
      this.observations.set(loc.id,{...usage,online:true,identity,measuredAt:Date.now()});
    }catch(e){this.observations.set(loc.id,{online:false,identity,error:e.message});}
  }
  async refreshLocations(){
    const locations=this.locations();
    // At most one full sampling pass at a time. No parallel scans on every UI poll.
    if(this.sampling)return this.sampling;
    this.sampling=(async()=>{
      // A contribution destination is outside the managed byte limit, but
      // its observed staged bytes must reduce the physical reservation.
      await Promise.all([...this.reservations.values()].filter(r=>r.observe).map(async r=>{
        try{r.measuredPhysical=Math.min(r.bytes,Math.max(0,await r.observe()||0));}
        catch{r.measuredPhysical=0;}
      }));
      await Promise.all(locations.filter(l=>l.enabled).map(l=>this.measureOne(l)));
    })().finally(()=>{this.sampling=null;});
    await this.sampling;
    return this.status();
  }
  async inspectLocation(loc) {
    await this.measureOne(loc);
    const s=this.state(loc);
    if(!s.online)throw Error(s.error);
    return s;
  }
  async sample(loc) {
    await this.measureOne(loc);
    return this.state(loc);
  }
  // Internal application files (extractor updates, control databases) are
  // not media and must not be charged against a media location's byte limit.
  // They still share its physical-disk reserve where applicable.
  reserve(dir,bytes,minimum=0) {
    if(!within(this.data,dir)||!Number.isFinite(bytes)||bytes<0||!Number.isFinite(minimum)||minimum<0)
      return Promise.reject(Error('Invalid application storage reservation'));
    const job=this.tail.then(async()=>{
      await this.refreshLocations();
      const disk=await this.inspect(dir);
      const reserve=Math.max(minimum,...this.status().filter(s=>s.online&&s.device===disk.device).map(s=>s.diskReserve));
      if(disk.free<bytes+reserve)throw Error('Insufficient application disk space');
      const token=Symbol();
      this.reservations.set(token,{device:disk.device,bytes});
      return ()=>this.reservations.delete(token);
    });
    this.tail=job.catch(()=>{});
    return job;
  }
  // Approved originals do not consume managed quota. Their temporary
  // destination writes still compete for physical space on shared devices.
  async reservePublication(inspect,size,{signal,observe}={}){
    if(!Number.isSafeInteger(size)||size<=0)throw Error('Invalid contribution destination size');
    const bytes=size+4096;
    const unhold=await this.scheduler.yieldSpeculative();
    try{return await this.serializeAdmission(async()=>{
      signal?.throwIfAborted();
      let disk,peers,minimum,remaining;
      const enough=async()=>{
        await this.refreshLocations();
        disk=await inspect();
        if(!Number.isSafeInteger(disk.free)||disk.device===undefined||disk.device===null)
          throw Error('Contribution destination capacity is unavailable');
        peers=this.locations().filter(l=>l.enabled&&this.state(l).online&&this.state(l).device===disk.device);
        minimum=Math.max(0,...peers.map(l=>this.state(l).diskReserve));
        remaining=[...this.reservations.values()].filter(r=>r.device===disk.device)
          .reduce((n,r)=>n+r.bytes-(r.measuredPhysical||0),0);
        const observedFree=Math.min(disk.free,...peers.map(l=>this.state(l).free).filter(Number.isFinite));
        return observedFree-remaining-minimum>=bytes;
      };
      if(!await enough()){
        for(const loc of peers){if(await enough())break;await this.reclaimRetired(loc,enough);}
        for(const loc of peers){if(await enough())break;await this.reclaimReplicas?.(loc,bytes,{enough,foreground:true});}
      }
      if(!await enough())throw Error('Insufficient free space at contribution destination after physical reserve and active writes');
      signal?.throwIfAborted();
      const token=Symbol(),r={device:disk.device,bytes,observe};
      this.reservations.set(token,r);
      return {minimum:minimum+remaining,release:()=>this.reservations.delete(token)};
    });}finally{unhold();}
  }
  allocationError(s,bytes){
    const details=s.online
      ? {location:s.id,requested:bytes,available:s.available,quotaHeadroom:s.quotaHeadroom,
        physicalHeadroom:s.physicalHeadroom,reserved:s.reserved,diskReserved:s.diskReserved,
        contributions:s.contributions,replica:s.replica}
      : {location:s.id,requested:bytes,error:s.error};
    const reason=!s.online?'offline location':s.quotaHeadroom<bytes
      ? (s.reserved>0?'allocation or active reservations':'allocation or retained/protected bytes')
      : (s.diskReserved>0?'physical reserve or active reservations':'physical reserve');
    const error=Error('Insufficient available writable storage ('+reason+'): '+JSON.stringify(details));
    error.details={...details,reason};
    return error;
  }
  reserveLocation(loc,bytes,extra=0,{reclaim=false,foreground=true,signal,mutation=false}={}) {
    if (!Number.isSafeInteger(bytes)||bytes<0||!Number.isFinite(extra)||extra<0)
      return Promise.reject(Error('Invalid storage reservation'));
    return this.serializeAdmission(async()=>{
      signal?.throwIfAborted();
      await this.refreshLocations();
      let s=this.state(loc);
      if(s.online&&s.headroom<bytes+extra&&reclaim){
        await this.reclaimLocation(loc,bytes+extra,{foreground});
        await this.refreshLocations();
        s=this.state(loc);
      }
      if(!s.online||s.headroom<bytes+extra)throw this.allocationError(s,bytes+extra);
      signal?.throwIfAborted();
      if(mutation&&this.mutatingRepos.has(loc.id))throw Error('Repository already has an active writer');
      const token=Symbol(),r={device:s.device,location:loc.id,bytes};
      if(mutation&&!isNative(loc)){
        r.replicaBaseline=s.replica;r.replicaPhysicalBaseline=s.replicaPhysical;
      }
      this.reservations.set(token,r);
      if(mutation)this.mutatingRepos.add(loc.id);
      const release=()=>{if(this.reservations.delete(token)&&mutation)this.mutatingRepos.delete(loc.id);};
      release.trackFile=file=>{
        if(isNative(loc)||!within(this.paths(loc).contributions,file))
          throw Error('Invalid reservation staging path');
        r.file=file;
      };
      release.trackProgress=bytes=>{r.processed=Math.max(r.processed||0,Math.min(r.bytes,bytes));};
      release.trackRemote=file=>{if(!isNative(loc))throw Error('Not native storage');r.remoteFile=file;};
      return release;
    });
  }
  makeRoom(loc,size,options={}){
    return this.serializeAdmission(()=>this.reclaimLocation(loc,size,options));
  }
  // One-way cleanup of disposable files from the retired playback cache.
  // No legacy source lookup or write path remains. Never infer ownership
  // of arbitrary files or touch the attached media folders.
  async reclaimRetired(loc,enough){
    if(!(this.state(loc).cache>0))return;
    if(this.native(loc)){
      for(const row of this.remote.rows(loc,'cache')){
        if(await enough())return;
        const release=this.beginRemoval(this.remote.url(row));
        if(!release)continue;
        try{
          if(!this.remote.active.has(row.id))await this.remote.remove(row);
        }finally{release();}
      }
      return;
    }
    const dir=(await this.check(loc)).cache;
    const st=await fs.lstat(dir).catch(e=>{if(e.code==='ENOENT')return null;throw e;});
    if(!st)return;
    if(!st.isDirectory()||st.isSymbolicLink()||await fs.realpath(dir)!==dir)
      throw Error('Invalid retired cache directory');
    for(const name of await fs.readdir(dir)){
      if(!/^[a-f0-9]{64}\.(mp4|mkv|webm|avi|mov|m4v|mpg|mpeg|ts|flv|wmv|ogv|mp3|flac|wav|ogg|opus|m4a|aac)$/.test(name))continue;
      if(await enough())return;
      const file=path.join(dir,name),release=this.beginRemoval(file);
      if(!release)continue;
      try{
        const st=await fs.lstat(file).catch(e=>{if(e.code==='ENOENT')return null;throw e;});
        if(st?.isFile()&&!st.isSymbolicLink())await fs.unlink(file);
      }finally{release();}
    }
  }
  async reclaimLocation(loc,size,{foreground=false}={}){
    let target=await this.inspectLocation(loc);
    if(target.headroom>=size)return;
    const siblings=this.locations().filter(l=>l.enabled&&l.id!==loc.id&&this.state(l).online&&this.state(l).device===target.device);
    const refresh=async()=>{await this.refreshLocations();target=this.state(loc);if(!target.online)throw Error(target.error);return target;};
    const enough=async()=>(await refresh()).headroom>=size;
    const physicalEnough=async()=>{const s=await refresh();return s.physicalHeadroom===null||s.physicalHeadroom>=size;};
    // First consume disposable cache, then ordinary verified replicas. Siblings can relieve physical pressure but not this folder's
    // configured byte limit.
    await this.reclaimRetired(loc,enough);
    for(const other of siblings){
      if(await physicalEnough())break;
      await this.reclaimRetired(other,physicalEnough);
    }
    if(await enough())return;
    await this.reclaimReplicas?.(loc,size,{enough,foreground});
    for(const other of siblings){
      if(await physicalEnough())break;
      await this.reclaimReplicas?.(other,size,{enough:physicalEnough,foreground});
    }
  }
  async allocate(role,size,{exclude=new Set(),eligible=null,foreground=true,priority,signal,extra=()=>0}={}) {
    if(!['replica','contributions'].includes(role))throw Error('Unknown storage role');
    signal?.throwIfAborted();
    const configured=this.locations().filter(l=>l.enabled&&!exclude.has(l.id));
    const enabled=configured.filter(l=>!eligible||eligible.has(l.id));
    await this.refreshLocations();
    const states=enabled.map(l=>this.state(l));
    const state=l=>states.find(s=>s.id===l.id);
    const candidates=enabled.filter(l=>state(l)?.online).sort((a,b)=>state(b).available-state(a).available);
    const failure=(e,loc)=>({location:loc.id,label:this.label(loc),reason:e.details?.reason||e.message,
      ...(e.details&&typeof e.details==='object'&&!Array.isArray(e.details)?{...e.details}:{}),message:e.message});
    const failures=new Map(states.filter(s=>!s.online).map(s=>[s.id,failure(this.allocationError(s,size),enabled.find(l=>l.id===s.id))]));
    // Enabled physical locations may have a failed or initializing
    // repository. Preserve that reason instead of showing an empty list.
    for(const loc of configured.filter(l=>eligible&&!eligible.has(l.id))){
      const state=this.state(loc);
      const reason=state.online?'Media repository unavailable':state.error||'Storage location unavailable';
      failures.set(loc.id,{location:loc.id,label:this.label(loc),reason,message:reason});
    }
    for(let pass=0;pass<2;pass++) {
      const unhold=pass&&role==='contributions'?await this.scheduler.yieldSpeculative():null;
      try { for(const loc of candidates) {
      try {
        const dir=isNative(loc)||role==='replica'?null:await this.folder(loc,role);
        signal?.throwIfAborted();
        const release=await this.reserveLocation(loc,size,extra(loc),{reclaim:!!pass,foreground:priority?priorityRank[priority]>priorityRank.prefetch:foreground,signal,mutation:role==='replica'});
        this.lastAllocationError=null;
        return {loc,dir,release};
      } catch(e) { signal?.throwIfAborted();failures.set(loc.id,failure(e,loc)); }
      }} finally {unhold?.();}
    }
    const error=Error('No writable location has room for '+(size/1e6).toFixed(1)+' MB: '+([...failures.values()].map(x=>x.message).join('; ')||'no eligible enabled location'));
    error.details=[...failures.values()];
    this.lastAllocationError={at:Date.now(),requested:size,role,message:error.message,locations:error.details};
    throw error;
  }
  tick() {
    if(this.pending||Date.now()-this.lastSample<15000) return this.pending;
    this.lastSample=Date.now();
    this.pending=(async()=>{
      await this.refreshLocations();
      for(const loc of this.locations().filter(l=>l.enabled)) {
        const s=this.state(loc);
        if(s.online&&s.headroom<0)await this.makeRoom(loc,0);
      }
    })().then(()=>{this.error=null;}).catch(e=>{this.error=e.message;}).finally(()=>{this.pending=null;});
    return this.pending;
  }
  status() {return this.locations().map(loc=>this.state(loc));}
  // A single operator snapshot; never hash originals, run GC or measure
  // again just because a browser polls status.
  operatorStatus(estimates){
    return {...storageOverview(this.status(),estimates),jobs:this.scheduler.status(),
      lastFailure:this.lastAllocationError||null,error:this.error||null};
  }
}
