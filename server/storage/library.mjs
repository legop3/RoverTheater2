import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash,randomUUID} from 'node:crypto';
import {remoteIdentity,remoteStorage,rootAdapter,canWrite} from './remote.mjs';
import {volumeKey} from '../cache/remote-objects.mjs';
import {assertLibraryItemPath, reservedLibraryPath} from './paths.mjs';
import {readStreamFile, STREAM_FILE_LIMIT} from '../library/stream.mjs';
const exec=promisify(execFile);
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
// One root, through its storage adapter. Browsing works independently of
// write permission.
export class LibraryFilesystem {
  // writable: the library's checked state (Library.writable); a destination
  // bound for a job or setting is checked by info() when it is bound.
  constructor(root, writable = canWrite(root)) {
    if (!root?.enabled) throw Error('Library unavailable');
    this.root = root;
    this.writable = writable;
    this.key = rootKey(root);
    this.adapter = rootAdapter(root);
  }

  directory(relative, page) {
    if (relative) assertLibraryItemPath(relative);
    if (this.adapter.directory) return this.adapter.directory(this.root, relative, page);
    return this.nativeDirectory(relative, page);
  }

  async nativeDirectory(relative, {after = '', version = '', limit = 100} = {}, creating) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 200 || (after && !version))
      throw Error('Invalid directory page');
    const remote = this.root.remote;
    let identity, parentIdentity;
    if (this.writable) {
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
    if (!this.writable) throw Error('This library is read-only');
    if (relative) assertLibraryItemPath(relative);
    assertLibraryItemPath(name);
    if (name.includes('/') || name.startsWith('.') || name.trim() !== name || name.endsWith('.') ||
        Buffer.byteLength(name)>255) throw Error('Enter a folder name');
    if (this.adapter.createFolder) return this.adapter.createFolder(this.root, relative, name, version);
    return this.nativeDirectory(relative,{version},name);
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
    if (!this.adapter.abilities.rename) throw Error('Rename is unavailable for this library');
    if (folder) assertLibraryItemPath(folder);
    for (const component of [name, newName]) {
      assertLibraryItemPath(component);
      if (component.includes('/')) throw Error('Enter a filename');
    }
    if (this.adapter.renameByMove) return this.nativeRename(folder, name, newName, version, digest);
    return this.call('rename-library-file', { folder, name, newName, version, digest });
  }

  // Some adapters rename a file as a move within its folder, with the same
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
    if (this.adapter.renameByMove) {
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
    if (!canWrite(this.root)) throw Error('This library is read-only');
    if (op === 'pending-inspect' && !this.adapter.inspects) return this.inspectPending(params,options);
    return this.adapter.publication(this.root)(op, params, options);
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
    const call=(op,params)=>this.call(op,params);
    const info=this.adapter.info?await this.adapter.info(this.root,{call,expected}):await call('pub-info',expected?{identity:expected}:{});
    if(!info.writable)throw Error('The storage is read-only');
    if(!Number.isSafeInteger(info.free)||info.free<0||!info.identity)throw Error('Destination free space is unavailable');
    // Network storage is one volume per connection unless the adapter reports its device.
    return {...info,device:this.root.remote&&!this.adapter.device?volumeKey(this.root):info.device};
  }
}
