// Leases on media being read, and room for application and library writes.
// The cache itself is Kubo's repository in the cache location (network.mjs):
// its allocation is Kubo's StorageMax and its free-space reserve protects the
// drive it is on, which every write here respects too.
import path from 'node:path';
import { StoragePressure } from './pressure.mjs';
import { cacheLocation } from '../config.mjs';
const within = (a,b) => a === b || b.startsWith(a + '/');

export class MediaStorage extends StoragePressure {
  constructor(store,data,options={}) {
    super(options);
    Object.assign(this,{store,data:path.resolve(data),leases:new Map(),removing:new Set(),accessed:new Map(),
      libraryChanges:new Set()});
  }
  // Lease and removal transitions are synchronous: no await may intervene
  // between deciding that a copy is idle and excluding new readers.
  beginLibraryChange(root, relative) {
    const base = path.join(root.path,relative);
    const overlaps = key => within(base,key);
    for (const key of this.leases.keys()) {
      if (overlaps(key)) throw Error('Media is in use. Retry after playback or transfer ends.');
    }
    this.libraryChanges.add(overlaps);
    return () => this.libraryChanges.delete(overlaps);
  }
  acquireLease(key) {
    for (const overlaps of this.libraryChanges) {
      if (overlaps(key)) throw Error('Library file is being changed. Retry after the scan.');
    }
    if(this.removing.has(key))throw Error('Media is being reclaimed; retry preparation');
    this.leases.set(key,(this.leases.get(key)||0)+1);
    this.accessed.set(key,Date.now());
    let released=false;
    return ()=>{
      if(released)return;
      released=true;
      const count=this.leases.get(key)-1;
      if(count)this.leases.set(key,count);
      else this.leases.delete(key);
    };
  }
  leased(key){return this.leases.has(key);}
  beginRemoval(key){
    if(this.leased(key)||this.removing.has(key))return null;
    this.removing.add(key);
    return ()=>{this.removing.delete(key);this.accessed.delete(key);};
  }
  location() { return cacheLocation(this.store.config()); }
  // The cache's drive and its free-space reserve, or null when it is not reachable.
  async cacheDisk() {
    const loc=this.location();
    try { return {device:(await this.stat(loc.path==='/data/storage'?this.data:loc.path)).dev,minimum:loc.minFreeBytes}; }
    catch { return null; }
  }
  // Application files (extractor updates) under the data folder.
  reserve(dir,bytes,minimum=0) {
    if(!within(this.data,dir))return Promise.reject(Error('Invalid application storage reservation'));
    return this.cacheDisk().then(cache=>super.reserve(dir,bytes,
      Math.max(minimum,cache&&cache.device===this.dataDevice?cache.minimum:0)));
  }
  // Room for a library write of size bytes: the destination's free space less
  // writes in progress there and, on the cache's drive, its reserve. On that
  // drive idle cache copies are reclaimed first when needed.
  async reservePublication(inspect,size,{signal,observe}={}){
    if(!Number.isSafeInteger(size)||size<=0)throw Error('Invalid contribution destination size');
    const bytes=size+4096;
    const job=this.tail.then(async()=>{
      signal?.throwIfAborted();
      const cache=await this.cacheDisk();
      let disk,minimum,remaining;
      const enough=async()=>{
        disk=await inspect();
        if(!Number.isSafeInteger(disk.free)||disk.device===undefined||disk.device===null)
          throw Error('Contribution destination capacity is unavailable');
        await Promise.all([...this.reservations.values()].filter(r=>r.observe).map(async r=>{
          try{r.measuredPhysical=Math.min(r.bytes,Math.max(0,await r.observe()||0));}catch{r.measuredPhysical=0;}
        }));
        minimum=cache?.device===disk.device?cache.minimum:0;
        remaining=[...this.reservations.values()].filter(r=>r.device===disk.device)
          .reduce((n,r)=>n+r.bytes-(r.measuredPhysical||0),0);
        return disk.free-remaining-minimum>=bytes;
      };
      if(!await enough()&&minimum)await this.reclaim?.(enough);
      if(!await enough())throw Error('Insufficient free space at contribution destination after physical reserve and active writes');
      signal?.throwIfAborted();
      const token=Symbol();
      this.reservations.set(token,{device:disk.device,bytes,observe});
      return {minimum:minimum+remaining,release:()=>this.reservations.delete(token)};
    });
    this.tail=job.catch(()=>{});
    return job;
  }
}
