import path from 'node:path';
import {createHash} from 'node:crypto';
import {canWrite,validateRemote} from './remote.mjs';
import {assertLibraryItemPath} from './paths.mjs';
import {listMountedDirectory, createMountedFolder} from './local.mjs';
import {processOperation} from './process.mjs';
// A library's identity: a reused ID never confers the old library's state on new storage.
export function rootKey(root){
  const {password,...remote}=root.remote?validateRemote(root.remote):{};
  return createHash('sha256').update(JSON.stringify([root.id,root.remote?remote:root.path])).digest('hex');
}
export function safePublicationName(name,id,alternate=false){
  const ext=path.extname(name), suffix=alternate?' ['+id.slice(0,12)+']':'';
  let stem=path.basename(name,ext).replace(/[<>:"|?*]/g,'_').replace(/^[. ]+|[. ]+$/g,'')||'Contribution';
  if(/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(stem))stem='_'+stem;
  const chars=[...stem];
  while(Buffer.byteLength(chars.join('')+suffix+ext)>240)chars.pop();
  return chars.join('')+suffix+ext;
}
// One library: a folder in the container (a mounted one for network storage
// and host folders). Browsing works independently of write permission; every
// change goes through publication_fs.py, which never replaces a file.
export class LibraryFilesystem {
  // writable: the library's checked state (Library.writable); a destination
  // bound for a job or setting is checked by info() when it is bound.
  constructor(root, writable = canWrite(root)) {
    if (!root?.enabled) throw Error('Library unavailable');
    this.root = root;
    this.writable = writable;
    this.key = rootKey(root);
  }

  directory(relative, page) {
    if (relative) assertLibraryItemPath(relative);
    return listMountedDirectory(this.root, relative, page);
  }

  createFolder(relative, name, version) {
    if (!this.writable) throw Error('This library is read-only');
    if (relative) assertLibraryItemPath(relative);
    assertLibraryItemPath(name);
    if (name.includes('/') || name.startsWith('.') || name.trim() !== name || name.endsWith('.') ||
        Buffer.byteLength(name)>255) throw Error('Enter a folder name');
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
    if (folder) assertLibraryItemPath(folder);
    for (const component of [name, newName]) {
      assertLibraryItemPath(component);
      if (component.includes('/')) throw Error('Enter a filename');
    }
    return this.call('rename-library-file', { folder, name, newName, version, digest });
  }

  planMove(plan) {
    return this.call('library-plan',plan);
  }

  call(op, params = {}, options = {}) {
    if (!canWrite(this.root)) throw Error('This library is read-only');
    return processOperation('python3', [new URL('../publication_fs.py', import.meta.url).pathname, op, this.root.path,
      JSON.stringify(params)], options);
  }
  async info(expected){
    const info=await this.call('pub-info',expected?{identity:expected}:{});
    if(!info.writable)throw Error('The storage is read-only');
    if(!Number.isSafeInteger(info.free)||info.free<0||!info.identity)throw Error('Destination free space is unavailable');
    return info;
  }
}
