// NFS: the rt2-nfs client (nfs-client.c) over libnfs, without a kernel
// mount, for access and for publication. Paths are below the configured
// export folder.
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { text, remotePath, hostName, integer, host, intoFolder } from './common.mjs';
import { readProcess, writeProcess, processOperation } from '../process.mjs';

function nfsUrl(s) {
  if(!s.export)throw Error('Select an NFS export');
  const q=new URLSearchParams({version:s.version,uid:s.uid,gid:s.gid});
  if(s.port)q.set('nfsport',s.port);
  if(s.mountPort)q.set('mountport',s.mountPort);
  return 'nfs://'+s.host+s.export+'?'+q;
}
// Mount the selected directory itself for publication. NFS operations
// inside this context address only its direct children, using its root
// filehandle rather than traversing the configured path again.
export function nfsPublicationArgs(s,op,p){
  const selected={...s,export:(s.export.replace(/\/$/,'')+(s.folder?'/'+s.folder:''))||'/'};
  const base=[nfsUrl(selected),op,'',p.identity];
  if(op==='pub-info')return base;
  if(op==='library-plan'||op==='library-relocate'){
    const item=[...base,p.action,p.token,p.source||'',p.destination||'',p.directory===undefined?'':p.directory?'1':'0'];
    return op==='library-plan'?item:[...item,p.sourceParent||'',p.targetParent||'',p.item,p.revision,p.digest||''];
  }
  if(op==='pub-mkdir')return [...base,p.folder,p.parentIdentity,p.name];
  if(op==='pending-folder')return [...base,p.folder,String(p.createFrom)];
  const stage=[...base,p.token];
  if(op==='pending-create')return stage;
  stage.push(p.fileIdentity);
  if(op==='pending-stat'||op==='pending-clean')return stage;
  if(op==='pending-read')return [...stage,String(p.size),String(p.offset),String(p.count)];
  if(op==='pending-append')return [...stage,String(p.offset),String(p.length),String(p.total),String(p.minimum),p.digest];
  if(op==='pending-publish')return [...stage,p.folder,p.name,p.parentIdentity,String(p.size),p.digest];
  throw Error('Invalid NFS publication operation');
}
export function nfsStorage(s, { runner = promisify(execFile) } = {}) {
  const target = (relative = '') => [s.folder, remotePath(relative)].filter(Boolean).join('/');
  const run = async (args, timeout = 30000) =>
    (await runner('rt2-nfs', [nfsUrl(s), ...args], { timeout, maxBuffer: 32 * 1024 * 1024 })).stdout;
  const open = args => ({ bin: 'rt2-nfs', args: [nfsUrl(s), ...args], env: process.env, secrets: [], close: async () => {} });
  return {
    async list(relative, { recursive, only } = {}, { timeout } = {}) {
      // Without an export, list the server's exports for the picker.
      if (!s.export) {
        const { stdout } = await runner('nfs-ls', ['nfs://' + s.host], { timeout, maxBuffer: 32 * 1024 * 1024 });
        const prefix = 'nfs://' + s.host;
        return stdout.split('\n').map(x => x.trim()).filter(x => x.startsWith(prefix + '/'))
          .map(x => ({ Name: x.slice(prefix.length), IsDir: true }));
      }
      return JSON.parse(await run(['list', target(relative), recursive ? '1' : '0',
        only === 'files' ? '1' : only === 'dirs' ? '2' : '0'], timeout));
    },
    stat: async (relative, { timeout } = {}) => JSON.parse(await run(['stat', target(relative)], timeout)),
    about: async ({ timeout } = {}) => JSON.parse(await run(['about', target()], timeout)),
    mkdir: (relative, { timeout } = {}) => run(['mkdir', target(relative)], timeout),
    remove: (relative, { timeout } = {}) => run(['delete', target(relative)], timeout),
    read: (relative, { offset = 0, count = null, signal } = {}) =>
      readProcess(open(['read', target(relative), String(offset), count === null ? 'all' : String(count)]), signal),
    write: (relative, source, size, signal) => writeProcess(open(['write', target(relative), String(size)]), source, signal),
  };
}

function validate(input) {
  const exportPath = text(input.export || '', 2000);
  if (exportPath && (!exportPath.startsWith('/') || /[?#]/.test(exportPath))) throw Error('Enter an absolute NFS export path');
  const n = (v, min, max) => integer(v, min, max, 'Invalid NFS connection number');
  return { protocol: 'nfs', host: hostName(input.host, 'Enter an NFS hostname or IPv4 address'),
    export: exportPath ? '/' + remotePath(exportPath) : '', folder: remotePath(input.folder || ''),
    version: n(input.version || 3, 3, 4), port: n(input.port || 0, 0, 65535), mountPort: n(input.mountPort || 0, 0, 65535),
    uid: n(input.uid || 1000, 1, 2147483647), gid: n(input.gid || 1000, 1, 2147483647) };
}
export default {
  protocol: 'nfs',
  name: 'NFS',
  fields: [{ key: 'host', label: 'Server' }, { key: 'export', label: 'Export' }, { key: 'folder', label: 'Folder' },
    { key: 'version', label: 'NFS version (3 or 4)' }, { key: 'port', label: 'Port (0: ask the server)' }, { key: 'mountPort', label: 'Mount port (0: ask the server)' },
    { key: 'uid', label: 'UID' }, { key: 'gid', label: 'GID' }],
  discovery: { services: ['_nfs._tcp.local.'] },
  abilities: { write: true, rename: true, trash: true },
  // A file is renamed as a move within its folder (LINK, then REMOVE).
  renameByMove: true,
  validate,
  missing: (remote) => remote.export ? null : 'Select an NFS export',
  open: (remote, name) => remote.export ? intoFolder(remote, name) : { ...remote, export: name },
  draft: ({ host: address = '', path: exportPath }) => ({ protocol: 'nfs', host: address, export: exportPath || '', folder: '',
    version: 3, port: 0, mountPort: 0, uid: 1000, gid: 1000 }),
  // Act as the folder's owner and group so writes are allowed; root (usually
  // squashed) is never taken.
  async fill(remote, storage) {
    if (!remote.export) return remote;
    const { Uid, Gid } = await storage.stat('');
    return { ...remote, uid: Uid > 0 ? Uid : remote.uid, gid: Gid > 0 ? Gid : remote.gid };
  },
  boundary: (remote) => ({ space: JSON.stringify(['nfs', host(remote.host)]),
    folder: path.posix.resolve('/', remote.export.replace(/^\/+/, ''), remote.folder) }),
  label: (remote) => 'nfs://' + remote.host + remote.export + (remote.folder ? '/' + remote.folder : ''),
  // Shared-storage identity (scheme://host/path): installations that attach
  // the same export compare hashes of it.
  location: (remote) => 'nfs://' + remote.host + remote.export + (remote.folder ? '/' + remote.folder : ''),
  storage: nfsStorage,
  publication: (root) => (op, params, options) => processOperation('rt2-nfs', nfsPublicationArgs(root.remote, op, params), options),
  // Check the configured folder with lstat before mounting it; the anchored
  // helper compares the identity again.
  async info(root, { call, expected }) {
    const st = await nfsStorage(root.remote).stat('');
    if (!st.IsDir || st.Device === undefined || st.Inode === undefined) throw Error('NFS destination is not an available real folder');
    const identity = st.Device + ':' + st.Inode;
    if (expected && identity !== expected) throw Error('Contribution destination folder or export changed');
    return call('pub-info', { identity });
  },
};
