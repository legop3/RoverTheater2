import path from 'node:path';
import {spawn,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash,randomUUID} from 'node:crypto';
import {pipeline} from 'node:stream/promises';
import {hostPublication, hostDirectory, createHostFolder} from './host.mjs';
import {listMountedDirectory, createMountedFolder} from './local.mjs';
import {remoteIdentity,remoteStorage} from './remote.mjs';
import {nfsPublicationArgs} from './nfs.mjs';
import {volumeKey} from '../cache/remote-objects.mjs';
import {assertLibraryItemPath, reservedLibraryPath, supportsLibraryWrites} from './paths.mjs';
import {readStreamFile, STREAM_FILE_LIMIT} from '../library/stream.mjs';
const exec=promisify(execFile);
export const supportedDestination=root=>supportsLibraryWrites(root)&&root.writable===true;
export function rootKey(root){
  return createHash('sha256').update(JSON.stringify([root.id,root.path||null,root.remote?remoteIdentity(root.remote):null])).digest('hex');
}
export function safePublicationName(name,id,alternate=false){
  const ext=path.extname(name), suffix=alternate?' ['+id.slice(0,12)+']':'';
  let stem=path.basename(name,ext).replace(/[<>:"|?*]/g,'_').replace(/^[. ]+|[. ]+$/g,'')||'Contribution';
  if(/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(stem))stem='_'+stem;
  const chars=[...stem];
  while(Buffer.byteLength(chars.join('')+suffix+ext)>240)chars.pop();
  return chars.join('')+suffix+ext;
}
// Wait for the writer process to stop before releasing its physical
// reservation. Input/output are streamed, not full media buffers.
async function processOperation(bin,args,{source,signal,consume,env}={}){
  signal?.throwIfAborted();
  const child=spawn(bin,args,{env,stdio:['pipe','pipe','pipe']});
  let err='',failure;
  const stop=()=>{failure=signal.reason;child.kill('SIGKILL');};
  signal?.addEventListener('abort',stop,{once:true});
  const timer=setTimeout(()=>{failure=Error('Library operation timed out');child.kill('SIGKILL');},3600000);
  timer.unref();
  child.stderr.on('data',d=>{err=(err+d).slice(-2000);});
  const done=new Promise((resolve,reject)=>{
    child.once('error',e=>{failure=e;});
    child.once('close',code=>{
      if(code===0&&!failure)resolve();
      else{const e=failure||Error(err.trim()||'Destination operation failed');if(code===17)e.code='EEXIST';reject(e);}
    });
  });
  done.catch(()=>{});
  const writing=source?pipeline(source,child.stdin,{signal}):Promise.resolve(child.stdin.end());
  writing.catch(()=>{});
  let out='';
  try{
    if(consume)await consume(child.stdout);
    else for await(const c of child.stdout){out+=c;if(out.length>65536)throw Error('Invalid destination response');}
    const writeError=await writing.then(()=>null,e=>e);
    try{await done;}catch(e){
      if(!consume)try{const data=JSON.parse(out);if(data.error){e.message=data.error;e.code=data.code;}}catch{}
      throw e;
    }
    if(writeError)throw writeError;
    return consume?undefined:JSON.parse(out);
  }finally{
    if(child.exitCode===null)child.kill('SIGKILL');
    await Promise.allSettled([writing,done]);
    clearTimeout(timer);signal?.removeEventListener('abort',stop);
  }
}
// One root per adapter. Browsing works independently of write permission.
export class LibraryFilesystem {
  constructor(root) {
    if (!root?.enabled) throw Error('Library unavailable');
    this.root = root;
    this.key = rootKey(root);
  }

  directory(relative, page) {
    if (relative) assertLibraryItemPath(relative);
    if (this.root.remote?.protocol === 'host') return hostDirectory(this.root.remote, relative, page);
    if (!this.root.path) return this.nativeDirectory(relative, page);
    return listMountedDirectory(this.root, relative, page);
  }

  async nativeDirectory(relative, {after = '', version = '', limit = 100} = {}, creating) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 200 || (after && !version))
      throw Error('Invalid directory page');
    const remote = this.root.remote;
    let identity, parentIdentity;
    if (supportedDestination(this.root)) {
      identity = (await this.info()).identity;
      const existing = relative ? relative.split('/').length : 0;
      parentIdentity = (await this.call('pending-folder',{identity,folder:relative,createFrom:existing})).identity;
    }
    const entries = await remoteStorage(remote).list(relative);
    const rows = entries.filter(x => typeof x.Name === 'string' && !reservedLibraryPath(x.Name) &&
      !/[\\/\x00-\x1f\x7f]/.test(x.Name) && x.Name !== '.' && x.Name !== '..')
      .map(x => ({name:x.Name, directory:x.IsDir, size:x.Size, modified:x.ModTime}))
      .sort((a,b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    const current = createHash('sha256').update(JSON.stringify([this.key,identity,parentIdentity,relative,rows])).digest('hex');
    if (version && current !== version) throw Error('Folder changed. Refresh to continue.');
    if (creating) {
      if (!version || !identity || !parentIdentity) throw Error('Refresh before creating a folder');
      const folded = creating.normalize('NFC').toLowerCase();
      if (rows.some(entry=>entry.name.normalize('NFC').toLowerCase() === folded))
        throw Error('A file or folder already has that name');
      return this.call('pub-mkdir',{identity,parentIdentity,folder:relative,name:creating});
    }
    const start = after ? rows.findIndex(x => x.name === after) + 1 : 0;
    if (after && !start) throw Error('Invalid directory cursor');
    const items = rows.slice(start, start + limit);
    return { items, version:current, next:start + items.length < rows.length ? items.at(-1).name : null };
  }

  createFolder(relative, name, version) {
    if (!supportedDestination(this.root)) throw Error('Select a writable library');
    if (relative) assertLibraryItemPath(relative);
    assertLibraryItemPath(name);
    if (name.includes('/') || name.startsWith('.') || name.trim() !== name || name.endsWith('.') ||
        Buffer.byteLength(name)>255) throw Error('Enter a folder name');
    if (this.root.remote?.protocol === 'host') return createHostFolder(this.root.remote, relative, name, version);
    if (!this.root.path) return this.nativeDirectory(relative,{version},name);
    return createMountedFolder(this.root, relative, name, version);
  }

  async renameBatch(folder, entries, version) {
    const results = [];
    for (const {name,newName,digest} of entries) {
      try {
        const result = await this.renameFile(folder,name,newName,version,digest);
        version = result.version;
        results.push({name,newName,ok:true,size:result.size,mtime:result.mtime});
      } catch (error) {
        results.push({name,newName,ok:false,error:error.message});
      }
    }
    return {results};
  }

  renameFile(folder, name, newName, version, digest) {
    if (!supportsLibraryWrites(this.root)) throw Error('Rename is unavailable for this library');
    if (folder) assertLibraryItemPath(folder);
    for (const component of [name, newName]) {
      assertLibraryItemPath(component);
      if (component.includes('/')) throw Error('Enter a filename');
    }
    if (this.native) return this.nativeRename(folder, name, newName, version, digest);
    return this.call('rename-library-file', { folder, name, newName, version, digest });
  }

  get native() { return ['smb','nfs'].includes(this.root.remote?.protocol); }

  // SMB and NFS rename a file as a move within its folder, with the same
  // no-replace and changed-source checks.
  async nativeRename(folder, name, newName, version, digest) {
    await this.directory(folder, {version, limit:1});
    const at = n => folder ? folder + '/' + n : n;
    const plan = {action:'move', token:randomUUID(), source:at(name), destination:at(newName), directory:false,
      identity:(await this.info()).identity};
    const before = await this.call('library-plan', plan);
    const moved = await this.call('library-relocate', {...plan, ...before, digest});
    const after = await this.directory(folder, {limit:1});
    return {size:moved.size, mtime:moved.mtime, name:newName, version:after.version};
  }

  async planMove(plan) {
    if (this.native) {
      const parts = plan.source.split('/');
      const name = parts.pop(), folder = parts.join('/');
      if (!plan.version) throw Error('Refresh before moving a file');
      let after = '';
      do {
        const page = await this.directory(folder,{after,version:plan.version,limit:200});
        const item = page.items.find(row => row.name === name);
        if (item) return this.call('library-plan',{...plan,directory:item.directory});
        after = page.next;
      } while (after);
      throw Error('Source no longer available');
    }
    return this.call('library-plan',plan);
  }

  async call(op, params = {}, options = {}) {
    if (!supportedDestination(this.root)) throw Error('Select a writable library');
    const r=this.root;
    if(r.remote?.protocol==='host')return hostPublication(r.remote,op,params,options);
    const remote = r.remote;
    if (remote && op === 'pending-inspect') return this.inspectPending(params,options);
    if (remote?.protocol === 'smb') {
      return processOperation('python3',[new URL('../smb-library.py',import.meta.url).pathname,op,JSON.stringify(params)],
        { ...options, env:{...process.env,RT2_SMB:JSON.stringify(remote)} });
    }
    if(r.remote?.protocol==='nfs')
      return processOperation('rt2-nfs',nfsPublicationArgs(r.remote,op,params),options);
    return processOperation('python3',[new URL('../publication_fs.py',import.meta.url).pathname,op,r.path,JSON.stringify(params)],options);
  }
  // Validate native media without ever staging a second copy in the cache.
  async inspectPending(params, {signal}) {
    const before = await this.call('pending-stat', params, {signal});
    if (params.stream) {
      if (before.size > STREAM_FILE_LIMIT) throw Error('File is not a stream file');
      const chunks = [];
      await this.call('pending-read', {...params,size:before.size,offset:0,count:before.size}, {
        signal, consume: async stream => { for await (const chunk of stream) chunks.push(chunk); } });
      const bytes = Buffer.concat(chunks);
      if (bytes.length !== before.size) throw Error('File is not a stream file');
      return { ...before, hash: createHash('sha256').update(bytes).digest('hex'), media: { stream: readStreamFile(bytes) } };
    }
    const hash = createHash('sha256');
    let count = 0;
    const probe = exec('ffprobe', ['-v','error','-protocol_whitelist','pipe',
      '-format_whitelist','mov,matroska,webm,avi,mpeg,mpegts,flv,asf,ogg,mp3,flac,wav,aac,mp4,m4a,3gp,3g2,mj2',
      '-show_entries','format=format_name,duration:stream=codec_type,codec_name','-of','json','pipe:0'],
      { signal, timeout:120000, maxBuffer:1048576 });
    const input = probe.child.stdin;
    // ffprobe may finish reading metadata before the end of a large file.
    input.on('error', () => {});
    probe.catch(() => {});
    try {
      await this.call('pending-read', {...params,size:before.size,offset:0,count:before.size}, {
        signal, consume: async stream => {
          for await (const chunk of stream) {
            hash.update(chunk);
            count += chunk.length;
            if (!input.destroyed && input.writable)
              await new Promise(resolve => input.write(chunk, resolve));
          }
        },
      });
      input.end();
      const media = JSON.parse((await probe).stdout);
      if (count !== before.size || !media.streams?.some(s => ['video','audio'].includes(s.codec_type)))
        throw Error('File does not contain complete supported media');
      return { ...before, hash:hash.digest('hex'), media };
    } finally {
      input.destroy();
      if (probe.child.exitCode === null) probe.child.kill();
    }
  }
  async info(expected){
    let identity=expected;
    const smb = this.root.remote;
    if (smb?.protocol === 'smb') {
      const info = await this.call('pub-info', identity ? {identity} : {});
      const { free } = await remoteStorage(smb).about();
      if (!Number.isSafeInteger(free) || free < 0) throw Error('SMB capacity unavailable');
      return { ...info, free, device:volumeKey({remote:smb}) };
    }
    if(this.root.remote?.protocol==='nfs'){
      // Validate the configured export-relative directory with lstat before
      // mounting it. The anchored helper independently compares identity.
      const remote=this.root.remote;
      const st=await remoteStorage(remote).stat('');
      if(!st.IsDir||st.Device===undefined||st.Inode===undefined)throw Error('NFS destination is not an available real folder');
      const current=st.Device+':'+st.Inode;
      if(expected&&current!==expected)throw Error('Contribution destination folder or export changed');
      identity=current;
    }
    const info=await this.call('pub-info',identity?{identity}:{});
    if(!info.writable)throw Error('Contribution destination is read-only');
    if(!Number.isSafeInteger(info.free)||info.free<0||!info.identity)throw Error('Destination free space is unavailable');
    return {...info,device:this.root.remote?.protocol==='nfs'?volumeKey(this.root):info.device};
  }
}
