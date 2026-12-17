// Source discovery/indexing and disposable playback caching. Storage admission and usage are owned by MediaStorage; host originals are opened directly.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { validateShare, relativePath, validateRemote, remoteIdentity, remoteName, runRemote, readRemote } from './remote-storage.mjs';
const exec = promisify(execFile),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const extensions = new Set(
  'mp4 mkv webm avi mov m4v mpg mpeg ts flv wmv ogv mp3 flac wav ogg opus m4a aac'.split(' '),
);
export { validateShare, relativePath } from './remote-storage.mjs';
export class Nas {
  // Maintain one download queue and track in-use paths that must not be evicted.
  constructor(
    store,
    dir,
    { runner = exec, discoveryFile = '/run/rt-discovery/servers.json' } = {},
  ) {
    Object.assign(this, {
      store,
      dir: path.join(dir, 'nas-cache'),
      runner,
      discoveryFile,
      active: null,
      protected: new Set(),
      leases: new Set(),
      recent: new Map(),
      error: null,
    });
  }
  // Read the LAN discovery sidecar's recent results rather than scanning the entire subnet.
  async discover() {
    try {
      const d = JSON.parse(await fs.readFile(this.discoveryFile, 'utf8'));
      if (Date.now() - d.updated > 120000)
        throw Error('LAN discovery service has not updated recently');
      return d;
    } catch (e) {
      return { servers: [], error: e.message };
    }
  }
  // Run rclone with an in-memory SMB configuration and bounded execution/output. Redact credentials from errors.
  async smb(input,args,options={}) {
    return runRemote({protocol:'smb',...validateShare(input)},args,this.runner,options);
  }
  // Build rclone's share-relative name from validated components.
  remote(s, rel = '') {
    return 'rt2:' + [s.share, s.folder, relativePath(rel)].filter(Boolean).join('/');
  }
  // Return directories only for the interactive storage picker.
  async browse(input) {
    const native = input.protocol && input.protocol !== 'smb';
    const s = native ? validateRemote(input) : validateShare(input);
    const rows = JSON.parse(native
      ? await runRemote(s, ['lsjson', '--dirs-only', remoteName(s)], this.runner)
      : await this.smb(s, ['lsjson', '--dirs-only', this.remote(s)]));
    if (!Array.isArray(rows)) throw Error('Invalid storage listing');
    return rows
      .filter((x) => x.IsDir && typeof x.Name === 'string')
      .map((x) => ({ name: x.Name }))
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, 2000);
  }
  // Index supported nonempty media, recording size, modification time and a versioned source path.
  async scan(root) {
    const native = root.type === 'remote';
    const s = native ? validateRemote(root.remote) : validateShare(root.smb);
    const target = native ? remoteName(s) : this.remote(s);
    const run = (args, options) => native ? runRemote(s, args, this.runner, options) : this.smb(s, args, options);
    const files = JSON.parse(await run(['lsjson', '--recursive', '--files-only', target], { timeout: 180000 }));
    if (!Array.isArray(files)) throw Error('Invalid storage listing');
    const rows = [];
    for (const x of files) {
      if (
        x.IsDir ||
        !Number.isSafeInteger(x.Size) ||
        x.Size <= 0 ||
        typeof x.Path !== 'string' ||
        !extensions.has(path.extname(x.Path).slice(1).toLowerCase())
      )
        continue;
      const rel = relativePath(x.Path),
        source = native ? remoteIdentity(s) : createHash('sha256')
          .update(JSON.stringify([s.host, s.share, s.folder, s.user, s.domain]))
          .digest('hex')
          .slice(0, 16);
      if (rel)
        rows.push({
          relative: rel,
          path: 'nas:' + root.id + '/' + source + '/' + rel,
          size: x.Size,
          mtime: Date.parse(x.ModTime) || 0,
        });
    }
    let capacity = null,
      free = null;
    try {
      const d = JSON.parse(
        await run(['about', '--json', target], { timeout: 10000 }),
      );
      capacity = d.total ?? null;
      free = d.free ?? null;
    } catch {}
    return { rows, capacity, free };
  }
  // Use source identity, size and modification time so changed originals cannot reuse stale cache entries.
  cacheKey(item) {
    return (
      createHash('sha256')
        .update(item.path + '\0' + item.size + '\0' + item.mtime)
        .digest('hex') + path.extname(item.relative).toLowerCase()
    );
  }
  // The storage manager handles recovery on each configured location.
  async init() {
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
  }
  // Verify the configured SMB source still matches the indexed row and deduplicate concurrent requests.
  async ensure(item, signal, progress = () => {}, intent='playback', context=null) {
    signal?.throwIfAborted();
    const root = this.store
      .config()
      .roots.find((r) => r.id === item.root_id && r.enabled && ['smb', 'remote'].includes(r.type));
    if (!root) throw Error('Network media source disabled');
    const key = this.cacheKey(item);
    const source = root.type === 'remote' ? remoteIdentity(root.remote) : createHash('sha256')
      .update(
        JSON.stringify([
          root.smb.host,
          root.smb.share,
          root.smb.folder,
          root.smb.user,
          root.smb.domain,
        ]),
      )
      .digest('hex')
      .slice(0, 16);
    if (!item.path.startsWith('nas:' + root.id + '/' + source + '/'))
      throw Error('Network media source changed; rescan library');
    if(root.type==='remote'&&root.remote.protocol==='host'){
      if(!this.storage?.remote)throw Error('Local storage service unavailable');
      progress({stage:'Opening mounted source'});
      return this.storage.remote.original(root,item);
    }
    return this.obtain(root,item,null,signal,progress,intent,context);
  }
  async ensureRemote(item, fetcher, signal, progress = () => {}, intent='playback') {
    return this.obtain(null,item,fetcher,signal,progress,intent,null);
  }
  obtain(root,item,fetcher,signal,progress,intent,context){
    signal?.throwIfAborted();
    if(!this.storage)throw Error('Storage manager unavailable');
    // An import already owns the installation's writer slot. Its source
    // preparation uses that same cancellation context, never a nested queue.
    if(context)return this.download(root,item,fetcher,context);
    const key='cache:'+this.cacheKey(item);
    return this.storage.scheduler.submit(key,intent,ctx=>this.download(root,item,fetcher,ctx),{signal,progress});
  }
  // All cache transfers use a reopenable source stream and the same storage
  // allocator. A failing destination can be skipped without losing the request.
  async download(root,item,fetcher,context={priority:'playback',report:()=>{}}) {
    if(!this.storage)throw Error('Storage manager unavailable');
    const {signal}=context;
    signal?.throwIfAborted();
    if(this.active)throw Error('Concurrent cache writer outside storage scheduler');
    const key=this.cacheKey(item);
    this.active={key,name:item.relative,size:item.size,started:Date.now(),path:null,stage:'Checking media cache'};
    const active=this.active;
    const report=()=>context.report?.({stage:active.stage,bytes:active.bytes,total:active.size,started:active.started});
    report();
    const open=()=>fetcher?fetcher.open(signal):readRemote(root.type==='remote'?root.remote:{protocol:'smb',...root.smb},item.relative,{signal});
    const tried=new Set();
    let failure;
    try{
      for(const loc of this.storage.locations().filter(l=>l.enabled)){
        signal?.throwIfAborted();
        try{
          if(this.storage.native(loc)){
            const row=await this.storage.remote.find(loc,'cache',key,item.size);
            if(row){const url=this.storage.remote.url(row);this.recent.set(url,Date.now()+5000);this.error=null;return url;}
          }else{
            const p=await this.storage.check(loc),hit=path.join(p.cache,key);
            const st=await fs.lstat(hit);
            if(st.isFile()&&!st.isSymbolicLink()&&st.size===item.size){
              await fs.utimes(hit,new Date(),new Date());
              this.recent.set(hit,Date.now()+5000);this.error=null;return hit;
            }
          }
        }catch(e){signal?.throwIfAborted();}
      }
      while(true){
        signal?.throwIfAborted();
        let allocation;
        try{allocation=await this.storage.allocate('cache',item.size,{exclude:tried,priority:context.priority,signal});}
        catch(e){signal?.throwIfAborted();throw failure||e;}
        const {loc,dir,release}=allocation;
        tried.add(loc.id);
        let tmp,source;
        try{
          active.stage='Connecting to source';
          active.bytes=undefined;report();
          source=await open();
          signal?.throwIfAborted();
          active.stage='Downloading media';
          active.started=Date.now();
          active.bytes=0;
          const upstream=source;
          const counter=new Transform({transform(chunk,_,cb){active.bytes+=chunk.length;report();cb(null,chunk);}});
          upstream.once('error',e=>counter.destroy(e));
          counter.once('close',()=>upstream.destroy());
          source=upstream.pipe(counter);
          let result;
          if(this.storage.native(loc)){
            const row=await this.storage.remote.put(loc,'cache',key,source,item.size,null,signal,release.trackRemote);
            result=this.storage.remote.url(row);
          }else{
            const dest=path.join(dir,key);
            tmp=dest+'.'+randomUUID()+'.part';
            release.trackFile?.(tmp);
            this.active.path=dest;
            let n=0;
            await pipeline(source,new Transform({transform(chunk,_,cb){
              n+=chunk.length;cb(n>item.size?Error('Source grew during download'):null,chunk);
            }}),createWriteStream(tmp,{flags:'wx',mode:0o600}),{signal});
            if(n!==item.size)throw Error('Source changed during download; rescan library');
            active.stage='Finalizing cached media';report();
            signal?.throwIfAborted();
            await fs.rename(tmp,dest);
            release.trackFile?.(dest);
            result=dest;
          }
          this.recent.set(result,Date.now()+5000);
          this.error=null;
          return result;
        }catch(e){
          failure=e;
          source?.destroy?.();
          signal?.throwIfAborted();
        }finally{
          if(tmp)await fs.unlink(tmp).catch(()=>{});
          release();
        }
      }
    }catch(e){this.error=e.message;throw e;}
    finally{this.active=null;}
  }
  isProtected(file) {
    const now = Date.now();
    for (const [p, until] of this.recent) if (until <= now) this.recent.delete(p);
    return this.protected.has(file) || this.storage?.leased?.(file) || this.leases.has(file) || this.recent.has(file) ||
      this.active?.path===file || this.liveProtection?.().has(file);
  }
  // Enumerate only cache entries owned by this subsystem. Never remove originals.
  async evict(loc, required, {enough=async()=>(await this.storage.inspectLocation(loc)).headroom>=required}={}) {
    if (!this.storage) return;
    if(this.storage.native(loc)){
      for(const row of this.storage.remote.rows(loc,'cache')){
        if(await enough())break;
        if(this.isProtected(this.storage.remote.url(row))||this.active?.key===row.key||this.storage.remote.active.has(row.id))continue;
        const release=this.storage.beginRemoval(this.storage.remote.url(row));
        if(!release)continue;
        try{await this.storage.remote.remove(row);}finally{release();}
      }
      return;
    }
    const p = await this.storage.check(loc);
    const files = await this.cacheFiles(p.cache);
    for (const f of files.sort((a,b) => a.mtime - b.mtime)) {
      if (await enough()) break;
      if (this.isProtected(f.p)) continue;
      const release=this.storage.beginRemoval(f.p);
      if(!release)continue;
      try{await fs.unlink(f.p).catch((e) => { if (e.code !== 'ENOENT') throw e; });}finally{release();}
    }
  }
  async cacheFiles(dir = this.dir) {
    const files = [];
    const names = await fs.readdir(dir).catch((e) => { if (e.code === 'ENOENT') return []; throw e; });
    for (const name of names) {
      if (!/^[a-f0-9]{64}\.[a-z0-9]+$/.test(name)) continue;
      const p = path.join(dir, name);
      const s = await fs.lstat(p).catch(() => null);
      if (s?.isFile() && !s.isSymbolicLink()) files.push({ p, size: s.size, mtime: s.mtimeMs });
    }
    return files;
  }
  // Report active transfer, number of shared download jobs and the last cache error.
  status() {
    return {
      active: this.active
        ? { name: this.active.name, size: this.active.size, started: this.active.started }
        : null,
      pending: [...(this.storage?.scheduler?.jobs.keys()||[])].filter(k=>k.startsWith('cache:')).length,
      error: this.error,
    };
  }
}
