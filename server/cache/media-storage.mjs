// The one cache location (PLAN.md 1.4 Sharing item 2): its allocation covers
// all managed media, and its free-space reserve protects the drive it is on.
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { promisify } from 'node:util';
import { StoragePressure } from './pressure.mjs';
import { cacheStatus } from './status.mjs';
import { cacheLocation } from '../config.mjs';
import { assertLocalStorageBoundaries } from '../storage/boundaries.mjs';
import { StorageScheduler,priorityRank } from './scheduler.mjs';
import { RemoteObjects,isNative,nativeLabel,volumeKey } from './remote-objects.mjs';
const exec = promisify(execFile);
const within = (a,b) => a === b || b.startsWith(a + '/');

async function directoryBytes(dir,physical=false) {
  const st = await fs.lstat(dir).catch(e => { if (e.code === 'ENOENT') return null; throw e; });
  if (!st) return 0;
  if (!st.isDirectory() || st.isSymbolicLink()) throw Error('Invalid managed directory');
  // Files renamed or removed during the walk (atomic writes, GC) make du exit 1
  // after still printing the total; only those errors are tolerated.
  const { stdout } = await exec('du', [...(physical?['-s','-B1']:['-sb']), '--', dir], {timeout:30000,maxBuffer:65536})
    .catch(e => e.code === 1 && e.stderr.trim().split('\n').every(l => l.endsWith('No such file or directory')) ? e : Promise.reject(e));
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
      observations:new Map(),identities:new Map(),lastSample:0,
      leases:new Map(),removing:new Set(),accessed:new Map(),scheduler:new StorageScheduler(),mutatingRepos:new Set()});
  }
  // Lease and removal transitions are synchronous: no await may intervene
  // between deciding that a copy is idle and excluding new readers.
  // Preserve the source identity for the lease lifetime, including when a
  // rescan replaces the private URL registered for a network original.
  originalReaders = new Map();
  libraryChanges = new Set();
  beginLibraryChange(root, relative) {
    const base = root.path ? path.join(root.path,relative) : null;
    const overlaps = (key, row) => base ? within(base,key) :
      row?.location === root.id && within(relative,row.key);
    for (const key of this.leases.keys()) {
      if (overlaps(key,this.originalReaders.get(key))) throw Error('Media is in use. Retry after playback or transfer ends.');
    }
    this.libraryChanges.add(overlaps);
    return () => this.libraryChanges.delete(overlaps);
  }
  acquireLease(key) {
    const row = this.remote?.fromUrl?.(key);
    const original = row?.role === 'original' ? row : this.originalReaders.get(key);
    for (const overlaps of this.libraryChanges) {
      if (overlaps(key,original)) throw Error('Library file is being changed. Retry after the scan.');
    }
    if(this.removing.has(key))throw Error('Media is being reclaimed; retry preparation');
    if (original) this.originalReaders.set(key,original);
    this.leases.set(key,(this.leases.get(key)||0)+1);
    this.accessed.set(key,Date.now());
    let released=false;
    return ()=>{
      if(released)return;
      released=true;
      const count=this.leases.get(key)-1;
      if(count)this.leases.set(key,count);
      else { this.leases.delete(key); this.originalReaders.delete(key); }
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
  location() { return cacheLocation(this.store.config()); }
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
    return {base,replica:builtin?path.join(base,'storage'):path.join(base,'.rovertheater2-ipfs')};
  }
  async check(loc) {
    if (!loc?.enabled) throw Error('Writable location is disabled');
    if(isNative(loc))throw Error('Native storage uses objects rather than local paths');
    const p=this.paths(loc), st=await fs.lstat(p.base);
    await assertLocalStorageBoundaries(this.store.config().roots||[],loc,this.data);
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
    const [st,d,replica,replicaPhysical]=await Promise.all([
      this.stat(p.base),this.statfs(p.base),this.measure(p.replica),this.measurePhysical(p.replica)
    ]);
    return {device:st.dev,capacity:d.blocks*d.bsize,free:d.bavail*d.bsize,
      replica,replicaPhysical,other:0,used:replica};
  }
  // Recalculate reservations and effective limits at read time, rather than
  // presenting cached headroom from before another transfer was admitted.
  state(loc) {
    const base={id:loc.id,path:this.label(loc),maxBytes:loc.maxBytes,minFreeBytes:loc.minFreeBytes};
    const raw=this.observations.get(loc.id);
    if(!raw||raw.identity!==this.identity(loc))return {...base,online:false,error:'Checking location'};
    if(!raw.online)return {...base,online:false,error:raw.error};
    const diskReserve=loc.minFreeBytes;
    const physicalFree=Number.isFinite(raw.free)?raw.free:Infinity;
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
    const identity=this.identity(loc);
    try{
      // Credit only staging bytes already observed on disk before sampling
      // usage/free space. Bytes merely received by a stream are not evidence
      // of allocated disk blocks. Unobservable backends remain conservative.
      const writes=[...this.reservations.values()].filter(r=>r.location===loc.id);
      const processed=writes.map(r=>r.processed||0);
      const usage=await this.measureLocation(loc);
      writes.forEach((r,i)=>{
        let logical=0, physical=0;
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
    // At most one full sampling pass at a time. No parallel scans on every UI poll.
    if(this.sampling)return this.sampling;
    this.sampling=(async()=>{
      // A contribution destination is outside the managed byte limit, but
      // its observed staged bytes must reduce the physical reservation.
      await Promise.all([...this.reservations.values()].filter(r=>r.observe).map(async r=>{
        try{r.measuredPhysical=Math.min(r.bytes,Math.max(0,await r.observe()||0));}
        catch{r.measuredPhysical=0;}
      }));
      await this.measureOne(this.location());
    })().finally(()=>{this.sampling=null;});
    await this.sampling;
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
      const s=this.state(this.location());
      const reserve=Math.max(minimum,s.online&&s.device===disk.device?s.diskReserve:0);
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
      // The cache shares the destination's disk when both report one device.
      const loc=this.location();
      let disk,shared,minimum,remaining;
      const enough=async()=>{
        await this.refreshLocations();
        disk=await inspect();
        if(!Number.isSafeInteger(disk.free)||disk.device===undefined||disk.device===null)
          throw Error('Contribution destination capacity is unavailable');
        const s=this.state(loc);
        shared=s.online&&s.device===disk.device;
        minimum=shared?s.diskReserve:0;
        remaining=[...this.reservations.values()].filter(r=>r.device===disk.device)
          .reduce((n,r)=>n+r.bytes-(r.measuredPhysical||0),0);
        const observedFree=shared&&Number.isFinite(s.free)?Math.min(disk.free,s.free):disk.free;
        return observedFree-remaining-minimum>=bytes;
      };
      if(!await enough()&&shared)await this.reclaimReplicas?.(loc,bytes,{enough,foreground:true});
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
        replica:s.replica}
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
      release.trackProgress=bytes=>{r.processed=Math.max(r.processed||0,Math.min(r.bytes,bytes));};
      release.trackRemote=file=>{if(!isNative(loc))throw Error('Not native storage');r.remoteFile=file;};
      return release;
    });
  }
  makeRoom(loc,size,options={}){
    return this.serializeAdmission(()=>this.reclaimLocation(loc,size,options));
  }
  // Only verified, owned cache copies are candidates for reclamation.
  async reclaimLocation(loc,size,{foreground=false}={}){
    const enough=async()=>{
      await this.refreshLocations();
      const s=this.state(loc);
      if(!s.online)throw Error(s.error);
      return s.headroom>=size;
    };
    if(!await enough())await this.reclaimReplicas?.(loc,size,{enough,foreground});
  }
  // Reserve room in the cache for one copy, reclaiming idle copies if needed.
  // A copy written into the repository is its one writer; a file kept beside
  // it (mutation false) only takes the room.
  async allocate(size,{foreground=true,priority,signal,extra=()=>0,mutation=true}={}) {
    const loc=this.location();
    foreground=priority?priorityRank[priority]>priorityRank.prefetch:foreground;
    signal?.throwIfAborted();
    let error;
    for(const reclaim of [false,true]){
      try{
        const release=await this.reserveLocation(loc,size,extra(loc),{reclaim,foreground,signal,mutation});
        this.lastAllocationError=null;
        return {loc,release};
      }catch(e){signal?.throwIfAborted();error=e;}
    }
    const failure=Error('The cache has no room for '+(size/1e6).toFixed(1)+' MB: '+error.message);
    failure.details=error.details;
    this.lastAllocationError={at:Date.now(),requested:size,message:failure.message,details:error.details||null};
    throw failure;
  }
  tick() {
    if(this.pending||Date.now()-this.lastSample<15000) return this.pending;
    this.lastSample=Date.now();
    this.pending=(async()=>{
      await this.refreshLocations();
      const loc=this.location();
      if(this.state(loc).online&&this.state(loc).headroom<0)await this.makeRoom(loc,0);
    })().then(()=>{this.error=null;}).catch(e=>{this.error=e.message;}).finally(()=>{this.pending=null;});
    return this.pending;
  }
  // A single operator snapshot; never hash originals, run GC or measure
  // again just because a browser polls status.
  operatorStatus(estimates){
    return {cache:cacheStatus(this.state(this.location()),estimates),jobs:this.scheduler.status(),recentTransfers:this.scheduler.history,
      lastFailure:this.lastAllocationError||null,error:this.error||null};
  }
}
