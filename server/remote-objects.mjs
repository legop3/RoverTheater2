// Native writable storage stores whole immutable objects, not a FUSE mount.
// SQLite records only verified objects. Host files use exclusive, unique names
// and become visible through the database only after verification. All backends
// write a private random object once, then publish by committing its metadata. All access stays in the installation namespace.
import http from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { validateRemote,remoteIdentity,remoteName,remoteLabel,runRemote,readRemote,writeRemote } from './remote-storage.mjs';

import { assertLibraryRoot, assertLibraryPath } from './library-paths.mjs';

const exec=promisify(execFile);
const ID=/^[a-f0-9]{64}$/;
const KEY=/^[a-zA-Z0-9_.-]{1,160}$/;
const ROLES=['cache','replica','contributions'];
const hashText=x=>createHash('sha256').update(x).digest('hex');
export const isNative=loc=>loc?.type==='remote';
export const nativeLabel=loc=>remoteLabel(loc.remote);
export function volumeKey(loc){
  const {folder,password,...s}=validateRemote(loc.remote);
  return 'native:'+hashText(JSON.stringify(s));
}

export class RemoteObjects {
  constructor(store,{runner=exec,reader=readRemote,writer=writeRemote}={}){
    Object.assign(this,{store,runner,reader,writer,active:new Map(),removing:new Set(),initialized:new Set(),pendingWrites:new Set(),port:17882});
    const db=store.db;
    db.exec('CREATE TABLE IF NOT EXISTS host_sources(id TEXT PRIMARY KEY,location TEXT NOT NULL,connection TEXT NOT NULL,key TEXT NOT NULL,size INTEGER NOT NULL,mtime INTEGER NOT NULL, UNIQUE(location,key))');
    db.exec('CREATE TABLE IF NOT EXISTS storage_objects(id TEXT PRIMARY KEY,location TEXT NOT NULL,connection TEXT NOT NULL,role TEXT NOT NULL,key TEXT NOT NULL,size INTEGER NOT NULL,hash TEXT NOT NULL,touched INTEGER NOT NULL, UNIQUE(location,connection,role,key))');
    // Keep existing object filenames readable; new host objects have a unique
    // physical name independent of their logical media identity.
    if(!db.prepare('PRAGMA table_info(storage_objects)').all().some(c=>c.name==='physical_key'))
      db.exec('ALTER TABLE storage_objects ADD COLUMN physical_key TEXT');
    db.exec('CREATE TABLE IF NOT EXISTS storage_pending(physical_key TEXT PRIMARY KEY, location TEXT NOT NULL, connection TEXT NOT NULL, role TEXT NOT NULL, created INTEGER NOT NULL)');
    let installation=db.prepare("SELECT value FROM settings WHERE key='storage-installation'").get()?.value;
    if(!installation){
      installation=randomUUID();
      db.prepare("INSERT INTO settings VALUES('storage-installation',?)").run(installation);
    }
    this.installation=installation;
  }
  connection(loc){return remoteIdentity(loc.remote);}
// Convert an attached SMB root to the same validated native descriptor
// used by the read-only gateway. No credentials enter the URL.
  sourceRoot(root){return root.type==='smb'?{...root,remote:{protocol:'smb',...root.smb}}:root;}
  namespace(loc){return '.rovertheater2-'+this.installation+'/'+loc.id+'-'+this.connection(loc);}
  relative(loc,role,key){
    if(!ROLES.includes(role)||!KEY.test(key))throw Error('Invalid managed object');
    return this.namespace(loc)+'/'+role+'/'+key+'.blob';
  }
  objectPath(loc,row){return this.relative(loc,row.role,row.physical_key||row.key);}
  id(loc,role,key){return hashText(JSON.stringify([loc.id,this.connection(loc),role,key]));}
  row(id){
    if(!ID.test(id||''))return null;
    return this.store.db.prepare('SELECT * FROM storage_objects WHERE id=?').get(id)||this.store.db.prepare("SELECT *, 'original' AS role FROM host_sources WHERE id=?").get(id)||null;
  }
  async original(root,item){
    root=this.sourceRoot(root);
    const connection=this.connection(root),id=hashText(JSON.stringify(['original',root.id,connection,item.relative,item.size,item.mtime]));
    const row={id,location:root.id,connection,role:'original',key:item.relative,size:item.size,mtime:item.mtime};
    await this.originalStat(root,row);
    this.store.db.prepare('INSERT INTO host_sources VALUES(?,?,?,?,?,?) ON CONFLICT(location,key) DO UPDATE SET id=excluded.id,connection=excluded.connection,size=excluded.size,mtime=excluded.mtime').run(id,root.id,connection,item.relative,item.size,item.mtime);
    return this.url(row);
  }
  async originalStat(root,row){
    // Recheck even previously issued private reader URLs. An indexed source
    // must never bypass the reserved namespace boundary on a range request.
    assertLibraryRoot(root);
    assertLibraryPath(row.key);
    const st=JSON.parse(await this.run(root,['lsjson','--stat',remoteName(root.remote,row.key)]));
    if(st.IsDir||st.Size!==row.size||Date.parse(st.ModTime)!==row.mtime)throw Error('Original changed; rescan the media folder');
    return {size:st.Size,mtimeMs:row.mtime,dev:st.Device,ino:st.Inode};
  }
  rows(loc,role){return this.store.db.prepare('SELECT * FROM storage_objects WHERE location=? AND connection=? AND role=? ORDER BY touched').all(loc.id,this.connection(loc),role);}
  location(row){
    if(row?.role==='original')return this.store.config().roots.filter(l=>['smb','remote'].includes(l.type)&&l.enabled&&l.id===row.location).map(l=>this.sourceRoot(l)).find(l=>this.connection(l)===row.connection);
    return this.store.config().storage.find(l=>isNative(l)&&l.enabled&&l.id===row?.location&&this.connection(l)===row.connection);
  }
  url(row){return 'http://127.0.0.1:'+this.port+'/object/'+row.id;}
  fromUrl(value){
    if(typeof value!=='string'||!value.startsWith('http://127.0.0.1:'+this.port+'/object/'))return null;
    return this.row(value.slice(('http://127.0.0.1:'+this.port+'/object/').length))||null;
  }
  async run(loc,args,opts){return runRemote(loc.remote,args,this.runner,opts);}
  async initialize(loc){
    const key=loc.id+':'+this.connection(loc);
    if(this.initialized.has(key))return;
    const target=this.namespace(loc);
    // A private prefix per installation avoids writing or removing user files.
    await this.run(loc,['mkdir',remoteName(loc.remote,target)]);
    this.initialized.add(key);
  }
  // A transfer journal records only fresh random names created by this
  // installation. Recovery never guesses that an unknown complete file is
  // disposable. In particular, registered contributions and replicas survive.
  async recover(loc,files){
    const prefix=this.namespace(loc)+'/',paths=new Map(files.map(x=>[prefix+x.Path,x]));
    const rows=this.store.db.prepare('SELECT * FROM storage_pending WHERE location=? AND connection=?').all(loc.id,this.connection(loc));
    const errors=[];
    for(const row of rows){
      if(this.pendingWrites.has(row.physical_key)||Date.now()-row.created<120000)continue;
      const final=this.relative(loc,row.role,row.physical_key),temp=final+'.'+row.physical_key+'.part';
      // A committed row is authoritative even after an interrupted cleanup.
      const registered=this.store.db.prepare('SELECT 1 FROM storage_objects WHERE location=? AND connection=? AND physical_key=?').get(loc.id,row.connection,row.physical_key);
      try{
        for(const name of registered?[temp]:[temp,final]){
          if(!paths.has(name))continue;
          if(paths.get(name).IsDir)throw Error('Unexpected staging directory');
          await this.run(loc,['deletefile',remoteName(loc.remote,name)]);
          paths.delete(name);
        }
        this.store.db.prepare('DELETE FROM storage_pending WHERE physical_key=?').run(row.physical_key);
      }catch(e){errors.push(e.message);}
    }
    return {files:[...paths.values()],recoveryError:errors[0]||null};
  }
  async inspect(loc,tracked=new Set()){
    await this.initialize(loc);
    const listed=JSON.parse(await this.run(loc,['lsjson','--recursive','--files-only',remoteName(loc.remote,this.namespace(loc))],{timeout:60000}));
    if(!Array.isArray(listed))throw Error('Invalid remote storage listing');
    const {files:list,recoveryError}=await this.recover(loc,listed);
    const usage={replica:0,cache:0,contributions:0,other:0},writeObservations=new Map();
    for(const x of list){
      if(!Number.isSafeInteger(x.Size)||x.Size<0)throw Error('Remote storage size unavailable');
      const role=x.Path?.split('/')[0];
      usage[ROLES.includes(role)?role:'other']+=x.Size;
      const key=x.Path?.split('/').at(-1)?.replace(/\.blob$/,'');
      const file=this.namespace(loc)+'/'+x.Path;
      if(this.pendingWrites.has(key)||tracked.has(file))writeObservations.set(file,{logical:x.Size,physical:Number.isFinite(x.AllocatedBytes)?x.AllocatedBytes:0});
    }
    let capacity=null,free=null,device=null;
    try{
      const d=JSON.parse(await this.run(loc,['about','--json',remoteName(loc.remote)],{timeout:10000}));
      if(loc.remote.protocol==='host'&&Number.isSafeInteger(d.device))device=d.device;
      if(Number.isFinite(d.total))capacity=d.total;
      if(Number.isFinite(d.free))free=d.free;
    }catch{}
    // Some object stores cannot report a physical free-space value. Do not
    // pretend a requested reserve can be enforced on those services.
    if(loc.remote.protocol==='host'&&device===null)throw Error('Local drive capacity is unavailable');
    if(free===null&&loc.minFreeBytes>0)throw Error('This service cannot report free space; use a zero minimum-free-space setting and an explicit usage limit');
    return {...usage,capacity,free,device,recoveryError,writeObservations,used:usage.replica+usage.cache+usage.contributions+usage.other};
  }
  async exists(loc,row){
    if(!row||row.connection!==this.connection(loc))return false;
    try{
      const d=JSON.parse(await this.run(loc,['lsjson','--stat',remoteName(loc.remote,this.objectPath(loc,row))],{timeout:15000}));
      return d.IsDir===false&&d.Size===row.size;
    }catch(e){
      if(/not found|doesn't exist|directory not found|object not found|no such file or directory/i.test(e.message))return false;
      throw e;
    }
  }
  async probe(loc){
    await this.initialize(loc);
    const name=this.namespace(loc)+'/probe-'+randomUUID()+'.part', bytes=Buffer.from('rovertheater-storage-test');
    try{
      await this.writer(loc.remote,name,Readable.from([bytes]),bytes.length,AbortSignal.timeout(30000));
      const chunks=[];for await(const c of await this.reader(loc.remote,name,{signal:AbortSignal.timeout(30000)}))chunks.push(c);
      if(!Buffer.concat(chunks).equals(bytes))throw Error('Storage write/read verification failed');
    }finally{await this.run(loc,['deletefile',remoteName(loc.remote,name)],{timeout:15000});}
    let capacity=null,free=null;
    try{const d=JSON.parse(await this.run(loc,['about','--json',remoteName(loc.remote)],{timeout:10000}));if(Number.isFinite(d.total))capacity=d.total;if(Number.isFinite(d.free))free=d.free;}catch{}
    return {writable:true,capacity,free};
  }
  async find(loc,role,key,size){
    const row=this.row(this.id(loc,role,key));
    if(!row||row.size!==size||!(await this.exists(loc,row)))return null;
    this.store.db.prepare('UPDATE storage_objects SET touched=? WHERE id=?').run(Date.now(),row.id);
    return row;
  }
  lease(row){
    this.active.set(row.id,(this.active.get(row.id)||0)+1);
    let released=false;
    return ()=>{
      if(released)return;released=true;
      const n=(this.active.get(row.id)||1)-1;if(n>0)this.active.set(row.id,n);else this.active.delete(row.id);
    };
  }
  async open(row,options={}){
    const loc=this.location(row);
    if(!loc)throw Error('Storage location is offline or disabled');
    if(this.removing.has(row.id))throw Error('Storage object is being removed');
    const release=this.lease(row);
    try{
      if(row.role==='original')await this.originalStat(loc,row);
      const input=await this.reader(loc.remote,row.role==='original'?row.key:this.objectPath(loc,row),row.role==='original'?{...options,expected:{size:row.size,mtime:row.mtime}}:options);
      // A native reader may return a short range or a changed source.
      // Hold the last chunk until the read and source-version check succeed.
      const expected=options.count??(row.size-(options.offset||0));
      const self=this;
      const stream=Readable.from((async function*(){
        let last=null,n=0;
        try{
          for await(const chunk of input){
            n+=chunk.length;if(n>expected)throw Error('Storage read exceeds expected size');
            if(last)yield last;last=chunk;
          }
          if(n!==expected)throw Error('Incomplete storage read');
          if(row.role==='original')await self.originalStat(loc,row);
          if(last)yield last;
        }finally{input.destroy?.();}
      })());
      stream.once('close',()=>input.destroy?.());
      stream.once('close',release);
      // A fully consumed verified reader no longer owns the file. Close
      // may be emitted on the next tick after an async iterator reaches EOF.
      stream.once('end',()=>{release();if(!stream.closed)stream.destroy();});
      return stream;
    }catch(e){release();throw e;}
  }
  async put(loc,role,key,source,size,expectedHash=null,signal,onStage=()=>{},identify=null,beforeRegister=null,onProgress=()=>{}){
    if(!['replica','contributions'].includes(role))throw Error('Unknown storage role');
    if(!Number.isSafeInteger(size)||size<=0)throw Error('Invalid object size');
    let id=this.id(loc,role,key);
    const existing=this.row(id);
    if(existing){
      if(existing.size===size&&(!expectedHash||existing.hash===expectedHash)&&await this.exists(loc,existing)){
        source.destroy?.(); return existing;
      }
      // Never overwrite an object already referenced by the library or a player.
      source.destroy?.(); throw Error('Existing managed object differs from requested media');
    }
    // Local files are only accessible to the player through committed database
    // rows. Write once to a fresh name: no rename flags, hard links, second
    // copy, or filesystem-specific fallback is necessary.
    const host=loc.remote.protocol==='host',physicalKey=randomUUID();
    const final=this.relative(loc,role,physicalKey),temp=final;
    let committed=false,written=false,journaled=false,n=0;
    const forget=()=>this.store.db.prepare('DELETE FROM storage_pending WHERE physical_key=?').run(physicalKey);
    const hash=createHash('sha256');
    const gate=new Transform({transform(chunk,_,cb){
      n+=chunk.length;
      if(n>size)return cb(Error('Media exceeds declared size'));
      hash.update(chunk);onProgress(n);cb(null,chunk);
    }});
    // Use pipeline rather than pipe alone so source errors propagate and the
    // writer cannot publish a partial object after a truncated transfer.
    const feed=pipeline(source,gate,{signal});
    feed.catch(()=>{});
    try{
      await this.initialize(loc);
      // rcat backends do not consistently create parent directories.
      await this.run(loc,['mkdir',remoteName(loc.remote,this.namespace(loc)+'/'+role)]);
      this.pendingWrites.add(physicalKey);
      this.store.db.prepare('INSERT INTO storage_pending VALUES(?,?,?,?,?)').run(physicalKey,loc.id,this.connection(loc),role,Date.now());
      journaled=true;
      onStage(final);
      try{await this.writer(loc.remote,temp,gate,size,signal);}
      catch(e){
        // An exclusive-create collision is not our file. Do not let
        // recovery remove it after a rejected open.
        if(host&&e.code==='EEXIST'){forget();journaled=false;}
        throw e;
      }
      written=true;
      await feed;
      const digest=hash.digest('hex');
      if(n!==size||(expectedHash&&digest!==expectedHash))throw Error('Media size or checksum mismatch');
      signal?.throwIfAborted();
      // Read back the actual remote bytes; some backends do not expose hashes.
      const readback=await this.reader(loc.remote,final,{signal});
      if(identify){
        // Compute canonical UnixFS identity from the readback already
        // required for verification. The remote original is opened once.
        key=await identify(readback,digest);
        if(!KEY.test(key))throw Error('Invalid verified content key');
        id=this.id(loc,role,key);
        const same=this.row(id);
        if(same){
          if(same.size!==size||same.hash!==digest||!(await this.exists(loc,same)))
            throw Error('Existing managed object differs from verified content');
          return same; // finally removes this duplicate unpublished write
        }
      }else{
        let verified=0;const check=createHash('sha256');
        for await(const chunk of readback){
          verified+=chunk.length;if(verified>size)throw Error('Stored media exceeds expected size');check.update(chunk);
        }
        if(verified!==size||check.digest('hex')!==digest)throw Error('Stored media checksum mismatch');
      }
      signal?.throwIfAborted();
      beforeRegister?.(key);
      this.store.db.exec('BEGIN IMMEDIATE');
      try{
        this.store.db.prepare('INSERT INTO storage_objects(id,location,connection,role,key,size,hash,touched,physical_key) VALUES(?,?,?,?,?,?,?,?,?)').run(id,loc.id,this.connection(loc),role,key,size,digest,Date.now(),physicalKey);
        forget();
        this.store.db.exec('COMMIT');
      }catch(e){this.store.db.exec('ROLLBACK');throw e;}
      committed=true;
      return this.row(id);
    }finally{
      if(!committed){
        gate.destroy();source.destroy?.();await feed.catch(()=>{});
        // The host worker cleans up failed writes it created itself. If an
        // exclusive open was refused, never delete the pre-existing file.
        if(journaled&&(!host||written)){
          try{
            await this.run(loc,['deletefile',remoteName(loc.remote,final)],{timeout:15000});
            forget();
          }catch{/* Keep the recovery record until the location is available. */}
        }
      }
      this.pendingWrites.delete(physicalKey);
    }
  }
  async remove(row,{missingOk=false}={}){
    if(row.role==='original')throw Error('Original media cannot be deleted');
    const loc=this.location(row);
    if(!loc||this.active.has(row.id)||this.removing.has(row.id))throw Error('Storage object is unavailable or in use');
    this.removing.add(row.id);
    try{
      try{await this.run(loc,['deletefile',remoteName(loc.remote,this.objectPath(loc,row))],{timeout:30000});}
      catch(e){
        if(!missingOk||!/not found|doesn't exist|no such file or directory/i.test(e.message))throw e;
      }
      this.store.db.prepare('DELETE FROM storage_objects WHERE id=?').run(row.id);
    }finally{this.removing.delete(row.id);}
  }
  async listen(port=this.port){
    this.server=http.createServer((req,res)=>void this.serve(req,res));
    this.server.maxConnections=32;
    await new Promise((ok,no)=>{this.server.once('error',no);this.server.listen(port,'127.0.0.1',ok);});
    this.port=this.server.address().port;
  }
  async serve(req,res){
    try{
      if(!['GET','HEAD'].includes(req.method)||!/^\/object\/[a-f0-9]{64}$/.test(req.url||''))return res.writeHead(404).end();
      const row=this.row(req.url.slice(8));
      if(!row||!this.location(row))return res.writeHead(404).end();
      let start=0,end=row.size-1;
      if(req.headers.range){
        const m=/^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
        if(!m||(!m[1]&&!m[2]))return res.writeHead(416,{'Content-Range':'bytes */'+row.size}).end();
        if(m[1]){start=Number(m[1]);if(m[2])end=Math.min(end,Number(m[2]));}
        else start=Math.max(0,row.size-Number(m[2]));
        if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start<0||end<start||start>=row.size)
          return res.writeHead(416,{'Content-Range':'bytes */'+row.size}).end();
      }
      const length=end-start+1,partial=!!req.headers.range;
      const headers={'Content-Length':length,'Accept-Ranges':'bytes','Content-Type':'application/octet-stream',
        ...(partial?{'Content-Range':'bytes '+start+'-'+end+'/'+row.size}:{})};
      if(req.method==='HEAD')return res.writeHead(partial?206:200,headers).end();
      const controller=new AbortController();
      res.once('close',()=>controller.abort());
      const stream=await this.open(row,{offset:start,count:length,signal:controller.signal});
      res.writeHead(partial?206:200,headers);
      await pipeline(stream,res,{signal:controller.signal});
    }catch(e){if(!res.headersSent&&!res.destroyed)res.writeHead(503).end();else res.destroy();}
  }
  close(){this.server?.closeAllConnections();this.server?.close();}
}
