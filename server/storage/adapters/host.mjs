// Host folders: any folder on the computer, through the host-storage.py worker
// over a private Unix socket. No host paths are passed to the player or shell
// commands. The worker independently validates each operation.
import http from 'node:http';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { remotePath } from './common.mjs';

const socketPath = process.env.RT2_HOST_SOCKET || '/run/rt-storage/storage.sock';
const writes = new Set(['library-relocate','rename-library-file','pending-folder','pending-publish','pending-clean','pending-create','pending-append','create-folder','mkdir','write','delete']);
async function request(op, base, params={}, {signal,source,size,timeout=60000}={}) {
  signal?.throwIfAborted();
  const query=new URLSearchParams({op,base,...Object.fromEntries(Object.entries(params).filter(([,v])=>v!==null&&v!==undefined))});
  const response=await new Promise((resolve,reject)=>{
    const req=http.request({socketPath,path:'/storage?'+query,method:writes.has(op)?'POST':'GET',
      signal,headers:size===undefined?{}:{'Content-Length':size}},resolve);
    req.once('error',reject);
    req.setTimeout(timeout,()=>req.destroy(Error('Local storage service timed out')));
    if(source) void pipeline(source,req).catch(reject);
    else req.end();
  });
  if(response.statusCode!==200){
    let out='';
    for await(const chunk of response){out+=chunk;if(out.length>65536)break;}
    let error='Local storage service rejected the operation';
    try{error=JSON.parse(out).error||error;}catch{}
    const failure=Error(error);
    if(response.statusCode===409)failure.code='EEXIST';
    throw failure;
  }
  return response;
}
async function json(op,base,params,options){
  const res=await request(op,base,params,options);
  let out='',n=0;
  for await(const chunk of res){n+=chunk.length;if(n>32*1024*1024)throw Error('Local storage listing is too large');out+=chunk;}
  return JSON.parse(out);
}
export function hostBrowse(base='/'){return json('browse',base);}
export function hostDirectory(remote, relative, { limit, after, version }) {
  return json('directory', remote.folder, { mount: remote.mount, relative, limit, after, version });
}
export function createHostFolder(remote, relative, name, version) {
  return json('create-folder', remote.folder, { mount: remote.mount, relative, name, version });
}
// Generic access to a host folder. The worker refuses to modify anything
// outside application-owned directories.
export function hostStorage(s) {
  const at = relative => ({ mount: s.mount, relative: relative ?? '' });
  return {
    list: (relative, { recursive, only } = {}, { timeout } = {}) => json('list', s.folder, { ...at(relative),
      recursive: recursive ? '1' : '0', dirs: only === 'dirs' ? '1' : '0', files: only === 'files' ? '1' : '0' }, { timeout }),
    stat: (relative, { timeout } = {}) => json('stat', s.folder, at(relative), { timeout }),
    about: ({ timeout } = {}) => json('about', s.folder, at(''), { timeout }),
    mkdir: (relative, { timeout } = {}) => json('mkdir', s.folder, at(relative), { timeout }),
    remove: (relative, { timeout } = {}) => json('delete', s.folder, at(relative), { timeout }),
    read: (relative, { offset = 0, count = null, signal, expected } = {}) => request('read', s.folder,
      { ...at(relative), offset, count, size: expected?.size, mtime: expected?.mtime }, { signal }),
    write: (relative, source, size, signal) => json('write', s.folder, at(relative), { source, size, signal }),
  };
}

// Private, explicitly scoped contribution publication. Generic hostStorage
// writes remain incapable of modifying ordinary media files.
export function hostPublication(s,op,params={},options={}){
  if(op==='pending-read')return request(op,s.folder,{...params,mount:s.mount},options)
    .then(async stream=>{try{return await options.consume(stream);}finally{stream.destroy();}});
  if(!['library-plan','library-relocate','rename-library-file','pending-folder','pending-publish','pending-clean','pending-create','pending-stat','pending-inspect','pending-append','pub-info'].includes(op))
    throw Error('Invalid publication operation');
  return json(op,s.folder,{...params,mount:s.mount},{...options,timeout:60000});
}

const absolute = (v) => {
  if (typeof v !== 'string' || !v.startsWith('/')) throw Error('Select an absolute local folder');
  return '/' + remotePath(v);
};
export default {
  protocol: 'host',
  name: 'This computer',
  // Chosen in the drive picker, not typed.
  fields: [],
  picker: 'drives',
  discovery: { services: [] },
  abilities: { write: true, rename: true, trash: true },
  // The worker reports the drive's device, so the cache can share its reserve,
  // and inspects pending media itself.
  device: true,
  inspects: true,
  validate(input) {
    const folder = absolute(input.folder), mount = absolute(input.mount);
    if (folder === '/' || (mount !== '/' && folder !== mount && !folder.startsWith(mount + '/')))
      throw Error('Select a folder on an available drive');
    return { protocol: 'host', folder, mount };
  },
  missing: () => null,
  open: (remote, name) => ({ ...remote, folder: remote.folder.replace(/\/$/, '') + '/' + name }),
  boundary: (remote) => ({ space: 'host', folder: path.posix.resolve(remote.folder) }),
  // Folders on this computer are never the same storage as another installation's.
  location: () => null,
  label: (remote) => remote.folder,
  storage: hostStorage,
  publication: (root) => (op, params, options) => hostPublication(root.remote, op, params, options),
  directory: (root, relative, page) => hostDirectory(root.remote, relative, page),
  createFolder: (root, relative, name, version) => createHostFolder(root.remote, relative, name, version),
};
