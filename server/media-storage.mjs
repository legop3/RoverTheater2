// A location budget covers all managed media. The physical-device reservation
// also protects other locations sharing a filesystem.
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { promisify } from 'node:util';
import { StoragePressure } from './storage-pressure.mjs';
import { RemoteObjects,isNative,nativeLabel,volumeKey } from './remote-objects.mjs';
const exec = promisify(execFile);
const within = (a,b) => a === b || b.startsWith(a + '/');

async function directoryBytes(dir) {
  const st = await fs.lstat(dir).catch(e => { if (e.code === 'ENOENT') return null; throw e; });
  if (!st) return 0;
  if (!st.isDirectory() || st.isSymbolicLink()) throw Error('Invalid managed directory');
  const { stdout } = await exec('du', ['-sb', '--', dir], {timeout:30000,maxBuffer:65536});
  const n = Number(stdout.split(/\s+/)[0]);
  if (!Number.isSafeInteger(n) || n < 0) throw Error('Cannot measure storage usage');
  return n;
}
export class MediaStorage extends StoragePressure {
  constructor(store,data,options={}) {
    super(options);
    Object.assign(this,{store,data:path.resolve(data),measure:options.measure || directoryBytes,
      mounts:options.mounts || (()=>fs.readFile('/proc/self/mountinfo','utf8')),
      observations:new Map(),identities:new Map(),lastSample:0});
  }
  locations() { return this.store.config().storage; }
  native(loc){return isNative(loc);}
  label(loc){return isNative(loc)?nativeLabel(loc):loc.path;}
  async listen(port){this.remote=new RemoteObjects(this.store);await this.remote.listen(port);}
  close(){this.remote?.close();}
  async openPrepared(file){const row=this.remote?.fromUrl(file);return row?this.remote.open(row):createReadStream(file);}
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
    if(!['cache','contributions'].includes(role)) throw Error('Unknown storage role');
    const p=await this.check(loc), dir=p[role];
    await fs.mkdir(dir,{recursive:true,mode:0o700});
    const st=await fs.lstat(dir);
    if (!st.isDirectory() || st.isSymbolicLink() || await fs.realpath(dir)!==dir)
      throw Error('Invalid managed folder');
    return dir;
  }
  locationFor(dir) { return this.locations().find(l=>!isNative(l)&&within(this.paths(l).base,dir)); }
  async inspectLocation(loc) {
    if(!loc.enabled)throw Error('Writable location is disabled');
    if(isNative(loc)) {
      if(!this.remote)throw Error('Native storage is not initialized');
      const usage=await this.remote.inspect(loc), device=usage.device??volumeKey(loc);
      const reservations=[...this.reservations.values()];
      const reserved=reservations.filter(r=>r.location===loc.id).reduce((n,r)=>n+r.bytes,0);
      const diskReserved=reservations.filter(r=>r.device===device).reduce((n,r)=>n+r.bytes,0);
      const physical=usage.free===null?Infinity:usage.free-diskReserved-loc.minFreeBytes;
      const headroom=Math.min(loc.maxBytes-usage.used-reserved,physical);
      const result={...usage,device,id:loc.id,path:this.label(loc),online:true,reserved,headroom,available:Math.max(0,headroom),maxBytes:loc.maxBytes,minFreeBytes:loc.minFreeBytes};
      this.observations.set(loc.id,result);return result;
    }
    const p=await this.check(loc), disk=await this.inspect(p.base), d=await this.statfs(p.base);
    const [replica,cache,contributions]=await Promise.all([p.replica,p.cache,p.contributions].map(x=>this.measure(x)));
    const used=replica+cache+contributions;
    const reserved=[...this.reservations.values()].filter(r=>r.location===loc.id).reduce((n,r)=>n+r.bytes,0);
    const headroom=Math.min(loc.maxBytes-used-reserved,disk.free-loc.minFreeBytes);
    const result={id:loc.id,path:loc.path,online:true,used,replica,cache,contributions,reserved,
      capacity:d.blocks*d.bsize,free:disk.physical,available:Math.max(0,headroom),headroom,
      maxBytes:loc.maxBytes,minFreeBytes:loc.minFreeBytes};
    this.observations.set(loc.id,result);
    return result;
  }
  async sample(loc) {
    try { return await this.inspectLocation(loc); }
    catch(e) { const s={id:loc.id,path:this.label(loc),online:false,error:e.message}; this.observations.set(loc.id,s); return s; }
  }
  reserve(dir,bytes,extra=0) {
    const loc=this.locationFor(dir);
    if(!loc)return within(this.data,dir)?super.reserve(dir,bytes,extra):Promise.reject(Error('No writable location for path'));
    return this.reserveLocation(loc,bytes,extra);
  }
  reserveLocation(loc,bytes,extra=0) {
    if (!Number.isSafeInteger(bytes)||bytes<0||!Number.isFinite(extra)||extra<0)
      return Promise.reject(Error('Invalid storage reservation'));
    const job=this.tail.then(async()=>{
      const s=await this.inspectLocation(loc);
      if(s.headroom<bytes+extra) throw Error('Insufficient available writable storage');
      const device=isNative(loc)?s.device:(await this.stat(this.paths(loc).base)).dev, token=Symbol();
      this.reservations.set(token,{device,location:loc.id,bytes});
      return ()=>this.reservations.delete(token);
    });
    this.tail=job.catch(()=>{});
    return job;
  }
  async allocate(role,size) {
    const enabled=this.locations().filter(l=>l.enabled);
    const states=await Promise.all(enabled.map(l=>this.sample(l)));
    const state=l=>states.find(s=>s.id===l.id);
    const candidates=enabled.filter(l=>state(l)?.online).sort((a,b)=>state(b).available-state(a).available);
    for(let pass=0;pass<2;pass++) for(const loc of candidates) {
      try {
        if(pass) {
          await this.reclaimCache?.(loc,size);
          if((await this.inspectLocation(loc)).headroom<size) await this.reclaimReplicas?.(loc,size);
        }
        const dir=isNative(loc)?null:await this.folder(loc,role), release=await this.reserveLocation(loc,size);
        return {loc,dir,release};
      } catch(e) { this.lastAllocationError=e.message; }
    }
    throw Error('No writable location has room for '+(size/1e6).toFixed(1)+' MB after reclaiming disposable media. Check Storage.');
  }
  tick() {
    if(this.pending||Date.now()-this.lastSample<15000) return this.pending;
    this.lastSample=Date.now();
    this.pending=(async()=>{
      for(const loc of this.locations()) {
        const s=await this.sample(loc);
        if(s.online&&s.headroom<0) {
          await this.reclaimCache?.(loc,0);
          const after=await this.sample(loc);
          if(after.online&&after.headroom<0)await this.reclaimReplicas?.(loc,1);
        }
      }
    })().catch(e=>{this.error=e.message;}).finally(()=>{this.pending=null;});
    return this.pending;
  }
  status() {return this.locations().map(loc=>this.observations.get(loc.id)||{id:loc.id,path:this.label(loc),online:false,error:'Checking location'});}
}
